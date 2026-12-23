// Стикеры: показ в сообщениях и вкладка в окне эмодзи.
import { button, icon } from './icons.js';
import { t } from './i18n.js';

const FIRST_PACK = 'https://t.me/addstickers/VikostVSpack'; // предлагаем, пока паков нет
const src = (id) => `/api/sticker/${id}`;

// ---------- показ ----------

let lottie = null;
const loadLottie = () => (lottie ??= import('/vendor/lottie.js').then(() => globalThis.lottie));
const players = new Map(); // элемент -> { play, pause, destroy }

// Двигаются только стикеры на экране, иначе длинная переписка нагружала бы процессор.
const eye = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const p = players.get(e.target);
    if (p) { if (e.isIntersecting) p.play(); else p.pause(); }
  }
});
setInterval(() => {
  for (const [node, p] of players) if (!node.isConnected) { eye.unobserve(node); p.destroy(); players.delete(node); }
}, 5000);

export function stickerView(s) {
  const box = document.createElement('div');
  box.className = 'sticker';
  box.title = s.emoji;
  if (s.kind === 'image') {
    const img = document.createElement('img');
    Object.assign(img, { src: src(s.id), alt: s.emoji, loading: 'lazy', draggable: false });
    box.append(img);
    return box;
  }
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', s.emoji);
  if (s.kind === 'video') {
    const v = document.createElement('video');
    Object.assign(v, { src: src(s.id), muted: true, loop: true, playsInline: true, preload: 'metadata' });
    box.append(v);
    players.set(box, { play: () => v.play().catch(() => {}), pause: () => v.pause(), destroy: () => { v.removeAttribute('src'); v.load(); } });
  } else {
    let anim = null, wanted = false, dead = false;
    players.set(box, {
      play() {
        wanted = true;
        if (anim) { anim.play(); return; }
        loadLottie().then((l) => {
          if (dead || anim) return;
          anim = l.loadAnimation({ container: box, renderer: 'canvas', loop: true, autoplay: wanted, path: src(s.id) });
        }).catch(() => {});
      },
      pause() { wanted = false; anim?.pause(); },
      destroy() { dead = true; anim?.destroy(); },
    });
  }
  eye.observe(box);
  return box;
}

// ---------- вкладка ----------

export function createStickerPanel({ root, api, toast, confirm, onSend, getMe }) {
  let state = { telegram: false, packs: [] }, current = null, adding = false, progress = null, loaded = false;
  const make = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter(Boolean)); return n; };

  async function refresh() {
    state = await api('GET', '/stickers');
    loaded = true;
    if (!state.packs.some((p) => p.id === current)) current = state.packs[0]?.id ?? null;
    render();
  }

  const preview = (s) => {
    const still = s.kind === 'image' ? s.id : s.thumb;
    return still ? make('img', { src: src(still), alt: s.emoji, loading: 'lazy', draggable: false }) : make('span', { textContent: s.emoji || '★' });
  };

  function render() {
    const me = getMe();
    const showAdd = adding || !state.packs.length;
    const pack = state.packs.find((p) => p.id === current);
    const tabs = make('div', { className: 'pack-tabs' },
      ...state.packs.map((p) => {
        const b = make('button', { type: 'button', title: p.title, ariaLabel: p.title, className: !showAdd && p.id === current ? 'active' : '' }, preview(p.stickers[0]));
        b.onclick = () => { current = p.id; adding = false; render(); };
        return b;
      }),
      button('plus', t('stickers.add'), { type: 'button', className: `icon${showAdd ? ' active' : ''}`, onclick: () => { adding = true; render(); } }));
    root.replaceChildren(tabs, showAdd ? addForm(me) : packView(pack, me));
  }

  function packView(pack, me) {
    const head = make('div', { className: 'pack-head' }, make('b', { textContent: pack.title }));
    if (me.isOwner || pack.addedBy === me.id) {
      head.append(button('trash', t('stickers.remove'), {
        type: 'button', className: 'icon danger',
        onclick: async () => {
          if (!await confirm(t('stickers.removeAsk', { name: pack.title }), t('stickers.removeText'), t('common.delete'))) return;
          try { await api('DELETE', `/stickers/${pack.id}`); } catch (e) { toast(e.message); }
        },
      }));
    }
    const grid = make('div', { className: 'pack-grid' }, ...pack.stickers.map((s) => {
      const b = make('button', { type: 'button', title: s.emoji, ariaLabel: `${t('stickers.one')} ${s.emoji}` }, preview(s));
      b.onclick = () => onSend(s);
      return b;
    }));
    return make('div', { className: 'pack' }, head, grid);
  }

  function addForm(me) {
    const box = make('div', { className: 'pack-add' });
    if (progress) {
      box.append(make('p', { textContent: t('stickers.loading', progress) }), make('progress', { max: progress.total, value: progress.done }));
      return box;
    }
    const error = make('p', { className: 'error', role: 'alert' });
    const form = (label, input, action, submit) => {
      const go = make('button', { type: 'submit', className: 'primary', textContent: action });
      const f = make('form', {}, make('label', {}, make('span', { textContent: label }), input), error, go);
      f.onsubmit = async (e) => {
        e.preventDefault();
        error.textContent = '';
        go.disabled = true;
        try { await submit(input.value); } catch (err) { error.textContent = err.message; go.disabled = false; }
      };
      return f;
    };
    if (!state.telegram && !me.isOwner) {
      box.append(make('p', { textContent: t('stickers.askOwner') }));
    } else if (!state.telegram) {
      const steps = make('ol', {}, ...['stickers.step1', 'stickers.step2', 'stickers.step3'].map((k) => make('li', { textContent: t(k) })));
      steps.firstChild.append(' ', make('a', { href: 'https://t.me/BotFather', target: '_blank', rel: 'noopener noreferrer', textContent: '@BotFather' }));
      box.append(make('b', { textContent: t('stickers.connect') }), make('p', { className: 'muted', textContent: t('stickers.why') }), steps,
        form(t('stickers.token'), make('input', { type: 'password', autocomplete: 'off', spellcheck: false, required: true, placeholder: '123456789:AA…' }),
          t('stickers.connectButton'), async (token) => { await api('POST', '/telegram', { token }); await refresh(); }));
    } else {
      box.append(make('b', { textContent: t('stickers.add') }),
        form(t('stickers.link'), make('input', { value: state.packs.length ? '' : FIRST_PACK, spellcheck: false, required: true, placeholder: 'https://t.me/addstickers/…' }),
          t('stickers.addButton'), async (link) => {
            const r = await api('POST', '/stickers', { link });
            progress = { title: r.title, done: 0, total: r.total };
            render();
          }),
        make('p', { className: 'muted small', textContent: t('stickers.linkHint') }));
    }
    return box;
  }

  return {
    refresh,
    open() { if (!loaded) refresh().catch((e) => toast(e.message)); else render(); },
    render() { if (loaded) render(); },
    handle(event) {
      if (event.type === 'stickers') { if (loaded) refresh().catch(() => {}); return; }
      if (event.userId !== getMe().id) return;
      if (event.finished) {
        progress = null; adding = false;
        refresh().then(() => { current = state.packs.at(-1)?.id ?? null; render(); }).catch(() => {});
      } else if (event.error) { progress = null; toast(t(`err.${event.error}`)); render(); }
      else { progress = event; if (loaded) render(); }
    },
  };
}
