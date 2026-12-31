// A project's own sheet: one MusicXML file as long as the recording, with the
// chords of its form written out chorus after chorus. It starts out with empty
// bars; the transcriber writes the notes into it (src/transcribe/).
//
// `chart` below is what sheets.js keeps with a sheet: { xml (zipped), sync, form,
// tempo }; here it comes unzipped, as { text, sync, form, tempo }. Its q (quarter
// notes) counts the form's bars, all choruses in a row, and in an empty sheet the
// sheet's own q is the same.
import { parseScore, makeSyncMap, readChords, chordAt, degreeLabel, soundingPitch, DEGREE_TEXT } from './score.js';

const MAX_CHORUSES = 200;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const xmlDoc = (text) => new DOMParser().parseFromString(text, 'application/xml');
const chartMap = (chart, P) => makeSyncMap(chart.sync, 60 / (chart.tempo || P.tempo || 120));
const pickup = (P) => (P.bars.length > 1 && P.bars[0].lenQ < P.bars[1].lenQ - 1e-6 ? P.bars[0].lenQ : 0);

// The chart over the whole recording, its bars empty. (Repeats and endings are
// written out; bars that would start after the recording ends are left out.)
export function writeOut(chart, { duration, title }) {
  const doc = xmlDoc(chart.text), P = parseScore(chart.text), map = chartMap(chart, P);
  const written = [...doc.querySelector('part').querySelectorAll(':scope > measure')];
  // the clef, key and time in force at each written bar
  const ORDER = ['divisions', 'key', 'time', 'staves', 'instruments', 'clef', 'transpose'];
  let now = {};
  const inForce = written.map((meas) => {
    for (const a of meas.querySelectorAll(':scope > attributes > *')) if (ORDER.includes(a.nodeName)) now = { ...now, [a.nodeName]: a.outerHTML };
    return now;
  });
  const bars = [], first = pickup(P) ? 1 : 0;
  for (let k = 0; k < (chart.form === false || !map ? 1 : MAX_CHORUSES); k++) {
    const at = bars.length;
    P.bars.forEach((b, i) => {
      if (k && map.qToTime(k * P.totalQ + b.startQ) >= duration - 0.05) return;
      bars.push({ m: b.m, chorus: i === first ? k + 1 : 0, pickup: !k && !i && !!first });
    });
    if (bars.length - at < P.bars.length) break;
  }
  const many = bars.some((b) => b.chorus > 1), S = [...(chart.sync || [])].sort((a, b) => a.q - b.q), n = S.length - 1;
  const bpm = n > 0 ? Math.round((60 * (S[n].q - S[0].q)) / (S[n].t - S[0].t)) : Math.round(chart.tempo || P.tempo || 0);
  const out = [];
  let had = {};
  bars.forEach((b, i) => {
    const c = written[b.m].cloneNode(true), need = inForce[b.m];
    c.querySelectorAll(':scope > attributes, :scope > barline, :scope > print, :scope > sound').forEach((e) => e.remove());
    const attrs = ORDER.filter((k) => need[k] && need[k] !== had[k]).map((k) => need[k]).join('');
    had = need;
    const next = bars[i + 1];
    out.push(`<measure number="${i + (first ? 0 : 1)}"${b.pickup ? ' implicit="yes"' : ''}>`,
      attrs && `<attributes>${attrs}</attributes>`,
      !i && bpm ? `<direction placement="above"><direction-type><metronome parentheses="no"><beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type><sound tempo="${bpm}"/></direction>` : '',
      many && b.chorus ? chorusMark(b.chorus) : '',
      c.innerHTML.trim(),
      !next ? '<barline location="right"><bar-style>light-heavy</bar-style></barline>'
        : (next.chorus > 1 && !first) ? '<barline location="right"><bar-style>light-light</bar-style></barline>' : '',
      '</measure>\n');
  });
  return '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n'
    + '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n'
    + `<score-partwise version="4.0"><work><work-title>${esc(title)}</work-title></work>`
    + '<identification><encoding><software>Slowdowner</software></encoding></identification>'
    + '<part-list><score-part id="P1"><part-name>Chords</part-name></score-part></part-list>\n<part id="P1">\n'
    + `${out.filter(Boolean).join('')}</part></score-partwise>`;
}
const chorusMark = (n) => `<direction placement="above"><direction-type><words font-weight="bold" font-size="11" enclosure="rectangle">Chorus ${n}</words></direction-type></direction>`;

