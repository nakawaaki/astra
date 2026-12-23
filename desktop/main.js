import {
  app, BrowserWindow, desktopCapturer, Menu, Notification, Tray, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, powerSaveBlocker, session, shell,
} from 'electron';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../server/app.js';
import { openTunnel } from '../server/tunnel.js';
import { parseAddress } from './address.js';
import { TEXTS } from './texts.js';
import { announce } from '../server/beacon.js';
import { carrySession, createFriend, sameServer } from './friend.js';
import { createUpdates } from './updates.js';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const HOME = pathToFileURL(here('home.html')).href;
const ICON = here('icon.png');

if (process.env.ASTRA_USER_DATA) app.setPath('userData', process.env.ASTRA_USER_DATA); // для проверки
if (!app.requestSingleInstanceLock()) app.exit();
app.setAppUserModelId('chat.astra.desktop');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// ---------- настройки ----------

const configFile = join(app.getPath('userData'), 'config.json');
const dataDir = join(app.getPath('userData'), 'data');
let config = { mode: null, share: true, permanentUrl: '', serverUrl: '', lang: '', beacon: null, prefs: {} };
try { config = { ...config, ...JSON.parse(readFileSync(configFile, 'utf8')) }; } catch { /* первый запуск */ }

function save(change) {
  Object.assign(config, change);
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(configFile, JSON.stringify(config, null, 2));
}
const lang = () => (TEXTS[config.lang] ? config.lang : 'en');
const t = (key) => TEXTS[lang()][key];
const THEMES = { light: '#ffffff', ash: '#2e3138', dark: '#1c1d22', onyx: '#000000' }; // фон окна, пока страница грузится
const theme = () => (Object.hasOwn(THEMES, config.prefs?.theme ?? '') ? config.prefs.theme : 'ash');
function applyTheme() {
  nativeTheme.themeSource = theme() === 'light' ? 'light' : 'dark'; // рамка и меню окна
  for (const w of [win, panel]) if (w && !w.isDestroyed()) w.setBackgroundColor(THEMES[theme()]);
  notifyPages();
}

// ---------- сервер на этом компьютере ----------

let host = null;        // { app, port, beacon }
const relays = (!app.isPackaged && process.env.ASTRA_RELAYS?.split(',')) || undefined; // подмена узлов только для проверки
let tunnel = null, tunnelStart = null, tunnelRun = 0, retryTimer = null;
let access = 'off';     // off | starting | on | retry | missing
let blocker = null;

async function listen(server) {
  for (let port = 3000; port < 3010; port++) {
    try {
      // Слушаем только этот компьютер: наружу ведёт туннель, порт в сеть не открыт.
      await new Promise((ok, no) => {
        server.once('error', no);
        server.listen(port, '127.0.0.1', () => { server.off('error', no); ok(); });
      });
      return port;
    } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
  }
  throw new Error('3000–3009');
}

async function startHost() {
  if (host) return;
  const chat = createApp({ dataDir, appName: 'Astra', desktop: true });
  try { host = { app: chat, port: await listen(chat.server) }; }
  catch (e) { await chat.close().catch(() => {}); throw e; }
  host.beacon = announce(chat.identity, {
    relays, last: Number(chat.setting('beacon-stamp')) || 0, onStamp: (at) => chat.saveSetting('beacon-stamp', at),
  });
  blocker = powerSaveBlocker.start('prevent-app-suspension'); // не даём компьютеру уснуть
  applyAccess();
}

async function stopHost() {
  if (!host) return;
  const old = host;
  host = null;
  old.beacon.close();
  stopTunnel();
  if (blocker !== null) powerSaveBlocker.stop(blocker);
  blocker = null;
  await old.app.close();
}

function setAccess(state, url = '') {
  access = state;
  host?.app.setPublicUrl(url);
  if (host && url) host.beacon.publish(url); // друзья узнают новый адрес сами
  notifyPages();
}

function stopTunnel() {
  tunnelRun++;
  clearTimeout(retryTimer);
  tunnelStart?.abort(); // могли остановить, пока адрес ещё не получен
  tunnel?.stop();
  tunnel = tunnelStart = null;
  access = 'off';
}

function applyAccess() {
  stopTunnel();
  if (config.permanentUrl) setAccess('on', config.permanentUrl);
  else if (config.share) startTunnel();
  else setAccess('off');
}

