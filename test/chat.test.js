import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { createApp } from '../server/app.js';
import { announce, createIdentity, follow, open, seal } from '../server/beacon.js';
import { packName } from '../server/telegram.js';
import { LANGS, TEXT } from '../public/i18n.js';

let app, base, dir, ownerCode, bot;
const TOKEN = '123456789:AAabcdefghijklmnopqrstuvwxyz0123456';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'astra-'));
  // Поддельный Telegram: один пак из картинки, анимации, видео и мусора.
  const files = { a: PNG, b: gzipSync(JSON.stringify({ layers: [], w: 512, h: 512 })), c: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]), d: Buffer.from('<html>') };
  bot = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const file = /^\/file\/bot[^/]+\/(\w)$/.exec(url.pathname)?.[1];
    if (file) { res.end(files[file]); return; }
    const method = url.pathname.split('/').at(-1), p = url.searchParams;
    const ok = (result) => res.end(JSON.stringify({ ok: true, result }));
    const bad = (code) => { res.statusCode = code; res.end(JSON.stringify({ ok: false })); };
    if (!url.pathname.startsWith(`/bot${TOKEN}/`)) bad(401);
    else if (method === 'getMe') ok({ id: 1 });
    else if (method === 'getFile') ok({ file_path: p.get('file_id') });
    else if (p.get('name') !== 'VikostVSpack') bad(400);
    else ok({ name: 'VikostVSpack', title: 'Пак', stickers: ['a', 'b', 'c', 'd'].map((id) => ({ file_id: id, emoji: '🔥', thumbnail: { file_id: 'a' } })) });
  });
  await new Promise((r) => bot.listen(0, '127.0.0.1', r));
  app = createApp({ dataDir: dir, desktop: true, telegramApi: `http://127.0.0.1:${bot.address().port}`, turnHost: 'turn.example', turnSecret: 'секрет' });
  ownerCode = app.ownerInvite();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => { bot.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { cookie, origin: base, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body && JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, ...(await res.json()) };
  };
  call.cookie = () => cookie;
  call.ws = (origin = base) => new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { cookie, origin } });
  return call;
}
const next = (ws, type) => new Promise((done, fail) => {
  const timer = setTimeout(() => fail(new Error(`нет события ${type}`)), 3000);
  ws.on('message', function on(raw) {
    let e;
    try { e = JSON.parse(raw); } catch { return; } // звуковой пакет
    if (e.type === type) { clearTimeout(timer); ws.off('message', on); done(e); }
  });
});

const owner = client(), friend = client();

test('без приглашения и без входа ничего нельзя', async () => {
  const c = client();
  assert.equal((await c('GET', '/state')).status, 401);
  assert.equal((await c('GET', '/channels/1/messages')).status, 401);
  assert.equal((await c('POST', '/register', { code: 'нет', name: 'Чужой', password: 'password1' })).status, 403);
});

test('первый становится владельцем, его ссылка одноразовая', async () => {
  const r = await owner('POST', '/register', { code: ownerCode, name: 'Аня', password: 'password1' });
  assert.equal(r.status, 200);
  assert.equal(r.user.isOwner, true);
  assert.equal((await client()('POST', '/register', { code: ownerCode, name: 'Вор', password: 'password1' })).status, 403);
});

