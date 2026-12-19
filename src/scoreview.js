// The sheet music: a MusicXML score (OpenSheetMusicDisplay, loaded only when
// a song has a score) shown as two lines of music, with a cursor, a
// selected-bar highlight, sync-point pins, markers, the loop and chord
// degrees drawn on top.
//
// Reading it works like turning half a page: while you read one line, the
// other shows what comes next; once the cursor moves on to that line, the one
// you've finished is swapped for the line after. Nothing moves where you're
// reading. When the marker loop fits in two lines, those two stay put.
//
// Lines hold a set number of bars (barsPerLine, so 4-bar phrases line up)
// stretched to the full width. OSMD draws a batch of lines at a time (one
// "chunk", much cheaper than a line at a time), and each line is cut out of
// that drawing. A crowded bar (say the first, with its time signature and
// tempo) can get a line of its own.
//
// Positions inside a written bar are quarter notes from its start; the cursor
// is placed between the notes' drawn positions (so it lands on each note when
// it sounds, whatever the spacing).

const LINES_PER_CHUNK = 8;
const KEEP_CHUNKS = 6;

let osmdLib = null;
const loadLib = () => (osmdLib ??= import('opensheetmusicdisplay'));

const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };

export class ScoreView {
  constructor(host, { onTap } = {}) {
    this.host = host;
    this.onTap = onTap;
    this.inner = el('div', 'score-inner');
    this.work = el('div', 'score-work'); // where OSMD draws (out of sight)
    this.cursor = el('div', 'score-cursor hidden');
    this.sel = el('div', 'score-sel hidden');
    this.slots = [0, 1].map(() => {
      const s = { el: el('div', 'score-line'), clip: el('div', 'score-clip'), overlay: el('div', 'score-overlay') };
      s.loop = el('div'); s.marks = el('div'); s.pins = el('div'); s.degs = el('div');
      s.overlay.append(s.loop, s.marks, s.pins, s.degs);
      s.el.append(s.clip, s.overlay);
      s.line = null;
      return s;
    });
    this.inner.append(this.work, this.slots[0].el, this.slots[1].el);
    host.append(this.inner);
    this.osmd = null;
    this.chunks = new Map();
    this._token = 0;
    this._lineH = 0;
    this.layout = { barsPerLine: 4, zoom: 0.9 };

    // a tap on a bar
    let down = null;
    host.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
    host.addEventListener('pointerup', (e) => {
      if (!down) return;
      const moved = Math.abs(e.clientX - down.x) > 8 || Math.abs(e.clientY - down.y) > 8;
      down = null;
      if (moved) return;
      const slot = this.slots.find((s) => s.el.contains(e.target));
      if (!slot?.line) return;
      const r = slot.el.getBoundingClientRect();
      const hit = this._barAtX(slot.line, e.clientX - r.left);
      if (hit) this.onTap?.(hit);
    });
    host.addEventListener('pointercancel', () => (down = null));

    // a new width (turning the phone, resizing the window): lay the lines out again
    this._w = 0;
    new ResizeObserver(() => {
      const w = this.inner.clientWidth;
      if (!this.osmd || !w || Math.abs(w - this._w) < 2) return;
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => this._relayout(), 200);
    }).observe(host);
  }

  // { barsPerLine, zoom }: how many bars on a line, and how big the music is.
  setLayout(layout) {
    if (layout.barsPerLine === this.layout.barsPerLine && layout.zoom === this.layout.zoom) return;
    this.layout = { ...layout };
    if (this.osmd) this._relayout();
  }

  // Load the score. lenQ: each written bar's length in quarter notes.
  // Resolves false when cleared (or loaded again) before it finished.
  async load(xmlText, lenQ) {
    const token = ++this._token;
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
    R.PageTopMargin = 1;
    R.PageBottomMargin = 1;
    R.PageLeftMargin = 1;
    R.PageRightMargin = 1;
    this.osmd = osmd;
    await osmd.load(xmlText);
    if (token !== this._token || osmd !== this.osmd) return false;
    this.lenQ = lenQ;
    const src = osmd.Sheet.SourceMeasures;
    this.count = src.length;
    this.implicit = !!src[0]?.ImplicitMeasure; // (OSMD counts a pickup bar differently)
    this._relayout(0);
    return true;
  }

  get ready() {
    return !!this.osmd && !!this.slots[0].line;
  }

  // ---- lines ----

  // Written bars [a, b] of chunk c. Chunks start on a line boundary (a pickup
  // bar goes with the first).
  _chunkRange(c) {
    const off = this.implicit ? 1 : 0, per = this.layout.barsPerLine * LINES_PER_CHUNK;
    const a = c === 0 ? 0 : off + c * per;
    return [a, Math.min(this.count - 1, off + (c + 1) * per - 1)];
  }
  _chunkOf(m) {
    const off = this.implicit ? 1 : 0, per = this.layout.barsPerLine * LINES_PER_CHUNK;
    return Math.max(0, Math.floor((m - off) / per));
  }

  _chunk(c) {
    if (c < 0 || this._chunkRange(c)[0] > this.count - 1) return null;
    let ch = this.chunks.get(c);
    if (ch) { this.chunks.delete(c); this.chunks.set(c, ch); return ch; } // (most recently used last)
    ch = this._drawChunk(c);
    this.chunks.set(c, ch);
    for (const k of this.chunks.keys()) {
      if (this.chunks.size <= KEEP_CHUNKS) break;
      if (!this.slots.some((s) => s.line?.c === k)) this.chunks.delete(k);
    }
    return ch;
  }

  // Draw chunk c and cut it into lines, measuring everything we draw on top.
  _drawChunk(c) {
    const osmd = this.osmd, R = osmd.EngravingRules;
    const [a, b] = this._chunkRange(c);
    this._w = this.inner.clientWidth;
    this.work.style.width = `${this._w}px`;
    osmd.zoom = this.layout.zoom;
    R.RenderXMeasuresPerLineAkaSystem = this.layout.barsPerLine;
    R.StretchLastSystemLine = b < this.count - 1; // (the piece's last line keeps its natural width)
    R.MinMeasureToDrawIndex = a;
    R.MaxMeasureToDrawIndex = b;
    R.MinMeasureToDrawNumber = this.implicit ? a : a + 1;
    R.MaxMeasureToDrawNumber = this.implicit ? b : b + 1;
    osmd.render();
    const svg = this.work.querySelector('svg');
    const unit = 10 * osmd.zoom;
    const wr = this.work.getBoundingClientRect(), sr = svg.getBoundingClientRect();
    const ox = sr.left - wr.left, oy = sr.top - wr.top;
    const GS = osmd.GraphicSheet;
    const index = new Map();
    GS.MeasureList.forEach((staves, i) => (staves || []).forEach((g) => g && index.set(g, i)));
    const systems = GS.MusicPages[0]?.MusicSystems || [];
    const lines = systems.map((sys, k) => {
      const ps = sys.PositionAndShape, sy = ps.AbsolutePosition.y;
      const y0 = oy + (sy + ps.BorderMarginTop) * unit - 2;
      const bottom = oy + (sy + ps.BorderMarginBottom) * unit;
      const line = { c, k, key: `${c}:${k}`, y0, h: bottom - y0 + 2, geo: new Map(), a: Infinity, b: -Infinity };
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
        line.geo.set(m, this._barGeo(gm, m, ox, unit));
      }
      line.top = isFinite(top) ? top : 0;
      line.bottom = isFinite(bot) ? bot : 40;
      line.pad = 1.5 * unit;
      line.degY = bottom - y0 + 0.4 * unit; // the degree row, under everything in the line
      return line;
    }).filter((l) => l.geo.size);
    if (this._degInfo) this._degrees(lines, systems, index, ox, oy, unit);
    for (const l of lines) this._lineH = Math.max(this._lineH, l.h + this._below(l));
    return { c, svg: svg.cloneNode(true), lines };
  }

  // Bar m's left / right edges and where its notes sit, in px.
  _barGeo(gm, m, ox, unit) {
    const ps = gm.PositionAndShape;
    const x0 = ox + ps.AbsolutePosition.x * unit, x1 = x0 + ps.Size.width * unit;
    const len = this.lenQ?.[m] ?? 4;
    const pts = [], byQ = new Map();
    // a bar holding just a (centred) whole-bar rest: run the cursor evenly
    // from the bar's start instead of jumping to the middle
    const entries = gm.staffEntries || [];
    const lone = entries.length === 1 &&
      entries[0].graphicalVoiceEntries.flatMap((v) => v.notes).every((n) => n.sourceNote.isRest());
    for (const se of lone ? [] : entries) {
      const q = se.relInMeasureTimestamp.RealValue * 4;
      const x = ox + se.PositionAndShape.AbsolutePosition.x * unit;
      if (!byQ.has(q) || x < byQ.get(q)) byQ.set(q, x);
    }
    const start = x0 + (gm.beginInstructionsWidth || 0) * unit;
    if (!byQ.has(0)) pts.push([0, start]);
    for (const [q, x] of [...byQ].sort((p, r) => p[0] - r[0])) if (q < len) pts.push([q, x]);
    pts.push([len, x1]);
    return { x0, x1, pts, lenQ: len };
  }

  // Chord degree labels for each line: under each note, in a row below the
  // line (more than one row where notes sound together).
  _degrees(lines, systems, index, ox, oy, unit) {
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
              const d = info(m, q, pc);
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
    return (line.degStack ? 6 + line.degStack * 12 : 0) + 22;
  }

  _lineOf(m) {
    if (m == null || m < 0 || m >= this.count) return null;
    const ch = this._chunk(this._chunkOf(m));
    return ch?.lines.find((l) => m >= l.a && m <= l.b) || null;
  }
  _next(line) {
    if (!line) return null;
    const ch = this._chunk(line.c);
    return ch.lines[line.k + 1] || this._chunk(line.c + 1)?.lines[0] || null;
  }

  // Lay out again from scratch (new width, bars per line, size or degrees),
  // around what's being read.
  _relayout(m) {
    if (!this.osmd) return;
    this.chunks.clear();
    this._lineH = 0;
    const at = m ?? this._cur?.m ?? this._selM ?? this.slots[0].line?.a ?? 0;
    for (const s of this.slots) s.line = null;
    this._turnTo(at);
  }

  // Show the lines for reading bar m (see the top of the file).
  _turnTo(m) {
    const L = this._lineOf(m);
    if (!L) return;
    const [s0, s1] = this.slots, shown = (line) => this.slots.findIndex((s) => s.line?.key === line?.key);
    const loopLines = this._loopLines();
    if (loopLines && loopLines.some((l) => l.key === L.key)) {
      // the loop fits in two lines and we're in it: keep both in view
      const [p, q] = loopLines.length === 2 ? loopLines : [loopLines[0], this._next(loopLines[0])];
      const ip = shown(p), iq = q ? shown(q) : -1;
      if (ip >= 0 && (!q || iq >= 0)) {
        if (!q) this._place(1 - ip, null);
      } else if (ip >= 0) this._place(1 - ip, q);
      else if (iq >= 0) this._place(1 - iq, p);
      else { this._place(0, p); this._place(1, q); }
    } else {
      const i = shown(L), nx = this._next(L);
      if (i < 0) { this._place(0, L); this._place(1, nx); }
      else if (nx && this.slots[1 - i].line?.key !== nx.key) this._place(1 - i, nx);
    }
    this._sizeSlots();
    // draw the line after these before it's needed
    const last = [s0.line, s1.line].filter(Boolean).sort((x, y) => x.a - y.a).pop();
    clearTimeout(this._prefetch);
    this._prefetch = setTimeout(() => {
      if (!this.osmd || !last) return;
      const ch = this.chunks.get(last.c);
      if (ch && last.k >= ch.lines.length - 2 && !this.chunks.has(last.c + 1)) this._chunk(last.c + 1);
    }, 60);
  }

  _place(i, line) {
    const s = this.slots[i];
    s.line = line;
    s.clip.innerHTML = '';
    if (line) {
      const svg = this.chunks.get(line.c).svg.cloneNode(true);
      svg.style.position = 'absolute';
      svg.style.left = '0';
      svg.style.top = `${-line.y0}px`;
      s.clip.append(svg);
      s.clip.style.height = `${line.h}px`;
    }
    this._paint(s);
  }

  // Both lines the same height (and that height only grows), so the page
  // below doesn't jump about as lines change.
  _sizeSlots() {
    for (const s of this.slots) s.el.style.height = `${this._lineH}px`;
    this.slots[1].el.classList.toggle('hidden', !this.slots[1].line);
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
    return byKey.size ? [...byKey.values()].sort((x, y) => x.a - y.a) : null;
  }

  // ---- what's drawn on top ----

  _paint(s) {
    this._paintLoop(s);
    this._paintDegs(s);
    this._paintMarks(s);
    this._paintPins(s);
    this._showSelected();
    this._placeCursor();
  }

  _x(line, m, q) {
    const g = line?.geo.get(m);
    if (!g) return null;
    const P = g.pts;
    if (q <= P[0][0]) return P[0][1];
    for (let k = 1; k < P.length; k++) {
      if (q <= P[k][0]) {
        const [q0, x0] = P[k - 1], [q1, x1] = P[k];
        return q1 > q0 ? x0 + ((q - q0) / (q1 - q0)) * (x1 - x0) : x1;
      }
    }
    return P[P.length - 1][1];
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
    this._loopSpans = spans;
    for (const s of this.slots) this._paintLoop(s);
  }
  _paintLoop(s) {
    const L = s.line;
    s.loop.innerHTML = !L ? '' : (this._loopSpans || []).map(({ m, q0, q1 }) => {
      const x0 = this._edgeX(L, m, q0), x1 = this._edgeX(L, m, q1);
      const top = L.top - L.pad, h = L.bottom - L.top + 2 * L.pad;
      return x0 != null && x1 > x0 ? `<i class="score-loop" style="left:${x0.toFixed(1)}px;width:${(x1 - x0).toFixed(1)}px;top:${top.toFixed(1)}px;height:${h.toFixed(1)}px"></i>` : '';
    }).join('');
  }

  // Markers: [{ m, q, color, label }] as coloured lines with their number in
  // a row of their own under the degrees (clear of the notes).
  setMarks(marks) {
    this._marks = marks;
    for (const s of this.slots) this._paintMarks(s);
  }
  _paintMarks(s) {
    const L = s.line;
    if (!L) { s.marks.innerHTML = ''; return; }
    const top = L.top - L.pad, tagY = L.degY + (L.degStack ? L.degStack * 12 + 3 : 0), h = tagY - top;
    s.marks.innerHTML = (this._marks || []).map(({ m, q, color, label }) => {
      const x = this._edgeX(L, m, q);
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
    s.degs.innerHTML = !L?.degs ? '' : L.degs.map((d) =>
      `<i class="score-deg" style="left:${d.x.toFixed(1)}px;top:${(L.degY + d.row * 12).toFixed(1)}px">${d.text}</i>`).join('');
  }

  // Small pins over the bars that have a sync point.
  setPins(ms) {
    this._pinMs = ms;
    for (const s of this.slots) this._paintPins(s);
  }
  _paintPins(s) {
    const L = s.line;
    s.pins.innerHTML = !L ? '' : [...new Set(this._pinMs || [])].map((m) => {
      const g = L.geo.get(m);
      return g ? `<i class="score-pin" style="left:${g.x0.toFixed(1)}px;top:${(L.top - 14).toFixed(1)}px"></i>` : '';
    }).join('');
  }

  // Cursor at q quarter notes into written bar m (null hides it); the lines
  // turn to keep it in view.
  setCursor(m, q) {
    this._cur = m == null ? null : { m, q };
    if (m != null && this.osmd) this._turnTo(m);
    this._placeCursor();
  }
  _placeCursor() {
    const s = this._cur && this.slots.find((t) => t.line?.geo.has(this._cur.m));
    const x = s ? this._x(s.line, this._cur.m, this._cur.q) : null;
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
    if (this.slots[0].line?.key !== L.key) this._place(0, L);
    const nx = this._next(L);
    if (this.slots[1].line?.key !== nx?.key) this._place(1, nx);
    this._sizeSlots();
  }

  setSelected(m) {
    if (m === this._selM) return;
    this._selM = m;
    if (m != null && this.osmd) this._turnTo(m);
    this._showSelected();
  }
  _showSelected() {
    const m = this._selM, s = m == null ? null : this.slots.find((t) => t.line?.geo.has(m));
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
    this.osmd?.clear?.();
    this.osmd = null;
    this.work.innerHTML = '';
    this.chunks.clear();
    this._lineH = 0;
    this._cur = null;
    this._selM = null;
    this._loopSpans = this._pinMs = this._marks = null;
    this._loopKey = '';
    this._degInfo = null;
    for (const s of this.slots) { s.line = null; s.clip.innerHTML = ''; this._paint(s); s.el.style.height = ''; }
    this.cursor.classList.add('hidden');
    this.sel.classList.add('hidden');
  }
}
