// Микрофон: настройки, шумоподавление, громкость. Плюс сжатие звука для запасного пути через сервер.
import { t } from './i18n.js';

const DEFAULTS = { input: '', output: '', noise: 'smart', strength: 50, echo: true, gain: true, volume: 100 };

export const micSettings = { ...DEFAULTS };
try { Object.assign(micSettings, JSON.parse(localStorage.getItem('mic') ?? '{}')); } catch { /* по умолчанию */ }
// В прошлой версии был один сильный режим. Новый «умный» мягче, и его силу можно менять.
if (!['smart', 'rnnoise', 'standard', 'off'].includes(micSettings.noise)) micSettings.noise = 'smart';

function saveSettings() {
  try { localStorage.setItem('mic', JSON.stringify(micSettings)); } catch { /* не запомнится */ }
}

let ctx = null, worklet = null, rnnoise = null, smart = null, smartReady = false;

export function audioContext() {
  ctx ??= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  ctx.resume().catch(() => {});
  return ctx;
}
const loadWorklet = () => (worklet ??= audioContext().audioWorklet.addModule('/audio-worklet.js')
  .catch((e) => { worklet = null; throw e; }));
const loadRnnoise = () => (rnnoise ??= Promise.all([
  fetch('/vendor/rnnoise.wasm').then((r) => { if (!r.ok) throw new Error('rnnoise'); return r.arrayBuffer(); }),
  audioContext().audioWorklet.addModule('/vendor/rnnoise-worklet.js'),
]).then(([wasm]) => wasm).catch((e) => { rnnoise = null; throw e; }));

// Модель весит около 11 МБ. Скачивается один раз, потом браузер берёт её из своей памяти.
const loadSmart = () => (smart ??= Promise.all([
  WebAssembly.compileStreaming(fetch('/vendor/deepfilter-1.wasm')),
  audioContext().audioWorklet.addModule('/vendor/deepfilter-worklet.js'),
]).then(([wasm]) => { smartReady = true; return wasm; }).catch((e) => { smart = null; throw e; }));

// Насколько приглушать шум, в децибелах: 50 % — это 20 дБ, 100 % — убирать полностью.
const attenuation = () => (micSettings.strength >= 100 ? 100 : micSettings.strength * 0.4);

// ---------- микрофон ----------

// Номера устройств у каждого адреса сервера свои, а названия одинаковы. После переезда находим устройство по названию.
async function matchDevices() {
  if (!micSettings.input && !micSettings.output) return;
  const { inputs, outputs } = await devices().catch(() => ({ inputs: [], outputs: [] }));
  for (const [key, list] of [['input', inputs], ['output', outputs]]) {
    if (!micSettings[key] || list.some((d) => d.deviceId === micSettings[key])) continue;
    const same = list.find((d) => d.label && d.label === micSettings[`${key}Label`]);
    if (same) changeSettings({ [key]: same.deviceId });
  }
}

