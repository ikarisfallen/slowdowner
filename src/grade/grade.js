// Grade a recorded take against the bass stem and the sheet music.
//
// Three things are lined up: the score says which notes to expect, the bass
// stem says exactly when each one was played (its feel) and how the recording
// is tuned, and the take says what you did. Everything is measured the same
// way on the stem and on the take, so the detector's own habits cancel out.
//
// The note you were meant to play is known, so pitch is only looked for near
// it, and a note start only counts when two ways of timing it agree. When
// they don't, the note's timing is left out (null) instead of guessed.
import { RATE, toAnalysisRate, detectNotes, tuningOf } from './detect.js';

const AGREE = 0.02; // s: how closely the two timings of a note start must agree
export const WRONG = 65; // cents off before it counts as another note
const DIFFERS = 75; // cents the stem must be off the score before the two clearly disagree

const quant = (a, f) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(f * (a.length - 1))] : NaN);
export const median = (a) => quant(a, 0.5);
const fold = (cents) => cents - 1200 * Math.round(cents / 1200); // octaves don't matter

// How badly two pitches (semitones, any octave) fail to match, 0 = same note.
function pitchCost(a, b) {
  const d = Math.abs(fold((a - b) * 100)) / 100;
  return (d < 0.7 ? 0 : d < 1.6 ? 0.8 : 1.6) + (Math.abs(a - b) > 6 ? 0.1 : 0);
}

// Best in-order pairing of A and B: [[i, j]] (either may skip items).
function align(A, B, cost, gapA, gapB) {
  const n = A.length, m = B.length, W = m + 1;
  const D = new Float32Array((n + 1) * W), T = new Uint8Array((n + 1) * W);
  for (let i = 1; i <= n; i++) { D[i * W] = D[(i - 1) * W] + gapA; T[i * W] = 1; }
  for (let j = 1; j <= m; j++) { D[j] = D[j - 1] + gapB; T[j] = 2; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let v = D[(i - 1) * W + j - 1] + cost(A[i - 1], B[j - 1]), t = 0;
      const a = D[(i - 1) * W + j] + gapA, b = D[i * W + j - 1] + gapB;
      if (a < v) { v = a; t = 1; }
      if (b < v) { v = b; t = 2; }
      D[i * W + j] = v;
      T[i * W + j] = t;
    }
  }
  const out = [];
  let i = n, j = m;
  while (i || j) {
    const t = T[i * W + j];
    if (t === 0) { out.push([i - 1, j - 1]); i--; j--; } else if (t === 1) i--; else j--;
  }
  return out.reverse();
}
const near = (window, weight) => (a, b) => {
  const d = Math.abs(a.t - b.start);
  const p = Math.min(pitchCost(a.midi, b.pitch), a.alt == null ? 9 : pitchCost(a.alt, b.pitch));
  return d > window ? 9 : p * 0.6 + d * weight;
};

// ---- finer measurements ------------------------------------------------------
// Fine start times for notes at `starts`, with whether each agrees with the
// detector's own timing. (The two differ by a steady amount that depends on the
// sound, e.g. more for a bow's slow attack, so that part doesn't count.)
function fineStarts(x, starts) {
  const fine = starts.map((t) => fineStart(x, t));
  const usual = median(fine.map((f, i) => f - starts[i])) || 0;
  return fine.map((t, i) => ({ t, sure: Math.abs(t - starts[i] - usual) < AGREE }));
}
// Note start: the middle of the burst of new sound around t, in 2 ms steps.
const BINS = 40, WIN = 256;
const COS = new Float32Array(BINS * WIN), SIN = new Float32Array(BINS * WIN);
for (let b = 0; b < BINS; b++) {
  for (let i = 0; i < WIN; i++) {
    const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN), a = (2 * Math.PI * (b + 1) * i) / WIN;
    COS[b * WIN + i] = h * Math.cos(a);
    SIN[b * WIN + i] = h * Math.sin(a);
  }
}
function fineStart(x, t) {
  const F = [];
  let prev = null;
  for (let k = -25; k <= 25; k++) {
    const o = Math.round((t + k * 0.002) * RATE) - WIN / 2, mag = new Float32Array(BINS);
    let f = 0;
    for (let b = 0; b < BINS; b++) {
      let c = 0, s = 0;
      for (let i = 0; i < WIN; i++) { const v = x[o + i] || 0; c += v * COS[b * WIN + i]; s += v * SIN[b * WIN + i]; }
      mag[b] = Math.log(1 + 25 * Math.hypot(c, s));
      if (prev) f += Math.max(0, mag[b] - prev[b]);
    }
    if (prev) F.push(f);
    prev = mag;
  }
  const floor = quant(F, 0.4), G = F.map((v) => Math.max(0, v - floor));
  let pk = 0;
  G.forEach((v, i) => { if (v > G[pk]) pk = i; });
  let sum = 0, at = 0;
  for (let i = Math.max(0, pk - 6); i <= Math.min(G.length - 1, pk + 6); i++) { sum += G[i]; at += G[i] * i; }
  return sum ? t + (at / sum - 24.5) * 0.002 : t;
}

