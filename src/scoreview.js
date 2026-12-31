// The sheet music: a MusicXML score (OpenSheetMusicDisplay, loaded only when
// a song has a score) laid out in lines like a printed part, in a window two
// and a half lines tall that scrolls slowly upwards as the music plays, with
// a cursor, a selected-bar highlight, sync-point pins, markers, the loop and
// chord degrees drawn on top.
//
// The scrolling follows the music: while a line plays it rises one line
// height, so the line you're reading drifts from the middle of the window to
// the top and the next line is fully in view before you get to it. It's
// smoothed, so it never jumps; a loop glides back up to its start. When the
// marker loop fits in two lines, those two hold still while you loop.
//
// Lines hold a set number of bars (barsPerLine, so 4-bar phrases line up)
// stretched to the full width. OSMD draws a batch of lines at a time (one
// "chunk", much cheaper than a line at a time), and each line is cut out of
// that drawing. Bars too crowded for that share out their lines evenly, and the
// next line is in step again (planLines).
// A sheet of nothing but chords is drawn as a grid of even bars instead (chordgrid.js).
//
// Positions inside a written bar are quarter notes from its start; the cursor
// is placed between the notes' drawn positions (so it lands on each note when
// it sounds, whatever the spacing).

import { readGrid, drawGrid } from './chordgrid.js';
import { leadRest, drawLongRest } from './longrest.js';

const GRADES_H = 15; // room for the row of grades (timing)
const ABOVE_H = 17; // room for the row of section marks and times in the recording ("@1:23")
const LINES_PER_CHUNK = 8;
const KEEP_CHUNKS = 6;
const SHOWN_LINES = 2.5;
const SHOWN_GRID_LINES = 3.5; // (lines of a chord grid are lower)
const GLIDE_MS = 160; // how quickly the scrolling catches up (smoothing)
const MANUAL_HOLD_MS = 3000; // after scrolling by hand, how long before following the cursor again

let osmdLib = null;
const loadLib = () => (osmdLib ??= import('opensheetmusicdisplay').then((lib) => { planLines(lib); return lib; }));

// Which bars go on which line. OSMD breaks a line as soon as the bars' least widths
// (generous, with room for their chord symbols) add up to more than it holds, and
// counts on from there, so that one crowded bar puts all the lines after it out of
// step. Here every group of barsPerLine bars starts a new line; a group that doesn't
// fit, also with its bars closer together, is halved (and halved again), and so is one
// whose chord symbols turned out to touch (see _engrave).
const TIGHTEST = 0.7; // how close: a part of OSMD's least width
// widths: each bar's least width; per: bars a line; room(a, n): what a line of bars a … a + n - 1
// has for them; touching: the lines ("a:n") known not to do
export function lineCounts(widths, per, room, pickup = 0, touching = new Set()) {
  const out = [];
  const split = (a, n) => {
    let w = 0;
    for (let i = a; i < a + n; i++) w += widths[i];
    if (n === 1 || (w * TIGHTEST <= room(a, n) && !touching.has(`${a}:${n}`))) { out.push(n); return; }
    const h = Math.ceil(n / 2);
    split(a, h);
    split(a + h, n - h);
  };
  for (let a = 0; a < widths.length;) {
    const n = Math.min(widths.length - a, per + (a ? 0 : pickup));
    split(a, n);
    a += n;
  }
  return out;
}
function planLines(lib) {
  const P = lib.MusicSystemBuilder?.prototype;
  if (!P?.buildMusicSystems || !P.getFullPageSystemWidth) return;
  const build = P.buildMusicSystems, width = P.getFullPageSystemWidth;
  P.buildMusicSystems = function () {
    const R = this.rules, per = R.RenderXMeasuresPerLineAkaSystem;
    if (!R.PlannedLines || !per) return build.call(this); // (another score's: as ever)
    const bars = this.measureList.filter((m) => m?.[0]), W = width.call(this);
    // (beside the notes: the clef, with the time signature on the first line, and the edges of the bars)
    const room = (a, n) => W - 5 - (a ? 0 : 3) - n * 0.6;
    const plan = lineCounts(bars.map((m) => m[0].minimumStaffEntriesWidth || 0), per, room, R.PlannedPickup || 0, R.PlannedLines);
    this._planned = true; // (never break anywhere else)
    Object.defineProperty(R, 'RenderXMeasuresPerLineAkaSystem', { configurable: true, enumerable: true, get: () => plan[this.musicSystems.length - 1] || per });
    try { return build.call(this); } finally {
      Object.defineProperty(R, 'RenderXMeasuresPerLineAkaSystem', { configurable: true, enumerable: true, writable: true, value: per });
    }
  };
  P.getFullPageSystemWidth = function () { // (asked first for where to break, then for the lines themselves)
    const w = this._planned ? Infinity : width.call(this);
    this._planned = false;
    return w;
  };
}

const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };

