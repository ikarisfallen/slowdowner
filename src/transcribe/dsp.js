// Low-level audio analysis: decoding, FFT, YIN pitch candidates, onset envelope,
// tempo estimation and dynamic-programming beat tracking.
(function (BT) {
  'use strict';

  const ANALYSIS_SR = 11025;   // plenty for bass fundamentals (< 500 Hz)
  const HOP = 128;             // ~11.6 ms per frame (twice as many samples at twice the rate)
  const YIN_WIN = 1024;        // ~93 ms window, enough for B0 (31 Hz)
  const MIN_FREQ = 28;         // lowest frequency searched (below B0)
  const MAX_FREQ = 600;        // highest frequency searched
  const N_CAND = 8;            // YIN minima stored per frame

  async function decode(arrayBuffer) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    try {
      return await ctx.decodeAudioData(arrayBuffer);
    } finally {
      ctx.close();
    }
  }

  async function resampleMono(buffer, rate) {
    const length = Math.ceil(buffer.duration * rate);
    const off = new OfflineAudioContext(1, length, rate);
    const src = off.createBufferSource();
    src.buffer = buffer;
    src.connect(off.destination);
    src.start();
    const out = await off.startRendering();
    const x = out.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    if (peak > 0) for (let i = 0; i < x.length; i++) x[i] /= peak;
    return x;
  }

  function makeFFT(n) {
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

  // Yield to the event loop (MessageChannel isn't throttled like setTimeout in background tabs).
  const tick = () => new Promise(r => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => r();
    ch.port2.postMessage(0);
  });

  // YIN with FFT-based autocorrelation. Instead of committing to one pitch per
  // frame we keep the deepest minima of the normalised difference function, so
  // thresholds and octave preferences can be changed later without re-analysis.
  async function analyzePitch(x, sr, onProgress, maxFreq = MAX_FREQ, HOP = 128) {
    const W = YIN_WIN;
    const tauMin = Math.max(2, Math.floor(sr / maxFreq));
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

    let lastYield = performance.now();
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

      if ((f & 63) === 0 && performance.now() - lastYield > 60) {
        onProgress && onProgress(f / nFrames);
        await tick();
        lastYield = performance.now();
      }
    }
    return { sr, hop: HOP, fps: sr / HOP, nFrames, nCand: N_CAND, candTau, candVal, rms, maxFreq };
  }

  // Log-magnitude spectral flux on short windows, aligned with the YIN frames.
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

  // Subtract a short local mean and scale by a high percentile.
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

  // Autocorrelation of the onset envelope, weighted by a log-normal tempo prior.
  function estimateTempo(env, fps, centerBpm) {
    const n = env.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += env[i];
    mean /= n;
    const e = Float32Array.from(env, v => v - mean);
    const lmin = Math.floor(fps * 60 / 330), lmax = Math.ceil(fps * 60 / 45);
    const ac = new Float64Array(lmax + 2);
    for (let l = lmin - 1; l <= lmax + 1; l++) {
      let s = 0;
      for (let i = 0; i + l < n; i++) s += e[i] * e[i + l];
      ac[l] = s / (n - l);
    }
    let best = lmin, bestScore = -Infinity;
    for (let l = lmin; l <= lmax; l++) {
      const bpm = 60 * fps / l;
      const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / centerBpm) / 0.9, 2));
      const score = ac[l] * w;
      if (score > bestScore && ac[l] >= ac[l - 1] && ac[l] >= ac[l + 1]) { bestScore = score; best = l; }
    }
    const a = ac[best - 1], b = ac[best], c = ac[best + 1];
    const den = a - 2 * b + c;
    const lag = best + (den < 0 ? 0.5 * (a - c) / den : 0);
    return 60 * fps / lag;
  }

  // Ellis (2007) dynamic programming beat tracker; follows tempo drift.
  // Onset strength smoothed with a Gaussian of width ~P/32 and normalised by its std
  // (the "local score" the beat trackers follow).
  function localScore(env, P) {
    const n = env.length;
    const radius = Math.max(1, Math.round(P / 2));
    const kern = [];
    for (let k = -radius; k <= radius; k++) kern.push(Math.exp(-0.5 * Math.pow(k * 32 / P, 2)));
    const local = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = -radius; k <= radius; k++) {
        const j = i + k;
        if (j >= 0 && j < n) s += env[j] * kern[k + radius];
      }
      local[i] = s;
    }
    let m = 0, v = 0;
    for (let i = 0; i < n; i++) m += local[i];
    m /= n;
    for (let i = 0; i < n; i++) v += (local[i] - m) ** 2;
    const sd = Math.sqrt(v / n) || 1;
    for (let i = 0; i < n; i++) local[i] /= sd;
    return local;
  }

  function trackBeats(env, fps, bpm, tightness) {
    const n = env.length;
    const P = 60 * fps / bpm;
    const local = localScore(env, P);

    const score = new Float64Array(n), back = new Int32Array(n).fill(-1);
    const lo = Math.max(1, Math.round(P / 2)), hi = Math.round(2 * P);
    const penalty = new Float64Array(hi + 1);
    for (let g = lo; g <= hi; g++) penalty[g] = -tightness * Math.pow(Math.log(g / P), 2);
    for (let t = 0; t < n; t++) {
      let best = -Infinity, bi = -1;
      for (let g = lo; g <= hi && t - g >= 0; g++) {
        const s = score[t - g] + penalty[g];
        if (s > best) { best = s; bi = t - g; }
      }
      score[t] = local[t] + (bi >= 0 ? best : 0);
      back[t] = bi;
    }
    let end = n - 1;
    for (let t = Math.max(0, n - Math.round(P)); t < n; t++) if (score[t] > score[end]) end = t;
    const frames = [];
    for (let t = end; t >= 0; t = back[t]) frames.push(t);
    frames.reverse();
    // extend the grid to cover the whole file
    const beats = frames.map(f => f / fps);
    const period = 60 / bpm;
    while (beats.length && beats[0] - period > -period * 0.5) beats.unshift(beats[0] - period);
    const dur = n / fps;
    while (beats[beats.length - 1] < dur + period) beats.push(beats[beats.length - 1] + period);
    return beats;
  }

  // Drum stem: spectral flux over the whole spectrum (for beat tracking) and over
  // the cymbal band above 5 kHz (ride / hi-hat, which keep time even through
  // ensemble hits). Analysed at 22.05 kHz with the same frame rate as the bass.
  async function analyzeDrums(buffer, nFrames) {
    const sr = 2 * ANALYSIS_SR, W = 1024, hop = 2 * HOP;
    const x = await resampleMono(buffer, sr);
    const xp = padSignal(x, W / 2);
    const fft = makeFFT(W);
    const re = new Float64Array(W), im = new Float64Array(W), win = new Float64Array(W);
    for (let i = 0; i < W; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / W);
    const prev = new Float64Array(W / 2), cur = new Float64Array(W / 2);
    const full = new Float32Array(nFrames), high = new Float32Array(nFrames);
    const hiBin = Math.round(5000 / sr * W);
    for (let f = 0; f < nFrames; f++) {
      const off = f * hop;
      if (off + W > xp.length) break;
      for (let j = 0; j < W; j++) { re[j] = xp[off + j] * win[j]; im[j] = 0; }
      fft(re, im, false);
      let a = 0, b = 0;
      for (let k = 1; k < W / 2; k++) {
        cur[k] = Math.log(1 + 100 * Math.hypot(re[k], im[k]));
        const d = cur[k] - prev[k];
        if (d > 0) { a += d; if (k >= hiBin) b += d; }
      }
      if (f > 0) { full[f] = a; high[f] = b; }
      prev.set(cur);
      if ((f & 1023) === 0) await tick();
    }
    return { env: normalizeEnv(full), high: normalizeEnv(high), duration: buffer.duration };
  }

  // Half-beat safety check using the cymbals: in each 4-bar window compare cymbal
  // hits on the grid's beats with hits halfway between them. Where the halfway
  // points clearly win, the grid sits on the "ands" there and is moved half a beat.
  function halfBeatCheck(beats, high, fps) {
    const n = beats.length;
    const at = t => {
      const f = Math.round(t * fps);
      let v = 0;
      for (let k = f - 2; k <= f + 2; k++) if (k >= 0 && k < high.length) v = Math.max(v, high[k]);
      return v;
    };
    const on = new Float32Array(n), mid = new Float32Array(n);
    for (let i = 0; i < n - 1; i++) { on[i] = at(beats[i]); mid[i] = at((beats[i] + beats[i + 1]) / 2); }
    const W = 16, votes = new Float32Array(n), cover = new Float32Array(n);
    for (let s = 0; s + W < n; s += 4) {
      let a = 0, b = 0;
      for (let i = s; i < s + W; i++) { a += on[i]; b += mid[i]; }
      const shifted = b > a * 1.3 && b > W * 0.1;
      for (let i = s; i < s + W; i++) { cover[i]++; if (shifted) votes[i]++; }
    }
    const flag = new Uint8Array(n);
    for (let i = 0; i < n; i++) flag[i] = cover[i] > 0 && votes[i] / cover[i] > 0.5 ? 1 : 0;
    // keep only runs of at least 3 bars
    const regions = [];
    for (let i = 0; i < n;) {
      if (!flag[i]) { i++; continue; }
      let j = i;
      while (j < n && flag[j]) j++;
      if (j - i >= 12) regions.push([i, j]); else for (let k = i; k < j; k++) flag[k] = 0;
      i = j;
    }
    if (!regions.length) return { beats, regions: [] };
    const out = beats.slice();
    for (const [i0, i1] of regions) for (let i = i0; i < Math.min(i1, n - 1); i++) out[i] = (beats[i] + beats[i + 1]) / 2;
    return { beats: out, regions: regions.map(([i0, i1]) => ({ from: beats[i0], to: beats[Math.min(i1, n - 1)] })) };
  }

  // Offset (s) of `track` against `bass`, from cross-correlating their low-passed
  // waveforms (the full mix contains the same bass, so the peak is unambiguous):
  // track time = bass time + offset. Searches ±3 s around a 15 s excerpt.
  async function alignWaveforms(bass, track) {
    const sr = 8000, maxLag = 3;
    const low = async buf => {
      const off = new OfflineAudioContext(1, Math.ceil(buf.duration * sr), sr);
      const src = off.createBufferSource();
      src.buffer = buf;
      const lp = off.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 400;
      src.connect(lp).connect(off.destination);
      src.start();
      return (await off.startRendering()).getChannelData(0);
    };
    const a = await low(bass), b = await low(track);
    const segLen = 15 * sr;
    const s0 = Math.max(maxLag * sr, Math.min(Math.round(a.length / 3), a.length - segLen - maxLag * sr));
    if (s0 < 0 || s0 + segLen > a.length) return { offset: 0, confidence: 0 };
    const N = 1 << Math.ceil(Math.log2(segLen + 2 * maxLag * sr + segLen));
    const fft = makeFFT(N);
    const ar = new Float64Array(N), ai = new Float64Array(N), br = new Float64Array(N), bi = new Float64Array(N);
    for (let i = 0; i < segLen; i++) ar[i] = a[s0 + i];
    const t0 = s0 - maxLag * sr, tl = segLen + 2 * maxLag * sr;
    for (let i = 0; i < tl; i++) br[i] = b[t0 + i] || 0;
    fft(ar, ai, false);
    fft(br, bi, false);
    // R = B * conj(A)  ->  r[k] = sum_n b[n + k] a[n]
    for (let k = 0; k < N; k++) {
      const re = br[k] * ar[k] + bi[k] * ai[k], im = bi[k] * ar[k] - br[k] * ai[k];
      br[k] = re; bi[k] = im;
    }
    fft(br, bi, true);
    let best = 0, bv = -Infinity;
    for (let k = 0; k <= 2 * maxLag * sr; k++) if (br[k] > bv) { bv = br[k]; best = k; }
    const l = br[best - 1] || 0, r = br[best + 1] || 0, den = l - 2 * bv + r;
    const frac = den < 0 ? 0.5 * (l - r) / den : 0;
    // confidence: normalised correlation at the peak (1 = identical shapes). A full mix
    // scores high against its own bass stem; a track without bass does not.
    let ea = 0, eb = 0;
    for (let i = 0; i < segLen; i++) { ea += a[s0 + i] ** 2; eb += (b[t0 + best + i] || 0) ** 2; }
    const confidence = ea > 0 && eb > 0 ? bv / Math.sqrt(ea * eb) : 0;
    return { offset: (best + frac) / sr - maxLag, confidence };
  }

  // ---- re-tracking around fixed anchors (barlines placed by hand) ------------------------
  // Exactly n beat intervals from frame f0 to frame f1: a Viterbi pass over the n-1 inner
  // beats, each searched within ±35 % of a beat around its even-spacing position.
  function segmentBeats(local, f0, f1, n, tightness) {
    if (n < 2) return [];
    const P = (f1 - f0) / n, w = Math.max(2, Math.round(P * 0.35));
    const layers = [{ frames: [f0], score: [0], bk: [] }];
    for (let j = 1; j < n; j++) {
      const prev = layers[j - 1], c = Math.round(f0 + j * P);
      const frames = [], score = [], bk = [];
      for (let f = c - w; f <= c + w; f++) {
        let best = -Infinity, bi = 0;
        for (let q = 0; q < prev.frames.length; q++) {
          const g = f - prev.frames[q];
          if (g <= 0) continue;
          const v = prev.score[q] - tightness * Math.log(g / P) ** 2;
          if (v > best) { best = v; bi = q; }
        }
        frames.push(f); score.push(best + (local[f] || 0)); bk.push(bi);
      }
      layers.push({ frames, score, bk });
    }
    const last = layers[n - 1];
    let best = -Infinity, idx = 0;
    for (let q = 0; q < last.frames.length; q++) {
      const g = f1 - last.frames[q];
      if (g <= 0) continue;
      const v = last.score[q] - tightness * Math.log(g / P) ** 2;
      if (v > best) { best = v; idx = q; }
    }
    const out = new Array(n - 1);
    for (let j = n - 1; j >= 1; j--) { out[j - 1] = layers[j].frames[idx]; idx = layers[j].bk[idx]; }
    return out;
  }
  // Beats following the onsets from a fixed beat at f0 up to fEnd (open ended), at period P.
  function openBeats(local, f0, P, tightness, fEnd) {
    const n = fEnd - f0 + 1;
    if (n < 2) return [];
    const lo = Math.max(1, Math.round(P / 2)), hi = Math.round(2 * P);
    const score = new Float64Array(n).fill(-Infinity), back = new Int32Array(n).fill(-1);
    score[0] = 0;
    for (let i = 1; i < n; i++) {
      let best = -Infinity, bi = -1;
      for (let g = lo; g <= hi && i - g >= 0; g++) {
        if (score[i - g] === -Infinity) continue;
        const v = score[i - g] - tightness * Math.log(g / P) ** 2;
        if (v > best) { best = v; bi = i - g; }
      }
      if (bi >= 0) { score[i] = best + local[f0 + i]; back[i] = bi; }
    }
    let end = -1;
    for (let i = n - 1; i >= Math.max(1, n - 1 - hi); i--) if (score[i] > -Infinity && (end < 0 || score[i] > score[end])) end = i;
    const frames = [];
    for (let i = end; i > 0; i = back[i]) frames.push(f0 + i);
    return frames.reverse();
  }
  // Rebuild the beat grid around anchors [{ idx, t }]: each anchor pins beat number idx
  // to time t. Beat numbers are kept, so bar numbering and the chord chart stay put.
  function retrackWithAnchors(env, fps, beats, anchors, bpm, tightness) {
    const Pg = 60 * fps / bpm;
    const local = localScore(env, Pg), N = local.length;
    const fr = t => Math.max(0, Math.min(N - 1, Math.round(t * fps)));
    const A = [];
    for (const a of anchors.slice().sort((x, y) => x.idx - y.idx)) {
      if (a.idx < 0 || (A.length && (a.idx === A[A.length - 1].idx || a.t <= A[A.length - 1].t))) continue;
      A.push(a);
    }
    if (!A.length) return beats;
    const out = beats.slice();
    const per = (i, j) => Math.max(0.8 * Pg, Math.min(1.25 * Pg, (fr(A[j].t) - fr(A[i].t)) / (A[j].idx - A[i].idx)));
    while (out.length <= A[A.length - 1].idx) out.push(out[out.length - 1] + Pg / fps);
    // between anchors: the bar count is fixed, the beats follow the attacks
    for (let k = 0; k + 1 < A.length; k++) {
      const a = A[k], b = A[k + 1], n = b.idx - a.idx;
      const seg = segmentBeats(local, fr(a.t), fr(b.t), n, tightness);
      for (let m = 1; m < n; m++) out[a.idx + m] = seg[m - 1] / fps;
    }
    for (const a of A) out[a.idx] = a.t;
    // after the last anchor: track forward from it (at the tempo the anchors imply) only
    // until the new beats rejoin the original grid, then continue with the original
    // beats, renumbered; a whole-beat correction therefore carries through to the end,
    // while the parts of the grid that were already right are kept
    const tol = 0.035, win = 24;
    const L = A[A.length - 1];
    const PL = A.length > 1 ? per(A.length - 2, A.length - 1) : Pg;
    const fwd = openBeats(local, fr(L.t), PL, tightness, Math.min(N - 1, fr(L.t) + Math.round(PL * win))).map(f => f / fps);
    const nearestOrig = t => {
      let lo = 0, hi = beats.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (beats[mid] <= t) lo = mid; else hi = mid; }
      return Math.abs(beats[lo] - t) <= Math.abs(beats[hi] - t) ? lo : hi;
    };
    let res = out.slice(0, L.idx + 1);
    let joined = false;
    for (let m = 0; m < fwd.length; m++) {
      const i = nearestOrig(fwd[m]);
      const next = fwd[m + 1];
      if (Math.abs(beats[i] - fwd[m]) < tol && (next === undefined || (beats[i + 1] !== undefined && Math.abs(beats[i + 1] - next) < tol))) {
        res = res.concat(fwd.slice(0, m), beats.slice(i));
        joined = true;
        break;
      }
    }
    if (!joined) {
      // no rejoin within the window: keep tracking to the end
      res = res.concat(openBeats(local, fr(L.t), PL, tightness, N - 1).map(f => f / fps));
    }
    const endT = N / fps + PL / fps;
    while (res[res.length - 1] < endT) res.push(res[res.length - 1] + PL / fps);
    // before the first anchor: the same, tracking backwards
    const F = A[0];
    const PF = A.length > 1 ? per(0, 1) : Pg;
    const rev = Float64Array.from(local).reverse();
    const fF = N - 1 - fr(F.t);
    const bwd = openBeats(rev, fF, PF, tightness, Math.min(N - 1, fF + Math.round(PF * win))).map(f => (N - 1 - f) / fps);
    let filled = 0, prevT = F.t;
    for (let m = 0; m < bwd.length && filled < F.idx; m++) {
      const i = nearestOrig(bwd[m]);
      const next = bwd[m + 1];
      res[F.idx - 1 - filled] = bwd[m]; filled++; prevT = bwd[m];
      if (Math.abs(beats[i] - bwd[m]) < tol && (next === undefined || (i > 0 && Math.abs(beats[i - 1] - next) < tol))) {
        for (let k = 1; filled < F.idx; k++, filled++) {
          prevT = i - k >= 0 ? beats[i - k] : prevT - PF / fps;
          res[F.idx - 1 - filled] = prevT;
        }
        break;
      }
    }
    for (; filled < F.idx; filled++) { prevT -= PF / fps; res[F.idx - 1 - filled] = prevT; }
    return res;
  }

  BT.dsp = {
    retrackWithAnchors,
    alignWaveforms, analyzeDrums, halfBeatCheck,
    ANALYSIS_SR, HOP, decode, resampleMono, analyzePitch, onsetEnvelope, estimateTempo, trackBeats,
  };
})(window.BT = window.BT || {});