async function startTunnel() {
  const run = tunnelRun;
  if (access !== 'retry') setAccess('starting');
  const again = () => {
    if (run !== tunnelRun || !host) return;
    tunnel = null;
    setAccess('retry');
    retryTimer = setTimeout(startTunnel, 15_000);
  };
  const bundled = join(process.resourcesPath, 'cloudflared.exe');
  const program = process.env.CLOUDFLARED || (existsSync(bundled) ? bundled : 'cloudflared');
  try {
    tunnelStart = new AbortController();
    const opened = await openTunnel(host.port, again, program, tunnelStart.signal);
    tunnelStart = null;
    if (run !== tunnelRun || !host) { opened.stop(); return; }
    tunnel = opened;
    setAccess('on', opened.url);
  } catch (e) {
    console.error(e.message);
    if (run !== tunnelRun) return;
    if (e.code === 'ENOENT') setAccess('missing');
    else again();
  }
}

// ---------- окна ----------

let win = null, panel = null, tray = null, quitting = false, trayNoted = false;
let chatOrigin = null;  // сервер, открытый в главном окне
let homeError = '';

const isHome = (url) => url.split(/[?#]/)[0] === HOME;

function makeWindow(options) {
  const w = new BrowserWindow({
    icon: ICON, backgroundColor: THEMES[theme()], show: false, ...options,
    webPreferences: {
      preload: here('preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
      spellcheck: true, backgroundThrottling: false,
    },
  });
  w.once('ready-to-show', () => w.show());
  const wc = w.webContents;
  // Ссылки из чата открываются в обычном браузере, а не внутри приложения.
  const external = (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
  wc.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  const guard = (e, url) => {
    if (isHome(url)) return;
    try { if (chatOrigin && new URL(url).origin === chatOrigin) return; } catch { /* запрещаем */ }
    e.preventDefault();
    external(url);
  };
  wc.on('will-navigate', (e) => guard(e, e.url));
  wc.on('will-redirect', (e) => guard(e, e.url));
  wc.on('context-menu', (_, p) => {
    const items = [];
    if (p.isEditable) items.push({ role: 'cut', label: t('cut') });
    if (p.isEditable || p.selectionText) items.push({ role: 'copy', label: t('copy') });
    if (p.isEditable) items.push({ role: 'paste', label: t('paste') }, { role: 'selectAll', label: t('selectAll') });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: w });
  });
  return w;
}

function createMain() {
  win = makeWindow({ width: 1180, height: 780, minWidth: 420, minHeight: 520, title: 'Astra' });
  win.on('close', (e) => {
    if (quitting || !host) return;
    e.preventDefault(); // сервер продолжает работать, окно прячется к часам
    win.hide();
    if (!trayNoted && Notification.isSupported()) {
      trayNoted = true;
      new Notification({ title: 'Astra', body: t('trayNote'), icon: ICON }).show();
    }
  });
  win.on('closed', () => { win = null; app.quit(); });
  win.webContents.on('did-fail-load', (_, code, __, url, isMain) => {
    if (isMain && code !== -3 && !isHome(url)) lostPage();
  });
  // Когда компьютер друга выключен, Cloudflare отвечает своей страницей с ошибкой.
  win.webContents.on('did-navigate', (_, url, code) => { if (!isHome(url) && code >= 500) lostPage(); });
}

// ---------- друг: запомненный сервер ----------

let waiting = null; // null | 'search' | 'offline'
const friend = createFriend({
  getConfig: () => config, save, relays, currentOrigin: () => (config.mode === 'join' ? chatOrigin : null),
  onWaiting(offline) {
    waiting = offline ? 'offline' : 'search';
    if (isHome(win.webContents.getURL()) && !chatOrigin) notifyPages(); else showHome();
  },
  onOpen(origin) { waiting = null; openChat(origin, `${origin}/`); },
});

function lostPage() {
  if (config.mode === 'join' && config.beacon) { chatOrigin = null; friend.resume(); }
  else showHome(t('noServer'));
}

function showHome(error = '') {
  chatOrigin = null;
  homeError = error;
  win.loadURL(HOME);
  refreshMenu();
}

function openChat(origin, url) {
  chatOrigin = origin;
  homeError = '';
  win.loadURL(url).catch(() => {}); // о неудаче сообщит did-fail-load
  refreshMenu();
}

function openHostChat() {
  const origin = `http://127.0.0.1:${host.port}`;
  const code = host.app.ownerInvite(); // есть, только пока никто не зарегистрирован
  openChat(origin, code ? `${origin}/invite/${code}` : `${origin}/`);
}

function openPanel() {
  if (panel) { panel.show(); panel.focus(); return; }
  panel = makeWindow({ width: 520, height: 720, minWidth: 420, title: `Astra: ${t('panelTitle')}`, parent: win, autoHideMenuBar: true });
  panel.setMenu(null);
  panel.on('page-title-updated', (e) => e.preventDefault());
  panel.on('closed', () => { panel = null; });
  panel.loadURL(`${HOME}?panel`);
}

// ---------- показ экрана: выбор, что показать ----------

let picking = null; // { window, sources, done }

async function pickScreen(request, callback) {
  let origin = '';
  try { origin = new URL(request.securityOrigin).origin; } catch { /* откажем */ }
  if (picking || !win || !chatOrigin || origin !== chatOrigin || !request.videoRequested) { callback(null); return; }
  const mine = { window: null, sources: null, done: callback };
  picking = mine;
  const finish = (source) => {
    if (picking !== mine) return;
    picking = null;
    callback(source ? { video: source } : null);
  };
  try {
    mine.sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
    mine.window = makeWindow({ width: 760, height: 620, minWidth: 420, title: 'Astra', parent: win, modal: true, minimizable: false, maximizable: false });
    mine.done = (id) => { finish(mine.sources.find((s) => s.id === id)); mine.window.destroy(); };
    mine.window.setMenu(null);
    mine.window.on('closed', () => finish(null));
    mine.window.loadURL(`${HOME}?picker`);
  } catch (e) { console.error(e); finish(null); }
}

function showMain() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function refreshMenu() {
  const item = (label, click, accelerator) => ({ label: t(label), click, accelerator });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: t('menuServer'), submenu: [
      ...(host ? [item('menuAccess', openPanel)] : []),
      ...(chatOrigin ? [item('menuSwitch', switchServer)] : []),
      ...(chatOrigin ? [{ type: 'separator' }] : []),
      ...(updates?.state.supported ? [item('menuUpdate', () => { updateLater = false; updates.check(true); })] : []),
      { label: `Astra ${app.getVersion()}`, enabled: false },
      { type: 'separator' },
      item('menuQuit', () => app.quit()),
    ] },
    { label: t('menuView'), submenu: [
      { role: 'reload', label: t('menuReload') },
      { type: 'separator' },
      { role: 'zoomIn', label: t('menuZoomIn'), accelerator: 'CmdOrCtrl+=' },
      { role: 'zoomOut', label: t('menuZoomOut') },
      { role: 'resetZoom', label: t('menuZoomReset') },
      { type: 'separator' },
      { role: 'togglefullscreen', label: t('menuFull') },
    ] },
  ]));

  if (host && !tray) {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
    tray.setToolTip('Astra');
    tray.on('click', showMain);
  } else if (!host && tray) { tray.destroy(); tray = null; }
  tray?.setContextMenu(Menu.buildFromTemplate([
    item('trayOpen', showMain), item('menuAccess', () => { showMain(); openPanel(); }),
    { type: 'separator' }, item('menuQuit', () => app.quit()),
  ]));
}