test('одноразовое приглашение не срабатывает дважды даже одновременно', async () => {
  const { code } = await owner('POST', '/invites', { maxUses: 1, days: 7 });
  const other = client();
  const results = await Promise.all([
    friend('POST', '/register', { code, name: 'Боря', password: 'password2' }),
    other('POST', '/register', { code, name: 'Лишний', password: 'password3' }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
  if (results[0].status !== 200) { // победил другой — заводим Борю отдельно
    const again = await owner('POST', '/invites', { maxUses: 1, days: 7 });
    assert.equal((await friend('POST', '/register', { code: again.code, name: 'Боря', password: 'password2' })).status, 200);
  }
});

test('имена не различаются регистром, отозванная ссылка не работает', async () => {
  const { code } = await owner('POST', '/invites', { maxUses: null, days: null });
  assert.equal((await client()('POST', '/register', { code, name: 'аНЯ', password: 'password1' })).status, 409);
  await owner('DELETE', `/invites/${code}`);
  assert.equal((await client()('POST', '/register', { code, name: 'Новый', password: 'password1' })).status, 403);
});

test('каналами и приглашениями управляет только владелец', async () => {
  assert.equal((await friend('POST', '/channels', { name: 'игры' })).status, 403);
  assert.equal((await friend('POST', '/invites', { maxUses: 1, days: 1 })).status, 403);
  assert.equal((await owner('DELETE', '/channels/1')).status, 400);
  const r = await owner('POST', '/channels', { name: '# Ночные Игры' });
  assert.equal(r.channel.name, 'ночные-игры');
  assert.equal((await owner('POST', '/channels', { name: 'ночные игры' })).status, 409);
});

test('сообщение приходит сразу, счётчик непрочитанных верный', async () => {
  const ws = friend.ws();
  await new Promise((r) => ws.on('open', r));
  const event = next(ws, 'message');
  const sent = await owner('POST', '/channels/1/messages', { text: '<b>привет</b>' });
  assert.equal((await event).message.text, '<b>привет</b>');
  const unread = async (c) => (await c('GET', '/state')).channels[0].unread;
  assert.equal(await unread(friend), 1);
  assert.equal(await unread(owner), 0);
  await friend('POST', '/channels/1/read', { lastId: sent.message.id });
  assert.equal(await unread(friend), 0);
  assert.equal((await friend('DELETE', `/messages/${sent.message.id}`)).status, 403);
  ws.close();
});

test('картинки: загрузка, показ только своим, удаление вместе с сообщением', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const { headers } = await owner('GET', '/state', null, {}).then(() => ({ headers: { cookie: owner.cookie(), origin: base } }));
  const upload = async (data, h = headers) => {
    const r = await fetch(`${base}/api/uploads?width=1&height=1`, { method: 'POST', headers: h, body: data });
    return { status: r.status, ...(await r.json()) };
  };
  assert.equal((await upload(Buffer.from('<svg onload=alert(1)>'))).status, 415);
  assert.equal((await upload(Buffer.alloc(11 * 1024 * 1024))).status, 413);
  assert.equal((await upload(png, { origin: base })).status, 401);
  const { id } = await upload(png);
  const get = (c) => fetch(`${base}/api/files/${id}`, { headers: { cookie: c.cookie() } });
  assert.equal((await get(owner)).headers.get('content-type'), 'image/png');
  assert.equal((await get(friend)).status, 404); // ещё не отправлена
  assert.equal((await friend('POST', '/channels/1/messages', { text: '', images: [id] })).status, 400); // чужая
  const sent = await owner('POST', '/channels/1/messages', { text: '', images: [id] });
  assert.equal(sent.message.images[0].id, id);
  assert.equal((await owner('POST', '/channels/1/messages', { text: '', images: [id] })).status, 400); // уже использована
  assert.equal((await get(friend)).status, 200);
  assert.equal((await get(client())).status, 401);
  assert.equal(readdirSync(join(dir, 'uploads')).length, 1);

  const path = `/messages/${sent.message.id}/reactions`;
  assert.equal((await friend('POST', path, { emoji: '👍', on: true })).status, 200);
  await owner('POST', path, { emoji: '👍', on: true });
  await owner('POST', path, { emoji: '👍', on: true });
  assert.equal((await owner('POST', path, { emoji: 'abc', on: true })).status, 400);
  const last = async () => (await owner('GET', '/channels/1/messages')).messages.at(-1);
  assert.equal((await last()).reactions[0].userIds.length, 2);
  await friend('POST', path, { emoji: '👍', on: false });
  assert.equal((await last()).reactions[0].userIds.length, 1);

  assert.equal((await owner('DELETE', `/messages/${sent.message.id}`)).status, 200);
  assert.equal(readdirSync(join(dir, 'uploads')).length, 0);
  assert.equal((await get(owner)).status, 404);
});

test('голос через сервер: пакеты получает только тот, кто попросил', async () => {
  const voiceId = (await owner('GET', '/state')).channels.find((c) => c.kind === 'voice').id;
  const a = owner.ws(), b = friend.ws();
  await Promise.all([a, b].map((ws) => new Promise((r) => ws.on('open', r))));
  const say = (ws, m) => ws.send(JSON.stringify(m));
  let wait = next(a, 'voice-joined');
  say(a, { type: 'voice-join', channelId: voiceId, relay: true });
  const first = await wait;
  wait = next(b, 'voice-joined');
  say(b, { type: 'voice-join', channelId: voiceId, relay: true });
  await wait;
  const got = [];
  b.on('message', (raw, bin) => { if (bin) got.push(raw); });
  a.send(Buffer.from([0, 2, 3])); // никто не просил — сервер отбрасывает
  wait = next(a, 'relay-send');
  say(b, { type: 'relay', from: first.peerId, on: true });
  assert.equal((await wait).on, true);
  a.send(Buffer.from([0, 8]));
  wait = next(a, 'relay-send');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(got.length, 1);
  assert.deepEqual([...got[0].subarray(4)], [0, 8]);
  b.close(); // слушатель ушёл — говорящему велят замолчать
  assert.equal((await wait).on, false);
  a.close();
});

test('экран через сервер: только зрителю и только с полного кадра', async () => {
  const voiceId = (await owner('GET', '/state')).channels.find((c) => c.kind === 'voice').id;
  const a = owner.ws(), b = friend.ws();
  await Promise.all([a, b].map((ws) => new Promise((r) => ws.on('open', r))));
  const say = (ws, m) => ws.send(JSON.stringify(m));
  let wait = next(a, 'voice-joined');
  say(a, { type: 'voice-join', channelId: voiceId });
  const first = await wait;
  wait = next(b, 'voice-joined');
  say(b, { type: 'voice-join', channelId: voiceId });
  await wait;
  const got = [];
  b.on('message', (raw, bin) => { if (bin) got.push(raw); });
  wait = next(a, 'relay-video-send');
  say(b, { type: 'relay-video', from: first.peerId, on: true });
  assert.equal((await wait).on, true);
  const frame = (key, mark) => Buffer.from([1, key, 2, 0, 2, 0, mark]);
  a.send(frame(1, 1)); // показ не начат — отбрасываем
  say(a, { type: 'voice-state', sharing: true });
  a.send(frame(0, 2)); // не с полного кадра — тоже
  a.send(frame(1, 3));
  a.send(frame(0, 4));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(got.map((g) => g.at(-1)), [3, 4]);
  a.close(); b.close();
});

test('ответ на сообщение: выдержка, чужой канал, удаление исходного', async () => {
  const text = (await owner('GET', '/state')).channels.filter((c) => c.kind === 'text');
  const other = (await owner('POST', '/channels', { name: 'ответы' })).channel;
  const send = (who, channel, body) => who('POST', `/channels/${channel}/messages`, body);
  const first = (await send(owner, text[0].id, { text: 'я'.repeat(300) })).message;
  assert.equal(first.reply, null);
  const answer = (await send(friend, text[0].id, { text: 'да', replyTo: first.id })).message;
  assert.deepEqual([answer.reply.id, answer.reply.author, answer.reply.text.length], [first.id, first.author, 200]);
  assert.equal((await send(friend, other.id, { text: 'да', replyTo: first.id })).error, 'messageGone');
  assert.equal((await send(friend, text[0].id, { text: 'да', replyTo: 'x' })).error, 'messageGone');
  await owner('DELETE', `/messages/${first.id}`);
  const { messages } = await friend('GET', `/channels/${text[0].id}/messages`);
  assert.deepEqual(messages.find((m) => m.id === answer.id).reply, { id: first.id, gone: true });
  await friend('DELETE', `/messages/${answer.id}`);
  await owner('DELETE', `/channels/${other.id}`);
});

test('картинка профиля: видна своим, старая удаляется', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const upload = async () => (await fetch(`${base}/api/avatar`, { method: 'POST', headers: { cookie: owner.cookie(), origin: base }, body: png })).json();
  const before = readdirSync(join(dir, 'uploads')).length;
  const one = await upload(), two = await upload();
  assert.notEqual(one.avatar, two.avatar);
  assert.equal(readdirSync(join(dir, 'uploads')).length, before + 1);
  assert.equal((await friend('GET', '/state')).members.find((m) => m.name === 'Аня').avatar, two.avatar);
  assert.equal((await fetch(`${base}/api/avatars/${two.avatar}`, { headers: { cookie: friend.cookie() } })).status, 200);
  assert.equal((await fetch(`${base}/api/avatars/${two.avatar}`)).status, 401);
  assert.equal((await owner('DELETE', '/avatar')).status, 200);
  assert.equal(readdirSync(join(dir, 'uploads')).length, before);
});

test('стикеры: подключение, загрузка, отправка, удаление', async () => {
  assert.equal(packName('https://t.me/addstickers/VikostVSpack'), 'VikostVSpack');
  assert.equal(packName('https://evil.example/addstickers/x'), null);
  assert.equal((await friend('POST', '/stickers', { link: 'VikostVSpack' })).error, 'telegramNone');
  assert.equal((await friend('POST', '/telegram', { token: TOKEN })).status, 403);
  assert.equal((await owner('POST', '/telegram', { token: TOKEN.replace('AA', 'BB') })).error, 'telegramToken');
  assert.equal((await owner('POST', '/telegram', { token: TOKEN })).status, 200);
  assert.ok(!JSON.stringify(await friend('GET', '/stickers')).includes(TOKEN));
  assert.equal((await owner('POST', '/stickers', { link: 't.me/addstickers/Nope' })).error, 'packNotFound');

  const before = readdirSync(join(dir, 'uploads')).length;
  const ws = friend.ws();
  await new Promise((r) => ws.on('open', r));
  const loaded = next(ws, 'stickers');
  assert.equal((await owner('POST', '/stickers', { link: 'https://t.me/addstickers/VikostVSpack' })).total, 4);
  await loaded;
  const [pack] = (await friend('GET', '/stickers')).packs;
  assert.deepEqual(pack.stickers.map((s) => s.kind), ['image', 'lottie', 'video']); // мусор пропущен
  assert.equal(readdirSync(join(dir, 'uploads')).length, before + 5);
  const get = (id, c = friend) => fetch(`${base}/api/sticker/${id}`, { headers: { cookie: c.cookie() } });
  assert.equal((await get(pack.stickers[1].id)).headers.get('content-type'), 'application/json');
  assert.equal((await get(pack.stickers[1].thumb)).headers.get('content-type'), 'image/png');
  assert.equal((await get(pack.stickers[0].id, client())).status, 401);
  assert.equal((await owner('POST', '/stickers', { link: 'vikostvspack' })).error, 'packExists');

  const sent = await friend('POST', '/channels/1/messages', { text: '', sticker: pack.stickers[0].id });
  assert.equal(sent.message.sticker.kind, 'image');
  assert.equal((await friend('DELETE', `/stickers/${pack.id}`)).status, 403);
  assert.equal((await owner('DELETE', `/stickers/${pack.id}`)).status, 200);
  assert.equal((await owner('GET', '/stickers')).packs.length, 0);
  assert.equal((await get(pack.stickers[0].id)).status, 200); // отправленный остался
  assert.equal((await get(pack.stickers[1].id)).status, 404);
  assert.equal(readdirSync(join(dir, 'uploads')).length, before + 1);
  assert.equal((await friend('POST', '/channels/1/messages', { text: '', sticker: pack.stickers[0].id })).error, 'stickerGone');
  ws.close();
});

test('смена имени: уникальность, вход по новому имени', async () => {
  assert.equal((await friend('POST', '/profile', { name: 'АНЯ' })).error, 'nameTaken');
  assert.equal((await friend('POST', '/profile', { name: 'x' })).error, 'badName');
  assert.equal((await friend('POST', '/profile', { name: 'Борис' })).name, 'Борис');
  assert.ok((await owner('GET', '/state')).members.some((m) => m.name === 'Борис'));
  assert.equal((await client()('POST', '/login', { name: 'борис', password: 'password2' })).status, 200);
  assert.equal((await friend('POST', '/profile', { name: 'Боря' })).status, 200);
});

test('маячок: адрес доходит через узлы, подделка и чужой ключ не проходят', async () => {
  assert.equal((await client()('GET', '/beacon')).status, 401);
  const { beacon } = await friend('GET', '/beacon');
  assert.ok(beacon.pub && beacon.key && !beacon.secret);

  const id = createIdentity(), other = createIdentity();
  const event = seal(id, 'https://a.example', 100);
  assert.deepEqual(open(id, event), { url: 'https://a.example', at: 100 });
  assert.equal(open(id, { ...event, created_at: 101 }), null);
  assert.equal(open({ pub: id.pub, key: other.key }, event), null);
  assert.equal(open(id, { ...seal({ ...other, key: id.key }, 'https://evil.example', 200), pubkey: id.pub }), null);
  assert.ok(!JSON.stringify(event).includes('a.example'));

  // Узел: хранит последнюю запись и рассылает новые. Второй адрес недоступен — это не мешает.
  const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let kept = null;
  relay.on('connection', (ws) => ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m[0] === 'EVENT') { kept = m[1]; ws.send(JSON.stringify(['OK', kept.id, true, ''])); for (const c of relay.clients) if (c.sub) c.send(JSON.stringify(['EVENT', c.sub, kept])); }
    if (m[0] === 'REQ') { ws.sub = m[1]; if (kept) ws.send(JSON.stringify(['EVENT', ws.sub, kept])); }
  }));
  await new Promise((r) => relay.on('listening', r));
  const relays = [`ws://127.0.0.1:${relay.address().port}`, 'ws://127.0.0.1:9'];
  const host = announce(id, { relays });
  host.publish('https://one.example');
  const got = [];
  const until = async (n) => { for (let i = 0; i < 100 && got.length < n; i++) await new Promise((r) => setTimeout(r, 30)); };
  await new Promise((r) => setTimeout(r, 200));
  const friendSide = follow({ pub: id.pub, key: id.key }, (url) => got.push(url), { relays });
  await until(1);
  host.publish('https://two.example'); // в ту же секунду — всё равно новее
  await until(2);
  assert.deepEqual(got, ['https://one.example', 'https://two.example']);
  host.close(); friendSide.close();
  for (const c of relay.clients) c.terminate();
  relay.close();
});

