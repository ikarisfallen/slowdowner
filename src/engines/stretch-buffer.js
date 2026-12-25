// A short mono recording at another speed (same pitch), made ahead of time with
// the engine that plays the song: it runs in an offline audio context, so
// playing the result costs no more than playing the original.
import { createSignalsmithEngine } from './signalsmith.js';

const PAD = 0.3; // s of silence either side (at the new speed), cut off again: the stretcher smears a sudden start

// rate: 0.5 = half as fast. Resolves to an AudioBuffer exactly 1 / rate as long.
export async function stretchBuffer(buffer, rate) {
  const sr = buffer.sampleRate, x = buffer.getChannelData(0);
  const pad = Math.round(PAD * sr), length = Math.round(x.length / rate), lead = Math.round(pad * rate);
  const input = new Float32Array(x.length + 2 * lead);
  input.set(x, lead);
  const ctx = new OfflineAudioContext(1, length + 2 * pad, sr);
  const engine = await createSignalsmithEngine(ctx);
  engine.outputNode.connect(ctx.destination);
  await engine.load([input]);
  engine.setSpeed(rate);
  engine.play(0);
  await engine.outputNode.latency(); // (an answer means the messages before it have arrived)
  const y = (await ctx.startRendering()).getChannelData(0);
  engine.dispose();
  const out = new AudioBuffer({ length, sampleRate: sr }), d = out.getChannelData(0), fade = Math.round(0.005 * sr);
  for (let i = 0; i < length; i++) d[i] = y[pad + i] * Math.min(1, i / fade, (length - i) / fade);
  return out;
}
