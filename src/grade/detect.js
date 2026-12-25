// Note detection for "Grade my playing": pitch per frame (YIN), note attacks
// (spectral flux) and splitting into notes. The functions down to
// contextOctaves are taken from the Bassline Transcriber (auto-transcriber
// js/dsp.js and js/transcribe.js), made synchronous since they run in a worker.

export const RATE = 11025; // analysis sample rate: plenty for bass fundamentals
const HOP = 128; // ~11.6 ms per frame
const YIN_WIN = 1024; // ~93 ms window, enough for B0 (31 Hz)
const MIN_FREQ = 28;
const MAX_FREQ = 600;
const N_CAND = 8; // YIN minima stored per frame

// The Transcriber's default settings.
const DEFAULTS = {
  minNote: 28, maxNote: 67, yinThreshold: 0.15, lowOctaveBias: 0, voicingThreshold: 0.35,
  silenceDb: -40, tuningCents: null, medianFrames: 5, octaveFix: true, octaveCheck: 0.06,
  onsetThreshold: 0.06, minNoteMs: 60, settleMs: 50, splitOnPitchChange: false, pitchChangeMs: 70,
};

const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);

export function makeFFT(n) {
  const levels = Math.round(Math.log2(n));
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos(2 * Math.PI * i / n);
    sin[i] = Math.sin(2 * Math.PI * i / n);
  }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0, x = i;
    for (let j = 0; j < levels; j++) { r = (r << 1) | (x & 1); x >>= 1; }
    rev[i] = r;
  }
  return function fft(re, im, inverse) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const s = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const wr = cos[k], wi = s * sin[k];
          const tr = re[l] * wr - im[l] * wi;
          const ti = re[l] * wi + im[l] * wr;
          re[l] = re[j] - tr; im[l] = im[j] - ti;
          re[j] += tr; im[j] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  };
}

function padSignal(x, pad) {
  const xp = new Float32Array(x.length + 2 * pad);
  xp.set(x, pad);
  return xp;
}

function analyzePitch(x, sr) {
  const W = YIN_WIN;
  const tauMin = Math.max(2, Math.floor(sr / MAX_FREQ));
  const tauMax = Math.min(Math.floor(sr / MIN_FREQ), W / 2 - 1);
  const L = W - tauMax;
  const xp = padSignal(x, W / 2);
  const nFrames = Math.ceil(x.length / HOP);
  const fft = makeFFT(W);
  const re = new Float64Array(W), im = new Float64Array(W);
  const pr = new Float64Array(W), pi = new Float64Array(W);
  const cs = new Float64Array(W + 1);
  const d = new Float64Array(tauMax + 2), cm = new Float64Array(tauMax + 2);
  const candTau = new Float32Array(nFrames * N_CAND);
  const candVal = new Float32Array(nFrames * N_CAND).fill(1);
  const rms = new Float32Array(nFrames);
  const ct = new Float64Array(N_CAND), cv = new Float64Array(N_CAND);

  for (let f = 0; f < nFrames; f++) {
    const off = f * HOP;
    cs[0] = 0;
    for (let j = 0; j < W; j++) {
      const v = xp[off + j];
      im[j] = v;
      re[j] = j < L ? v : 0;
      cs[j + 1] = cs[j] + v * v;
    }
    rms[f] = Math.sqrt((cs[W / 2 + 256] - cs[W / 2 - 256]) / 512);
    const r0 = cs[L];
    if (r0 < 1e-9) continue;

    fft(re, im, false);
    for (let k = 0; k < W; k++) {
      const nk = (W - k) % W;
      const zr = re[k], zi = im[k], cr = re[nk], ci = -im[nk];
      const ar = (zr + cr) / 2, ai = (zi + ci) / 2;
      const br = (zi - ci) / 2, bi = -(zr - cr) / 2;
      pr[k] = ar * br + ai * bi;
      pi[k] = ar * bi - ai * br;
    }
    fft(pr, pi, true);

    d[0] = 0; cm[0] = 1;
    let sum = 0;
    for (let tau = 1; tau <= tauMax + 1 && tau + L <= W; tau++) {
      const e = cs[tau + L] - cs[tau];
      d[tau] = Math.max(0, r0 + e - 2 * pr[tau]);
      sum += d[tau];
      cm[tau] = sum > 0 ? d[tau] * tau / sum : 1;
    }

    let nc = 0;
    for (let tau = tauMin; tau < tauMax; tau++) {
      const b = cm[tau];
      if (!(b < cm[tau - 1] && b <= cm[tau + 1])) continue;
      const a = cm[tau - 1], c = cm[tau + 1];
      const den = a - 2 * b + c;
      const delta = den > 0 ? 0.5 * (a - c) / den : 0;
      const val = b - 0.25 * (a - c) * delta;
      const t = tau + delta;
      if (nc < N_CAND) {
        ct[nc] = t; cv[nc] = val; nc++;
      } else {
        let worst = 0;
        for (let k = 1; k < N_CAND; k++) if (cv[k] > cv[worst]) worst = k;
        if (val < cv[worst]) { ct[worst] = t; cv[worst] = val; }
      }
    }
    // store sorted by tau (ascending = highest frequency first)
    const order = Array.from({ length: nc }, (_, k) => k).sort((p, q) => ct[p] - ct[q]);
    for (let k = 0; k < nc; k++) {
      candTau[f * N_CAND + k] = ct[order[k]];
      candVal[f * N_CAND + k] = cv[order[k]];
    }
  }
  return { sr, hop: HOP, fps: sr / HOP, nFrames, nCand: N_CAND, candTau, candVal, rms };
}

