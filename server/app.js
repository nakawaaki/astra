import http from 'node:http';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { createIdentity, prove } from './beacon.js';
import { openDb } from './db.js';
import { TelegramError, packName, readSticker, telegram } from './telegram.js';
import {
  checkPassword, hashPassword, hashToken, makeLimiter, nameKey, newInviteCode, newToken,
} from './auth.js';

const DAY = 24 * 60 * 60 * 1000;
const SESSION_MS = 90 * DAY; // отсчитывается от последнего захода
const MAX_PACKS = 50;
const PAGE = 50;
const MAX_TEXT = 4000;
const MAX_BODY = 32 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_REACTIONS = 20; // разных эмодзи под одним сообщением
const MAX_VOICE = 10; // участники соединяются каждый с каждым, больше потянет не всякий интернет

const file = (name, type, extra = {}) => ({
  extra,
  body: readFileSync(new URL(`../public/${name}`, import.meta.url)),
  type: type.startsWith('text/') ? `${type}; charset=utf-8` : type,
});
const STATIC = {
  '/': file('index.html', 'text/html'),
  '/app.js': file('app.js', 'text/javascript'),
  '/i18n.js': file('i18n.js', 'text/javascript'),
  '/icon.png': file('icon.png', 'image/png'),
  '/emoji.js': file('emoji.js', 'text/javascript'),
  '/audio.js': file('audio.js', 'text/javascript'),
  '/audio-worklet.js': file('audio-worklet.js', 'text/javascript'),
  '/vendor/rnnoise-worklet.js': file('vendor/rnnoise-worklet.js', 'text/javascript'),
  '/vendor/rnnoise.wasm': file('vendor/rnnoise.wasm', 'application/wasm'),
  '/vendor/deepfilter-worklet.js': file('vendor/deepfilter-worklet.js', 'text/javascript'),
  // Файл уже сжат. Номер в адресе меняем вместе с файлом, поэтому хранить его можно сколько угодно.
  '/vendor/deepfilter-1.wasm': file('vendor/deepfilter.wasm.br', 'application/wasm', { 'Content-Encoding': 'br', 'Cache-Control': 'public, max-age=31536000, immutable' }),
  '/sounds.js': file('sounds.js', 'text/javascript'),
  '/stickers.js': file('stickers.js', 'text/javascript'),
  '/vendor/lottie.js': file('vendor/lottie.js', 'text/javascript'),
  '/video-relay.js': file('video-relay.js', 'text/javascript'),
  '/icons.js': file('icons.js', 'text/javascript'),
  '/vendor/LICENSES.txt': file('vendor/LICENSES.txt', 'text/plain'),
  '/voice.js': file('voice.js', 'text/javascript'),
  '/theme.js': file('theme.js', 'text/javascript'),
  '/style.css': file('style.css', 'text/css'),
};

