// Голос и показ экрана. Участники соединяются каждый с каждым напрямую (WebRTC).
// Если напрямую не вышло, голос временно идёт через сервер, а поиск прямого пути продолжается.
import { t } from './i18n.js';
import {
  applyOutput, audioContext, meter, openMic, relayReceiver, relaySender, relaySupported,
} from './audio.js';
import { videoReceiver, videoRelaySupported, videoSender } from './video-relay.js';

const RELAY_AFTER = 5000;                       // сколько ждём прямого соединения до запасного пути
const RETRY = [4000, 6000, 10000, 20000, 30000]; // паузы между попытками, дальше — каждые 30 с

export const SCREEN = {
  720: { width: 1280, height: 720, 30: 2_500_000, 60: 4_500_000 },
  1080: { width: 1920, height: 1080, 30: 5_000_000, 60: 8_000_000 },
};

export function createVoice({ send, sendPacket, congested, getIceServers, onChange, onTalking, onScreen, onNotice, volumeOf }) {
  const state = {
    channelId: null,      // куда вошли или входим
    joined: false,        // сервер подтвердил вход
    muted: false,
    deafened: false,
    sharing: false,
    participants: [],     // все люди во всех голосовых каналах
    links: new Map(),     // peerId -> connecting | connected | relay | failed
    talking: new Set(),   // peerId тех, кто сейчас говорит
    watching: null,       // { peerId, stream, canvas, status: connecting | live | relay | failed }
  };
  const peers = new Map();
  let myPeerId = null, mic = null, iceServers = [], meterTimer = null, canRelay = false;
  let attemptId = 0, relaySend = null, relayWanted = false;

  const person = (peerId) => state.participants.find((p) => p.peerId === peerId);

  // Громкость друга от 0 до 2. Обычный проигрыватель громче единицы не умеет, поэтому усиливаем отдельно.
  function applySound(p) {
    const wanted = volumeOf(person(p.id)?.userId);
    const volume = wanted < 1 ? wanted ** 2 : wanted; // тихую часть ползунка слышно ровнее
    const stream = p.audio.srcObject;
    const quiet = state.deafened || p.viaRelay;
    p.relay?.setVolume(state.deafened ? 0 : volume);
    p.audio.volume = Math.min(1, volume);
    if (p.boost && (volume <= 1 || p.boost.stream !== stream)) dropBoost(p);
    if (volume > 1 && stream && !p.boost) {
      const c = audioContext(), source = c.createMediaStreamSource(stream), gain = c.createGain();
      source.connect(gain).connect(c.destination);
      p.boost = { stream, source, gain };
    }
    if (p.boost) p.boost.gain.gain.value = quiet ? 0 : volume;
    p.audio.muted = quiet || !!p.boost;
  }
  function dropBoost(p) {
    p.boost?.source.disconnect();
    p.boost?.gain.disconnect();
    p.boost = null;
  }

  const applyMute = () => {
    mic?.setMuted(state.muted || state.deafened);
    for (const p of peers.values()) { applySound(p); }
  };
  const tellState = () => send({
    type: 'voice-state', muted: state.muted || state.deafened, deafened: state.deafened, sharing: state.sharing,
  });

  // ---------- вход и выход ----------

  async function join(channelId) {
    const id = ++attemptId;
    stopShare();
    closePeers();
    Object.assign(state, { channelId, joined: false });
    myPeerId = null;
    audioContext(); // создаём сразу по нажатию: позже браузер может не разрешить звук
    onChange();
    try {
      const [opened, servers, relay] = await Promise.all([
        mic ?? openMic({ onLost: () => { leave(); onNotice(t('voice.micLost')); }, onNotice }),
        getIceServers(), relaySupported(),
      ]);
      if (id !== attemptId) { if (opened !== mic) opened.close(); return; }
      mic = opened;
      iceServers = servers;
      canRelay = relay;
      applyMute();
      applyOutput(audioContext());
      meterTimer ??= setInterval(measure, 120);
      send({ type: 'voice-join', channelId, relay, muted: state.muted || state.deafened, deafened: state.deafened });
    } catch (e) {
      if (id !== attemptId) return;
      leave();
      onNotice(e.message);
    }
  }

  function leave(tellServer = true) {
    attemptId++;
    stopShare();
    if (tellServer) send({ type: 'voice-leave' });
    closePeers();
    setRelaySend(false);
    mic?.close();
    mic = null;
    clearInterval(meterTimer);
    meterTimer = null;
    state.talking.clear();
    Object.assign(state, { channelId: null, joined: false });
    myPeerId = null;
    onChange();
  }

  function closePeers() {
    for (const id of [...peers.keys()]) closePeer(id);
    unwatch(false);
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    peers.delete(id);
    state.links.delete(id);
    clearTimeout(p.relayTimer);
    clearTimeout(p.retryTimer);
    p.pc.onicecandidate = p.pc.ontrack = p.pc.onconnectionstatechange = null;
    p.pc.close();
    p.meter?.close();
    dropBoost(p);
    p.relay?.close();
    p.audio.srcObject = null;
  }

  // ---------- соединение с одним участником ----------

  // Первым звонит тот, кто вошёл последним, и повторные попытки тоже начинает он:
  // так встречных предложений не бывает.
  function openPeer(id, caller) {
    const pc = new RTCPeerConnection({ iceServers });
    const peer = {
      id, pc, caller, audio: new Audio(), meter: null, queue: Promise.resolve(), candidates: [],
      tries: 0, retryTimer: null, relayTimer: null, relay: null, viaRelay: false, video: null, boost: null,
    };
    peers.set(id, peer);
    state.links.set(id, 'connecting');
    peer.audio.autoplay = true;
    applySound(peer);
    applyOutput(peer.audio);
    for (const track of mic.stream.getAudioTracks()) pc.addTrack(track, mic.stream);
    // Место под экран готовим сразу. Потом картинка идёт по уже налаженному соединению, и показ начинается мгновенно.
    if (caller) peer.video = pc.addTransceiver('video', { direction: 'sendrecv' });

    pc.onicecandidate = (e) => { if (e.candidate) signal(id, { candidate: e.candidate }); };
    pc.ontrack = (e) => {
      if (e.track.kind !== 'audio') return;
      const stream = e.streams[0] ?? new MediaStream([e.track]);
      if (peer.audio.srcObject === stream) return;
      peer.audio.srcObject = stream;
      applySound(peer);
      peer.audio.play().catch(() => onNotice(t('voice.playBlocked')));
      peer.meter?.close();
      peer.meter = meter(stream);
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') direct(peer);
      else if (s === 'failed') { useRelay(peer); retry(peer, 0); }
      else if (s === 'disconnected') lost(peer);
    };
    lost(peer);
    return peer;
  }

  const signal = (to, data) => send({ type: 'signal', to, data });

  function direct(peer) {
    clearTimeout(peer.relayTimer);
    clearTimeout(peer.retryTimer);
    peer.relayTimer = peer.retryTimer = null;
    peer.tries = 0;
    stopRelay(peer);
    state.links.set(peer.id, 'connected');
    attachScreen(peer);
    if (watch?.peerId === peer.id) watchDirect(peer);
    onChange();
  }

  // Прямой связи пока нет: скоро включим запасной путь и повторим попытку.
  function lost(peer) {
    peer.relayTimer ??= setTimeout(() => useRelay(peer), RELAY_AFTER);
    if (!peer.retryTimer) retry(peer, RETRY[0] * 2);
  }

  function retry(peer, delay) {
    clearTimeout(peer.retryTimer);
    peer.retryTimer = setTimeout(() => {
      peer.retryTimer = null;
      if (!peers.has(peer.id) || peer.pc.connectionState === 'connected') return;
      if (peer.caller) offer(peer, true);
      else signal(peer.id, { restart: true });
      retry(peer, RETRY[Math.min(peer.tries++, RETRY.length - 1)] + 4000);
    }, delay);
  }

  // Шаги одного соединения выполняются строго по очереди.
  function enqueue(peer, step) {
    peer.queue = peer.queue.then(step).catch((e) => {
      if (peer.pc.signalingState !== 'closed') console.warn('Voice connection:', e);
    });
  }

  function offer(peer, iceRestart = false) {
    enqueue(peer, async () => {
      if (peer.pc.signalingState !== 'stable') return; // ответ на прошлую попытку ещё в пути
      await peer.pc.setLocalDescription(await peer.pc.createOffer({ iceRestart }));
      signal(peer.id, { description: peer.pc.localDescription });
    });
  }

  function onSignal(from, data) {
    if (!state.joined || !data) return;
    if (data.screen) { onScreenSignal(from, data); return; }
    let peer = peers.get(from);
    if (!peer) {
      if (data.description?.type !== 'offer') return;
      peer = openPeer(from, false);
    }
    if (data.restart) {
      if (peer.caller && peer.pc.connectionState !== 'connected') offer(peer, true);
      return;
    }
    exchange(peer, data, (description) => signal(from, { description }));
  }

  // Принять описание или адрес, при необходимости ответить.
  function exchange(peer, data, answer) {
    const { pc } = peer;
    enqueue(peer, async () => {
      if (data.description) {
        await pc.setRemoteDescription(data.description);
        for (const c of peer.candidates.splice(0)) await pc.addIceCandidate(c);
        if (data.description.type === 'offer') {
          peer.video ??= pc.getTransceivers().find((x) => x.receiver.track.kind === 'video') ?? null;
          if (peer.video) peer.video.direction = 'sendrecv';
          await pc.setLocalDescription(await pc.createAnswer());
          answer(pc.localDescription);
        }
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else peer.candidates.push(data.candidate);
      }
    });
  }

  // ---------- запасной путь через сервер ----------

  async function useRelay(peer) {
    if (peer.viaRelay || !peers.has(peer.id)) return;
    if (watch?.peerId === peer.id && !watch.relay) { show({ status: 'connecting' }); watchRelay(); }
    if (!canRelay || !person(peer.id)?.relay) { state.links.set(peer.id, 'failed'); onChange(); return; }
    peer.viaRelay = true;
    applySound(peer);
    state.links.set(peer.id, 'relay');
    onChange();
    try {
      const receiver = await relayReceiver();
      if (!peer.viaRelay || !peers.has(peer.id)) { receiver.close(); return; }
      peer.relay = receiver;
      applySound(peer);
      send({ type: 'relay', from: peer.id, on: true });
    } catch (e) {
      console.warn('Relay:', e);
      peer.viaRelay = false;
      state.links.set(peer.id, 'failed');
      onChange();
    }
  }

  function stopRelay(peer) {
    if (!peer.viaRelay) return;
    peer.viaRelay = false;
    peer.relay?.close();
    peer.relay = null;
    applySound(peer);
    send({ type: 'relay', from: peer.id, on: false });
  }

  // Сервер сообщает, нужны ли кому-то наши пакеты.
  async function setRelaySend(on) {
    relayWanted = on;
    if (!on) { relaySend?.close(); relaySend = null; return; }
    if (relaySend || !mic) return;
    const from = mic;
    try {
      const sender = await relaySender(from, (packet) => { if (!state.muted && !state.deafened) sendPacket(packet); });
      if (!relayWanted || mic !== from || relaySend) sender.close();
      else relaySend = sender;
    } catch (e) { console.warn('Relay:', e); }
  }

  function onPacket(buffer) {
    const rid = new DataView(buffer).getUint32(0, true);
    const from = state.participants.find((p) => p.rid === rid)?.peerId;
    const packet = new Uint8Array(buffer, 4);
    if (packet[0] === 0) peers.get(from)?.relay?.push(packet.subarray(1));
    else if (watch?.peerId === from) watch.relay?.push(packet);
  }

  // ---------- показ экрана ----------
  // Картинка идёт по голосовому соединению и только тем, кто нажал «Смотреть».

  let share = null;      // { stream, track, bitrate, fps, viewers: Set }
  let watch = null;      // { peerId, timer, relay }
  let videoSend = null;  // передача экрана через сервер

  async function startShare(quality, fps) {
    const preset = SCREEN[quality];
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: preset.width, max: preset.width }, height: { ideal: preset.height, max: preset.height },
          frameRate: { ideal: fps, max: fps },
        },
        audio: false,
      });
    } catch (e) {
      if (['NotAllowedError', 'AbortError'].includes(e.name)) return; // передумали
      throw new Error(t('screen.unsupported'));
    }
    const [track] = stream.getVideoTracks();
    if (!state.joined) { track.stop(); return; }
    stopShare();
    // 60 кадров — для игр и видео, 30 — чтобы текст оставался чётким.
    track.contentHint = fps === 60 ? 'motion' : 'detail';
    track.onended = () => stopShare();
    share = { stream, track, bitrate: preset[fps], fps, viewers: new Set() };
    state.sharing = true;
    tellState();
    onChange();
  }

  function stopShare() {
    if (!share) return;
    setVideoSend(false);
    for (const id of share.viewers) detachScreen(peers.get(id));
    share.track.onended = null;
    share.track.stop();
    share = null;
    state.sharing = false;
    tellState();
    onChange();
  }

  async function attachScreen(peer) {
    if (!share?.viewers.has(peer?.id) || !peer.video || peer.pc.connectionState !== 'connected') return;
    const { track, bitrate, fps } = share;
    const { sender } = peer.video;
    try {
      const params = sender.getParameters();
      if (params.encodings?.[0]) Object.assign(params.encodings[0], { maxBitrate: bitrate, maxFramerate: fps });
      // Когда сети или процессору тяжело: при 30 кадрах бережём чёткость, при 60 — и чёткость, и плавность.
      params.degradationPreference = fps === 60 ? 'balanced' : 'maintain-resolution';
      await sender.setParameters(params).catch(() => {}); // не все браузеры умеют всё
      if (share?.track === track && share.viewers.has(peer.id)) await sender.replaceTrack(track);
    } catch (e) { console.warn('Screen:', e); }
  }
  function detachScreen(peer) { peer?.video?.sender.replaceTrack(null).catch(() => {}); }

  // Сервер сообщает, что кому-то нужен экран через него. Повторное «да» — просьба о полном кадре.
  function setVideoSend(on) {
    if (!on || !share) { videoSend?.close(); videoSend = null; return; }
    if (videoSend) { videoSend.key(); return; }
    if (videoRelaySupported()) videoSend = videoSender(share.track, { sendPacket, congested });
  }

  function onScreenSignal(from, data) {
    if (!share) return;
    if (data.screen === 'watch') { share.viewers.add(from); attachScreen(peers.get(from)); }
    else if (data.screen === 'unwatch') { share.viewers.delete(from); detachScreen(peers.get(from)); }
  }

  const show = (change) => { Object.assign(state.watching, change); onScreen(); };

  function watchScreen(peerId) {
    unwatch();
    watch = { peerId, timer: null, relay: null };
    state.watching = { peerId, stream: null, canvas: null, status: 'connecting' };
    signal(peerId, { screen: 'watch' });
    const peer = peers.get(peerId);
    if (state.links.get(peerId) === 'connected') watchDirect(peer);
    else watchRelay();
    onChange();
    onScreen();
  }

  function watchDirect(peer) {
    if (!peer?.video) { watchRelay(); return; }
    show({ stream: new MediaStream([peer.video.receiver.track]) });
    // Картинка по прямому пути обычно появляется за секунду. Если нет — берём её через сервер.
    clearTimeout(watch.timer);
    watch.timer = setTimeout(watchRelay, 5000);
  }

  function watchRelay() {
    const mine = watch;
    if (!mine || mine.relay) return;
    if (!('VideoDecoder' in globalThis)) { show({ status: 'failed' }); return; }
    const ask = () => send({ type: 'relay-video', from: mine.peerId, on: true });
    mine.relay = videoReceiver({
      askKey: ask,
      onFrame: () => { if (watch === mine && mine.relay && state.watching.status !== 'relay') { clearTimeout(mine.timer); show({ status: 'relay', canvas: mine.relay.canvas }); } },
    });
    ask();
    clearTimeout(mine.timer);
    mine.timer = setTimeout(() => { if (watch === mine && state.watching.status === 'connecting') show({ status: 'failed' }); }, 15_000);
  }

  // Страница увидела первый кадр по прямому пути: сервер больше не нужен.
  function screenLive() {
    if (!watch || !state.watching.stream) return;
    clearTimeout(watch.timer);
    stopWatchRelay();
    if (state.watching.status !== 'live') show({ status: 'live', canvas: null });
  }

  function stopWatchRelay() {
    if (!watch?.relay) return;
    watch.relay.close();
    watch.relay = null;
    send({ type: 'relay-video', from: watch.peerId, on: false });
  }

  function unwatch(tell = true) {
    if (!watch) return;
    clearTimeout(watch.timer);
    stopWatchRelay();
    if (tell) signal(watch.peerId, { screen: 'unwatch' });
    watch = null;
    state.watching = null;
    onChange();
    onScreen();
  }

  // ---------- события ----------

  function measure() {
    const now = new Set();
    if (myPeerId && !state.muted && !state.deafened && mic?.level.talking()) now.add(myPeerId);
    for (const [id, p] of peers) if ((p.viaRelay ? p.relay?.level : p.meter)?.talking()) now.add(id);
    if (now.size !== state.talking.size || [...now].some((id) => !state.talking.has(id))) {
      state.talking = now;
      onTalking();
    }
  }

  function setParticipants(list) {
    state.participants = list;
    const alive = new Set(list.map((p) => p.peerId));
    for (const id of [...peers.keys()]) if (!alive.has(id)) closePeer(id);
    for (const p of peers.values()) applySound(p);
    for (const id of [...share?.viewers ?? []]) if (!alive.has(id)) share.viewers.delete(id);
    if (watch && !person(watch.peerId)?.sharing) unwatch(false);
    onChange();
  }

  function handle(event) {
    if (event.type === 'voice') setParticipants(event.participants);
    else if (event.type === 'signal') onSignal(event.from, event.data);
    else if (event.type === 'relay-send') setRelaySend(event.on);
    else if (event.type === 'relay-video-send') setVideoSend(event.on);
    else if (event.type === 'voice-joined') {
      if (event.channelId !== state.channelId || !mic) return;
      myPeerId = event.peerId;
      state.joined = true;
      for (const id of event.peers) offer(openPeer(id, true));
      onChange();
    } else if (event.type === 'voice-ended') {
      leave(false);
      onNotice(t(`err.${event.reason}`, event.params));
    }
  }

  function toggleMute() {
    if (state.deafened) { state.deafened = false; state.muted = false; } // микрофон без звука не включаем
    else state.muted = !state.muted;
    changed();
  }
  function toggleDeafen() { state.deafened = !state.deafened; changed(); }
  function changed() { applyMute(); tellState(); onChange(); }

  return {
    state, join, leave, handle, onPacket, screenLive, setParticipants, toggleMute, toggleDeafen,
    startShare, stopShare, watchScreen, unwatch,
    volumeChanged() { for (const p of peers.values()) applySound(p); },
    get mic() { return mic; },
    get myPeerId() { return myPeerId; },
    outputChanged() { applyOutput(audioContext(), ...[...peers.values()].map((p) => p.audio)); },
    // Связь с сервером пропала: он уже считает нас вышедшими. Вернётся — войдём снова.
    onSocketClose() {
      stopShare(); closePeers(); setRelaySend(false);
      state.joined = false; state.participants = []; onChange();
    },
    onSocketOpen() { if (state.channelId && !state.joined) join(state.channelId); },
  };
}
