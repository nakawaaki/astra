import { createVoice } from './voice.js';
import { changeSettings, devices, micSettings, openMic } from './audio.js';
import { EMOJI, QUICK, onlyEmoji } from './emoji.js';
import { button, fillIcons, icon } from './icons.js';
import { SOUND_NAMES, changeSounds, play, soundFor, soundSettings } from './sounds.js';
import { createStickerPanel, stickerView } from './stickers.js';
import { LANGS, getLang, setLang, t, translatePage } from './i18n.js';

const $ = (sel, root = document) => root.querySelector(sel);

// Весь текст попадает на страницу через textContent, поэтому
// чужое сообщение не может вставить в неё код.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

async function api(method, path, body, raw = false) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body && !raw ? { 'Content-Type': 'application/json' } : {},
      body: raw ? body : body && JSON.stringify(body),
    });
  } catch {
    throw new Error(t('err.network'));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(t(`err.${data.error ?? 'server'}`, data.params)), { status: res.status, code: data.error });
  return data;
}

let toastTimer;
function toast(message, good = false) {
  const box = $('#toast');
  box.classList.toggle('good', good === true);
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 4000);
}
const attempt = (fn) => async (...args) => {
  try { return await fn(...args); } catch (e) { toast(e.message); }
};

// Картинка участника, а если её нет — первая буква имени. status добавляет точку «в сети»,
// view — нажатие открывает картинку крупно.
function avatar(name, id, { status = false, view = false } = {}) {
  const picture = members.find((m) => m.id === id)?.avatar;
  const src = `/api/avatars/${picture}`;
  const face = picture ? el('img', { src, alt: '', draggable: false }) : [...name][0].toUpperCase();
  const node = view && picture
    ? el('button', { type: 'button', className: 'avatar', title: t('avatar.view', { name }), ariaLabel: t('avatar.view', { name }), onclick: () => openImage(src, true) }, face)
    : el('span', { className: `avatar h${id % 7}`, ariaHidden: 'true' }, face);
  if (status) node.append(el('i', { className: online.has(id) ? 'dot on' : 'dot' }));
  return node;
}

// Окно с картинкой. face — это картинка профиля, она показывается одного размера.
function openImage(src, face = false) {
  const img = $('#image-full');
  img.removeAttribute('src'); // прежняя картинка не должна мелькнуть
  img.src = src;
  img.classList.toggle('face', face);
  $('#image-dialog').showModal();
}

function confirmAction(title, text, button) {
  const d = $('#confirm-dialog');
  $('h3', d).textContent = title;
  $('p', d).textContent = text;
  $('[value=yes]', d).textContent = button;
  d.returnValue = 'no';
  d.showModal();
  return new Promise((done) => d.addEventListener('close', () => done(d.returnValue === 'yes'), { once: true }));
}

// ---------- вход и регистрация ----------

let appName = 'Astra';
let inviteValid = false;
const inviteCode = () => /^\/invite\/([\w-]+)$/.exec(location.pathname)?.[1];

function renderAuth() {
  const code = inviteCode();
  $('#auth-lead').textContent = t(!code ? 'auth.leadLogin' : inviteValid ? 'auth.leadInvite' : 'auth.leadExpired');
  $('#auth-form .primary').textContent = t(code ? 'auth.join' : 'auth.login');
  $('#auth-form .error').textContent = '';
}