test('чужой сайт не может слать запросы и слушать чат', async () => {
  const r = await owner('POST', '/channels/1/messages', { text: 'x' }, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  const ws = owner.ws('https://evil.example');
  const err = await new Promise((r2) => ws.on('error', r2));
  assert.match(err.message, /401/);
});

test('голос: вход, служебные сообщения только внутри канала, выход', async () => {
  const voiceId = (await owner('GET', '/state')).channels.find((c) => c.kind === 'voice').id;
  assert.equal((await owner('POST', `/channels/${voiceId}/messages`, { text: 'x' })).status, 404);
  const a = owner.ws(), b = friend.ws();
  await Promise.all([a, b].map((ws) => new Promise((r) => ws.on('open', r))));
  const say = (ws, m) => ws.send(JSON.stringify(m));

  let wait = next(a, 'voice-joined');
  say(a, { type: 'voice-join', channelId: voiceId });
  const first = await wait;
  assert.deepEqual(first.peers, []);

  // Посторонний, не вошедший в канал, передать ничего не может.
  let leaked = false;
  const spy = (raw) => { if (JSON.parse(raw).type === 'signal') leaked = true; };
  a.on('message', spy);
  say(b, { type: 'signal', to: first.peerId, data: 'чужое' });
  wait = next(b, 'voice-joined');
  say(b, { type: 'voice-join', channelId: voiceId, muted: true });
  const second = await wait;
  assert.deepEqual(second.peers, [first.peerId]);
  assert.equal(leaked, false);
  a.off('message', spy);

  wait = next(a, 'signal');
  say(b, { type: 'signal', to: first.peerId, data: { hello: 1 } });
  assert.deepEqual(await wait, { type: 'signal', from: second.peerId, data: { hello: 1 } });

  assert.equal((await owner('GET', '/state')).voice.length, 2);
  wait = next(a, 'voice');
  b.close();
  assert.equal((await wait).participants.length, 1);
  // Второе окно того же человека вытесняет первое.
  const a2 = owner.ws();
  await new Promise((r) => a2.on('open', r));
  wait = next(a, 'voice-ended');
  say(a2, { type: 'voice-join', channelId: voiceId });
  await wait;
  a.close(); a2.close();
  assert.equal((await owner('GET', '/ice')).iceServers[1].urls[0], 'turn:turn.example:3478?transport=udp');
  assert.equal((await client()('GET', '/ice')).status, 401);
});

test('исключённый сразу теряет доступ', async () => {
  const id = (await friend('GET', '/state')).me.id;
  const ws = friend.ws();
  await new Promise((r) => ws.on('open', r));
  const closed = new Promise((r) => ws.on('close', r));
  assert.equal((await owner('DELETE', `/members/${id}`)).status, 200);
  assert.equal(await closed, 4001);
  assert.equal((await friend('GET', '/state')).status, 401);
  assert.equal((await friend('POST', '/login', { name: 'Боря', password: 'password2' })).status, 401);
});

test('вход: верный пароль, неверный, ограничение попыток', async () => {
  const c = client();
  assert.equal((await c('POST', '/login', { name: 'аня', password: 'password1' })).status, 200);
  assert.equal((await c('POST', '/logout', {})).status, 200);
  assert.equal((await c('GET', '/state')).status, 401);
  let last;
  for (let i = 0; i < 11; i++) last = await c('POST', '/login', { name: 'аня', password: 'мимо-мимо' });
  assert.equal(last.status, 429);
});

test('переводы полные: у всех языков одни ключи и подстановки, каждый используемый ключ есть', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const slots = (s) => [...s.matchAll(/\{\w+\}/g)].map(String).sort();
  for (const lang of Object.keys(LANGS)) {
    assert.deepEqual(Object.keys(TEXT[lang]).sort(), Object.keys(TEXT.ru).sort(), lang);
    for (const [key, text] of Object.entries(TEXT[lang])) assert.deepEqual(slots(text), slots(TEXT.ru[key]), `${lang} ${key}`);
  }
  const server = read('server/app.js');
  const used = [
    'err.telegramOffline', 'err.telegramFailed', 'mic.input', 'mic.output', // собираются из частей
    ...[...server.matchAll(/fail\(\d+, '(\w+)'/g), ...server.matchAll(/reason: '(\w+)'/g), ...server.matchAll(/leaveVoice\(\w+, '(\w+)'\)/g)].map((m) => `err.${m[1]}`),
    ...[...read('public/index.html').matchAll(/data-t(?:-label)?="([\w.]+)"/g)].map((m) => m[1]),
    ...[...(read('public/app.js') + read('public/voice.js') + read('public/audio.js') + read('public/stickers.js')).matchAll(/'((?:auth|common|settings|channels?|chat|members|invite|voice|mic|screen|avatar|profile|sounds|stickers|err)\.\w+)'/g)].map((m) => m[1]),
  ];
  assert.ok(used.length > 100);
  assert.deepEqual(used.filter((k) => !(k in TEXT.ru)), []);
  const unused = Object.keys(TEXT.ru).filter((k) => !used.includes(k) && !['err.server'].includes(k));
  assert.deepEqual(unused, []);
});
