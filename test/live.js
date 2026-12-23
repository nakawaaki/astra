// Проверка в настоящей Windows (запускает GitHub, см. live-check.yml):
// node test/live.js seed   — в прежней версии создаём владельца и сообщение
// node test/live.js verify — после обновления всё на месте, сервер виден через интернет
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RELAYS, checkProof, follow } from '../server/beacon.js';

const base = 'http://127.0.0.1:3000';
const dbFile = join(process.env.APPDATA, 'Astra', 'data', 'chat.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (text) => console.log(`::notice::${text}`);
const read = (sql) => { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return db.prepare(sql).get(); } finally { db.close(); } };

let cookie = '';
async function api(method, path, body) {
  const r = await fetch(`${base}/api${path}`, { method, headers: { origin: base, cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function until(what, fn, seconds) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) { note(`${what}: ${((Date.now() - start) / 1000).toFixed(1)} с`); return v; } } catch { /* ещё нет */ }
    if (Date.now() - start > seconds * 1000) throw new Error(`Не дождались: ${what}`);
    await sleep(3000);
  }
}

try {
  await until('Astra запустилась', () => fetch(`${base}/api/meta`).then((r) => r.ok), 90);
  if (process.argv[2] === 'seed') {
    const { code } = read('SELECT code FROM invites');
    await api('POST', '/register', { code, name: 'Проверка', password: 'password1' });
    await api('POST', '/channels/1/messages', { text: 'до обновления' });
  } else {
    await api('POST', '/login', { name: 'проверка', password: 'password1' });
    const { messages } = await api('GET', '/channels/1/messages');
    if (messages[0]?.text !== 'до обновления') throw new Error('Переписка потерялась');
    note('Переписка пережила обновление');
    const { beacon } = await api('GET', '/beacon');
    const seen = new Map();
    const links = RELAYS.map((url) => follow(beacon, (address) => { seen.set(url, address); }, { relays: [url] }));
    await until('Адрес найден хотя бы в одном узле', () => seen.size > 0, 120);
    await sleep(10_000);
    note(`Узлы, где адрес есть (${seen.size} из ${RELAYS.length}): ${[...seen.keys()].join(', ')}`);
    for (const l of links) l.close();
    const [address] = [...seen.values()];
    if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(address)) throw new Error('Странный адрес');
    const nonce = randomBytes(24).toString('base64url');
    const { hostname } = new URL(address);
    note(`Адрес: ${address}`);
    const why = new Map();
    const count = (k) => { why.set(k, (why.get(k) ?? 0) + 1); return null; };
    const doh = async (server) => {
      const r = await fetch(`https://${server}/dns-query?name=${hostname}&type=A`, { headers: { accept: 'application/dns-json' } }).then((x) => x.json());
      return `${server}: код ${r.Status}, адресов ${r.Answer?.length ?? 0}`;
    };
    for (const d of ['cloudflare-dns.com']) note(await doh(d).catch((e) => `${d}: ${e.message}`));
    let answer = null;
    try {
      answer = await until('Сервер отвечает по внешнему адресу', () => fetch(`${address}/api/prove/${nonce}`)
        .then((r) => (r.ok ? r.json() : count(`HTTP ${r.status}`)), (e) => count(e.cause?.code ?? e.message)), 120);
    } finally {
      note(`Неудачные попытки: ${[...why].map(([k, n]) => `${k} ×${n}`).join(', ') || 'нет'}`);
      note(await doh('cloudflare-dns.com').catch((e) => e.message));
    }
    const { sig } = answer;
    if (!checkProof(beacon.pub, nonce, address, sig)) throw new Error('Подпись сервера не сошлась');
    note('Подпись сервера верна');
  }
  process.exit(0);
} catch (e) {
  console.log(`::error::${e.message}`);
  process.exit(1);
}
