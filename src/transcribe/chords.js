// Chord charts: read chord symbols from a MusicXML lead sheet, align them to the
// transcription, and use them to guide pitch choice and spelling.
(function (BT) {
  'use strict';

  const STEP_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
  const mod = (a, n) => ((a % n) + n) % n;

  // core chord tones (root, 3rd, 5th, 7th/6th) as semitones above the root
  const KIND_TONES = {
    'major': [0, 4, 7], 'minor': [0, 3, 7], 'augmented': [0, 4, 8], 'diminished': [0, 3, 6],
    'dominant': [0, 4, 7, 10], 'major-seventh': [0, 4, 7, 11], 'minor-seventh': [0, 3, 7, 10],
    'diminished-seventh': [0, 3, 6, 9], 'augmented-seventh': [0, 4, 8, 10], 'half-diminished': [0, 3, 6, 10],
    'major-minor': [0, 3, 7, 11], 'major-sixth': [0, 4, 7, 9], 'minor-sixth': [0, 3, 7, 9],
    'dominant-ninth': [0, 4, 7, 10], 'major-ninth': [0, 4, 7, 11], 'minor-ninth': [0, 3, 7, 10],
    'dominant-11th': [0, 4, 7, 10], 'major-11th': [0, 4, 7, 11], 'minor-11th': [0, 3, 7, 10],
    'dominant-13th': [0, 4, 7, 10], 'major-13th': [0, 4, 7, 11], 'minor-13th': [0, 3, 7, 10],
    'suspended-second': [0, 2, 7], 'suspended-fourth': [0, 5, 7], 'power': [0, 7],
    'augmented-ninth': [0, 4, 8, 10], 'French': [0, 4, 6, 10], 'German': [0, 4, 7, 10], 'Italian': [0, 4, 10],
    'Neapolitan': [0, 4, 7], 'Tristan': [0, 3, 6, 10], 'pedal': [0], 'other': [0],
  };
  const KIND_SUFFIX = {
    'major': '', 'minor': 'm', 'augmented': '+', 'diminished': 'dim', 'dominant': '7', 'major-seventh': 'maj7',
    'minor-seventh': 'm7', 'diminished-seventh': 'dim7', 'augmented-seventh': '+7', 'half-diminished': 'm7♭5',
    'major-minor': 'm(maj7)', 'major-sixth': '6', 'minor-sixth': 'm6', 'dominant-ninth': '9', 'major-ninth': 'maj9',
    'minor-ninth': 'm9', 'dominant-11th': '11', 'major-11th': 'maj11', 'minor-11th': 'm11', 'dominant-13th': '13',
    'major-13th': 'maj13', 'minor-13th': 'm13', 'suspended-second': 'sus2', 'suspended-fourth': 'sus4', 'power': '5',
    'augmented-ninth': '+9', 'pedal': 'ped',
  };
  const acc = a => (a > 0 ? '♯'.repeat(a) : a < 0 ? '♭'.repeat(-a) : '');

  // ---- reading files ----------------------------------------------------------
  async function readChartFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const text = bytes[0] === 0x50 && bytes[1] === 0x4b ? await unzipMusicXML(bytes) : new TextDecoder().decode(bytes);
    return parseChart(text, file.name);
  }

  // Minimal .mxl (zip) reader: finds the root score file and inflates it.
  async function unzipMusicXML(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid .mxl (zip) file');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const entries = {};
    for (let k = 0; k < count; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
      entries[name] = { method, csize, local };
      p += 46 + nlen + elen + clen;
    }
    const read = async name => {
      const e = entries[name];
      const ln = dv.getUint16(e.local + 26, true), le = dv.getUint16(e.local + 28, true);
      const data = bytes.subarray(e.local + 30 + ln + le, e.local + 30 + ln + le + e.csize);
      if (e.method === 0) return new TextDecoder().decode(data);
      if (e.method !== 8) throw new Error('Unsupported compression in .mxl');
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(stream).text();
    };
    let root = null;
    if (entries['META-INF/container.xml']) {
      const m = /full-path="([^"]+)"/.exec(await read('META-INF/container.xml'));
      if (m && entries[m[1]]) root = m[1];
    }
    if (!root) root = Object.keys(entries).find(n => !n.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(n));
    if (!root) throw new Error('No MusicXML score found inside the .mxl file');
    return read(root);
  }

  // ---- parsing ----------------------------------------------------------------
  function parseHarmony(h) {
    const kindEl = h.querySelector('kind');
    const kind = kindEl ? kindEl.textContent.trim() : 'major';
    if (kind === 'none') return { noChord: true, name: 'N.C.' };
    const rs = h.querySelector('root > root-step');
    if (!rs) return null;
    const rootStep = rs.textContent.trim();
    const rootAlter = Math.round(+(h.querySelector('root > root-alter')?.textContent || 0));
    const rootPc = mod(STEP_PC[rootStep] + rootAlter, 12);
    const tones = new Set((KIND_TONES[kind] || [0, 4, 7]).map(i => mod(rootPc + i, 12)));
    const kindText = kindEl && kindEl.hasAttribute('text') ? kindEl.getAttribute('text') : null;
    let suffix = kindText !== null ? kindText : (KIND_SUFFIX[kind] ?? '');
    const degreeText = [];
    h.querySelectorAll('degree').forEach(d => {
      const val = +(d.querySelector('degree-value')?.textContent || 0);
      const alt = Math.round(+(d.querySelector('degree-alter')?.textContent || 0));
      const type = d.querySelector('degree-type')?.textContent.trim();
      if (val === 5 && type === 'alter') {
        tones.delete(mod(rootPc + 7, 12));
        tones.add(mod(rootPc + 7 + alt, 12));
      }
      // MuseScore writes e.g. kind text="7" plus a ♯5 degree; skip only if the text already shows it
      if (kindText === null || !kindText.includes(String(val))) {
        if (type === 'alter') suffix += acc(alt) + val;
        else if (type === 'subtract') degreeText.push('no' + val);
        else degreeText.push((val < 9 && !alt ? 'add' : '') + acc(alt) + val);
      }
    });
    let bass = '';
    const bs = h.querySelector('bass > bass-step');
    if (bs) {
      const ba = Math.round(+(h.querySelector('bass > bass-alter')?.textContent || 0));
      tones.add(mod(STEP_PC[bs.textContent.trim()] + ba, 12));
      bass = '/' + bs.textContent.trim() + acc(ba);
    }
    const name = rootStep + acc(rootAlter) + suffix + (degreeText.length ? '(' + degreeText.join(',') + ')' : '') + bass;
    return { rootStep, rootAlter, rootPc, kind, tones, name };
  }

  function parseChart(text, fileName) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Could not parse the MusicXML file');
    if (doc.documentElement.nodeName === 'score-timewise') throw new Error('Timewise MusicXML is not supported; export as partwise');
    const parts = Array.from(doc.querySelectorAll('part'));
    const part = parts.find(pt => pt.querySelector('harmony'));
    if (!part) throw new Error('No chord symbols (<harmony>) found in this file');
    const ser = new XMLSerializer();
    const title = (doc.querySelector('work-title') || doc.querySelector('movement-title'))?.textContent.trim() || fileName;
    const fifthsEl = doc.querySelector('key > fifths');

    let divisions = 1, beats = 4, beatType = 4;
    const measures = [];
    for (const m of part.querySelectorAll(':scope > measure')) {
      let pos = 0, maxPos = 0;
      const chords = [], marks = [];
      const info = { forward: false, backward: false, times: 2, endingStart: null, endingStop: false };
      for (const el of m.children) {
        switch (el.nodeName) {
          case 'attributes': {
            const d = el.querySelector('divisions');
            if (d) divisions = +d.textContent;
            const b = el.querySelector('time > beats'), bt = el.querySelector('time > beat-type');
            if (b && bt) { beats = +b.textContent; beatType = +bt.textContent; }
            break;
          }
          case 'harmony': {
            const parsed = parseHarmony(el);
            if (!parsed) break;
            const off = +(el.querySelector(':scope > offset')?.textContent || 0);
            const clone = el.cloneNode(true);
            clone.querySelectorAll(':scope > offset').forEach(o => o.remove());
            chords.push(Object.assign(parsed, { at: (pos + off) / divisions, xml: ser.serializeToString(clone).replace(/ xmlns="[^"]*"/g, '') }));
            break;
          }
          case 'direction': {
            const off = +(el.querySelector(':scope > offset')?.textContent || 0);
            el.querySelectorAll('rehearsal').forEach(r => {
              const text = r.textContent.trim();
              if (text) marks.push({ at: (pos + off) / divisions, text });
            });
            break;
          }
          case 'note': {
            if (el.querySelector('chord') || el.querySelector('grace')) break;
            pos += +(el.querySelector('duration')?.textContent || 0);
            maxPos = Math.max(maxPos, pos);
            break;
          }
          case 'backup': pos -= +(el.querySelector('duration')?.textContent || 0); break;
          case 'forward': pos += +(el.querySelector('duration')?.textContent || 0); maxPos = Math.max(maxPos, pos); break;
          case 'barline': {
            const rep = el.querySelector('repeat');
            if (rep) {
              if (rep.getAttribute('direction') === 'forward') info.forward = true;
              else { info.backward = true; info.times = +(rep.getAttribute('times') || 2); }
            }
            const end = el.querySelector('ending');
            if (end) {
              const type = end.getAttribute('type');
              const nums = (end.getAttribute('number') || '1').split(/[ ,]+/).filter(Boolean).map(Number);
              if (type === 'start') info.endingStart = nums;
              else info.endingStop = true;
            }
            break;
          }
        }
      }
      const nominal = beats * 4 / beatType;
      const length = maxPos > 0 ? maxPos / divisions : nominal;
      measures.push(Object.assign(info, { chords, marks, length }));
    }

    // unroll repeats and voltas into a linear sequence of measures
    const endingEnd = measures.map((m, i) => {
      if (!m.endingStart) return -1;
      for (let j = i; j < measures.length; j++) if (measures[j].endingStop) return j;
      return i;
    });
    const order = [], repeatCount = new Map();
    let i = 0, repeatStart = 0, pass = 1, guard = 0, jumped = false;
    while (i < measures.length && guard++ < 5000) {
      const m = measures[i];
      if (m.forward && !jumped) { repeatStart = i; pass = 1; }
      jumped = false;
      if (m.endingStart && !m.endingStart.includes(pass)) { i = endingEnd[i] + 1; continue; }
      order.push(i);
      if (m.backward) {
        const c = repeatCount.get(i) || 1;
        if (c < m.times) { repeatCount.set(i, c + 1); pass = c + 1; i = repeatStart; jumped = true; continue; }
        repeatStart = i + 1;
        pass = 1;
      }
      i++;
    }

    // linear chord timeline in quarter-note beats
    const chords = [], marks = [];
    let t = 0;
    const seen = new Set();
    for (const idx of order) {
      const m = measures[idx];
      for (const c of m.chords) chords.push(Object.assign({}, c, { beat: t + c.at }));
      // rehearsal marks only on the first pass through repeated bars
      if (!seen.has(idx)) for (const r of m.marks) marks.push({ text: r.text, beat: t + r.at });
      seen.add(idx);
      t += m.length;
    }
    if (!chords.length) throw new Error('No usable chord symbols found');
    return {
      title: title.replace(/\.(musicxml|xml|mxl)$/i, '').replace(/^\w/, ch => ch.toUpperCase()), fileName, chords, marks, totalBeats: Math.round(t), bars: order.length,
      keyFifths: fifthsEl ? +fifthsEl.textContent : null,
      timeBeats: beats, timeBeatType: beatType,
    };
  }

  // ---- placing the chart on the transcription ----------------------------------------
  // Chord in effect at chart beat x (wrapping around the chorus).
  function chordAtChartBeat(chart, x) {
    const cs = chart.chords;
    let lo = 0, hi = cs.length - 1, ans = cs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cs[mid].beat <= x + 1e-6) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return cs[x < cs[0].beat ? cs.length - 1 : ans];
  }

  // Placement: absolute beat `phase` is chart beat 0; loop = repeat every chorus.
  // Optional fills: place.fillStart holds the chart's first chord before it starts
  // (an intro vamp), place.fillEnd holds the last chord after it ends (without looping).
  const firstChord = chart => chart.chords.find(c => !c.noChord) || null;
  const lastChord = chart => [...chart.chords].reverse().find(c => !c.noChord) || null;
  function chordAtBeat(chart, place, absBeat) {
    const rel = absBeat - place.phase;
    if (rel < 0 && place.fillStart) return firstChord(chart);
    if (!place.loop && rel >= chart.totalBeats && place.fillEnd) return lastChord(chart);
    if (!place.loop && (rel < 0 || rel >= chart.totalBeats)) return null;
    const c = chordAtChartBeat(chart, mod(rel, chart.totalBeats));
    return c.noChord ? null : c;
  }

  function noteBeats(notes, beatMap) {
    return notes.map(n => {
      const b = beatMap.timeToBeat(n.start);
      return { b, beat: Math.floor(b + 0.15), onBeat: Math.abs(b - Math.round(b)) < 0.2, w: Math.min(2, beatMap.timeToBeat(n.end) - b) };
    });
  }

  // Score every chorus offset by how well notes fit the chords: chord tones count,
  // strong beats count more, and the root on a chord change counts extra.
  function alignChart(notes, beatMap, chart, loop) {
    const nb = noteBeats(notes, beatMap);
    const T = chart.totalBeats;
    const changeBeats = new Set(chart.chords.map(c => mod(Math.round(c.beat), T)));
    let best = { phase: 0, fit: -1, score: -Infinity };
    const range = loop ? T : Math.max(T, Math.ceil(nb.length ? nb[nb.length - 1].b : 0));
    for (let phase = 0; phase < range; phase++) {
      let s = 0, tot = 0, hits = 0;
      for (let k = 0; k < notes.length; k++) {
        const x = nb[k];
        const rel = x.beat - phase;
        if (!loop && (rel < 0 || rel >= T)) continue;
        const c = chordAtChartBeat(chart, mod(rel, T));
        if (c.noChord) continue;
        const pc = mod(notes[k].midi, 12);
        const isChange = changeBeats.has(mod(rel, T));
        const w = Math.max(0.25, x.w) * (x.onBeat ? 1 : 0.4) * (isChange ? 2 : 1);
        tot += w;
        if (c.tones.has(pc)) { s += w; hits += w; }
        if (isChange && x.onBeat && pc === c.rootPc) s += 1;
      }
      if (tot > 0 && s > best.score) best = { phase, fit: hits / tot, score: s };
    }
    return best;
  }

  // Section-by-section refinement. Beat trackers occasionally gain or drop a beat
  // (e.g. during a solo), after which the chart drifts out of line. Each section
  // of the form (from rehearsal marks, else 8-bar chunks) may shift by whole beats
  // relative to the global alignment; a dynamic programme keeps shifts rare. Where
  // the shift changes, a beat is removed from / inserted into the grid so that the
  // global phase holds again afterwards.
  function refineBeatGrid(notes, beats, chart, phase, bpb) {
    const T = chart.totalBeats;
    const starts = chart.marks.length >= 2
      ? [...new Set([0].concat(chart.marks.map(m => Math.round(m.beat))))].filter(b => b < T).sort((a, b) => a - b)
      : Array.from({ length: Math.ceil(T / (8 * bpb)) }, (_, i) => i * 8 * bpb);
    // sections longer than 8 bars are split, so a drift inside a long section
    // (e.g. a 32-bar B + last A) can still be corrected where it happens
    const maxLen = 8 * bpb;
    const secs = [];
    starts.forEach((st, i) => {
      const end = starts[i + 1] ?? T;
      for (let a = st; a < end; a += maxLen) secs.push({ start: a, len: Math.min(maxLen, end - a) });
    });
    const beatMap = BT.notation.makeBeatMap(beats);
    const nb = noteBeats(notes, beatMap);
    const byBeat = new Map();
    notes.forEach((n, k) => {
      const x = nb[k];
      if (!byBeat.has(x.beat)) byBeat.set(x.beat, []);
      byBeat.get(x.beat).push({ pc: mod(n.midi, 12), w: Math.max(0.25, x.w) * (x.onBeat ? 1 : 0.4), onBeat: x.onBeat });
    });
    const changeBeats = new Set(chart.chords.map(c => Math.round(c.beat)));
    const D = 4, LAMBDA = 4;
    // section instances covering the recording
    const inst = [];
    const kMin = Math.floor(-phase / T) - 1, kMax = Math.ceil((beats.length - phase) / T);
    for (let k = kMin; k <= kMax; k++) {
      for (const sec of secs) {
        const s = phase + k * T + sec.start;
        if (s + sec.len < 0 || s >= beats.length) continue;
        inst.push({ s, sec });
      }
    }
    if (inst.length < 2) return { beats, edits: [] };
    const score = (it, d) => {
      let sc = 0;
      for (let x = 0; x < it.sec.len; x++) {
        const list = byBeat.get(it.s + d + x);
        if (!list) continue;
        const cb = it.sec.start + x;
        const c = chordAtChartBeat(chart, cb);
        if (c.noChord) continue;
        const isChange = changeBeats.has(cb);
        for (const nt of list) {
          if (c.tones.has(nt.pc)) sc += nt.w * (isChange ? 2 : 1);
          if (isChange && nt.onBeat && nt.pc === c.rootPc) sc += 1;
        }
      }
      return sc;
    };
    const W = 2 * D + 1;
    let prev = Array.from({ length: W }, (_, i) => score(inst[0], i - D) - LAMBDA * Math.abs(i - D) * 0.5);
    const back = [];
    for (let j = 1; j < inst.length; j++) {
      const cur = new Array(W).fill(-Infinity), bk = new Array(W).fill(0);
      for (let i = 0; i < W; i++) {
        const sc = score(inst[j], i - D);
        for (let q = 0; q < W; q++) {
          const v = prev[q] - LAMBDA * Math.abs(i - q) + sc;
          if (v > cur[i]) { cur[i] = v; bk[i] = q; }
        }
      }
      back.push(bk);
      prev = cur;
    }
    let i = prev.indexOf(Math.max(...prev));
    const path = [i];
    for (let j = back.length - 1; j >= 0; j--) { i = back[j][i]; path.unshift(i); }
    const d = path.map(v => v - D);

    // grid edits so that every section ends up at its global position
    const out = beats.slice();
    const edits = [];
    const med = (() => {
      const ib = [];
      for (let k = 1; k < beats.length; k++) ib.push(beats[k] - beats[k - 1]);
      return ib.sort((a, b) => a - b)[ib.length >> 1];
    })();
    // the first section's offset is absorbed by moving the phase; later changes edit the grid
    for (let j = inst.length - 1; j >= 1; j--) {
      let delta = d[j] - d[j - 1];
      const boundary = inst[j].s + d[j - 1];
      while (delta !== 0) {
        const lo = Math.max(1, boundary - 8), hi = Math.min(out.length - 2, boundary + 1);
        if (lo >= hi) break;
        if (delta > 0) {
          // tracker counted an extra beat: drop the beat that leaves the most regular spacing
          let best = lo, bv = Infinity;
          for (let b = lo; b <= hi; b++) {
            const v = Math.abs(out[b + 1] - out[b - 1] - med);
            if (v < bv) { bv = v; best = b; }
          }
          edits.push({ time: out[best], change: -1 });
          out.splice(best, 1);
          delta--;
        } else {
          // tracker skipped a beat: split the longest interval
          let best = lo, bv = -Infinity;
          for (let b = lo; b <= hi; b++) {
            const v = out[b] - out[b - 1];
            if (v > bv) { bv = v; best = b; }
          }
          edits.push({ time: (out[best] + out[best - 1]) / 2, change: +1 });
          out.splice(best, 0, (out[best] + out[best - 1]) / 2);
          delta++;
        }
      }
    }
    return { beats: out, edits: edits.sort((a, b) => a.time - b.time), phase: phase + d[0] };
  }

  function fitOf(notes, beatMap, chart, place) {
    const nb = noteBeats(notes, beatMap);
    let tot = 0, hits = 0;
    notes.forEach((n, k) => {
      const c = chordAtBeat(chart, place, nb[k].beat);
      if (!c) return;
      const w = Math.max(0.25, nb[k].w) * (nb[k].onBeat ? 1 : 0.4);
      tot += w;
      if (c.tones.has(mod(n.midi, 12))) hits += w;
    });
    return tot ? hits / tot : 0;
  }

  // Borderline pitches: if the neighbouring semitone is a chord tone and the
  // rounded one isn't, take the neighbour when the measured pitch is close enough.
  function pullToChordTones(notes, beatMap, chart, place, strength) {
    if (!(strength > 0)) return notes;
    const nb = noteBeats(notes, beatMap);
    return notes.map((n, k) => {
      const c = chordAtBeat(chart, place, nb[k].beat);
      if (n.manual || !c || c.tones.has(mod(n.midi, 12))) return n;
      const nbr = n.pitch >= n.midi ? n.midi + 1 : n.midi - 1;
      if (c.tones.has(mod(nbr, 12)) && Math.abs(n.pitch - nbr) < 0.5 + strength) {
        return Object.assign({}, n, { midi: nbr, pulled: true });
      }
      return n;
    });
  }

  // Chord changes (absolute beats) covering [fromBeat, toBeat).
  function chordEvents(chart, place, fromBeat, toBeat) {
    const out = [];
    const T = chart.totalBeats;
    const k0 = place.loop ? Math.floor((fromBeat - place.phase) / T) - 1 : 0;
    const k1 = place.loop ? Math.ceil((toBeat - place.phase) / T) : 0;
    for (let k = k0; k <= k1; k++) {
      for (const c of chart.chords) {
        const b = place.phase + k * T + c.beat;
        if (b >= toBeat) continue;
        out.push(Object.assign({}, c, { absBeat: b }));
      }
    }
    out.sort((a, b) => a.absBeat - b.absBeat);
    // the chord already sounding at the start of the score
    const res = [];
    let carried = null;
    for (const c of out) {
      if (c.absBeat < fromBeat) { carried = c; continue; }
      res.push(c);
    }
    if (carried && (!res.length || res[0].absBeat > fromBeat)) res.unshift(Object.assign({}, carried, { absBeat: fromBeat }));
    let list = res;
    const bpb = place.bpb || 4;
    if (place.fillStart && fromBeat < place.phase) {
      // intro vamp: the first chord in every bar until the chart begins, then the
      // chart's first chord restated where the form starts
      const fc = firstChord(chart);
      list = list.filter(c => c.absBeat >= place.phase);
      if (fc) {
        const fill = [];
        for (let b = fromBeat; b < place.phase; b += bpb) fill.push(Object.assign({}, fc, { absBeat: b, keep: true }));
        if (list.length && list[0].absBeat === place.phase) list[0] = Object.assign({}, list[0], { keep: true });
        list = fill.concat(list);
      }
    }
    const end = place.phase + T;
    if (place.fillEnd && !place.loop && toBeat > end) {
      // ending vamp: the last chord in every bar after the chart ends
      const lc = lastChord(chart);
      if (lc) for (let b = end; b < toBeat; b += bpb) list.push(Object.assign({}, lc, { absBeat: b, keep: true }));
    }
    // drop consecutive repeats of the same symbol (e.g. at chorus boundaries), except
    // the filled bars and the restated start of the form
    return list.filter((c, i) => i === 0 || c.keep || c.name !== list[i - 1].name);
  }

  // Rehearsal marks (absolute beats) in [fromBeat, toBeat), repeated every chorus when looping.
  function markEvents(chart, place, fromBeat, toBeat) {
    const out = [];
    const T = chart.totalBeats;
    const k0 = place.loop ? Math.floor((fromBeat - place.phase) / T) : 0;
    const k1 = place.loop ? Math.ceil((toBeat - place.phase) / T) : 0;
    for (let k = k0; k <= k1; k++) {
      for (const m of chart.marks) {
        const b = place.phase + k * T + m.beat;
        if (place.fillStart && b < place.phase) continue; // no form marks in a vamp intro
        if (b >= fromBeat && b < toBeat) out.push({ text: m.text, absBeat: b });
      }
    }
    return out.sort((a, b) => a.absBeat - b.absBeat);
  }

  // Where each pass through the form (chorus) starts: [{ absBeat, n }], n = 1, 2, ...
  function chorusEvents(chart, place, fromBeat, toBeat) {
    const T = chart.totalBeats, out = [];
    if (!place.loop) return [{ absBeat: place.phase, n: 1 }].filter(c => c.absBeat >= fromBeat && c.absBeat < toBeat);
    const k0 = Math.max(0, Math.floor((fromBeat - place.phase) / T)), k1 = Math.ceil((toBeat - place.phase) / T);
    for (let k = k0; k <= k1; k++) {
      const b = place.phase + k * T;
      if (b >= fromBeat && b < toBeat) out.push({ absBeat: b, n: k + 1 });
    }
    return out;
  }

  // Spell a pitch relative to a chord: chord tones by interval from the root
  // (G♯ over E7, C♭ over A♭m), other notes by the root's sharp/flat flavour.
  const INTERVAL_STEPS = [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6];
  function spellInChord(midi, chord) {
    if (!chord) return null;
    const pc = mod(midi, 12);
    const iv = mod(pc - chord.rootPc, 12);
    let steps = INTERVAL_STEPS[iv];
    if (iv === 8 && (chord.kind === 'augmented' || chord.kind === 'augmented-seventh')) steps = 4;
    if (chord.tones.has(pc) || [1, 2, 5, 9].includes(iv)) {
      const step = STEPS[(STEPS.indexOf(chord.rootStep) + steps) % 7];
      let alter = pc - STEP_PC[step];
      alter = mod(alter + 6, 12) - 6;
      if (Math.abs(alter) <= 1) {
        const octave = Math.floor((midi - alter) / 12) - 1;
        return { step, alter, octave };
      }
    }
    return chord.rootAlter < 0 ? 'flats' : chord.rootAlter > 0 ? 'sharps' : null;
  }

  // Scale degree of a pitch relative to a chord, in jazz-chart terms: chord tones
  // as 1 3 5 7 (with the chord's own alterations), other notes as tensions.
  function degreeLabel(midi, chord) {
    if (!chord || chord.noChord) return '';
    const iv = mod(midi - chord.rootPc, 12);
    const has = i => chord.tones.has(mod(chord.rootPc + i, 12));
    const sus4 = chord.kind === 'suspended-fourth', sixth = /sixth/.test(chord.kind || '');
    switch (iv) {
      case 0: return '1';
      case 1: return '♭9';
      case 2: return chord.kind === 'suspended-second' ? '2' : '9';
      case 3: return has(4) ? '♯9' : '♭3';
      case 4: return '3';
      case 5: return sus4 ? '4' : '11';
      case 6: return has(6) && !has(7) ? '♭5' : '♯11';
      case 7: return '5';
      case 8: return has(8) && !has(7) ? '♯5' : '♭13';
      case 9: return chord.kind === 'diminished-seventh' ? '♭♭7' : sixth ? '6' : '13';
      case 10: return '♭7';
      case 11: return '7';
    }
    return '';
  }

  BT.chords = { degreeLabel, readChartFile, parseChart, alignChart, refineBeatGrid, fitOf, chordAtBeat, pullToChordTones, chordEvents, markEvents, chorusEvents, spellInChord };
})(window.BT = window.BT || {});