// Pitch of the note at t0..t1, looking only within 3 semitones of `target`
// (any octave): { cents (off the target), n (frames), spread }.
function pitchNear(pa, t0, t1, target) {
  const v = [];
  const a = Math.round((t0 + 0.05) * pa.fps), b = Math.round(Math.max(t0 + 0.09, Math.min(t1 - 0.02, t0 + 0.6)) * pa.fps);
  for (let f = Math.max(0, a); f < b && f < pa.nFrames; f++) {
    let best = 0.4, cents = NaN;
    for (let k = 0; k < pa.nCand; k++) {
      const tau = pa.candTau[f * pa.nCand + k];
      if (!tau) break;
      const c = fold((69 + 12 * Math.log2(pa.sr / tau / 440) - target) * 100), val = pa.candVal[f * pa.nCand + k];
      if (Math.abs(c) < 300 && val < best) { best = val; cents = c; }
    }
    if (!Number.isNaN(cents)) v.push(cents);
  }
  return { cents: v.length >= 2 ? median(v) : NaN, n: v.length, spread: quant(v, 0.75) - quant(v, 0.25) };
}

// ---- lining up the playback ----------------------------------------------------
// How suddenly the sound swells, once per millisecond.
function swell(x) {
  const n = Math.floor((x.length / RATE) * 1000), cum = new Float64Array(x.length + 1), e = new Float32Array(n), out = new Float32Array(n);
  for (let i = 0; i < x.length; i++) cum[i + 1] = cum[i] + x[i] * x[i];
  for (let k = 0; k < n; k++) {
    const c = Math.round(k * RATE / 1000), a = Math.max(0, c - 66), b = Math.min(x.length, c + 66);
    e[k] = Math.log(1e-4 + (cum[b] - cum[a]) / Math.max(1, b - a));
  }
  for (let k = 10; k < n - 10; k++) out[k] = Math.max(0, e[k + 10] - e[k - 10]);
  return out;
}
// The app's own bass (tap), recorded next to the take, shows when the playback
// really started: how much later (s) than `seg.at` song position seg.pos sounds.
function playbackOffset(tapSwell, refSwell, seg, songAt) {
  const T = Math.min(40, seg.end - seg.at), want = [];
  for (let ms = 0; ms < T * 1000; ms += 2) want.push(refSwell[Math.round(songAt(ms / 1000) * 1000)] || 0);
  const from = Math.round(seg.at * 1000);
  let best = { r: -1, lag: 0 };
  for (let lag = -150; lag <= 150; lag++) {
    let sxy = 0, sxx = 0, syy = 0;
    for (let k = 0; k < want.length; k++) {
      const a = want[k], b = tapSwell[from + 2 * k + lag] || 0;
      sxy += a * b; sxx += a * a; syy += b * b;
    }
    const v = sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
    if (v > best.r) best = { r: v, lag };
  }
  return { offset: best.r > 0.3 ? best.lag / 1000 : 0, match: best.r };
}

