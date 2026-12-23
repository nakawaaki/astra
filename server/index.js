import { networkInterfaces } from 'node:os';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openTunnel } from './tunnel.js';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const port = Number(process.env.PORT) || 3000;
const share = process.argv.includes('--share');
let publicUrl = (process.env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
if (publicUrl && !share && !/^https?:\/\/[^/]+$/.test(publicUrl)) {
  console.error('PUBLIC_URL должен выглядеть так: https://chat.example.com');
  process.exit(1);
}

let tunnel, stopping = false;
if (share) {
  console.log('Получаю временный адрес в интернете…');
  try {
    tunnel = await openTunnel(port, () => {
      if (!stopping) console.error('\nВнешний адрес отключился. Перезапустите npm run share, адрес будет новым.');
    });
    publicUrl = tunnel.url;
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

const appName = process.env.APP_NAME || 'Astra';
const app = createApp({
  appName,
  publicUrl,
  dataDir: process.env.DATA_DIR || fileURLToPath(new URL('../data', import.meta.url)),
  trustProxy: share || process.env.TRUST_PROXY === '1',
  turnHost: process.env.TURN_HOST,
  turnSecret: process.env.TURN_SECRET,
});

app.server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE'
    ? `Порт ${port} уже занят. Закройте другую программу или задайте другой порт через PORT.`
    : e);
  tunnel?.stop();
  process.exit(1);
});

app.server.listen(port, () => {
  const local = `http://localhost:${port}`;
  console.log(`\n${appName} запущен на этом компьютере: ${local}`);
  if (publicUrl) console.log(`Адрес для друзей: ${publicUrl}`);
  else {
    for (const nets of Object.values(networkInterfaces())) {
      for (const n of nets) if (n.family === 'IPv4' && !n.internal) console.log(`В домашней сети (без голоса): http://${n.address}:${port}`);
    }
  }
  if (share) console.log('Адрес может заработать не сразу, подождите до минуты. При следующем запуске он будет другим.');
  const code = app.ownerInvite();
  if (code) console.log(`\nВаша ссылка владельца (откройте первой, никому не давайте):\n${publicUrl || local}/invite/${code}`);
  console.log('\nОстановить: Ctrl+C\n');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    tunnel?.stop();
    app.close().then(() => process.exit(0));
  });
}