// The sync points of one chart for another in its place: bar for bar, whether
// or not either has a pickup bar.
export function movedSync(sync, fromText, toText) {
  const by = pickup(parseScore(toText)) - pickup(parseScore(fromText));
  return (sync || []).map((p) => ({ q: p.q + by, t: p.t })).filter((p) => p.q >= 0);
}

// Other chords in a sheet that has notes: its chord symbols, section letters,
// chorus marks and the degrees under its notes come from `chart`; the notes stay
// as they are. sync: the sheet's own points. → the new text, or null when these
// are the chords it has already.
export function swapChords(text, sync, chart) {
  const sheet = parseScore(text), P = parseScore(chart.text), map = chartMap(chart, P), own = makeSyncMap(sync);
  if (!map || !own) return null;
  const doc = xmlDoc(text), part = doc.querySelector('part'), measures = [...part.querySelectorAll(':scope > measure')];
  const was = JSON.stringify(readChords(part).map((c) => [c.m, Math.round(c.q * 100), c.chord.name]));

  // the chart's symbols: by written bar, [{ q (into the bar), el, chord? }]
  const source = [...xmlDoc(chart.text).querySelector('part').querySelectorAll(':scope > measure')];
  let div = 1;
  const symbols = source.map((meas) => {
    let pos = 0;
    const out = [];
    for (const el of meas.children) {
      if (el.nodeName === 'attributes') div = +(el.querySelector('divisions')?.textContent || div);
      else if (el.nodeName === 'harmony' || (el.nodeName === 'direction' && el.querySelector('rehearsal'))) out.push({ q: pos / div, el });
      else if (el.nodeName === 'note' && !el.querySelector('chord')) pos += +(el.querySelector('duration')?.textContent || 0);
    }
    return out;
  });
  // The chart's bar for each bar of the sheet: counted from the nearest lined-up
  // point, which is a bar line in both.
  const starts = sheet.bars.map((b) => b.startQ), near = (v) => starts.reduce((a, x) => (Math.abs(x - v) < Math.abs(a - v) ? x : a));
  const pins = chart.sync.map((p) => { const q = near(own.timeToQ(p.t)); return { q, by: p.q - q }; });
  const choruses = chart.form === false ? 1 : MAX_CHORUSES, firstQ = pickup(P);
  const marks = new Map(); // sheet's written bar → what goes in it
  let last = 1;
  for (const b of sheet.bars) {
    const from = b.startQ + pins.reduce((a, p) => (Math.abs(p.q - b.startQ) < Math.abs(a.q - b.startQ) ? p : a)).by, to = from + b.lenQ - 1e-6;
    const here = [];
    // (an intro gets the end of the form, as in the transcriber, without its section letters)
    for (let k = Math.max(chart.form === false ? 0 : -MAX_CHORUSES, Math.floor((from + 1e-6) / P.totalQ)); k < choruses && k * P.totalQ < to; k++) {
      const start = k * P.totalQ + firstQ;
      if (k >= 0 && start >= from - 1e-6 && start < to) { here.push({ q: start - from, chorus: k + 1 }); last = k + 1; }
      for (const c of P.bars) {
        const q0 = k * P.totalQ + c.startQ;
        if (q0 >= to || q0 + c.lenQ <= from + 1e-6) continue;
        for (const s of symbols[c.m]) if ((k >= 0 || s.el.nodeName === 'harmony') && q0 + s.q >= from - 1e-6 && q0 + s.q < to) here.push({ q: Math.max(0, q0 + s.q - from), el: s.el });
      }
    }
    marks.set(b.m, here);
  }

  const degrees = [...doc.querySelectorAll('note > lyric')].some(isDegree);
  const numbered = [...part.querySelectorAll('direction words')].some((w) => /^Chorus \d+$/.test(w.textContent.trim()));
  part.querySelectorAll('harmony').forEach((h) => h.remove());
  for (const e of part.querySelectorAll('rehearsal, words')) {
    if (e.nodeName === 'words' && !/^Chorus \d+$/.test(e.textContent.trim()) && !DEGREE_TEXT.test(e.textContent.trim())) continue;
    const type = e.parentElement, dir = type.closest('direction');
    e.remove();
    if (!type.children.length) type.remove();
    if (!dir.querySelector('direction-type')) dir.remove();
  }
  for (const s of part.querySelectorAll('barline > bar-style')) if (s.textContent.trim() === 'light-light') s.closest('barline').remove();

  const node = (xml) => doc.importNode(xmlDoc(xml).documentElement, true);
  div = 1;
  measures.forEach((meas, m) => {
    const d = meas.querySelector(':scope > attributes > divisions');
    if (d) div = +d.textContent || 1;
    const here = marks.get(m) || [];
    // each before the note it falls on, or an offset into it
    let pos = 0;
    const notes = [];
    for (const el of meas.children) {
      if (el.nodeName === 'backup') break; // (another voice: the first one has them)
      if (el.nodeName !== 'note' || el.querySelector('chord') || el.querySelector('grace')) continue;
      const dur = +(el.querySelector('duration')?.textContent || 0);
      notes.push({ el, pos, dur });
      pos += dur;
    }
    if (!notes.length) return;
    const rank = (x) => (x.chorus ? 0 : x.el.nodeName === 'direction' ? 1 : 2);
    for (const x of here.sort((a, b) => a.q - b.q || rank(a) - rank(b))) {
      if (x.chorus && !numbered && last < 2) continue;
      const at = Math.round(x.q * div), on = notes.find((n) => at < n.pos + n.dur) || notes[notes.length - 1], off = at - on.pos;
      const el = x.chorus ? node(chorusMark(x.chorus)) : doc.importNode(x.el, true);
      if (off > 0) { const o = doc.createElement('offset'); o.textContent = String(off); el.append(o); }
      on.el.before(el);
    }
    if (m && here.some((x) => x.chorus > 1 && x.q < 1e-6)) measures[m - 1].append(node('<barline location="right"><bar-style>light-light</bar-style></barline>'));
  });

  const chords = readChords(part);
  if (JSON.stringify(chords.map((c) => [c.m, Math.round(c.q * 100), c.chord.name])) === was) return null;
  if (degrees) writeDegrees(measures, chords);
  return new XMLSerializer().serializeToString(doc);
}