// ---------- обновление ----------

let updates = null, updateLater = false;

// Полоска с кнопкой рисуется поверх любой страницы: и чата, и окна запуска.
function updateBar() {
  const s = updates?.state;
  if (!s || ['idle'].includes(s.status) || (s.status === 'available' && updateLater)) return null;
  const text = t({
    checking: 'updChecking', latest: 'updLatest', available: 'updAvailable',
    loading: 'updLoading', installing: 'updInstalling', error: 'updError',
  }[s.status]).replace('{version}', s.status === 'latest' ? app.getVersion() : s.version).replace('{percent}', s.percent);
  return {
    text,
    install: s.status === 'available' ? t('updInstall') : '',
    close: ['available', 'latest', 'error'].includes(s.status) ? t('updLater') : '',
  };
}
const showUpdateBar = () => win?.webContents.send('astra:update-bar', updateBar());

function closeUpdateBar() {
  if (updates.state.status === 'available') updateLater = true;
  else updates.state.status = 'idle';
  showUpdateBar();
}

async function installUpdate() {
  if (updates.state.status !== 'available') return;
  if (host) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', message: t('updAsk'), detail: t(config.permanentUrl ? 'updAskText' : 'updAskTemp'),
      buttons: [t('updInstall'), t('cancel')], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (response !== 0) return;
  }
  updates.install();
}

