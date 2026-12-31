// A project's own sheet is one MusicXML file, kept as short as what is in it: the
// chords, one time through the form, until there are notes; then the choruses that
// were transcribed. Shown along the recording it is longer: the form goes on without
// being written out (main.js), and the bars around the transcribed ones are put back
// here (wholeSheet), empty but for their chords.
//
// `chart` below is what sheets.js keeps with a sheet: { xml (zipped), sync, form,
// tempo }; here it comes unzipped, as { text, sync, form, tempo }. Its q (quarter
// notes) counts the form's bars, all choruses in a row.
// `part` is which bars of the recording a sheet's file has: { from (the first one),
// bars (how many the whole recording has), beats (quarter notes to a bar) }; none: all
// of them. The sheet's sync points count all bars of the recording, with or without it.
import { parseScore, makeSyncMap, truePoints, readChords, chordAt, degreeLabel, soundingPitch, DEGREE_TEXT } from './score.js';

const MAX_CHORUSES = 200;
const xmlDoc = (text) => new DOMParser().parseFromString(text, 'application/xml');
const chartMap = (chart, P) => makeSyncMap(chart.sync, 60 / (chart.tempo || P.tempo || 120));
const pickup = (P) => (P.bars.length > 1 && P.bars[0].lenQ < P.bars[1].lenQ - 1e-6 ? P.bars[0].lenQ : 0);

// The bars of the whole recording, from a file that has some of them. chart: its
// chords go over the others (and over these, as they are the same).
export function wholeSheet(text, part, sync, chart) {
  const doc = xmlDoc(text), el = doc.querySelector('part'), own = [...el.querySelectorAll(':scope > measure')];
  const div = +(own[0].querySelector(':scope > attributes > divisions')?.textContent || 1), after = Math.max(0, part.bars - part.from - own.length);
  const rest = `<note print-object="no"><rest/><duration>${div}</duration><voice>1</voice><type>quarter</type></note>`;
  const empty = doc.importNode(xmlDoc(`<measure>${rest.repeat(part.beats)}</measure>`).documentElement, true);
  const blank = (i) => { const m = empty.cloneNode(true); m.setAttribute('number', String(i + 1)); return m; };
  if (part.from) {
    const before = Array.from({ length: part.from }, (_, i) => blank(i));
    own[0].querySelectorAll(':scope > attributes').forEach((a, i) => { if (!i) before[0].prepend(a); }); // (clef, key and time: from the first bar on)
    own[0].before(...before);
  }
  if (after) {
    own[own.length - 1].querySelectorAll(':scope > barline').forEach((b) => b.remove());
    el.append(...Array.from({ length: after }, (_, i) => blank(part.from + own.length + i)));
    el.lastElementChild.append(endLine(doc));
  }
  const all = new XMLSerializer().serializeToString(doc);
  return (chart && swapChords(all, sync, chart)) || all;
}
const endLine = (doc) => doc.importNode(xmlDoc('<barline location="right"><bar-style>light-heavy</bar-style></barline>').documentElement, true);

// The other way round: `count` bars of the whole, from bar `from`, as a file of their own.
export function cutSheet(text, from, count) {
  const doc = xmlDoc(text), all = [...doc.querySelector('part').querySelectorAll(':scope > measure')], first = all[from], last = all[from + count - 1];
  if (from) {
    const attrs = all[0].querySelector(':scope > attributes'), held = all.slice(0, from).flatMap((m) => [...m.querySelectorAll(':scope > harmony')]).pop();
    const at = [...first.children].find((e) => e.nodeName === 'harmony' || e.nodeName === 'note');
    if (held && at?.nodeName === 'note') { held.querySelector(':scope > offset')?.remove(); at.before(held); } // (the chord it comes in on)
    if (attrs) first.prepend(attrs);
  }
  all.forEach((m, i) => { if (i < from || i >= from + count) m.remove(); });
  if (last !== all[all.length - 1]) {
    last.querySelectorAll(':scope > barline').forEach((b) => b.remove());
    last.append(endLine(doc));
  }
  return new XMLSerializer().serializeToString(doc);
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
  const pins = truePoints(chart.sync, sync).map((p) => { const q = near(own.timeToQ(p.t)); return { q, by: p.q - q }; });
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

  // (nothing written before the first chorus, a vamp left empty: no chords there either)
  const one = [...marks].find(([, here]) => here.some((x) => x.chorus === 1))?.[0] || 0;
  if (!measures.slice(0, one).some((m) => m.querySelector('pitch'))) for (let m = 0; m < one; m++) marks.set(m, []);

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
