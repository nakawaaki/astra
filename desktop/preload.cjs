const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  // Своё окно запуска и панель. Главный процесс ещё раз проверяет, кто к нему обращается.
  contextBridge.exposeInMainWorld('astra', {
    get: () => ipcRenderer.invoke('astra:get'),
    run: (action, arg) => ipcRenderer.invoke('astra:run', action, arg),
    onUpdate: (fn) => ipcRenderer.on('astra:update', () => fn()),
  });
} else {
  // Чат (в том числе чужой сервер) доступа к приложению не получает. Только синхронизируем язык.
  try { localStorage.setItem('lang', ipcRenderer.sendSync('astra:lang-now')); } catch { /* не критично */ }
  const KEYS = ['mic', 'sounds', 'screen', 'emoji', 'picker', 'no-members', 'fold-text', 'fold-voice', 'theme', 'volumes'];
  try {
    const saved = ipcRenderer.sendSync('astra:prefs-now');
    for (const k of KEYS) if (typeof saved[k] === 'string' && localStorage.getItem(k) === null) localStorage.setItem(k, saved[k]);
    let last = '';
    const keep = () => {
      const now = {};
      for (const k of KEYS) { const v = localStorage.getItem(k); if (v !== null) now[k] = v; }
      const text = JSON.stringify(now);
      if (text !== last) { last = text; ipcRenderer.send('astra:prefs', now); }
    };
    setInterval(keep, 4000);
    window.addEventListener('pagehide', keep);
    // Тему сообщаем сразу: по ней приложение красит рамку окна.
    window.addEventListener('DOMContentLoaded', () => new MutationObserver(keep).observe(document.documentElement, { attributeFilter: ['data-theme'] }));
  } catch { /* не критично */ }
  window.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement;
    new MutationObserver(() => ipcRenderer.send('astra:lang', root.lang)).observe(root, { attributeFilter: ['lang'] });
  });
}

// Полоска обновления. Живёт в закрытом теневом дереве: страница чата не видит её и не может нажать кнопку сама.
window.addEventListener('DOMContentLoaded', () => {
  const holder = document.createElement('div');
  const root = holder.attachShadow({ mode: 'closed' });
  const css = (node, text) => { node.style.cssText = text; return node; };
  css(holder, 'all: initial; position: fixed; z-index: 2147483647; top: 10px; left: 50%; transform: translateX(-50%); max-width: calc(100vw - 24px);');
  ipcRenderer.on('astra:update-bar', (_, bar) => {
    root.replaceChildren();
    if (!bar) { holder.remove(); return; }
    const box = css(document.createElement('div'), 'display: flex; align-items: center; gap: 10px; padding: 8px 8px 8px 16px; min-height: 36px; border-radius: 10px; background: #1c1e23; color: #e6e8ec; border: 1px solid #f2b84b; box-shadow: 0 6px 24px rgb(0 0 0 / .45); font: 15px/1.35 "Segoe UI", system-ui, sans-serif;');
    box.setAttribute('role', 'status');
    const text = css(document.createElement('span'), 'padding-right: 6px;');
    text.textContent = bar.text;
    box.append(text);
    for (const [label, channel, look] of [
      [bar.install, 'astra:update-install', 'background: #f2b84b; color: #231a06; font-weight: 600;'],
      [bar.close, 'astra:update-close', 'background: none; color: #a0a6b1;'],
    ]) {
      if (!label) continue;
      const button = css(document.createElement('button'), `font: inherit; border: 0; border-radius: 7px; padding: 7px 14px; cursor: pointer; white-space: nowrap; ${look}`);
      button.textContent = label;
      button.addEventListener('click', (e) => { if (e.isTrusted) ipcRenderer.send(channel); });
      box.append(button);
    }
    root.append(box);
    if (!holder.isConnected) document.documentElement.append(holder);
  });
  ipcRenderer.send('astra:update-ready');
});
