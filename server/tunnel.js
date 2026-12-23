// Временный внешний адрес через Cloudflare Quick Tunnel: npm run share и приложение для Windows
import { spawn } from 'node:child_process';

export function openTunnel(port, onExit, program = process.env.CLOUDFLARED || 'cloudflared', signal = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(program,
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '', done = false, waiting = false;
    const timer = setTimeout(() => finish(new Error('cloudflared не выдал адрес за 40 секунд')), 40_000);

    function finish(error, url) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve({ url, stop: () => child.kill() });
    }
    const read = (chunk) => {
      if (done) return;
      log = (log + chunk).slice(-8000);
      const url = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(log)?.[0];
      if (!url) return;
      // Адрес печатается раньше, чем начинает работать, поэтому ждём само соединение.
      if (/Registered tunnel connection/.test(log)) finish(null, url);
      else if (!waiting) { waiting = true; setTimeout(() => finish(null, url), 10_000); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    signal?.addEventListener('abort', () => finish(new Error('Остановлено')), { once: true });
    child.on('error', (e) => finish(e.code === 'ENOENT'
      ? Object.assign(new Error('Не найдена программа cloudflared. Установите её (как — в README) и откройте терминал заново'), { code: 'ENOENT' })
      : e));
    child.on('exit', () => {
      if (done) onExit();
      else finish(new Error(`cloudflared остановился:\n${log.trim()}`));
    });
  });
}