function onsetEnvelope(x, nFrames) {
  const W = 512;
  const xp = padSignal(x, W / 2);
  const fft = makeFFT(W);
  const re = new Float64Array(W), im = new Float64Array(W);
  const win = new Float64Array(W);
  for (let i = 0; i < W; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / W);
  const prev = new Float64Array(W / 2), cur = new Float64Array(W / 2);
  const env = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    const off = f * HOP;
    for (let j = 0; j < W; j++) { re[j] = (xp[off + j] || 0) * win[j]; im[j] = 0; }
    fft(re, im, false);
    let flux = 0;
    for (let k = 1; k < W / 2; k++) {
      cur[k] = Math.log(1 + 100 * Math.hypot(re[k], im[k]));
      const diff = cur[k] - prev[k];
      if (diff > 0) flux += diff;
    }
    env[f] = f === 0 ? 0 : flux;
    prev.set(cur);
  }
  return normalizeEnv(env);
}

function normalizeEnv(env) {
  const n = env.length, out = new Float32Array(n);
  const half = 8;
  let acc = 0;
  for (let i = 0; i < Math.min(n, half); i++) acc += env[i];
  for (let i = 0; i < n; i++) {
    if (i + half < n) acc += env[i + half];
    if (i - half - 1 >= 0) acc -= env[i - half - 1];
    const cnt = Math.min(n - 1, i + half) - Math.max(0, i - half) + 1;
    out[i] = Math.max(0, env[i] - acc / cnt);
  }
  const sorted = Array.from(out).sort((a, b) => a - b);
  const scale = sorted[Math.floor(sorted.length * 0.995)] || 1;
  for (let i = 0; i < n; i++) out[i] = Math.min(1.5, out[i] / scale);
  return out;
}