// The degree of each note in its chord, as the transcriber writes them: a lyric.
const isDegree = (lyric) => DEGREE_TEXT.test(lyric.querySelector('text')?.textContent.trim() || '');
function writeDegrees(measures, chords) {
  let div = 1, transpose = 0;
  measures.forEach((meas, m) => {
    let pos = 0, start = 0;
    const together = []; // notes sounding at once, top one last
    const flush = () => {
      together.splice(0).forEach(({ el, q }, i, all) => {
        el.querySelectorAll(':scope > lyric').forEach((l) => { if (isDegree(l)) l.remove(); });
        const midi = soundingPitch(el, transpose);
        if (midi == null || el.querySelector('notehead')?.textContent === 'x') return;
        if (el.querySelector('tie[type="stop"]') && !chords.some((c) => c.m === m && Math.abs(c.q - q) < 1e-6)) return;
        const c = chordAt({ chords }, m, q), text = c && degreeLabel(((midi % 12) + 12) % 12, c);
        if (!text) return;
        const l = el.ownerDocument.importNode(xmlDoc(`<lyric number="${all.length - i}" placement="below"><syllabic>single</syllabic><text font-size="7">${text}</text></lyric>`).documentElement, true);
        el.append(l);
      });
    };
    for (const el of meas.children) {
      if (el.nodeName === 'attributes') {
        div = +(el.querySelector('divisions')?.textContent || div);
        const t = el.querySelector('transpose');
        if (t) transpose = +(t.querySelector('chromatic')?.textContent || 0);
      } else if (el.nodeName === 'note' && !el.querySelector('grace')) {
        if (!el.querySelector('chord')) { flush(); start = pos; pos += +(el.querySelector('duration')?.textContent || 0); }
        together.push({ el, q: start / div });
      } else if (el.nodeName === 'backup') pos -= +(el.querySelector('duration')?.textContent || 0);
      else if (el.nodeName === 'forward') pos += +(el.querySelector('duration')?.textContent || 0);
    }
    flush();
  });
}
