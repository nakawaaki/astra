import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const KEY_LEN = 64;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEY_LEN);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

// Если пользователя нет, всё равно считаем хеш: по времени ответа
// нельзя будет узнать, какие имена заняты.
const FAKE = `${'0'.repeat(32)}:${'0'.repeat(KEY_LEN * 2)}`;

export async function checkPassword(password, stored) {
  const [salt, key] = (stored ?? FAKE).split(':');
  const got = await scryptAsync(password, Buffer.from(salt, 'hex'), KEY_LEN);
  return timingSafeEqual(got, Buffer.from(key, 'hex')) && stored != null;
}

export const newToken = () => randomBytes(32).toString('base64url');
export const newInviteCode = () => randomBytes(9).toString('base64url');
export const hashToken = (token) => createHash('sha256').update(token).digest('hex');
export const nameKey = (name) => name.normalize('NFKC').toLowerCase();

// Простой ограничитель: не больше limit попыток за windowMs на один ключ.
export function makeLimiter(limit, windowMs) {
  const hits = new Map();
  let cleaned = Date.now();
  return (key) => {
    const now = Date.now();
    if (now - cleaned > windowMs) {
      for (const [k, v] of hits) if (v.at(-1) < now - windowMs) hits.delete(k);
      cleaned = now;
    }
    const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= limit) return false;
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}