async function showAuth() {
  const code = inviteCode();
  const form = $('#auth-form');
  const button = $('.primary', form);
  $('#auth').hidden = false;
  $('#chat').hidden = true;
  document.title = appName;

  inviteValid = false;
  if (code) {
    try { inviteValid = (await api('GET', `/invite/${code}`)).valid; } catch (e) { toast(e.message); }
  }
  $('#auth-fields').hidden = !!code && !inviteValid;
  renderAuth();
  form.elements.password.autocomplete = code ? 'new-password' : 'current-password';
  form.elements.password.minLength = code ? 8 : 0;
  $('#auth-switch').hidden = !code;

  form.onsubmit = async (e) => {
    e.preventDefault();
    const error = $('.error', form);
    error.textContent = '';
    button.disabled = true;
    try {
      await api('POST', code ? '/register' : '/login', {
        code, name: form.elements.name.value, password: form.elements.password.value,
      });
      form.reset();
      history.replaceState(null, '', '/');
      await start();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
}

// ---------- состояние чата ----------

let me, publicUrl, desktop, socket, reconnectTimer;
let channels = [], members = [], online = new Set();   // channels — только текстовые
let voiceChannels = [];
let current = null;      // id открытого канала
let messages = [];       // сообщения открытого канала по возрастанию id
let hasMore = false, loadingOlder = false, loadToken = 0;
const drafts = new Map();
const replies = new Map(); // канал -> сообщение, на которое пишем ответ

const log = $('#log'), input = $('#text');
const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
const looking = () => document.visibilityState === 'visible' && document.hasFocus();

async function start() {
  try {
    await loadState();
  } catch (e) {
    if (e.status === 401) return showAuth();
    toast(e.message);
    setTimeout(start, 3000);
    return;
  }
  if (location.pathname !== '/') history.replaceState(null, '', '/');
  $('#auth').hidden = true;
  $('#chat').hidden = false;
  connect();
  await openChannel(savedChannel() ?? channels[0].id);
}

async function loadState() {
  const s = await api('GET', '/state');
  ({ me, publicUrl, desktop, members } = s);
  channels = s.channels.filter((c) => c.kind === 'text');
  voiceChannels = s.channels.filter((c) => c.kind === 'voice');
  online = new Set(s.online);
  for (const id of ['add-channel', 'add-voice', 'open-invites']) $(`#${id}`).hidden = !me.isOwner;
  renderChannels();
  renderMe();
  renderMembers();
  voice.setParticipants(s.voice);
}

function savedChannel() {
  try {
    const id = Number(localStorage.getItem('channel'));
    return channels.some((c) => c.id === id) ? id : null;
  } catch { return null; }
}

// ---------- события в реальном времени ----------

function connect() {
  clearTimeout(reconnectTimer);
  if (socket && socket.readyState <= 1) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  socket = ws;
  ws.onopen = attempt(async () => {
    // После подключения перечитываем всё, что могли пропустить.
    $('#offline').hidden = true;
    await loadState();
    voice.onSocketOpen();
    stickers.handle({ type: 'stickers' });
    if (!channels.some((c) => c.id === current)) await openChannel(channels[0].id);
    else await openChannel(current, true);
  });
  ws.onmessage = (e) => (typeof e.data === 'string' ? handle(JSON.parse(e.data)) : voice.onPacket(e.data));
  ws.onclose = (e) => {
    if (socket !== ws) return;
    if (e.code === 4001) { location.assign('/'); return; } // вышли или исключены
    $('#offline').hidden = false;
    voice.onSocketClose();
    reconnectTimer = setTimeout(async () => {
      try { await api('GET', '/state'); connect(); }
      catch (err) { if (err.status === 401) location.assign('/'); else ws.onclose({}); }
    }, 2000);
  };
}

function handle(event) {
  const channel = (id) => channels.find((c) => c.id === id);
  switch (event.type) {
    case 'message': {
      const m = event.message;
      if (m.channelId === current) {
        const stick = atBottom() || m.userId === me.id;
        addMessage(m);
        if (stick) log.scrollTop = log.scrollHeight;
        else $('#to-bottom').hidden = false;
      }
      if (m.userId !== me.id && channel(m.channelId)) {
        if (m.channelId === current && looking() && atBottom()) markRead();
        else { channel(m.channelId).unread++; renderChannels(); }
      }
      break;
    }
    case 'message-deleted':
      if (event.channelId === current) {
        const top = log.scrollTop;
        messages = messages.filter((m) => m.id !== event.id);
        for (const m of messages) if (m.reply?.id === event.id) m.reply = { id: event.id, gone: true };
        renderLog();
        log.scrollTop = top;
      }
      if (replies.get(event.channelId)?.id === event.id) setReply(null, event.channelId);
      break;
    case 'reactions': {
      const m = messages.find((x) => x.id === event.id);
      if (!m) break;
      m.reactions = event.reactions;
      const stick = atBottom();
      log.querySelector(`[data-id="${m.id}"] .reactions`)?.replaceWith(reactionRow(m));
      if (stick) log.scrollTop = log.scrollHeight;
      break;
    }
    case 'channel': {
      const list = event.channel.kind === 'voice' ? voiceChannels : channels;
      const existing = list.find((c) => c.id === event.channel.id);
      if (existing) existing.name = event.channel.name;
      else list.push({ ...event.channel, unread: 0 });
      renderChannels();
      renderVoice();
      break;
    }
    case 'channel-deleted':
      channels = channels.filter((c) => c.id !== event.id);
      voiceChannels = voiceChannels.filter((c) => c.id !== event.id);
      renderVoice();
      if (current === event.id) attempt(openChannel)(channels[0].id);
      else renderChannels();
      break;
    case 'member':
      if (!members.some((m) => m.id === event.member.id)) members.push(event.member);
      renderMembers();
      break;
    case 'member-removed':
      members = members.filter((m) => m.id !== event.id);
      renderMembers();
      break;
    case 'online':
      online = new Set(event.ids);
      renderMembers();
      renderMe();
      break;
    case 'avatar': {
      const m = members.find((x) => x.id === event.userId);
      if (!m) break;
      m.avatar = event.avatar;
      if (m.id === me.id) me.avatar = event.avatar;
      const top = log.scrollTop, stick = atBottom();
      renderMe();
      renderMembers();
      renderVoice();
      if (messages.length) renderLog();
      log.scrollTop = stick ? log.scrollHeight : top;
      break;
    }
    case 'renamed': {
      for (const x of [members.find((m) => m.id === event.userId), me.id === event.userId ? me : null]) if (x) x.name = event.name;
      for (const m of [...messages, ...replies.values()]) {
        if (m.userId === event.userId) m.author = event.name;
        if (m.reply?.userId === event.userId) m.reply.author = event.name;
      }
      renderReply();
      const top = log.scrollTop, stick = atBottom();
      renderMe();
      renderMembers();
      renderVoice();
      renderStage();
      if (messages.length) renderLog();
      log.scrollTop = stick ? log.scrollHeight : top;
      break;
    }
    case 'stickers':
    case 'sticker-progress':
      stickers.handle(event);
      break;
    case 'public-url':
      publicUrl = event.publicUrl;
      if (inviteDialog.open) attempt(showInvites)();
      break;
    default:
      voice.handle(event); // voice, voice-joined, voice-ended, signal
  }
}

// ---------- каналы ----------

async function openChannel(id, refresh = false) {
  const token = ++loadToken;
  const stick = !refresh || atBottom();
  if (!refresh) {
    if (current) drafts.set(current, input.value);
    current = id;
    messages = [];
    hasMore = false;
    input.value = drafts.get(id) ?? '';
    fitInput();
    renderReply();
    log.replaceChildren();
    $('#to-bottom').hidden = true;
    try { localStorage.setItem('channel', id); } catch { /* не критично */ }
    renderChannels();
    closePanels();
  }
  const page = await api('GET', `/channels/${id}/messages`);
  if (token !== loadToken) return; // успели переключить канал
  // Событие о новом сообщении могло прийти раньше ответа — не теряем его.
  const newest = page.messages.at(-1)?.id ?? 0;
  messages = [...page.messages, ...messages.filter((m) => m.id > newest)];
  hasMore = page.hasMore;
  renderLog();
  if (stick) log.scrollTop = log.scrollHeight;
  if (looking() && atBottom()) markRead();
}

function markRead() {
  const channel = channels.find((c) => c.id === current);
  const lastId = messages.at(-1)?.id;
  if (!channel || !lastId) return;
  if (channel.unread) { channel.unread = 0; renderChannels(); }
  api('POST', `/channels/${current}/read`, { lastId }).catch(() => {});
}

// Владелец меняет и удаляет каналы карандашом или правой кнопкой мыши.
const manageButton = (c, kind) => (me.isOwner
  ? button('edit', t('channel.manage'), { className: 'icon manage', onclick: () => openChannelDialog(c, kind) }) : null);
const menuFor = (c, kind) => (e) => { if (me.isOwner) { e.preventDefault(); openChannelDialog(c, kind); } };

function renderChannels() {
  $('#channels').replaceChildren(...channels.map((c) => {
    const open = el('button', {
      className: `open ${c.id === current ? 'active' : ''} ${c.unread ? 'unread' : ''}`,
      onclick: () => (c.id === current ? closePanels() : attempt(openChannel)(c.id)),
    }, icon('hash'), el('span', { className: 'name', textContent: c.name }),
    c.unread ? el('span', { className: 'count', textContent: c.unread > 99 ? '99+' : c.unread, ariaLabel: t('channels.unread', { n: c.unread }) }) : null);
    if (c.id === current) open.setAttribute('aria-current', 'true');
    return el('li', { oncontextmenu: menuFor(c, 'text') }, open, manageButton(c, 'text'));
  }));
  const name = channels.find((c) => c.id === current)?.name ?? '';
  $('#room-name').textContent = name;
  input.placeholder = t('chat.placeholder', { name });
  const unread = channels.reduce((n, c) => n + c.unread, 0);
  document.title = `${unread ? `(${unread}) ` : ''}${appName}`;
}

// ---------- сообщения ----------

let dayFmt, timeFmt;
function makeFormats() {
  dayFmt = new Intl.DateTimeFormat(getLang(), { day: 'numeric', month: 'long', year: 'numeric' });
  timeFmt = new Intl.DateTimeFormat(getLang(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}
makeFormats();

function dayLabel(ts) {
  const day = dayFmt.format(ts);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === dayFmt.format(new Date())) return t('chat.today');
  if (day === dayFmt.format(yesterday)) return t('chat.yesterday');
  return day;
}

function linkify(text) {
  return text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,!?;:)\]}»])/g).map((part, i) =>
    (i % 2 ? el('a', { href: part, textContent: part, target: '_blank', rel: 'noopener noreferrer' }) : part));
}

