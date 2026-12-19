// The sheet music: a MusicXML score drawn on one long horizontal line
// (OpenSheetMusicDisplay, loaded only when a song has a score), with a cursor,
// a selected-bar highlight, sync-point pins, markers, the loop and chord
// degrees drawn on top.
//
// While the music plays the line scrolls continuously under a cursor that
// stays about a quarter of the way in, so your eyes stay put and the notes
// come to you. The scrolling runs evenly through each bar (busy bars are
// drawn wider, so they pass a little faster) and is smoothed, so it never
// jumps; a loop glides back to its start. When the marker loop fits on
// screen, the music holds still while you loop. Scrolling by hand pauses the
// following for a few seconds.
//
// Positions inside a written bar are quarter notes from its start; the cursor
// is placed between the notes' drawn positions (so it lands on each note when
// it sounds, whatever the spacing).
//
// Only a window of bars is drawn (a long piece takes seconds to draw whole on
// a phone): WINDOW bars from a little behind the cursor, redrawn further on
// when fewer than AHEAD bars are left after it (or it jumps out), with the
// cursor's bar kept at the same spot on screen.

const WINDOW = 32, AHEAD = 8, BEHIND = 3;
const SPOT = 0.2; // where the cursor aims to sit, as a share of the width (it trails a little)
const GLIDE_MS = 140; // how quickly the scrolling catches up (smoothing)

let osmdLib = null;
const loadLib = () => (osmdLib ??= import('opensheetmusicdisplay'));

