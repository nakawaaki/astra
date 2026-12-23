// Звуки голосового чата. Каждый составлен из нескольких нот, готовых файлов нет.
import { audioContext } from './audio.js';

export const SOUND_NAMES = ['join', 'leave', 'mute', 'unmute', 'deafen', 'undeafen', 'shareStart', 'shareStop', 'watchOpen', 'watchClose'];
export const soundSettings = { volume: 50, off: [] }; // off — какие звуки человек отключил
try {
  const saved = JSON.parse(localStorage.getItem('sounds') ?? '{}');
  if (typeof saved.volume === 'number') soundSettings.volume = saved.volume;
  // Раньше был один общий выключатель.
  if (saved.on === false) soundSettings.off = [...SOUND_NAMES];
  else if (Array.isArray(saved.off)) soundSettings.off = SOUND_NAMES.filter((n) => saved.off.includes(n));
} catch { /* по умолчанию */ }

export function changeSounds(change) {
  Object.assign(soundSettings, change);
  try { localStorage.setItem('sounds', JSON.stringify(soundSettings)); } catch { /* не запомнится */ }
}

// [нота в герцах, начало, длительность, громкость]; вторая запись после «/» — куда нота скользит.
const SOUNDS = {
  join: [[523, 0, 0.13], [784, 0.09, 0.22]],
  leave: [[659, 0, 0.13], [392, 0.09, 0.24]],
  mute: [[466, 0, 0.09], [349, 0.06, 0.12]],
  unmute: [[349, 0, 0.09], [466, 0.06, 0.12]],
  deafen: [[440, 0, 0.09], [330, 0.07, 0.09], [220, 0.14, 0.2]],
  undeafen: [[220, 0, 0.09], [330, 0.07, 0.09], [440, 0.14, 0.2]],
  shareStart: [[523, 0, 0.1], [659, 0.08, 0.1], [784, 0.16, 0.1], [1047, 0.24, 0.26]],
  shareStop: [[1047, 0, 0.1], [784, 0.08, 0.1], [523, 0.16, 0.26]],
  watchOpen: [[880, 0, 0.07, 0.7], [1319, 0.05, 0.16, 0.7]],
  watchClose: [[1175, 0, 0.07, 0.7], [698, 0.05, 0.16, 0.7]],
};

export function play(name) {
  if (soundSettings.off.includes(name) || !soundSettings.volume) return;
  const c = audioContext();
  const start = c.currentTime + 0.02;
  const master = c.createGain();
  // Слух воспринимает громкость нелинейно, поэтому ползунок возводим в квадрат.
  master.gain.value = (soundSettings.volume / 100) ** 2 * 0.5;
  master.connect(c.destination);
  let end = 0;
  for (const [freq, at, length, loud = 1] of SOUNDS[name]) {
    // Основной тон и тихая октава выше: звучит мягче, чем голая синусоида.
    for (const [ratio, level, type] of [[1, 1, 'sine'], [2, 0.18, 'triangle']]) {
      const osc = c.createOscillator(), env = c.createGain();
      osc.type = type;
      osc.frequency.value = freq * ratio;
      env.gain.setValueAtTime(0, start + at);
      env.gain.linearRampToValueAtTime(level * loud, start + at + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0008, start + at + length);
      osc.connect(env).connect(master);
      osc.start(start + at);
      osc.stop(start + at + length + 0.02);
    }
    end = Math.max(end, at + length);
  }
  setTimeout(() => master.disconnect(), (end + 0.3) * 1000);
}

// Сравнивает прежнее и новое состояние голоса и решает, что прозвучит. Не больше одного звука за раз.
export function soundFor(before, now) {
  if (!before) return null;
  if (before.channel !== now.channel) return now.channel ? 'join' : 'leave';
  if (before.deafened !== now.deafened) return now.deafened ? 'deafen' : 'undeafen';
  if (before.muted !== now.muted) return now.muted ? 'mute' : 'unmute';
  if (before.sharing !== now.sharing) return now.sharing ? 'shareStart' : 'shareStop';
  if (before.watching !== now.watching) return now.watching ? 'watchOpen' : 'watchClose';
  if (!now.channel) return null;
  const added = (a, b) => [...b].some((x) => !a.has(x));
  if (added(before.people, now.people)) return 'join';
  if (added(now.people, before.people)) return 'leave';
  if (added(before.live, now.live)) return 'shareStart';
  if (added(now.live, before.live)) return 'shareStop';
  return null;
}
