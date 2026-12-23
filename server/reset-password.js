// npm run reset-password -- "Имя"
// Выдаёт участнику новый случайный пароль и завершает его старые сессии.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { hashPassword, nameKey, newInviteCode } from './auth.js';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const name = process.argv.slice(2).join(' ').trim();
if (!name) {
  console.error('Укажите имя: npm run reset-password -- "Имя"');
  process.exit(1);
}
const db = openDb(process.env.DATA_DIR || fileURLToPath(new URL('../data', import.meta.url)));
const user = db.prepare('SELECT id, name FROM users WHERE name_key = ? AND removed = 0').get(nameKey(name));
if (!user) {
  console.error(`Участник «${name}» не найден.`);
  process.exit(1);
}
const password = newInviteCode();
db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(password), user.id);
db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
console.log(`Новый пароль для «${user.name}»: ${password}`);