async function capture() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error(t('voice.needHttps'));
  await matchDevices();
  const audio = {
    echoCancellation: micSettings.echo,
    autoGainControl: micSettings.gain,
    // Нейросети чистят звук сами, двойная обработка портит голос. Пока модель качается, выручает встроенное.
    noiseSuppression: micSettings.noise === 'standard' || (micSettings.noise === 'smart' && !smartReady),
  };
  const get = (extra) => navigator.mediaDevices.getUserMedia({ audio: { ...audio, ...extra } });
  try {
    if (!micSettings.input) return await get({});
    try { return await get({ deviceId: { exact: micSettings.input } }); }
    catch (e) {
      if (!['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
      return await get({}); // выбранный микрофон отключили — берём обычный
    }
  } catch (e) {
    throw new Error(t({
      NotAllowedError: 'voice.micDenied', NotFoundError: 'voice.micMissing', NotReadableError: 'voice.micBusy',
    }[e.name] ?? 'voice.micFailed'));
  }
}

/*
 * Цепочка: микрофон → шумоподавление → громкость → stream.
 * stream не меняется при смене настроек, поэтому разговор не прерывается.
 */
export async function openMic({ onLost, onNotice }) {
  const c = audioContext();
  const volume = c.createGain();
  const out = c.createMediaStreamDestination();
  out.channelCount = 1;
  volume.connect(out);
  const level = meter(volume);
  let raw = null, source = null, filter = null, filterKind = '', monitor = false, closed = false, muted = false, run = 0;

  function drop() {
    for (const track of raw?.getTracks() ?? []) { track.onended = null; track.stop(); }
    source?.disconnect();
    if (filter) { filter.port.postMessage(filterKind === 'smart' ? { type: 'close' } : 'destroy'); filter.disconnect(); }
    raw = source = filter = null;
  }

  async function rebuild() {
    const id = ++run;
    drop(); // пока открыт прежний поток, браузер может оставить и прежнюю обработку
    const stream = await capture();
    const kind = micSettings.noise;
    let wasm = null;
    try {
      if (kind === 'rnnoise') wasm = await loadRnnoise();
      else if (kind === 'smart' && smartReady) wasm = await loadSmart();
      else if (kind === 'smart') {
        // Разговор не ждёт загрузки: модель подключится сама, когда докачается.
        loadSmart().then(() => { if (!closed && micSettings.noise === 'smart') return rebuild(); })
          .catch(() => { if (!closed) onNotice?.(t('mic.filterFailed')); });
      }
    } catch { onNotice?.(t('mic.filterFailed')); }
    if (closed || id !== run) { for (const track of stream.getTracks()) track.stop(); return; }
    drop();
    raw = stream;
    const [track] = raw.getAudioTracks();
    track.enabled = !muted;
    track.onended = () => onLost?.();
    source = c.createMediaStreamSource(raw);
    try {
      if (wasm) {
        filterKind = kind;
        filter = new AudioWorkletNode(c, kind === 'smart' ? 'deepfilternet-processor' : '@sapphi-red/web-noise-suppressor/rnnoise', {
          channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
          processorOptions: kind === 'smart' ? { wasmModule: wasm, attenuationLimit: attenuation() } : { maxChannels: 1, wasmBinary: wasm },
        });
        // Не запустился — модуль сам пропускает звук как есть, но сказать об этом нужно.
        if (kind === 'smart') filter.port.onmessage = (e) => { if (e.data?.error) { console.warn('Noise filter:', e.data.error); onNotice?.(t('mic.filterFailed')); } };
      }
    } catch (e) { console.warn('Noise filter:', e); filter = null; onNotice?.(t('mic.filterFailed')); }
    if (filter) source.connect(filter).connect(volume); else source.connect(volume);
  }

  const mic = {
    stream: out.stream,
    node: volume,
    level,
    rebuild,
    setMuted(on) {
      muted = on;
      for (const track of raw?.getAudioTracks() ?? []) track.enabled = !on;
      for (const track of out.stream.getAudioTracks()) track.enabled = !on;
    },
    applyStrength() { if (filterKind === 'smart') filter?.port.postMessage({ type: 'setAttenuationLimit', value: attenuation() }); },
    get filter() { return filter ? filterKind : ''; },
    applyVolume() { volume.gain.value = micSettings.volume / 100; },
    listen(on) { // «послушать себя»
      if (on === monitor) return;
      monitor = on;
      if (on) volume.connect(c.destination); else volume.disconnect(c.destination);
    },
    close() {
      closed = true;
      mic.listen(false);
      drop();
      level.close();
      volume.disconnect();
      for (const track of out.stream.getTracks()) track.stop();
    },
  };
  mic.applyVolume();
  try { await rebuild(); } catch (e) { mic.close(); throw e; }
  return mic;
}

export function changeSettings(change) {
  Object.assign(micSettings, change);
  saveSettings();
}

export async function devices() {
  const list = await navigator.mediaDevices?.enumerateDevices?.() ?? [];
  const pick = (kind) => list.filter((d) => d.kind === kind && d.deviceId && !['default', 'communications'].includes(d.deviceId));
  return { inputs: pick('audioinput'), outputs: 'setSinkId' in HTMLMediaElement.prototype ? pick('audiooutput') : [] };
}

export async function applyOutput(...targets) {
  for (const x of targets) await x?.setSinkId?.(micSettings.output).catch(() => x.setSinkId('').catch(() => {}));
}

// ---------- громкость: индикаторы и «кто говорит» ----------

export function meter(from) {
  const c = audioContext();
  const node = from instanceof MediaStream ? c.createMediaStreamSource(from) : from;
  const analyser = c.createAnalyser();
  analyser.fftSize = 512;
  node.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  let last = 0;
  const value = () => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    return Math.sqrt(sum / buf.length);
  };
  return {
    value,
    talking() {
      if (value() > 0.012) last = performance.now();
      return last > 0 && performance.now() - last < 350; // не мигаем между словами
    },
    close() { try { node.disconnect(analyser); } catch { /* уже отключён */ } },
  };
}

// ---------- запасной путь: звук через сервер ----------

const CODEC = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 };

export async function relaySupported() {
  try {
    return !!(await AudioEncoder.isConfigSupported({ ...CODEC, bitrate: 32000 })).supported
      && !!(await AudioDecoder.isConfigSupported(CODEC)).supported;
  } catch { return false; }
}

export async function relaySender(mic, sendPacket) {
  await loadWorklet();
  const c = audioContext();
  const node = new AudioWorkletNode(c, 'astra-capture', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
  let time = 0;
  const encoder = new AudioEncoder({
    output: (chunk) => { const b = new Uint8Array(1 + chunk.byteLength); chunk.copyTo(b.subarray(1)); sendPacket(b); },
    error: (e) => console.warn('Relay encoder:', e),
  });
  encoder.configure({ ...CODEC, bitrate: 32000, opus: { frameDuration: 20000, application: 'voip' } });
  node.port.onmessage = ({ data }) => {
    if (encoder.state !== 'configured') return;
    const frame = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: data.length, numberOfChannels: 1, timestamp: time, data });
    time += 20000;
    encoder.encode(frame);
    frame.close();
  };
  mic.node.connect(node);
  return { close() { try { mic.node.disconnect(node); } catch { /* уже отключён */ } node.port.onmessage = null; if (encoder.state !== 'closed') encoder.close(); } };
}

export async function relayReceiver() {
  await loadWorklet();
  const c = audioContext();
  const node = new AudioWorkletNode(c, 'astra-play', { numberOfInputs: 0, outputChannelCount: [1] });
  const gain = c.createGain();
  node.connect(gain).connect(c.destination);
  const level = meter(node);
  let time = 0;
  const decoder = new AudioDecoder({
    output: (audio) => {
      const pcm = new Float32Array(audio.numberOfFrames);
      audio.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
      audio.close();
      node.port.postMessage(pcm, [pcm.buffer]);
    },
    error: (e) => console.warn('Relay decoder:', e),
  });
  decoder.configure(CODEC);
  return {
    level,
    push(packet) {
      if (decoder.state !== 'configured') return;
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: time, data: packet }));
      time += 20000;
    },
    setMuted(on) { gain.gain.value = on ? 0 : 1; },
    close() { level.close(); node.port.postMessage('close'); node.disconnect(); gain.disconnect(); if (decoder.state !== 'closed') decoder.close(); },
  };
}