function framePitches(pa, p) {
  const { nFrames, nCand, candTau, candVal, rms, sr } = pa;
  const midi = new Float32Array(nFrames).fill(NaN);
  const conf = new Float32Array(nFrames);
  const lowAlt = new Uint8Array(nFrames); // an octave-lower reading was almost as good
  let maxRms = 0;
  for (let i = 0; i < nFrames; i++) maxRms = Math.max(maxRms, rms[i]);
  const silenceLin = maxRms * Math.pow(10, p.silenceDb / 20);

  // candidates are only considered inside the playable range, as periods
  const tauLo = sr / (440 * Math.pow(2, (p.maxNote + 0.5 - 69) / 12));
  const tauHi = sr / (440 * Math.pow(2, (p.minNote - 0.5 - 69) / 12));
  for (let f = 0; f < nFrames; f++) {
    const base = f * nCand;
    let pick = -1, globalBest = -1;
    for (let k = 0; k < nCand; k++) {
      const t = candTau[base + k];
      if (!t) break;
      if (t < tauLo || t > tauHi) continue;
      const v = candVal[base + k];
      if (globalBest < 0 || v < candVal[base + globalBest]) globalBest = k;
      if (pick < 0 && v < p.yinThreshold) pick = k;
    }
    if (pick < 0) pick = globalBest;
    if (pick < 0) continue;
    let tau = candTau[base + pick], val = candVal[base + pick];
    // Prefer the lower octave when its dip is nearly as deep (weak overtones).
    if (p.lowOctaveBias > 0) {
      for (let k = 0; k < nCand; k++) {
        const t2 = candTau[base + k];
        if (!t2) break;
        if (t2 <= tauHi && Math.abs(t2 / tau - 2) < 0.06 && candVal[base + k] < val + p.lowOctaveBias) {
          tau = t2; val = candVal[base + k];
          break;
        }
      }
    }
    for (let k = 0; k < nCand; k++) {
      const t2 = candTau[base + k];
      if (!t2) break;
      if (t2 <= tauHi && Math.abs(t2 / tau - 2) < 0.06 && candVal[base + k] < val + 0.1) { lowAlt[f] = 1; break; }
    }
    conf[f] = 1 - val;
    if (val < p.voicingThreshold && rms[f] > silenceLin) midi[f] = hzToMidi(sr / tau);
  }
  return { midi, conf, lowAlt };
}

function detectTuning(midi) {
  let s = 0, c = 0;
  for (let i = 0; i < midi.length; i++) {
    const m = midi[i];
    if (Number.isNaN(m)) continue;
    const a = 2 * Math.PI * (m - Math.round(m));
    s += Math.sin(a); c += Math.cos(a);
  }
  if (s === 0 && c === 0) return 0;
  return Math.atan2(s, c) / (2 * Math.PI);
}

function medianOf(arr) {
  if (!arr.length) return NaN;
  const s = arr.slice().sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
}

function smoothPitch(midi, p) {
  const n = midi.length, out = new Float32Array(n).fill(NaN);
  const r = Math.max(0, Math.floor(p.medianFrames / 2));
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(midi[i])) continue;
    const w = [];
    for (let j = i - r; j <= i + r; j++) if (j >= 0 && j < n && !Number.isNaN(midi[j])) w.push(midi[j]);
    out[i] = medianOf(w);
  }
  return out;
}

function noteOctavePitch(vals, lowShare) {
  const s = vals.slice().sort((a, b) => a - b);
  const anchor = s[Math.floor(s.length * 0.05)];
  const low = s.filter(v => v < anchor + 6);
  return low.length >= Math.max(2, s.length * lowShare) ? medianOf(low) : medianOf(s);
}

