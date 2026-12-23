// Тема ставится до первой отрисовки, чтобы страница не мигала чужими цветами.
(() => {
  let theme = null;
  try { theme = localStorage.getItem('theme'); } catch { /* по умолчанию */ }
  document.documentElement.dataset.theme = ['light', 'ash', 'dark', 'onyx'].includes(theme) ? theme : 'ash';
})();
