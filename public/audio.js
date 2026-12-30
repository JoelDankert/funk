// Audio worklets. Both work in place on 128-sample blocks, so they add no buffering.

const db = value => 20 * Math.log10(value + 1e-9);
const lin = value => 10 ** (value / 20);

function rms(block) {
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
  return Math.sqrt(sum / block.length);
}

// Microphone gate: opens within ~2 ms, stays open 250 ms after the last loud block.
registerProcessor('gate', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = true;
    this.threshold = -50;
    this.muted = false;
    this.gain = 0;
    this.hold = 0;
    this.peak = 0;
    this.blocks = 0;
    this.port.onmessage = ({data}) => Object.assign(this, data);
  }

  process([input], [output]) {
    const source = input[0];
    const target = output[0];
    if (!source) return true;
    const level = rms(source);
    this.peak = Math.max(this.peak, level);
    if (db(level) > this.threshold) this.hold = 0.25 * sampleRate;
    else this.hold -= source.length;
    const open = !this.muted && (!this.on || this.hold > 0);
    const step = open ? 1 / (0.002 * sampleRate) : -1 / (0.08 * sampleRate);
    for (let i = 0; i < source.length; i++) {
      this.gain = Math.min(1, Math.max(0, this.gain + step));
      target[i] = source[i] * this.gain;
    }
    if (++this.blocks >= 20) {
      this.port.postMessage({level: db(this.peak), open});
      this.blocks = 0;
      this.peak = 0;
    }
    return true;
  }
});

// Per-person loudness: tracks speech level only (silence never raises the gain)
// and moves everyone to the same target, times the listener's own volume for that person.
// A limiter catches sudden peaks.
registerProcessor('leveler', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.volume = 1;
    this.power = 0;       // running mean power of speech
    this.speech = 0;      // seconds of speech heard
    this.gain = 1;
    this.limit = 1;
    this.peak = 0;
    this.blocks = 0;
    this.port.onmessage = ({data}) => Object.assign(this, data);
  }

  process([input], [output]) {
    const source = input[0];
    const target = output[0];
    if (!source) return true;
    const level = rms(source);
    const seconds = source.length / sampleRate;
    if (level > lin(-50)) {
      this.speech += seconds;
      // Learn quickly at first, then average over about 1.5 s.
      const window = Math.min(1.5, Math.max(0.1, this.speech));
      this.power += (level * level - this.power) * Math.min(1, seconds / window);
    }
    const want = this.volume * (this.speech > 0.05
      ? Math.min(lin(24), Math.max(lin(-24), lin(-20) / Math.sqrt(this.power + 1e-12)))
      : 1);
    const glide = 1 - Math.exp(-seconds / (want < this.gain ? 0.05 : 0.3));
    const from = this.gain;
    this.gain += (want - this.gain) * glide;
    const release = 1 / (0.1 * sampleRate);
    for (let i = 0; i < source.length; i++) {
      const sample = source[i] * (from + (this.gain - from) * i / source.length);
      const size = Math.abs(sample);
      this.limit = Math.min(1, this.limit + release);
      if (size * this.limit > 0.9) this.limit = 0.9 / size;
      target[i] = sample * this.limit;
    }
    this.peak = Math.max(this.peak, level);
    if (++this.blocks >= 20) {
      this.port.postMessage({level: db(this.peak), out: db(rms(target)), gain: db(this.gain)});
      this.blocks = 0;
      this.peak = 0;
    }
    return true;
  }
});

// Noise suppression: RNNoise (public/noise.wasm). It works on 480-sample frames while audio
// comes in blocks of 128, so the output trails by 448 samples, the least that never runs dry.
// It leaves typing and hiss mostly alone, but knows speech well: without speech for 0.3 s
// everything is turned down by another 30 dB.
registerProcessor('noise', class extends AudioWorkletProcessor {
  constructor({processorOptions}) {
    super();
    try {
      const nothing = () => 0;
      const {exports: core} = new WebAssembly.Instance(new WebAssembly.Module(processorOptions.wasm), {env: {
        emscripten_memcpy_big: (to, from, size) => { new Uint8Array(core.memory.buffer).copyWithin(to, from, from + size); },
        emscripten_resize_heap: nothing, __assert_fail: nothing}});
      core.__wasm_call_ctors();
      this.state = core.rnnoise_create(0);
      this.frame = core.malloc(480 * 4);
      this.core = core;
      this.port.postMessage('ready');
    } catch (error) {
      this.port.postMessage(String(error));
    }
    this.ring = new Float32Array(1920);     // 15 blocks, 4 frames
    this.read = 1920 - 448;
    this.write = 0;
    this.clean = 0;
    this.gain = 0.03;
    this.hold = 0;
  }

  process([[source]], [[target]]) {
    if (!source) return true;
    if (!this.core) { target.set(source); return true; }
    const {ring, core} = this;
    ring.set(source, this.write);
    this.write += 128;
    if (this.write >= this.clean + 480) {
      const frame = new Float32Array(core.memory.buffer, this.frame, 480);
      for (let i = 0; i < 480; i++) frame[i] = ring[this.clean + i] * 32768;
      const speech = core.rnnoise_process_frame(this.state, this.frame, this.frame);
      this.hold = speech > 0.5 ? 30 : this.hold - 1;
      const step = this.hold > 0 ? 1 / 96 : -1 / 2400;      // open in 2 ms, close in 50 ms
      for (let i = 0; i < 480; i++) {
        this.gain = Math.min(1, Math.max(0.03, this.gain + step));
        ring[this.clean + i] = frame[i] / 32768 * this.gain;
      }
      this.clean += 480;
    }
    if (this.write === 1920) { this.write = 0; this.clean = 0; }
    for (let i = 0; i < 128; i++) target[i] = ring[(this.read + i) % 1920];
    this.read = (this.read + 128) % 1920;
    return true;
  }
});
