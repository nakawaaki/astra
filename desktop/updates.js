// Обновление приложения с GitHub: проверяем сами, скачиваем и ставим только по кнопке.
import { app } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import updaterModule from './updater.cjs';

const EVERY = 4 * 60 * 60 * 1000;

export function createUpdates({ onChange, beforeInstall }) {
  // status: idle | checking | latest | available | loading | installing | error
  const state = { status: 'idle', version: '', percent: 0, supported: false };
  const set = (change) => { Object.assign(state, change); onChange(); };

  const testUrl = !app.isPackaged && process.env.ASTRA_UPDATE_URL; // только для проверки из исходников
  state.supported = !!testUrl || (app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')));
  if (!state.supported) return { state, check() {}, install() {} };

  const updater = new updaterModule.NsisUpdater(testUrl ? { provider: 'generic', url: testUrl } : undefined);
  if (testUrl) updater.forceDevUpdateConfig = true;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.disableDifferentialDownload = true;
  updater.logger = null;
  updater.on('error', (e) => console.error('Update:', e?.message ?? e));
  updater.on('download-progress', (p) => {
    const percent = Math.floor(p.percent);
    if (percent !== state.percent) set({ percent });
  });

  let busy = false;
  async function check(byHand = false) {
    if (busy || state.status === 'available') { if (byHand) onChange(true); return; }
    busy = true;
    if (byHand) set({ status: 'checking' });
    try {
      const found = await updater.checkForUpdates();
      if (found?.isUpdateAvailable) set({ status: 'available', version: found.updateInfo.version });
      else set({ status: byHand ? 'latest' : 'idle' });
    } catch { set({ status: byHand ? 'error' : 'idle' }); } // сами проверяем молча, без интернета не беспокоим
    finally { busy = false; }
  }

  async function install() {
    if (busy || state.status !== 'available') return;
    busy = true;
    set({ status: 'loading', percent: 0 });
    try {
      await updater.downloadUpdate(); // файл сверяется с контрольной суммой из выпуска
      set({ status: 'installing' });
      await beforeInstall();
      updater.quitAndInstall(true, true); // без вопросов установщика, потом Astra откроется сама
    } catch (e) {
      console.error('Update:', e?.message ?? e);
      busy = false;
      set({ status: 'error' });
    }
  }

  setTimeout(check, 5000);
  setInterval(check, EVERY);
  return { state, check, install };
}