// ---- the whole thing -------------------------------------------------------------
// in: { rate, ref (stem audio, mono), refStart (its song time), take, tap (null
//   if none), segments: [{ at, end, pos }] (playback from song time pos, in take
//   seconds), loop: { start, end } | null, speed, pitch (semitones the song is
//   shifted), tuning (semitones off A440, from songTuning), notes: [{ id, t (song time, roughly), d, midi }], delay (s from
//   playback to take), delayKnown }
// out: { notes: [{ id, pass, status, dt (ms, + = late), cents (+ = sharp),
//   heard, stem (the note the stem plays, where it isn't the score's),
//   stemCents (how far off the stem's own pitch is) }], passes, starts (per
//   pass: where in the take its first instant is, s), offsets (s, diagnostics), tuning (cents), delayKnown, lag (ms), match }
// status: 'ok' | 'wrong' | 'missed' | 'unsure'; dt / cents null when unsure.
export function gradeTake(input) {
  const { rate, refStart, segments, loop, speed, pitch, delay, delayKnown } = input;
  const refX = toAnalysisRate(input.ref, rate);
  const tuning = input.tuning; // the recording's own tuning, which you play along to
  const ref = detectNotes(refX, { tuningCents: tuning * 100 });

  // 1. the score's notes in the stem: rough times from the sync points, then
  // corrected by how far off the neighbouring notes are
  const E0 = input.notes.map((n) => ({ ...n, t: n.t - refStart }));
  const offs = new Float64Array(E0.length);
  let pairs = [];
  for (let round = 0; round < 3; round++) {
    const A = E0.map((n, i) => ({ midi: n.midi, t: n.t + offs[i] }));
    pairs = align(A, ref.notes, round ? near(0.2, 5) : near(0.6, 2), 1, 0.6);
    const good = pairs.filter(([i, j]) => pitchCost(E0[i].midi, ref.notes[j].pitch) < 0.5);
    E0.forEach((n, i) => {
      const k = good.findIndex(([g]) => g >= i), c = k < 0 ? good.length : k;
      const w = good.slice(Math.max(0, c - 8), c + 8).map(([g, j]) => ref.notes[j].start - E0[g].t);
      offs[i] = w.length ? median(w) : 0;
    });
  }
  const at = new Map(pairs);
  const inLoop = (s) => !loop || (s + refStart > loop.start - 0.2 && s + refStart < loop.end + 0.2);
  const notes = E0.map((n, i) => ({ ...n, r: ref.notes[at.get(i)], start: n.t + offs[i], sure: false })).filter((n) => inLoop(n.start));
  const heard = notes.filter((n) => n.r);
  fineStarts(refX, heard.map((n) => n.r.start)).forEach((f, i) => { heard[i].start = f.t; heard[i].sure = f.sure; });
  // Where the stem clearly plays another note than the score says, either one is
  // right. (Clearly: a decent length, and nothing at the score's pitch in it.)
  for (const n of heard) {
    const off = fold((n.r.pitch - n.midi) * 100), p = pitchNear(ref.pa, n.r.start, n.r.end, n.midi + tuning);
    n.stemAt = n.r.pitch;
    if (Math.abs(p.cents) <= WRONG && p.spread < 60) n.stemCents = p.cents;
    if (Math.abs(off) > DIFFERS && !(Math.abs(p.cents) <= DIFFERS) && n.r.end - n.r.start > 0.1) n.alt = n.midi + Math.round(off / 100);
  }

  // 2. when each of them came round while recording (once per time through the loop)
  const takeX = toAnalysisRate(input.take, rate);
  const len = loop ? loop.end - loop.start : 0;
  const refSwell = swell(refX), tapSwell = input.tap ? swell(toAnalysisRate(input.tap, rate)) : null;
  const E = [], starts = [], offsets = [];
  let pass = 0, match = null;
  for (const seg of segments) {
    const songAt = (s) => { // song time (in ref) s seconds after the segment's start
      let p = seg.pos + s * speed;
      if (loop && p >= loop.end) p = loop.start + ((p - loop.start) % len);
      return p - refStart;
    };
    const o = tapSwell ? playbackOffset(tapSwell, refSwell, seg, songAt) : { offset: 0, match: 0 };
    match = match == null ? o.match : Math.min(match, o.match);
    offsets.push(o.offset);
    for (let k = 0; k < 1000; k++) {
      let any = false;
      for (const n of notes) {
        const s = n.start + refStart;
        if (loop && (s < loop.start - 0.05 || s >= loop.end - 0.05)) continue;
        if (!k && s < seg.pos - 0.05) continue;
        const t = seg.at + o.offset + (s - seg.pos + k * len) / speed;
        if (t > seg.end - 0.08) continue;
        any = true;
        E.push({ id: n.id, midi: n.midi + pitch, alt: n.alt == null ? null : n.alt + pitch, stemCents: n.stemCents ?? null, stemAt: n.stemAt == null ? null : n.stemAt + pitch, t: t + delay, d: n.d / speed, sure: n.sure, pass: pass + k });
      }
      if (any) starts.push(seg.at + (k * len) / speed);
      if (!any || !loop) { pass += any ? k + 1 : k; break; }
    }
  }
  E.sort((a, b) => a.t - b.t);
  if (!E.length) return { notes: [], passes: 0, starts, offsets, tuning: tuning * 100, delayKnown, lag: 0, match };

  // 3. your notes
  const mine = detectNotes(takeX, { tuningCents: 0, maxNote: 74 });
  // The delay isn't known: find the one that fits best (then everything is
  // judged against your own average).
  let lag = 0;
  if (!delayKnown) {
    let best = -Infinity;
    for (let L = -0.12; L <= 0.4; L += 0.01) {
      let score = 0, j = 0;
      for (const e of E) {
        while (j < mine.notes.length && mine.notes[j].start < e.t + L - 0.05) j++;
        let s = 0;
        for (let k = j; k < mine.notes.length && mine.notes[k].start < e.t + L + 0.05; k++) {
          if (pitchCost(e.midi + tuning, mine.notes[k].pitch) < 0.5) s = Math.max(s, 1 - Math.abs(mine.notes[k].start - e.t - L) / 0.1);
        }
        score += s;
      }
      score -= Math.abs(L) * 0.1 * E.length;
      if (score > best) { best = score; lag = L; }
    }
    for (const e of E) e.t += lag;
  }
  const gaps = E.slice(1).map((e, i) => e.t - E[i].t).filter((g) => g > 0.05);
  const window = Math.min(0.25, Math.max(0.13, 0.5 * (median(gaps) || 0.26)));
  const got = new Map(align(E.map((e) => ({ midi: e.midi + tuning, alt: e.alt == null ? null : e.alt + tuning, t: e.t })), mine.notes, near(window, 6), 0.9, 0.5));
  const fine = new Map();
  const played = [...got.values()];
  fineStarts(takeX, played.map((j) => mine.notes[j].start)).forEach((f, k) => fine.set(played[k], f));
  const out = E.map((e, i) => {
    const b = mine.notes[got.get(i)];
    let target = e.midi + tuning;
    const r = { id: e.id, pass: e.pass, status: 'ok', dt: null, cents: null, heard: null, stem: e.alt == null ? null : e.alt - pitch, stemCents: e.stemCents };
    // (you played the stem's note where it differs from the score: judge it as that)
    if (b && e.alt != null && Math.abs(fold((b.pitch - e.alt - tuning) * 100)) < Math.abs(fold((b.pitch - target) * 100))) target = e.alt + tuning;
    if (!b) {
      // no separate note heard: a slur into it still shows its pitch
      const p = pitchNear(mine.pa, e.t, e.t + e.d, target);
      const same = i > 0 && Math.abs(fold((E[i - 1].midi - e.midi) * 100)) < 50;
      if (p.n >= 4 && Math.abs(p.cents) < 50) {
        if (same) r.status = 'unsure'; else r.cents = p.cents;
      } else r.status = 'missed';
      return r;
    }
    const f = fine.get(got.get(i));
    if (e.sure && f.sure) r.dt = (f.t - e.t) * 1000;
    const p = pitchNear(mine.pa, b.start, b.end, target), whole = fold((b.pitch - target) * 100);
    const off = !(Math.abs(p.cents) <= WRONG);
    if (!off) { if (p.spread < 60) r.cents = p.cents; } else if (Math.abs(whole) > WRONG) {
      // (close to where the stem's own note sits, however in-between: not called wrong)
      const likeStem = e.stemAt != null && Math.abs(fold((b.pitch - tuning - e.stemAt) * 100)) < DIFFERS;
      if (b.end - b.start > 0.1 && !likeStem) { r.status = 'wrong'; r.heard = Math.round(b.pitch - tuning - pitch); } else r.status = 'unsure';
    } else r.status = 'unsure';
    return r;
  });
  if (!delayKnown) {
    const mid = median(out.filter((r) => r.dt != null).map((r) => r.dt)) || 0;
    for (const r of out) if (r.dt != null) r.dt -= mid;
    lag += mid / 1000;
  }
  // (the playback starts a fixed moment after it's told to, both when recording
  // and when the take is played back, so that part (offsets) isn't added here)
  return { notes: out, passes: pass, starts: starts.map((s) => s + delay + lag), offsets, tuning: tuning * 100, delayKnown, lag: lag * 1000, match };
}

// The recording's tuning (semitones off A440), from a few stretches of the band
// spread over the song (not the bass, whose player can wander off it).
export function songTuning(pieces, rate) {
  const all = pieces.map((x) => toAnalysisRate(x, rate));
  const joined = new Float32Array(all.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of all) { joined.set(x, o); o += x.length; }
  return tuningOf(joined);
}