export class ScoreView {
  constructor(host, { onTap } = {}) {
    this.host = host;
    this.onTap = onTap;
    this.inner = el('div', 'score-inner');
    this.work = el('div', 'score-work'); // where OSMD draws (out of sight)
    this.view = el('div', 'score-view'); // the window the lines scroll through
    this.cursor = el('div', 'score-cursor hidden');
    this.sel = el('div', 'score-sel hidden');
    this.inner.append(this.work, this.view);
    host.append(this.inner);
    this.osmd = null;
    this.chunks = new Map();
    this.slots = new Map(); // line key → { el, clip, overlay, loop, marks, pins, degs, line }
    this._token = 0;
    this._viewH = 0; // the window's height
    this._anchor = null; // the line the scroll position is measured from
    this._y = 0; // scroll position: how far below the window's top the anchor's top is (px)
    this._lastFollow = 0;
    this.layout = { barsPerLine: 4, zoom: 0.9 };

    // a tap on a bar, or a drag (finger or mouse) to scroll the music by hand
    let down = null;
    host.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      down = { x: e.clientX, y: e.clientY, lastY: e.clientY, dragging: false, id: e.pointerId };
    });
    host.addEventListener('pointermove', (e) => {
      if (!down || e.pointerId !== down.id) return;
      if (!down.dragging && Math.abs(e.clientY - down.y) > 8) {
        down.dragging = true;
        down.lastY = e.clientY;
        try { host.setPointerCapture(e.pointerId); } catch {}
        host.classList.add('dragging'); // (the hand, until it is let go)
      }
      if (down.dragging) {
        this.scrollBy(e.clientY - down.lastY);
        down.lastY = e.clientY;
      }
    });
    const drop = () => { down = null; host.classList.remove('dragging'); };
    host.addEventListener('pointerup', (e) => {
      if (!down) return;
      const moved = down.dragging || Math.abs(e.clientX - down.x) > 8 || Math.abs(e.clientY - down.y) > 8;
      drop();
      if (moved) return;
      const s = [...this.slots.values()].find((t) => t.el.contains(e.target));
      if (!s) return;
      const r = s.el.getBoundingClientRect();
      const hit = this._barAtX(s.line, e.clientX - r.left);
      if (hit) this.onTap?.(this._out(hit));
    });
    host.addEventListener('pointercancel', drop);
    // (a finger starts out captured by what it touched, which loses it to the host as the drag
    // begins: only the host losing it ends the drag)
    host.addEventListener('lostpointercapture', (e) => { if (e.target === host) drop(); });
    // the mouse wheel / trackpad
    host.addEventListener('wheel', (e) => {
      if (!this._anchor || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this._viewH : 1;
      if (this.scrollBy(-e.deltaY * k)) e.preventDefault(); // (at either end, the page scrolls instead)
    }, { passive: false });

    // a new width (turning the phone, resizing the window): lay the lines out again
    this._w = 0;
    new ResizeObserver(() => {
      const w = this.inner.clientWidth;
      if (!this.osmd || !w || (Math.abs(w - this._w) < 2 && this._anchor)) return;
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => this._relayout(), 200);
    }).observe(host);
  }

  // { barsPerLine, zoom }: how many bars on a line, and how big the music is.
  setLayout(layout) {
    if (layout.barsPerLine === this.layout.barsPerLine && layout.zoom === this.layout.zoom) return;
    this.layout = { barsPerLine: layout.barsPerLine, zoom: layout.zoom };
    if (this.osmd) this._relayout();
  }

  // Load the score. lenQ: each written bar's length in quarter notes.
  // Resolves false when cleared (or loaded again) before it finished.
  // grid: it has only chords. above: written bar → { mark, time }, drawn over it.
  async load(xmlText, lenQ, { grid = false, above = null } = {}) {
    const token = ++this._token;
    // (a long rest at the start is one bar in here, and as many as it stands for outside)
    const long = leadRest(xmlText);
    this.lead = long?.n || 0;
    this._leadQ = lenQ[0];
    if (long) {
      xmlText = long.text;
      lenQ = [lenQ.slice(0, long.n).reduce((a, b) => a + b, 0), ...lenQ.slice(long.n)];
      above = above && new Map([...above].reverse().map(([m, v]) => [this._in({ m }).m, v]));
    }
    this.above = above?.size ? above : null;
    this.grid = null;
    if (grid) {
      this.work.innerHTML = '';
      this.grid = readGrid(xmlText);
      if (long) this.grid[0].long = long.n;
      this.osmd = {}; // (nothing for it to do)
      this.lenQ = lenQ;
      this.count = this.grid.length;
      this.extra = this.implicit = !!long || (lenQ.length > 1 && lenQ[0] < lenQ[1]);
      this._relayout(0);
      return true;
    }
    const { OpenSheetMusicDisplay } = await loadLib();
    if (token !== this._token) return false;
    this.work.innerHTML = '';
    const osmd = new OpenSheetMusicDisplay(this.work, {
      autoResize: false,
      backend: 'svg',
      drawTitle: false, drawSubtitle: false, drawComposer: false, drawLyricist: false, drawCredits: false,
      drawPartNames: false, drawPartAbbreviations: false,
      drawMeasureNumbers: true,
      autoGenerateMultipleRestMeasuresFromRestMeasures: false, // one drawn bar per written bar
      defaultColorMusic: '#e6e9f0',
      defaultColorLabel: '#e6e9f0',
      pageBackgroundColor: '#00000000',
      disableCursor: true, // we draw our own
    });
    osmd.setLogLevel('error');
    const R = osmd.EngravingRules;
    R.MinSkyBottomDistBetweenSystems = 5; // (room for the row above each line)
    R.PageTopMargin = 4; // (cut off again: see y0)
    R.PageBottomMargin = 1;
    R.PageLeftMargin = 1;
    R.PageRightMargin = 1;
    R.MetronomeMarksDrawn = this.tempoMark !== false; // (a transcription's would sit on its "Swing")
    this.osmd = osmd;
    await osmd.load(xmlText);
    if (token !== this._token || osmd !== this.osmd) return false;
    this.lenQ = lenQ;
    const src = osmd.Sheet.SourceMeasures;
    this.count = src.length;
    this.implicit = !!src[0]?.ImplicitMeasure; // (OSMD counts a pickup bar differently)
    this.extra = this.implicit || !!long; // a bar on the first line besides the usual number
    this._relayout(0);
    return true;
  }

  // A place { m, q, … } in the written bars as one in the drawn bars, and back.
  _in(p) {
    if (!this.lead || p?.m == null) return p;
    return p.m < this.lead ? { ...p, m: 0, q: p.m * this._leadQ + (p.q || 0) } : { ...p, m: p.m - this.lead + 1 };
  }
  _out(p) {
    if (!this.lead || p?.m == null) return p;
    if (p.m) return { ...p, m: p.m + this.lead - 1 };
    const k = Math.min(this.lead - 1, Math.floor((p.q || 0) / this._leadQ + 1e-6));
    return { ...p, m: k, q: (p.q || 0) - k * this._leadQ };
  }

  get ready() {
    return !!this.osmd && !!this._anchor;
  }

  // ---- lines ----

  // Written bars [a, b] of chunk c. Chunks start on a line boundary (a pickup
  // bar goes with the first).
  // (A chord grid also starts a line at each chorus, so that they look the same.)
  _rows() {
    const per = this.layout.barsPerLine;
    if (this.grid.rows?.per === per) return this.grid.rows;
    const rows = [0];
    rows.per = per;
    for (let m = 1, n = this.implicit ? 0 : 1; m < this.count; m++, n++) if (n >= per || /^Chorus \d+/.test(this.grid[m].mark)) { rows.push(m); n = 0; }
    return (this.grid.rows = rows);
  }
  _chunkRange(c) {
    if (this.grid) {
      const rows = this._rows();
      return [rows[c * LINES_PER_CHUNK] ?? this.count, (rows[(c + 1) * LINES_PER_CHUNK] ?? this.count) - 1];
    }
    const off = this.extra ? 1 : 0, per = this.layout.barsPerLine * LINES_PER_CHUNK;
    const a = c === 0 ? 0 : off + c * per;
    return [a, Math.min(this.count - 1, off + (c + 1) * per - 1)];
  }
  _chunkOf(m) {
    if (this.grid) {
      const rows = this._rows();
      let k = rows.length - 1;
      while (k > 0 && rows[k] > m) k--;
      return Math.floor(k / LINES_PER_CHUNK);
    }
    const off = this.extra ? 1 : 0, per = this.layout.barsPerLine * LINES_PER_CHUNK;
    return Math.max(0, Math.floor((m - off) / per));
  }

  _chunk(c) {
    if (c < 0 || this._chunkRange(c)[0] > this.count - 1) return null;
    let ch = this.chunks.get(c);
    if (ch) { this.chunks.delete(c); this.chunks.set(c, ch); return ch; } // (most recently used last)
    ch = this._drawChunk(c);
    if (!ch.svg) return ch; // (not kept: drawn properly once there's room)
    this.chunks.set(c, ch);
    for (const k of this.chunks.keys()) {
      if (this.chunks.size <= KEEP_CHUNKS) break;
      if (![...this.slots.values()].some((s) => s.line.c === k)) this.chunks.delete(k);
    }
    return ch;
  }

  // Draw chunk c and cut it into lines, measuring everything we draw on top.
  _drawChunk(c) {
    const osmd = this.osmd, R = osmd.EngravingRules;
    const [a, b] = this._chunkRange(c);
    this._w = this.inner.clientWidth;
    if (this.grid) {
      if (!this._w) return { c, svg: null, lines: [] };
      const { svg, lines } = drawGrid(this.grid, this.lenQ, { a, b, per: this.layout.barsPerLine, width: this._w, zoom: this.layout.zoom, c, first: this.implicit ? 1 : 0, rows: this._rows() });
      this._finish(lines, SHOWN_GRID_LINES);
      return { c, svg, lines };
    }
    this.work.style.width = `${this._w}px`;
    osmd.zoom = this.layout.zoom;
    R.RenderXMeasuresPerLineAkaSystem = this.layout.barsPerLine;
    R.PlannedPickup = this.extra && a === 0 ? 1 : 0;
    R.StretchLastSystemLine = b < this.count - 1; // (the piece's last line keeps its natural width)
    R.MinMeasureToDrawIndex = a;
    R.MaxMeasureToDrawIndex = b;
    R.MinMeasureToDrawNumber = this.implicit ? a : a + 1;
    R.MaxMeasureToDrawNumber = this.implicit ? b : b + 1;
    // (not laid out yet: nothing to draw; a width arriving lays it out again)
    if (!this._w) return { c, svg: null, lines: [] };
    this._engrave();
    const svg = this.work.querySelector('svg');
    if (!svg) return { c, svg: null, lines: [] };
    const unit = 10 * osmd.zoom;
    const wr = this.work.getBoundingClientRect(), sr = svg.getBoundingClientRect();
    const ox = sr.left - wr.left, oy = sr.top - wr.top;
    const GS = osmd.GraphicSheet;
    const index = new Map();
    GS.MeasureList.forEach((staves, i) => (staves || []).forEach((g) => g && index.set(g, i)));
    const systems = GS.MusicPages[0]?.MusicSystems || [];
    const lines = systems.map((sys, k) => {
      const ps = sys.PositionAndShape, sy = ps.AbsolutePosition.y;
      let y0 = oy + (sy + ps.BorderMarginTop) * unit - 2;
      if (this.above && sys.GraphicalMeasures.some((col) => this.above.has(index.get((col || []).find(Boolean))))) y0 -= ABOVE_H;
      const long = this.lead && a === 0 && k === 0 && GS.MeasureList[0]?.find(Boolean);
      if (long) {
        const at = long.PositionAndShape, x = at.AbsolutePosition.x * unit, y = at.AbsolutePosition.y * unit;
        drawLongRest(svg, { x0: x + (long.beginInstructionsWidth || 0) * unit, x1: x + at.Size.width * unit, y, sp: unit, n: this.lead, color: '#e6e9f0' });
        y0 = Math.min(y0, oy + y - 3 * unit); // (room for its number)
      }
      const bottom = oy + (sy + ps.BorderMarginBottom) * unit;
      const line = { c, k, key: `${c}:${k}`, y0, h: bottom - y0 + 2, geo: new Map(), a: Infinity, b: -Infinity, lenQ: 0 };
      // the staves (top line of the first to bottom line of the last): what
      // the cursor, the loop shading and the picked bar cover
      let top = Infinity, bot = -Infinity;
      for (const st of sys.StaffLines || []) {
        const y = oy + st.PositionAndShape.AbsolutePosition.y * unit - y0;
        top = Math.min(top, y);
        bot = Math.max(bot, y + 4 * unit);
      }
      for (const col of sys.GraphicalMeasures) {
        const gms = (col || []).filter(Boolean), gm = gms[0];
        const m = index.get(gm);
        if (gm == null || m == null) continue;
        line.a = Math.min(line.a, m);
        line.b = Math.max(line.b, m);
        const g = this._barGeo(gm, m, ox, unit);
        g.q0 = line.lenQ; // (where the bar starts in the line, in quarter notes)
        line.lenQ += g.lenQ;
        line.geo.set(m, g);
      }
      line.top = isFinite(top) ? top : 0;
      line.bottom = isFinite(bot) ? bot : 40;
      line.pad = 1.5 * unit;
      line.degY = bottom - y0 + 0.4 * unit; // the degree row, under everything in the line
      return line;
    }).filter((l) => l.geo.size);
    if (this._degInfo) this._degrees(lines, systems, index, ox, unit);
    this._finish(lines, SHOWN_LINES);
    return { c, svg: svg.cloneNode(true), lines };
  }
  // Draw the chunk, again while there are lines whose chord symbols touch. (Only those:
  // a tempo mark and "Swing" over the same note touch however few bars are on the line.)
  _engrave() {
    const osmd = this.osmd, touching = (osmd.EngravingRules.PlannedLines = new Set());
    for (let again = 0; again < 4; again++) {
      osmd.render();
      const svg = this.work.querySelector('svg'), GS = osmd.GraphicSheet, unit = 10 * osmd.zoom, had = touching.size;
      if (!svg) return;
      const top = svg.getBoundingClientRect().top;
      const words = [...svg.querySelectorAll('text')].map((t) => { const { left, right, top, bottom, width } = t.getBoundingClientRect(); return { left, right, top, bottom, width, text: t.textContent }; }).filter((r) => r.width > 0).sort((p, q) => p.left - q.left);
      let first = 0;
      for (const sys of GS.MusicPages[0]?.MusicSystems || []) {
        const ps = sys.PositionAndShape, y0 = top + (ps.AbsolutePosition.y + ps.BorderMarginTop) * unit, y1 = top + (ps.AbsolutePosition.y + ps.BorderMarginBottom) * unit;
        const chords = new Set(sys.GraphicalMeasures.flat().flatMap((m) => m?.staffEntries || []).flatMap((e) => e.graphicalChordContainers || []).map((h) => h.GraphicalLabel?.Label?.text));
        const n = sys.GraphicalMeasures.length, here = words.filter((r) => chords.has(r.text) && (r.top + r.bottom) / 2 > y0 && (r.top + r.bottom) / 2 < y1);
        const hit = here.some((p, i) => here.slice(i + 1).some((q) => q.left < p.right - 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 4));
        if (hit && n > 1) touching.add(`${first}:${n}`);
        first += n;
      }
      if (touching.size === had) return;
    }
  }
  _finish(lines, shown) {
    for (const l of lines) l.H = Math.ceil(l.h + this._below(l) + 4); // (its own height, with what's under it)
    // the window: two and a half typical lines (set once per layout, from the first lines drawn)
    if (!this._viewH && lines.length) {
      const hs = lines.map((l) => l.H).sort((x, y) => x - y);
      this._viewH = Math.round(shown * hs[Math.floor(hs.length / 2)]);
    }
  }

  // Bar m's left / right edges and where its notes sit, in px. pts: the middle of
  // each note's head; lx: just left of the note (and its accidental), where a line
  // that stands for that moment goes.
  _barGeo(gm, m, ox, unit) {
    const ps = gm.PositionAndShape;
    const x0 = ox + ps.AbsolutePosition.x * unit, x1 = x0 + ps.Size.width * unit;
    const len = this.lenQ?.[m] ?? 4;
    const pts = [], byQ = new Map(), left = new Map(), z = this.osmd.zoom;
    // a bar holding just a (centred) whole-bar rest: run the cursor evenly
    // from the bar's start instead of jumping to the middle
    const entries = gm.staffEntries || [];
    const lone = entries.length === 1 &&
      entries[0].graphicalVoiceEntries.flatMap((v) => v.notes).every((n) => n.sourceNote.isRest());
    for (const se of lone ? [] : entries) {
      const q = se.relInMeasureTimestamp.RealValue * 4;
      const x = ox + se.PositionAndShape.AbsolutePosition.x * unit;
      if (!byQ.has(q) || x < byQ.get(q)) byQ.set(q, x);
      for (const { vfStaveNote: v } of se.graphicalVoiceEntries || []) {
        const l = v ? ox + (v.getAbsoluteX() - (v.getMetrics().modLeftPx || 0)) * z - 3 : NaN;
        if (l < x && !(l >= left.get(q))) left.set(q, l);
      }
    }
    const start = x0 + (gm.beginInstructionsWidth || 0) * unit;
    if (!byQ.has(0)) pts.push([0, start]);
    for (const [q, x] of [...byQ].sort((p, r) => p[0] - r[0])) if (q < len) pts.push([q, x]);
    pts.push([len, x1]);
    const lx = pts.map(([q, x], k) => [q, k === pts.length - 1 ? x : Math.max(k ? pts[k - 1][1] : x0 + 1, left.get(q) ?? x)]);
    return { x0, x1, pts, lx, lenQ: len };
  }

  // Chord degree labels for each line: under each note, in a row below the
  // line (more than one row where notes sound together).
  _degrees(lines, systems, index, ox, unit) {
    const info = this._degInfo, tieText = new Map();
    for (const line of lines) {
      const sys = systems[line.k];
      const items = [];
      let stack = 1;
      for (const col of sys.GraphicalMeasures) {
        const gm = col?.[0]; // the top staff
        const m = index.get(gm);
        if (gm == null || m == null) continue;
        for (const se of gm.staffEntries || []) {
          const q = se.relInMeasureTimestamp.RealValue * 4;
          const labels = [];
          for (const gve of se.graphicalVoiceEntries || []) {
            for (const gn of gve.notes) {
              const n = gn.sourceNote;
              if (!n || n.isRest() || !n.Pitch) continue;
              const ht = n.Pitch.getHalfTone(), pc = ((ht % 12) + 12) % 12;
              const d = info(this._out({ m }).m, q, pc);
              if (!d) continue;
              // a tied-over note: only labelled again if the chord changed under it
              const tie = n.NoteTie, cont = tie && tie.StartNote !== n;
              if (cont && tieText.get(tie) === d.text) continue;
              if (tie) tieText.set(tie, d.text);
              const ps = gn.PositionAndShape;
              const x = ox + (ps.AbsolutePosition.x + (ps.BorderLeft + ps.BorderRight) / 2) * unit;
              labels.push({ text: d.text, x, ht });
            }
          }
          labels.sort((p, r) => r.ht - p.ht); // top note first
          stack = Math.max(stack, labels.length);
          labels.forEach((l, k) => items.push({ text: l.text, x: l.x, row: k }));
        }
      }
      line.degs = items;
      line.degStack = items.length ? stack : 0;
    }
  }

  // Room under a line for its degree rows and the marker tags.
  _below(line) {
    return (line.degStack ? 6 + line.degStack * 12 : 0) + (this._grades ? GRADES_H : 0) + 22;
  }

  _lineOf(m) {
    if (m == null || m < 0 || m >= this.count) return null;
    const ch = this._chunk(this._chunkOf(m));
    return ch?.lines.find((l) => m >= l.a && m <= l.b) || null;
  }
  _next(line) {
    if (!line) return null;
    const ch = this._chunk(line.c);
    return ch?.lines[line.k + 1] || this._chunk(line.c + 1)?.lines[0] || null;
  }
  _prev(line) {
    if (!line) return null;
    if (line.k > 0) return this._chunk(line.c)?.lines[line.k - 1] || null;
    const ch = this._chunk(line.c - 1);
    return ch ? ch.lines[ch.lines.length - 1] : null;
  }
  // The line j lines after (or before, j < 0) line L.
  _step(L, j) {
    let l = L;
    for (let i = 0; l && i < Math.abs(j); i++) l = j > 0 ? this._next(l) : this._prev(l);
    return l;
  }
  // How far (px) line b's top is below line a's top (searching a few lines
  // each way), or null.
  _gap(a, b, max = 8) {
    if (!a || !b) return null;
    if (a.key === b.key) return 0;
    let f = a, r = a, df = 0, dr = 0;
    for (let i = 1; i <= max; i++) {
      if (f) { df += f.H; f = this._next(f); if (f?.key === b.key) return df; }
      if (r) { r = this._prev(r); if (r) { dr -= r.H; if (r.key === b.key) return dr; } }
    }
    return null;
  }
  // How many lines on from a to b (searching a few each way), or null.
  _dist(a, b, max = 8) {
    if (!a || !b) return null;
    if (a.key === b.key) return 0;
    let f = a, r = a;
    for (let i = 1; i <= max; i++) {
      f = f && this._next(f);
      if (f?.key === b.key) return i;
      r = r && this._prev(r);
      if (r?.key === b.key) return -i;
    }
    return null;
  }

  // Lay out again from scratch (new width, bars per line, size or degrees),
  // around what's being read.
  _relayout(m) {
    if (!this.osmd) return;
    const at = m ?? this._cur?.m ?? this._selM ?? this._anchor?.a ?? 0;
    this._still();
    for (const s of this.slots.values()) s.el.remove();
    this.slots.clear();
    this.chunks.clear();
    this._viewH = 0;
    this._anchor = null;
    this._focus(at, true);
  }

  // ---- scrolling ----

  // Bring bar m's line into view (straight there when snap).
  _focus(m, snap) {
    const L = this._lineOf(m);
    if (!L) return;
    const target = this._target(L, 0);
    this._scrollTo(target.anchor, target.y, snap);
  }

  // Where the window should be for reading line L at fraction f of it:
  // { anchor, y } — y is how far below the window's top the anchor line's
  // top sits. While a line plays it rises from just under the line before it
  // to the top, so the next line comes fully into view before it's needed.
  _target(L, f) {
    const loop = this._loopLines();
    if (loop && loop.some((l) => l.key === L.key)) {
      // the loop's lines, held still (a little room above them if it fits)
      const room = this._viewH - loop.reduce((n, l) => n + l.H, 0);
      return { anchor: loop[0], y: Math.max(0, Math.min(0.1 * this._viewH, room)) };
    }
    const hp = this._prev(L)?.H ?? 0; // (the first line starts at the top)
    return { anchor: L, y: (1 - Math.min(Math.max(f, 0), 1)) * hp };
  }

  _still() { // (stop a glide under way)
    cancelAnimationFrame(this._gliding);
    clearTimeout(this._settle);
  }
  _scrollTo(anchor, y, snap) {
    this._still();
    if (!snap && this._anchor && anchor.key !== this._anchor.key) {
      const d = this._gap(this._anchor, anchor);
      if (d == null) snap = true;
      else this._y += d; // (same place on screen, measured from the new anchor)
    }
    this._anchor = anchor;
    const t = performance.now(), dt = t - this._lastFollow;
    this._lastFollow = t;
    if (snap || dt > 250) this._y = y;
    else this._y += (y - this._y) * (1 - Math.exp(-dt / GLIDE_MS));
    this._render();
  }
  // Glide all the way there, also when nothing is playing (playing, the next
  // frame's setCursor takes over; scrolling by hand stops it).
  _glideTo(anchor, y) {
    this._lastFollow = performance.now(); // (glide from here, don't snap)
    this._scrollTo(anchor, y, false);
    const step = () => {
      this._scrollTo(anchor, y, Math.abs(y - this._y) < 0.5);
      if (this._y !== y) this._gliding = requestAnimationFrame(step);
    };
    if (this._y !== y) this._gliding = requestAnimationFrame(step);
  }

  // Scroll by hand (dy px: positive moves the music down, to earlier
  // lines). While playing, following the cursor waits a few seconds, then
  // glides back.
  // Returns whether it moved.
  scrollBy(dy) {
    if (!this._anchor || !dy) return false;
    const before = `${this._anchor.key}:${this._y}`;
    this._y += dy;
    // measure from a line that's in view
    let A = this._anchor;
    for (let i = 0; i < 50; i++) {
      const p = this._y > 0 ? this._prev(A) : null;
      if (p) { A = p; this._y -= p.H; continue; }
      const n = this._y + A.H < 0 ? this._next(A) : null;
      if (n) { this._y += A.H; A = n; continue; }
      break;
    }
    this._anchor = A;
    // not past the first line's top, nor the last line's bottom
    if (!this._prev(A) && this._y > 0) this._y = 0;
    if (!this._next(A)) this._y = Math.max(this._y, Math.min(0, this._viewH - A.H));
    if (`${A.key}:${this._y}` === before) return false;
    this._still();
    this._manualUntil = performance.now() + MANUAL_HOLD_MS;
    this._render();
    return true;
  }

  // Put the lines in the window where the scroll position says.
  _render() {
    const A = this._anchor, VH = this._viewH;
    if (!A || !VH) return;
    this.view.style.height = `${VH}px`;
    const want = new Map();
    want.set(A.key, { line: A, y: this._y });
    for (let l = this._prev(A), y = this._y, i = 0; l && y > 0 && i < 6; l = this._prev(l), i++) {
      y -= l.H;
      want.set(l.key, { line: l, y });
    }
    for (let l = this._next(A), y = this._y + A.H, i = 0; l && y < VH && i < 6; l = this._next(l), i++) {
      want.set(l.key, { line: l, y });
      y += l.H;
    }
    for (const [key, s] of this.slots) if (!want.has(key)) { s.el.remove(); this.slots.delete(key); }
    for (const [key, { line, y }] of want) {
      let s = this.slots.get(key);
      if (!s) { s = this._slot(line); this.slots.set(key, s); }
      s.el.style.transform = `translateY(${y.toFixed(1)}px)`;
    }
    this._placeCursor();
    this._showSelected();
    // draw the next stretch before it's needed
    const ahead = this._chunkOf(A.b) + 1;
    if (A.k >= (this.chunks.get(A.c)?.lines.length ?? 99) - 4 && !this.chunks.has(ahead) && !this._prefetch) {
      this._prefetch = setTimeout(() => { this._prefetch = 0; if (this.osmd) this._chunk(ahead); }, 30);
    }
  }

  _slot(line) {
    const s = { el: el('div', 'score-line'), clip: el('div', 'score-clip'), overlay: el('div', 'score-overlay'), line };
    s.loop = el('div'); s.marks = el('div'); s.pins = el('div'); s.degs = el('div'); s.grades = el('div');
    for (const [m, g] of line.geo) {
      const up = this.above?.get(m);
      if (!up) continue;
      const t = el('div', 'score-above');
      for (const what of ['mark', 'time']) if (up[what]) { const e = el('span', `score-${what}text`); e.textContent = up[what]; t.append(e); }
      t.style.left = `${g.x0.toFixed(1)}px`;
      s.overlay.append(t);
    }
    s.overlay.append(s.loop, s.marks, s.pins, s.degs, s.grades);
    s.el.append(s.clip, s.overlay);
    s.el.style.height = `${line.H}px`;
    s.el.dataset.bars = `${this._out({ m: line.a }).m + 1}-${this._out({ m: line.b, q: Infinity }).m + 1}`; // (written bars, numbered from 1)
    const svg = this.chunks.get(line.c).svg.cloneNode(true);
    svg.style.position = 'absolute';
    svg.style.left = '0';
    svg.style.top = `${-line.y0}px`;
    s.clip.append(svg);
    s.clip.style.height = `${line.h}px`;
    this.view.append(s.el);
    this._paintLoop(s);
    this._paintDegs(s);
    this._paintGrades(s);
    this._paintMarks(s);
    this._paintPins(s);
    return s;
  }

  // The lines the marker loop covers, if it fits in two (top first).
  _loopLines() {
    const spans = this._loopSpans;
    if (!spans?.length) return null;
    const byKey = new Map();
    for (const { m } of spans) {
      const l = this._lineOf(m);
      if (l) byKey.set(l.key, l);
      if (byKey.size > 2) return null;
    }
    if (!byKey.size) return null;
    const ls = [...byKey.values()].sort((x, y) => x.a - y.a);
    return ls.length === 1 || this._dist(ls[0], ls[1], 1) === 1 ? ls : null; // (two lines must be neighbours)
  }

  // ---- what's drawn on top ----

  _x(line, m, q, pts = 'pts') {
    const g = line?.geo.get(m);
    if (!g) return null;
    const P = g[pts];
    if (q <= P[0][0]) return P[0][1];
    for (let k = 1; k < P.length; k++) {
      if (q <= P[k][0]) {
        const [q0, x0] = P[k - 1], [q1, x1] = P[k];
        return q1 > q0 ? x0 + ((q - q0) / (q1 - q0)) * (x1 - x0) : x1;
      }
    }
    return P[P.length - 1][1];
  }
  // where a line for q quarter notes into bar m goes: just left of the note there
  _lineX(line, m, q) {
    return this._x(line, m, q, 'lx');
  }
  // x of q quarter notes into bar m, a bar's very start / end at its edges
  _edgeX(line, m, q) {
    const g = line?.geo.get(m);
    if (!g) return null;
    if (q <= 1e-6) return g.x0;
    if (q >= g.lenQ - 1e-6) return g.x1;
    return this._x(line, m, q);
  }

  // The bar under x (px in a line), and the position in it.
  _barAtX(line, x) {
    for (const [m, g] of line.geo) {
      if (x < g.x0 || x > g.x1) continue;
      const P = g.pts;
      let q = 0;
      for (let k = 1; k < P.length; k++) {
        if (x <= P[k][1]) {
          const [q0, x0] = P[k - 1], [q1, x1] = P[k];
          q = x1 > x0 ? q0 + ((x - x0) / (x1 - x0)) * (q1 - q0) : q0;
          break;
        }
        q = P[k][0];
      }
      return { m, q: Math.max(0, Math.min(g.lenQ, q)) };
    }
    return null;
  }

  // Shade the loop: spans [{ m, q0, q1 }] of written bars (a loop over a
  // repeat can cover bars that aren't side by side).
  setLoop(spans) {
    const key = JSON.stringify(spans);
    if (key === this._loopKey) return;
    this._loopKey = key;
    this._loopSpans = this.lead ? spans?.map(({ m, q0, q1 }) => { const p = this._in({ m, q: q0 }); return { m: p.m, q0: p.q, q1: p.q + q1 - q0 }; }) : spans;
    for (const s of this.slots.values()) this._paintLoop(s);
  }
  _paintLoop(s) {
    const L = s.line;
    s.loop.innerHTML = (this._loopSpans || []).map(({ m, q0, q1 }, k) => {
      const x0 = k ? this._edgeX(L, m, q0) : this._lineX(L, m, q0), // (the loop begins where its marker is)
        x1 = this._edgeX(L, m, q1);
      const top = L.top - L.pad, h = L.bottom - L.top + 2 * L.pad;
      return x0 != null && x1 > x0 ? `<i class="score-loop" style="left:${x0.toFixed(1)}px;width:${(x1 - x0).toFixed(1)}px;top:${top.toFixed(1)}px;height:${h.toFixed(1)}px"></i>` : '';
    }).join('');
  }

  // Markers: [{ m, q, color, label }] as coloured lines with their number in
  // a row of their own under the degrees (clear of the notes).
  setMarks(marks) {
    this._marks = marks?.map((p) => this._in(p));
    for (const s of this.slots.values()) this._paintMarks(s);
  }
  _paintMarks(s) {
    const L = s.line;
    const top = L.top - L.pad, tagY = L.degY + (L.degStack ? L.degStack * 12 + 3 : 0) + (this._grades ? GRADES_H : 0), h = tagY - top;
    s.marks.innerHTML = (this._marks || []).map(({ m, q, color, label }) => {
      const x = this._lineX(L, m, q);
      return x == null ? '' : `<i class="score-mark" style="left:${x.toFixed(1)}px;top:${top.toFixed(1)}px;height:${h.toFixed(1)}px;--c:${color}"><b style="top:${h.toFixed(1)}px">${label}</b></i>`;
    }).join('');
  }

  // Chord degrees: info(m, q, pc) → { text } or null (no chord there); null
  // instead of a function hides them. (They're measured as the music is
  // drawn, so the lines are drawn again.)
  setDegrees(info) {
    const had = !!this._degInfo;
    this._degInfo = info;
    if (this.osmd && (had || info)) this._relayout();
  }
  _paintDegs(s) {
    const L = s.line;
    s.degs.innerHTML = !L.degs ? '' : L.degs.map((d) =>
      `<i class="score-deg" style="left:${d.x.toFixed(1)}px;top:${(L.degY + d.row * 12).toFixed(1)}px">${d.text}</i>`).join('');
  }

  // Grades for a recorded take: [{ m, q, rows: [{ text, cls }] }], a small
  // stack under each note (below the degrees); null takes them away.
  setGrades(tags) {
    const had = !!this._grades;
    this._grades = tags && tags.map((p) => this._in(p));
    if (!this.osmd) return;
    if (had !== !!tags) this._relayout(); // (the lines need more or less room)
    else for (const s of this.slots.values()) this._paintGrades(s);
  }
  _paintGrades(s) {
    const L = s.line, y = L.degY + (L.degStack ? L.degStack * 12 + 3 : 0);
    s.grades.innerHTML = (this._grades || []).map(({ m, q, rows }) => {
      const x = this._x(L, m, q);
      return x == null ? '' : rows.map((r, k) => `<i class="score-grade ${r.cls}" style="left:${x.toFixed(1)}px;top:${(y + k * 13).toFixed(1)}px">${r.text}</i>`).join('');
    }).join('');
  }

  // Small pins over the bars that have a sync point.
  setPins(ms) {
    this._pinMs = ms?.map((m) => this._in({ m }).m);
    for (const s of this.slots.values()) this._paintPins(s);
  }
  _paintPins(s) {
    const L = s.line;
    s.pins.innerHTML = [...new Set(this._pinMs || [])].map((m) => {
      const g = L.geo.get(m);
      return g ? `<i class="score-pin" style="left:${g.x0.toFixed(1)}px;top:${(L.top - 14).toFixed(1)}px"></i>` : '';
    }).join('');
  }

  // Cursor at q quarter notes into written bar m (null hides it); the window
  // scrolls with it. jump: a new place was picked (a tap, a marker …), so go
  // there even if the music was just scrolled by hand.
  setCursor(m, q, jump = false) {
    if (jump) this._manualUntil = 0;
    if (this.lead) ({ m, q } = this._in({ m, q }));
    this._cur = m == null ? null : { m, q };
    const L = m == null || !this.osmd ? null : this._lineOf(m);
    if (L) {
      const g = L.geo.get(m);
      const f = L.lenQ ? (g.q0 + Math.min(Math.max(q, 0), g.lenQ)) / L.lenQ : 0;
      const now = performance.now();
      if (now < (this._manualUntil || 0)) {
        // (scrolled by hand just now: leave it there; afterwards glide back)
        this._lastFollow = now;
        this._placeCursor();
        return;
      }
      const t = this._target(L, f);
      if (jump) this._glideTo(t.anchor, t.y);
      else {
        this._scrollTo(t.anchor, t.y, false);
        if (this._y !== t.y) this._settle = setTimeout(() => this._glideTo(t.anchor, t.y), 100); // (paused on the way: get there)
      }
    } else this._placeCursor();
  }
  _placeCursor() {
    const s = this._cur && [...this.slots.values()].find((t) => t.line.geo.has(this._cur.m));
    const x = s ? this._lineX(s.line, this._cur.m, this._cur.q) : null;
    if (x == null) { this.cursor.classList.add('hidden'); return; }
    const L = s.line;
    if (this.cursor.parentNode !== s.overlay) s.overlay.append(this.cursor);
    this.cursor.classList.remove('hidden');
    this.cursor.style.top = `${L.top - L.pad}px`;
    this.cursor.style.height = `${L.bottom - L.top + 2 * L.pad}px`;
    this.cursor.style.transform = `translateX(${x.toFixed(1)}px)`;
  }

  // Back to the first bar.
  showStart() {
    if (!this.osmd) return;
    const L = this._lineOf(0);
    if (!L) return;
    if (this._anchor?.key === L.key && Math.abs(this._y) < 0.5) return;
    this._scrollTo(L, 0, true);
  }

  // The last bar.
  showEnd() {
    if (this.osmd) this._focus(this.count - 1, true);
  }

  setSelected(m) {
    m = this._in({ m }).m;
    if (m === this._selM) return;
    this._selM = m;
    // (bring its line into view if it isn't)
    if (m != null && this.osmd && ![...this.slots.values()].some((s) => s.line.geo.has(m))) this._focus(m, true);
    this._showSelected();
  }
  _showSelected() {
    const m = this._selM, s = m == null ? null : [...this.slots.values()].find((t) => t.line.geo.has(m));
    this.sel.classList.toggle('hidden', !s);
    if (!s) return;
    const L = s.line, g = L.geo.get(m);
    if (this.sel.parentNode !== s.overlay) s.overlay.prepend(this.sel);
    this.sel.style.left = `${g.x0}px`;
    this.sel.style.width = `${g.x1 - g.x0}px`;
    this.sel.style.top = `${L.top - L.pad}px`;
    this.sel.style.height = `${L.bottom - L.top + 2 * L.pad}px`;
  }

  clear() {
    this._token = (this._token || 0) + 1; // (a load still running gives up)
    clearTimeout(this._prefetch);
    this._still();
    this._prefetch = 0;
    this.osmd?.clear?.();
    this.osmd = null;
    this.work.innerHTML = '';
    for (const s of this.slots.values()) s.el.remove();
    this.slots.clear();
    this.chunks.clear();
    this._viewH = 0;
    this._anchor = null;
    this._y = 0;
    this._cur = null;
    this._selM = null;
    this._loopSpans = this._pinMs = this._marks = null;
    this._loopKey = '';
    this.lead = 0;
    this._degInfo = null;
    this._grades = null;
    this.view.style.height = '';
    this.cursor.classList.add('hidden');
    this.sel.classList.add('hidden');
  }
}
