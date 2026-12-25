// Records the microphone (or a plugged-in bass) and, next to it on the same
// audio clock, what the app itself is playing, so the two can be compared to
// the millisecond. Nothing leaves the device.

const WORKLET = `
class TakeRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = true;
    this.fresh();
    this.port.onmessage = () => { this.send(); this.port.postMessage({ done: true }); this.on = false; };
  }
  fresh() { this.n = 0; this.a = new Float32Array(4096); this.b = new Float32Array(4096); this.tap = new Float32Array(4096); this.out = new Float32Array(4096); }
  send() {
    if (!this.n) return;
    this.port.postMessage({ frame: this.frame, n: this.n, a: this.a, b: this.b, tap: this.tap, out: this.out }, [this.a.buffer, this.b.buffer, this.tap.buffer, this.out.buffer]);
    this.fresh();
  }
  process([mic, tap, out]) {
    if (!this.on) return false;
    if (!this.n) this.frame = currentFrame;
    if (mic[0]) this.a.set(mic[0], this.n);
    if (mic[1]) this.b.set(mic[1], this.n);
    for (const ch of tap) for (let i = 0; i < ch.length; i++) this.tap[this.n + i] += ch[i] / tap.length;
    for (const ch of out) for (let i = 0; i < ch.length; i++) this.out[this.n + i] += ch[i] / out.length;
    this.n += 128;
    if (this.n >= 4096) this.send();
    return true;
  }
}
registerProcessor('take-recorder', TakeRecorder);`;

const loaded = new WeakMap(); // AudioContext → promise
function loadWorklet(ctx) {
  if (!loaded.has(ctx)) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    loaded.set(ctx, ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url)));
  }
  return loaded.get(ctx);
}

// Open the input, with the phone-call processing off (it would bend the pitch
// and the timing). deviceId: a remembered choice, or '' for the default.
export async function openMic(deviceId) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser can’t record here (it needs https)');
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { ...audio, deviceId: { exact: deviceId } } : audio });
  } catch (e) {
    if (!deviceId || e.name === 'NotAllowedError') throw e;
    stream = await navigator.mediaDevices.getUserMedia({ audio }); // (that input is gone: use the default)
  }
  const track = stream.getAudioTracks()[0], s = track.getSettings?.() || {};
  return { stream, label: track.label, deviceId: s.deviceId || '', latency: s.latency || 0, close: () => stream.getTracks().forEach((t) => t.stop()) };
}

// Start recording: stop() resolves { start (audio-clock s of the first sample),
// rate, mic, tap, out }, mono at the context's rate. tapNode: the app's bass;
// outNode: everything the app plays.
export async function startRecording(ctx, mic, tapNode, outNode = null) {
  await loadWorklet(ctx);
  const node = new AudioWorkletNode(ctx, 'take-recorder', { numberOfInputs: 3, numberOfOutputs: 1 });
  const src = ctx.createMediaStreamSource(mic.stream);
  const chunks = [];
  let finished;
  const done = new Promise((r) => { finished = r; });
  node.port.onmessage = (e) => (e.data.done ? finished() : chunks.push(e.data));
  src.connect(node, 0, 0);
  tapNode?.connect(node, 0, 1);
  outNode?.connect(node, 0, 2);
  node.connect(ctx.destination); // (silent; keeps it running)
  const release = () => {
    try { src.disconnect(); } catch {}
    try { tapNode?.disconnect(node); } catch {}
    try { outNode?.disconnect(node); } catch {}
    try { node.disconnect(); } catch {}
  };
  return {
    async stop() {
      node.port.postMessage('stop');
      await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
      release();
      if (!chunks.length) throw new Error('Nothing was recorded');
      const first = chunks[0].frame, last = chunks[chunks.length - 1], len = last.frame + last.n - first;
      const join = (key) => {
        const out = new Float32Array(len);
        for (const c of chunks) out.set(c[key].subarray(0, c.n), c.frame - first);
        return out;
      };
      const loud = (key) => chunks.reduce((s, c) => { for (let i = 0; i < c.n; i += 4) s += c[key][i] ** 2; return s; }, 0);
      // an audio interface's second input: use whichever one you're plugged into
      return { start: first / ctx.sampleRate, rate: ctx.sampleRate, mic: join(loud('b') > loud('a') ? 'b' : 'a'), tap: tapNode ? join('tap') : null, out: outNode ? join('out') : null };
    },
  };
}

// Play short chirps into `out` and listen for them: how long sound takes from
// the app, out of the speaker or headphones, and back in. Resolves seconds, or
// null if they weren't heard clearly.
export async function measureDelay(ctx, mic, out) {
  const rate = ctx.sampleRate, n = Math.round(0.012 * rate), chirp = ctx.createBuffer(1, n, rate), c = chirp.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    c[i] = 0.7 * Math.sin(Math.PI * i / n) ** 2 * Math.sin(2 * Math.PI * (1000 * t + 125000 * t * t)); // 1 → 4 kHz
  }
  const rec = await startRecording(ctx, mic, null);
  const t0 = ctx.currentTime + 0.4, COUNT = 8, EVERY = 0.5;
  for (let k = 0; k < COUNT; k++) {
    const s = ctx.createBufferSource();
    s.buffer = chirp;
    s.connect(out);
    s.start(t0 + k * EVERY);
  }
  await new Promise((r) => setTimeout(r, (0.4 + COUNT * EVERY + 0.1) * 1000));
  const { start, mic: x } = await rec.stop();
  const found = [];
  for (let k = 0; k < COUNT; k++) {
    const a = Math.round((t0 + k * EVERY - start) * rate), span = Math.round(0.46 * rate);
    let best = 0, at = 0, sum = 0;
    for (let d = 0; d < span; d++) {
      let v = 0;
      for (let i = 0; i < n; i++) v += (x[a + d + i] || 0) * c[i];
      v = Math.abs(v);
      sum += v;
      if (v > best) { best = v; at = d; }
    }
    if (best > 12 * (sum / span)) found.push(at / rate);
  }
  found.sort((p, q) => p - q);
  const mid = found[found.length >> 1];
  return found.filter((d) => Math.abs(d - mid) < 0.004).length >= 5 ? mid : null;
}