function messageRow(m, prev) {
  const newDay = !prev || dayFmt.format(prev.createdAt) !== dayFmt.format(m.createdAt);
  const first = newDay || !!m.reply || prev.userId !== m.userId || m.createdAt - prev.createdAt > 5 * 60_000;
  const time = el('time', { dateTime: new Date(m.createdAt).toISOString(), textContent: timeFmt.format(m.createdAt) });
  const row = el('div', { className: `msg${first ? ' first' : ''}` });
  if (m.reply) row.append(quote(m.reply));
  if (first) {
    row.append(Object.assign(avatar(m.author, m.userId, { view: true }), { tabIndex: -1 }),
      el('div', { className: 'meta' }, el('span', { className: 'author', textContent: m.author }), time));
  } else {
    time.className = 'side-time';
    row.append(time);
  }
  row.dataset.id = m.id;
  row.append(el('div', { className: 'content' },
    m.text ? el('div', { className: `body${onlyEmoji(m.text) ? ' big' : ''}` }, ...linkify(m.text)) : null,
    m.sticker ? stickerView(m.sticker) : null,
    m.images.length ? el('div', { className: 'images' }, ...m.images.map(imageThumb)) : null,
    reactionRow(m)));
  const acts = el('div', { className: 'acts' },
    ...[...new Set([...recentEmoji(), ...QUICK])].slice(0, 3).map((emoji) => el('button', {
      className: 'fast', textContent: emoji, title: t('chat.react'), ariaLabel: `${t('chat.react')}: ${emoji}`,
      onclick: () => react(m, emoji, !m.reactions.find((r) => r.emoji === emoji)?.userIds.includes(me.id)),
    })),
    button('smile', t('chat.react'), { onclick: (e) => openEmoji(e.currentTarget, (emoji) => react(m, emoji, true), true) }),
    button('reply', t('chat.reply'), { onclick: () => { setReply(m); input.focus(); } }));
  row.append(acts);
  if (m.userId === me.id || me.isOwner) {
    acts.append(button('trash', t('common.delete'), {
      className: 'icon danger',
      onclick: attempt(async () => {
        if (await confirmAction(t('chat.deleteAsk'), t('chat.deleteText'), t('common.delete'))) {
          await api('DELETE', `/messages/${m.id}`);
        }
      }),
    }));
  }
  return newDay ? [el('div', { className: 'day', textContent: dayLabel(m.createdAt) }), row] : [row];
}

// ---------- ответы ----------

const replyText = (r) => (r.text ? r.text.replace(/\s+/g, ' ').slice(0, 200)
  : r.sticker ? `${t('stickers.one')} ${r.sticker.emoji ?? r.sticker}` : t('chat.image'));

function quote(r) {
  if (r.gone) return el('div', { className: 'quote' }, el('i', { textContent: t('chat.replyGone') }));
  return el('div', { className: 'quote' }, el('button', { type: 'button', title: t('chat.replyJump'), onclick: () => attempt(jumpTo)(r.id) },
    el('b', { textContent: r.author }), el('span', { textContent: replyText(r) })));
}

function setReply(m, channel = current) {
  if (m) replies.set(channel, m); else replies.delete(channel);
  renderReply();
}
function renderReply() {
  const m = replies.get(current), bar = $('#reply-bar');
  const stick = atBottom();
  bar.hidden = !m;
  bar.replaceChildren(...(m ? [el('b', { textContent: t('chat.replyTo', { name: m.author }) }), el('span', { textContent: replyText(m) }),
    button('close', t('chat.replyCancel'), { type: 'button', onclick: () => { setReply(null); input.focus(); } })] : []));
  if (stick) log.scrollTop = log.scrollHeight;
}

// Исходное сообщение может быть далеко: догружаем переписку, пока оно не найдётся.
async function jumpTo(id) {
  const channel = current;
  while (channel === current && hasMore && messages[0]?.id > id) {
    const oldest = messages[0].id;
    await loadOlder();
    if (messages[0]?.id === oldest) await new Promise((done) => setTimeout(done, 100)); // уже грузится прокруткой
  }
  const row = channel === current && log.querySelector(`[data-id="${id}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  row.classList.remove('found');
  void row.offsetWidth; // перезапускаем подсветку
  row.classList.add('found');
}

function imageThumb({ id, width, height }) {
  const scale = Math.min(1, 400 / width, 300 / height); // место известно заранее, лента не прыгает
  const src = `/api/files/${id}`;
  return el('button', { className: 'image', title: t('chat.openImage'), onclick: () => openImage(src) },
    el('img', { src, width: Math.max(24, Math.round(width * scale)), height: Math.max(24, Math.round(height * scale)), alt: t('chat.image'), loading: 'lazy' }));
}

const react = attempt((m, emoji, on) => api('POST', `/messages/${m.id}/reactions`, { emoji, on }));

function reactionRow(m) {
  const nameOf = (id) => members.find((x) => x.id === id)?.name ?? '?';
  return el('div', { className: 'reactions' }, ...m.reactions.map(({ emoji, userIds }) => {
    const mine = userIds.includes(me.id);
    return el('button', {
      className: mine ? 'mine' : '', title: userIds.map(nameOf).join(', '), ariaPressed: String(mine),
      onclick: () => react(m, emoji, !mine),
    }, emoji, el('span', { textContent: userIds.length }));
  }));
}

function renderLog() {
  log.replaceChildren(...(messages.length
    ? messages.flatMap((m, i) => messageRow(m, messages[i - 1]))
    : [el('p', { className: 'empty', textContent: t('chat.empty') })]));
}

function addMessage(m) {
  if (messages.some((x) => x.id === m.id)) return;
  const prev = messages.at(-1);
  messages.push(m);
  if (!prev || prev.id > m.id) {
    messages.sort((a, b) => a.id - b.id);
    renderLog();
  } else {
    log.append(...messageRow(m, prev));
  }
}

async function loadOlder() {
  if (!hasMore || loadingOlder || !messages.length) return;
  loadingOlder = true;
  const channel = current;
  try {
    const page = await api('GET', `/channels/${channel}/messages?before=${messages[0].id}`);
    if (channel !== current) return;
    const fromBottom = log.scrollHeight - log.scrollTop;
    const oldest = messages[0]?.id ?? Infinity;
    messages = [...page.messages.filter((m) => m.id < oldest), ...messages];
    hasMore = page.hasMore;
    renderLog();
    log.scrollTop = log.scrollHeight - fromBottom; // остаёмся на том же месте
  } finally {
    loadingOlder = false;
  }
}

log.addEventListener('scroll', () => {
  if (log.scrollTop < 200) attempt(loadOlder)();
  if (atBottom()) {
    $('#to-bottom').hidden = true;
    if (looking() && channels.find((c) => c.id === current)?.unread) markRead();
  }
});
$('#to-bottom').onclick = () => { log.scrollTop = log.scrollHeight; };
window.addEventListener('focus', () => { if (current && atBottom()) markRead(); });

function fitInput() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`;
}
input.addEventListener('input', fitInput);
input.addEventListener('keydown', (e) => {
  const touch = matchMedia('(hover: none)').matches; // на телефоне Enter — новая строка
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touch) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
  if (e.key === 'Escape' && replies.has(current)) setReply(null);
});

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  const channel = current;
  if (sendingImages || (!text && !attachments.length)) return;
  const files = attachments, reply = replies.get(channel);
  setReply(null);
  input.value = '';
  fitInput();
  input.focus();
  try {
    if (files.length) {
      sendingImages = true;
      renderAttachments();
      for (const f of files) {
        f.id ??= (await api('POST', `/uploads?width=${f.width}&height=${f.height}`, f.blob, true)).id;
      }
    }
    const { message } = await api('POST', `/channels/${channel}/messages`, { text, images: files.map((f) => f.id), replyTo: reply?.id });
    if (files.length) clearAttachments();
    if (channel === current) { addMessage(message); log.scrollTop = log.scrollHeight; }
  } catch (err) {
    // Текст не теряем: возвращаем в поле или в черновик канала.
    if (channel === current) { input.value = [text, input.value].filter(Boolean).join('\n'); fitInput(); }
    else drafts.set(channel, text);
    if (reply && err.code !== 'messageGone' && !replies.has(channel)) setReply(reply, channel);
    toast(err.message);
  } finally {
    if (sendingImages) { sendingImages = false; renderAttachments(); }
  }
});

