// Did the song get into the take? (An amp that sends the phone's Bluetooth
// audio back over USB, or speakers instead of headphones.) The take is compared
// with what the app was playing: the song itself turns up at one steady delay,
// at all pitches at once. Someone playing along doesn't, even on the same notes.
import { RATE, toAnalysisRate, makeFFT } from './detect.js';

const N = 65536, PIECE = 32768; // ~3 s pieces, delays up to ~1.4 s
const REACH = Math.round(1.4 * RATE);
const LOW = 200, HIGH = 4500; // Hz
const CLEAR = 7; // how far a piece's peak must stand out
const W = 1024; // for measuring how loud it is
const FAINT = -40; // dB; a trace (headphones near a mic) does no harm

// mic, out: Float32Arrays on the same clock. Returns null, or { delay (s),
// level (dB, roughly: the song against everything in the take) }.
export function songInTake(mic, out, rate) {
  const y = toAnalysisRate(mic, rate), x = toAnalysisRate(out, rate), fft = makeFFT(N);
  const lo = Math.round(LOW * N / RATE), hi = Math.round(HIGH * N / RATE);
  const found = [];
  let pieces = 0;
  for (let s = 0; s + PIECE / 2 < x.length; s += PIECE) {
    const re = new Float64Array(N), im = new Float64Array(N);
    let ex = 0, ey = 0;
    for (let i = 0; i < N && s + i < x.length; i++) {
      if (i < PIECE) { re[i] = x[s + i]; ex += re[i] ** 2; }
      if (i < PIECE + REACH) { im[i] = y[s + i] || 0; ey += im[i] ** 2; }
    }
    if (ex < PIECE * 1e-8 || ey < PIECE * 1e-10) continue; // (silence)
    pieces++;
    fft(re, im);
    // every frequency counts the same: only the delay is left
    const cr = new Float64Array(N), ci = new Float64Array(N);
    for (let k = lo; k < hi; k++) {
      const n = N - k, ar = re[k] + re[n], ai = im[k] - im[n], br = im[k] + im[n], bi = re[n] - re[k];
      const r = ar * br + ai * bi, i = ar * bi - ai * br, m = Math.hypot(r, i) || 1;
      cr[k] = cr[n] = r / m;
      ci[k] = i / m; ci[n] = -ci[k];
    }
    fft(cr, ci, true);
    let at = 0, sum = 0;
    for (let i = 0; i < REACH; i++) { sum += cr[i] ** 2; if (Math.abs(cr[i]) > Math.abs(cr[at])) at = i; }
    found.push({ s, at, clear: Math.abs(cr[at]) / Math.sqrt(sum / REACH) });
  }
  // the same delay (within 10 ms) in most of the take
  const good = found.filter((f) => f.clear > CLEAR);
  if (!good.length) return null;
  const near = (d) => good.filter((f) => Math.abs(f.at - d) < 0.01 * RATE);
  const same = good.map((f) => near(f.at)).reduce((a, b) => (b.length > a.length ? b : a));
  if (same.length < Math.max(Math.min(2, pieces), pieces / 2)) return null;

  // how loud: the part of the take that follows the song, frequency by frequency
  const small = makeFFT(W), H = W / 2, xx = new Float64Array(H), yy = new Float64Array(H), xr = new Float64Array(H), xi = new Float64Array(H);
  let count = 0;
  for (const f of same) {
    for (let o = f.s; o < f.s + PIECE && o + f.at + W < y.length; o += H) {
      const re = new Float64Array(W), im = new Float64Array(W);
      for (let i = 0; i < W; i++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / W); re[i] = w * x[o + i]; im[i] = w * y[o + f.at + i]; }
      small(re, im);
      for (let k = 1; k < H; k++) {
        const n = W - k, ar = re[k] + re[n], ai = im[k] - im[n], br = im[k] + im[n], bi = re[n] - re[k];
        xx[k] += ar * ar + ai * ai; yy[k] += br * br + bi * bi;
        xr[k] += ar * br + ai * bi; xi[k] += ar * bi - ai * br;
      }
      count++;
    }
  }
  // (judged above 1 kHz, where your own notes don't get in the way)
  const gains = [], from = Math.round(1000 * W / RATE), to = Math.round(HIGH * W / RATE);
  for (let k = from; k < to; k++) if (xx[k] > 0) gains.push(Math.max(0, (xr[k] ** 2 + xi[k] ** 2) / xx[k] - 2 * yy[k] / count) / xx[k]);
  gains.sort((p, q) => p - q);
  const g = gains[gains.length >> 1] || 0; // (power)
  let song = 0, all = 0;
  for (let k = 1; k < H; k++) { song += g * xx[k]; all += yy[k]; }
  const level = 10 * Math.log10(song / (all || 1) + 1e-9);
  if (level < FAINT) return null;
  return { delay: same[0].at / RATE, level };
}
