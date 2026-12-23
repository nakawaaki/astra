// Захват и воспроизведение звука для запасного пути через сервер.
const FRAME = 960; // 20 мс при 48 кГц

registerProcessor('astra-capture', class extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(FRAME); this.n = 0; }
  process([input]) {
    const ch = input[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === FRAME) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(FRAME);
        this.n = 0;
      }
    }
    return true;
  }
});

// Небольшой запас (около 80 мс) сглаживает неровную доставку, лишнее сверх 300 мс выбрасываем.
registerProcessor('astra-play', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = []; this.offset = 0; this.size = 0; this.playing = false; this.open = true;
    this.port.onmessage = ({ data }) => {
      if (data === 'close') { this.open = false; return; }
      this.queue.push(data);
      this.size += data.length;
      while (this.size > 14400) { this.size -= this.queue.shift().length - this.offset; this.offset = 0; }
    };
  }
  process(_, [output]) {
    const out = output[0];
    if (!this.playing && this.size >= 3840) this.playing = true;
    if (this.playing) {
      for (let i = 0; i < out.length; i++) {
        if (!this.queue.length) { this.playing = false; break; }
        out[i] = this.queue[0][this.offset++];
        this.size--;
        if (this.offset === this.queue[0].length) { this.queue.shift(); this.offset = 0; }
      }
    }
    return this.open;
  }
});