// ---------- картинки ----------

const MAX_IMAGES = 4, MAX_SIDE = 2560;
let attachments = [], sendingImages = false;   // { blob, url, width, height, id? }

// Фото уменьшаем и пересохраняем: заодно из них пропадают скрытые данные, например место съёмки.
async function prepareImage(file) {
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error(t('err.badImage')); }
  const { width, height } = bitmap;
  const asIs = ['image/png', 'image/gif', 'image/webp'].includes(file.type) && file.size <= 10 * 1024 * 1024;
  if (file.type === 'image/gif' || (asIs && Math.max(width, height) <= MAX_SIDE)) {
    bitmap.close();
    if (!asIs) throw new Error(t('err.tooLarge'));
    return { blob: file, width, height };
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const canvas = el('canvas', { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const save = (type) => new Promise((done) => canvas.toBlob(done, type, 0.9));
  // У PNG может быть прозрачный фон, поэтому пробуем оставить PNG.
  let blob = file.type === 'image/jpeg' ? await save('image/jpeg') : await save('image/png');
  if (blob?.size > 10 * 1024 * 1024) blob = await save('image/jpeg');
  if (!blob) throw new Error(t('err.badImage'));
  return { blob, width: canvas.width, height: canvas.height };
}

const addImages = attempt(async (files) => {
  for (const file of files) {
    if (sendingImages) return;
    if (attachments.length >= MAX_IMAGES) throw new Error(t('err.manyImages', { max: MAX_IMAGES }));
    const ready = await prepareImage(file);
    attachments = [...attachments, { ...ready, url: URL.createObjectURL(ready.blob) }];
    renderAttachments();
  }
  input.focus();
});

function clearAttachments() {
  for (const a of attachments) URL.revokeObjectURL(a.url);
  attachments = [];
  renderAttachments();
}

function renderAttachments() {
  const box = $('#attachments');
  box.hidden = !attachments.length;
  box.classList.toggle('sending', sendingImages);
  box.replaceChildren(...attachments.map((a) => el('div', {},
    el('img', { src: a.url, alt: t('chat.image') }),
    el('button', {
      type: 'button', textContent: '×', title: t('chat.removeImage'), ariaLabel: t('chat.removeImage'), disabled: sendingImages,
      onclick: () => { URL.revokeObjectURL(a.url); attachments = attachments.filter((x) => x !== a); renderAttachments(); },
    }))), sendingImages ? el('span', { textContent: t('chat.sendingImages') }) : '');
}

const imagesIn = (data) => [...data?.files ?? []].filter((f) => f.type.startsWith('image/'));
$('#add-image').onclick = () => $('#file').click();
$('#file').onchange = (e) => { addImages([...e.target.files]); e.target.value = ''; };
input.addEventListener('paste', (e) => {
  const files = imagesIn(e.clipboardData);
  // Из таблиц вместе с картинкой приходит текст — тогда вставляем текст.
  if (files.length && !e.clipboardData.getData('text/plain')) { e.preventDefault(); addImages(files); }
});
const room = $('.room');
room.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); room.classList.add('drop'); } });
room.addEventListener('dragleave', (e) => { if (!room.contains(e.relatedTarget)) room.classList.remove('drop'); });
room.addEventListener('drop', (e) => {
  room.classList.remove('drop');
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  addImages(imagesIn(e.dataTransfer));
});
$('#image-dialog').onclick = (e) => { if (e.target.id === 'image-dialog') e.target.close(); };

// ---------- эмодзи ----------

const picker = $('#emoji');
let onEmoji = null, keepOpen = false;

function recentEmoji() {
  try { return JSON.parse(localStorage.getItem('emoji') ?? '[]').filter((e) => typeof e === 'string').slice(0, 16); } catch { return []; }
}
function chooseEmoji(emoji) {
  try { localStorage.setItem('emoji', JSON.stringify([emoji, ...recentEmoji().filter((e) => e !== emoji)].slice(0, 16))); } catch { /* ничего */ }
  onEmoji?.(emoji);
  if (!keepOpen) picker.hidePopover();
}
function showEmoji(list) {
  $('.emoji-grid', picker).replaceChildren(...list.map((e) => el('button', { type: 'button', textContent: e, onclick: () => chooseEmoji(e) })));
  $('.emoji-grid', picker).scrollTop = 0;
}
const stickers = createStickerPanel({
  root: $('#sticker-view'), api, toast, confirm: confirmAction, getMe: () => me,
  onSend: attempt(async (s) => {
    picker.hidePopover();
    const { message } = await api('POST', `/channels/${current}/messages`, { text: '', sticker: s.id, replyTo: replies.get(current)?.id });
    setReply(null, message.channelId);
    if (message.channelId === current) { addMessage(message); log.scrollTop = log.scrollHeight; }
  }),
});
function pickerTab(name) {
  for (const x of ['emoji', 'stickers']) {
    $(`#tab-${x}`).setAttribute('aria-selected', String(x === name));
    $(x === 'emoji' ? '#emoji-view' : '#sticker-view').hidden = x !== name;
  }
  if (name === 'stickers') stickers.open();
  try { localStorage.setItem('picker', name); } catch { /* не запомнится */ }
}
$('#tab-emoji').onclick = () => pickerTab('emoji');
$('#tab-stickers').onclick = () => pickerTab('stickers');

function openEmoji(anchor, done, once) {
  onEmoji = done;
  keepOpen = !once;
  $('.picker-tabs').hidden = once; // реакцией может быть только эмодзи
  let tab = 'emoji';
  if (!once) try { tab = localStorage.getItem('picker') === 'stickers' ? 'stickers' : 'emoji'; } catch { /* эмодзи */ }
  if (once) { $('#emoji-view').hidden = false; $('#sticker-view').hidden = true; } else pickerTab(tab);
  const start = [...new Set([...QUICK, ...recentEmoji()])];
  const tabs = [['🕘', [...start, ...EMOJI[0][1].filter((e) => !start.includes(e))]], ...EMOJI];
  $('.emoji-tabs', picker).replaceChildren(...tabs.map(([icon, list]) => el('button', { type: 'button', textContent: icon, onclick: () => showEmoji(list) })));
  showEmoji(tabs[0][1]);
  picker.showPopover();
  const a = anchor.getBoundingClientRect(), p = picker.getBoundingClientRect();
  const top = a.top - p.height - 8 >= 8 ? a.top - p.height - 8 : Math.min(a.bottom + 8, innerHeight - p.height - 8);
  // Из поля ввода окно растёт вверх: содержимое вкладки стикеров появляется чуть позже и меняет высоту.
  picker.style.top = once ? `${Math.max(8, top)}px` : 'auto';
  picker.style.bottom = once ? 'auto' : `${innerHeight - a.top + 8}px`;
  picker.style.maxHeight = once ? '' : `${a.top - 16}px`;
  picker.style.left = `${Math.max(8, Math.min(a.left, innerWidth - p.width - 8))}px`;
}
$('#add-emoji').onclick = (e) => openEmoji(e.currentTarget, (emoji) => {
  input.setRangeText(emoji, input.selectionStart, input.selectionEnd, 'end');
  fitInput();
}, false);
picker.addEventListener('toggle', (e) => { if (e.newState === 'closed' && keepOpen) input.focus(); });

