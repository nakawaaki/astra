// Сторона друга: помнит сервер, находит его новый адрес и заходит без пароля.
import { net, session } from 'electron';
import { randomBytes } from 'node:crypto';
import { checkProof, follow } from '../server/beacon.js';
import { parseAddress } from './address.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getJson(url, options = {}) {
  const res = await net.fetch(url, { signal: AbortSignal.timeout(12_000), redirect: 'error', ...options });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

// Вход хранится в cookie, а она привязана к адресу. Переносим её на новый адрес того же сервера.
export async function carrySession(from, to) {
  if (!from || from === to) return;
  const jar = session.defaultSession.cookies;
  const [old] = await jar.get({ url: from, name: 'session' });
  if (!old) return;
  await jar.set({
    url: to, name: 'session', value: old.value, path: '/', httpOnly: true, sameSite: 'lax',
    secure: to.startsWith('https:'), expirationDate: old.expirationDate,
  });
  await jar.remove(from, 'session');
}

// Тот ли это сервер? Он подписывает наше случайное число вместе со своим адресом,
// поэтому чужой сервер не сможет выдать себя за знакомый и получить вход.
export async function sameServer(origin, beacon) {
  if (!beacon) return false;
  try {
    const nonce = randomBytes(24).toString('base64url');
    const { sig } = await getJson(`${origin}/api/prove/${nonce}`);
    return checkProof(beacon.pub, nonce, origin, sig);
  } catch { return false; }
}

export function createFriend({ getConfig, save, relays, onWaiting, onOpen, currentOrigin }) {
  let link = null, linkPub = '', address = null, timer = null, waiting = false, run = 0;

  async function reach(origin) {
    try { return typeof (await getJson(`${origin}/api/meta`)).name === 'string'; } catch { return false; }
  }

  async function enter(origin) {
    waiting = false;
    clearTimeout(timer);
    await carrySession(getConfig().serverUrl, origin);
    save({ serverUrl: origin });
    onOpen(origin);
  }

  function listen() {
    const { beacon } = getConfig();
    if (!beacon || (link && linkPub === beacon.pub)) return;
    link?.close();
    linkPub = beacon.pub;
    address = null;
    link = follow(beacon, (url) => {
      const found = parseAddress(url);
      if (found.error) return;
      address = found.origin;
      if (waiting) attempt(run);
      else if (currentOrigin() && currentOrigin() !== address) move(address);
    }, { relays });
  }

  // Сервер переехал, пока чат открыт. Новый адрес Cloudflare начинает работать через 2–3 минуты, иногда дольше.
  async function move(origin) {
    const mine = ++run;
    for (let i = 0; i < 225 && mine === run && address === origin; i++) { // не меньше 15 минут
      if (await reach(origin)) { if (mine === run) await enter(origin); return; }
      await sleep(4000);
    }
  }

  async function attempt(mine) {
    clearTimeout(timer);
    for (const origin of new Set([address, getConfig().serverUrl])) {
      if (!origin || mine !== run || !waiting) continue;
      if (await reach(origin)) { if (mine === run && waiting) await enter(origin); return; }
    }
    if (mine === run && waiting) { onWaiting(true); clearTimeout(timer); timer = setTimeout(() => attempt(mine), 10_000); }
  }

  return {
    // Открываем запомненный сервер, а если он выключен — ждём, пока появится.
    resume() {
      const mine = ++run;
      waiting = true;
      onWaiting(false);
      listen();
      clearTimeout(timer);
      if (address) attempt(mine);
      else timer = setTimeout(() => attempt(mine), getConfig().beacon ? 2500 : 0);
    },
    stop() { run++; waiting = false; clearTimeout(timer); link?.close(); link = null; linkPub = ''; },
    // Вошли на сервер: запоминаем, как искать его потом.
    async remember(origin) {
      try {
        const { beacon } = await getJson(`${origin}/api/beacon`, { credentials: 'include' });
        if (!beacon || !/^[0-9a-f]{64}$/.test(beacon.pub) || !/^[0-9a-f]{64}$/.test(beacon.key)) return;
        save({ beacon: { pub: beacon.pub, key: beacon.key }, serverUrl: origin });
        listen();
      } catch { /* ещё не вошли или сервер старый */ }
    },
  };
}