function pickOnsets(env, fps, p) {
  const n = env.length, peaks = [];
  const w = 3, minGap = Math.max(1, Math.round(p.minNoteMs / 1000 * fps));
  for (let i = 1; i < n - 1; i++) {
    const v = env[i];
    if (v < p.onsetThreshold) continue;
    let isMax = true;
    for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j++) {
      if (env[j] > v || (env[j] === v && j < i)) { isMax = false; break; }
    }
    if (!isMax) continue;
    if (peaks.length && i - peaks[peaks.length - 1] < minGap) {
      if (v > env[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
      continue;
    }
    peaks.push(i);
  }
  return peaks;
}

function segmentNotes(pitch, lowAlt, env, fps, p) {
  const n = pitch.length;
  const voiced = i => i >= 0 && i < n && !Number.isNaN(pitch[i]);
  const onsets = pickOnsets(env, fps, p);
  const isOnsetNear = new Uint8Array(n);
  const near = Math.round(0.06 * fps);
  for (const o of onsets) for (let j = o - near; j <= o + near; j++) if (j >= 0 && j < n) isOnsetNear[j] = 1;

  // pitch distance; with octave repair on, octave jumps count as the same note
  const dist = (a, b) => {
    let d = a - b;
    if (p.octaveFix) d -= 12 * Math.round(d / 12);
    return Math.abs(d);
  };
  const onsetSet = new Set(onsets);
  const bounds = new Set(onsets);
  // voiced-run starts, unless an onset is nearby or it's just a voicing dropout
  // inside a note that continues at the same pitch
  const bridge = Math.round(0.08 * fps);
  // an attack can precede stable pitch by a while (noisy pluck transient)
  const lateStart = Math.round(0.16 * fps);
  const minFrames = Math.max(2, Math.round(p.minNoteMs / 1000 * fps));
  let lastVoiced = -Infinity, lastOnset = -Infinity, voicedSinceOnset = 0;
  for (let i = 0; i < n; i++) {
    if (onsetSet.has(i)) { lastOnset = i; voicedSinceOnset = 0; }
    if (!voiced(i)) continue;
    if (!voiced(i - 1) && !isOnsetNear[i]) {
      const dropout = i - lastVoiced <= bridge && dist(pitch[i], pitch[lastVoiced]) < 0.8;
      // pitch settling after an attack: only scattered frames since the onset
      const lateAfterOnset = i - lastOnset <= lateStart && voicedSinceOnset < minFrames;
      if (!dropout && !lateAfterOnset) bounds.add(i);
    }
    lastVoiced = i;
    voicedSinceOnset++;
  }

  // sustained pitch changes without an attack (slides, hammer-ons, missed onsets)
  if (p.splitOnPitchChange) {
    const K = Math.max(2, Math.round(p.pitchChangeMs / 1000 * fps));
    let ref = null, runStart = -1, runLen = 0, runRef = 0;
    for (let i = 0; i < n; i++) {
      if (onsetSet.has(i) || (!voiced(i) && !voiced(i - 1) && !voiced(i + 1))) { ref = null; runLen = 0; }
      if (!voiced(i)) continue;
      const v = pitch[i];
      if (ref === null) { ref = v; continue; }
      if (dist(v, ref) < 0.8) { runLen = 0; continue; }
      if (runLen > 0 && dist(v, runRef) < 0.8) runLen++;
      else { runStart = i; runLen = 1; runRef = v; }
      if (runLen >= K) {
        if (!isOnsetNear[runStart]) bounds.add(runStart);
        ref = v; runLen = 0;
      }
    }
  }

  const b = Array.from(bounds).sort((x, y) => x - y);
  b.push(n);
  const notes = [];
  const maxGap = Math.round(0.07 * fps);
  const settle = Math.round((p.settleMs ?? 50) / 1000 * fps);
  for (let k = 0; k < b.length - 1; k++) {
    const s = b[k], e = b[k + 1];
    let first = -1;
    for (let i = s; i < e; i++) if (voiced(i)) { first = i; break; }
    if (first < 0) continue;
    let last = first, gap = 0;
    for (let i = first + 1; i < e; i++) {
      if (voiced(i)) { last = i; gap = 0; } else if (++gap > maxGap) break;
    }
    const startFrame = onsetSet.has(s) && first - s <= lateStart ? s : first;
    // The analysis window (~93 ms) still overlaps the previous note for about half
    // its length after an attack, which gives bogus (often octave-low) readings.
    // Leave those frames out of the pitch decision when the note is long enough.
    const settleFrom = startFrame + settle;
    const vals = [], idx = [];
    for (let i = first; i <= last; i++) if (voiced(i) && i >= settleFrom) { vals.push(pitch[i]); idx.push(i); }
    if (vals.length < 3) {
      vals.length = 0; idx.length = 0;
      for (let i = first; i <= last; i++) if (voiced(i)) { vals.push(pitch[i]); idx.push(i); }
    }
    if (!vals.length) continue;
    const dur = (last + 1 - startFrame) / fps;
    if (dur * 1000 < p.minNoteMs) continue;
    const pf = p.octaveFix ? noteOctavePitch(vals, p.octaveLowShare ?? 0.5) : medianOf(vals);
    // share of this note's frames (at the chosen octave) that had a near-equal lower reading
    let amb = 0, inBand = 0;
    idx.forEach((i, k) => { if (Math.abs(vals[k] - pf) < 6) { inBand++; amb += lowAlt[i]; } });
    notes.push({ start: startFrame / fps, end: (last + 1) / fps, midi: Math.round(pf), pitch: pf, attack: startFrame === s && onsetSet.has(s), lowAmbiguity: inBand ? amb / inBand : 0 });
  }
  return { notes, onsets };
}

function goertzel(x, i0, n, f, sr) {
  const w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let k = 0; k < n; k++) {
    const v = x[i0 + k] * (0.5 - 0.5 * Math.cos(2 * Math.PI * k / (n - 1)));
    const s0 = v + c * s1 - s2;
    s2 = s1; s1 = s0;
  }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

function oddShare(pa, start, end, midi) {
  if (!pa.x) return null;
  const sr = pa.sr, f = 440 * Math.pow(2, (midi - 69) / 12);
  let t0 = start + 0.06;
  const t1 = Math.min(end, start + 0.5);
  // need ~3.5 periods of f (harmonic bins f apart stay separate); short notes use more
  // of their attack rather than being skipped
  const need = Math.max(0.06, 3.5 / f);
  if (t1 - t0 < need) t0 = Math.max(start + 0.02, t1 - need);
  if (t1 - t0 < need) return null;
  const i0 = Math.round(t0 * sr), n = Math.min(Math.round((t1 - t0) * sr), pa.x.length - i0);
  if (n < 64 || 4 * f >= sr / 2) return null;
  const e = [1, 2, 3, 4].map(h => goertzel(pa.x, i0, n, h * f, sr));
  const tot = e[0] + e[1] + e[2] + e[3];
  return tot > 0 ? (e[0] + e[2]) / tot : null;
}

function audioOctaveCheck(notes, pa, p, tuning) {
  const lim = p.octaveCheck;
  if (!lim) return;
  for (const n of notes) {
    if (n.midi + 12 > p.maxNote) continue;
    const r = oddShare(pa, n.start, n.end, n.midi + tuning);
    if (r !== null && r < lim) { n.midi += 12; n.pitch += 12; n.octaveRaised = true; }
  }
}

function contextOctaves(notes, p, pa, tuning) {
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i], alt = n.midi - 12;
    if (alt < p.minNote || n.lowAmbiguity < 0.5) continue;
    if (p.octaveCheck) {
      const r = oddShare(pa, n.start, n.end, alt + tuning);
      if (r !== null && r < Math.max(0.15, 2 * p.octaveCheck)) continue;
    }
    const nb = [notes[i - 1], notes[i + 1]].filter(x => x && Math.abs(x.start - n.start) < 1.5);
    if (!nb.length) continue;
    const cost = m => nb.reduce((a, x) => a + Math.abs(m - x.midi), 0) / nb.length;
    if (cost(alt) + 5 < cost(n.midi)) { n.midi = alt; n.pitch -= 12; }
  }
}

