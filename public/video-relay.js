// Экран через сервер: запасной путь, пока нет прямого соединения. До 720p и 15 кадров.
const FPS = 15, MAX_W = 1280, MAX_H = 720, BITRATES = [1_500_000, 900_000, 500_000];

export const videoRelaySupported = () => 'MediaStreamTrackProcessor' in globalThis && 'VideoEncoder' in globalThis;

// Пакет: [1][ключевой кадр?][ширина u16][высота u16][данные]
export function videoSender(track, { sendPacket, congested }) {
  const own = track.clone();
  const reader = new MediaStreamTrackProcessor({ track: own }).readable.getReader();
  const canvas = new OffscreenCanvas(2, 2);
  const g = canvas.getContext('2d', { alpha: false });
  let dirty = false, wantKey = true, closed = false, drawn = 0, time = 0, sinceKey = 0, level = 0, lowered = 0;

  const encoder = new VideoEncoder({
    output(chunk) {
      const packet = new Uint8Array(6 + chunk.byteLength);
      const head = new DataView(packet.buffer);
      packet[0] = 1;
      packet[1] = chunk.type === 'key' ? 1 : 0;
      head.setUint16(2, canvas.width, true);
      head.setUint16(4, canvas.height, true);
      chunk.copyTo(packet.subarray(6));
      sendPacket(packet);
    },
    error: (e) => console.warn('Screen encoder:', e),
  });
  const configure = () => encoder.configure({
    codec: 'vp8', width: canvas.width, height: canvas.height, bitrate: BITRATES[level], framerate: FPS, latencyMode: 'realtime',
  });

  (async () => {
    for (;;) {
      const { value: frame, done } = await reader.read();
      if (done) return;
      const now = performance.now();
      if (!closed && now - drawn >= 1000 / FPS - 8) {
        const scale = Math.min(1, MAX_W / frame.displayWidth, MAX_H / frame.displayHeight);
        const w = Math.max(2, Math.round(frame.displayWidth * scale / 2) * 2), h = Math.max(2, Math.round(frame.displayHeight * scale / 2) * 2);
        if (canvas.width !== w || canvas.height !== h || encoder.state === 'unconfigured') {
          canvas.width = w; canvas.height = h;
          configure();
          wantKey = true;
        }
        g.drawImage(frame, 0, 0, w, h);
        drawn = now;
        dirty = true;
      }
      frame.close();
    }
  })().catch(() => {});

  // Неподвижный экран новых кадров не даёт, поэтому последний храним и по просьбе шлём ещё раз.
  const timer = setInterval(() => {
    if (encoder.state !== 'configured' || (!dirty && !wantKey) || encoder.encodeQueueSize > 1) return;
    if (congested()) {
      if (level < BITRATES.length - 1 && performance.now() - lowered > 3000) { lowered = performance.now(); level++; configure(); wantKey = true; }
      return;
    }
    const keyFrame = wantKey || ++sinceKey > FPS * 10;
    if (keyFrame) sinceKey = 0;
    const frame = new VideoFrame(canvas, { timestamp: time });
    time += 1e6 / FPS;
    encoder.encode(frame, { keyFrame });
    frame.close();
    dirty = wantKey = false;
  }, 1000 / FPS);

  return {
    key() { wantKey = true; },
    close() { closed = true; clearInterval(timer); reader.cancel().catch(() => {}); own.stop(); if (encoder.state !== 'closed') encoder.close(); },
  };
}

export function videoReceiver({ onFrame, askKey }) {
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d', { alpha: false });
  let ready = false, size = '', time = 0, asked = 0;
  const ask = () => { if (performance.now() - asked > 1000) { asked = performance.now(); askKey(); } };
  let decoder = null;
  const create = () => new VideoDecoder({
    output(frame) {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
      g.drawImage(frame, 0, 0);
      frame.close();
      onFrame();
    },
    error: (e) => { console.warn('Screen decoder:', e); ready = false; decoder = null; ask(); },
  });
  return {
    canvas,
    push(packet) {
      const head = new DataView(packet.buffer, packet.byteOffset);
      const key = packet[1] === 1;
      if (key) {
        const w = head.getUint16(2, true), h = head.getUint16(4, true);
        if (!decoder || size !== `${w}x${h}`) {
          if (decoder && decoder.state !== 'closed') decoder.close();
          decoder = create();
          decoder.configure({ codec: 'vp8', codedWidth: w, codedHeight: h, optimizeForLatency: true });
          size = `${w}x${h}`;
        }
        ready = true;
      }
      if (!ready || decoder?.state !== 'configured') { ask(); return; }
      decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: time, data: packet.subarray(6) }));
      time += 66_000;
    },
    close() { if (decoder && decoder.state !== 'closed') decoder.close(); decoder = null; ready = false; },
  };
}
