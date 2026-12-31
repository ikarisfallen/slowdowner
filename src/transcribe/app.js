// (From the Bassline Transcriber. Opened from a project of Slowdowner, BT.project
// is that project, see main.js: its stem, its chords and sync points, and where
// the edits are kept. Without one, files are loaded by hand.)
// UI: parameters, pipeline orchestration, piano roll, playback, sheet preview, export.
import { drawLongRest } from '../longrest.js';
(function (BT) {
  'use strict';

  const { dsp, transcribe: TR, notation: NT, chords: CH } = BT;
  const $ = id => document.getElementById(id);
  const noteLabel = m => NT.noteName(m, 0);

  // What is being written down. The bass is what all of this was made for; the
  // others change the range looked at, the clef, and how notes are told apart.
  const INSTRUMENTS = {
    bass: { name: 'Bass', maxFreq: 600, set: { minNote: 28, maxNote: 67, clefMode: 'bass8vb', splitOnPitchChange: false } },
    cello: { name: 'Cello', maxFreq: 1000, fine: true, set: { minNote: 29, maxNote: 81, clefMode: 'bass', splitOnPitchChange: true } },
    melody: { name: 'Melody', maxFreq: 1500, fine: true, set: { minNote: 48, maxNote: 88, clefMode: 'treble', splitOnPitchChange: true } },
  };
  const PROJECT = BT.project || null;
  // (where the chart goes is settled by the project's sync points)
  const HIDDEN = PROJECT && PROJECT.sync && PROJECT.sync.length ? ['chartAlign', 'chartStartBar', 'chartOffsetBeats', 'chartFixGrid', 'downbeatShift'] : [];

  // ---- parameter schema -----------------------------------------------------
  const PARAMS = [
    { group: 'Pitch detection', items: [
      { key: 'instrument', label: 'Instrument', type: 'select', def: 'bass', options: [
        ['bass', 'Bass'], ['cello', 'Cello'], ['melody', 'Melody (voice, horn, guitar line)']],
        hint: 'Sets the range, the clef and how notes are told apart (each can be changed below). One note at a time: chords on a piano or guitar are not written down.' },
      { key: 'minNote', label: 'Lowest note', min: 21, max: 72, step: 1, def: 28, fmt: noteLabel,
        hint: 'Lowest pitch the bass can play: E1 for a 4-string, C1 with a C-extension, B0 for a 5-string. Keeping this right prevents octave-too-low errors.' },
      { key: 'maxNote', label: 'Highest note', min: 43, max: 96, step: 1, def: 67, fmt: noteLabel,
        hint: 'Pitches above this are ignored (helps reject harmonics and bleed).' },
      { key: 'yinThreshold', label: 'Pitch pick threshold', min: 0.02, max: 0.5, step: 0.01, def: 0.15,
        hint: 'YIN threshold. Lower = stricter choice of period; raise if notes come out an octave too high.' },
      { key: 'lowOctaveBias', label: 'Prefer lower octave', min: 0, max: 0.3, step: 0.01, def: 0,
        hint: 'Pick the octave below when its evidence is almost as good. Raise only if many notes come out an octave too high.' },
      { key: 'voicingThreshold', label: 'Voicing threshold', min: 0.05, max: 0.8, step: 0.01, def: 0.35,
        hint: 'How periodic a frame must be to count as a note. Lower = fewer, cleaner notes; higher = catch quiet/ghost notes.' },
      { key: 'silenceDb', label: 'Silence floor', min: -70, max: -10, step: 1, def: -40, fmt: v => v + ' dB',
        hint: 'Frames quieter than this (relative to the loudest moment) are treated as silence.' },
      { key: 'tuningCents', label: 'Tuning offset', min: -50, max: 50, step: 1, def: null, auto: true, fmt: v => v + ' ¢',
        hint: 'Old recordings are often off A440. Auto detects it from the whole track.' },
      { key: 'medianFrames', label: 'Pitch smoothing', min: 1, max: 21, step: 2, def: 5, fmt: v => Math.round(v * 11.6) + ' ms',
        hint: 'Median filter length on the pitch curve.' },
      { key: 'octaveFix', label: 'Fix octave errors (choose lowest octave per note)', type: 'check', def: true,
        hint: 'Pitch trackers often jump an octave up as a bass note decays. Off = trust the frame-by-frame median.' },
      { key: 'octaveCheck', label: 'Octave check against the audio', min: 0, max: 0.2, step: 0.01, def: 0.06,
        hint: 'Raises a note an octave when the recording has almost nothing at its 1st and 3rd harmonics (so it must be the octave above), and stops notes being dropped an octave without that evidence. Higher = raises more notes. 0 = off.' },
    ] },
    { group: 'Note segmentation', items: [
      { key: 'onsetThreshold', label: 'Onset threshold', min: 0.01, max: 0.6, step: 0.01, def: 0.06,
        hint: 'Lower = more note attacks detected (repeated notes); higher = fewer false splits.' },
      { key: 'minNoteMs', label: 'Minimum note length', min: 20, max: 300, step: 5, def: 60, fmt: v => v + ' ms',
        hint: 'Shorter detected notes are dropped.' },
      { key: 'settleMs', label: 'Ignore pitch right after attack', min: 0, max: 120, step: 5, def: 50, fmt: v => v + ' ms',
        hint: 'Right after a pluck the analysis window still hears the previous note, giving wrong (often octave-low) readings. These frames are left out when deciding the pitch.' },
      { key: 'splitOnPitchChange', label: 'Split on pitch change (slurs, hammer-ons)', type: 'check', def: false,
        hint: 'Start a new note when the pitch changes without a new attack. Can over-split plucked notes.' },
      { key: 'pitchChangeMs', label: 'Pitch must hold for', min: 20, max: 200, step: 5, def: 70, fmt: v => v + ' ms',
        hint: 'How long a new pitch must last (without an attack) to start a new note.' },
    ] },
    { group: 'Rhythm', items: [
      { key: 'bpm', label: 'Tempo', type: 'tempo', def: null,
        hint: 'Auto-detected. Use ×2 / ÷2 if the beat grid is at double or half speed.' },
      { key: 'drums', type: 'drums' },
      { key: 'useDrums', label: 'Use the track for beat tracking', type: 'check', def: true,
        hint: 'With a drum stem loaded: track the beat from bass and drums together, and move stretches where the cymbals show the grid is half a beat off.' },
      { key: 'retrackAnchors', label: 'Re-track the beat grid from moved barlines', type: 'check', def: true,
        hint: 'Barlines you move or tap (T while playing) become anchors: the grid is re-tracked between them and from the last one onwards, so one correction fixes what follows. Off = only the two bars next to a moved barline are re-spaced.' },
      { key: 'beatTightness', label: 'Beat tracking stiffness', min: 10, max: 1000, step: 10, def: 100,
        hint: 'Higher = steadier tempo; lower = follows tempo drift more freely.' },
      { key: 'beatsPerBar', label: 'Beats per bar', type: 'select', def: 4,
        options: [2, 3, 4, 5, 6, 7].map(v => [v, v + '/4']) },
      { key: 'downbeatShift', label: 'First note falls on beat', min: 0, max: 6, step: 1, def: 0, fmt: v => String(v + 1),
        hint: 'Moves the barlines. Use this if bars start in the wrong place (e.g. a pickup).' },
      { key: 'timingOffsetMs', label: 'Timing nudge', min: -250, max: 250, step: 1, def: 0, fmt: v => v + ' ms',
        hint: 'Shift all notes against the beat grid before snapping.' },
      { key: 'grid', label: 'Rhythmic grid', type: 'select', def: 'swing', options: [
        ['swing', 'Swing 8ths'], ['swingTrip', 'Swing 8ths + triplets'], ['eighth', 'Straight 8ths'],
        ['triplet', '8th-note triplets'], ['sixteenth', '16ths'], ['quarter', 'Quarters only']] },
      { key: 'shortestNote', label: 'Shortest note value', type: 'select', def: 'eighth', options: [
        ['sixteenth', '16th'], ['eighth', '8th'], ['quarter', 'Quarter']],
        hint: 'Nothing in the score starts or ends finer than this: notes move to the nearest step, notes that land together merge. Triplet 8ths are kept at 8th; Quarter straightens them too.' },
      { key: 'readable', label: 'Readable rhythm (simplify for reading)', type: 'check', def: true,
        hint: 'Writes intended rhythms: late notes snap back to the beat, triplets only for real triplet figures, round note lengths instead of tie chains, short glitches removed. Off = exactly as it was heard.' },
      { key: 'swingPos', label: 'Swing "and" position', min: 0.5, max: 0.75, step: 0.01, def: null, auto: true,
        fmt: v => Math.round(v * 100) + '% of beat',
        hint: 'Where the swung "and" falls: 0.50 = straight, 0.67 = triplet swing. Auto measures it from the off-beat notes (fast tempos swing lighter). Upbeats near here are written as 8ths.' },
      { key: 'fillGapBeats', label: 'Legato: fill gaps under', min: 0, max: 2, step: 0.05, def: 0.6, fmt: v => v.toFixed(2) + ' beats',
        hint: 'Notes are held until the next note if the silence before it is shorter than this.' },
    ] },
    { group: 'Chord chart', items: [
      { key: 'chart', type: 'chart' },
      { key: 'chartAlign', label: 'Alignment', type: 'select', def: 'auto', options: [
        ['auto', 'Auto (best chord fit, sets barlines)'], ['manual', 'Manual']] },
      { key: 'chartStartBar', label: 'Chart bar 1 at score bar', min: -16, max: 64, step: 1, def: 1,
        hint: 'Manual alignment: which bar of the notation the chart starts on. 0 or below = the chart starts before the first bar (the recording begins partway into the form).' },
      { key: 'chartOffsetBeats', label: 'Chart offset', min: -8, max: 8, step: 1, def: 0,
        fmt: v => (v > 0 ? '+' : '') + v + ' beat' + (Math.abs(v) === 1 ? '' : 's') + (v > 0 ? ' later' : v < 0 ? ' earlier' : ''),
        hint: 'Move the chart (and the barlines with it) by whole beats, on top of the Auto or Manual alignment. Positive = later.' },
      { key: 'chartLoop', label: 'Repeat chart for every chorus', type: 'check', def: true },
      { key: 'chartFillStart', label: 'Fill the intro with the first chord (vamp)', type: 'check', def: false,
        hint: 'Before the chart starts, hold its first chord instead of looping the form back or leaving it empty.' },
      { key: 'chartFillEnd', label: 'Fill the ending with the last chord', type: 'check', def: false,
        hint: 'After the chart ends (with Repeat chart off), hold its last chord instead of leaving it empty.' },
      { key: 'chartFixGrid', label: 'Correct beat grid section by section', type: 'check', def: true,
        hint: 'Auto alignment only: re-aligns each section of the form and adds/removes a beat where the beat tracker drifted (common during solos).' },
      { key: 'chordPull', label: 'Pull borderline pitches to chord tones', min: 0, max: 0.4, step: 0.05, def: 0.15,
        fmt: v => (v ? '±' + v.toFixed(2) + ' st' : 'off'),
        hint: 'If a note measures between two semitones and only the other one is a chord tone, use it. 0 = off.' },
      { key: 'chordSpelling', label: 'Spell accidentals from the chords', type: 'check', def: true },
      { key: 'showChords', label: 'Show chord symbols in the score', type: 'check', def: true },
      { key: 'showChorus', label: 'Show choruses (Chorus 2, double barline)', type: 'check', def: true,
        hint: 'Marks where the chart\'s form starts again: Chorus n in the piano roll and the score (and the export), with a double barline before it.' },
      { key: 'showMarks', label: 'Show rehearsal marks in the score', type: 'check', def: true },
      { key: 'showDegrees', label: 'Show chord degrees under the notes', type: 'check', def: true,
        hint: 'Each note\u2019s scale degree relative to the chord symbol (1, ♭3, 5, ♭7, 9 …), in the piano roll, the sheet and the export.' },
    ] },
    { group: 'Sheet layout', items: [
      { key: 'timeEvery', label: 'Time in the recording', min: 0, max: 32, step: 1, def: 0,
        fmt: v => (v ? 'every ' + (v === 1 ? 'bar' : v + ' bars') : 'off'),
        hint: 'Writes a small @1:23 above every so many bars, in the score and the export: how far into the audio file that bar starts. Counted from the start of each chorus. 0 = off.' },
      { key: 'writeKeySig', label: 'Write a key signature', type: 'check', def: false,
        hint: 'Off (default): the score is written in C with no key signature, and every sharp or flat is written on the note, bar by bar. The key below still decides spelling (B♭ rather than A♯ in a flat key).' },
      { key: 'keyFifths', label: 'Key (spelling / signature)', type: 'select', def: 'auto', options: [['auto', 'Auto']].concat(
        [[-7, 'C♭'], [-6, 'G♭'], [-5, 'D♭'], [-4, 'A♭'], [-3, 'E♭'], [-2, 'B♭'], [-1, 'F'], [0, 'C / Am'],
          [1, 'G'], [2, 'D'], [3, 'A'], [4, 'E'], [5, 'B'], [6, 'F♯'], [7, 'C♯']].map(([f, n]) => [f, n + ' (' + (f > 0 ? f + '♯' : f < 0 ? -f + '♭' : '0') + ')'])) },
      { key: 'markSwing', label: 'Mark as "Swing" (swung playback in MuseScore etc.)', type: 'check', def: true,
        hint: 'With a swing grid, the export starts with a "Swing" marking and a MusicXML 4.0 swing instruction (2:1 eighths), so notation programs play the eighths swung.' },
      { key: 'clefMode', label: 'Clef', type: 'select', def: 'bass8vb', options: [
        ['bass8vb', 'Bass clef 8va bassa (sounding pitch)'], ['bass-transposing', 'Plain bass clef, written 8va (transposing)'],
        ['bass', 'Bass clef'], ['treble', 'Treble clef']] },
      { key: 'title', label: 'Title', type: 'text', def: '' },
    ] },
  ];
  const DEFAULTS = {};
  PARAMS.forEach(g => g.items.forEach(it => { if (it.type !== 'chart' && it.type !== 'drums') DEFAULTS[it.key] = it.def; }));
  // which choruses go in the sheet (without chords: which bars), counted from 1; 0 = all of them
  // intro: the bars before the first of them, 'hide', 'rest' (one long rest) or 'bars'
  const PART = { chorusFrom: 0, chorusTo: 0, barFrom: 0, barTo: 0, intro: 'hide' };
  Object.assign(DEFAULTS, PART);
  const STORE_KEY = 'bassline-transcriber-params-v1';

  // the settings to start from (in a project: those of its instrument)
  const startParams = () => Object.assign({}, DEFAULTS, PROJECT ? Object.assign({ instrument: PROJECT.instrument, chartLoop: PROJECT.form }, INSTRUMENTS[PROJECT.instrument].set) : {});
  let params = Object.assign(startParams(), !PROJECT ? {} : PROJECT.work ? PROJECT.work.params : { chorusFrom: 1, chorusTo: 1, ...(PROJECT.given && !PROJECT.given.swing ? { markSwing: false } : {}) }); // (a new one starts with one chorus)
  if (!PROJECT) try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && !(saved._v >= 2)) {
      if (saved.grid === 'swingTrip') saved.grid = 'swing';
      if (saved.swingPos === 0.62) saved.swingPos = null;
    }
    // v65-v84 stored "Shortest note value" under minNote, clobbering "Lowest note"
    if (saved && typeof saved.minNote === 'string') {
      if (!saved.shortestNote) saved.shortestNote = saved.minNote;
      delete saved.minNote;
    }
    if (saved) for (const k in saved) if (k in DEFAULTS && k !== 'title' && k !== 'bpm') params[k] = saved[k];
  } catch (e) { /* storage unavailable */ }
  const saveParams = () => { if (PROJECT) { PROJECT.changed(); return; } try { localStorage.setItem(STORE_KEY, JSON.stringify(Object.assign({ _v: 2 }, params))); } catch (e) { /* ignore */ } };

  // ---- state -------------------------------------------------------------------
  const state = {
    fileName: '', buffer: null, pa: null, env: null, autoBpm: null,
    beatsKey: '', beats: null, result: null, xml: '', keyFifths: 0, chart: null, restSel: null,
    drums: null, drumsBuffer: null, drumsName: '', halfBeatRegions: [], trackOffset: 0,
    selection: new Set(), // note keys of selected notes
    added: [],            // notes inserted by hand: { start, end, midi } (seconds)
    barlines: {},         // bar number -> time (s) for barlines moved by hand
    edits: new Map(), // note start frame -> { midi, dStart, len } set by hand
    undo: [],
    view: { t0: 0, pxPerSec: 120 },
  };

  // ---- parameter panel ----------------------------------------------------------
  const controls = {};
  function buildPanel() {
    const root = $('params');
    root.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'params-head';
    head.innerHTML = '<button class="btn small collapse-btn" id="toggle-params" title="Hide parameters">»</button>' +
      '<h2>Parameters</h2><button class="btn small" id="reset-params">Reset</button>';
    head.querySelector('#toggle-params').onclick = () => setParamsCollapsed(!root.classList.contains('collapsed'));
    head.querySelector('h2').onclick = () => { if (root.classList.contains('collapsed')) setParamsCollapsed(false); };
    root.appendChild(head);
    head.querySelector('#reset-params').onclick = () => {
      const kept = { title: params.title };
      for (const k in PART) kept[k] = params[k];
      params = Object.assign(startParams(), kept);
      saveParams();
      buildPanel();
      schedule();
    };
    for (const g of PARAMS) {
      const sec = document.createElement('details');
      sec.open = true;
      sec.className = 'group';
      sec.innerHTML = `<summary>${g.group}</summary>`;
      for (const it of g.items) if (!HIDDEN.includes(it.key) && !(PROJECT && it.type === 'drums')) sec.appendChild(makeControl(it));
      root.appendChild(sec);
    }
    syncControls();
  }

  // Collapsible parameters panel (remembered per browser); the roll and sheet re-lay
  // out for the new width.
  const PANEL_KEY = 'bassline-transcriber-params-collapsed';
  function setParamsCollapsed(collapsed, save = true) {
    const root = $('params');
    root.classList.toggle('collapsed', collapsed);
    const btn = $('toggle-params');
    if (btn) { btn.textContent = collapsed ? '«' : '»'; btn.title = collapsed ? 'Show parameters' : 'Hide parameters'; }
    if (save) { try { localStorage.setItem(PANEL_KEY, collapsed ? '1' : '0'); } catch (e) { /* ignore */ } }
    window.dispatchEvent(new Event('resize'));
  }

  function makeControl(it) {
    const row = document.createElement('div');
    row.className = 'param';
    if (it.hint) row.title = it.hint;
    const set = v => {
      params[it.key] = v;
      saveParams();
      if (it.key === 'instrument') { Object.assign(params, INSTRUMENTS[v].set); saveParams(); reanalyze(); }
      if (it.key === 'useDrums') retrackTempo();
      if (it.key === 'beatsPerBar' && state.pa && state.lead != null) { state.lead = null; state.seed = []; seedBarlines(); } // (bars counted anew)
      syncControls();
      schedule();
    };
    if (it.type === 'chart') {
      row.innerHTML = `<div class="chart-file"><span class="name muted"></span>
        ${PROJECT ? '' : '<button class="btn small load">Load chart…</button><button class="btn small clear">Clear</button>'}</div>
        <div class="chart-status muted"></div>`;
      if (!PROJECT) row.querySelector('.load').onclick = () => $('chart-input').click();
      if (!PROJECT) row.querySelector('.clear').onclick = () => { state.chart = null; syncControls(); schedule(); };
      controls.chart = () => {
        const c = state.chart;
        row.querySelector('.name').textContent = c ? `${c.title} · ${c.bars} bars · ${c.chords.length} chords` : PROJECT ? 'This project has no chords yet (add them in Slowdowner)' : 'No chart loaded (MusicXML with chord symbols)';
        if (!PROJECT) row.querySelector('.clear').hidden = !c;
        const r = state.result;
        row.querySelector('.chart-status').textContent = c && r && r.chartInfo ? r.chartInfo : '';
      };
      return row;
    }
    if (it.type === 'drums') {
      row.innerHTML = `<label>Reference track (optional)</label><div class="chart-file"><span class="name muted"></span>
        <button class="btn small load">Load track…</button><button class="btn small clear">Clear</button></div>
        <div class="chart-status muted"></div>`;
      row.title = 'The full song, a drum stem or a "no bass" stem from the same recording: for listening in context (Track volume) and steadier beat tracking.';
      row.querySelector('.load').onclick = () => $('drums-input').click();
      row.querySelector('.clear').onclick = () => {
        state.drums = null; state.drumsBuffer = null; state.drumsName = ''; state.trackOffset = 0;
        $('vol-track').disabled = true;
        retrackTempo(); syncControls(); schedule();
      };
      controls.drums = () => {
        row.querySelector('.name').textContent = state.drumsName
          ? state.drumsName + (state.drums ? '' : ' (analysing…)')
          : 'None. Load the full song or a drum stem for context and steadier timing';
        row.querySelector('.clear').hidden = !state.drumsName;
        const regs = state.halfBeatRegions;
        const align = state.drums ? `Timing: ${state.trackAlignNote || 'in sync'}. ` : '';
        row.querySelector('.chart-status').textContent = !state.drums ? '' : align + (params.useDrums
          ? (regs.length ? 'Grid moved ½ beat at ' + regs.map(r => fmtTime(r.from) + '–' + fmtTime(r.to)).join(', ') : 'Cymbals agree with the beat grid')
          : 'Not used for beat tracking.');
      };
      return row;
    }
    if (it.type === 'check') {
      row.innerHTML = `<label class="check"><input type="checkbox"> ${it.label}</label>`;
      const cb = row.querySelector('input');
      cb.onchange = () => set(cb.checked);
      controls[it.key] = () => { cb.checked = !!params[it.key]; };
    } else if (it.type === 'select') {
      row.innerHTML = `<label>${it.label}</label><select></select>`;
      const sel = row.querySelector('select');
      for (const [v, n] of it.options) {
        const o = document.createElement('option');
        o.value = String(v); o.textContent = n;
        sel.appendChild(o);
      }
      sel.onchange = () => {
        const raw = sel.value;
        set(typeof it.def === 'number' || (raw !== 'auto' && !isNaN(+raw) && it.key !== 'grid') ? +raw : raw);
      };
      controls[it.key] = () => {
        sel.value = String(params[it.key]);
        if (it.key === 'keyFifths') {
          sel.options[0].textContent = 'Auto' + (state.result ? ' → ' + keyName(state.keyFifths) : '');
        }
      };
    } else if (it.type === 'text') {
      row.innerHTML = `<label>${it.label}</label><input type="text" placeholder="(from file name)">`;
      const inp = row.querySelector('input');
      inp.oninput = () => set(inp.value);
      controls[it.key] = () => { if (document.activeElement !== inp) inp.value = params[it.key] || ''; };
    } else if (it.type === 'tempo') {
      row.innerHTML = `<label>${it.label} <span class="val"></span></label>
        <div class="tempo-row">
          <label class="check"><input type="checkbox" class="auto"> Auto</label>
          <input type="number" min="40" max="400" step="0.5" class="num">
          <button class="btn small half">÷2</button><button class="btn small dbl">×2</button>
        </div>`;
      const auto = row.querySelector('.auto'), num = row.querySelector('.num');
      const val = row.querySelector('.val');
      const current = () => params.bpm || state.autoBpm || 120;
      auto.onchange = () => set(auto.checked ? null : Math.round(current() * 2) / 2);
      num.onchange = () => { const v = +num.value; if (v >= 30 && v <= 500) set(v); };
      row.querySelector('.half').onclick = () => set(Math.round(current() / 2 * 2) / 2);
      row.querySelector('.dbl').onclick = () => set(Math.round(current() * 2 * 2) / 2);
      controls[it.key] = () => {
        auto.checked = params.bpm === null;
        num.disabled = params.bpm === null;
        if (document.activeElement !== num) num.value = current().toFixed(1);
        val.textContent = state.autoBpm ? (params.bpm === null ? '(detected ' + state.autoBpm.toFixed(1) + ')' : '') : '';
      };
    } else {
      row.innerHTML = `<label>${it.label} <span class="val"></span></label><div class="range-row">` +
        (it.auto ? '<label class="check"><input type="checkbox" class="auto"> Auto</label>' : '') +
        `<input type="range" min="${it.min}" max="${it.max}" step="${it.step}"></div>`;
      const rng = row.querySelector('input[type=range]');
      const val = row.querySelector('.val');
      const auto = row.querySelector('.auto');
      rng.oninput = () => set(+rng.value);
      if (auto) auto.onchange = () => set(auto.checked ? null : Math.round(+rng.value));
      controls[it.key] = () => {
        let v = params[it.key];
        if (it.key === 'downbeatShift') {
          rng.max = params.beatsPerBar - 1;
          const locked = !!state.chart && params.chartAlign === 'auto';
          rng.disabled = locked;
          if (locked) { val.textContent = 'set by chord chart'; return; }
        }
        if (it.key === 'chartStartBar') {
          const locked = params.chartAlign === 'auto';
          rng.disabled = locked || !state.chart;
          if (locked && state.result && state.result.chartStartBar) {
            rng.value = state.result.chartStartBar;
            val.textContent = state.result.chartStartBar + ' (auto)';
            return;
          }
        }
        if (auto) {
          auto.checked = v === null;
          rng.disabled = v === null;
          if (v === null && it.key === 'tuningCents' && state.result) v = Math.round(state.result.detectedTuning * 100);
          if (v === null && it.key === 'swingPos' && state.result) {
            rng.value = state.result.swingPos;
            val.textContent = 'auto: ' + it.fmt(state.result.swingPos);
            return;
          }
        }
        if (v !== null) rng.value = v;
        const shown = v === null ? 'auto' : (it.fmt ? it.fmt(v) : String(v));
        val.textContent = shown;
      };
    }
    return row;
  }
  function syncControls() { for (const k in controls) controls[k](); }
  const KEY_NAMES = { '-7': 'C♭', '-6': 'G♭', '-5': 'D♭', '-4': 'A♭', '-3': 'E♭', '-2': 'B♭', '-1': 'F', 0: 'C',
    1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F♯', 7: 'C♯' };
  const MINOR_NAMES = { '-7': 'A♭', '-6': 'E♭', '-5': 'B♭', '-4': 'F', '-3': 'C', '-2': 'G', '-1': 'D', 0: 'A',
    1: 'E', 2: 'B', 3: 'F♯', 4: 'C♯', 5: 'G♯', 6: 'D♯', 7: 'A♯' };
  const keyName = f => KEY_NAMES[f] + ' / ' + MINOR_NAMES[f] + 'm';

  // ---- loading & analysis -----------------------------------------------------------
  function setProgress(frac, label) {
    const el = $('progress');
    if (frac === null) { el.hidden = true; return; }
    el.hidden = false;
    el.querySelector('.bar').style.width = Math.round(frac * 100) + '%';
    el.querySelector('.label').textContent = label;
  }

  // Notes above the bass's range are only a few samples long at the rate used for it:
  // for those the pitch is read from the sound at twice that rate (as many frames).
  async function readPitch(x, onProgress) {
    const I = INSTRUMENTS[params.instrument];
    const y = I.fine ? await dsp.resampleMono(state.buffer, dsp.ANALYSIS_SR * 2) : x;
    const pa = await dsp.analyzePitch(y, dsp.ANALYSIS_SR * (I.fine ? 2 : 1), onProgress, I.maxFreq, dsp.HOP * (I.fine ? 2 : 1));
    pa.x = y; // kept for the octave check against the audio
    return pa;
  }
  // The pitch curve again, for an instrument that goes higher than was looked at.
  async function reanalyze() {
    const f = INSTRUMENTS[params.instrument].maxFreq;
    if (!state.pa || state.pa.maxFreq === f) return;
    const was = state.pa, buffer = state.buffer;
    const pa = await readPitch(await dsp.resampleMono(buffer, dsp.ANALYSIS_SR), k => setProgress(k, 'Tracking pitch… ' + Math.round(k * 100) + '%'));
    setProgress(null);
    if (INSTRUMENTS[params.instrument].maxFreq !== f || state.pa !== was || state.buffer !== buffer) return; // (changed again meanwhile)
    state.pa = pa;
    recompute();
  }

  async function loadArrayBuffer(ab, name) {
    stop();
    state.fileName = name;
    if (!PROJECT) $('file-name').textContent = name;
    $('export-btn').disabled = true;
    if (!PROJECT) params.bpm = null;
    try {
      setProgress(0.02, 'Decoding audio…');
      state.buffer = ab instanceof AudioBuffer ? ab : await dsp.decode(ab);
      setProgress(0.06, 'Resampling…');
      const x = await dsp.resampleMono(state.buffer, dsp.ANALYSIS_SR);
      state.pa = await readPitch(x, f => setProgress(0.08 + f * 0.82, 'Tracking pitch… ' + Math.round(f * 100) + '%'));
      setProgress(0.92, 'Detecting onsets and tempo…');
      await new Promise(r => setTimeout(r, 0));
      state.env = dsp.onsetEnvelope(x, state.pa.nFrames);
      if (state.drumsBuffer) await analyzeDrumsNow();
      retrackTempo();
      state.beatsKey = '';
      state.view.t0 = 0;
      loadEdits();
      setProgress(null);
      $('play-btn').disabled = false;
      $('stop-btn').disabled = false;
      $('beat1-btn').disabled = false;
      recompute();
      if (state.part && state.part.body) { // (open where the sheet starts)
        const sc = state.result.score;
        seek(Math.max(0, sc.beatMap.beatToTime(sc.barStartBeat + state.part.body * sc.bpb) - params.timingOffsetMs / 1000));
        state.view.t0 = Math.max(0, playPos - 0.5);
        clampView();
        drawRoll();
      }
    } catch (err) {
      console.error(err);
      setProgress(null);
      alert('Could not process this file: ' + err.message);
    }
  }

  async function loadFile(file) {
    loadArrayBuffer(await file.arrayBuffer(), file.name);
  }

  // ---- reference track (full song, drum stem or "no bass" stem) ---------------------------
  // Played back for context, and used with the bass for beat tracking. It is aligned to
  // the bass stem first (stems and the original file can start a few ms apart).
  function beatEnvelope() {
    const d = params.useDrums ? state.drums : null;
    if (!d) return state.env;
    const n = state.env.length, out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = 0.5 * state.env[i] + (d.env[i] || 0) + 0.5 * (d.high[i] || 0);
    return out;
  }
  function retrackTempo() {
    if (!state.env) return;
    // Tempo comes from the bass alone: walking quarters give a clear pulse, while the
    // drums' 2-and-4 hi-hat pattern pulls tempo estimates to half speed. The drums are
    // used for placing the beats (and the half-beat check), not for the tempo.
    // (a project's sync points say it outright)
    state.autoBpm = syncBpm() || dsp.estimateTempo(state.env, state.pa.fps, (PROJECT && PROJECT.tempo) || 150);
    state.beatsKey = '';
  }
  async function analyzeDrumsNow() {
    if (!state.drumsBuffer || !state.pa) return;
    setProgress(0.95, 'Analysing the track…');
    const d = await dsp.analyzeDrums(state.drumsBuffer, state.pa.nFrames + Math.round(3 * state.pa.fps));
    // align by waveform (exact); onset matching is the fallback for tracks without the bass
    // Stems split from the same file come out the same length and already in sync.
    // Otherwise line the track up by waveform, but only on a clear match (a track
    // without the bass, e.g. a "no bass" stem, can't be matched against the bass).
    let off = 0;
    if (Math.abs(state.drumsBuffer.duration - state.buffer.duration) < 0.05) {
      state.trackAlignNote = 'same length as the bass: in sync';
    } else {
      const w = await dsp.alignWaveforms(state.buffer, state.drumsBuffer);
      if (w.confidence >= 0.3 && Math.abs(w.offset) < 2.9) {
        off = w.offset;
        state.trackAlignNote = `aligned by waveform (${off >= 0 ? '+' : ''}${Math.round(off * 1000)} ms)`;
      } else {
        state.trackAlignNote = 'no clear match with the bass: assumed in sync';
      }
    }
    state.trackOffset = off;
    // shift the envelopes onto the bass's timeline
    const lag = Math.round(state.trackOffset * state.pa.fps), n = state.pa.nFrames;
    const shift = arr => { const out = new Float32Array(n); for (let f = 0; f < n; f++) out[f] = arr[f + lag] || 0; return out; };
    state.drums = { env: shift(d.env), high: shift(d.high), duration: d.duration };
    setProgress(null);
    $('vol-track').disabled = false;
    if (state.buffer && Math.abs(state.drums.duration - state.buffer.duration) > 5) {
      alert('The track is ' + state.drums.duration.toFixed(1) + ' s long but the bass is ' +
        state.buffer.duration.toFixed(1) + ' s. It should be the same recording as the bass stem, or the timing will not line up.');
    }
  }
  async function loadDrums(file) {
    try {
      state.drumsName = file.name;
      state.drums = null;
      syncControls();
      state.drumsBuffer = await dsp.decode(await file.arrayBuffer());
      if (state.pa) {
        await analyzeDrumsNow();
        retrackTempo();
        syncControls();
        recompute();
      }
    } catch (err) {
      console.error(err);
      setProgress(null);
      state.drumsName = '';
      alert('Could not read the track: ' + err.message);
      syncControls();
    }
  }

  // ---- a project's sync points --------------------------------------------------------
  // PROJECT.sync = [{ q, t }]: the chart's beat q (quarter notes from its start, all
  // choruses in a row) is at t seconds. With them the beat grid is numbered by the
  // chart: beat number state.lead + q, always, whatever the tempo tracking made of
  // the start. The points are where barlines are to begin with (each on the nearest
  // attack, if there is one within 60 ms); from there they can be moved like any other.
  const syncPoints = () => (PROJECT && PROJECT.sync && PROJECT.sync.length ? PROJECT.sync : null);
  function syncBpm() {
    const P = syncPoints();
    if (!P || P.length < 2) return null;
    const v = P.slice(1).map((p, i) => 60 * (p.q - P[i].q) / (p.t - P[i].t)).filter(b => b > 30 && b < 500).sort((a, b) => a - b);
    return v.length ? v[v.length >> 1] : null;
  }
  // number the tracked beats: the one nearest the first point becomes lead + its q
  function numberBeats(beats) {
    const f = syncPoints()[0], want = state.lead + Math.round(f.q);
    let i = 0;
    for (let k = 1; k < beats.length; k++) if (Math.abs(beats[k] - f.t) < Math.abs(beats[i] - f.t)) i = k;
    if (i >= want) return beats.slice(i - want);
    const per = beats.length > 8 ? (beats[8] - beats[0]) / 8 : 60 / (params.bpm || state.autoBpm);
    return Array.from({ length: want - i }, (_, k) => beats[0] - (want - i - k) * per).concat(Array.from(beats));
  }
  // The project's points as barlines. Opened again after they changed in Slowdowner:
  // the ones left as they were here follow, those moved here stay.
  function seedBarlines() {
    const P = syncPoints();
    if (!P) { state.lead = null; state.seed = []; return; }
    const bpb = params.beatsPerBar, old = state.lead != null ? state.seed : [];
    if (state.lead == null) {
      state.lead = bpb * Math.ceil(Math.max(0, P[0].t * (params.bpm || state.autoBpm) / 60 - P[0].q) / bpb + 1);
      // (barlines set before there were any points: each is some bar's start still)
      const map = PROJECT.map, was = Object.values(state.barlines);
      state.barlines = {};
      for (const t of was) {
        const bar = map.timeToQ(t) / bpb;
        if (Math.abs(bar - Math.round(bar)) < 0.25) state.barlines[Math.round(bar) + 1] = t;
      }
      state.barOrigin = state.lead;
    }
    const keyOfQ = q => (state.lead + q - state.barOrigin) / bpb + 1;
    const same = (a, b) => a.q === b.q && a.t === b.t;
    for (const s of old) if (!P.some(p => same(p, s)) && state.barlines[keyOfQ(s.q)] === s.s) delete state.barlines[keyOfQ(s.q)];
    const starts = TR.transcribe(state.pa, state.env, params).notes.filter(n => n.attack).map(n => n.start);
    state.seed = P.map(p => {
      const had = old.find(s => same(p, s));
      if (had) return had;
      const near = starts.reduce((a, t) => (Math.abs(t - p.t) < Math.abs(a - p.t) ? t : a), Infinity);
      const s = { q: p.q, t: p.t, s: Math.abs(near - p.t) < 0.06 ? near : p.t }, k = keyOfQ(p.q);
      if (Number.isInteger(k) && !(k in state.barlines)) state.barlines[k] = s.s;
      return s;
    });
  }
  // barlines that are not simply the project's points
  function ownBarlines() {
    const bpb = params.beatsPerBar, seeded = new Map((state.seed || []).map(s => [(state.lead + s.q - state.barOrigin) / bpb + 1, s.s]));
    return Object.keys(state.barlines).filter(k => seeded.get(+k) !== state.barlines[k]).length;
  }

  // ---- manual edits ---------------------------------------------------------------------
  // Edits are keyed by the note's detected start frame, so they survive parameter
  // changes as long as the note is still detected (within 2 frames). An edit holds
  // any of: midi (pitch), dStart (start moved, in ticks relative to where the note
  // was quantized) and len (written length in ticks).
  // inserted notes have their own id (several can share a start in a chord)
  const noteKey = n => (n.added ? 'a' + n.id : Math.round(n.start * state.pa.fps));
  function editFor(n) {
    const k = noteKey(n);
    if (n.added) return state.edits.has(k) ? k : null;
    for (let d = 0; d <= 2; d++) {
      if (state.edits.has(k + d)) return k + d;
      if (d && state.edits.has(k - d)) return k - d;
    }
    return null;
  }
  const keyOf = n => { const k = editFor(n); return k !== null ? k : noteKey(n); };
  function applyEdits(notes) {
    // hand-inserted notes join the detected ones; they are written as quarter notes
    // unless their length is edited
    if (state.added.length) {
      notes = notes.concat(state.added.map(a => ({
        start: a.start, end: a.end, midi: a.midi, pitch: a.midi, attack: true, added: true, id: a.id,
        ...(a.q != null ? { given: true, q: a.q, d: a.d, ghost: !!a.ghost, extra: a.extra } : {}),
      }))).sort((x, y) => x.start - y.start);
    }
    if (!state.edits.size && !state.added.length) return notes;
    const out = [];
    for (const n of notes) {
      const k = editFor(n);
      const e = k === null ? null : state.edits.get(k);
      if (e && e.del) continue;
      if (!e && !n.added) { out.push(n); continue; }
      const ed = e || {};
      const len = ed.len || (n.added && !n.given ? 12 : 0);
      out.push(Object.assign({}, n, {
        midi: ed.midi ?? n.midi, autoMidi: n.midi, manual: true, touched: !!e, ghost: ed.ghost ?? !!n.ghost,
        timing: ed.dStart || len ? { dStart: ed.dStart || 0, len, over: !!ed.over } : null,
      }));
    }
    return out;
  }
  // Notes that came with a file (state.added, with a q: quarter notes from the start of
  // the chart) are where they were written, whatever the recording says; what was heard
  // in those bars (state.given: { from, to }, in the same q) makes way for them.
  const isGiven = a => a.q != null;
  function placeGiven(notes, beats, p) {
    if (!state.given || state.lead == null) return notes;
    const bm = NT.makeBeatMap(beats), off = p.timingOffsetMs / 1000, { from, to } = state.given;
    return notes.filter(n => {
      if (n.added) return true;
      const q = bm.timeToBeat(n.start + off) - state.lead;
      return q < from - 0.25 || q >= to - 0.25; // (a little early still belongs to the beat)
    }).map(n => (n.given ? Object.assign({}, n, {
      tick: Math.round((state.lead + n.q) * NT.TPB), endTick: Math.round((state.lead + n.q + n.d) * NT.TPB),
      start: bm.beatToTime(state.lead + n.q) - off, end: bm.beatToTime(state.lead + n.q + n.d) - off,
    }) : n)).sort((a, b) => a.start - b.start);
  }
  const editsStoreKey = () => 'bassline-transcriber-edits|' + state.fileName + '|' + duration().toFixed(1);
  function saveEdits() {
    if (PROJECT) PROJECT.changed();
    else try {
      localStorage.setItem(editsStoreKey(), JSON.stringify({ edits: Array.from(state.edits.entries()), added: state.added, barlines: state.barlines, barOrigin: state.barOrigin }));
    } catch (e) { /* ignore */ }
    updateEditsBar();
  }
  function loadEdits() {
    state.edits = new Map();
    state.added = [];
    state.given = null;
    state.barlines = {};
    state.barOrigin = null;
    state.undo = [];
    state.selection = new Set();
    try {
      let saved = PROJECT ? PROJECT.work : JSON.parse(localStorage.getItem(editsStoreKey()) || 'null');
      state.lead = saved && saved.lead != null ? saved.lead : null;
      state.seed = (saved && saved.seed) || [];
      if (Array.isArray(saved)) saved = { edits: saved, added: [] }; // older format
      state.added = (saved && saved.added) || [];
      state.given = (saved && saved.given) || null;
      if (!saved && PROJECT && PROJECT.given) {
        state.given = { from: 0, to: PROJECT.given.totalQ, ...(PROJECT.given.keep || {}) };
        state.added = PROJECT.given.notes.map((n, i) => Object.assign({ id: i + 1, start: 0, end: 0 }, n));
        state.partFromFile = true;
      }
      state.barlines = (saved && saved.barlines) || {};
      state.barOrigin = saved && saved.barOrigin != null ? saved.barOrigin : null;
      state.added.forEach((a, i) => { if (a.id == null) a.id = i + 1; });
      // even older saves stored just a pitch number per note
      if (saved) state.edits = new Map(saved.edits.map(([k, v]) => [k, typeof v === 'number' ? { midi: v } : v]));
    } catch (e) { /* ignore */ }
    seedBarlines();
    updateEditsBar();
  }
  // changes: [{ src, midi?, dStart?, len? }] applied as one undoable step
  // every edit action stores a snapshot of all edits, so Undo restores it exactly
  const snapshot = () => ({ edits: new Map(Array.from(state.edits, ([k, v]) => [k, Object.assign({}, v)])),
    added: state.added.map(a => Object.assign({}, a)), barlines: Object.assign({}, state.barlines), barOrigin: state.barOrigin });
  function commitEdits() { saveEdits(); recompute(true); }
  function applyEditBatch(changes) {
    if (!changes.length) return;
    state.undo.push(snapshot());
    for (const c of changes) {
      const key = keyOf(c.src);
      const prev = state.edits.has(key) ? Object.assign({}, state.edits.get(key)) : null;
      const e = Object.assign({}, prev || {});
      if ('midi' in c) {
        const auto = c.src.manual ? c.src.autoMidi : c.src.midi;
        if (c.midi === auto) delete e.midi; else e.midi = c.midi;
      }
      if ('dStart' in c) { if (c.dStart) e.dStart = c.dStart; else delete e.dStart; }
      if ('len' in c) { if (c.len) e.len = c.len; else delete e.len; }
      if (c.del) e.del = true;
      if ('ghost' in c) { if (c.ghost) e.ghost = true; else if (c.src.given) e.ghost = false; else delete e.ghost; }
      if ('over' in c) { if (c.over) e.over = true; else delete e.over; }
      if (Object.keys(e).length) state.edits.set(key, e); else state.edits.delete(key);
    }
    commitEdits();
  }
  function undoEdit() {
    const u = state.undo.pop();
    if (!u) return;
    state.edits = u.edits;
    state.added = u.added;
    state.barlines = u.barlines || {};
    state.barOrigin = u.barOrigin != null ? u.barOrigin : null;
    commitEdits();
  }
  // ---- barlines moved by hand ----------------------------------------------------------
  // A moved barline pins the downbeat of bar k to a time. Only the bar before it and
  // the bar it starts are re-spaced: their beats are spread between the (possibly
  // moved) neighbouring barlines, following the tracked tempo curve.
  function applyBarlines(beats, barStartBeat, bpb) {
    const keys = Object.keys(state.barlines).map(Number);
    if (!keys.length) return beats;
    const bm = NT.makeBeatMap(beats);
    const out = beats.slice();
    const barTime = k => state.barlines[k] ?? bm.beatToTime(barStartBeat + (k - 1) * bpb);
    const bars = new Set();
    for (const k of keys) { if (k > 1) bars.add(k - 1); bars.add(k); }
    for (const j of bars) {
      const i0 = bm.timeToBeat(barTime(j)), i1 = bm.timeToBeat(barTime(j + 1));
      if (!(i1 > i0)) continue;
      for (let m = 0; m < bpb; m++) {
        const idx = barStartBeat + (j - 1) * bpb + m;
        if (idx >= 0 && idx < out.length) out[idx] = bm.beatToTime(i0 + m * (i1 - i0) / bpb);
      }
    }
    return out;
  }
  // Move barline k to time t. With `withEarlier`, the barlines before it (back to the
  // previous moved barline, or bar 1) move by the same number of beats.
  function setBarline(k, t, withEarlier) {
    const sc = state.result.score, bm = sc.beatMap, bpb = sc.bpb;
    state.undo.push(snapshot());
    const cur = j => bm.beatToTime(sc.barStartBeat + (j - 1) * bpb);
    if (withEarlier) {
      const d = bm.timeToBeat(t) - bm.timeToBeat(cur(k));
      let j0 = 1;
      for (const kk of Object.keys(state.barlines).map(Number)) if (kk < k && kk + 1 > j0) j0 = kk + 1;
      for (let j = j0; j < k; j++) state.barlines[j] = bm.beatToTime(bm.timeToBeat(cur(j)) + d);
    }
    state.barlines[k] = t;
    commitEdits();
  }
  // T while playing: tap the downbeats. The first tap anchors the nearest barline, the
  // following taps the next bars in turn; each tap snaps to a bass attack within 70 ms.
  let tapSession = null;
  function tapBarline() {
    if (!playing || !state.result) return;
    const sc = state.result.score, bm = sc.beatMap, bpb = sc.bpb;
    let t = currentPos();
    let near = null;
    for (const n of state.result.notes) if (Math.abs(n.start - t) < 0.07 && (!near || Math.abs(n.start - t) < Math.abs(near.start - t))) near = n;
    if (near) t = near.start;
    const barAt = (bm.timeToBeat(t) - sc.barStartBeat) / bpb + 1;
    const k = tapSession && Math.abs(barAt - tapSession.next) < 0.75 ? tapSession.next : Math.round(barAt);
    if (k < 1) return;
    if (!tapSession) state.undo.push(snapshot());
    state.barlines[k] = t;
    tapSession = { next: k + 1 };
    saveEdits();
    recompute(true);
    flashEditsBar(`Tapped bar ${k}`);
  }

  function resetBarline(k) {
    if (!(k in state.barlines)) return;
    state.undo.push(snapshot());
    delete state.barlines[k];
    commitEdits();
  }

  // Insert a quarter note at an absolute tick and pitch.
  function insertNote(tick, midi) {
    state.undo.push(snapshot());
    const sc = state.result.score;
    const start = timeOfTick(tick), end = timeOfTick(tick + NT.TPB);
    const id = state.added.reduce((m, a) => Math.max(m, a.id || 0), 0) + 1;
    state.added.push({ id, start, end, midi });
    state.selection = new Set(['a' + id]);
    commitEdits();
    blip(midi);
  }
  // Delete the selected notes: inserted ones are removed, detected ones are hidden.
  // remove notes from the score: inserted ones are dropped, detected ones hidden
  function removeEvents(evs) {
    for (const ev of evs) {
      if (ev.src.added && !ev.src.given) {
        state.added = state.added.filter(a => a.id !== ev.src.id);
        const k = editFor(ev.src);
        if (k !== null) state.edits.delete(k);
      } else {
        const key = keyOf(ev.src);
        state.edits.set(key, Object.assign({}, state.edits.get(key) || {}, { del: true }));
      }
    }
  }
  function deleteSelection() {
    const evs = selectedEvents();
    if (!evs.length) return;
    state.undo.push(snapshot());
    removeEvents(evs);
    state.selection = new Set();
    commitEdits();
  }

  // ---- copy / paste --------------------------------------------------------------------
  // The clipboard holds the selected notes relative to the first one (ticks), plus the
  // span from the first start to the last end. Paste puts them at the playhead (snapped
  // to an eighth), replacing every note that starts inside that span.
  let clipboard = null;
  function flashEditsBar(msg) {
    $('edits-count').textContent = msg;
    clearTimeout(flashEditsBar.t);
    flashEditsBar.t = setTimeout(updateEditsBar, 2500);
  }
  function copySelection() {
    const evs = selectedEvents();
    if (!evs.length) return false;
    const base = Math.min(...evs.map(ev => ev.start));
    clipboard = {
      notes: evs.map(ev => ({ dt: ev.start - base, len: ev.end - ev.start, midi: ev.midi })),
      span: Math.max(...evs.map(ev => ev.end)) - base,
    };
    flashEditsBar(`Copied ${evs.length} note${evs.length > 1 ? 's' : ''} (${clipboard.span / NT.TPB} beats). Place the playhead and press Ctrl+V`);
    return true;
  }
  function cutSelection() {
    if (copySelection()) { const n = clipboard.notes.length; deleteSelection(); flashEditsBar(`Cut ${n} note${n > 1 ? 's' : ''}. Place the playhead and press Ctrl+V`); }
  }
  function pasteAtPlayhead() {
    if (!clipboard || !state.result) return;
    const sc = state.result.score, base = sc.barStartBeat * NT.TPB;
    // playhead -> nearest eighth position (absolute tick)
    const t = (playing ? currentPos() : playPos) + params.timingOffsetMs / 1000;
    const b = sc.beatMap.timeToBeat(t), beat = Math.floor(b), frac = b - beat;
    const and = swingGrid() ? effSwing() : 0.5;
    const opts = [[0, 0], [and, 6], [1, 12]];
    let best = opts[0];
    for (const o of opts) if (Math.abs(frac - o[0]) < Math.abs(frac - best[0])) best = o;
    const T0 = beat * NT.TPB + best[1], T1 = T0 + clipboard.span;
    state.undo.push(snapshot());
    removeEvents(sc.events.filter(ev => ev.start + base >= T0 && ev.start + base < T1));
    let id = state.added.reduce((m, a) => Math.max(m, a.id || 0), 0);
    state.selection = new Set();
    for (const n of clipboard.notes) {
      id++;
      const s0 = T0 + n.dt;
      state.added.push({ id, start: timeOfTick(s0), end: timeOfTick(s0 + n.len), midi: n.midi });
      state.edits.set('a' + id, { len: n.len });
      state.selection.add('a' + id);
    }
    commitEdits();
    flashEditsBar(`Pasted ${clipboard.notes.length} note${clipboard.notes.length > 1 ? 's' : ''} at bar ${Math.floor((T0 - base) / (sc.bpb * NT.TPB)) + 1}`);
  }
  function updateEditsBar() {
    if (state.selection && state.selection.size) state.restSel = null; // notes and a rest are never both selected
    const nb = ownBarlines();
    const n = state.edits.size + state.added.filter(a => !isGiven(a)).length + nb, sel = state.selection ? state.selection.size : 0;
    $('edits-count').textContent = (n ? n + ' edit' + (n > 1 ? 's' : '') : 'No edits') +
      (sel ? ` · ${sel} selected (3/4/5/6 eighth/quarter/half/whole, ↑/↓ semitone, Ctrl+↑/↓ octave, Q/E snap, Delete removes)`
        : state.restSel != null && state.result && activeRest() ? ' · rest selected (3/4/5/6 or Alt+←/→ set its length)'
        : '. Click a note to select, Shift+click to insert');
    $('snap-quarter').disabled = $('snap-eighth').disabled = !sel;
    $('undo-edit').disabled = !state.undo.length;
    $('clear-edits').disabled = !n;
  }
  $('undo-edit').onclick = undoEdit;
  $('clear-edits').onclick = () => {
    const n = state.edits.size + state.added.filter(a => !isGiven(a)).length + ownBarlines();
    if (!n || !confirm('Remove all ' + n + ' edits (including inserted notes and moved barlines)?')) return;
    state.undo.push(snapshot());
    state.edits = new Map();
    state.added = state.added.filter(isGiven); // (as they are in the file)
    state.barlines = {};
    if (syncPoints()) { state.lead = null; state.seed = []; seedBarlines(); }
    commitEdits();
  };

  // ---- rests ---------------------------------------------------------------------------
  // A rest is selected by its start (score tick, as written in the sheet). It counts only
  // while no notes are selected. Its length runs to the next note; changing it moves that
  // next note's start (the note keeps its end).
  function restPieces() {
    const sc = state.result && state.result.score;
    if (!sc) return [];
    const mT = sc.bpb * NT.TPB, out = [];
    sc.measures.forEach((m, mi) => { for (const it of m.items) if (it.rest) out.push({ start: mi * mT + it.start, end: mi * mT + it.start + it.dur }); });
    return out;
  }
  function restInfo(start) {
    const sc = state.result.score;
    const piece = restPieces().find(r => r.start === start);
    if (!piece) return null;
    const nexts = sc.events.filter(ev => !ev.cont && ev.start >= piece.end);
    const gapEnd = nexts.length ? Math.min(...nexts.map(ev => ev.start)) : null;
    return { start, end: piece.end, gapEnd, next: gapEnd === null ? [] : nexts.filter(ev => ev.start === gapEnd) };
  }
  const activeRest = () => (state.restSel != null && !state.selection.size && state.result ? restInfo(state.restSel) : null);
  function selectRest(start) {
    state.selection = new Set();
    state.restSel = start;
    updateEditsBar();
  }
  function restAtTick(tick) { return restPieces().find(r => r.start <= tick && tick < r.end) || null; }
  const relTickTime = rel => timeOfTick(rel + state.result.score.barStartBeat * NT.TPB);
  // set the selected rest to `len` ticks: the next note now starts at rest start + len
  function setRestLength(len) {
    const r = activeRest();
    if (!r) return;
    if (r.gapEnd === null) { flashEditsBar('This rest runs to the end: there is no next note to move'); return; }
    const newStart = r.start + Math.max(6, len);
    const changes = [];
    for (const ev of r.next) {
      const end = heldEnd(ev);
      if (newStart > end - 6) { flashEditsBar('The next note is too short to start that late'); return; }
      const t = ev.src.timing || { dStart: 0, len: 0 };
      changes.push({ src: ev.src, dStart: t.dStart + (newStart - ev.start), len: end - newStart });
    }
    if (changes.length) applyEditBatch(changes);
  }
  // number keys: 3 = eighth, 4 = quarter, 5 = half, 6 = whole
  const LENGTH_KEYS = { 3: 6, 4: 12, 5: 24, 6: 48 };
  function setSelectionLength(len) {
    const evs = selectedEvents();
    if (evs.length) { applyEditBatch(evs.map(ev => ({ src: ev.src, len, over: true }))); return; }
    if (activeRest()) setRestLength(len);
  }

  // ---- selection -----------------------------------------------------------------------
  function isSelected(n) {
    if (!state.selection || !state.selection.size) return false;
    const k = noteKey(n);
    if (n.added) return state.selection.has(k);
    for (let d = -2; d <= 2; d++) if (state.selection.has(k + d)) return true;
    return false;
  }
  function selectOnly(n) { state.selection = new Set(n ? [keyOf(n)] : []); state.restSel = null; updateEditsBar(); }
  function toggleSelect(n) {
    const k = keyOf(n);
    if (n.added) {
      if (state.selection.has(k)) state.selection.delete(k); else state.selection.add(k);
      updateEditsBar();
      return;
    }
    if (isSelected(n)) {
      const nk = noteKey(n);
      for (let d = -2; d <= 2; d++) state.selection.delete(nk + d);
      state.selection.delete(k);
    } else state.selection.add(k);
    updateEditsBar();
  }
  // selected notes (a held note's tied continuations count as part of it, not separately)
  const selectedEvents = () => (state.result ? state.result.score.events.filter(ev => !ev.cont && isSelected(ev.src)) : []);
  // where a note really ends: the end of its last tied continuation, if it has any
  const heldEnd = ev => Math.max(ev.end, ...state.result.score.events.filter(o => o.cont && o.src === ev.src && o.midi === ev.midi).map(o => o.end));
  // Snap the selected notes' starts and lengths to a grid of `unit` ticks
  // (12 = quarter, 6 = eighth); lengths are at least one unit. A note goes to the
  // nearest free grid position (its own beat on a tie) and never displaces another
  // note; if both neighbouring positions are taken it is merged away (deleted).
  function snapSelection(unit) {
    const sc = state.result && state.result.score;
    const evs = selectedEvents().sort((a, b) => a.start - b.start);
    if (!sc || !evs.length) return;
    const base = sc.barStartBeat * NT.TPB;
    const sel = new Set(evs.map(ev => ev.src));
    const taken = new Set(sc.events.filter(ev => !sel.has(ev.src)).map(ev => ev.start + base));
    const changes = [];
    // notes already on the grid keep their place first, so off-grid notes can't push them around
    const onGrid = ev => (ev.start + base) % unit === 0;
    for (const ev of evs) if (onGrid(ev)) taken.add(ev.start + base);
    for (const ev of evs) {
      const absStart = ev.start + base;
      const down = Math.floor(absStart / unit) * unit, up = down + unit;
      const order = absStart - down <= up - absStart ? [down, up] : [up, down];
      const target = onGrid(ev) ? absStart : order.find(t => !taken.has(t));
      if (target === undefined) { changes.push({ src: ev.src, del: true }); continue; }
      taken.add(target);
      const len = Math.max(unit, Math.round((ev.end - ev.start) / unit) * unit);
      if (target === absStart && len === ev.end - ev.start) continue;
      const t = ev.src.timing || { dStart: 0, len: 0 };
      changes.push({ src: ev.src, dStart: t.dStart + (target - absStart), len });
    }
    applyEditBatch(changes);
  }
  $('snap-quarter').onclick = () => snapSelection(12);
  $('snap-eighth').onclick = () => snapSelection(6);

  // Move the selected notes an eighth earlier/later (keeping their length), or make
  // them an eighth shorter/longer (at least an eighth long).
  // A move goes to the next grid step in that direction (an eighth, or a quarter when
  // the shortest note value is a quarter), so an off-grid note lands on the grid. The
  // notes stay selected and the playhead follows them.
  function nudgeSelection(dir, mode) {
    const evs = selectedEvents();
    if (!evs.length) return;
    const step = params.shortestNote === 'quarter' ? 12 : 6;
    const lead = evs.reduce((a, b) => (b.start < a.start ? b : a));
    const shift = dir > 0 ? (Math.floor(lead.start / step) + 1) * step - lead.start
      : (Math.ceil(lead.start / step) - 1) * step - lead.start;
    applyEditBatch(evs.map(ev => {
      const t = ev.src.timing || { dStart: 0, len: 0 };
      // a note already lengthened by hand keeps counting from its own length (its tied
      // continuations are cut into chord-sized pieces, so their ends say less)
      const len = t.over && t.len ? t.len : heldEnd(ev) - ev.start;
      if (mode === 'move') return { src: ev.src, dStart: t.dStart + shift, len };
      // a length change may run over the notes that follow (they give way)
      return { src: ev.src, len: Math.max(step, len + step * dir), over: true };
    }));
    if (mode === 'move' && !playing) {
      const moved = selectedEvents();
      if (moved.length) {
        const sc = state.result.score;
        const first = moved.reduce((a, b) => (b.start < a.start ? b : a));
        playPos = Math.max(0, sc.beatMap.beatToTime(first.perfStart) - params.timingOffsetMs / 1000);
        updateTime();
        moveSheetCursor(playPos);
        drawRoll();
      }
    }
  }

  // X: toggle the selected notes between normal and ghost (dead) notes
  function toggleGhost() {
    const evs = selectedEvents();
    if (!evs.length) return;
    const allGhost = evs.every(ev => ev.src.ghost);
    applyEditBatch(evs.map(ev => ({ src: ev.src, ghost: !allGhost })));
  }

  function transposeSelection(delta) {
    const evs = selectedEvents();
    if (!evs.length) return;
    applyEditBatch(evs.map(ev => ({ src: ev.src, midi: ev.midi + delta })));
    blip(evs[0].midi + delta);
  }

  // ---- pipeline -------------------------------------------------------------------
  let timer = null;
  function schedule() {
    if (!state.pa) return;
    clearTimeout(timer);
    timer = setTimeout(() => recompute(), 150);
  }

  // Median position of off-beat attacks within the beat (0.5 = straight, 0.67 = triplet swing).
  function estimateSwing(notes, beats) {
    const bm = NT.makeBeatMap(beats), f = [];
    for (const n of notes) {
      if (n.attack === false) continue;
      const b = bm.timeToBeat(n.start), x = b - Math.floor(b);
      if (x > 0.38 && x < 0.85) f.push(x);
    }
    if (f.length < 20) return 0.6;
    f.sort((a, c) => a - c);
    return Math.max(0.5, Math.min(0.72, Math.round(f[f.length >> 1] * 100) / 100));
  }
  // the beat grid with the barlines set by hand (counted from beat `origin`) where they were put
  function pinBarlines(b, origin, p, bpm) {
    if (!p.retrackAnchors) return applyBarlines(b, origin, p.beatsPerBar);
    const anchors = Object.entries(state.barlines).map(([k, t]) => ({ idx: origin + (+k - 1) * p.beatsPerBar, t }));
    return dsp.retrackWithAnchors(beatEnvelope(), state.pa.fps, b, anchors, bpm, p.beatTightness);
  }
  let trCache = { key: '', pa: null, base: null };
  function recompute(fromEdit = false) {
    if (!state.pa) return;
    const p = Object.assign({}, params);
    const t0 = performance.now();
    // pitch tracking/segmentation only depends on the parameters, not on hand edits
    const trKey = JSON.stringify(p);
    if (trCache.key !== trKey || trCache.pa !== state.pa) {
      const t = TR.transcribe(state.pa, state.env, p);
      trCache = { key: trKey, pa: state.pa, base: { notes: t.notes, onsets: t.onsets, pitch: t.pitch, detectedTuning: t.detectedTuning, tuning: t.tuning } };
    }
    const tr = Object.assign({}, trCache.base);
    tr.notes = applyEdits(tr.notes);
    const bpm = p.bpm || state.autoBpm;
    const drums = p.useDrums ? state.drums : null;
    const bk = bpm.toFixed(3) + '|' + p.beatTightness + '|' + (drums ? state.drumsName : '');
    if (bk !== state.beatsKey) {
      let beats = dsp.trackBeats(beatEnvelope(), state.pa.fps, bpm, p.beatTightness);
      state.halfBeatRegions = [];
      if (drums) {
        const hb = dsp.halfBeatCheck(beats, drums.high, state.pa.fps);
        beats = hb.beats;
        state.halfBeatRegions = hb.regions;
      }
      state.beats = beats;
      state.beatsKey = bk;
    }
    let b = state.beats;
    const synced = state.lead != null;
    if (synced) {
      b = numberBeats(b);
      if (Object.keys(state.barlines).length) b = pinBarlines(b, state.barOrigin, p, bpm);
    }
    // swing feel: where the off-beat attacks actually fall within the beat
    if (p.swingPos === null) p.swingPos = estimateSwing(tr.notes.filter(n => !n.given), b);
    tr.notes = placeGiven(tr.notes, b, p);
    if (state.given && synced) p.givenTicks = [state.given.from, state.given.to].map(q => Math.round((state.lead + q) * NT.TPB));
    const chart = state.chart;
    let notes = tr.notes, opts = {}, place = null, chartInfo = '', chartStartBar = null, fit = null, gridEdits = [];
    if (chart) {
      let beatMap = NT.makeBeatMap(b);
      if (synced) place = { phase: state.lead, loop: p.chartLoop };
      else if (p.chartAlign === 'auto') {
        place = { phase: CH.alignChart(notes, beatMap, chart, p.chartLoop).phase, loop: p.chartLoop };
        if (p.chartFixGrid && p.chartLoop) {
          const ref = CH.refineBeatGrid(notes, b, chart, place.phase, p.beatsPerBar);
          if (ref.edits.length || ref.phase !== place.phase) {
            b = ref.beats;
            place.phase = ref.phase;
            beatMap = NT.makeBeatMap(b);
          }
          gridEdits = ref.edits;
        }
        // the user's offset goes on top, after the grid check (which could otherwise undo it)
        place.phase += p.chartOffsetBeats;
      } else {
        const pre = NT.buildScore(notes, b, p);
        place = { phase: pre.barStartBeat + (p.chartStartBar - 1) * p.beatsPerBar + p.chartOffsetBeats, loop: p.chartLoop };
      }
      place.fillStart = p.chartFillStart;
      place.fillEnd = p.chartFillEnd;
      place.bpb = p.beatsPerBar;
      notes = CH.pullToChordTones(notes, beatMap, chart, place, p.chordPull);
      fit = CH.fitOf(notes, beatMap, chart, place);
      opts = {
        barPhase: place.phase,
        chordEvents: (from, to) => CH.chordEvents(chart, place, from, to),
        markEvents: (from, to) => CH.markEvents(chart, place, from, to),
        chorusEvents: (from, to) => CH.chorusEvents(chart, place, from, to),
      };
    }
    const keyFifths = p.keyFifths !== 'auto' ? p.keyFifths
      : chart && chart.keyFifths ? chart.keyFifths : TR.estimateKey(notes); // charts in C often just lack a key
    if (synced) Object.assign(opts, { barPhase: state.lead, startBeat: state.lead });
    let anchorOrigin = null;
    if (synced) anchorOrigin = state.barOrigin;
    else if (Object.keys(state.barlines).length) {
      // barlines moved or tapped by hand: anchors for re-tracking the grid (or, with
      // re-tracking off, re-spacing just the bars next to them); bar numbering is kept
      // barline numbers count from state.barOrigin, the beat that bar 1 started on when
      // they were set, so each one keeps pinning the same beat
      const pre = NT.buildScore(notes, b, p, opts);
      if (state.barOrigin == null || ((state.barOrigin - pre.barStartBeat) % p.beatsPerBar)) state.barOrigin = pre.barStartBeat;
      anchorOrigin = state.barOrigin;
      b = pinBarlines(b, anchorOrigin, p, bpm);
      if (opts.barPhase == null) opts = Object.assign({}, opts, { barPhase: anchorOrigin });
    }
    const score = NT.buildScore(notes, b, p, opts);
    if (anchorOrigin != null && score.barStartBeat !== anchorOrigin) {
      // the new grid gained or lost a pickup bar: renumber the barlines to match the score
      const m = Math.round((anchorOrigin - score.barStartBeat) / p.beatsPerBar);
      const moved = {};
      for (const [k, t] of Object.entries(state.barlines)) moved[+k + m] = t;
      state.barlines = moved;
      state.barOrigin = score.barStartBeat;
      if (tapSession) tapSession.next += m;
      saveEdits();
    } else if (anchorOrigin == null) state.barOrigin = score.barStartBeat;
    if (chart) {
      const T = chart.totalBeats;
      const k = Math.ceil((score.barStartBeat - place.phase) / T);
      chartStartBar = Math.round((place.phase + k * T - score.barStartBeat) / p.beatsPerBar) + 1;
      const pulled = notes.filter(n => n.pulled).length;
      chartInfo = (synced ? 'Placed by the project’s sync points' : p.chartAlign === 'manual' ? `Chart bar 1 at score bar ${p.chartStartBar}` : `Chart starts at bar ${chartStartBar}`) +
        (p.chartLoop ? `, repeats every ${chart.bars} bars` : '') +
        ` · ${Math.round(fit * 100)}% of notes are chord tones` + (pulled ? ` · ${pulled} pitches nudged` : '') +
        (gridEdits.length ? ' · beat grid corrected at ' + gridEdits.map(e => fmtTime(e.time) + ' (' + (e.change > 0 ? '+' : '−') + '1 beat)').join(', ') : '');
    }
    const title = p.title || (PROJECT && PROJECT.name) || (chart && chart.title) || state.fileName.replace(/\.[^.]+$/, '').replace(/_bass_split.*$/i, '');
    state.xmlParams = Object.assign({}, p, { keyFifths, showChords: p.showChords && !!chart, showMarks: p.showMarks && !!chart, showChorus: p.showChorus && !!chart, showDegrees: p.showDegrees && !!chart });
    state.xmlMeta = { title, bpm, instrument: p.instrument, times: timeLabels(score, p) };
    state.part = partOf(score);
    syncPart(score);
    state.xml = NT.toMusicXML(score, state.xmlParams, state.xmlMeta, null, state.part);
    state.result = Object.assign(tr, { score, bpm, place, chartInfo, chartStartBar, fit, beats: b, swingPos: p.swingPos });
    state.keyFifths = keyFifths;
    syncControls();
    updateTime();
    drawRoll();
    $('export-btn').disabled = !score.measures.length;
    const nNotes = score.events.length;
    $('stats').innerHTML = [
      ['Notes', nNotes], ['Measures', score.measures.length], ['Tempo', bpm.toFixed(1) + ' bpm'],
      ['Tuning', (tr.tuning * 100 >= 0 ? '+' : '') + Math.round(tr.tuning * 100) + '¢'],
      ['Key', keyName(keyFifths)]].concat(chart ? [['Chord fit', Math.round(fit * 100) + '%']] : []).concat([['Analysis', Math.round(performance.now() - t0) + ' ms']]).map(([k, v]) => `<span><b>${k}</b> ${v}</span>`).join('');
    renderSheet();
  }

  // ---- how much of the recording goes in the sheet ----
  // The whole recording is always listened to and can be corrected; this is what is
  // written down of it: choruses, or bars where no chords say where a chorus starts.
  // choices: [{ n (its number), from, to (bars, counted from 0) }]
  function partChoices(score) {
    const n = score.measures.length, at = [];
    score.measures.forEach((m, k) => { if (m.chorus) at.push({ n: m.chorus.n, from: k }); });
    if (!at.length) return score.measures.map((_, k) => ({ n: k + 1, from: k, to: k + 1 }));
    at.forEach((c, i) => { c.to = i + 1 < at.length ? at[i + 1].from : n; });
    const last = at[at.length - 1], once = state.chart && !params.chartLoop ? last.from + Math.ceil(state.chart.totalBeats / score.bpb) : n;
    if (once < last.to) { at.push({ n: last.n + 1, label: 'After', from: once, to: n }); last.to = once; } // (the form isn't repeated)
    return at;
  }
  const partKeys = score => (score.measures.some(m => m.chorus) ? ['chorusFrom', 'chorusTo'] : ['barFrom', 'barTo']);
  function partOf(score) {
    const all = { from: 0, to: score.measures.length }, [a, b] = partKeys(score);
    if (state.partFromFile && all.to) { // (first time: just the bars the file has)
      state.partFromFile = false;
      const bar = q => Math.round((state.lead + q - score.barStartBeat) / score.bpb);
      if (b === 'barTo') { params.barFrom = bar(state.given.from) + 1; params.barTo = Math.min(all.to, bar(state.given.to)); }
    }
    if (!PROJECT || !all.to || !params[b]) return Object.assign(all, { body: 0, base: 0 });
    const list = partChoices(score), last = list.length - 1, i = list.findIndex(c => c.n >= params[a]), j = list.findIndex(c => c.n >= params[b]);
    const from = i < 0 ? last : i, to = j < 0 ? last : j;
    const body = list[from].from, part = { from: body, to: list[Math.max(from, to)].to, body, base: 0 };
    if (params.intro !== 'hide' && hasIntro(score, list, body)) {
      if (params.intro === 'bars' && introHeard(score)) part.from = part.body = 0;
      else {
        const n = introBars(score, body);
        part.from = body - n;
        part.rest = params.intro === 'rest' && n > 1;
      }
    }
    // (a later chorus: the project shows the ones before it too, from the first)
    part.base = standsAlone() ? part.from : Math.min(part.from, list[0].from);
    return part;
  }
  // Bars before the sheet's first. What was played there can be written down too, a
  // pickup for instance, unless the notes came with a file (those bars are empty then).
  const introHeard = score => partKeys(score)[0] === 'chorusFrom' && !state.given;
  function hasIntro(score, list, body) {
    if (list[0].from ? body !== list[0].from : partKeys(score)[0] === 'chorusFrom') return false; // (a later chorus: no intro)
    return introHeard(score) ? body > 0 : introBars(score, body) > 0;
  }
  // how many of them are whole bars of the recording
  function introBars(score, body) {
    let k = 0;
    while (k < body && score.beatMap.beatToTime(score.barStartBeat + k * score.bpb) - params.timingOffsetMs / 1000 < -0.1) k++;
    return body - k;
  }
  // A part with nothing around it to show (no chords that go on, chorus after chorus) is
  // a piece of its own: its bars count from 1, and the project shows no others.
  const standsAlone = () => !!PROJECT && !(state.chart && params.chartLoop);
  function syncPart(score) {
    const list = PROJECT ? partChoices(score) : [], [a, b] = partKeys(score), part = state.part;
    $('part-bar').hidden = !list.length;
    if (!list.length) return;
    $('part-label').textContent = a === 'chorusFrom' ? 'Choruses' : 'Bars';
    const now = [list.find(c => c.to > part.body), list.find(c => c.to >= part.to)];
    [$('part-from'), $('part-to')].forEach((sel, k) => {
      const key = list.map(c => c.label || c.n).join();
      if (sel.dataset.key !== key) { sel.replaceChildren(...list.map(c => new Option(c.label || c.n, c.n))); sel.dataset.key = key; }
      sel.value = String(now[k].n);
      sel.onchange = () => {
        let from = +$('part-from').value, to = +$('part-to').value;
        if (from > to) { if (k) from = to; else to = from; }
        const all = !list[0].from && from === list[0].n && to === list[list.length - 1].n; // (then also what an edit adds later)
        params[a] = all ? 0 : from;
        params[b] = all ? 0 : to;
        saveParams();
        schedule();
      };
    });
    const intro = $('part-intro');
    $('part-intro-bar').hidden = !hasIntro(score, list, part.body || list[0].from);
    intro.value = params[b] ? params.intro : 'bars';
    intro.onchange = () => {
      params.intro = intro.value;
      if (!params[b]) { params[a] = list[0].n; params[b] = list[list.length - 1].n; }
      saveParams();
      schedule();
    };
    const bars = part.to - part.body, whole = bars === score.measures.length, empty = part.body - part.from;
    $('part-note').textContent = whole ? `The whole recording, ${bars} bars` : `${bars} of ${score.measures.length} bars go in the sheet${empty ? (part.rest ? `, after a rest of ${empty} bars` : `, after ${empty} empty bar${empty > 1 ? 's' : ''}`) : ''}. Your corrections in the others are kept.`;
  }

  // "@1:23" for every so many bars (params.timeEvery), counted from the bar each chorus
  // starts in, also backwards over an intro: measure index -> text
  function timeLabels(score, p) {
    const out = {}, every = Math.round(p.timeEvery) || 0;
    if (every < 1) return out;
    let from = Math.max(0, score.measures.findIndex(m => m.chorus));
    for (let k = 0; k < score.measures.length; k++) {
      if (score.measures[k].chorus) from = k;
      if ((k - from) % every) continue;
      const t = score.beatMap.beatToTime(score.barStartBeat + k * score.bpb) - p.timingOffsetMs / 1000 + 1e-3;
      if (t >= 0) out[k] = '@' + Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0'); // (as a player shows it)
    }
    return out;
  }

  // ---- sheet music (OpenSheetMusicDisplay), drawn in chunks of a few bars ----------
  // OSMD lays out a whole document at once, which takes seconds for a long tune.
  // The sheet is therefore split into independent chunks; after a change only the
  // chunks whose MusicXML differs are redrawn, yielding between chunks so the page
  // stays responsive.
  const CHUNK_BARS = 8;
  const sheetEl = $('sheet');
  const sheetWrap = document.querySelector('.sheet');
  let chunks = [];          // { from, to, xml, div, osmd, stamps }
  let renderGen = 0;        // bumped per render pass; an outdated pass stops early
  let activeChunk = -1, cursorIdx = 0;
  let rollActiveAt = 0, overRoll = false; // (kept for the roll's pointer handlers)

  function chunkStamps(sc, from, to) {
    // one cursor stop per written note/rest, in quarter beats from the chunk start
    const st = [];
    for (let mi = from; mi < to; mi++) {
      if (mi < state.part.body) { st.push((mi - from) * sc.bpb); continue; } // (empty)
      for (const it of sc.measures[mi].items) st.push(((mi - from) * sc.bpb * NT.TPB + it.start) / NT.TPB);
    }
    return st;
  }

  // Selected notes are highlighted in the sheet too: an overlay box on each selected
  // notehead (tied continuations included). Redrawn when the selection or the sheet changes.
  let sheetSelSig = null, sheetLayoutGen = 0;
  function markSheetSelection() {
    if (!state.result) return;
    const rest = activeRest();
    const sig = Array.from(state.selection).sort().join(',') + '|' + (rest ? rest.start : '') + '|' + sheetLayoutGen;
    if (sig === sheetSelSig) return;
    sheetSelSig = sig;
    const sc = state.result.score;
    const sel = sc.events.filter(ev => isSelected(ev.src));
    if (rest) sel.push({ start: rest.start, end: rest.end, restMark: true });
    for (const c of chunks) {
      let layer = c.div.querySelector(':scope > .sel-layer');
      if (!sel.length || !c.osmd || !c.osmd.GraphicSheet || c.xml === null) { if (layer) layer.innerHTML = ''; continue; }
      const lo = c.from * sc.bpb * NT.TPB, hi = c.to * sc.bpb * NT.TPB;
      const here = sel.filter(ev => ev.end > lo && ev.start < hi);
      if (!here.length) { if (layer) layer.innerHTML = ''; continue; }
      const svg = c.div.querySelector('svg');
      if (!svg) continue;
      if (!layer) { layer = document.createElement('div'); layer.className = 'sel-layer'; c.div.appendChild(layer); }
      const dr = c.div.getBoundingClientRect(), sr = svg.getBoundingClientRect();
      const ox = sr.left - dr.left, oy = sr.top - dr.top, unit = 10 * (c.osmd.zoom || 1);
      // the drawn noteheads (screen boxes, relative to the chunk), to wrap the box around
      const heads = Array.from(svg.querySelectorAll('.vf-notehead')).map(el => {
        const r = el.getBoundingClientRect();
        return { x: r.left - dr.left, y: r.top - dr.top, w: r.width, h: r.height };
      }).filter(r => r.w > 0);
      let html = '';
      c.osmd.GraphicSheet.MeasureList.forEach((staves, i) => {
        const gm = staves && staves[0];
        if (!gm) return;
        for (const se of gm.staffEntries) {
          const tick = (c.from + i) * sc.bpb * NT.TPB + Math.round(se.relInMeasureTimestamp.RealValue * 4 * NT.TPB);
          if (rest && tick === rest.start) {
            const rn = se.graphicalVoiceEntries.flatMap(v => v.notes).find(gn => gn.sourceNote.isRest());
            if (rn) {
              const ps = rn.PositionAndShape, a = ps.AbsolutePosition;
              const x = ox + (a.x + ps.BorderLeft) * unit - 4, y = oy + (a.y + ps.BorderTop) * unit - 4;
              const w = (ps.BorderRight - ps.BorderLeft) * unit + 8, h = (ps.BorderBottom - ps.BorderTop) * unit + 8;
              html += `<i class="rest" style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px"></i>`;
            }
          }
          const gnotes = se.graphicalVoiceEntries.flatMap(v => v.notes).filter(gn => !gn.sourceNote.isRest());
          if (!gnotes.length) continue;
          // everything sounding here, highest first, against the noteheads top to bottom
          const covering = sc.events.filter(ev => ev.start <= tick && ev.end > tick).sort((x, y) => y.midi - x.midi);
          if (!covering.some(ev => isSelected(ev.src))) continue;
          if (!state.selection.size) continue;
          const byY = gnotes.slice().sort((x, y) => x.PositionAndShape.AbsolutePosition.y - y.PositionAndShape.AbsolutePosition.y);
          byY.forEach((gn, k) => {
            const ev = covering[Math.min(k, covering.length - 1)];
            if (!ev || !isSelected(ev.src)) return;
            const ps = gn.PositionAndShape, a = ps.AbsolutePosition;
            let x = ox + (a.x + ps.BorderLeft) * unit - 3, w = (ps.BorderRight - ps.BorderLeft) * unit + 6;
            let y = oy + (a.y - 0.7) * unit, h = 1.4 * unit;
            // snap to the nearest drawn notehead and wrap it with a margin
            const cx = x + w / 2, cy = y + h / 2;
            let best = null, bd = 1.5 * unit;
            for (const r of heads) {
              const d = Math.hypot(r.x + r.w / 2 - cx, r.y + r.h / 2 - cy);
              if (d < bd) { bd = d; best = r; }
            }
            if (best) { const m = 4; x = best.x - m; y = best.y - m; w = best.w + 2 * m; h = best.h + 2 * m; }
            html += `<i style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px"></i>`;
          });
        }
      });
      layer.innerHTML = html;
    }
  }

  let SKY_DIST = 1; // (the library's own distance between lines)
  function newOsmd(div, first) {
    div.innerHTML = '';
    const o = new opensheetmusicdisplay.OpenSheetMusicDisplay(div, {
      autoResize: false, backend: 'svg', drawTitle: first, drawComposer: false,
      drawPartNames: false, drawMeasureNumbers: true, followCursor: true,
      cursorsOptions: [{ type: 0, color: '#dc2626', alpha: 0.45, follow: true }],
    });
    o.setLogLevel('error');
    // 4 bars per line (two full lines per chunk) and tight page margins so the
    // chunks read as one continuous sheet
    const R = o.EngravingRules;
    SKY_DIST = R.MinSkyBottomDistBetweenSystems;
    R.RenderXMeasuresPerLineAkaSystem = 4;
    R.StretchLastSystemLine = true;
    R.PageBottomMargin = 1;
    R.LyricsHeight = 1.4; // chord-degree numbers are drawn as small lyrics
    if (!first) R.PageTopMargin = 1;
    return o;
  }

  // The times in the recording, in a small row above each line (OSMD would put them
  // on top of the chords): times = [[bar in the chunk, "@1:23"]].
  function drawTimes(c, times) {
    const svg = c.div.querySelector('svg'), G = c.osmd.GraphicSheet;
    if (!svg || !times.length || !G) return;
    const unit = 10 * (c.osmd.zoom || 1);
    for (const page of G.MusicPages) for (const sys of page.MusicSystems) {
      const ps = sys.PositionAndShape, bars = sys.GraphicalMeasures.map(col => (col || [])[0]).filter(Boolean);
      let y = (ps.AbsolutePosition.y + ps.BorderMarginTop) * unit;
      for (const g of bars) if (g.parentSourceMeasure.rehearsalExpression && g.stave) y = Math.min(y, g.stave.getYForTopText(3) * (c.osmd.zoom || 1) - 3);
      for (const [k, text] of times) {
        const g = G.MeasureList[k] && G.MeasureList[k][0];
        if (!g || !bars.includes(g)) continue;
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        t.textContent = text;
        t.setAttribute('class', 'bar-time');
        t.setAttribute('x', (g.PositionAndShape.AbsolutePosition.x * unit).toFixed(1));
        t.setAttribute('y', (y - 3).toFixed(1));
        svg.appendChild(t);
      }
    }
  }

  async function renderSheet(force = false) {
    if (!state.result) return;
    if (!window.opensheetmusicdisplay) {
      sheetEl.innerHTML = '<div class="placeholder">Sheet renderer failed to load (needs internet for the OSMD library). MusicXML export still works.</div>';
      return;
    }
    const gen = ++renderGen;
    const sc = state.result.score;
    const n = state.part.to;
    const want = [];
    const { rest, body } = state.part;
    for (let from = state.part.from, to; from < n; from = to) {
      const long = rest && from < body, times = [];
      to = long ? body : Math.min(n, from + CHUNK_BARS);
      if (!long) for (let k = from; k < to; k++) if (state.xmlMeta.times[k]) times.push([k - from, state.xmlMeta.times[k]]);
      const xml = NT.toMusicXML(sc, state.xmlParams, state.xmlMeta, { from, to: long ? from + 1 : to, long }, state.part);
      want.push({ from, to, long, times, xml, key: xml + (long ? to - from : '') + JSON.stringify(times) });
    }
    if (!chunks.length) sheetEl.innerHTML = '';
    while (chunks.length > want.length) chunks.pop().div.remove();
    sheetWrap.classList.add('busy');
    for (let i = 0; i < want.length; i++) {
      if (gen !== renderGen) return;
      const w = want[i];
      let c = chunks[i];
      if (!c) {
        const div = document.createElement('div');
        div.className = 'sheet-chunk';
        sheetEl.appendChild(div);
        c = chunks[i] = { div, osmd: null, xml: null };
      }
      c.from = w.from;
      c.to = w.to;
      c.stamps = w.long ? [0] : chunkStamps(sc, w.from, w.to);
      if (!force && c.xml === w.key) continue;
      try {
        if (!c.osmd) c.osmd = newOsmd(c.div, i === 0);
        c.xml = null;
        await c.osmd.load(w.xml);
        if (gen !== renderGen) return;
        const R = c.osmd.EngravingRules;
        R.MinSkyBottomDistBetweenSystems = w.times.length ? 4 : SKY_DIST;
        if (i) R.PageTopMargin = w.times.length ? 3 : 1;
        R.FixedMeasureWidth = !!w.long;
        R.FixedMeasureWidthFixedValue = 24;
        R.StretchLastSystemLine = !w.long;
        c.osmd.render();
        if (w.long) {
          const g = c.osmd.GraphicSheet.MeasureList[0][0], at = g.PositionAndShape, unit = 10 * (c.osmd.zoom || 1), x = at.AbsolutePosition.x * unit;
          drawLongRest(c.div.querySelector('svg'), { x0: x + (g.beginInstructionsWidth || 0) * unit, x1: x + at.Size.width * unit, y: at.AbsolutePosition.y * unit, sp: unit, n: w.to - w.from, color: '#000' });
        }
        drawTimes(c, w.times);
        c.xml = w.key;
        if (i === activeChunk) activeChunk = -1; // its cursor was reset by the redraw
      } catch (err) {
        console.error(err);
        c.osmd = null;
        c.xml = null;
        c.div.innerHTML = `<div class="placeholder">Could not render bars ${w.from + 1}–${w.to}: ${err.message}</div>`;
      }
      await new Promise(r => setTimeout(r, 0));
    }
    if (gen === renderGen) {
      sheetWrap.classList.remove('busy');
      sheetLayoutGen++;
      markSheetSelection();
      // put the cursor back (a redraw resets it), also when stopped after an edit
      moveSheetCursor(playing ? currentPos() : playPos);
    }
  }
  // the old whole-sheet debounce is no longer needed; kept as a thin alias
  const scheduleSheet = () => renderSheet();

  function hideSheetCursor() {
    const c = chunks[activeChunk];
    if (c && c.osmd) { try { c.osmd.cursor.hide(); } catch (e) { /* not shown */ } }
    activeChunk = -1;
  }

  function moveSheetCursor(t) {
    if (!state.result || !chunks.length) return;
    const sc = state.result.score;
    const part = state.part, beat = sc.beatMap.timeToBeat(t + params.timingOffsetMs / 1000) - sc.barStartBeat;
    if ((part.from && beat < part.from * sc.bpb - 0.02) || (part.to < sc.measures.length && beat >= part.to * sc.bpb)) { hideSheetCursor(); return; } // (not in the sheet)
    const at = chunks.findIndex(c => beat < c.to * sc.bpb), ci = at < 0 ? chunks.length - 1 : at;
    const c = chunks[ci];
    if (!c || !c.osmd || c.xml === null || !c.stamps.length) return;
    if (ci !== activeChunk) {
      hideSheetCursor();
      activeChunk = ci;
      c.osmd.cursor.show();
      c.osmd.cursor.reset();
      cursorIdx = 0;
    }
    const local = beat - c.from * sc.bpb;
    let lo = 0, hi = c.stamps.length - 1, target = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (c.stamps[mid] <= local + 0.02) { target = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (target === cursorIdx) return;
    if (target < cursorIdx) { c.osmd.cursor.reset(); cursorIdx = 0; }
    // advance the iterator without redrawing, then draw the cursor once
    const it = c.osmd.cursor.Iterator;
    while (cursorIdx < target && !it.EndReached) { it.moveToNext(); cursorIdx++; }
    c.osmd.cursor.update();
  }

  // Click in the sheet: jump the playhead to that spot. The bar comes from OSMD's
  // layout (bar positions in OSMD units of 10 px at zoom 1); within the bar, the
  // nearest written note or rest at or before the click.
  let sheetHold = false;
  sheetEl.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const div = e.target.closest && e.target.closest('.sheet-chunk');
    const c = div && chunks.find(ch => ch.div === div);
    if (!c || !c.osmd || !c.osmd.GraphicSheet || !state.result) return;
    const svg = div.querySelector('svg');
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const unit = 10 * (c.osmd.zoom || 1);
    const ux = (e.clientX - rect.left) / unit, uy = (e.clientY - rect.top) / unit;
    const list = c.osmd.GraphicSheet.MeasureList;
    let best = null, bestD = Infinity;
    list.forEach((staves, i) => {
      const gm = staves && staves[0];
      if (!gm) return;
      const pos = gm.PositionAndShape.AbsolutePosition, size = gm.PositionAndShape.Size;
      // horizontal: inside the bar; vertical: distance from the staff (chord symbols above, degrees below)
      if (ux < pos.x || ux > pos.x + size.width) return;
      const d = uy < pos.y ? pos.y - uy : uy > pos.y + size.height ? uy - pos.y - size.height : 0;
      if (d < bestD && d < 8) { bestD = d; best = { i, gm }; }
    });
    if (!best) return;
    let beatIn = 0, entry = null;
    for (const se of best.gm.staffEntries) {
      if (se.PositionAndShape.AbsolutePosition.x - 1 <= ux) { beatIn = se.relInMeasureTimestamp.RealValue * 4; entry = se; }
    }
    const sc = state.result.score;
    // select the clicked note in the piano roll too (Ctrl/Cmd+click adds or removes it)
    let clicked = null;
    {
      const scoreTick = (c.from + best.i) * sc.bpb * NT.TPB + Math.round(beatIn * NT.TPB);
      const gnotes = entry ? entry.graphicalVoiceEntries.flatMap(v => v.notes).filter(gn => !gn.sourceNote.isRest()) : [];
      // notes sounding at that spot (also the continuation of a tied note), highest first
      const covering = sc.events.filter(ev => ev.start <= scoreTick && ev.end > scoreTick).sort((x, y) => y.midi - x.midi);
      let target = null;
      if (gnotes.length && covering.length) {
        // in a chord, pick the notehead nearest the click (top notehead = highest pitch)
        const byY = gnotes.slice().sort((x, y) => x.PositionAndShape.AbsolutePosition.y - y.PositionAndShape.AbsolutePosition.y);
        let k = 0;
        byY.forEach((gn, j) => { if (Math.abs(gn.PositionAndShape.AbsolutePosition.y - uy) < Math.abs(byY[k].PositionAndShape.AbsolutePosition.y - uy)) k = j; });
        target = covering[Math.min(k, covering.length - 1)];
      }
      clicked = target;
      if (target) { if (e.ctrlKey || e.metaKey) toggleSelect(target.src); else selectOnly(target.src); }
      else if (!(e.ctrlKey || e.metaKey)) {
        const r = restAtTick(scoreTick);
        if (r) selectRest(r.start); else { selectOnly(null); state.restSel = null; }
      }
      drawRoll();
    }
    const tick = Math.round((sc.barStartBeat + (c.from + best.i) * sc.bpb + beatIn) * NT.TPB);
    seek(Math.max(0, Math.min(duration(), timeOfTick(tick))));
    // keep the piano roll showing the new position
    const span = roll.clientWidth / state.view.pxPerSec;
    if (playPos < state.view.t0 || playPos > state.view.t0 + span * 0.9) { state.view.t0 = playPos - span * 0.15; clampView(); drawRoll(); }
    // while the mouse is held on a note: loop its stretch of the recording with the synth,
    // exactly like holding a note in the piano roll
    if (clicked && !(e.ctrlKey || e.metaKey)) {
      const off = params.timingOffsetMs / 1000;
      startAudition(sc.beatMap.beatToTime(clicked.perfStart) - off, sc.beatMap.beatToTime(clicked.perfEnd) - off, clicked.midi);
      sheetHold = true;
    }
  });
  const endSheetHold = () => { if (sheetHold) { sheetHold = false; stopAudition(); } };
  window.addEventListener('pointerup', endSheetHold);
  window.addEventListener('pointercancel', endSheetHold);

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.result && chunks.length) renderSheet(true); }, 300);
  });

  // ---- piano roll -------------------------------------------------------------------
  const roll = $('roll');
  const COLORS = {};
  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    for (const k of ['bg', 'row-black', 'grid', 'bar', 'curve', 'raw', 'note', 'note-off', 'note-text', 'playhead', 'text', 'onset', 'chord', 'edited', 'selected', 'loop']) {
      COLORS[k] = cs.getPropertyValue('--roll-' + k).trim();
    }
  }
  let playPos = 0;

  function drawRoll() {
    const dpr = window.devicePixelRatio || 1;
    const w = roll.clientWidth, h = roll.clientHeight;
    if (roll.width !== Math.round(w * dpr) || roll.height !== Math.round(h * dpr)) {
      roll.width = Math.round(w * dpr); roll.height = Math.round(h * dpr);
    }
    const g = roll.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = COLORS.bg;
    g.fillRect(0, 0, w, h);
    const r = state.result;
    if (!r) return;
    const { t0, pxPerSec } = state.view;
    const t1 = t0 + w / pxPerSec;
    const X = t => (t - t0) * pxPerSec;

    let lo = Infinity, hi = -Infinity;
    for (const n of r.notes) { lo = Math.min(lo, n.midi); hi = Math.max(hi, n.midi); }
    if (!isFinite(lo)) { lo = params.minNote; hi = params.maxNote; }
    lo -= 2; hi += 2;
    if (hi - lo < 18) { const c = (hi + lo) / 2; lo = Math.floor(c - 9); hi = Math.ceil(c + 9); }
    const chart = state.chart && r.place ? state.chart : null;
    const top = chart ? 30 : 16, rowH = (h - top) / (hi - lo + 1);
    const Y = m => top + (hi - m) * rowH;

    g.font = '10px system-ui, sans-serif';
    for (let m = lo; m <= hi; m++) {
      const pc = ((m % 12) + 12) % 12;
      if ([1, 3, 6, 8, 10].includes(pc)) { g.fillStyle = COLORS['row-black']; g.fillRect(0, Y(m), w, rowH); }
    }
    const rsel = activeRest();
    if (rsel) {
      const a = relTickTime(rsel.start), b = relTickTime(rsel.end);
      if (b > t0 && a < t1) {
        g.save();
        g.globalAlpha = 0.16;
        g.fillStyle = COLORS.selected;
        g.fillRect(X(a), top, X(b) - X(a), h - top);
        g.globalAlpha = 1;
        g.strokeStyle = COLORS.selected;
        g.lineWidth = 1.5;
        g.strokeRect(X(a) + 0.75, top + 0.75, X(b) - X(a) - 1.5, h - top - 1.5);
        g.restore();
      }
    }
    const lz = drag && drag.mode === 'loop' ? { a: Math.min(drag.a, drag.b), b: Math.max(drag.a, drag.b) } : loop;
    if (lz && lz.b > t0 && lz.a < t1) {
      g.save();
      g.globalAlpha = 0.14;
      g.fillStyle = COLORS.loop;
      g.fillRect(X(lz.a), 0, X(lz.b) - X(lz.a), h);
      g.globalAlpha = 0.9;
      g.fillRect(X(lz.a) - 1, 0, 2, h);
      g.fillRect(X(lz.b) - 1, 0, 2, h);
      g.restore();
    }

    // beat grid
    const sc = r.score;
    const beats = r.beats || state.beats;
    barHits = [];
    for (let i = 0; i < beats.length; i++) {
      let t = beats[i];
      if (t < t0 - 1 || t > t1 + 1) continue;
      const rel = i - sc.barStartBeat;
      const isBar = ((rel % sc.bpb) + sc.bpb) % sc.bpb === 0;
      const bar = rel / sc.bpb + 1;
      const inScore = isBar && rel >= 0 && sc.measures.length && rel / sc.bpb < sc.measures.length;
      const dragging = drag && drag.mode === 'bar' && drag.bar === bar;
      if (dragging) t = drag.time;
      const moved = isBar && (bar in state.barlines || dragging);
      g.fillStyle = moved ? COLORS.edited : isBar ? COLORS.bar : COLORS.grid;
      g.fillRect(Math.round(X(t)), isBar ? 0 : top, isBar ? (moved ? 2.5 : 1.5) : 1, h);
      if (inScore) {
        g.fillStyle = moved ? COLORS.edited : COLORS.text;
        g.fillText(String(bar), X(t) + 3, 11);
        barHits.push({ x: X(t), bar, t: beats[i] });
      }
    }
    for (let m = lo; m <= hi; m++) {
      if (((m % 12) + 12) % 12 === 0) { g.fillStyle = COLORS.text; g.fillText(noteLabel(m), 3, Y(m) + rowH - 2); }
    }

    // chord symbols
    const off = params.timingOffsetMs / 1000;
    if (chart) {
      g.font = '600 11px system-ui, sans-serif';
      g.fillStyle = COLORS.chord;
      for (const c of sc.chords) {
        const t = sc.beatMap.beatToTime(c.absBeat) - off;
        if (t < t0 - 2 || t > t1) continue;
        g.fillText(c.name, X(t) + 3, 25);
      }
      // chorus starts: a double line through the roll and "Chorus n/N" in the strip
      for (const c of sc.choruses || []) {
        const t = sc.beatMap.beatToTime(c.absBeat) - off;
        if (t < t0 - 3 || t > t1) continue;
        const x = Math.round(X(t));
        g.fillStyle = COLORS.chord;
        g.fillRect(x - 3, top, 1.5, h - top);
        g.fillRect(x, top, 1.5, h - top);
        g.font = '700 10px system-ui, sans-serif';
        const label = `Chorus ${c.n}`;
        const wd = g.measureText(label).width + 8;
        g.globalAlpha = 0.9;
        g.fillRect(x - wd - 4, 2, wd, 12);
        g.globalAlpha = 1;
        g.fillStyle = COLORS.bg;
        g.fillText(label, x - wd, 11.5);
      }
      // rehearsal marks: boxed, next to the bar number
      g.font = '700 10px system-ui, sans-serif';
      for (const m of sc.marks) {
        const t = sc.beatMap.beatToTime(m.absBeat) - off;
        if (t < t0 - 2 || t > t1) continue;
        const x = X(t) + 22, wd = g.measureText(m.text).width + 6;
        g.fillStyle = COLORS.chord;
        g.fillRect(x, 2, wd, 12);
        g.fillStyle = COLORS.bg;
        g.fillText(m.text, x + 3, 11.5);
      }
      g.font = '10px system-ui, sans-serif';
    }

    // onsets
    g.fillStyle = COLORS.onset;
    const fps = state.pa.fps;
    for (const o of r.onsets) {
      const t = o / fps;
      if (t >= t0 && t <= t1) g.fillRect(X(t), h - 6, 1.5, 6);
    }

    // quantised notes (what goes into the score), at performance time;
    // with a chart, non-chord tones are drawn in a muted colour
    hitBoxes = [];
    rollGeom = { lo, hi, rowH, top };
    const base = sc.barStartBeat * NT.TPB;
    for (const ev of sc.events) {
      let ts = sc.beatMap.beatToTime(ev.perfStart) - off, te = sc.beatMap.beatToTime(ev.perfEnd) - off;
      const hitTs = ts, hitTe = te;
      const pitchDrag = drag && drag.mode === 'pitch' && drag.steps && drag.group.has(ev.src);
      const edgeDrag = drag && (drag.mode === 'left' || drag.mode === 'right') && drag.ev.src === ev.src;
      if (edgeDrag) {
        if (drag.mode === 'left') ts = timeOfTick(drag.tick);
        else te = timeOfTick(drag.tick);
      }
      if (te < t0 || ts > t1) continue;
      const dragging = pitchDrag || edgeDrag;
      const midi = pitchDrag ? ev.midi + drag.steps : ev.midi;
      let chordTone = true, degree = '';
      if (chart) {
        const c = CH.chordAtBeat(chart, r.place, Math.floor(ev.perfStart + 0.15));
        chordTone = !c || c.tones.has(((midi % 12) + 12) % 12);
        if (params.showDegrees) degree = CH.degreeLabel(midi, c);
      }
      g.fillStyle = chordTone ? COLORS.note : COLORS['note-off'];
      const x = X(ts), wd = Math.max(2, X(te) - x - 1);
      g.fillRect(x, Y(midi) + 1, wd, Math.max(2, rowH - 2));
      if (ev.src.ghost) {
        // ghost note: an × across the bar
        const cy = Y(midi) + rowH / 2, r = Math.max(3, Math.min(rowH / 2, 6));
        g.strokeStyle = COLORS['note-text'];
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(x + 2, cy - r); g.lineTo(x + 2 + 2 * r, cy + r);
        g.moveTo(x + 2, cy + r); g.lineTo(x + 2 + 2 * r, cy - r);
        g.stroke();
      }
      if ((ev.src.given ? ev.src.touched : ev.src.manual) || dragging) {
        g.strokeStyle = COLORS.edited;
        g.lineWidth = 2;
        g.strokeRect(x + 1, Y(midi) + 1, Math.max(1, wd - 2), Math.max(1, rowH - 2));
      }
      if (isSelected(ev.src)) {
        g.strokeStyle = COLORS.selected;
        g.lineWidth = 2;
        g.strokeRect(x - 1, Y(midi) - 1, wd + 2, rowH + 1);
      }
      if (wd > 22 && rowH >= 9) {
        g.fillStyle = COLORS['note-text'];
        g.fillText(NT.noteName(midi, state.keyFifths), x + 2, Y(midi) + rowH - 2);
      }
      if (degree) {
        // chord degree just under the note bar
        g.font = '600 9px system-ui, sans-serif';
        g.fillStyle = COLORS.chord;
        g.fillText(degree, x + 1, Y(midi) + rowH + 8);
        // a held note crossing chord changes: the degree against each new chord, where it changes
        if (params.showDegrees && sc.chords) {
          for (const c of sc.chords) {
            if (!c.tones || c.absBeat <= ev.perfStart + 0.01 || c.absBeat >= ev.perfEnd - 0.01) continue;
            const d2 = CH.degreeLabel(midi, c);
            if (d2) g.fillText(d2, X(sc.beatMap.beatToTime(c.absBeat) - off) + 1, Y(midi) + rowH + 8);
          }
        }
        g.font = '10px system-ui, sans-serif';
      }
      hitBoxes.push({ x: X(hitTs), y: Y(ev.midi), w: Math.max(2, X(hitTe) - X(hitTs) - 1), h: rowH, ev, ts: hitTs, te: hitTe,
        absStart: ev.start + base, absEnd: ev.end + base });
    }
    // raw detected notes
    g.strokeStyle = COLORS.raw;
    g.lineWidth = 1;
    for (const n of r.notes) {
      if (n.end < t0 || n.start > t1) continue;
      if (n.added || (drag && drag.mode === 'pitch' && drag.steps && drag.group.has(n))) continue;
      g.strokeRect(X(n.start) + 0.5, Y(n.midi) + 0.5, Math.max(1, (n.end - n.start) * pxPerSec), rowH - 1);
    }
    // pitch curve
    g.fillStyle = COLORS.curve;
    const f0 = Math.max(0, Math.floor(t0 * fps)), f1 = Math.min(r.pitch.length - 1, Math.ceil(t1 * fps));
    for (let f = f0; f <= f1; f++) {
      const m = r.pitch[f];
      if (Number.isNaN(m)) continue;
      g.fillRect(X(f / fps) - 1, Y(m) + rowH / 2 - 1, 2, 2);
    }
    // what doesn't go in the sheet, dimmed
    if (state.part) {
      const at = k => X(sc.beatMap.beatToTime(sc.barStartBeat + k * sc.bpb) - off), w = roll.clientWidth;
      g.fillStyle = COLORS.bg;
      g.globalAlpha = 0.6;
      if (state.part.body) g.fillRect(0, 0, Math.max(0, Math.min(w, at(state.part.body))), h);
      if (state.part.to < sc.measures.length) { const x = Math.max(0, at(state.part.to)); if (x < w) g.fillRect(x, 0, w - x, h); }
      g.globalAlpha = 1;
    }
    // playhead
    if (playPos >= t0 && playPos <= t1) {
      g.fillStyle = COLORS.playhead;
      g.fillRect(X(playPos) - 1, 0, 2, h);
    }
    syncScrollbar();
    markSheetSelection();
  }

  function duration() { return state.buffer ? state.buffer.duration : 0; }
  function clampView() {
    const span = roll.clientWidth / state.view.pxPerSec;
    state.view.t0 = Math.max(0, Math.min(state.view.t0, Math.max(0, duration() - span * 0.9)));
  }
  function syncScrollbar() {
    const span = roll.clientWidth / state.view.pxPerSec;
    const max = Math.max(0.001, duration() - span * 0.9);
    $('roll-scroll').value = Math.round(state.view.t0 / max * 1000);
  }

  roll.addEventListener('wheel', e => {
    if (!state.result) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const rect = roll.getBoundingClientRect();
      const tm = state.view.t0 + (e.clientX - rect.left) / state.view.pxPerSec;
      const z = Math.exp(-e.deltaY * 0.002);
      state.view.pxPerSec = Math.max(10, Math.min(1000, state.view.pxPerSec * z));
      state.view.t0 = tm - (e.clientX - rect.left) / state.view.pxPerSec;
    } else {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      state.view.t0 += d / state.view.pxPerSec;
    }
    clampView();
    drawRoll();
  }, { passive: false });
  // Mouse on the piano roll:
  //  - click empty space: clear the selection and seek
  //  - click a note: select it (Ctrl/Cmd+click toggles it in a multi-selection)
  //  - drag a note up/down: move the selected notes by semitones; while held, the
  //    note's stretch of the recording loops with the synth on the dragged pitch
  //  - drag a note's left/right edge: move its start/end, snapping to eighth notes
  let hitBoxes = [], rollGeom = null, drag = null, loop = null;
  const hitTest = (x, y) => hitBoxes.find(b => x >= b.x && x <= b.x + Math.max(b.w, 4) && y >= b.y && y <= b.y + b.h);
  const edgeAt = (b, x) => {
    const zone = Math.min(7, b.w / 3);
    if (b.w < 8) return 'right';
    return x <= b.x + zone ? 'left' : x >= b.x + b.w - zone ? 'right' : null;
  };
  const swingGrid = () => params.grid === 'swing' || params.grid === 'swingTrip';
  const effSwing = () => (state.result && state.result.swingPos) || params.swingPos || 0.6;
  // absolute tick (12 per tracked beat) -> time, placing swung "ands" where they sound
  function timeOfTick(tick) {
    const sc = state.result.score;
    const b = Math.floor(tick / NT.TPB), o = tick - b * NT.TPB;
    const perf = o === 6 && swingGrid() && !sc.isTrip(b) ? b + effSwing() : b + o / NT.TPB;
    return sc.beatMap.beatToTime(perf) - params.timingOffsetMs / 1000;
  }
  // x position -> nearest eighth-note position, as an absolute tick
  function snapTickAt(x) {
    const sc = state.result.score;
    const t = state.view.t0 + x / state.view.pxPerSec + params.timingOffsetMs / 1000;
    const b = sc.beatMap.timeToBeat(t), beat = Math.floor(b), frac = b - beat;
    const and = swingGrid() ? effSwing() : 0.5;
    const opts = [[0, 0], [and, 6], [1, 12]];
    let best = opts[0];
    for (const o of opts) if (Math.abs(frac - o[0]) < Math.abs(frac - best[0])) best = o;
    return beat * NT.TPB + best[1];
  }

  // barlines are grabbed in the strip at the top (bar numbers / chord names)
  let barHits = [];
  const barAt = (x, y) => {
    if (!rollGeom || y >= rollGeom.top) return null;
    let best = null;
    for (const bh of barHits) if (Math.abs(bh.x - x) <= 6 && (!best || Math.abs(bh.x - x) < Math.abs(best.x - x))) best = bh;
    return best;
  };
  // snap a dragged barline to a tracked beat or a detected note start within 8 px (Alt: free)
  function snapBarTime(t, free) {
    if (free || !state.result) return t;
    const tol = 8 / state.view.pxPerSec;
    let best = t, bd = tol;
    for (const c of state.beats) { const d = Math.abs(c - t); if (d < bd) { bd = d; best = c; } }
    for (const n of state.result.notes) { const d = Math.abs(n.start - t); if (d < bd) { bd = d; best = n.start; } }
    return best;
  }
  roll.addEventListener('dblclick', e => {
    const rect = roll.getBoundingClientRect();
    const bh = barAt(e.clientX - rect.left, e.clientY - rect.top);
    if (bh) resetBarline(bh.bar);
  });

  roll.addEventListener('pointerdown', e => {
    if (!state.result || e.button !== 0) return;
    const rect = roll.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const bh = barAt(x, y);
    if (bh) {
      e.preventDefault();
      roll.setPointerCapture(e.pointerId);
      const sc = state.result.score, beatLen = 60 / state.result.bpm;
      const prevT = sc.beatMap.beatToTime(sc.barStartBeat + (bh.bar - 2) * sc.bpb);
      const nextT = sc.beatMap.beatToTime(sc.barStartBeat + bh.bar * sc.bpb);
      // with Shift the earlier bars move too, so only the next barline limits the drag
      drag = { mode: 'bar', bar: bh.bar, orig: bh.t, time: bh.t, withEarlier: e.shiftKey,
        min: e.shiftKey ? -Infinity : prevT + beatLen * 0.5, max: nextT - beatLen * 0.5 };
      drawRoll();
      return;
    }
    if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      // Alt+drag: loop zone (snapped to eighths); Alt+click without dragging removes it
      e.preventDefault();
      roll.setPointerCapture(e.pointerId);
      const t = timeOfTick(snapTickAt(x));
      drag = { mode: 'loop', a: t, b: t, x0: x };
      drawRoll();
      return;
    }
    if (e.shiftKey) {
      // Shift+click: insert a quarter note here (pitch from the row, start snapped to an eighth)
      e.preventDefault();
      roll.focus({ preventScroll: true });
      const g = rollGeom;
      const midi = Math.max(g.lo, Math.min(g.hi, Math.round(g.hi - (y - g.top - g.rowH / 2) / g.rowH)));
      insertNote(snapTickAt(x), midi);
      return;
    }
    const hit = hitTest(x, y);
    if (!hit) {
      // empty space: drag to pan; a click without dragging seeks (and clears the selection)
      e.preventDefault();
      roll.setPointerCapture(e.pointerId);
      drag = { mode: 'pan', x0: x, t00: state.view.t0, moved: false, keep: e.ctrlKey || e.metaKey };
      return;
    }
    e.preventDefault();
    roll.focus({ preventScroll: true });
    if (e.ctrlKey || e.metaKey) { toggleSelect(hit.ev.src); drawRoll(); return; }
    const wasSelected = isSelected(hit.ev.src);
    if (!wasSelected) selectOnly(hit.ev.src);
    roll.setPointerCapture(e.pointerId);
    const edge = edgeAt(hit, x);
    if (edge) {
      drag = { mode: edge, ev: hit.ev, absStart: hit.absStart, absEnd: hit.absEnd,
        orig: edge === 'left' ? hit.absStart : hit.absEnd, tick: edge === 'left' ? hit.absStart : hit.absEnd };
    } else {
      const group = new Set(selectedEvents().map(ev => ev.src));
      group.add(hit.ev.src);
      drag = { mode: 'pitch', ev: hit.ev, startY: y, steps: 0, group, wasSelected };
      startAudition(hit.ts, hit.te, hit.ev.midi);
    }
    drawRoll();
  });
  roll.addEventListener('pointerenter', () => { overRoll = true; rollActiveAt = performance.now(); });
  roll.addEventListener('pointerleave', () => { overRoll = false; });
  roll.addEventListener('pointermove', e => {
    rollActiveAt = performance.now();
    const rect = roll.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    if (!drag) {
      const hit = state.result && hitTest(x, y);
      roll.style.cursor = state.result && barAt(x, y) ? 'col-resize' : e.altKey ? 'text' : e.shiftKey ? 'copy' : !hit ? 'crosshair' : edgeAt(hit, x) ? 'ew-resize' : 'ns-resize';
      return;
    }
    if (drag.mode === 'pan') {
      if (!drag.moved && Math.abs(x - drag.x0) < 4) return;
      drag.moved = true;
      roll.style.cursor = 'grabbing';
      state.view.t0 = drag.t00 - (x - drag.x0) / state.view.pxPerSec;
      clampView();
      drawRoll();
      return;
    }
    if (drag.mode === 'loop') {
      const t = Math.max(0, Math.min(duration(), timeOfTick(snapTickAt(x))));
      if (t !== drag.b) { drag.b = t; drawRoll(); }
      return;
    }
    if (drag.mode === 'bar') {
      const t = snapBarTime(state.view.t0 + x / state.view.pxPerSec, e.altKey);
      const tt = Math.max(drag.min, Math.min(drag.max, t));
      if (tt !== drag.time) { drag.time = tt; drawRoll(); }
      return;
    }
    if (drag.mode === 'pitch') {
      const steps = Math.round((drag.startY - y) / rollGeom.rowH);
      const midi = Math.max(params.minNote - 12, Math.min(params.maxNote + 12, drag.ev.midi + steps));
      if (midi - drag.ev.midi !== drag.steps) {
        drag.steps = midi - drag.ev.midi;
        updateAudition(midi);
        drawRoll();
      }
    } else {
      let tick = snapTickAt(x);
      if (drag.mode === 'left') tick = Math.min(tick, drag.absEnd - 6);
      else tick = Math.max(tick, drag.absStart + 6);
      if (tick !== drag.tick) { drag.tick = tick; drawRoll(); }
    }
  });
  const endDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    stopAudition();
    roll.style.cursor = 'crosshair';
    drawRoll();
    if (d.mode === 'pan') {
      if (!d.moved) {
        const t = Math.max(0, Math.min(duration(), state.view.t0 + d.x0 / state.view.pxPerSec));
        if (!d.keep) {
          selectOnly(null);
          // over a rest: select it (number keys / Alt+←/→ then set its length)
          const sc = state.result.score;
          const rel = Math.floor((sc.beatMap.timeToBeat(t + params.timingOffsetMs / 1000) - sc.barStartBeat) * NT.TPB);
          const r = restAtTick(rel);
          state.restSel = r ? r.start : null;
        }
        seek(t);
      }
      return;
    }
    if (d.mode === 'loop') {
      const a = Math.min(d.a, d.b), b = Math.max(d.a, d.b);
      if (b - a < 0.05) setLoop(null);
      else setLoop({ a, b }, true);
      return;
    }
    if (d.mode === 'bar') {
      if (Math.abs(d.time - d.orig) > 0.003) setTimeout(() => setBarline(d.bar, d.time, d.withEarlier), 30);
      return;
    }
    let changes = [];
    if (d.mode === 'pitch') {
      if (d.steps) {
        const midiOf = new Map(state.result.score.events.map(ev => [ev.src, ev.midi]));
        changes = Array.from(d.group).filter(src => midiOf.has(src)).map(src => ({ src, midi: midiOf.get(src) + d.steps }));
      } else if (d.wasSelected) {
        selectOnly(d.ev.src); // plain click inside a multi-selection narrows it to this note
        drawRoll();
      }
    } else if (d.tick !== d.orig) {
      const t = d.ev.src.timing || { dStart: 0, len: 0 };
      if (d.mode === 'left') {
        // move the start, keep the end where it is
        changes = [{ src: d.ev.src, dStart: t.dStart + (d.tick - d.absStart), len: d.absEnd - d.tick }];
      } else {
        changes = [{ src: d.ev.src, len: d.tick - d.absStart, over: true }];
      }
    }
    // short delay so the browser repaints (cursor, released note) before the score rebuild
    if (changes.length) setTimeout(() => applyEditBatch(changes), 30);
  };
  roll.addEventListener('pointerup', endDrag);
  roll.addEventListener('pointercancel', endDrag);
  $('roll-scroll').addEventListener('input', e => {
    const span = roll.clientWidth / state.view.pxPerSec;
    state.view.t0 = (+e.target.value / 1000) * Math.max(0, duration() - span * 0.9);
    drawRoll();
  });
  // zoom keeping the playhead where it is on screen (centred if it was out of view)
  function zoomAroundPlayhead(factor) {
    const v = state.view, w = roll.clientWidth;
    const t = playing ? currentPos() : playPos;
    let x = (t - v.t0) * v.pxPerSec;
    if (x < 0 || x > w) x = w / 2;
    v.pxPerSec = Math.max(10, Math.min(1000, v.pxPerSec * factor));
    v.t0 = t - x / v.pxPerSec;
    clampView();
    drawRoll();
  }
  $('zoom-in').onclick = () => zoomAroundPlayhead(1.4);
  $('zoom-out').onclick = () => zoomAroundPlayhead(1 / 1.4);

  // ---- playback -----------------------------------------------------------------------
  let actx = null, origGain = null, synthGain = null, synthFilter = null, chordGain = null, trackGain = null, bassWave = null;
  let playing = false, startCtxTime = 0, startPos = 0, live = [];
  function ensureCtx() {
    if (actx) return;
    actx = new (window.AudioContext || window.webkitAudioContext)();
    origGain = actx.createGain();
    synthGain = actx.createGain();
    synthFilter = actx.createBiquadFilter();
    synthFilter.type = 'lowpass';
    synthFilter.frequency.value = 900;
    synthFilter.Q.value = 0.5;
    synthFilter.connect(synthGain);
    // warm, round tone: strong fundamental with gently falling harmonics (no buzz)
    const amps = [0, 1, 0.5, 0.22, 0.1, 0.05, 0.025];
    bassWave = actx.createPeriodicWave(new Float32Array(amps.length), Float32Array.from(amps));
    origGain.connect(actx.destination);
    synthGain.connect(actx.destination);
    trackGain = actx.createGain();
    trackGain.connect(actx.destination);
    chordGain = actx.createGain();
    chordGain.connect(actx.destination);
    applyVolumes();
    loadPiano();
  }
  function applyVolumes() {
    if (!actx) return;
    const vol = id => ($(id) ? +$(id).value : 0.5);
    origGain.gain.value = muted('orig') ? 0 : vol('vol-orig');
    synthGain.gain.value = muted('synth') ? 0 : vol('vol-synth') * 0.5;
    chordGain.gain.value = vol('vol-chords') * 0.5;
    trackGain.gain.value = muted('track') ? 0 : vol('vol-track');
    if (aud) aud.out.gain.value = auditionLevel();
  }
  // "8va" for the bass recording: an octave-up copy made once (granular pitch shift,
  // timing unchanged), used everywhere the recording is played.
  const ORIG_OCT_KEY = 'bassline-transcriber-orig-8va';
  let origOctBuffer = null, origOctFor = null;
  function octaveUp(buf) {
    const sr = buf.sampleRate, n = buf.length, nc = buf.numberOfChannels;
    const ch = Array.from({ length: nc }, (_, c) => buf.getChannelData(c));
    // grains of 80 ms read at double speed, Hann-windowed and overlap-added 4x (the
    // windows then sum to a constant 2); each grain reads input centred on its own
    // output position, so timing is kept
    const L = Math.round(0.08 * sr), hop = L >> 2, gain = 0.5 / nc;
    const win = new Float32Array(L);
    for (let k = 0; k < L; k++) win[k] = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / L);
    const y = new Float32Array(n);
    for (let o = -L; o < n; o += hop) {
      const from = o - (L >> 1);
      const k0 = Math.max(0, -o), k1 = Math.min(L, n - o);
      for (let k = k0; k < k1; k++) {
        const ii = from + 2 * k;
        if (ii < 0 || ii >= n) continue;
        let v = 0;
        for (let c = 0; c < nc; c++) v += ch[c][ii];
        y[o + k] += v * win[k] * gain;
      }
    }
    const out = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr });
    out.copyToChannel(y, 0);
    return out;
  }
  const origOctOn = () => !!($('orig-8va') && $('orig-8va').checked);
  function origBuffer() {
    if (!origOctOn() || !state.buffer) return state.buffer;
    if (origOctFor !== state.buffer) { origOctBuffer = octaveUp(state.buffer); origOctFor = state.buffer; }
    return origOctBuffer;
  }
  if ($('orig-8va')) {
    try { $('orig-8va').checked = localStorage.getItem(ORIG_OCT_KEY) === '1'; } catch (e) { /* ignore */ }
    $('orig-8va').onchange = () => {
      try { localStorage.setItem(ORIG_OCT_KEY, origOctOn() ? '1' : '0'); } catch (e) { /* ignore */ }
      if (origOctOn() && state.buffer && origOctFor !== state.buffer) {
        setProgress(0.5, 'Making an octave-up copy of the bass…');
        setTimeout(() => { origBuffer(); setProgress(null); if (playing) play(currentPos()); }, 30);
      } else if (playing) play(currentPos());
    };
  }

  // "8va": play the transcription synth an octave up, to tell it apart from the bass
  const OCT_KEY = 'bassline-transcriber-synth-8va';
  const synthShift = () => ($('synth-8va') && $('synth-8va').checked ? 12 : 0);
  if ($('synth-8va')) {
    try { $('synth-8va').checked = localStorage.getItem(OCT_KEY) === '1'; } catch (e) { /* ignore */ }
    $('synth-8va').onchange = () => { try { localStorage.setItem(OCT_KEY, $('synth-8va').checked ? '1' : '0'); } catch (e) { /* ignore */ } };
  }
  const MIN_AUDITION_VOL = 0.25;
  const auditionLevel = () => (muted('synth') ? 0 : Math.max(MIN_AUDITION_VOL, $('vol-synth') ? +$('vol-synth').value : 0.5) * 0.5);
  // Mute checkboxes for the bass recording, the synth and the reference track
  // (also Ctrl/Alt+1, 2, 3); remembered per browser.
  const MUTE_IDS = { orig: 'mute-orig', synth: 'mute-synth', track: 'mute-track' };
  const muted = which => !!($(MUTE_IDS[which]) && $(MUTE_IDS[which]).checked);
  function saveMutes() {
    try { localStorage.setItem('bassline-transcriber-mutes', JSON.stringify(Object.keys(MUTE_IDS).filter(muted))); } catch (e) { /* ignore */ }
  }
  function refreshMuteLook() {
    for (const [w, id] of Object.entries(MUTE_IDS)) {
      const slider = $({ orig: 'vol-orig', synth: 'vol-synth', track: 'vol-track' }[w]);
      if (slider) slider.closest('label').classList.toggle('muted-track', muted(w));
    }
  }
  function toggleMute(which) {
    const cb = $(MUTE_IDS[which]);
    if (!cb) return;
    cb.checked = !cb.checked;
    saveMutes(); refreshMuteLook(); applyVolumes();
  }
  try {
    const saved = JSON.parse(localStorage.getItem('bassline-transcriber-mutes') || '[]');
    for (const w of saved) if ($(MUTE_IDS[w])) $(MUTE_IDS[w]).checked = true;
  } catch (e) { /* ignore */ }
  for (const id of Object.values(MUTE_IDS)) if ($(id)) $(id).onchange = () => { saveMutes(); refreshMuteLook(); applyVolumes(); };
  refreshMuteLook();
  for (const id of ['vol-orig', 'vol-synth', 'vol-chords', 'vol-track']) if ($(id)) $(id).oninput = applyVolumes;

  // Rootless comping voicing (the bass has the root): the other chord tones in close
  // position, choosing the inversion whose centre sits nearest middle C.
  function voicing(chord) {
    let pcs = Array.from(chord.tones).filter(pc => pc !== chord.rootPc);
    if (pcs.length < 2) pcs = Array.from(chord.tones);
    let best = null, bestDist = Infinity;
    for (let r = 0; r < pcs.length; r++) {
      const order = pcs.slice(r).concat(pcs.slice(0, r));
      const notes = [];
      let prev = 51;
      for (const pc of order) {
        let m = prev + 1;
        while (((m % 12) + 12) % 12 !== pc) m++;
        notes.push(m);
        prev = m;
      }
      const centre = notes.reduce((a, b) => a + b, 0) / notes.length;
      if (Math.abs(centre - 61) < bestDist) { bestDist = Math.abs(centre - 61); best = notes; }
    }
    return best;
  }

  function synthNote(midi, a, z, ghost) {
    const osc = actx.createOscillator();
    osc.setPeriodicWave(bassWave);
    osc.frequency.value = 440 * Math.pow(2, (midi + synthShift() - 69) / 12);
    osc.detune.value = tuningCents();
    const env = actx.createGain();
    if (ghost) {
      // ghost note: a short, quiet, muted thump
      z = Math.min(z, a + 0.07);
      env.gain.setValueAtTime(0, a);
      env.gain.linearRampToValueAtTime(0.3, a + 0.004);
      env.gain.setTargetAtTime(0, a + 0.01, 0.02);
    } else {
    // soft pluck: quick attack, natural decay, short release
    env.gain.setValueAtTime(0, a);
    env.gain.linearRampToValueAtTime(0.7, a + 0.006);
    env.gain.setTargetAtTime(0.25, a + 0.006, 0.18);
    env.gain.setTargetAtTime(0, Math.max(a + 0.02, z - 0.06), 0.02);
    }
    osc.connect(env).connect(synthFilter);
    osc.start(a);
    osc.stop(z + 0.1);
    osc.onended = () => { osc._done = true; };
    live.push(osc);
  }

  // ---- piano for the chord stabs --------------------------------------------------------
  // Salamander Grand Piano samples (Yamaha C5, via the Tone.js audio repo on jsDelivr)
  // every minor third; each note uses the nearest sample, re-pitched by at most a
  // semitone and a half. Offline, a synthesized piano-like tone is used instead.
  const PIANO_URL = 'https://cdn.jsdelivr.net/gh/Tonejs/audio@master/salamander/';
  const PIANO_NOTES = { 48: 'C3', 51: 'Ds3', 54: 'Fs3', 57: 'A3', 60: 'C4', 63: 'Ds4', 66: 'Fs4', 69: 'A4', 72: 'C5', 75: 'Ds5' };
  // Everything we synthesize is tuned to the recording (old records are often off
  // A440; a piano a few cents off the band sounds like a honky-tonk).
  const tuningCents = () => (state.result ? state.result.tuning * 100 : 0);
  const piano = { samples: new Map(), loading: null, failed: false };
  function loadPiano() {
    if (piano.loading) return piano.loading;
    piano.loading = Promise.all(Object.entries(PIANO_NOTES).map(async ([midi, name]) => {
      const res = await fetch(PIANO_URL + name + '.mp3');
      if (!res.ok) throw new Error(res.status);
      piano.samples.set(+midi, await actx.decodeAudioData(await res.arrayBuffer()));
    })).catch(err => { console.warn('Piano samples unavailable, using synth piano:', err); piano.failed = true; });
    return piano.loading;
  }
  let pianoWave = null;
  function pianoNote(m, at, len, vel, out) {
    const hold = at + len, release = 0.3;
    const env = actx.createGain();
    let keys = Array.from(piano.samples.keys());
    if (keys.length === Object.keys(PIANO_NOTES).length) {
      const root = keys.reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a));
      const src = actx.createBufferSource();
      src.buffer = piano.samples.get(root);
      src.playbackRate.value = Math.pow(2, (m - root + tuningCents() / 100) / 12);
      env.gain.setValueAtTime(vel, at);
      env.gain.setValueAtTime(vel, hold);
      env.gain.setTargetAtTime(0, hold, release / 4); // damper
      src.connect(env).connect(out);
      src.start(at);
      src.stop(hold + release * 2);
      src.onended = () => { src._done = true; };
      live.push(src);
      return;
    }
    // synth fallback: bright attack that mellows, two slightly detuned partial sets
    if (!pianoWave) {
      const a = [0, 1, 0.55, 0.35, 0.2, 0.14, 0.08, 0.05, 0.03];
      pianoWave = actx.createPeriodicWave(new Float32Array(a.length), Float32Array.from(a));
    }
    const lp = actx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(4000, at);
    lp.frequency.setTargetAtTime(900, at, 0.25);
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(vel * 0.6, at + 0.004);
    env.gain.setTargetAtTime(vel * 0.25, at + 0.004, 0.3);
    env.gain.setTargetAtTime(0, hold, release / 4);
    lp.connect(env).connect(out);
    for (const det of [-3, 3]) {
      const osc = actx.createOscillator();
      osc.setPeriodicWave(pianoWave);
      osc.frequency.value = 440 * Math.pow(2, (m - 69) / 12);
      osc.detune.value = det + tuningCents();
      osc.connect(lp);
      osc.start(at);
      osc.stop(hold + release * 2);
      osc.onended = () => { osc._done = true; };
      live.push(osc);
    }
  }

  // An eighth-note piano stab on a chord change (notes rolled by a few ms, slight
  // velocity variation, so it doesn't sound machine-made).
  function chordStab(chord, at, len) {
    const notes = voicing(chord);
    const vel = 0.5 / Math.sqrt(notes.length);
    notes.forEach((m, i) => pianoNote(m, at + i * 0.006, len, vel * (0.95 + Math.random() * 0.1), chordGain));
  }

  // A short pluck at a given pitch (feedback for arrow-key transposition).
  function blip(midi) {
    ensureCtx();
    actx.resume();
    const now = actx.currentTime + 0.01;
    const osc = actx.createOscillator();
    osc.setPeriodicWave(bassWave);
    osc.frequency.value = 440 * Math.pow(2, (midi + synthShift() - 69) / 12);
    osc.detune.value = tuningCents();
    const env = actx.createGain();
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(0.7, now + 0.006);
    env.gain.setTargetAtTime(0, now + 0.05, 0.12);
    const lp = actx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    const out = actx.createGain();
    out.gain.value = auditionLevel();
    osc.connect(env).connect(lp).connect(out).connect(actx.destination);
    osc.start(now);
    osc.stop(now + 0.6);
  }

  // ---- audition while dragging a note ------------------------------------------------
  let aud = null;
  function startAudition(ts, te, midi) {
    if (!state.buffer) return;
    ensureCtx();
    actx.resume();
    if (playing) pause();
    stopAudition();
    const loopStart = Math.max(0, ts - 0.02);
    const loopEnd = Math.min(duration(), Math.max(loopStart + 0.2, te));
    const now = actx.currentTime + 0.03;
    const src = actx.createBufferSource();
    src.buffer = origBuffer();
    src.loop = true;
    src.loopStart = loopStart;
    src.loopEnd = loopEnd;
    src.connect(origGain);
    src.start(now, loopStart);
    const osc = actx.createOscillator();
    osc.setPeriodicWave(bassWave);
    osc.frequency.value = 440 * Math.pow(2, (midi + synthShift() - 69) / 12);
    osc.detune.value = tuningCents();
    const env = actx.createGain();
    env.gain.value = 0;
    // own output path so the dragged pitch stays audible (at least 10%) even when
    // the synth slider is turned down
    const filter = actx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 900;
    const out = actx.createGain();
    out.gain.value = auditionLevel();
    osc.connect(env).connect(filter).connect(out).connect(actx.destination);
    osc.start(now);
    aud = { src, osc, env, out, timer: null };
    // one pluck, then a steady held tone for as long as the mouse is held
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(0.7, now + 0.006);
    env.gain.setTargetAtTime(0.4, now + 0.006, 0.15);
  }
  function updateAudition(midi) {
    if (!aud) return;
    aud.osc.frequency.setTargetAtTime(440 * Math.pow(2, (midi + synthShift() - 69) / 12), actx.currentTime, 0.005);
  }
  // Play a note's stretch of the recording once, with the synth on its pitch(es).
  let once = null;
  function stopOnce() {
    if (!once) return;
    for (const n of once) { try { n.stop(); } catch (e) { /* already stopped */ } }
    once = null;
  }
  function auditionOnce(ts, te, midis) {
    if (!state.buffer) return;
    ensureCtx();
    actx.resume();
    if (playing) pause();
    stopAudition();
    stopOnce();
    // one pluck: the synth decays naturally; the recording plays the note's stretch,
    // capped at the same pluck length
    const PLUCK = 0.6;
    const start = Math.max(0, ts - 0.02), dur = Math.min(PLUCK, Math.max(0.15, te - start));
    const now = actx.currentTime + 0.03;
    const src = actx.createBufferSource();
    src.buffer = origBuffer();
    src.connect(origGain);
    src.start(now, start, dur);
    const nodes = [src];
    const lp = actx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    const out = actx.createGain();
    out.gain.value = auditionLevel();
    lp.connect(out).connect(actx.destination);
    for (const midi of midis) {
      const osc = actx.createOscillator();
      osc.setPeriodicWave(bassWave);
      osc.frequency.value = 440 * Math.pow(2, (midi + synthShift() - 69) / 12);
      osc.detune.value = tuningCents();
      const env = actx.createGain();
      env.gain.setValueAtTime(0, now);
      env.gain.linearRampToValueAtTime(0.7 / Math.sqrt(midis.length), now + 0.006);
      env.gain.setTargetAtTime(0, now + 0.006, PLUCK / 4);
      osc.connect(env).connect(lp);
      osc.start(now);
      osc.stop(now + PLUCK + 0.3);
      nodes.push(osc);
    }
    once = nodes;
  }

  // ← / →: step to the previous / next note (a whole chord at once), select it, move the
  // playhead there and play it once.
  function stepNote(dir) {
    if (!state.result) return;
    const sc = state.result.score, off = params.timingOffsetMs / 1000;
    const noteStarts = new Set(sc.events.filter(ev => !ev.cont).map(ev => ev.start));
    const restStarts = new Set(restPieces().map(r => r.start).filter(t => !noteStarts.has(t)));
    const starts = [...noteStarts, ...restStarts].sort((a, b) => a - b);
    if (!starts.length) return;
    const sel = selectedEvents();
    const rsel = sel.length ? null : activeRest();
    let idx;
    if (sel.length || rsel) {
      const anchor = rsel ? rsel.start : dir > 0 ? Math.max(...sel.map(ev => ev.start)) : Math.min(...sel.map(ev => ev.start));
      idx = dir > 0 ? starts.findIndex(st => st > anchor) : starts.length - 1 - [...starts].reverse().findIndex(st => st < anchor);
      if (dir < 0 && idx === starts.length) idx = -1;
    } else {
      // from the playhead
      const timeOf = st => relTickTime(st);
      const pos = playing ? currentPos() : playPos;
      idx = dir > 0 ? starts.findIndex(st => timeOf(st) > pos + 0.01) : starts.length - 1 - [...starts].reverse().findIndex(st => timeOf(st) < pos - 0.01);
      if (dir < 0 && idx === starts.length) idx = -1;
    }
    if (idx < 0 || idx >= starts.length) return;
    if (restStarts.has(starts[idx])) {
      // a rest: select it and move the playhead there (nothing to play)
      selectRest(starts[idx]);
      if (playing) pause();
      playPos = Math.max(0, relTickTime(starts[idx]));
      updateTime();
      moveSheetCursor(playPos);
      const w = roll.clientWidth / state.view.pxPerSec;
      if (playPos < state.view.t0 + w * 0.05 || playPos > state.view.t0 + w * 0.95) { state.view.t0 = playPos - w * 0.3; clampView(); }
      drawRoll();
      return;
    }
    const group = sc.events.filter(ev => !ev.cont && ev.start === starts[idx]);
    state.selection = new Set(group.map(ev => keyOf(ev.src)));
    updateEditsBar();
    const ts = sc.beatMap.beatToTime(group[0].perfStart) - off;
    const te = Math.max(...group.map(ev => sc.beatMap.beatToTime(ev.perfEnd) - off));
    if (playing) pause();
    playPos = Math.max(0, ts);
    updateTime();
    moveSheetCursor(playPos);
    const span = roll.clientWidth / state.view.pxPerSec;
    if (ts < state.view.t0 + span * 0.05 || te > state.view.t0 + span * 0.95) { state.view.t0 = ts - span * 0.3; clampView(); }
    drawRoll();
    auditionOnce(ts, te, group.map(ev => ev.midi));
  }

  // Shift+←/→: span selection. The note where the span started stays put (the anchor)
  // and the other end moves one note (or chord) at a time, so the span grows or shrinks.
  let span = null; // { anchor, focus, sig }
  const selSig = () => Array.from(state.selection).sort().join(',');
  function extendSelection(dir) {
    const sc = state.result.score;
    const starts = [...new Set(sc.events.map(ev => ev.start))].sort((a, b) => a - b);
    const sel = selectedEvents();
    if (!sel.length) { stepNote(dir); return; }
    if (!span || span.sig !== selSig()) {
      const lo = Math.min(...sel.map(ev => ev.start)), hi = Math.max(...sel.map(ev => ev.start));
      span = dir > 0 ? { anchor: lo, focus: hi } : { anchor: hi, focus: lo };
    }
    const i = starts.indexOf(span.focus);
    const j = i < 0 ? -1 : i + dir;
    if (j < 0 || j >= starts.length) return;
    span.focus = starts[j];
    const a = Math.min(span.anchor, span.focus), b = Math.max(span.anchor, span.focus);
    state.selection = new Set(sc.events.filter(ev => ev.start >= a && ev.start <= b).map(ev => keyOf(ev.src)));
    span.sig = selSig();
    updateEditsBar();
    // show the moving end and play it once
    const group = sc.events.filter(ev => ev.start === span.focus);
    const off = params.timingOffsetMs / 1000;
    const ts = sc.beatMap.beatToTime(group[0].perfStart) - off;
    const te = Math.max(...group.map(ev => sc.beatMap.beatToTime(ev.perfEnd) - off));
    const w = roll.clientWidth / state.view.pxPerSec;
    if (ts < state.view.t0 + w * 0.05 || te > state.view.t0 + w * 0.95) { state.view.t0 = ts - w * 0.3; clampView(); }
    drawRoll();
    if (!playing) auditionOnce(ts, te, group.map(ev => ev.midi));
  }

  function stopAudition() {
    if (!aud) return;
    clearInterval(aud.timer);
    const t = actx.currentTime;
    aud.env.gain.cancelScheduledValues(t);
    aud.env.gain.setTargetAtTime(0, t, 0.01);
    try { aud.src.stop(t + 0.03); aud.osc.stop(t + 0.05); } catch (e) { /* already stopped */ }
    aud = null;
  }

  // Look-ahead scheduler: only notes in the next second get audio nodes, so long
  // tracks don't create thousands of nodes up front.
  const LOOKAHEAD = 1.0;
  let queue = [], qi = 0, schedTimer = null;
  function buildQueue(from, lp) {
    const sc = state.result.score, off = params.timingOffsetMs / 1000;
    const q = [];
    if (lp) return buildQueue(from).filter(e => e.t < lp.b - 0.005).map(e => (e.kind === 'note' ? Object.assign(e, { end: Math.min(e.end, lp.b) }) : e));
    for (const ev of sc.events) {
      if (ev.cont) continue; // a tied continuation: the held note keeps sounding
      const ts = sc.beatMap.beatToTime(ev.perfStart) - off, te = sc.beatMap.beatToTime(ev.soundEnd || ev.perfEnd) - off;
      if (te <= from) continue;
      q.push({ t: Math.max(ts, from), kind: 'note', midi: ev.midi, end: te, ghost: !!ev.src.ghost });
    }
    if (state.chart && sc.chords) {
      // the chord already sounding where playback starts is played right away
      let current = null;
      for (const c of sc.chords) if (c.tones && sc.beatMap.beatToTime(c.absBeat) - off < from - 0.01) current = c;
      if (current) {
        const len = Math.max(0.05, sc.beatMap.beatToTime(current.absBeat + 0.5) - sc.beatMap.beatToTime(current.absBeat));
        q.push({ t: from, kind: 'chord', chord: current, len });
      }
      for (const c of sc.chords) {
        const ts = sc.beatMap.beatToTime(c.absBeat) - off;
        if (ts < from - 0.01 || !c.tones) continue;
        const len = Math.max(0.05, sc.beatMap.beatToTime(c.absBeat + 0.5) - sc.beatMap.beatToTime(c.absBeat));
        q.push({ t: ts, kind: 'chord', chord: c, len });
      }
    }
    return q.sort((x, y) => x.t - y.t);
  }
  function pump() {
    if (!playing) return;
    // on a loop, pass k > 0 of the zone starts at virtual time b + (k-1)(b-a)
    const horizon = virtualPos() + LOOKAHEAD * playRate;
    const shift = () => (loopPass ? playLoop.b + (loopPass - 1) * (playLoop.b - playLoop.a) - playLoop.a : 0);
    const ctxAt = t => startCtxTime + (t + shift() - startPos) / playRate;
    for (;;) {
      if (qi >= queue.length) {
        if (!playLoop) break;
        loopPass++;
        queue = buildQueue(playLoop.a, playLoop);
        qi = 0;
        if (!queue.length) break;
      }
      if (queue[qi].t + shift() >= horizon) break;
      const e = queue[qi++];
      const at = ctxAt(e.t);
      if (at < actx.currentTime) continue;
      try {
        if (e.kind === 'note') synthNote(e.midi, at, ctxAt(Math.max(e.t + 0.05, e.end)), e.ghost);
        else chordStab(e.chord, at, e.len / playRate);
      } catch (err) { console.error(err); }
    }
    // forget nodes that have finished
    if (live.length > 400) live = live.filter(n => !n._done);
  }

  // ---- loop zone (Alt+drag in the piano roll) ------------------------------------------
  // Playback inside it repeats until stopped; the audio loops natively (buffer source /
  // Signalsmith loop points) and the synth and chords are rescheduled for each pass.
  // (loop is declared with the roll drag state)
  function setLoop(l, startPlaying) {
    loop = l;
    if (l && startPlaying) { playPos = l.a; play(l.a); }
    else if (playing) play(currentPos());
    else drawRoll();
    flashEditsBar(l ? `Loop ${fmtTime(l.a)}–${fmtTime(l.b)} (Alt+click to remove)` : 'Loop removed');
  }

  // ---- playback speed ----------------------------------------------------------------
  // Below full speed the recording and the track go through Signalsmith Stretch (an
  // AudioWorklet time-stretcher, pitch kept); the synth and chords are simply scheduled
  // on the slowed timeline.
  const SPEED_KEY = 'bassline-transcriber-speed';
  let speed = 1, playRate = 1, stretchLive = [], playLoop = null, loopPass = 0;
  const stretch = { orig: null, track: null, latency: 0.2, preparing: null };
  try { const v = +localStorage.getItem(SPEED_KEY); if ([0.25, 0.5, 0.75, 1].includes(v)) speed = v; } catch (e) { /* ignore */ }
  const stretchReady = () => !!(stretch.orig && stretch.orig.for === state.buffer &&
    (!state.drumsBuffer || (stretch.track && stretch.track.for === state.drumsBuffer)));
  async function stretchNode(buf, mono, out) {
    if (typeof SignalsmithStretch !== 'function') throw new Error('the time-stretch library did not load');
    const node = await SignalsmithStretch(actx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [mono ? 1 : 2] });
    node.connect(out);
    let chans;
    if (mono) {
      // the bass, downmixed: half the memory of a stereo copy
      const y = new Float32Array(buf.length), nc = buf.numberOfChannels;
      for (let c = 0; c < nc; c++) { const x = buf.getChannelData(c); for (let i = 0; i < y.length; i++) y[i] += x[i] / nc; }
      chans = [y];
    } else {
      chans = [buf.getChannelData(0), buf.getChannelData(Math.min(1, buf.numberOfChannels - 1))].map(x => x.slice());
    }
    await node.addBuffers(chans);
    return { node, for: buf };
  }
  function disposeStretch(which) {
    const st = stretch[which];
    if (!st) return;
    try { st.node.stop(); st.node.dropBuffers(); st.node.disconnect(); } catch (e) { /* gone */ }
    stretch[which] = null;
  }
  function prepareStretch() {
    if (stretch.preparing) return stretch.preparing;
    ensureCtx();
    setProgress(0.5, 'Preparing slow playback…');
    stretch.preparing = (async () => {
      if (!stretch.orig || stretch.orig.for !== state.buffer) {
        disposeStretch('orig');
        stretch.orig = await stretchNode(state.buffer, true, origGain);
        stretch.latency = Math.max(0.05, Math.min(0.5, await stretch.orig.node.latency()));
      }
      if (state.drumsBuffer && (!stretch.track || stretch.track.for !== state.drumsBuffer)) {
        disposeStretch('track');
        stretch.track = await stretchNode(state.drumsBuffer, false, trackGain);
      } else if (!state.drumsBuffer) disposeStretch('track');
    })().finally(() => { stretch.preparing = null; setProgress(null); });
    return stretch.preparing;
  }
  function setSpeed(v) {
    speed = v;
    try { localStorage.setItem(SPEED_KEY, String(v)); } catch (e) { /* ignore */ }
    document.querySelectorAll('#speed-seg button').forEach(b => {
      const on = +b.dataset.speed === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (playing) play(currentPos());
  }
  document.querySelectorAll('#speed-seg button').forEach(b => { b.onclick = () => setSpeed(+b.dataset.speed); });
  document.querySelectorAll('#speed-seg button').forEach(b => b.classList.toggle('on', +b.dataset.speed === speed));

  function play(from) {
    if (!state.buffer || !state.result) return;
    ensureCtx();
    actx.resume();
    const rate = speed;
    if (rate !== 1 && !stretchReady()) {
      // first slowed play (or a new file): get the time-stretch engines ready first
      prepareStretch().then(() => play(from), err => {
        console.error(err);
        flashEditsBar('Slow playback is not available (' + err.message + '); playing at full speed');
        setSpeed(1);
        play(from);
      });
      return;
    }
    stopNodes();
    playRate = rate;
    playLoop = loop && loop.b > loop.a ? loop : null;
    if (playLoop && (from < playLoop.a || from >= playLoop.b - 0.01)) from = playLoop.a;
    let when;
    if (rate === 1) {
      when = actx.currentTime + 0.06;
      const src = actx.createBufferSource();
      src.buffer = origBuffer();
      src.connect(origGain);
      if (playLoop) { src.loop = true; src.loopStart = playLoop.a; src.loopEnd = playLoop.b; }
      src.start(when, from);
      live.push(src);
      if (state.drumsBuffer) {
        // the reference track, on the bass's timeline
        const tr = actx.createBufferSource();
        tr.buffer = state.drumsBuffer;
        tr.connect(trackGain);
        const pos = from + state.trackOffset;
        if (playLoop && playLoop.a + state.trackOffset >= 0) {
          tr.loop = true; tr.loopStart = playLoop.a + state.trackOffset; tr.loopEnd = playLoop.b + state.trackOffset;
        }
        if (pos >= 0) tr.start(when, pos); else tr.start(when - pos, 0);
        live.push(tr);
      }
    } else {
      // slowed: Signalsmith Stretch keeps the pitch (and does the bass 8va itself)
      when = actx.currentTime + stretch.latency + 0.05;
      const lp = off => (playLoop ? { loopStart: playLoop.a + off, loopEnd: playLoop.b + off } : { loopStart: 0, loopEnd: 0 });
      stretch.orig.node.schedule(Object.assign({ active: true, input: from, rate, semitones: origOctOn() ? 12 : 0, output: when }, lp(0)));
      stretchLive.push(stretch.orig.node);
      if (state.drumsBuffer && stretch.track) {
        const pos = from + state.trackOffset;
        const tl = playLoop && playLoop.a + state.trackOffset >= 0 ? lp(state.trackOffset) : lp(-Infinity);
        if (!playLoop || playLoop.a + state.trackOffset < 0) { tl.loopStart = 0; tl.loopEnd = 0; }
        stretch.track.node.schedule(Object.assign(pos >= 0 ? { active: true, input: pos, rate, output: when }
          : { active: true, input: 0, rate, output: when - pos / rate }, tl));
        stretchLive.push(stretch.track.node);
      }
    }
    startCtxTime = when;
    startPos = from;
    playing = true;
    tapSession = null;
    followKey = null;
    queue = buildQueue(from, playLoop);
    qi = 0;
    loopPass = 0;
    pump();
    clearInterval(schedTimer);
    schedTimer = setInterval(pump, 100);
    $('play-btn').textContent = '❚❚ Pause';
    requestAnimationFrame(frame);
  }
  function stopNodes() {
    clearInterval(schedTimer);
    for (const n of live) { try { n.stop(); } catch (e) { /* already stopped */ } }
    live = [];
    for (const n of stretchLive) { try { n.stop(); } catch (e) { /* not running */ } }
    stretchLive = [];
  }
  function pause() {
    if (!playing) return;
    playPos = currentPos();
    playing = false;
    stopNodes();
    $('play-btn').textContent = '▶ Play';
  }
  // Stop while playing: stay on the note that was playing (at its start), so Play picks
  // up from there. Stop again while stopped: back to the beginning.
  function stop() {
    if (playing) {
      pause();
      const ts = selectNoteAtPlayhead(playPos);
      if (ts != null) playPos = Math.max(0, ts);
      updateTime();
      moveSheetCursor(playPos);
      if (state.result) drawRoll();
      return;
    }
    playPos = 0;
    hideSheetCursor();
    updateTime();
    if (state.result) drawRoll();
  }
  function seek(t) {
    playPos = t;
    if (playing) play(t);
    else { updateTime(); moveSheetCursor(t); drawRoll(); }
  }
  // time on the unwrapped playback timeline, and the song position (wrapped into the loop)
  function virtualPos() { return startPos + Math.max(0, actx.currentTime - startCtxTime) * playRate; }
  function currentPos() {
    if (!playing) return playPos;
    const v = virtualPos();
    if (!playLoop || v < playLoop.b) return v;
    return playLoop.a + ((v - playLoop.b) % (playLoop.b - playLoop.a));
  }
  const fmtTime = t => Math.floor(t / 60) + ':' + (t % 60).toFixed(1).padStart(4, '0');
  function updateTime() { $('time-display').textContent = fmtTime(playPos) + ' / ' + fmtTime(duration()); }
  // While playing, the note under the playhead becomes the selection, so pausing or
  // stopping leaves you on it (for the arrow keys, Shift+arrows, edits, and Play).
  let followKey = null;
  function selectNoteAtPlayhead(t) {
    const sc = state.result && state.result.score;
    if (!sc) return null;
    const off = params.timingOffsetMs / 1000;
    let cur = null;
    for (const ev of sc.events) {
      const ts = sc.beatMap.beatToTime(ev.perfStart) - off;
      if (ts > t + 0.005) break;
      cur = ev;
    }
    if (!cur) return null;
    if (cur.start !== followKey) {
      followKey = cur.start;
      state.selection = new Set(sc.events.filter(ev => ev.start === cur.start).map(ev => keyOf(ev.src)));
      updateEditsBar();
    }
    return sc.beatMap.beatToTime(cur.perfStart) - off;
  }
  function frame() {
    if (!playing) return;
    playPos = currentPos();
    if (playPos >= duration()) { stop(); return; }
    selectNoteAtPlayhead(playPos);
    if ($('follow').checked) {
      const span = roll.clientWidth / state.view.pxPerSec;
      if (playPos > state.view.t0 + span * 0.85 || playPos < state.view.t0) {
        state.view.t0 = playPos - span * 0.15;
        clampView();
      }
      moveSheetCursor(playPos);
    }
    updateTime();
    drawRoll();
    requestAnimationFrame(frame);
  }
  $('play-btn').onclick = () => (playing ? pause() : play(playPos));
  $('stop-btn').onclick = stop;

  // "Beat 1 here": the note starting at the playhead lands exactly on the nearest beat
  // (via the timing nudge), and that beat becomes beat 1 of a bar (via the barline
  // controls: Chart offset with a chord chart, "First note falls on beat" without).
  function beatOneAtPlayhead() {
    if (!state.result) return;
    let t = playing ? currentPos() : playPos;
    // a click near a note means that note: use its detected start (within 80 ms)
    let near = null;
    for (const n of state.result.notes) if (Math.abs(n.start - t) < 0.08 && (!near || Math.abs(n.start - t) < Math.abs(near.start - t))) near = n;
    if (near) t = near.start;
    const beats = state.result.beats || state.beats;
    let i = 0;
    for (let k = 1; k < beats.length; k++) if (Math.abs(beats[k] - t) < Math.abs(beats[i] - t)) i = k;
    params.timingOffsetMs = Math.max(-250, Math.min(250, Math.round((beats[i] - t) * 1000)));
    recompute();
    const bpb = params.beatsPerBar;
    const sc = state.result.score;
    const delta = (((i - sc.barStartBeat) % bpb) + bpb) % bpb; // beats from the bar start to beat i
    if (delta) {
      if (state.chart && state.result.place) {
        let d = delta;
        if (d > bpb / 2) d -= bpb;
        params.chartOffsetBeats = Math.max(-8, Math.min(8, params.chartOffsetBeats + d));
      } else {
        params.downbeatShift = (((params.downbeatShift - delta) % bpb) + bpb) % bpb;
      }
      recompute();
    }
    saveParams();
    syncControls();
  }
  $('beat1-btn').onclick = beatOneAtPlayhead;
  // Space plays / pauses wherever the focus is (buttons, checkboxes, sliders, the roll),
  // except while typing in a text box. Handled in the capture phase so a focused button
  // or checkbox is not also activated.
  const isTextField = el => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && ['text', 'number', 'search', 'email', 'password', 'url'].includes(el.type)));
  window.addEventListener('keydown', e => {
    if (e.code !== 'Space' || isTextField(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat && state.result) playing ? pause() : play(playPos);
  }, true);
  window.addEventListener('keyup', e => {
    if (e.code === 'Space' && !isTextField(document.activeElement)) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  document.addEventListener('keydown', e => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
    if ((e.ctrlKey || e.metaKey) && !typing && state.result && ['c', 'x', 'v'].includes(e.key.toLowerCase())) {
      const k = e.key.toLowerCase();
      if (k === 'v' && clipboard) { e.preventDefault(); pasteAtPlayhead(); return; }
      if (k === 'c' && state.selection.size) { e.preventDefault(); copySelection(); return; }
      if (k === 'x' && state.selection.size) { e.preventDefault(); cutSelection(); return; }
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !typing && state.result && ['=', '+', '-', '_'].includes(e.key)) {
      // Ctrl+plus / Ctrl+minus zoom the piano roll around the playhead (not the page)
      e.preventDefault();
      zoomAroundPlayhead(e.key === '-' || e.key === '_' ? 1 / 1.4 : 1.4);
      return;
    }
    if ((e.ctrlKey || e.metaKey || e.altKey) && ['1', '2', '3'].includes(e.key) && !typing) {
      // Ctrl/Alt+1, 2, 3 mute or unmute the bass recording, the synth and the track
      // (some browsers keep Ctrl+number for switching tabs; Alt+number always works)
      e.preventDefault();
      toggleMute({ 1: 'orig', 2: 'synth', 3: 'track' }[e.key]);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) {
      e.preventDefault();
      undoEdit();
      return;
    }
    if (!typing && state.selection.size && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const step = e.ctrlKey || e.metaKey ? 12 : 1;
      transposeSelection(e.key === 'ArrowUp' ? step : -step);
      return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && state.selection.size && (e.key === 'q' || e.key === 'Q' || e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      snapSelection(e.key.toLowerCase() === 'q' ? 12 : 6);
      return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 't' || e.key === 'T') && playing) {
      e.preventDefault();
      tapBarline();
      return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'x' || e.key === 'X') && state.selection.size) {
      e.preventDefault();
      toggleGhost();
      return;
    }
    if (!typing && (e.key === 'Delete' || e.key === 'Backspace') && state.selection.size) {
      e.preventDefault();
      deleteSelection();
      return;
    }
    if (!typing && state.result && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
        e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Shift+←/→ extend the selection note by note (span selection)
      e.preventDefault();
      extendSelection(e.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && LENGTH_KEYS[e.key] && state.result &&
        (state.selection.size || activeRest())) {
      e.preventDefault();
      setSelectionLength(LENGTH_KEYS[e.key]);
      return;
    }
    if (!typing && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
        !state.selection.size && activeRest()) {
      // Alt+←/→ on a rest: an eighth shorter / longer
      e.preventDefault();
      const r = activeRest();
      if (r.gapEnd !== null) setRestLength(r.gapEnd - r.start + (e.key === 'ArrowRight' ? 6 : -6));
      return;
    }
    if (!typing && state.selection.size && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
        (e.ctrlKey || e.metaKey || e.altKey) && !e.shiftKey) {
      // Ctrl+←/→ move the selected notes by an eighth; Alt+←/→ shorten/lengthen them by an eighth
      e.preventDefault();
      nudgeSelection(e.key === 'ArrowRight' ? 1 : -1, e.altKey ? 'length' : 'move');
      return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && state.result) {
      e.preventDefault();
      stepNote(e.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (!typing && e.key === 'Escape' && state.selection.size) {
      selectOnly(null);
      drawRoll();
      return;
    }

  });

  // ---- export -----------------------------------------------------------------------
  $('export-btn').onclick = () => {
    if (!state.xml) return;
    const blob = new Blob([state.xml], { type: 'application/vnd.recordare.musicxml+xml' });
    const a = document.createElement('a');
    const base = ((PROJECT && PROJECT.exportName.replace(/\.[^.]+$/, '')) || params.title || state.fileName.replace(/\.[^.]+$/, '')).replace(/[\\/:*?"<>|]+/g, '_');
    a.href = URL.createObjectURL(blob);
    a.download = base + '.musicxml';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  // ---- file input, drag & drop ----------------------------------------------------------
  $('file-input').onchange = e => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; };
  async function loadChart(file) {
    try {
      state.chart = await CH.readChartFile(file);
      if (state.chart.timeBeatType === 4 && state.chart.timeBeats !== params.beatsPerBar) {
        params.beatsPerBar = state.chart.timeBeats;
        saveParams();
      }
      syncControls();
      schedule();
    } catch (err) {
      console.error(err);
      alert('Could not read chord chart: ' + err.message);
    }
  }
  // ---- a project: load it, and hand over what is to be saved ----------------------------
  async function loadProject({ audio, track, trackName, chart }) {
    if (chart) {
      try {
        state.chart = await CH.readChartFile(chart);
        const beats = state.chart.timeBeats * 4 / state.chart.timeBeatType;
        if (Number.isInteger(beats) && beats > 1 && beats < 8 && !(PROJECT.work && PROJECT.work.params.beatsPerBar)) params.beatsPerBar = beats;
      } catch (err) { console.warn('No chords:', err.message); } // (a score without chord symbols)
    }
    if (track) { state.drumsBuffer = track; state.drumsName = trackName; }
    await loadArrayBuffer(audio, PROJECT.name);
  }
  // the edits and the settings that differ from the usual ones
  function work() {
    const base = startParams(), p = {};
    for (const k in params) if (k in DEFAULTS && params[k] !== base[k]) p[k] = params[k];
    return { params: p, edits: Array.from(state.edits.entries()), added: state.added, barlines: state.barlines, barOrigin: state.barOrigin, lead: state.lead, seed: state.seed, ...(state.given ? { given: state.given } : {}) };
  }
  // the score, where each bar of the recording is, and which of them are in the score
  function written() {
    const sc = state.result && state.result.score;
    if (!sc || !sc.measures.length) return null;
    const off = params.timingOffsetMs / 1000, sync = [];
    for (let k = 0; k <= sc.measures.length; k++) {
      const t = Math.round((sc.beatMap.beatToTime(sc.barStartBeat + k * sc.bpb) - off) * 1000) / 1000;
      if (!sync.length || t > sync[sync.length - 1].t) sync.push({ q: k * sc.bpb, t });
    }
    // (counted from the bar numbered 1; nothing is shown before that)
    const { from, to, base } = state.part, n = standsAlone() ? to : sc.measures.length;
    return { xml: state.xml, sync: sync.filter(s => s.q >= base * sc.bpb && s.q <= n * sc.bpb).map(s => ({ q: s.q - base * sc.bpb, t: s.t })),
      part: from > base || to < n ? { from: from - base, bars: n - base, beats: sc.bpb } : null };
  }
  $('chart-input').onchange = e => { if (e.target.files[0]) loadChart(e.target.files[0]); e.target.value = ''; };
  const isChartFile = f => /\.(musicxml|xml|mxl)$/i.test(f.name);
  // a dropped audio file is the bass if its name says so (but not "no bass"); any other
  // audio file becomes the reference track once a bass is loaded
  const isBassName = f => /bass/i.test(f.name) && !/no[ _-]?bass/i.test(f.name);
  const isTrackFile = f => !isBassName(f) && (!!state.buffer || /drum/i.test(f.name));
  $('drums-input').onchange = e => { if (e.target.files[0]) loadDrums(e.target.files[0]); e.target.value = ''; };
  if (!PROJECT) window.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  if (!PROJECT) window.addEventListener('drop', e => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    for (const f of e.dataTransfer.files) {
      if (isChartFile(f)) loadChart(f); else if (isTrackFile(f)) loadDrums(f); else loadFile(f);
    }
  });

  window.addEventListener('resize', () => { if (state.result) drawRoll(); });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { readColors(); drawRoll(); });

  readColors();
  buildPanel();
  try { if (localStorage.getItem(PANEL_KEY) === '1') setParamsCollapsed(true, false); } catch (e) { /* ignore */ }
  updateEditsBar();
  drawRoll();

  // Dev convenience: ?src=<url> loads an audio file on startup.
  const src = new URLSearchParams(location.search).get('src');
  if (src) {
    fetch(src).then(r => r.arrayBuffer()).then(ab => loadArrayBuffer(ab, decodeURIComponent(src.split('/').pop())));
  }

  BT.app = { loadProject, work, written, state, params: () => params, recompute, loadChart, loadDrums };
})(window.BT = window.BT || {});