// Тип картинки определяем по содержимому, а не по тому, что прислал браузер.
function imageType(b) {
  const at = (from, to) => b.toString('latin1', from, to);
  if (at(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (at(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(at(0, 6))) return 'image/gif';
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

class HttpError extends Error {
  constructor(status, code, params) { super(code); Object.assign(this, { status, code, params }); }
}
// Сервер отдаёт код ошибки, а текст на нужном языке подставляет страница (public/i18n.js, ключи err.*).
const fail = (status, code, params) => { throw new HttpError(status, code, params); };

export function createApp({ dataDir, appName = 'Astra', publicUrl = '', trustProxy = false, turnHost = '', turnSecret = '', desktop = false, telegramApi }) {
  const db = openDb(dataDir);
  const q = (sql) => db.prepare(sql);
  const sockets = new Set(); // у каждого ws есть .userId, .tokenHash и .voice

  const loginLimit = makeLimiter(10, 10 * 60 * 1000);
  const registerLimit = makeLimiter(20, 10 * 60 * 1000);
  const messageLimit = makeLimiter(10, 10 * 1000);
  const uploadLimit = makeLimiter(20, 60 * 1000);
  const reactionLimit = makeLimiter(30, 10 * 1000);

  const setting = (key) => q('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  const saveSetting = (key, value) => q('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));

  // По этому ключу друзья находят сервер, даже если его адрес сменился (см. beacon.js).
  const identity = JSON.parse(setting('identity') ?? 'null') ?? createIdentity();
  if (!setting('identity')) saveSetting('identity', JSON.stringify(identity));

  const uploadDir = join(dataDir, 'uploads');
  mkdirSync(uploadDir, { recursive: true });
  const removeFiles = (rows) => { for (const { id } of rows) rmSync(join(uploadDir, id), { force: true }); };
  // Картинки, которые загрузили, но так и не отправили, не копим.
  q('DELETE FROM files WHERE message_id IS NULL AND created_at < ?').run(Date.now() - DAY);
  dropUnusedStickers();
  const known = new Set(q(`SELECT id FROM files UNION SELECT id FROM avatars UNION SELECT id FROM stickers
    UNION SELECT thumb FROM stickers WHERE thumb IS NOT NULL`).all().map((f) => f.id));
  removeFiles(readdirSync(uploadDir).filter((id) => /^[\w-]{32}$/.test(id) && !known.has(id)).map((id) => ({ id })));

  // ---------- общие помощники ----------

  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  const clientIp = (req) =>
    (trustProxy && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress;

  const readToken = (req) =>
    /(?:^|;\s*)session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];

  function currentSession(req) {
    const token = readToken(req);
    if (!token) return null;
    const tokenHash = hashToken(token);
    const user = q(`SELECT u.id, u.name, u.is_owner AS isOwner, (SELECT id FROM avatars WHERE user_id = u.id) AS avatar FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.removed = 0`).get(tokenHash, Date.now());
    return user ? { user: { ...user, isOwner: !!user.isOwner }, tokenHash } : null;
  }

  // Запросы с чужих сайтов отклоняем: Origin обязан совпадать с нашим адресом.
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return false;
    if (publicUrl && origin === new URL(publicUrl).origin) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }

  // Secure только на внешнем https-адресе, чтобы вход работал и на localhost, и в домашней сети.
  const cookie = (req, value, maxAge) => {
    const secure = publicUrl.startsWith('https://')
      && (req.headers.host === new URL(publicUrl).host || req.headers.origin === new URL(publicUrl).origin);
    return `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  };

  function startSession(req, res, userId) {
    const token = newToken();
    q('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    q('INSERT INTO sessions VALUES (?, ?, ?)').run(hashToken(token), userId, Date.now() + SESSION_MS);
    res.setHeader('Set-Cookie', cookie(req, token, SESSION_MS / 1000));
  }

  const usableInvite = (code) => q(`SELECT * FROM invites WHERE code = ?
    AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR uses < max_uses)`)
    .get(String(code ?? ''), Date.now());

  function send(ws, event) { if (ws.readyState === 1) ws.send(JSON.stringify(event)); }
  function broadcast(event) { for (const ws of sockets) send(ws, event); }
  const onlineIds = () => [...new Set([...sockets].map((ws) => ws.userId))];
  const broadcastOnline = () => broadcast({ type: 'online', ids: onlineIds() });

  // Стикеры удалённых паков храним, только пока они есть в чьих-то сообщениях.
  function dropUnusedStickers() {
    const rows = q(`SELECT s.id, s.thumb FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id
      WHERE p.name IS NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE sticker = s.id)`).all();
    for (const { id } of rows) q('DELETE FROM stickers WHERE id = ?').run(id);
    q('DELETE FROM sticker_packs WHERE name IS NULL AND NOT EXISTS (SELECT 1 FROM stickers WHERE pack_id = sticker_packs.id)').run();
    removeFiles(rows.flatMap((r) => [{ id: r.id }, ...(r.thumb ? [{ id: r.thumb }] : [])]));
  }

  const MESSAGE = `SELECT m.id, m.channel_id AS channelId, m.user_id AS userId, u.name AS author,
    m.text, m.sticker, m.reply_to AS replyTo, m.created_at AS createdAt FROM messages m JOIN users u ON u.id = m.user_id`;

  const reactionsOf = (messageId) => {
    const byEmoji = new Map();
    for (const r of q('SELECT emoji, user_id FROM reactions WHERE message_id = ? ORDER BY created_at, rowid').all(messageId)) {
      byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.user_id]);
    }
    return [...byEmoji].map(([emoji, userIds]) => ({ emoji, userIds }));
  };
  // Короткая выдержка из сообщения, на которое ответили.
  const replyOf = (id) => {
    const r = q(`SELECT m.id, m.user_id AS userId, u.name AS author, substr(m.text, 1, 200) AS text,
      (SELECT emoji FROM stickers WHERE id = m.sticker) AS sticker,
      (SELECT COUNT(*) FROM files WHERE message_id = m.id) AS images
      FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(id);
    return r ?? { id, gone: true };
  };
  const withExtras = ({ replyTo, ...m }) => ({
    ...m,
    reply: replyTo ? replyOf(replyTo) : null,
    sticker: m.sticker ? q('SELECT id, kind, emoji, thumb FROM stickers WHERE id = ?').get(m.sticker) ?? null : null,
    images: q('SELECT id, width, height FROM files WHERE message_id = ? ORDER BY rowid').all(m.id),
    reactions: reactionsOf(m.id),
  });

  const channelOr404 = (id) =>
    q('SELECT id, name, kind FROM channels WHERE id = ?').get(id) ?? fail(404, 'channelNotFound');
  const textChannelOr404 = (id) => {
    const c = channelOr404(id);
    return c.kind === 'text' ? c : fail(404, 'voiceChannel');
  };

  function cleanName(raw) {
    const name = String(raw ?? '').normalize('NFKC').trim();
    if (!/^[\p{L}\p{N}_.\- ]{2,24}$/u.test(name)) {
      fail(400, 'badName');
    }
    return name.replace(/ +/g, ' ');
  }

  function cleanChannel(raw, exceptId = 0) {
    const name = String(raw ?? '').normalize('NFKC').toLowerCase().replace(/^[\s#]+/, '').trim().replace(/\s+/g, '-');
    if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(name)) {
      fail(400, 'badChannelName');
    }
    if (q('SELECT 1 FROM channels WHERE name = ? AND id != ?').get(name, exceptId)) {
      fail(409, 'channelTaken');
    }
    return name;
  }

  function checkNewPassword(p) {
    if (typeof p !== 'string' || p.length < 8 || p.length > 200) fail(400, 'badPassword');
    return p;
  }

  // ---------- маршруты ----------
  // access: 'any' — без входа, 'user' — после входа, 'owner' — только владелец

  const routes = [];
  const route = (method, path, access, handler, { raw = 0 } = {}) => {
    routes.push({ raw, method, access, handler, re: new RegExp(`^${path.replace(/:id/g, '(\\d+)').replace(/:code/g, '([\\w-]+)')}$`) });
  };

  route('GET', '/api/meta', 'any', () => ({ name: appName }));

  route('GET', '/api/invite/:code', 'any', ({ arg }) => ({ valid: !!usableInvite(arg) }));

  route('POST', '/api/register', 'any', async ({ req, res, body }) => {
    if (!registerLimit(clientIp(req))) fail(429, 'tooManyAttempts');
    if (!usableInvite(body.code)) fail(403, 'badInvite');
    const name = cleanName(body.name);
    const hash = await hashPassword(checkNewPassword(body.password));
    const user = transaction(() => {
      // Проверяем ещё раз: пока считался хеш, приглашением мог воспользоваться другой.
      const invite = usableInvite(body.code) ?? fail(403, 'badInvite');
      if (q('SELECT 1 FROM users WHERE name_key = ?').get(nameKey(name))) fail(409, 'nameTaken');
      const isOwner = q('SELECT 1 FROM users LIMIT 1').get() ? 0 : 1; // первый — владелец
      const id = Number(q('INSERT INTO users (name, name_key, password, is_owner, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(name, nameKey(name), hash, isOwner, Date.now()).lastInsertRowid);
      q('UPDATE invites SET uses = uses + 1 WHERE code = ?').run(invite.code);
      // Старая история не должна светиться новичку как непрочитанная.
      q(`INSERT INTO reads SELECT ?, c.id, COALESCE((SELECT MAX(id) FROM messages WHERE channel_id = c.id), 0)
         FROM channels c`).run(id);
      return { id, name, isOwner: !!isOwner };
    });
    startSession(req, res, user.id);
    broadcast({ type: 'member', member: user });
    return { user };
  });

  route('POST', '/api/login', 'any', async ({ req, res, body }) => {
    const key = nameKey(String(body.name ?? '').trim().replace(/ +/g, ' ').slice(0, 100));
    if (!loginLimit(`${clientIp(req)}|${key}`)) fail(429, 'tooManyAttempts');
    const row = q('SELECT id, password FROM users WHERE name_key = ? AND removed = 0').get(key);
    const ok = await checkPassword(String(body.password ?? '').slice(0, 200), row?.password);
    if (!ok) fail(401, 'wrongLogin');
    startSession(req, res, row.id);
    return {};
  });

  route('POST', '/api/logout', 'user', ({ req, res, session }) => {
    q('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash);
    res.setHeader('Set-Cookie', cookie(req, '', 0));
    for (const ws of sockets) if (ws.tokenHash === session.tokenHash) ws.close(4001);
    return {};
  });

  // Кто заходит хотя бы раз в 90 дней, тому не нужно снова вводить пароль.
  function prolong(req, res, tokenHash) {
    const next = Date.now() + SESSION_MS;
    const done = q('UPDATE sessions SET expires_at = ? WHERE token_hash = ? AND expires_at < ?').run(next, tokenHash, next - DAY);
    if (done.changes) res.setHeader('Set-Cookie', cookie(req, readToken(req), SESSION_MS / 1000));
  }

  // Ключ маячка получают только вошедшие участники.
  route('GET', '/api/beacon', 'user', () => ({ beacon: desktop ? { pub: identity.pub, key: identity.key } : null }));

  // Подписываем только собственный адрес, иначе ответ можно было бы предъявить от чужого имени.
  const proveLimit = makeLimiter(30, 60 * 1000);
  route('GET', '/api/prove/:code', 'any', ({ req, arg }) => {
    if (!proveLimit(clientIp(req))) fail(429, 'tooFast');
    if (arg.length < 16 || arg.length > 64) fail(400, 'badRequest');
    const own = publicUrl ? new URL(publicUrl).origin : `http://${req.socket.localAddress}:${req.socket.localPort}`;
    return { sig: prove(identity, arg, own) };
  });

  route('POST', '/api/profile', 'user', ({ body, user }) => {
    const name = cleanName(body.name);
    if (q('SELECT 1 FROM users WHERE name_key = ? AND id != ?').get(nameKey(name), user.id)) fail(409, 'nameTaken');
    q('UPDATE users SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey(name), user.id);
    broadcast({ type: 'renamed', userId: user.id, name });
    return { name };
  });

  // ---------- стикеры ----------

  route('GET', '/api/stickers', 'user', () => ({
    telegram: !!setting('telegram'),
    packs: q(`SELECT id, name, title, added_by AS addedBy FROM sticker_packs WHERE name IS NOT NULL ORDER BY id`).all()
      .map((p) => ({ ...p, stickers: q('SELECT id, kind, emoji, thumb FROM stickers WHERE pack_id = ? ORDER BY position').all(p.id) })),
  }));

  route('POST', '/api/telegram', 'owner', async ({ body }) => {
    const token = String(body.token ?? '').trim();
    if (!/^\d{5,20}:[\w-]{30,60}$/.test(token)) fail(400, 'telegramToken');
    try { await telegram(token, telegramApi).check(); } catch (e) { fail(400, e.code ?? 'telegramOffline'); }
    saveSetting('telegram', token);
    broadcast({ type: 'stickers' });
    return {};
  });

  const importing = new Set();
  route('POST', '/api/stickers', 'user', async ({ body, user }) => {
    if (!setting('telegram')) fail(400, 'telegramNone');
    const name = packName(body.link) ?? fail(400, 'packLink');
    const id = name.toLowerCase();
    const exists = () => q('SELECT 1 FROM sticker_packs WHERE lower(name) = ?').get(id);
    if (exists()) fail(409, 'packExists');
    if (importing.size) fail(409, 'packBusy');
    if (q('SELECT COUNT(*) AS n FROM sticker_packs WHERE name IS NOT NULL').get().n >= MAX_PACKS) fail(400, 'manyPacks', { max: MAX_PACKS });
    importing.add(id);
    const api = telegram(setting('telegram'), telegramApi);
    let set;
    try { set = await api.pack(name); } catch (e) { importing.delete(id); fail(400, e instanceof TelegramError ? e.code : 'telegramFailed'); }
    // Пак качается минуту и дольше, поэтому отвечаем сразу, а о ходе загрузки сообщаем событиями.
    loadPack(api, set, user).catch((e) => {
      if (!(e instanceof TelegramError)) console.error('Стикеры:', e.name);
      broadcast({ type: 'sticker-progress', error: e instanceof TelegramError ? e.code : 'telegramFailed', userId: user.id });
    }).finally(() => importing.delete(id));
    return { title: set.title, total: set.stickers.length };
  });

  async function loadPack(api, set, user) {
    const list = set.stickers.slice(0, 200);
    const ready = new Array(list.length), saved = [];
    let next = 0, done = 0, failed = null, told = 0;
    const store = (data) => { const id = randomBytes(24).toString('base64url'); writeFileSync(join(uploadDir, id), data); saved.push({ id }); return id; };
    const worker = async () => {
      while (next < list.length && !failed && !closing) {
        const i = next++;
        try {
          const s = list[i];
          const main = await readSticker(await api.download(s.file_id));
          if (main) {
            let thumb = null;
            if (main.kind !== 'image' && s.thumbnail) thumb = await readSticker(await api.download(s.thumbnail.file_id)).catch(() => null);
            if (thumb?.kind !== 'image') thumb = null;
            ready[i] = { ...main, emoji: String(s.emoji ?? '').slice(0, 16), id: store(main.data), thumb: thumb && store(thumb.data), thumbMime: thumb?.mime ?? null };
          }
        } catch (e) { failed = e; }
        done++;
        if (Date.now() - told > 300) { told = Date.now(); broadcast({ type: 'sticker-progress', title: set.title, done, total: list.length, userId: user.id }); }
      }
    };
    await Promise.all(Array.from({ length: 5 }, worker));
    if (closing) return;
    const good = ready.filter(Boolean);
    if (failed || !good.length) { removeFiles(saved); throw failed ?? new TelegramError('packNotFound'); }
    transaction(() => {
      const pack = q('INSERT INTO sticker_packs (name, title, added_by, created_at) VALUES (?, ?, ?, ?)')
        .run(set.name, String(set.title).slice(0, 128), user.id, Date.now()).lastInsertRowid;
      good.forEach((s, i) => q('INSERT INTO stickers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(s.id, pack, i, s.emoji, s.kind, s.mime, s.thumb, s.thumbMime));
    });
    broadcast({ type: 'sticker-progress', finished: true, userId: user.id });
    broadcast({ type: 'stickers' });
  }

  route('DELETE', '/api/stickers/:id', 'user', ({ arg, user }) => {
    const p = q('SELECT added_by FROM sticker_packs WHERE id = ? AND name IS NOT NULL').get(arg) ?? fail(404, 'packNotFound');
    if (p.added_by !== user.id && !user.isOwner) fail(403, 'notYourPack');
    q('UPDATE sticker_packs SET name = NULL WHERE id = ?').run(arg);
    dropUnusedStickers();
    broadcast({ type: 'stickers' });
    return {};
  });

  route('GET', '/api/sticker/:code', 'user', async ({ arg, res }) => {
    const mime = q('SELECT mime FROM stickers WHERE id = ?').get(arg)?.mime
      ?? q('SELECT thumb_mime AS mime FROM stickers WHERE thumb = ?').get(arg)?.mime ?? fail(404, 'notFound');
    const data = await readFile(join(uploadDir, arg)).catch(() => fail(404, 'notFound'));
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.end(data);
  });

  route('GET', '/api/state', 'user', ({ req, res, session, user }) => (prolong(req, res, session.tokenHash), {
    me: user,
    publicUrl,
    desktop,
    channels: q(`SELECT c.id, c.name, c.kind, (SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id AND m.user_id != ?1
      AND m.id > COALESCE((SELECT last_id FROM reads WHERE user_id = ?1 AND channel_id = c.id), 0)) AS unread
      FROM channels c ORDER BY c.id`).all(user.id),
    members: q(`SELECT id, name, is_owner AS isOwner, (SELECT id FROM avatars WHERE user_id = users.id) AS avatar
      FROM users WHERE removed = 0 ORDER BY name_key`).all()
      .map((m) => ({ ...m, isOwner: !!m.isOwner })),
    online: onlineIds(),
    voice: voiceList(),
  }));

  // Адреса для голосового соединения. STUN подсказывает браузеру его внешний адрес,
  // TURN (если настроен) пересылает звук, когда напрямую соединиться нельзя.
  route('GET', '/api/ice', 'user', ({ user }) => {
    const iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
    if (turnHost && turnSecret) {
      const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:${user.id}`;
      const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
      const urls = ['udp', 'tcp'].map((t) => `turn:${turnHost}:3478?transport=${t}`);
      iceServers.push({ urls, username, credential });
    }
    return { iceServers };
  });

  route('GET', '/api/channels/:id/messages', 'user', ({ arg, url }) => {
    textChannelOr404(arg);
    const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
    const rows = q(`${MESSAGE} WHERE m.channel_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
      .all(arg, before, PAGE + 1);
    return { hasMore: rows.length > PAGE, messages: rows.slice(0, PAGE).reverse().map(withExtras) };
  });

  route('POST', '/api/channels/:id/messages', 'user', ({ arg, body, user }) => {
    textChannelOr404(arg);
    const text = String(body.text ?? '').trim();
    const images = Array.isArray(body.images) ? [...new Set(body.images.map(String))] : [];
    const sticker = body.sticker == null ? null : String(body.sticker);
    if (sticker && !q('SELECT 1 FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id WHERE s.id = ? AND p.name IS NOT NULL').get(sticker)) {
      fail(400, 'stickerGone');
    }
    if (!text && !images.length && !sticker) fail(400, 'emptyMessage');
    if (images.length > MAX_IMAGES) fail(400, 'manyImages', { max: MAX_IMAGES });
    if (text.length > MAX_TEXT) fail(400, 'longMessage', { max: MAX_TEXT });
    const replyTo = body.replyTo == null ? null : Number(body.replyTo);
    if (replyTo !== null && !(Number.isSafeInteger(replyTo) && q('SELECT 1 FROM messages WHERE id = ? AND channel_id = ?').get(replyTo, arg))) {
      fail(404, 'messageGone');
    }
    if (!messageLimit(user.id)) fail(429, 'tooFast');
    const id = transaction(() => {
      const added = q('INSERT INTO messages (channel_id, user_id, text, created_at, sticker, reply_to) VALUES (?, ?, ?, ?, ?, ?)')
        .run(arg, user.id, text, Date.now(), sticker, replyTo).lastInsertRowid;
      for (const image of images) {
        const done = q('UPDATE files SET message_id = ? WHERE id = ? AND user_id = ? AND message_id IS NULL').run(added, image, user.id);
        if (!done.changes) fail(400, 'imageGone');
      }
      return added;
    });
    const message = withExtras(q(`${MESSAGE} WHERE m.id = ?`).get(id));
    broadcast({ type: 'message', message });
    return { message };
  });

  route('POST', '/api/uploads', 'user', ({ raw, url, user }) => {
    if (!uploadLimit(user.id)) fail(429, 'tooFast');
    const mime = imageType(raw) ?? fail(415, 'badImage');
    const size = (name) => {
      const n = Number(url.searchParams.get(name));
      return Number.isInteger(n) && n > 0 && n <= 20000 ? n : fail(400, 'badImage');
    };
    const [width, height] = [size('width'), size('height')];
    const id = randomBytes(24).toString('base64url');
    writeFileSync(join(uploadDir, id), raw);
    q('INSERT INTO files (id, user_id, mime, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, user.id, mime, width, height, Date.now());
    return { id, width, height };
  }, { raw: MAX_IMAGE });

  route('GET', '/api/files/:code', 'user', async ({ arg, res, user }) => {
    const f = q('SELECT mime FROM files WHERE id = ? AND (message_id IS NOT NULL OR user_id = ?)').get(arg, user.id)
      ?? fail(404, 'notFound');
    const data = await readFile(join(uploadDir, arg)).catch(() => fail(404, 'notFound'));
    res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.end(data);
  });

  function setAvatar(user, id, mime) {
    removeFiles(q('SELECT id FROM avatars WHERE user_id = ?').all(user.id));
    q('DELETE FROM avatars WHERE user_id = ?').run(user.id);
    if (id) q('INSERT INTO avatars (user_id, id, mime) VALUES (?, ?, ?)').run(user.id, id, mime);
    broadcast({ type: 'avatar', userId: user.id, avatar: id });
    return { avatar: id };
  }

  route('POST', '/api/avatar', 'user', ({ raw, user }) => {
    if (!uploadLimit(user.id)) fail(429, 'tooFast');
    const mime = imageType(raw) ?? fail(415, 'badImage');
    const id = randomBytes(24).toString('base64url');
    writeFileSync(join(uploadDir, id), raw);
    return setAvatar(user, id, mime);
  }, { raw: 512 * 1024 });

  route('DELETE', '/api/avatar', 'user', ({ user }) => setAvatar(user, null));

  route('GET', '/api/avatars/:code', 'user', async ({ arg, res }) => {
    const a = q('SELECT mime FROM avatars WHERE id = ?').get(arg) ?? fail(404, 'notFound');
    const data = await readFile(join(uploadDir, arg)).catch(() => fail(404, 'notFound'));
    res.writeHead(200, { 'Content-Type': a.mime, 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.end(data);
  });

  route('POST', '/api/messages/:id/reactions', 'user', ({ arg, body, user }) => {
    const m = q('SELECT id, channel_id FROM messages WHERE id = ?').get(arg) ?? fail(404, 'messageGone');
    const emoji = String(body.emoji ?? '');
    if (emoji.length > 32 || !/^\p{RGI_Emoji}$/v.test(emoji)) fail(400, 'badRequest');
    if (!reactionLimit(user.id)) fail(429, 'tooFast');
    if (body.on) {
      const now = reactionsOf(m.id);
      if (now.length >= MAX_REACTIONS && !now.some((r) => r.emoji === emoji)) fail(400, 'manyReactions', { max: MAX_REACTIONS });
      q('INSERT OR IGNORE INTO reactions VALUES (?, ?, ?, ?)').run(m.id, user.id, emoji, Date.now());
    } else q('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(m.id, user.id, emoji);
    broadcast({ type: 'reactions', id: m.id, channelId: m.channel_id, reactions: reactionsOf(m.id) });
    return {};
  });

  route('POST', '/api/channels/:id/read', 'user', ({ arg, body, user }) => {
    textChannelOr404(arg);
    const lastId = Number(body.lastId);
    if (!Number.isSafeInteger(lastId) || lastId < 0) fail(400, 'badRequest');
    q(`INSERT INTO reads VALUES (?, ?, ?) ON CONFLICT (user_id, channel_id)
       DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`).run(user.id, arg, lastId);
    return {};
  });

  route('DELETE', '/api/messages/:id', 'user', ({ arg, user }) => {
    const m = q('SELECT id, user_id, channel_id FROM messages WHERE id = ?').get(arg) ?? fail(404, 'messageGone');
    if (m.user_id !== user.id && !user.isOwner) fail(403, 'notYourMessage');
    const files = q('SELECT id FROM files WHERE message_id = ?').all(arg);
    q('DELETE FROM messages WHERE id = ?').run(arg);
    removeFiles(files);
    broadcast({ type: 'message-deleted', id: m.id, channelId: m.channel_id });
    return {};
  });

  route('POST', '/api/channels', 'owner', ({ body }) => {
    const name = cleanChannel(body.name);
    const kind = body.kind === 'voice' ? 'voice' : 'text';
    const id = Number(q('INSERT INTO channels (name, created_at, kind) VALUES (?, ?, ?)')
      .run(name, Date.now(), kind).lastInsertRowid);
    const channel = { id, name, kind };
    broadcast({ type: 'channel', channel });
    return { channel };
  });

  route('PATCH', '/api/channels/:id', 'owner', ({ arg, body }) => {
    const { id, kind } = channelOr404(arg);
    const channel = { id, name: cleanChannel(body.name, id), kind };
    q('UPDATE channels SET name = ? WHERE id = ?').run(channel.name, id);
    broadcast({ type: 'channel', channel });
    return { channel };
  });

  route('DELETE', '/api/channels/:id', 'owner', ({ arg }) => {
    const { id, kind } = channelOr404(arg);
    if (kind === 'text' && q("SELECT COUNT(*) AS n FROM channels WHERE kind = 'text'").get().n < 2) {
      fail(400, 'lastChannel');
    }
    const files = q('SELECT f.id FROM files f JOIN messages m ON m.id = f.message_id WHERE m.channel_id = ?').all(id);
    q('DELETE FROM channels WHERE id = ?').run(id);
    removeFiles(files);
    for (const ws of sockets) if (ws.voice?.channelId === id) leaveVoice(ws, 'voiceDeleted');
    broadcast({ type: 'channel-deleted', id });
    return {};
  });

  route('GET', '/api/invites', 'owner', () => ({
    invites: q(`SELECT code, uses, max_uses AS maxUses, expires_at AS expiresAt FROM invites
      WHERE (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR uses < max_uses)
      ORDER BY created_at DESC`).all(Date.now()),
  }));

  route('POST', '/api/invites', 'owner', ({ body, user }) => {
    const number = (v, max) => {
      if (v == null) return null;
      if (!Number.isInteger(v) || v < 1 || v > max) fail(400, 'badRequest');
      return v;
    };
    const maxUses = number(body.maxUses, 1000);
    const days = number(body.days, 365);
    const code = newInviteCode();
    q('INSERT INTO invites (code, created_by, max_uses, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(code, user.id, maxUses, days && Date.now() + days * DAY, Date.now());
    return { code };
  });

  route('DELETE', '/api/invites/:code', 'owner', ({ arg }) => {
    q('DELETE FROM invites WHERE code = ?').run(arg);
    return {};
  });

  route('DELETE', '/api/members/:id', 'owner', ({ arg, user }) => {
    const id = Number(arg);
    if (id === user.id) fail(400, 'cannotRemoveSelf');
    if (!q('UPDATE users SET removed = 1 WHERE id = ? AND removed = 0').run(id).changes) fail(404, 'memberNotFound');
    q('DELETE FROM sessions WHERE user_id = ?').run(id);
    for (const ws of sockets) if (ws.userId === id) ws.close(4001);
    broadcast({ type: 'member-removed', id });
    return {};
  });

  // ---------- HTTP ----------

  async function readBytes(req, max) {
    if (Number(req.headers['content-length']) > max) fail(413, 'tooLarge');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) fail(413, 'tooLarge');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function readBody(req) {
    if (!/^application\/json/i.test(req.headers['content-type'] ?? '')) fail(415, 'badRequest');
    const bytes = await readBytes(req, MAX_BODY);
    try {
      const data = JSON.parse(bytes.toString('utf8'));
      if (data && typeof data === 'object') return data;
    } catch { /* ниже */ }
    fail(400, 'badRequest');
  }

  function reply(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://local');
      const path = url.pathname;

      if (!path.startsWith('/api/')) {
        const asset = STATIC[path.startsWith('/invite/') ? '/' : path];
        if (!asset || req.method !== 'GET') { res.writeHead(404).end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-cache', ...asset.extra }).end(asset.body);
        return;
      }

      for (const r of routes) {
        const match = r.method === req.method && r.re.exec(path);
        if (!match) continue;
        if (req.method !== 'GET' && !sameOrigin(req)) fail(403, 'foreignOrigin');
        const session = currentSession(req);
        if (r.access !== 'any' && !session) fail(401, 'needLogin');
        if (r.access === 'owner' && !session.user.isOwner) fail(403, 'ownerOnly');
        const raw = r.raw ? await readBytes(req, r.raw) : null;
        const body = !raw && ['POST', 'PATCH'].includes(req.method) ? await readBody(req) : {};
        const data = await r.handler({ req, res, url, body, raw, arg: match[1], session, user: session?.user });
        if (!res.headersSent) reply(res, 200, data);
        return;
      }
      fail(404, 'notFound');
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      if (!res.headersSent) reply(res, e.status ?? 500, { error: e.code && e.status ? e.code : 'server', params: e.params });
      else res.end();
    }
  });

  // ---------- голос ----------
  // Звук идёт между браузерами напрямую и в зашифрованном виде.
  // Сервер лишь хранит, кто в каком канале, и передаёт служебные сообщения для соединения.
  // Если двоим не удалось соединиться напрямую, сжатый звук между ними идёт через сервер (relay).
  let nextRid = 1; // короткий номер участника в звуковых пакетах

  function voiceList() {
    return [...sockets].filter((ws) => ws.voice).map((ws) => ({ userId: ws.userId, ...ws.voice }));
  }
  const broadcastVoice = () => broadcast({ type: 'voice', participants: voiceList() });

  function leaveVoice(ws, reason) {
    if (!ws.voice) return;
    ws.voice = null;
    ws.hearers = ws.watchers = null;
    for (const other of sockets) { setListener(other, ws, false); setWatcher(other, ws, false); }
    if (reason) send(ws, { type: 'voice-ended', reason });
    broadcastVoice();
  }

  // listener хочет слышать speaker через сервер. Говорящий шлёт пакеты, только пока это кому-то нужно.
  function setListener(speaker, listener, on) {
    const list = speaker.hearers;
    if (!list || list.has(listener) === on) return;
    if (on) list.add(listener); else list.delete(listener);
    send(speaker, { type: 'relay-send', on: list.size > 0 });
  }

  // То же для экрана. Зритель получает картинку только начиная с полного (ключевого) кадра.
  function setWatcher(speaker, watcher, on) {
    const list = speaker.watchers;
    if (!list || (!on && !list.has(watcher))) return;
    if (on) list.set(watcher, { skip: true }); else list.delete(watcher);
    send(speaker, { type: 'relay-video-send', on: list.size > 0 });
  }

  function withRid(ws, packet) {
    const head = Buffer.alloc(4);
    head.writeUInt32LE(ws.voice.rid);
    return Buffer.concat([head, packet]);
  }

  function relayVideo(ws, packet) {
    if (!ws.voice?.sharing || !ws.watchers?.size || packet.length < 7) return;
    const key = packet[1] === 1;
    const out = withRid(ws, packet);
    let askKey = false;
    for (const [w, st] of ws.watchers) {
      if (key) st.skip = false;
      if (st.skip || w.readyState !== 1) continue;
      if (w.bufferedAmount > 768 * 1024) { st.skip = true; askKey = true; continue; } // не успевает: ждём следующий полный кадр
      w.send(out);
    }
    if (askKey) send(ws, { type: 'relay-video-send', on: true });
  }

  function relayAudio(ws, packet) {
    if (!ws.voice || ws.voice.muted || !ws.hearers?.size || packet.length > 1500) return;
    const out = withRid(ws, packet);
    // Кто не успевает принимать, пропускает пакеты: лучше короткий провал, чем растущее отставание.
    for (const l of ws.hearers) if (l.readyState === 1 && l.bufferedAmount < 32 * 1024) l.send(out);
  }

  function joinVoice(ws, m) {
    const channel = q("SELECT id FROM channels WHERE id = ? AND kind = 'voice'").get(Number(m.channelId) || 0);
    if (!channel) { send(ws, { type: 'voice-ended', reason: 'voiceNotFound' }); return; }
    // Один человек говорит с одного места: прежняя вкладка или устройство отключается.
    for (const other of sockets) {
      if (other !== ws && other.userId === ws.userId) leaveVoice(other, 'voiceElsewhere');
    }
    const peers = voiceList().filter((p) => p.channelId === channel.id && p.peerId !== ws.voice?.peerId);
    if (peers.length >= MAX_VOICE) {
      leaveVoice(ws);
      send(ws, { type: 'voice-ended', reason: 'voiceFull', params: { max: MAX_VOICE } });
      return;
    }
    if (ws.voice) leaveVoice(ws);
    ws.voice = {
      peerId: randomUUID(), rid: nextRid++, channelId: channel.id,
      muted: !!m.muted, deafened: !!m.deafened, relay: !!m.relay, sharing: false,
    };
    ws.hearers = new Set();
    ws.watchers = new Map();
    send(ws, { type: 'voice-joined', peerId: ws.voice.peerId, channelId: channel.id, peers: peers.map((p) => p.peerId) });
    broadcastVoice();
  }

  function onClientMessage(ws, m) {
    switch (m?.type) {
      case 'voice-join': return joinVoice(ws, m);
      case 'voice-leave': return leaveVoice(ws);
      case 'voice-state':
        if (!ws.voice) return;
        Object.assign(ws.voice, { muted: !!m.muted, deafened: !!m.deafened, sharing: !!m.sharing });
        return broadcastVoice();
      case 'relay': {
        const speaker = ws.voice && [...sockets].find((s) => s.voice?.peerId === m.from && s.voice.channelId === ws.voice.channelId);
        if (speaker && speaker !== ws) setListener(speaker, ws, !!m.on);
        return;
      }
      case 'relay-video': {
        const speaker = ws.voice && [...sockets].find((s) => s.voice?.peerId === m.from && s.voice.channelId === ws.voice.channelId);
        if (speaker && speaker !== ws) setWatcher(speaker, ws, !!m.on);
        return;
      }
      case 'signal': {
        if (!ws.voice) return;
        const target = [...sockets].find((s) => s.voice?.peerId === m.to && s.voice.channelId === ws.voice.channelId);
        if (target && target !== ws) send(target, { type: 'signal', from: ws.voice.peerId, data: m.data });
      }
    }
  }

  // ---------- WebSocket ----------

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const session = req.url === '/ws' && sameOrigin(req) ? currentSession(req) : null;
    if (!session) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.userId = session.user.id;
      ws.tokenHash = session.tokenHash;
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => { sockets.delete(ws); leaveVoice(ws); broadcastOnline(); });
      const allowed = makeLimiter(600, 10_000);
      const audioAllowed = makeLimiter(800, 10_000);
      const video = { since: 0, bytes: 0 };
      const videoAllowed = (size) => { // в среднем не больше 3 Мбит/с
        const now = Date.now();
        if (now - video.since > 10_000) { video.since = now; video.bytes = 0; }
        return (video.bytes += size) <= 4 * 1024 * 1024;
      };
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          if (raw[0] === 0) { if (audioAllowed('a')) relayAudio(ws, raw); }
          else if (raw[0] === 1 && videoAllowed(raw.length)) relayVideo(ws, raw);
          return;
        }
        if (!allowed('ws')) { ws.close(1008); return; }
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        onClientMessage(ws, m);
      });
      sockets.add(ws);
      broadcastOnline();
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of sockets) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 30_000);

  // Пока никто не зарегистрирован, держим одно приглашение для владельца.
  function ownerInvite() {
    if (q('SELECT 1 FROM users LIMIT 1').get()) return null;
    const existing = q('SELECT code FROM invites WHERE created_by IS NULL AND uses = 0').get();
    if (existing) return existing.code;
    const code = newInviteCode();
    q('INSERT INTO invites (code, max_uses, created_at) VALUES (?, 1, ?)').run(code, Date.now());
    return code;
  }

  // Приложение для Windows меняет внешний адрес на ходу, не перезапуская чат.
  function setPublicUrl(url) {
    publicUrl = url;
    trustProxy = !!url;
    broadcast({ type: 'public-url', publicUrl });
  }

  async function resetPassword(name) {
    const user = q('SELECT id, name FROM users WHERE name_key = ? AND removed = 0').get(nameKey(name.trim()));
    if (!user) return null;
    const password = newInviteCode();
    q('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(password), user.id);
    q('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    for (const ws of sockets) if (ws.userId === user.id) ws.close(4001);
    return { name: user.name, password };
  }

  let closing = false;
  function close() {
    closing = true;
    clearInterval(heartbeat);
    for (const ws of sockets) ws.terminate();
    return new Promise((done) => {
      server.close(() => { db.close(); done(); });
      server.closeAllConnections();
    });
  }

  return { server, ownerInvite, setPublicUrl, resetPassword, close, identity, setting, saveSetting };
}
