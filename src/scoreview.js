// The sheet music strip: a MusicXML score drawn on one long horizontal line
// (OpenSheetMusicDisplay, loaded only when a song has a score), with a cursor,
// a selected-bar highlight and sync-point pins drawn on top.
//
// Positions inside a written bar are quarter notes from its start; the cursor
// is placed between the notes' drawn positions (so it lands on each note when
// it sounds, whatever the spacing).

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
    this.overlay.append(this.loopEls, this.sel, this.pins, this.degEls, this.cursor);
    this._greyed = [];
    this.inner.append(this.sheet, this.overlay);
    host.append(this.inner);
    this.osmd = null;
    this.geo = []; // per written bar: { x0, x1, pts: [[q, x]], lenQ } in px
    this.top = 0;
    this.bottom = 0;
    this._userScrollAt = 0;
    this._token = 0;
    this._ourScroll = false;

    host.addEventListener('scroll', () => {
      if (this._ourScroll) { this._ourScroll = false; return; }
      this._userScrollAt = Date.now();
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
    this.osmd.zoom = matchMedia('(max-width: 600px)').matches ? 0.75 : 0.9;
    this.osmd.render();
    this._measure(lenQ);
    return true;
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
    this.geo = this.osmd.GraphicSheet.MeasureList.map((staves, i) => {
      const gms = (staves || []).filter(Boolean);
      const gm = gms[0];
      if (!gm) return null;
      const ps = gm.PositionAndShape, a = ps.AbsolutePosition;
      const x0 = ox + a.x * unit, x1 = x0 + ps.Size.width * unit;
      for (const g of gms) {
        const y = oy + g.PositionAndShape.AbsolutePosition.y * unit;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y + g.PositionAndShape.Size.height * unit);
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

  // Shade the written bars being looped (a loop across a repeat can cover
  // bars that aren't side by side). reveal: scroll the first one into view.
  setLoop(ms, reveal = false) {
    const key = ms.join(',');
    if (key === this._loopKey) return;
    this._loopKey = key;
    const top = this.top - this._pad, h = this.bottom - this.top + 2 * this._pad;
    this.loopEls.innerHTML = [...new Set(ms)].map((m) => {
      const g = this.geo[m];
      return g ? `<i class="score-loop" style="left:${g.x0.toFixed(1)}px;width:${(g.x1 - g.x0).toFixed(1)}px;top:${top.toFixed(1)}px;height:${h.toFixed(1)}px"></i>` : '';
    }).join('');
    const g = this.geo[ms[0]];
    if (reveal && g) this.reveal(g.x0 + 1, true);
  }

  // Chord degrees: a label under each note (in a row below the music) and the
  // notes outside the chord greyed. info(m, q, pc) → { text, inChord } or null
  // (no chord there); null instead of a function hides them.
  setDegrees(info) {
    for (const g of this._greyed) g.classList.remove('score-nct');
    this._greyed = [];
    this.degEls.innerHTML = '';
    this.inner.style.paddingBottom = '';
    if (!info || !this.osmd?.GraphicSheet) return;
    const unit = 10 * this.osmd.zoom, y = this._svgBottom - unit * 0.6;
    const tieText = new Map();
    const html = [];
    let stack = 1;
    this.osmd.GraphicSheet.MeasureList.forEach((staves, m) => {
      const gm = staves?.[0]; // the top staff
      if (!gm) return;
      for (const se of gm.staffEntries || []) {
        const q = se.relInMeasureTimestamp.RealValue * 4;
        const labels = [];
        for (const gve of se.graphicalVoiceEntries || []) {
          let anyIn = false, anyNote = false;
          for (const gn of gve.notes) {
            const n = gn.sourceNote;
            if (!n || n.isRest() || !n.Pitch) continue;
            const ht = n.Pitch.getHalfTone(), pc = ((ht % 12) + 12) % 12;
            const d = info(m, q, pc);
            if (!d) { anyIn = true; continue; }
            anyNote = true;
            if (d.inChord) anyIn = true;
            // a tied-over note: only labelled again if the chord changed under it
            const tie = n.NoteTie, cont = tie && tie.StartNote !== n;
            if (cont && tieText.get(tie) === d.text) continue;
            if (tie) tieText.set(tie, d.text);
            const ps = gn.PositionAndShape;
            const x = this._ox + (ps.AbsolutePosition.x + (ps.BorderLeft + ps.BorderRight) / 2) * unit;
            labels.push({ ...d, x, ht });
          }
          // grey the note (stem, accidental and all) when none of its pitches is in the chord
          if (anyNote && !anyIn) {
            const g = gve.notes[0]?.getSVGGElement?.();
            if (g) { g.classList.add('score-nct'); this._greyed.push(g); }
          }
        }
        labels.sort((a, b) => b.ht - a.ht); // top note first
        stack = Math.max(stack, labels.length);
        labels.forEach((l, k) => html.push(
          `<i class="score-deg${l.inChord ? '' : ' off'}" style="left:${l.x.toFixed(1)}px;top:${(y + k * 12).toFixed(1)}px">${l.text}</i>`));
      }
    });
    this.degEls.innerHTML = html.join('');
    this.inner.style.paddingBottom = `${8 + stack * 12}px`;
  }

  get ready() {
    return this.geo.length > 0;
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

  // Cursor at q quarter notes into written bar m (null hides it). follow:
  // scroll to keep it in view (unless you scrolled by hand in the last 3 s).
  setCursor(m, q, follow = true) {
    const x = m == null ? null : this.xAt(m, q);
    if (x == null) { this.cursor.classList.add('hidden'); return; }
    this.cursor.classList.remove('hidden');
    this.cursor.style.transform = `translateX(${x.toFixed(1)}px)`;
    if (follow) this.reveal(x);
  }

  reveal(x, force = false) {
    if (!force && Date.now() - this._userScrollAt < 3000) return;
    const h = this.host, w = h.clientWidth;
    const rel = x - h.scrollLeft;
    if (rel < w * 0.15 || rel > w * 0.75) {
      const target = Math.max(0, x - w * 0.3);
      if (Math.abs(target - h.scrollLeft) > 1) { this._ourScroll = true; h.scrollLeft = target; }
    }
  }

  setSelected(m) {
    const g = m == null ? null : this.geo[m];
    this.sel.classList.toggle('hidden', !g);
    if (!g) return;
    this.sel.style.left = `${g.x0}px`;
    this.sel.style.width = `${g.x1 - g.x0}px`;
    this.reveal((g.x0 + g.x1) / 2, true);
  }

  // Small pins over the bars that have a sync point.
  setPins(ms) {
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
    this.geo = [];
    this.pins.innerHTML = '';
    this.loopEls.innerHTML = '';
    this._loopKey = '';
    this.degEls.innerHTML = '';
    this._greyed = [];
    this.inner.style.paddingBottom = '';
    this.cursor.classList.add('hidden');
    this.sel.classList.add('hidden');
  }
}
