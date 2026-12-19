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

// ---- parsing -----------------------------------------------------------------
// { title, bars: [{ m, label, startQ, lenQ, beats, beatType, pass }], totalQ,
//   tempo (quarter notes per minute, or null), measures (written bar count),
//   lens (each written bar's length in quarter notes) }
// bars are in playing order; m is the written bar's index (0-based).
export function parseScore(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('This doesn’t look like a MusicXML file');
  if (doc.documentElement.nodeName === 'score-timewise') throw new Error('Timewise MusicXML isn’t supported (export it as a normal MusicXML file)');
  const part = doc.querySelector('part');
  if (!part) throw new Error('No music found in this file');
  const title = (doc.querySelector('work-title') || doc.querySelector('movement-title'))?.textContent.trim() || '';

  let divisions = 1, beats = 4, beatType = 4, tempo = null;
  const measures = [];
  for (const m of part.querySelectorAll(':scope > measure')) {
    let pos = 0, maxPos = 0;
    const info = { forward: false, backward: false, times: 2, endingStart: null, endingStop: false };
    for (const el of m.children) {
      switch (el.nodeName) {
        case 'attributes': {
          const d = el.querySelector('divisions');
          if (d) divisions = +d.textContent || 1;
          const b = el.querySelector('time > beats'), bt = el.querySelector('time > beat-type');
          if (b && bt) { beats = parseInt(b.textContent, 10) || 4; beatType = +bt.textContent || 4; }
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
  return { title, bars, totalQ: q, tempo, measures: measures.length, lens: measures.map((m) => m.lenQ) };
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
// is spread evenly; before the first / after the last, the nearest stretch's
// tempo carries on. With a single point, `secPerQ` sets the tempo.
export function makeSyncMap(points, secPerQ = 0.5) {
  const P = (points || []).slice().sort((a, b) => a.q - b.q);
  if (!P.length) return null;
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
    points: P,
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

// Add (or move) the sync point at q, dropping any point that would now run
// backwards in time (so the map always moves forward).
export function withSyncPoint(points, q, t) {
  const eps = 1e-6;
  return (points || [])
    .filter((p) => Math.abs(p.q - q) > eps && (p.q < q ? p.t < t : p.t > t))
    .concat([{ q, t }])
    .sort((a, b) => a.q - b.q);
}
