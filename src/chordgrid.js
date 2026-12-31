// Sheet music that is only chords, drawn as a grid: every bar as wide as the
// next, so that the bars stand under each other, each chord on its beat, and no
// staff. (Notation software spaces bars by their notes; with nothing but whole
// rests in them the chords end up anywhere, on top of each other in a full line.)
// A bar whose chords would not fit has them smaller, so any number of bars goes on
// a line. scoreview.js draws everything else (cursor, markers …) on it.
import { readChords } from './score.js';

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const SIZE = 21; // a chord's root, at size M on a wide screen (zoom 0.9)
const GUTTER = 26; // left of the first bar: the time signature, else the bar's number
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// What there is to draw, per written bar: [{ label, chords: [{ q, root, rest, bass }],
// mark, words, time, fwd, back, times, ending, stop, bar }]
export function readGrid(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const parts = [...doc.querySelectorAll('part')], part = parts.find((p) => p.querySelector('harmony')) || parts[0];
  const bars = [...part.querySelectorAll(':scope > measure')].map((m, i) => {
    const all = (s) => [...m.querySelectorAll(s)], one = (s) => m.querySelector(s)?.textContent.trim() || '';
    const beats = one('attributes > time > beats');
    const b = {
      label: m.getAttribute('number') || String(i + 1), chords: [], times: 2,
      mark: one('rehearsal'), words: all('direction words').map((w) => w.textContent.trim()).concat(m.querySelector('segno') ? '𝄋' : [], m.querySelector('coda') ? '𝄌' : []).filter(Boolean).join(' '),
      time: beats && [beats, one('attributes > time > beat-type')],
    };
    for (const e of all('barline')) {
      const rep = e.querySelector('repeat'), end = e.querySelector('ending'), style = e.querySelector('bar-style')?.textContent.trim();
      if (rep?.getAttribute('direction') === 'forward') b.fwd = true;
      else if (rep) { b.back = true; b.times = +(rep.getAttribute('times') || 2); }
      if (end?.getAttribute('type') === 'start') b.ending = end.textContent.trim() || `${end.getAttribute('number') || '1'}.`;
      else if (end) b.stop = true;
      if (e.getAttribute('location') !== 'left' && /light-(light|heavy)/.test(style || '')) b.bar = style;
    }
    return b;
  });
  for (const { m, q, chord } of readChords(part)) {
    const [, root, rest, bass] = /^([A-G][♯♭]*)?(.*?)(\/[A-G][♯♭]*)?$/.exec(chord.name);
    bars[m]?.chords.push({ q, root: root || '', rest, bass: bass || '' });
  }
  let inside = false; // (the bars an ending's line runs over)
  for (const b of bars) { if (b.ending) inside = true; b.over = inside; if (b.stop) inside = false; }
  return bars;
}

let ctx = null;
const wide = (text, px, weight = 600) => { ctx ??= document.createElement('canvas').getContext('2d'); ctx.font = `${weight} ${px}px ${FONT}`; return ctx.measureText(text).width; };
const REST = 0.74; // the size of what follows the root