export class ScoreView {
  constructor(host, { onTap } = {}) {
    this.host = host; // scrolls horizontally
    this.onTap = onTap;
    this.inner = document.createElement('div');
    this.inner.className = 'score-inner';
    this.sheet = document.createElement('div');
    this.sheet.className = 'score-sheet';
    this.overlay = document.createElement('div');
    this.overlay.className = 'score-overlay';
    this.cursor = document.createElement('div');
    this.cursor.className = 'score-cursor hidden';
    this.sel = document.createElement('div');
    this.sel.className = 'score-sel hidden';
    this.pins = document.createElement('div');
    this.loopEls = document.createElement('div');
    this.degEls = document.createElement('div');
    this.markEls = document.createElement('div');
    this.overlay.append(this.loopEls, this.sel, this.markEls, this.pins, this.degEls, this.cursor);
    this.inner.append(this.sheet, this.overlay);
    host.append(this.inner);
    this.osmd = null;
    this.geo = []; // per written bar: { x0, x1, pts: [[q, x]], lenQ } in px
    this.top = 0;
    this.bottom = 0;
    this._userScrollAt = 0;
    this._token = 0;
    this._ourScroll = false;
    this._scrollX = null; // where the smoothed scrolling is (px)
    this._lastFollow = 0;
    this.layout = { zoom: 0.9 };

    host.addEventListener('scroll', () => {
      if (this._ourScroll) { this._ourScroll = false; return; }
      this._userScrollAt = Date.now();
      this._scrollX = null; // (picks up from wherever you left it)
      // scrolled by hand to an end of the drawn bars: draw the next / previous stretch
      clearTimeout(this._edgeTimer);
      this._edgeTimer = setTimeout(() => this._scrolledToEdge(), 150);
    }, { passive: true });
    // a tap (not a scroll) on a bar
    let down = null;
    host.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, s: host.scrollLeft }; });
    host.addEventListener('pointerup', (e) => {
      if (!down) return;
      const moved = Math.abs(e.clientX - down.x) > 8 || Math.abs(e.clientY - down.y) > 8 || Math.abs(host.scrollLeft - down.s) > 4;
      down = null;
      if (moved) return;
      const r = this.inner.getBoundingClientRect();
      const hit = this.barAtX(e.clientX - r.left);
      if (hit) this.onTap?.(hit);
    });
    host.addEventListener('pointercancel', () => (down = null));
  }

  // { zoom }: how big the music is.
  setLayout(layout) {
    if (layout.zoom === this.layout.zoom) return;
    this.layout = { ...layout };
    if (!this._win) return;
    this.osmd.zoom = this.layout.zoom;
    this._maxH = 0;
    this.sheet.style.minHeight = '';
    const m = this._cur?.m ?? this._selM ?? this._win[0] + BEHIND;
    this._drawWindow(m - BEHIND);
    this._scrollX = null;
    if (this._cur) this._follow(true);
    else if (this.geo[m]) this._scrollTo(this.geo[m].x0 - this.host.clientWidth * SPOT);
  }

  // Draw the score. lenQ: each written bar's length in quarter notes.
  // Resolves false when cleared (or loaded again) before it finished.
  async load(xmlText, lenQ) {
    const token = ++this._token;
    const { OpenSheetMusicDisplay } = await loadLib();
    if (token !== this._token) return false;
    this.sheet.innerHTML = '';
    this.osmd = new OpenSheetMusicDisplay(this.sheet, {
      autoResize: false,
      backend: 'svg',
      renderSingleHorizontalStaffline: true,
      drawTitle: false, drawSubtitle: false, drawComposer: false, drawLyricist: false, drawCredits: false,
      drawPartNames: false, drawPartAbbreviations: false,
      drawMeasureNumbers: true,
      autoGenerateMultipleRestMeasuresFromRestMeasures: false, // one drawn bar per written bar
      defaultColorMusic: '#e6e9f0',
      defaultColorLabel: '#e6e9f0',
      pageBackgroundColor: '#00000000',
      disableCursor: true, // we draw our own
    });
    this.osmd.setLogLevel('error');
    const R = this.osmd.EngravingRules;
    R.PageTopMargin = 1;
    R.PageBottomMargin = 1;
    R.PageLeftMargin = 1;
    R.PageRightMargin = 1;
    // one line however long the piece (OSMD wraps a "single" line at 32767 px)
    R.SheetMaximumWidth = 3e6;
    const osmd = this.osmd;
    await osmd.load(xmlText);
    if (token !== this._token || osmd !== this.osmd) return false;
    this.osmd.zoom = this.layout.zoom;
    this.lenQ = lenQ;
    const src = osmd.Sheet.SourceMeasures;
    this.count = src.length;
    this.implicit = !!src[0]?.ImplicitMeasure; // (OSMD counts a pickup bar differently)
    this._win = null;
    this._drawWindow(0);
    return true;
  }

  // Draw written bars from start (WINDOW of them, or what's left).
  _drawWindow(start) {
    const n = this.count;
    const a = Math.max(0, Math.min(start, n - WINDOW)), b = Math.min(n - 1, a + WINDOW - 1);
    const R = this.osmd.EngravingRules;
    R.MinMeasureToDrawIndex = a;
    R.MaxMeasureToDrawIndex = b;
    R.MinMeasureToDrawNumber = this.implicit ? a : a + 1;
    R.MaxMeasureToDrawNumber = this.implicit ? b : b + 1;
    this.osmd.render();
    this._win = [a, b];
    this._measure(this.lenQ);
    // the drawing's height only grows (so the page below doesn't jump about)
    this._maxH = Math.max(this._maxH || 0, this.sheet.offsetHeight);
    this.sheet.style.minHeight = `${this._maxH}px`;
    // put back what's drawn on top
    this._loopKey = null;
    this.setLoop(this._loopSpans || []);
    this.setDegrees(this._degInfo || null); // (before the markers: their tags go under the degrees)
    this.setMarks(this._marks || []);
    this.setPins(this._pinMs || []);
    this._showSelected();
    if (this._cur) this._placeCursor();
  }

  // Make sure bar m is drawn with AHEAD bars after it, keeping it where it is on screen.
  _ensure(m) {
    if (!this._win || m == null || m < 0 || m >= this.count) return;
    const [a, b] = this._win;
    if (m >= a && (m + AHEAD <= b || b === this.count - 1)) return;
    const g = this.geo[m];
    const spot = g ? g.x0 - this.host.scrollLeft : null;
    const smooth = g && this._scrollX != null ? g.x0 - this._scrollX : null;
    this._drawWindow(m - BEHIND);
    const g2 = this.geo[m];
    if (spot != null && g2) this._scrollTo(g2.x0 - spot);
    if (smooth != null && g2) this._scrollX = g2.x0 - smooth; // (the smoothing carries on from the same spot)
  }

  _scrollTo(x) {
    const target = Math.max(0, x);
    if (Math.abs(target - this.host.scrollLeft) > 0.5) { this._ourScroll = true; this.host.scrollLeft = target; }
  }

  _scrolledToEdge() {
    if (!this._win) return;
    const [a, b] = this._win, h = this.host;
    const left = this.barAtX(h.scrollLeft + 4)?.m;
    if (left == null) return;
    if (b < this.count - 1 && h.scrollLeft + h.clientWidth >= this.inner.scrollWidth - 30) {
      const spot = this.geo[left].x0 - h.scrollLeft;
      this._drawWindow(left);
      if (this.geo[left]) this._scrollTo(this.geo[left].x0 - spot);
    } else if (a > 0 && h.scrollLeft <= 30) {
      const spot = this.geo[left].x0 - h.scrollLeft;
      this._drawWindow(left - (WINDOW - AHEAD));
      if (this.geo[left]) this._scrollTo(this.geo[left].x0 - spot);
    }
  }

  // Bar positions (px, relative to .score-inner) from OSMD's layout, in OSMD
  // units of 10 px at zoom 1.
  _measure(lenQ) {
    const svg = this.sheet.querySelector('svg');
    if (!svg || !this.osmd?.GraphicSheet) { this.geo = []; return; }
    const ir = this.inner.getBoundingClientRect(), sr = svg.getBoundingClientRect();
    const ox = sr.left - ir.left, oy = sr.top - ir.top, unit = 10 * this.osmd.zoom;
    this._ox = ox;
    this._svgBottom = oy + sr.height;
    let top = Infinity, bottom = -Infinity;
    const [wa, wb] = this._win || [0, Infinity];
    this.geo = this.osmd.GraphicSheet.MeasureList.map((staves, i) => {
      if (i < wa || i > wb) return null;
      const gms = (staves || []).filter(Boolean);
      const gm = gms[0];
      if (!gm) return null;
      const ps = gm.PositionAndShape, a = ps.AbsolutePosition;
      const x0 = ox + a.x * unit, x1 = x0 + ps.Size.width * unit;
      for (const g of gms) {
        const y = oy + g.PositionAndShape.AbsolutePosition.y * unit;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y + 4 * unit); // (the staff's five lines)
      }
      const len = lenQ?.[i] ?? 4;
      const pts = [];
      const byQ = new Map();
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
    });
    this.top = isFinite(top) ? top : 0;
    this.bottom = isFinite(bottom) ? bottom : 60;
    const pad = 1.5 * unit;
    for (const el of [this.cursor, this.sel]) {
      el.style.top = `${this.top - pad}px`;
      el.style.height = `${this.bottom - this.top + 2 * pad}px`;
    }
    this._pad = pad;
  }

  // x of q quarter notes into drawn bar m, a bar's very start / end at its edges
  _edgeX(m, q) {
    const g = this.geo[m];
    if (!g) return null;
    if (q <= 1e-6) return g.x0;
    if (q >= g.lenQ - 1e-6) return g.x1;
    return this.xAt(m, q);
  }

  // Shade the loop: spans [{ m, q0, q1 }] of written bars (a loop over a
  // repeat can cover bars that aren't side by side).
  setLoop(spans) {
    this._loopSpans = spans;
    const key = JSON.stringify(spans);
    if (key === this._loopKey) return;
    this._loopKey = key;
    const top = this.top - this._pad, h = this.bottom - this.top + 2 * this._pad;
    this.loopEls.innerHTML = spans.map(({ m, q0, q1 }) => {
      const x0 = this._edgeX(m, q0), x1 = this._edgeX(m, q1);
      return x0 != null && x1 > x0 ? `<i class="score-loop" style="left:${x0.toFixed(1)}px;width:${(x1 - x0).toFixed(1)}px;top:${top.toFixed(1)}px;height:${h.toFixed(1)}px"></i>` : '';
    }).join('');
  }

  // The loop's drawn extent [x0, x1] when it fits on screen, else null.
  _loopFrame() {
    const spans = this._loopSpans;
    if (!spans?.length) return null;
    let x0 = Infinity, x1 = -Infinity;
    for (const { m, q0, q1 } of spans) {
      const a = this._edgeX(m, q0), b = this._edgeX(m, q1);
      if (a == null || b == null) return null;
      x0 = Math.min(x0, a);
      x1 = Math.max(x1, b);
    }
    return x1 - x0 <= this.host.clientWidth * 0.92 ? [x0, x1] : null;
  }

  // Markers: [{ m, q, color, label }] as coloured lines with their number in
  // a row of its own under the degrees (clear of the notes).
  setMarks(marks) {
    this._marks = marks;
    if (!this.osmd) { this.markEls.innerHTML = ''; return; }
    const top = this.top - this._pad, tagY = this._tagRowY(), h = tagY - top;
    this.markEls.innerHTML = marks.map(({ m, q, color, label }) => {
      const x = this._edgeX(m, q);
      return x == null ? '' : `<i class="score-mark" style="left:${x.toFixed(1)}px;top:${top.toFixed(1)}px;height:${h.toFixed(1)}px;--c:${color}"><b style="top:${h.toFixed(1)}px">${label}</b></i>`;
    }).join('');
  }
  // Below the music, under the degree row when there is one.
  _tagRowY() {
    const base = this._svgBottom - 10 * this.osmd.zoom * 0.6;
    return this.degEls.childElementCount ? base + (this._degStack || 1) * 12 + 3 : base + 3;
  }
  // Room under the music for the degree row and the marker tags.
  _fitBottom() {
    const deg = this.degEls.childElementCount ? 8 + (this._degStack || 1) * 12 : 0;
    this.inner.style.paddingBottom = `${deg + 20}px`;
  }

  // Chord degrees: a label under each note, in a row below the music.
  // info(m, q, pc) → { text } or null (no chord there); null instead of a
  // function hides them.
  setDegrees(info) {
    this._degInfo = info;
    this.degEls.innerHTML = '';
    this._degStack = 1;
    if (!info || !this.osmd?.GraphicSheet) { if (this.osmd) { this._fitBottom(); this.setMarks(this._marks || []); } return; }
    const unit = 10 * this.osmd.zoom, y = this._svgBottom - unit * 0.6;
    const tieText = new Map();
    const html = [];
    let stack = 1;
    this.osmd.GraphicSheet.MeasureList.forEach((staves, m) => {
      const gm = staves?.[0]; // the top staff
      if (!gm || !this.geo[m]) return; // (drawn bars only)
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
            const x = this._ox + (ps.AbsolutePosition.x + (ps.BorderLeft + ps.BorderRight) / 2) * unit;
            labels.push({ ...d, x, ht });
          }
        }
        labels.sort((a, b) => b.ht - a.ht); // top note first
        stack = Math.max(stack, labels.length);
        labels.forEach((l, k) => html.push(
          `<i class="score-deg" style="left:${l.x.toFixed(1)}px;top:${(y + k * 12).toFixed(1)}px">${l.text}</i>`));
      }
    });
    this.degEls.innerHTML = html.join('');
    this._degStack = stack;
    this._fitBottom();
    this.setMarks(this._marks || []); // (their tags sit under this row)
  }

  get ready() {
    return !!this._win;
  }

  xAt(m, q) {
    const g = this.geo[m];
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

  // The written bar under x (px in .score-inner), and the position in it.
  barAtX(x) {
    for (let m = 0; m < this.geo.length; m++) {
      const g = this.geo[m];
      if (!g || x < g.x0 || x > g.x1) continue;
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

  // Cursor at q quarter notes into written bar m (null hides it); the line
  // scrolls to keep it at its spot (unless you scrolled by hand in the last 3 s).
  setCursor(m, q) {
    this._cur = m == null ? null : { m, q };
    if (m != null) this._ensure(m);
    this._placeCursor();
    this._follow();
  }
  _placeCursor() {
    const x = this._cur ? this.xAt(this._cur.m, this._cur.q) : null;
    if (x == null) { this.cursor.classList.add('hidden'); return; }
    this.cursor.classList.remove('hidden');
    this.cursor.style.transform = `translateX(${x.toFixed(1)}px)`;
  }

  // Scroll towards where the cursor's spot should be. The target runs evenly
  // through each bar (not note to note), and the scrolling eases towards it;
  // after a pause (no call for a while) it goes straight there.
  _follow(now = false) {
    const c = this._cur, g = c && this.geo[c.m];
    if (!g) return;
    const w = this.host.clientWidth;
    const t = performance.now(), dt = t - this._lastFollow;
    this._lastFollow = t;
    if (Date.now() - this._userScrollAt < 3000) return;
    let target;
    const frame = this._loopFrame();
    const x = g.x0 + (Math.min(Math.max(c.q, 0), g.lenQ) / g.lenQ) * (g.x1 - g.x0);
    if (frame && x >= frame[0] - 1 && x <= frame[1] + 1) {
      // the loop fits: hold it still, a little in from the left
      target = frame[0] - Math.min(w * SPOT, (w - (frame[1] - frame[0])) / 2);
    } else {
      target = x - w * SPOT;
    }
    target = Math.max(0, Math.min(target, this.inner.scrollWidth - w));
    if (now || this._scrollX == null || dt > 250) this._scrollX = target;
    else this._scrollX += (target - this._scrollX) * (1 - Math.exp(-dt / GLIDE_MS));
    this._scrollTo(this._scrollX);
  }

  // Back to the first bar (force: even if you scrolled by hand just now).
  showStart(force = false) {
    if (!this._win) return;
    if (!force && Date.now() - this._userScrollAt < 3000) return;
    if (this._win[0] > 0) this._drawWindow(0);
    this._scrollX = 0;
    this._scrollTo(0);
  }

  setSelected(m) {
    if (m === this._selM && (m == null || this.geo[m])) return;
    this._selM = m;
    if (m != null) this._ensure(m);
    this._showSelected();
    // bring the picked bar into view if it's off screen
    const g = m == null ? null : this.geo[m];
    if (g) {
      const h = this.host, w = h.clientWidth;
      if (g.x0 < h.scrollLeft || g.x1 > h.scrollLeft + w) { this._scrollX = null; this._scrollTo(g.x0 - w * SPOT); }
    }
  }
  _showSelected() {
    const m = this._selM, g = m == null ? null : this.geo[m];
    this.sel.classList.toggle('hidden', !g);
    if (!g) return;
    this.sel.style.left = `${g.x0}px`;
    this.sel.style.width = `${g.x1 - g.x0}px`;
  }

  // Small pins over the bars that have a sync point.
  setPins(ms) {
    this._pinMs = ms;
    this.pins.innerHTML = [...new Set(ms)].map((m) => {
      const g = this.geo[m];
      return g ? `<i class="score-pin" style="left:${g.x0.toFixed(1)}px;top:${(this.top - 14).toFixed(1)}px"></i>` : '';
    }).join('');
  }

  clear() {
    this._token = (this._token || 0) + 1; // (a load still running gives up)
    this.osmd?.clear?.();
    this.osmd = null;
    this.sheet.innerHTML = '';
    this.sheet.style.minHeight = '';
    this.geo = [];
    this._win = null;
    this._maxH = 0;
    this._cur = null;
    this._selM = null;
    this._scrollX = null;
    this._loopSpans = this._pinMs = this._marks = null;
    this.markEls.innerHTML = '';
    this._degInfo = null;
    this.pins.innerHTML = '';
    this.loopEls.innerHTML = '';
    this._loopKey = '';
    this.degEls.innerHTML = '';
    this.inner.style.paddingBottom = '';
    this.cursor.classList.add('hidden');
    this.sel.classList.add('hidden');
  }
}