// Audio at any rate → mono at RATE, peak 1 (windowed sinc).
export function toAnalysisRate(x, rate) {
  const step = rate / RATE, n = Math.floor(x.length / step), out = new Float32Array(n);
  const half = Math.ceil(9 * step), PH = 64, fc = 0.45 / step;
  const table = [];
  for (let p = 0; p < PH; p++) {
    const h = new Float32Array(2 * half + 1);
    let sum = 0;
    for (let k = -half; k <= half; k++) {
      const u = k - p / PH, w = 0.5 + 0.5 * Math.cos((Math.PI * u) / (half + 1));
      h[k + half] = (Math.abs(u) < 1e-9 ? 2 * fc : Math.sin(2 * Math.PI * fc * u) / (Math.PI * u)) * w;
      sum += h[k + half];
    }
    for (let k = 0; k < h.length; k++) h[k] /= sum;
    table.push(h);
  }
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let c = Math.floor(i * step), p = Math.round((i * step - c) * PH);
    if (p === PH) { p = 0; c++; }
    const h = table[p];
    let v = 0;
    const lo = Math.max(0, c - half), hi = Math.min(x.length - 1, c + half), o = half - c;
    for (let j = lo; j <= hi; j++) v += x[j] * h[j + o];
    out[i] = v;
    peak = Math.max(peak, Math.abs(v));
  }
  if (peak > 0) for (let i = 0; i < n; i++) out[i] /= peak;
  return out;
}