function notifyPages() {
  for (const w of [win, panel]) if (w && isHome(w.webContents.getURL())) w.webContents.send('astra:update');
}

async function switchServer() {
  if (host) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', message: t('stopAsk'), detail: t('stopText'),
      buttons: [t('stop'), t('cancel')], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (response !== 0) return;
    panel?.close();
    await stopHost();
  }
  friend.stop();
  waiting = null;
  save({ mode: null });
  showHome();
}

// ---------- действия со страницы запуска и панели ----------

async function join_(raw) {
  const target = parseAddress(raw);
  if (target.error) return { error: t(target.error) };
  try {
    const res = await net.fetch(`${target.origin}/api/meta`, { signal: AbortSignal.timeout(12_000), redirect: 'error' });
    const meta = await res.json();
    if (!res.ok || typeof meta?.name !== 'string') throw new Error('not astra');
  } catch { return { error: t('noServer') }; }
  friend.stop();
  waiting = null;
  // Новая ссылка на знакомый сервер: заходим под своим именем, а не регистрируемся заново.
  if (await sameServer(target.origin, config.beacon)) {
    await carrySession(config.serverUrl, target.origin);
    save({ mode: 'join', serverUrl: target.origin });
    openChat(target.origin, `${target.origin}/`);
  } else {
    save({ mode: 'join', serverUrl: target.origin, beacon: null });
    openChat(target.origin, target.url);
  }
  friend.remember(target.origin);
  return {};
}

