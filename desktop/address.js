// Разбор того, что вставил человек: ссылка-приглашение или просто адрес.
const LOCAL = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

export function parseAddress(raw) {
  let text = String(raw ?? '').trim();
  if (!text || /\s/.test(text)) return { error: 'badAddress' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `${LOCAL.test(text) ? 'http' : 'https'}://${text}`;
  let url;
  try { url = new URL(text); } catch { return { error: 'badAddress' }; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return { error: 'badAddress' };
  const local = LOCAL.test(url.hostname);
  if (!local && !url.hostname.includes('.')) return { error: 'badAddress' };
  if (url.protocol === 'http:' && !local) return { error: 'needHttps' }; // иначе пароль уйдёт открытым текстом
  const code = /^\/invite\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
  return { origin: url.origin, url: code ? `${url.origin}/invite/${code}` : `${url.origin}/` };
}
