// Sheet music for a song: read a MusicXML score, lay its bars out in playing
// order (repeats and 1st/2nd endings written out), and map score positions to
// song time through sync points ("bar 17 starts at 1:02.4").
//
// Positions in the score are in quarter notes (q) along the playing order, so
// a bar that's played twice has two different q ranges.
// (Parsing and the .mxl reader follow the Bassline Transcriber's chords.js.)

// ---- reading files ---------------------------------------------------------
// Text of a .musicxml/.xml file, or of the score inside a compressed .mxl.
export async function scoreText(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return unzipMusicXML(bytes); // "PK": zip
  return new TextDecoder().decode(bytes);
}

async function unzipMusicXML(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid .mxl file');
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
  const read = async (name) => {
    const e = entries[name];
    const ln = dv.getUint16(e.local + 26, true), le = dv.getUint16(e.local + 28, true);
    const data = bytes.subarray(e.local + 30 + ln + le, e.local + 30 + ln + le + e.csize);
    if (e.method === 0) return new TextDecoder().decode(data);
    if (e.method !== 8) throw new Error('Unsupported compression in the .mxl file');
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).text();
  };
  let root = null;
  if (entries['META-INF/container.xml']) {
    const m = /full-path="([^"]+)"/.exec(await read('META-INF/container.xml'));
    if (m && entries[m[1]]) root = m[1];
  }
  if (!root) root = Object.keys(entries).find((n) => !n.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(n));
  if (!root) throw new Error('No score found inside the .mxl file');
  return read(root);
}

// ---- chord symbols -------------------------------------------------------------
// (tables, the <harmony> reader and the degree names follow the Bassline
// Transcriber's chords.js)
const STEP_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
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
const acc = (a) => (a > 0 ? '♯'.repeat(a) : a < 0 ? '♭'.repeat(-a) : '');