const actions = {
  setLang: (code) => { if (TEXTS[code]) { save({ lang: code }); refreshMenu(); notifyPages(); } return {}; },
  join: join_,
  resume() { save({ mode: 'join' }); friend.resume(); return {}; },
  forget: () => switchServer().then(() => ({})),
  async host(share) {
    save({ mode: 'host', share: !!share });
    try { await startHost(); } catch (e) {
      console.error(e);
      save({ mode: null });
      return { error: `${t('startFailed')}: ${e.message}` };
    }
    openHostChat();
    return {};
  },
  async import() {
    const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    if (picked.canceled) return {};
    const folder = [picked.filePaths[0], join(picked.filePaths[0], 'data')].find((d) => existsSync(join(d, 'chat.db')));
    if (!folder) return { error: t('importMissing') };
    if (folder === dataDir) return { ok: t('importDone') };
    if (existsSync(join(dataDir, 'chat.db'))) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', message: t('importReplace'), buttons: [t('replace'), t('cancel')], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (response !== 0) return {};
      renameSync(dataDir, `${dataDir}-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    }
    mkdirSync(dataDir, { recursive: true });
    // Рядом с базой могут лежать ещё не влитые в неё свежие записи.
    for (const f of ['chat.db', 'chat.db-wal']) {
      if (existsSync(join(folder, f))) copyFileSync(join(folder, f), join(dataDir, f));
    }
    if (existsSync(join(folder, 'uploads'))) cpSync(join(folder, 'uploads'), join(dataDir, 'uploads'), { recursive: true });
    return { ok: t('importDone') };
  },
  share(on) { save({ share: !!on }); if (host) applyAccess(); return {}; },
  permanent(raw) {
    if (!String(raw).trim()) save({ permanentUrl: '' });
    else {
      const target = parseAddress(raw);
      if (target.error) return { error: t(target.error) };
      if (!target.origin.startsWith('https:')) return { error: t('needHttps') };
      save({ permanentUrl: target.origin });
    }
    if (host) applyAccess();
    return { ok: t('saved') };
  },
  async reset(name) {
    const done = await host?.app.resetPassword(String(name));
    return done ? { ok: t('resetDone').replace('{name}', done.name), password: done.password } : { error: t('resetMissing') };
  },
  copy(text) { clipboard.writeText(String(text)); return {}; },
  sources: () => ({
    list: (picking?.sources ?? []).filter((s) => !s.thumbnail.isEmpty() || s.id.startsWith('screen'))
      .map((s) => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen'), image: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL() })),
  }),
  pick(id) { picking?.done(id); return {}; },
  openData() { shell.openPath(dataDir); return {}; },
};

const trusted = (e) => e.senderFrame && e.senderFrame === e.sender.mainFrame && isHome(e.senderFrame.url);
ipcMain.handle('astra:get', (e) => {
  if (!trusted(e)) throw new Error('denied');
  return {
    text: TEXTS[lang()], lang: lang(), theme: theme(), error: homeError, access,
    share: config.share, permanentUrl: config.permanentUrl, serverUrl: config.serverUrl,
    address: access === 'on' ? (config.permanentUrl || tunnel?.url || '') : '',
    port: host?.port ?? 3000, hasData: existsSync(join(dataDir, 'chat.db')), waiting, canResume: !!config.beacon && config.mode !== 'join',
  };
});
ipcMain.handle('astra:run', (e, action, arg) => {
  if (!trusted(e) || !Object.hasOwn(actions, action)) throw new Error('denied');
  return actions[action](arg);
});
ipcMain.on('astra:lang-now', (e) => { e.returnValue = lang(); });
// Настройки чата браузер хранит отдельно для каждого адреса. Держим копию, чтобы они пережили переезд сервера.
const PREFS = ['mic', 'sounds', 'screen', 'emoji', 'picker', 'no-members', 'fold-text', 'fold-voice', 'theme', 'volumes'];
const isChat = (e) => { try { return !!chatOrigin && new URL(e.senderFrame.url).origin === chatOrigin; } catch { return false; } };
ipcMain.on('astra:prefs-now', (e) => { e.returnValue = isChat(e) ? config.prefs : {}; });
ipcMain.on('astra:prefs', (e, prefs) => {
  if (!isChat(e) || !prefs || typeof prefs !== 'object') return;
  const before = theme();
  save({ prefs: Object.fromEntries(PREFS.filter((k) => typeof prefs[k] === 'string' && prefs[k].length < 4000).map((k) => [k, prefs[k]])) });
  if (theme() !== before) applyTheme();
});
ipcMain.on('astra:lang', (_, code) => { if (TEXTS[code] && code !== config.lang) actions.setLang(code); });

const fromMain = (e) => !!win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
ipcMain.on('astra:update-ready', (e) => { if (fromMain(e)) showUpdateBar(); });
ipcMain.on('astra:update-install', (e) => { if (fromMain(e)) installUpdate(); });
ipcMain.on('astra:update-close', (e) => { if (fromMain(e)) closeUpdateBar(); });

// ---------- запуск и выход ----------

app.on('second-instance', showMain);
app.on('window-all-closed', () => app.quit());

let cleaned = false;
app.on('before-quit', (e) => {
  quitting = true;
  if (cleaned || !host) return;
  e.preventDefault();
  stopHost().catch(console.error).finally(() => { cleaned = true; app.quit(); });
});

app.whenReady().then(async () => {
  if (!TEXTS[config.lang]) {
    const codes = app.getPreferredSystemLanguages().map((x) => x.slice(0, 2).toLowerCase());
    save({ lang: codes.find((c) => TEXTS[c]) ?? 'en' });
  }
  applyTheme();
  // Микрофон получает только открытый сейчас сервер, всё остальное запрещено.
  const allowed = (permission, origin, details) => {
    let same = false;
    try { same = !!chatOrigin && new URL(origin).origin === chatOrigin; } catch { /* нет */ }
    if (!same) return false;
    if (permission === 'media') return !(details?.mediaTypes ?? [details?.mediaType]).includes('video');
    return ['clipboard-sanitized-write', 'display-capture', 'fullscreen', 'speaker-selection'].includes(permission);
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, done, details) =>
    done(allowed(permission, details.securityOrigin || details.requestingUrl || wc.getURL(), details)));
  session.defaultSession.setPermissionCheckHandler((_, permission, origin, details) => allowed(permission, origin, details));

  session.defaultSession.setDisplayMediaRequestHandler(pickScreen);
  // Появилась cookie входа — значит, друг вошёл. Самое время запомнить сервер.
  session.defaultSession.cookies.on('changed', (_, c, __, removed) => {
    if (removed || c.name !== 'session' || config.mode !== 'join' || !chatOrigin) return;
    if (c.domain.replace(/^\./, '') === new URL(chatOrigin).hostname) friend.remember(chatOrigin);
  });

  updates = createUpdates({
    onChange: showUpdateBar,
    // Сначала спокойно закрываем чат и базу, потом запускается установщик.
    beforeInstall: async () => { quitting = true; await stopHost(); cleaned = true; },
  });

  createMain();
  refreshMenu();
  if (config.mode === 'host') {
    const r = await actions.host(config.share);
    if (r.error) showHome(r.error);
  } else if (config.mode === 'join' && config.beacon) {
    friend.resume();
  } else if (config.mode === 'join' && config.serverUrl) {
    const r = await join_(config.serverUrl);
    if (r.error) showHome(r.error);
  } else showHome();
});