// Bars a..b, `per` to a line, in `width` px. lenQ: each bar's quarter notes. rows: the
// bars that lines start on (a chorus starts a new one).
// → { svg, lines } as ScoreView._drawChunk makes them.
export function drawGrid(bars, lenQ, { a, b, per, width, zoom, c, first = 0, rows = null }) {
  const size = (SIZE * zoom) / 0.9, H = Math.round(size * 1.9), top0 = 12;
  const out = [], lines = [];
  const T = (x, y, px, text, more = '') => `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${px.toFixed(1)}" ${more}>${esc(text)}</text>`;
  const V = (x, y, h, sw = 1.4) => `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${y}" y2="${y + h}" stroke-width="${sw}"/>`;
  let y0 = 0;
  // (a pickup bar goes on the first line, in the room of a bar of its own)
  for (let from = a; from <= b;) {
    const n = from === 0 && first ? per + first : per, to = Math.min(b, from + n - 1, (rows?.find((r) => r > from) ?? Infinity) - 1), bw = (width - GUTTER - 2) / n;
    const row = bars.slice(from, to + 1);
    const above = row.some((x) => x.mark || x.words || x.ending || x.over) ? 17 : 0;
    const top = top0 + above, y = y0 + top, base = y + H / 2 + size * 0.35;
    const line = { c, k: lines.length, key: `${c}:${lines.length}`, y0, h: top + H + 4, geo: new Map(), a: from, b: to, lenQ: 0, top, bottom: top + H, pad: 3, degY: top + H + 4 };
    row.forEach((bar, i) => {
      const m = from + i, x0 = GUTTER + i * bw, x1 = x0 + bw, len = lenQ?.[m] ?? 4;
      const inset = Math.min(6, bw * 0.08) + (bar.fwd ? 8 : 0), end = x1 - (bar.back ? 9 : 2);
      const X = (q) => x0 + inset + (q / len) * (end - x0 - inset);
      if (i === 0 && !bar.fwd) out.push(V(x0, y, H));
      if (bar.fwd) out.push(V(x0 + 1, y, H, 3.5), V(x0 + 5, y, H), `<circle cx="${x0 + 9}" cy="${y + H / 2 - 5}" r="1.7"/><circle cx="${x0 + 9}" cy="${y + H / 2 + 5}" r="1.7"/>`);
      if (bar.back) out.push(V(x1 - 1.5, y, H, 3.5), V(x1 - 5.5, y, H), `<circle cx="${x1 - 9.5}" cy="${y + H / 2 - 5}" r="1.7"/><circle cx="${x1 - 9.5}" cy="${y + H / 2 + 5}" r="1.7"/>`);
      else if (bar.bar === 'light-heavy') out.push(V(x1 - 1.5, y, H, 3.5), V(x1 - 5.5, y, H));
      else out.push(V(x1, y, H), bar.bar ? V(x1 - 3.5, y, H) : '');
      if (bar.back && bar.times > 2) out.push(T(x1 - 2, y - 4, 11, `×${bar.times}`, 'text-anchor="end"'));
      if (bar.long) out.push(`<path d="M${x0 + 10} ${y + H * 0.68}H${x1 - 10}" stroke-width="6"/>`, V(x0 + 10, y + H * 0.5, H * 0.36, 2), V(x1 - 10, y + H * 0.5, H * 0.36, 2), T((x0 + x1) / 2, y + H * 0.42, size * 0.72, String(bar.long), 'text-anchor="middle"')); // (a long rest)
      // chords: all of a bar's at one size, the biggest that fits. Each is on its
      // beat, or in a tight bar as soon after it as the one before leaves room.
      const span = (ch, px) => wide(ch.root, px) + wide(ch.rest, px * REST) + wide(ch.bass, px * REST) + 1;
      const place = (px) => {
        let free = 0;
        return bar.chords.map((ch) => { const x = Math.max(X(Math.min(ch.q, len)), free), to = x + span(ch, px); free = to + px * 0.22; return { ...ch, x, to }; });
      };
      let px = size, at = place(px);
      while (px > 3.5 && at.length && at[at.length - 1].to > end) at = place((px *= 0.96));
      for (const ch of at) {
        const x2 = ch.x + wide(ch.root, px) + 0.5;
        out.push('<g>', T(ch.x, base, px, ch.root), T(x2, base - (ch.root ? px * 0.12 : 0), px * REST, ch.rest));
        if (ch.bass) out.push(T(x2 + wide(ch.rest, px * REST), base, px * REST, ch.bass));
        out.push('</g>');
      }
      // over the bar: its ending, section letter, words
      let tx = x0 + 2;
      if (bar.over) out.push(`<path d="${bar.ending ? `M${x0 + 1} ${y - 3}V${y - 14}` : `M${x0} ${y - 14}`}H${x1 - (bar.stop ? 3 : 0)}" fill="none"/>`);
      if (bar.ending) { out.push(T(tx + 3, y - 3.5, 10.5, bar.ending)); tx += wide(bar.ending, 10.5) + 8; }
      if (bar.mark) { const mw = wide(bar.mark, 12) + 7; out.push(`<rect x="${tx}" y="${y - 17}" width="${mw}" height="14" fill="none"/>`, T(tx + 3.5, y - 5.6, 12, bar.mark)); tx += mw + 5; }
      if (bar.words) out.push(T(tx, y - 5, 11, bar.words, 'class="dim"'));
      if (i === 0) {
        if (bar.time && m === 0) out.push(...bar.time.map((t, k) => T(GUTTER / 2 - 1, y + H / 2 - 1 + k * 15, 15, t, 'text-anchor="middle"')));
        else out.push(T(GUTTER - 5, y + H / 2 + 4, 11, bar.label, 'class="dim" text-anchor="end"'));
      } else if (bar.time) out.push(T(tx, y - 5, 11, bar.time.join('/')));
      line.geo.set(m, { x0, x1, pts: [[0, X(0)], [len, x1]], lx: [[0, X(0) - 3], [len, x1]], lenQ: len, q0: line.lenQ });
      line.lenQ += len;
    });
    lines.push(line);
    y0 += line.h;
    from = to + 1;
  }
  const box = document.createElement('div');
  box.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" class="chordgrid" width="${width}" height="${y0}" viewBox="0 0 ${width} ${y0}">${out.join('')}</svg>`;
  return { svg: box.firstChild, lines };
}