// ---------- голос ----------

const voice = createVoice({
  send: (event) => { if (socket?.readyState === 1) socket.send(JSON.stringify(event)); },
  congested: () => socket?.readyState !== 1 || socket.bufferedAmount > 200 * 1024,
  sendPacket: (packet) => { if (socket?.readyState === 1 && (packet[0] === 1 || socket.bufferedAmount < 400 * 1024)) socket.send(packet); },
  onScreen: () => { renderStage(); playChange(); },
  getIceServers: async () => (await api('GET', '/ice')).iceServers,
  onChange: () => { renderVoice(); playChange(); },
  onTalking: () => paintTalking(),
  onNotice: toast,
  volumeOf: (userId) => friendVolume(userId) / 100,
});

let voiceKey = '';
function renderVoice() {
  if (!me) return;
  const v = voice.state;
  const key = v.participants.map((p) => p.userId).join();
  if (key !== voiceKey) { voiceKey = key; renderMembers(); }
  $('#voice-channels').replaceChildren(...voiceChannels.map((c) => {
    const people = v.participants.filter((p) => p.channelId === c.id);
    const open = el('button', {
      className: `open${v.channelId === c.id ? ' active' : ''}`,
      onclick: () => { closePanels(); if (v.channelId !== c.id) voice.join(c.id); },
      title: t(v.channelId === c.id ? 'voice.here' : 'voice.join'),
    }, icon('speaker'), el('span', { className: 'name', textContent: c.name }));
    return el('li', { oncontextmenu: menuFor(c, 'voice') }, open, manageButton(c, 'voice'),
      people.length ? el('ul', { className: 'speakers' }, ...people.map((p) => {
        const name = members.find((m) => m.id === p.userId)?.name ?? '?';
        const link = v.links.get(p.peerId);
        const note = link === 'failed' ? 'voice.noteFailed' : link === 'connecting' ? 'voice.noteConnecting'
          : link === 'relay' ? 'voice.noteRelay' : '';
        const quiet = p.deafened ? 'voice.noteDeafened' : p.muted ? 'voice.noteMuted' : '';
        const face = [avatar(name, p.userId), el('span', { className: 'who', textContent: name })];
        const row = el('li', { className: 'person' }, p.userId === me.id ? el('span', { className: 'person-open' }, ...face)
          : el('button', { type: 'button', className: 'person-open', title: t('voice.setVolume', { name }), onclick: (e) => openPerson(p.userId, e.currentTarget) }, ...face),
          note && !(p.sharing && note !== 'voice.noteFailed') ? el('small', { textContent: t(note), className: link === 'failed' ? 'bad' : '', title: link === 'relay' ? t('voice.relayText') : '' }) : null,
          quiet ? el('span', { className: 'state', title: t(quiet), role: 'img', ariaLabel: t(quiet) }, icon(p.deafened ? 'sound' : 'mic', 'slash')) : null,
          p.sharing ? el('button', {
            className: 'live', textContent: t(p.peerId === voice.myPeerId ? 'screen.mine' : v.watching?.peerId === p.peerId ? 'screen.watching' : 'screen.watch'),
            disabled: p.peerId === voice.myPeerId || c.id !== v.channelId || v.watching?.peerId === p.peerId,
            title: c.id !== v.channelId ? t('screen.joinFirst') : '',
            onclick: () => { closePanels(); voice.watchScreen(p.peerId); },
          }) : null);
        row.dataset.peer = p.peerId;
        return row;
      })) : null);
  }));
  paintTalking();

  const here = voiceChannels.find((c) => c.id === v.channelId);
  $('#voice-bar').hidden = !v.channelId;
  $('#voice-status').textContent = t(v.joined ? 'voice.on' : 'voice.connecting');
  $('#voice-status').classList.toggle('wait', !v.joined);
  $('#voice-place').textContent = `${here?.name ?? ''} / ${appName}`;

  const micOff = v.muted || v.deafened;
  const share = { label: t(v.sharing ? 'screen.stop' : 'screen.share'), off: !v.joined };
  for (const [node, name, off, label, click] of [
    [$('#voice-mic'), 'mic', micOff, t(micOff ? 'voice.micOff' : 'voice.micOn'), voice.toggleMute],
    [$('#voice-sound'), 'sound', v.deafened, t(v.deafened ? 'voice.soundOff' : 'voice.soundOn'), voice.toggleDeafen],
  ]) node.replaceWith(button(off ? [name, 'slash'] : name, label, { id: node.id, className: `icon${off ? ' off' : ''}`, ariaPressed: String(off), onclick: click }));
  $('#voice-share span').textContent = share.label;
  $('#voice-share').classList.toggle('on', v.sharing);
  $('#voice-share').disabled = share.off;

  // На телефоне список каналов спрятан, поэтому главное управление — полоской над чатом.
  $('#voice-mini').hidden = !v.channelId;
  $('#voice-mini').replaceChildren(el('span', { textContent: v.joined ? t('voice.in', { name: here?.name }) : t('voice.connecting') }),
    button(micOff ? ['mic', 'slash'] : 'mic', t(micOff ? 'voice.micOff' : 'voice.micOn'), { className: `icon${micOff ? ' off' : ''}`, onclick: voice.toggleMute }),
    button('leave', t('voice.leave'), { className: 'icon danger', onclick: () => voice.leave() }));
  renderMe();
}

// Что прозвучит, решает разница между прошлым и нынешним состоянием.
let heard = null;
function playChange() {
  if (!me) return;
  const v = voice.state;
  const mine = v.joined ? v.channelId : null;
  const people = v.participants.filter((p) => p.channelId === mine && p.userId !== me.id);
  const now = {
    channel: mine, muted: v.muted, deafened: v.deafened, sharing: v.sharing, watching: v.watching?.peerId ?? null,
    people: new Set(people.map((p) => p.userId)), live: new Set(people.filter((p) => p.sharing).map((p) => p.userId)),
  };
  const name = soundFor(heard, now);
  heard = now;
  if (name) play(name);
}

