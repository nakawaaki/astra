// «Маячок»: как друзья находят сервер, когда его адрес меняется.
// Сервер публикует свой текущий адрес в нескольких открытых узлах Nostr. Запись зашифрована и подписана:
// прочитать её могут только те, кто уже вошёл на этот сервер, а подделать не может никто.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import * as secp from '@noble/secp256k1';
import WebSocket from 'ws';

secp.hashes.sha256 = (m) => new Uint8Array(createHash('sha256').update(m).digest());
secp.hashes.hmacSha256 = (k, m) => new Uint8Array(createHmac('sha256', k).update(m).digest());

export const RELAYS = [
  'wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.nostr.net', 'wss://nostr.mom', 'wss://offchain.pub',
];
const KIND = 30078; // «данные приложений»: узел хранит только последнюю запись
const TAG = 'astra-address';

const hex = (b) => Buffer.from(b).toString('hex');
const bytes = (h) => new Uint8Array(Buffer.from(h, 'hex'));
const eventId = (e) => createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest();

export function createIdentity() {
  const secret = secp.utils.randomSecretKey();
  return { secret: hex(secret), pub: hex(secp.schnorr.getPublicKey(secret)), key: randomBytes(32).toString('hex') };
}

export function seal(identity, url, at) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', bytes(identity.key), iv);
  const content = Buffer.concat([iv, cipher.update(JSON.stringify({ url }), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  const event = { pubkey: identity.pub, created_at: at, kind: KIND, tags: [['d', TAG]], content };
  const id = eventId(event);
  return { ...event, id: hex(id), sig: hex(secp.schnorr.sign(new Uint8Array(id), bytes(identity.secret))) };
}

export function open({ pub, key }, event) {
  try {
    if (event.pubkey !== pub || event.kind !== KIND || typeof event.content !== 'string' || event.content.length > 4096) return null;
    if (!Number.isSafeInteger(event.created_at)) return null;
    const id = eventId(event);
    if (hex(id) !== event.id || !secp.schnorr.verify(bytes(event.sig), new Uint8Array(id), bytes(pub))) return null;
    const data = Buffer.from(event.content, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', bytes(key), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(-16));
    const { url } = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8'));
    return typeof url === 'string' ? { url, at: event.created_at } : null;
  } catch { return null; }
}

// Доказательство, что по этому адресу отвечает именно этот сервер.
const claim = (nonce, origin) => new Uint8Array(createHash('sha256').update(`astra-prove|${nonce}|${origin}`).digest());
export const prove = (identity, nonce, origin) => hex(secp.schnorr.sign(claim(nonce, origin), bytes(identity.secret)));
export function checkProof(pub, nonce, origin, sig) {
  try { return secp.schnorr.verify(bytes(sig), claim(nonce, origin), bytes(pub)); } catch { return false; }
}

// Держит связь с одним узлом и переподключается, пока не закроют.
function keepRelay(url, { onOpen, onMessage }) {
  let ws = null, timer = null, wait = 3000, closed = false;
  const connect = () => {
    if (closed) return;
    ws = new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 256 * 1024 });
    const ping = setInterval(() => { if (ws.readyState === 1) ws.ping(); }, 45_000);
    ws.on('open', () => { wait = 3000; onOpen((m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); }); });
    ws.on('message', (raw) => { try { onMessage(JSON.parse(raw)); } catch { /* мусор пропускаем */ } });
    ws.on('error', () => {});
    ws.on('close', () => {
      clearInterval(ping);
      if (closed) return;
      timer = setTimeout(connect, wait);
      wait = Math.min(wait * 2, 120_000);
    });
  };
  connect();
  return { close() { closed = true; clearTimeout(timer); ws?.terminate(); } };
}

// Сервер: объявляет адрес и повторяет его, если узел был недоступен или потерял запись.
export function announce(identity, { relays = RELAYS, last = 0, onStamp = () => {}, onAccepted = () => {} } = {}) {
  let event = null, stamp = last;
  const senders = new Map();
  const links = relays.map((url) => keepRelay(url, {
    onOpen(send) { senders.set(url, send); if (event) send(['EVENT', event]); },
    onMessage(m) { if (m[0] === 'OK' && event && m[1] === event.id) onAccepted(url, !!m[2], String(m[3] ?? '')); },
  }));
  const push = () => { if (event) for (const send of senders.values()) send(['EVENT', event]); };
  const repeat = setInterval(push, 30 * 60_000);
  return {
    publish(url) {
      stamp = Math.max(Math.floor(Date.now() / 1000), stamp + 1); // новая запись всегда позже прежней
      onStamp(stamp);
      event = seal(identity, url, stamp);
      push();
    },
    close() { clearInterval(repeat); for (const l of links) l.close(); },
  };
}

// Друг: узнаёт адрес сразу и получает новый в ту же секунду, как он появится.
export function follow(server, onAddress, { relays = RELAYS } = {}) {
  let newest = 0;
  const links = relays.map((url) => keepRelay(url, {
    onOpen(send) { send(['REQ', 'astra', { kinds: [KIND], authors: [server.pub], '#d': [TAG], limit: 1 }]); },
    onMessage(m) {
      if (m[0] !== 'EVENT' || m[1] !== 'astra') return;
      const found = open(server, m[2]);
      if (!found || found.at <= newest) return;
      newest = found.at;
      onAddress(found.url);
    },
  }));
  return { close() { for (const l of links) l.close(); } };
}
