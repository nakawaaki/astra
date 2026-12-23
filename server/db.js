import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'chat.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,      -- имя в нижнем регистре, чтобы "Аня" и "аня" не были разными людьми
      password TEXT NOT NULL,
      is_owner INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      created_by INTEGER REFERENCES users(id),
      max_uses INTEGER,                   -- NULL = без ограничения
      uses INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,                 -- NULL = бессрочно
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_channel ON messages(channel_id, id);
    CREATE TABLE IF NOT EXISTS reads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      last_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, channel_id)
    );
    CREATE TABLE IF NOT EXISTS files (       -- сами картинки лежат рядом с базой, в папке uploads
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,   -- NULL, пока сообщение не отправлено
      mime TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS files_by_message ON files(message_id);
    CREATE TABLE IF NOT EXISTS avatars (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE,             -- файл в папке uploads
      mime TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sticker_packs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,                    -- NULL, если пак удалён, но его стикеры ещё есть в переписке
      title TEXT NOT NULL,
      added_by INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stickers (
      id TEXT PRIMARY KEY,                 -- файл в папке uploads
      pack_id INTEGER NOT NULL REFERENCES sticker_packs(id),
      position INTEGER NOT NULL,
      emoji TEXT NOT NULL,
      kind TEXT NOT NULL,                  -- image | video | lottie
      mime TEXT NOT NULL,
      thumb TEXT,                          -- неподвижная картинка для списка
      thumb_mime TEXT
    );
    CREATE INDEX IF NOT EXISTS stickers_by_pack ON stickers(pack_id, position);
    CREATE TABLE IF NOT EXISTS reactions (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      emoji TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, emoji, user_id)
    );
  `);
  if (!db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'sticker')) {
    db.exec('ALTER TABLE messages ADD COLUMN sticker TEXT REFERENCES stickers(id)');
  }
  // Без внешнего ключа: если исходное сообщение удалят, ответ останется и покажет, что его больше нет.
  if (!db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'reply_to')) {
    db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER');
  }
  if (!db.prepare('SELECT 1 FROM channels LIMIT 1').get()) {
    db.prepare('INSERT INTO channels (name, created_at) VALUES (?, ?)').run('общий', Date.now());
  }
  // Базы первой версии: добавляем вид канала, вся переписка остаётся на месте.
  const hasKind = db.prepare('PRAGMA table_info(channels)').all().some((c) => c.name === 'kind');
  if (!hasKind) {
    db.exec(`
      BEGIN;
      ALTER TABLE channels ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
      INSERT OR IGNORE INTO channels (name, created_at, kind) VALUES ('болталка', ${Date.now()}, 'voice');
      COMMIT;
    `);
  }
  return db;
}