// Громкость каждого друга помним на этом компьютере, другие о ней не знают.
const volumes = (() => {
  try { const v = JSON.parse(localStorage.getItem('volumes') ?? '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
})();
const friendVolume = (id) => (Number.isFinite(volumes[id]) ? Math.min(200, Math.max(0, volumes[id])) : 100);
const personCard = $('#person');
function openPerson(id, anchor) {
  const name = members.find((m) => m.id === id)?.name ?? '?';
  const slider = $('input', personCard), paint = () => { $('output', personCard).textContent = `${slider.value}%`; };
  $('.person-head', personCard).replaceChildren(avatar(name, id, { view: true }), el('b', { textContent: name }));
  slider.value = friendVolume(id);
  paint();
  slider.oninput = () => {
    if (Number(slider.value) === 100) delete volumes[id]; else volumes[id] = Number(slider.value);
    try { localStorage.setItem('volumes', JSON.stringify(volumes)); } catch { /* не запомнится */ }
    paint();
    voice.volumeChanged();
  };
  personCard.showPopover();
  const a = anchor.closest('li').getBoundingClientRect(), p = personCard.getBoundingClientRect();
  const right = a.right + 10 + p.width <= innerWidth - 8;
  personCard.style.left = `${right ? a.right + 10 : Math.max(8, innerWidth - p.width - 8)}px`;
  const top = right ? a.top - 8 : a.bottom + 6;
  personCard.style.top = `${Math.max(8, Math.min(top, innerHeight - p.height - 8))}px`;
}

function renderMe() {
  $('#me-name').textContent = me.name;
  $('#set-name').textContent = $('#name-value').textContent = me.name;
  $('#me-avatar').replaceWith(Object.assign(avatar(me.name, me.id, { status: true }), { id: 'me-avatar' }));
  $('#set-avatar').replaceWith(Object.assign(avatar(me.name, me.id), { id: 'set-avatar' }));
  $('#profile-avatar').replaceWith(Object.assign(avatar(me.name, me.id, { view: true }), { id: 'profile-avatar' }));
  $('#avatar-remove').hidden = !me.avatar;
  $('#me-status').textContent = t(voice.state.joined ? 'members.inVoice' : online.has(me.id) ? 'members.isOnline' : 'members.isOffline');
}

function paintTalking() {
  for (const row of document.querySelectorAll('.speakers li')) {
    row.classList.toggle('talking', voice.state.talking.has(row.dataset.peer));
  }
}
$('#voice-leave').onclick = () => voice.leave();

// ---------- экран ----------

const stage = $('#stage'), stageVideo = $('#stage-video');
function renderStage() {
  const w = voice.state.watching;
  if (!w && document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
  stage.hidden = !w;
  if (stageVideo.srcObject !== (w?.stream ?? null)) {
    stageVideo.srcObject = w?.stream ?? null;
    if (w?.stream) stageVideo.play().catch(() => {});
  }
  // Через сервер картинка рисуется на холсте, напрямую — обычное видео.
  $('#stage-canvas').replaceChildren(...(w?.canvas ? [w.canvas] : []));
  stageVideo.style.visibility = w?.status === 'live' ? '' : 'hidden';
  if (!w) return;
  const who = voice.state.participants.find((p) => p.peerId === w.peerId);
  $('#stage-name').textContent = `${t('screen.of', { name: members.find((m) => m.id === who?.userId)?.name ?? '?' })}${w.status === 'relay' ? ` · ${t('screen.viaServer')}` : ''}`;
  $('#stage-note').textContent = ['live', 'relay'].includes(w.status) ? '' : t(w.status === 'failed' ? 'screen.failed' : 'screen.connecting');
}
$('#stage-close').onclick = () => voice.unwatch();
const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen()).catch(() => {});
$('#stage-full').onclick = toggleFull;
stage.ondblclick = (e) => { if (!e.target.closest('button')) toggleFull(); };
// Первый кадр пришёл напрямую. Событие resize ловит и случай, когда видео уже было запущено.
for (const name of ['loadeddata', 'resize']) stageVideo.addEventListener(name, () => { if (stageVideo.videoWidth > 2) voice.screenLive(); });

const screenDialog = $('#screen-dialog'), screenForm = $('#screen-dialog form');
let screenChoice = { quality: '1080', fps: '30' };
try { screenChoice = { ...screenChoice, ...JSON.parse(localStorage.getItem('screen') ?? '{}') }; } catch { /* по умолчанию */ }
const screenHint = () => { $('#screen-hint').textContent = t(screenForm.elements.fps.value === '60' ? 'screen.hint60' : 'screen.hint30'); };
screenForm.onchange = screenHint;
$('#voice-share').onclick = () => {
  if (voice.state.sharing) { voice.stopShare(); return; }
  if (!navigator.mediaDevices?.getDisplayMedia) { toast(t('screen.unsupported')); return; }
  screenForm.elements.quality.value = screenChoice.quality;
  screenForm.elements.fps.value = screenChoice.fps;
  screenHint();
  screenDialog.showModal();
};
screenForm.onsubmit = attempt(async (e) => {
  e.preventDefault();
  screenChoice = { quality: screenForm.elements.quality.value, fps: screenForm.elements.fps.value };
  try { localStorage.setItem('screen', JSON.stringify(screenChoice)); } catch { /* не запомнится */ }
  screenDialog.close();
  await voice.startShare(Number(screenChoice.quality), Number(screenChoice.fps));
});


// ---------- участники ----------

function renderMembers() {
  const talking = new Set(voice.state.participants.map((p) => p.userId));
  const row = (m) => el('li', { className: online.has(m.id) ? '' : 'away' },
    avatar(m.name, m.id, { status: true, view: true }),
    el('div', { className: 'name' },
      el('span', {}, m.name, m.isOwner ? el('i', { className: 'crown', title: t('members.owner'), role: 'img', ariaLabel: t('members.owner') }, icon('crown')) : ''),
      talking.has(m.id) ? el('small', {}, icon('speaker'), t('members.inVoice')) : null),
    me.isOwner && m.id !== me.id ? button('close', t('members.remove'), {
      className: 'icon kick danger',
      onclick: attempt(async () => {
        if (await confirmAction(t('members.removeAsk', { name: m.name }), t('members.removeText'), t('members.remove'))) {
          await api('DELETE', `/members/${m.id}`);
        }
      }),
    }) : null);
  const sorted = [...members].sort((a, b) => a.name.localeCompare(b.name, getLang()));
  const groups = [['members.online', sorted.filter((m) => online.has(m.id))], ['members.offline', sorted.filter((m) => !online.has(m.id))]];
  $('#members').replaceChildren(...groups.filter(([, list]) => list.length).flatMap(([title, list]) =>
    [el('h3', { textContent: t(title, { n: list.length }) }), el('ul', {}, ...list.map(row))]));
}

// ---------- профиль ----------

function editName(on) {
  $('#name-form').hidden = !on;
  $('#name-value').hidden = $('#name-edit').hidden = on;
  $('#profile-error').textContent = '';
  $('#profile-name').value = me.name;
  if (on) $('#profile-name').select();
}
$('#name-edit').onclick = () => editName(true);
$('#name-cancel').onclick = () => { editName(false); $('#name-edit').focus(); };
$('#name-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/profile', { name: $('#profile-name').value });
    editName(false);
    toast(t('profile.saved'), true);
  } catch (err) { $('#profile-error').textContent = err.message; }
};