// How far (semitones) the music in x sits from A440 tuning: where the spectral
// peaks between 150 and 1500 Hz fall relative to the nearest semitone, louder
// ones counting more. Works best on the band (piano, guitar), whose notes sit
// at fixed pitches.
export function tuningOf(x) {
  const N = 4096, fft = makeFFT(N), re = new Float64Array(N), im = new Float64Array(N), mag = new Float64Array(N / 2);
  const lo = Math.floor((150 * N) / RATE), hi = Math.ceil((1500 * N) / RATE);
  let s = 0, c = 0;
  for (let o = 0; o + N <= x.length; o += N / 2) {
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)); im[i] = 0; }
    fft(re, im, false);
    let top = 0;
    for (let k = lo - 1; k <= hi + 1; k++) { mag[k] = Math.hypot(re[k], im[k]); top = Math.max(top, mag[k]); }
    for (let k = lo; k <= hi; k++) {
      if (mag[k] < top * 0.1 || mag[k] <= mag[k - 1] || mag[k] < mag[k + 1]) continue;
      const l = Math.log(mag[k - 1] + 1e-12), m = Math.log(mag[k]), r = Math.log(mag[k + 1] + 1e-12);
      const f = ((k + (0.5 * (l - r)) / (l - 2 * m + r)) * RATE) / N, a = 2 * Math.PI * hzToMidi(f), w = Math.sqrt(mag[k]);
      s += w * Math.sin(a);
      c += w * Math.cos(a);
    }
  }
  return s || c ? Math.atan2(s, c) / (2 * Math.PI) : 0;
}

// x (at RATE) → { notes: [{ start, end, midi, pitch }], tuning (semitones), pa }
export function detectNotes(x, opts = {}) {
  const p = { ...DEFAULTS, ...opts };
  const pa = analyzePitch(x, RATE);
  pa.x = x;
  const env = onsetEnvelope(x, pa.nFrames);
  const fp = framePitches(pa, p);
  const detected = detectTuning(fp.midi);
  const tuning = p.tuningCents === null ? detected : p.tuningCents / 100;
  const pitch = smoothPitch(fp.midi.map((m) => m - tuning), p);
  const { notes } = segmentNotes(pitch, fp.lowAlt, env, pa.fps, p);
  if (p.octaveFix) {
    audioOctaveCheck(notes, pa, p, tuning);
    contextOctaves(notes, p, pa, tuning);
  }
  return { notes, tuning: detected, pa };
}
