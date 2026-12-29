// Turns the raw YIN candidates and onset envelope into discrete notes.
(function (BT) {
  'use strict';

  const hzToMidi = hz => 69 + 12 * Math.log2(hz / 440);

  // Pick one pitch per frame from the stored YIN minima.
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

  // Circular mean of the deviation from equal temperament, in semitones.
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

  // Median filter over voiced neighbours.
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

  // YIN readings can flip between octaves within a note. If a substantial share
  // of the note's (settled) frames sits in a lower band, use that band; otherwise
  // take the median of all of them.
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

  // Segment the pitch track into notes using onsets, voicing and pitch changes.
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

  // ---- octave check against the audio ---------------------------------------------
  // A note really at frequency f has energy at f and/or 3f (its 1st and 3rd harmonics);
  // if the true pitch is an octave higher (2f), both of those are close to silent, because
  // 2f's harmonics are 2f, 4f, 6f... "oddShare" = (E(f) + E(3f)) / (E(f) + E(2f) + E(3f) + E(4f)),
  // measured on the settled middle of the note (Goertzel, Hann window).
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
  // Raise notes the audio says are an octave higher than detected; the threshold is
  // kept low so a real low note with a weak fundamental (its 3rd harmonic is still
  // there) isn't moved.
  function audioOctaveCheck(notes, pa, p, tuning) {
    const lim = p.octaveCheck;
    if (!lim) return;
    for (const n of notes) {
      if (n.midi + 12 > p.maxNote) continue;
      const r = oddShare(pa, n.start, n.end, n.midi + tuning);
      if (r !== null && r < lim) { n.midi += 12; n.pitch += 12; n.octaveRaised = true; }
    }
  }

  // Notes with no clear octave evidence: drop them an octave when that fits the
  // surrounding line much better (walking lines mostly move by step), and only if the
  // audio has the lower octave's odd harmonics (otherwise it can't be that low).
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

  // Krumhansl-Kessler key estimate -> key signature (fifths).
  const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const PC_TO_FIFTHS = [0, -5, 2, -3, 4, -1, -6, 1, -4, 3, -2, 5];
  function estimateKey(notes) {
    const h = new Array(12).fill(0);
    for (const n of notes) h[((n.midi % 12) + 12) % 12] += n.end - n.start;
    if (h.every(v => v === 0)) return 0;
    const corr = (prof, rot) => {
      const mx = prof.reduce((a, b) => a + b) / 12, my = h.reduce((a, b) => a + b) / 12;
      let sxy = 0, sxx = 0, syy = 0;
      for (let i = 0; i < 12; i++) {
        const x = prof[(i - rot + 12) % 12] - mx, y = h[i] - my;
        sxy += x * y; sxx += x * x; syy += y * y;
      }
      return sxy / Math.sqrt(sxx * syy || 1);
    };
    let best = -Infinity, fifths = 0;
    for (let t = 0; t < 12; t++) {
      const cMaj = corr(MAJ, t), cMin = corr(MIN, t);
      if (cMaj > best) { best = cMaj; fifths = PC_TO_FIFTHS[t]; }
      if (cMin > best) { best = cMin; fifths = PC_TO_FIFTHS[(t + 3) % 12]; }
    }
    return fifths;
  }

  function transcribe(pa, env, p) {
    const fp = framePitches(pa, p);
    const detectedTuning = detectTuning(fp.midi);
    const tuning = p.tuningCents === null ? detectedTuning : p.tuningCents / 100;
    const shifted = fp.midi.map(m => m - tuning);
    const pitch = smoothPitch(shifted, p);
    const { notes, onsets } = segmentNotes(pitch, fp.lowAlt, env, pa.fps, p);
    if (p.octaveFix) {
      audioOctaveCheck(notes, pa, p, tuning);
      contextOctaves(notes, p, pa, tuning);
    }
    return { notes, onsets, pitch, detectedTuning, tuning };
  }

  BT.transcribe = { transcribe, estimateKey, oddShare };
})(window.BT = window.BT || {});