$('#avatar-change').onclick = () => $('#avatar-file').click();
$('#avatar-remove').onclick = attempt(() => api('DELETE', '/avatar'));
$('#avatar-file').onchange = attempt(async (e) => {
  const [file] = e.target.files;
  e.target.value = '';
  if (!file) return;
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error(t('err.badImage')); }
  // Вырезаем квадрат из середины и уменьшаем.
  const side = Math.min(bitmap.width, bitmap.height), size = Math.min(512, side); // хватает, чтобы открыть крупно
  const canvas = el('canvas', { width: size, height: size });
  canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close();
  const blob = await new Promise((done) => canvas.toBlob(done, 'image/webp', 0.9));
  await api('POST', '/avatar', blob, true);
});

// ---------- панели и окна ----------

const chat = $('#chat');
function closePanels() { chat.classList.remove('show-channels', 'show-members'); }
$('#show-channels').onclick = () => chat.classList.add('show-channels');
// На широком экране значок прячет список участников, на узком — выдвигает его поверх.
$('#show-members').onclick = () => {
  if (matchMedia('(max-width: 960px)').matches) chat.classList.add('show-members');
  else {
    const hide = chat.classList.toggle('no-members');
    try { localStorage.setItem('no-members', hide ? '1' : ''); } catch { /* не запомнится */ }
  }
};
try { chat.classList.toggle('no-members', localStorage.getItem('no-members') === '1'); } catch { /* показываем */ }
for (const group of document.querySelectorAll('.group')) {
  const key = `fold-${group.dataset.group}`, fold = $('.fold', group);
  const set = (closed) => { group.classList.toggle('closed', closed); fold.setAttribute('aria-expanded', String(!closed)); };
  try { set(localStorage.getItem(key) === '1'); } catch { /* открыто */ }
  fold.onclick = () => {
    const closed = !group.classList.contains('closed');
    set(closed);
    try { localStorage.setItem(key, closed ? '1' : ''); } catch { /* не запомнится */ }
  };
}
$('#shade').onclick = closePanels;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePanels(); });
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

$('#logout').onclick = attempt(async () => { await api('POST', '/logout', {}); location.assign('/'); });

const channelDialog = $('#channel-dialog');
function openChannelDialog(channel, kind = 'text') {
  const form = $('form', channelDialog);
  const error = $('.error', form);
  $('h3', form).textContent = t(channel ? 'channel.edit' : kind === 'voice' ? 'channel.newVoice' : 'channel.new');
  $('[type=submit]', form).textContent = t(channel ? 'common.save' : 'common.create');
  form.elements.name.value = channel?.name ?? '';
  error.textContent = '';
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const name = form.elements.name.value;
      if (channel) await api('PATCH', `/channels/${channel.id}`, { name });
      else {
        const created = (await api('POST', '/channels', { name, kind })).channel;
        handle({ type: 'channel', channel: created });
        if (kind === 'text') attempt(openChannel)(created.id);
      }
      channelDialog.close();
    } catch (err) { error.textContent = err.message; }
  };
  const del = $('[data-delete]', form);
  del.hidden = !channel || (kind === 'text' && channels.length < 2);
  del.onclick = async () => {
    channelDialog.close();
    if (await confirmAction(t('channel.deleteAsk', { name: channel.name }),
      t(kind === 'voice' ? 'channel.deleteVoice' : 'channel.deleteText'), t('channel.delete'))) {
      await attempt(api)('DELETE', `/channels/${channel.id}`);
    }
  };
  channelDialog.showModal();
}
$('#add-channel').onclick = () => openChannelDialog(null);
$('#add-voice').onclick = () => openChannelDialog(null, 'voice');

const inviteDialog = $('#invite-dialog');
const inviteUrl = (code) => `${publicUrl || location.origin}/invite/${code}`;

async function renderInvites() {
  const { invites } = await api('GET', '/invites');
  $('#invites').replaceChildren(...invites.map((i) => {
    const field = el('input', { value: inviteUrl(i.code), readOnly: true, ariaLabel: t('invite.link'), onfocus: () => field.select() });
    const copy = el('button', {
      type: 'button', className: 'quiet', textContent: t('invite.copy'),
      onclick: async () => {
        // На http-адресах домашней сети новый способ недоступен, там работает старый.
        try { await navigator.clipboard.writeText(field.value); }
        catch { field.select(); if (!document.execCommand('copy')) return toast(t('invite.copyFail')); }
        copy.textContent = t('invite.copied');
        setTimeout(() => { copy.textContent = t('invite.copy'); }, 1500);
      },
    });
    return el('li', {}, field, copy,
      el('button', {
        type: 'button', className: 'danger', textContent: t('invite.revoke'),
        onclick: attempt(async () => { await api('DELETE', `/invites/${i.code}`); await renderInvites(); }),
      }),
      el('small', { textContent: `${t(i.maxUses ? 'invite.usedOf' : 'invite.used', { uses: i.uses, max: i.maxUses })}, ${i.expiresAt ? t('invite.until', { date: dayFmt.format(i.expiresAt) }) : t('invite.noEnd')}` }));
  }));
}
async function showInvites() {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  $('#local-note').hidden = !!publicUrl || !local;
  $('#local-note').textContent = t(desktop ? 'invite.desktopNote' : 'invite.localNote');
  await renderInvites();
}
$('#open-invites').onclick = attempt(async () => {
  $('.error', inviteDialog).textContent = '';
  await showInvites();
  inviteDialog.showModal();
});
$('form', inviteDialog).onsubmit = async (e) => {
  e.preventDefault();
  const { uses, days } = e.target.elements;
  try {
    await api('POST', '/invites', { maxUses: Number(uses.value) || null, days: Number(days.value) || null });
    await renderInvites();
  } catch (err) { $('.error', inviteDialog).textContent = err.message; }
};

// ---------- настройки и язык ----------

const settingsDialog = $('#settings-dialog'), micBox = $('#mic-settings');
let testMic = null, testTimer = null;   // микрофон, открытый только для проверки

// Разделы: слева список, справа одна страница. У больших страниц есть подразделы.
const PAGES = { account: 'settings.account', voice: 'settings.voice', sounds: 'sounds.title', look: 'settings.look', language: 'settings.language' };
const setScroll = $('.set-scroll');
let page = 'account';
function showPage(name) {
  if (page !== name) stopTest();
  page = name;
  for (const s of setScroll.querySelectorAll('section')) s.hidden = s.dataset.page !== name;
  for (const b of settingsDialog.querySelectorAll('.set-link[data-page]')) b.toggleAttribute('aria-current', b.dataset.page === name);
  for (const s of settingsDialog.querySelectorAll('.set-subs')) s.hidden = s.dataset.for !== name;
  $('#set-title').textContent = t(PAGES[name]);
  setScroll.scrollTop = 0;
  markPart();
}
const parts = () => [...setScroll.querySelectorAll('section:not([hidden]) h4[data-part]')];
function markPart(name) {
  const line = setScroll.getBoundingClientRect().top + 80;
  const seen = parts().filter((h) => h.getBoundingClientRect().top <= line).at(-1) ?? parts()[0];
  for (const b of settingsDialog.querySelectorAll('.set-subs button')) b.toggleAttribute('aria-current', b.dataset.part === (name ?? seen?.dataset.part));
}
let jumped = 0; // последний подраздел может не дойти до верха, поэтому после нажатия верим нажатию
setScroll.addEventListener('scroll', () => { if (performance.now() - jumped > 150) markPart(); });
for (const b of settingsDialog.querySelectorAll('nav [data-page]')) b.onclick = () => showPage(b.dataset.page);
for (const b of settingsDialog.querySelectorAll('.set-subs button')) {
  b.onclick = () => {
    jumped = performance.now();
    parts().find((h) => h.dataset.part === b.dataset.part)?.scrollIntoView({ block: 'start' });
    markPart(b.dataset.part);
  };
}