// A <harmony> element → { rootPc, kind, tones (pitch classes), name } (or N.C.).
function parseHarmony(h) {
  const kindEl = h.querySelector('kind');
  const kind = kindEl ? kindEl.textContent.trim() : 'major';
  if (kind === 'none') return { noChord: true, name: 'N.C.' };
  const rs = h.querySelector('root > root-step');
  if (!rs) return null;
  const rootStep = rs.textContent.trim();
  const rootAlter = Math.round(+(h.querySelector('root > root-alter')?.textContent || 0));
  const rootPc = mod(STEP_PC[rootStep] + rootAlter, 12);
  const tones = new Set((KIND_TONES[kind] || [0, 4, 7]).map((i) => mod(rootPc + i, 12)));
  const kindText = kindEl && kindEl.hasAttribute('text') ? kindEl.getAttribute('text') : null;
  let suffix = kindText !== null ? kindText : (KIND_SUFFIX[kind] ?? '');
  const degreeText = [];
  h.querySelectorAll('degree').forEach((d) => {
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
  return { rootPc, kind, tones, name };
}

// The chord symbols of a part, in written order: [{ m, q, chord }] (q =
// quarter notes into written bar m).
export function readChords(part) {
  let divisions = 1;
  const out = [];
  part.querySelectorAll(':scope > measure').forEach((meas, m) => {
    let pos = 0;
    for (const el of meas.children) {
      const dur = () => +(el.querySelector('duration')?.textContent || 0);
      switch (el.nodeName) {
        case 'attributes': { const d = el.querySelector('divisions'); if (d) divisions = +d.textContent || 1; break; }
        case 'harmony': {
          const chord = parseHarmony(el);
          if (chord) out.push({ m, q: Math.max(0, (pos + +(el.querySelector('offset')?.textContent || 0)) / divisions), chord });
          break;
        }
        case 'note': if (!el.querySelector('chord') && !el.querySelector('grace')) pos += dur(); break;
        case 'backup': pos -= dur(); break;
        case 'forward': pos += dur(); break;
      }
    }
  });
  return out.sort((a, b) => a.m - b.m || a.q - b.q);
}

// The chord in effect at q quarter notes into written bar m (null if none yet).
export function chordAt(score, m, q) {
  const C = score.chords;
  let lo = 0, hi = C.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, c = C[mid];
    if (c.m < m || (c.m === m && c.q <= q + 1e-6)) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found < 0 ? null : C[found].chord;
}

// A pitch class's degree in a chord, in jazz-chart terms: chord tones as
// 1 3 5 7 (with the chord's own alterations), other notes as tensions.
export function degreeLabel(pc, chord) {
  if (!chord || chord.noChord) return '';
  const iv = mod(pc - chord.rootPc, 12);
  const has = (i) => chord.tones.has(mod(chord.rootPc + i, 12));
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

// ---- degrees written into the file ---------------------------------------------
// The Bassline Transcriber writes chord degrees into its MusicXML (a lyric under
// each note, small text where the chord changes under a held note). This app
// draws its own degree row (switchable), so those come out before drawing.
export const DEGREE_TEXT = /^(?:[♭♯#b]{0,2}\d{1,2})(?:\/[♭♯#b]{0,2}\d{1,2})*$/;
export function withoutDegreeText(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  let n = 0;
  for (const ly of doc.querySelectorAll('note > lyric')) {
    const t = [...ly.querySelectorAll('text')].map((e) => e.textContent.trim()).join('');
    if (DEGREE_TEXT.test(t)) { ly.remove(); n++; }
  }
  for (const w of doc.querySelectorAll('direction > direction-type > words')) {
    const dir = w.parentElement.parentElement;
    if (DEGREE_TEXT.test(w.textContent.trim()) && dir.querySelectorAll('direction-type > *').length === 1) { dir.remove(); n++; }
  }
  return n ? new XMLSerializer().serializeToString(doc) : text;
}

// The transcriber's "Chorus 2" and a section letter at the same bar would be
// drawn on top of each other: one mark for both, "Chorus 2 · A". (Its "Swing" would
// be drawn twice, over the first chord; it's there for notation programs.)
export function joinChorusMarks(text) {
  if (!/>Chorus \d+</.test(text)) return text;
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  for (const w of doc.querySelectorAll('direction > direction-type > words')) {
    const name = w.textContent.trim(), dir = w.closest('direction');
    if (name === 'Swing') w.remove();
    if (!/^Chorus \d+$/.test(name)) continue;
    const at = (d) => d.querySelector('offset')?.textContent.trim() || '0';
    const letter = [...w.closest('measure').querySelectorAll('rehearsal')].find((r) => at(r.closest('direction')) === at(dir));
    if (letter) { letter.textContent = `${name} · ${letter.textContent.trim()}`; dir.remove(); continue; }
    const mark = doc.createElement('rehearsal');
    mark.textContent = name;
    w.replaceWith(mark);
  }
  return new XMLSerializer().serializeToString(doc);
}

// What stands above the bars, taken out for the view to draw in a row of its own, clear of
// the chord symbols: section marks, and the times in the recording that a transcription can
// carry ("@1:23"). → { text, above: written bar → { mark, time } }
export function takeAbove(text) {
  const above = new Map();
  if (!/<rehearsal|>\s*@\d+:\d\d\s*</.test(text)) return { text, above };
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  for (const part of doc.querySelectorAll('part')) {
    [...part.querySelectorAll(':scope > measure')].forEach((meas, m) => {
      const put = (what, e) => {
        const dir = e.closest('direction'), at = above.get(m) || {}, t = e.textContent.trim();
        if (t && !at[what]?.split(' · ').includes(t)) at[what] = at[what] ? `${at[what]} · ${t}` : t;
        above.set(m, at);
        const type = e.parentElement;
        e.remove();
        if (!type.children.length) type.remove();
        if (!dir.querySelector('direction-type')) dir.remove();
      };
      for (const r of meas.querySelectorAll('direction > direction-type > rehearsal')) put('mark', r);
      for (const w of meas.querySelectorAll('direction > direction-type > words')) if (/^@\d+:\d\d$/.test(w.textContent.trim())) put('time', w);
    });
  }
  return { text: new XMLSerializer().serializeToString(doc), above };
}

// ---- the empty form ------------------------------------------------------------
// The same score with its notes taken out: the same bars, repeats, endings,
// rehearsal marks and chord symbols (each at its beat, held there by invisible
// rests), one part, one staff. Drawn for the choruses after the score's own.
const REST_VALUES = [[4, 'whole', 0], [3, 'half', 1], [2, 'half', 0], [1.5, 'quarter', 1], [1, 'quarter', 0],
  [0.75, 'eighth', 1], [0.5, 'eighth', 0], [0.375, '16th', 1], [0.25, '16th', 0], [0.125, '32nd', 0]];
export function formOnlyXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const parts = [...doc.querySelectorAll('part')];
  const keep = parts.find((p) => p.querySelector('harmony')) || parts[0];
  if (!keep) throw new Error('No music found in this file');
  for (const p of parts) if (p !== keep) p.remove();
  const id = keep.getAttribute('id');
  doc.querySelectorAll('part-list > score-part').forEach((sp) => { if (sp.getAttribute('id') !== id) sp.remove(); });
  doc.querySelectorAll('part-list > part-group').forEach((g) => g.remove());
  const make = (name, textContent) => { const e = doc.createElement(name); if (textContent != null) e.textContent = String(textContent); return e; };
  const addRests = (meas, units, divisions) => {
    while (units > 1e-9) {
      const v = REST_VALUES.find(([q]) => { const u = q * divisions; return Number.isInteger(u) && u <= units; });
      const u = v ? v[0] * divisions : units;
      const n = make('note');
      n.setAttribute('print-object', 'no');
      n.append(make('rest'), make('duration', u), make('voice', 1), make('type', v ? v[1] : 'quarter'));
      if (v?.[2]) n.append(make('dot'));
      meas.append(n);
      units -= u;
    }
  };
  let divisions = 1, beats = 4, beatType = 4;
  for (const meas of keep.querySelectorAll(':scope > measure')) {
    let pos = 0, maxPos = 0;
    const lead = [], tail = [], marks = [];
    for (const el of [...meas.children]) {
      const dur = () => +(el.querySelector('duration')?.textContent || 0);
      switch (el.nodeName) {
        case 'attributes': {
          const d = el.querySelector('divisions');
          if (d) divisions = +d.textContent || 1;
          const b = el.querySelector('time > beats'), bt = el.querySelector('time > beat-type');
          if (b && bt) { beats = parseInt(b.textContent, 10) || 4; beatType = +bt.textContent || 4; }
          el.querySelectorAll('staves, staff-details').forEach((x) => x.remove());
          el.querySelectorAll('clef').forEach((c, k) => (k ? c.remove() : c.removeAttribute('number')));
          el.querySelectorAll('key, time').forEach((x) => x.removeAttribute('number'));
          lead.push(el);
          break;
        }
        case 'harmony': {
          const off = el.querySelector(':scope > offset');
          marks.push({ pos: Math.max(0, pos + (off ? +off.textContent || 0 : 0)), el });
          off?.remove();
          el.querySelector(':scope > staff')?.remove();
          break;
        }
        case 'direction':
          if (el.querySelector('rehearsal')) { el.querySelector(':scope > staff')?.remove(); el.querySelector(':scope > offset')?.remove(); marks.push({ pos, el }); }
          break;
        case 'barline': (el.getAttribute('location') === 'left' ? lead : tail).push(el); break;
        case 'note': if (!el.querySelector('chord') && !el.querySelector('grace')) { pos += dur(); maxPos = Math.max(maxPos, pos); } break;
        case 'backup': pos -= dur(); break;
        case 'forward': pos += dur(); maxPos = Math.max(maxPos, pos); break;
      }
    }
    const nominal = (beats * 4 * divisions) / beatType;
    const len = maxPos > 0 ? Math.min(maxPos, nominal * 2) : nominal; // (as parseScore measures bars)
    meas.replaceChildren(...lead);
    let cur = 0;
    for (const mk of marks.sort((a, b) => a.pos - b.pos)) {
      const p = Math.min(mk.pos, len);
      if (p > cur) { addRests(meas, p - cur, divisions); cur = p; }
      meas.append(mk.el);
    }
    if (len > cur) addRests(meas, len - cur, divisions);
    meas.append(...tail);
  }
  return new XMLSerializer().serializeToString(doc);
}

// ---- parsing -----------------------------------------------------------------
// { title, bars: [{ m, label, startQ, lenQ, beats, beatType, pass }], totalQ,
//   tempo (quarter notes per minute, or null), measures (written bar count),
//   lens (each written bar's length in quarter notes),
//   chords (the chord symbols in written order: [{ m, q, chord }]) }
// bars are in playing order; m is the written bar's index (0-based).
export function parseScore(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('This doesn’t look like a MusicXML file');
  if (doc.documentElement.nodeName === 'score-timewise') throw new Error('Timewise MusicXML isn’t supported (export it as a normal MusicXML file)');
  const part = doc.querySelector('part');
  if (!part) throw new Error('No music found in this file');
  const title = (doc.querySelector('work-title') || doc.querySelector('movement-title'))?.textContent.trim() || '';

  let divisions = 1, beats = 4, beatType = 4, tempo = null, transpose = 0;
  const measures = [];
  for (const m of part.querySelectorAll(':scope > measure')) {
    let pos = 0, maxPos = 0;
    const notes = []; // [{ q (quarter notes into the bar), d, midi, tied }]
    const info = { notes, forward: false, backward: false, times: 2, endingStart: null, endingStop: false };
    for (const el of m.children) {
      switch (el.nodeName) {
        case 'attributes': {
          const d = el.querySelector('divisions');
          if (d) divisions = +d.textContent || 1;
          const b = el.querySelector('time > beats'), bt = el.querySelector('time > beat-type');
          if (b && bt) { beats = parseInt(b.textContent, 10) || 4; beatType = +bt.textContent || 4; }
          const tr = el.querySelector('transpose');
          if (tr) transpose = +(tr.querySelector('chromatic')?.textContent || 0) + 12 * +(tr.querySelector('octave-change')?.textContent || 0);
          break;
        }
        case 'direction':
        case 'sound': {
          const s = el.nodeName === 'sound' ? el : el.querySelector('sound');
          if (tempo == null && s?.getAttribute('tempo')) tempo = +s.getAttribute('tempo') || null;
          break;
        }
        case 'note': {
          if (el.querySelector('chord') || el.querySelector('grace')) break;
          const midi = soundingPitch(el, transpose);
          if (midi != null && +(el.querySelector('staff')?.textContent || 1) === 1) {
            notes.push({ q: pos / divisions, d: +(el.querySelector('duration')?.textContent || 0) / divisions, midi, tied: !!el.querySelector('tie[type="stop"]') });
          }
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
            const nums = (end.getAttribute('number') || '1').split(/[ ,]+/).filter(Boolean).map(Number);
            if (end.getAttribute('type') === 'start') info.endingStart = nums;
            else info.endingStop = true;
          }
          break;
        }
      }
    }
    const nominal = (beats * 4) / beatType;
    // a pickup or short bar is as long as its notes; an empty bar is a full bar
    const lenQ = maxPos > 0 ? Math.min(maxPos / divisions, nominal * 2) : nominal;
    measures.push(Object.assign(info, { label: m.getAttribute('number') || String(measures.length + 1), lenQ, beats, beatType }));
  }
  if (!measures.length) throw new Error('No bars found in this file');

  // repeats and 1st/2nd endings, written out (D.S./coda jumps are not followed)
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

  const bars = [];
  const passes = new Map();
  let q = 0;
  for (const idx of order) {
    const m = measures[idx];
    const n = (passes.get(idx) || 0) + 1;
    passes.set(idx, n);
    bars.push({ m: idx, label: m.label, startQ: q, lenQ: m.lenQ, beats: m.beats, beatType: m.beatType, pass: n });
    q += m.lenQ;
  }
  // chord symbols: from the first part that has any (a lead sheet's chords may
  // sit on another staff than the notes)
  const chordPart = [...doc.querySelectorAll('part')].find((p) => p.querySelector('harmony')) || part;
  const chords = readChords(chordPart);
  return { title, bars, totalQ: q, tempo, measures: measures.length, lens: measures.map((m) => m.lenQ), chords, notes: measures.map((m) => m.notes) };
}

const STEPS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
// A <note>'s sounding pitch as a MIDI number (null for a rest).
export function soundingPitch(el, transpose) {
  const p = el.querySelector('pitch');
  if (!p) return null;
  const alter = +(p.querySelector('alter')?.textContent || 0), octave = +(p.querySelector('octave')?.textContent || 0);
  return 12 * (octave + 1) + STEPS[p.querySelector('step')?.textContent.trim()] + alter + transpose;
}

// The line to play, in playing order: [{ q, d, midi, m, mq }] (q = position in
// the whole score, m / mq = written bar and position in it). Tied notes are
// one note; where several start together, the lowest counts.
export function scoreNotes(score) {
  const out = [];
  for (const b of score.bars) {
    for (const n of score.notes[b.m].slice().sort((x, y) => x.q - y.q || x.midi - y.midi)) {
      const q = b.startQ + n.q, last = out[out.length - 1];
      if (n.tied && last?.midi === n.midi && Math.abs(last.q + last.d - q) < 0.01) { last.d += n.d; continue; }
      if (last && Math.abs(last.q - q) < 0.01) continue;
      out.push({ q, d: n.d, midi: n.midi, m: b.m, mq: n.q });
    }
  }
  return out;
}

// The notes a file has, in playing order, for the transcriber to go on from: { notes:
// [{ q, d (quarter notes from the start), midi, ghost, extra }], totalQ, swing }, or
// null. extra: what is written with a note and is no pitch or rhythm (fingerings,
// strings, articulations, text above or below it): { notations, before }, as MusicXML.
export function fileNotes(text) {
  const P = parseScore(text), doc = new DOMParser().parseFromString(text, 'application/xml');
  let div = 1, transpose = 0;
  const written = [...doc.querySelector('part').querySelectorAll(':scope > measure')].map((meas) => {
    const out = [];
    let pos = 0, start = 0, before = '';
    for (const el of meas.children) {
      const dur = +(el.querySelector(':scope > duration')?.textContent || 0);
      if (el.nodeName === 'attributes') {
        div = +(el.querySelector('divisions')?.textContent || div);
        const t = el.querySelector('transpose');
        if (t) transpose = +(t.querySelector('chromatic')?.textContent || 0) + 12 * +(t.querySelector('octave-change')?.textContent || 0);
      } else if (el.nodeName === 'direction') {
        const says = [...el.querySelectorAll('words')].map((w) => w.textContent.trim());
        if (!el.querySelector('words, dynamics') || el.querySelector('rehearsal, metronome') || says.some((w) => DEGREE_TEXT.test(w) || /^(@\d|Chorus \d+$|Swing$)/.test(w))) continue; // (the transcriber's own)
        const d = el.cloneNode(true);
        d.querySelectorAll('offset, sound, staff').forEach((x) => x.remove());
        before += d.outerHTML;
      } else if (el.nodeName === 'backup') pos -= dur;
      else if (el.nodeName === 'forward') pos += dur;
      else if (el.nodeName === 'note' && !el.querySelector('grace')) {
        if (!el.querySelector('chord')) { start = pos; pos += dur; }
        const midi = soundingPitch(el, transpose);
        if (midi == null || +(el.querySelector('staff')?.textContent || 1) !== 1) continue;
        const notations = [...el.querySelectorAll(':scope > notations > *')].filter((x) => x.nodeName !== 'tied' && x.nodeName !== 'tuplet').map((x) => x.outerHTML).join('');
        out.push({ q: start / div, d: dur / div, midi, tied: !!el.querySelector('tie[type="stop"]'), ghost: el.querySelector('notehead')?.textContent.trim() === 'x', ...(notations || before ? { extra: { notations, before } } : {}) });
        before = '';
      }
    }
    return out;
  });
  const notes = [];
  for (const b of P.bars) for (const { tied, ...n } of written[b.m]) {
    const q = b.startQ + n.q, held = tied && notes.findLast((x) => x.midi === n.midi && Math.abs(x.q + x.d - q) < 0.01);
    if (held) held.d += n.d; else notes.push({ ...n, q });
  }
  return notes.length ? { notes, totalQ: P.totalQ, swing: [...doc.querySelectorAll('words')].some((w) => /swing/i.test(w.textContent)) } : null;
}

// Index of the bar (in playing order) that contains score position q.
export function barAtQ(score, q) {
  const B = score.bars;
  let lo = 0, hi = B.length - 1;
  if (q <= 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (B[mid].startQ <= q + 1e-9) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ---- sync points -------------------------------------------------------------
// points: [{ q, t }] (score position → song seconds). Between points the time
// is spread evenly; before the first / after the last, the tempo of the nearest
// eight bars or so carries on (of one bar alone, a tap a hair late would put the
// rest of the song out). With a single point, `secPerQ` sets the tempo.
const CARRY_Q = 32;
export function makeSyncMap(points, secPerQ = 0.5) {
  const given = (points || []).slice().sort((a, b) => a.q - b.q), P = given.slice();
  if (!P.length) return null;
  if (P.length > 2) { // (a point far out on either side holds that tempo)
    const far = 1e6, z = given.length - 1;
    const on = (from, step) => { let i = from + step; while (given[i + step] && Math.abs(given[i].q - given[from].q) < CARRY_Q) i += step; return (given[i].t - given[from].t) / (given[i].q - given[from].q); };
    const a = on(0, 1), b = on(z, -1);
    P.unshift({ q: given[0].q - far, t: given[0].t - far * a });
    P.push({ q: given[z].q + far, t: given[z].t + far * b });
  }
  const slope = (i) => (P[i + 1].t - P[i].t) / (P[i + 1].q - P[i].q);
  const seg = (arr, key, v) => { // last i with arr[i][key] <= v (clamped to a real segment)
    let lo = 0, hi = arr.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (arr[mid][key] <= v) lo = mid; else hi = mid - 1;
    }
    return Math.max(0, lo);
  };
  return {
    points: given,
    qToTime(q) {
      if (P.length === 1) return P[0].t + (q - P[0].q) * secPerQ;
      const i = seg(P, 'q', q);
      return P[i].t + (q - P[i].q) * slope(i);
    },
    timeToQ(t) {
      if (P.length === 1) return P[0].q + (t - P[0].t) / secPerQ;
      const i = seg(P, 't', t);
      return P[i].q + (t - P[i].t) / slope(i);
    },
  };
}

// The points a chart was lined up with, for a sheet written with it (`own`: that one's
// points): without those the notes were not written by. The chart's beats are the sheet's
// all along, some way on, so a point elsewhere was a bar off when it was tapped, and
// was put right in the transcriber.
export function truePoints(points, own) {
  const map = makeSyncMap(own);
  if (!map || !points?.length) return points || [];
  const off = points.map((p) => map.timeToQ(p.t) - p.q), mid = off.slice().sort((a, b) => a - b)[(off.length - 1) >> 1];
  return points.filter((p, i) => Math.abs(off[i] - mid) < 2);
}

// The song times of every `every`th bar, counted from the first full bar of each
// chorus (so every chorus begins with one), and of the end of the last chorus.
// form: the chart goes on, chorus after chorus, to the end of the recording.
// on: { score, map, points }: the bars are the chart's (`score`, lined up by
// `points`), but their times are those of another sheet, whose own bars they are
// matched to: the notes written for this recording say where each bar really is,
// a chart only where it was tapped in.
export function barTimes(score, map, every, { form = false, duration = Infinity, on = null } = {}) {
  const B = score.bars, out = [], first = B.length > 1 && B[0].lenQ < B[1].lenQ - 1e-6 ? 1 : 0; // (a pickup bar)
  // The other sheet's bar line for the chart's q: as far from the nearest lined-up
  // point there as in the chart (to the nearest bar, so a pickup beat doesn't add up).
  const starts = on && [...on.score.bars.map((b) => b.startQ), on.score.totalQ], near = (l, v) => l.reduce((a, x) => (Math.abs(x - v) < Math.abs(a - v) ? x : a));
  const pins = on && truePoints(on.points, on.map.points).map((p) => ({ q: p.q, dq: near(starts, on.map.timeToQ(p.t)) - p.q }));
  const there = (q) => q + pins.reduce((a, p) => (Math.abs(p.q - q) < Math.abs(a.q - q) ? p : a)).dq;
  if (on) map = on.map;
  const add = (q) => {
    if (on) {
      const to = there(q);
      if (to < -1e-6 || to > on.score.totalQ + 1e-6) return;
      q = near(starts, to);
    }
    const t = Math.round(map.qToTime(q) * 1000) / 1000;
    if (t > -0.05 && t < duration - 0.05) out.push(Math.max(0, t));
  };
  const n = form && isFinite(duration) ? Math.max(1, Math.min(200, Math.ceil((map.timeToQ(duration) - (on ? there(0) : 0)) / score.totalQ - 1e-6))) : 1;
  for (let k = 0; k < n; k++) for (let i = first; i < B.length; i += every) add(k * score.totalQ + B[i].startQ);
  add(n * score.totalQ);
  return out;
}

// Add (or move) the sync point at q, dropping any point that would now run
// backwards in time (so the map always moves forward).
export function withSyncPoint(points, q, t) {
  const eps = 1e-6;
  return (points || [])
    .filter((p) => Math.abs(p.q - q) > eps && (p.q < q ? p.t < t : p.t > t))
    .concat([{ q, t }])
    .sort((a, b) => a.q - b.q);
}
