// Загрузка стикер-паков через Telegram Bot API.
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';

const unzip = promisify(gunzip);

export function packName(raw) {
  const text = String(raw ?? '').trim();
  const name = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:addstickers|addemoji)\/([\w]+)/i.exec(text)?.[1]
    ?? /^tg:\/\/(?:addstickers|addemoji)\?set=([\w]+)/i.exec(text)?.[1] ?? text;
  return /^[A-Za-z]\w{0,63}$/.test(name) ? name : null;
}

export class TelegramError extends Error {
  constructor(code) { super(code); this.code = code; }
}

// Ошибки пробрасываем только кодом: в адресе запроса есть токен бота, он не должен попасть в журнал.
export function telegram(token, base = 'https://api.telegram.org') {
  async function call(method, params = {}) {
    let res, data;
    try {
      res = await fetch(`${base}/bot${token}/${method}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(20_000) });
      data = await res.json();
    } catch { throw new TelegramError('telegramOffline'); }
    if (data.ok) return data.result;
    if (res.status === 401 || res.status === 404) throw new TelegramError('telegramToken');
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, Math.min(30, data.parameters?.retry_after ?? 5) * 1000));
      return call(method, params);
    }
    throw new TelegramError(method === 'getStickerSet' ? 'packNotFound' : 'telegramFailed');
  }
  async function download(fileId) {
    const { file_path: path } = await call('getFile', { file_id: fileId });
    try {
      const res = await fetch(`${base}/file/bot${token}/${path}`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error();
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length > 2 * 1024 * 1024) throw new Error();
      return data;
    } catch { throw new TelegramError('telegramFailed'); }
  }
  return { check: () => call('getMe'), pack: (name) => call('getStickerSet', { name }), download };
}

// Тип определяем по содержимому. Анимацию .tgs распаковываем сразу, чтобы этого не делал каждый зритель.
export async function readSticker(data) {
  const at = (from, to) => data.toString('latin1', from, to);
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WEBP') return { kind: 'image', mime: 'image/webp', data };
  if (at(0, 8) === '\x89PNG\r\n\x1a\n') return { kind: 'image', mime: 'image/png', data };
  if (at(0, 3) === '\xff\xd8\xff') return { kind: 'image', mime: 'image/jpeg', data };
  if (at(0, 4) === '\x1a\x45\xdf\xa3') return { kind: 'video', mime: 'video/webm', data };
  if (at(0, 2) === '\x1f\x8b') {
    try {
      const json = await unzip(data, { maxOutputLength: 8 * 1024 * 1024 });
      if (Array.isArray(JSON.parse(json.toString('utf8')).layers)) return { kind: 'lottie', mime: 'application/json', data: json };
    } catch { /* не анимация */ }
  }
  return null;
}
