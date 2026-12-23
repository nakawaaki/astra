// Адрес для обновлений приложение получает при сборке на GitHub (GITHUB_REPOSITORY = владелец/репозиторий).
// Собранное на своём компьютере обновлений не ищет.
const [owner, repo] = (process.env.GITHUB_REPOSITORY ?? '').split('/');

module.exports = {
  appId: 'chat.astra.desktop',
  productName: 'Astra',
  electronVersion: '45.8.2',
  directories: { app: 'build/app', output: 'dist', buildResources: '.' },
  files: ['**/*'],
  extraResources: [{ from: 'vendor', to: '.' }, { from: 'cloudflared-LICENSE.txt', to: 'cloudflared-LICENSE.txt' }],
  electronLanguages: ['ru', 'uk', 'en-US'],
  compression: 'maximum',
  publish: repo ? { provider: 'github', owner, repo } : null,
  win: { icon: 'icon.ico', target: 'nsis' },
  nsis: {
    artifactName: 'Astra-Setup-${version}.${ext}',
    oneClick: true,
    perMachine: false,
    createDesktopShortcut: true,
    differentialPackage: false,
    installerLanguages: ['en_US', 'ru_RU', 'uk_UA'],
    deleteAppDataOnUninstall: false,
  },
};