const soundBox = $('#sound-settings');
const paintSounds = () => { $('#sounds-volume').textContent = `${soundSettings.volume}%`; };
soundBox.addEventListener('input', ({ target }) => {
  if (target.type === 'range') changeSounds({ volume: Number(target.value) });
  else changeSounds({ off: SOUND_NAMES.filter((n) => (n === target.name ? !target.checked : soundSettings.off.includes(n))) });
  paintSounds();
});
// Включили звук или сменили громкость — сразу слышно, что получилось.
soundBox.addEventListener('change', ({ target }) => {
  const name = target.type === 'range' ? SOUND_NAMES.find((n) => !soundSettings.off.includes(n)) : target.name;
  if (name) play(name);
});

function openSettings(name) {
  editName(false);
  for (const n of SOUND_NAMES) soundBox.querySelector(`[name=${n}]`).checked = !soundSettings.off.includes(n);
  soundBox.querySelector('[name=volume]').value = soundSettings.volume;
  paintSounds();
  for (const n of ['echo', 'gain']) micField(n).checked = micSettings[n];
  micBox.querySelector(`[name=noise][value=${micSettings.noise}]`).checked = true;
  micField('volume').value = micSettings.volume;
  micField('strength').value = micSettings.strength;
  paintMic();
  $('.error', micBox).textContent = '';
  fillDevices();
  renderTest();
  settingsDialog.showModal();
  showPage(name);
  setScroll.focus();
}
$('#open-settings').onclick = () => openSettings(page);
$('#open-profile').onclick = () => openSettings('account');
settingsDialog.addEventListener('mousedown', (e) => { if (e.target === settingsDialog) settingsDialog.close(); });

const themeNow = () => document.documentElement.dataset.theme;
function paintTheme() {
  const input = $(`#themes [value=${themeNow()}]`);
  if (input) input.checked = true;
  $('meta[name=theme-color]').content = getComputedStyle(document.documentElement).getPropertyValue('--deep').trim();
}
$('#themes').onchange = (e) => {
  try { localStorage.setItem('theme', e.target.value); } catch { /* не запомнится */ }
  document.documentElement.dataset.theme = e.target.value;
  paintTheme();
};
paintTheme();
function paintMic() {
  $('#mic-volume').textContent = `${micSettings.volume}%`;
  $('#mic-strength').textContent = `${micSettings.strength}%`;
  $('#strength-row').hidden = micSettings.noise !== 'smart';
}
const micField = (name) => micBox.querySelector(`[name=${name}]`);

async function fillDevices() {
  const { inputs, outputs } = await devices().catch(() => ({ inputs: [], outputs: [] }));
  for (const [name, list] of [['input', inputs], ['output', outputs]]) {
    micField(name).replaceChildren(el('option', { value: '', textContent: t('mic.default') }),
      ...list.map((d, i) => el('option', { value: d.deviceId, textContent: d.label || `${t(`mic.${name}`)} ${i + 1}` })));
    micField(name).value = list.some((d) => d.deviceId === micSettings[name]) ? micSettings[name] : '';
  }
  $('#output-row').hidden = !outputs.length;
}
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (settingsDialog.open) fillDevices(); });

// Изменения действуют сразу, в том числе посреди разговора.
micBox.addEventListener('input', async (e) => {
  const f = e.target;
  if (!f.name) return;
  const value = f.type === 'checkbox' ? f.checked : f.type === 'range' ? Number(f.value) : f.value;
  changeSettings({ [f.name]: value, ...(f.tagName === 'SELECT' ? { [`${f.name}Label`]: f.selectedOptions[0]?.textContent ?? '' } : {}) });
  paintMic();
  $('.error', micBox).textContent = '';
  if (f.name === 'output') { voice.outputChanged(); return; }
  try {
    for (const m of [voice.mic, testMic]) if (m) { if (f.name === 'volume') m.applyVolume(); else if (f.name === 'strength') m.applyStrength(); else await m.rebuild(); }
  } catch (err) { $('.error', micBox).textContent = err.message; }
});

function renderTest() {
  $('#mic-test').textContent = t(testMic ? 'mic.testStop' : 'mic.test');
  $('#mic-note').hidden = !testMic;
}
function stopTest() {
  clearInterval(testTimer);
  testMic?.close();
  testMic = null;
  $('#mic-level').style.width = '0';
  renderTest();
}
$('#mic-test').onclick = async (e) => {
  if (testMic) { stopTest(); return; }
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const opened = await openMic({ onLost: stopTest, onNotice: toast });
    if (!settingsDialog.open) { opened.close(); return; }
    testMic = opened;
    voice.outputChanged();
    testMic.listen(true);
    fillDevices(); // после разрешения браузер показывает названия устройств
    testTimer = setInterval(() => { $('#mic-level').style.width = `${Math.min(100, Math.sqrt(testMic.level.value()) * 160)}%`; }, 60);
  } catch (err) { $('.error', micBox).textContent = err.message; }
  finally { button.disabled = false; renderTest(); }
};
settingsDialog.addEventListener('close', stopTest);

function applyLanguage() {
  translatePage();
  makeFormats();
  for (const s of document.querySelectorAll('.language')) s.value = getLang();
  $(`#languages [value=${getLang()}]`).checked = true;
  $('#set-title').textContent = t(PAGES[page]);
  renderAuth();
  if (!me) return;
  const top = log.scrollTop, stick = atBottom();
  renderChannels();
  renderMe();
  renderMembers();
  renderVoice();
  renderStage();
  renderTest();
  renderAttachments();
  renderReply();
  if (settingsDialog.open) fillDevices();
  stickers.render();
  if (messages.length) renderLog();
  else if ($('.empty', log)) $('.empty', log).textContent = t('chat.empty');
  log.scrollTop = stick ? log.scrollHeight : top;
}

for (const select of document.querySelectorAll('.language')) {
  select.append(...Object.entries(LANGS).map(([value, textContent]) => el('option', { value, textContent, lang: value })));
  select.onchange = () => { setLang(select.value); applyLanguage(); };
}
$('#languages').append(...Object.entries(LANGS).map(([value, name]) => el('label', { className: 'check' },
  el('input', { type: 'radio', name: 'language', value }), el('b', { textContent: name, lang: value }))));
$('#languages').onchange = (e) => { setLang(e.target.value); applyLanguage(); };
// Язык или тему сменили в другой вкладке — меняем и здесь.
window.addEventListener('storage', (e) => {
  if (e.key === 'lang' && e.newValue) { setLang(e.newValue); applyLanguage(); }
  if (e.key === 'theme' && $(`#themes [value="${CSS.escape(e.newValue ?? '')}"]`)) { document.documentElement.dataset.theme = e.newValue; paintTheme(); }
});

// ---------- запуск ----------

fillIcons();
applyLanguage();

try { appName = (await api('GET', '/meta')).name; } catch { /* останется имя по умолчанию */ }
for (const n of document.querySelectorAll('.app-name')) n.textContent = appName;
await start();
