import './styles.css';
import { createMultiEngine } from './engines/multi.js';
import { initDiag, diagEngineConfig, diagLatency, diagSingleStem, diagWatchContext, diagBackgroundLight, diagBackgroundConfig, diagBlendWhileLocked, diagBlendMode, diagNote } from './diag.js';
import { DEFAULT_CONFIG, BACKGROUND_CONFIG, BLEND_CONFIG, BLEND_SLOW_BELOW } from './engines/signalsmith.js';
import { Waveform, computePeaks, markerColor } from './waveform.js';
import { scoreText, parseScore, barAtQ, makeSyncMap, barTimes, truePoints, withSyncPoint, chordAt, degreeLabel, formOnlyXml, withoutDegreeText, joinChorusMarks, takeAbove } from './score.js';
import { ScoreView } from './scoreview.js';
import { readGrid, drawGrid } from './chordgrid.js';
import { createEqChain, EqGraph, normalizeEq, BUILTIN_PRESETS, EQ_TYPES, BAND_COLORS, hasGain, hasQ, cloneBands, defaultBands, F_MIN, F_MAX, Q_MIN, Q_MAX } from './eq.js';
import { createGrader } from './gradeui.js';
import * as db from './db.js';
import * as drive from './drive.js';
import * as projects from './projects.js';
import * as sheets from './sheets.js';
import { wholeSheet, cutSheet, swapChords, movedSync } from './onesheet.js';
import { parseLalalai, prettyStem, stemRank } from './projects.js';

// Normalize a song to a tracks array; single-track (legacy blob) songs wrap as one.
function songTracks(song) {
  if (song.tracks && song.tracks.length) return song.tracks;
  return [{ id: 'main', name: song.name, blob: song.blob, driveFileId: song.driveFileId, volume: 1 }];
}
// Sum stems into one buffer for the waveform display (stems sum to the full mix).
function mixBuffers(ctx, buffers) {
  if (buffers.length === 1) return buffers[0];
  const sr = buffers[0].sampleRate;
  const len = Math.max(...buffers.map((b) => b.length));
  const chs = Math.max(...buffers.map((b) => b.numberOfChannels));
  const out = ctx.createBuffer(chs, len, sr);
  for (let c = 0; c < chs; c++) {
    const o = out.getChannelData(c);
    for (const b of buffers) {
      const src = b.getChannelData(Math.min(c, b.numberOfChannels - 1));
      for (let i = 0; i < src.length; i++) o[i] += src[i];
    }
  }
  return out;
}

// ---------- icons ----------
const ICON_PLAY = `<svg class="ic-play" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.4086 9.35258C23.5305 10.5065 23.5305 13.4935 21.4086 14.6474L8.59662 21.6145C6.53435 22.736 4 21.2763 4 18.9671L4 5.0329C4 2.72368 6.53435 1.26402 8.59661 2.38548L21.4086 9.35258Z"/></svg>`;
const ICON_PAUSE = `<svg class="ic-pause" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2 6C2 4.11438 2 3.17157 2.58579 2.58579C3.17157 2 4.11438 2 6 2C7.88562 2 8.82843 2 9.41421 2.58579C10 3.17157 10 4.11438 10 6V18C10 19.8856 10 20.8284 9.41421 21.4142C8.82843 22 7.88562 22 6 22C4.11438 22 3.17157 22 2.58579 21.4142C2 20.8284 2 19.8856 2 18V6Z"/><path d="M14 6C14 4.11438 14 3.17157 14.5858 2.58579C15.1716 2 16.1144 2 18 2C19.8856 2 20.8284 2 21.4142 2.58579C22 3.17157 22 4.11438 22 6V18C22 19.8856 22 20.8284 21.4142 21.4142C20.8284 22 19.8856 22 18 22C16.1144 22 15.1716 22 14.5858 21.4142C14 20.8284 14 19.8856 14 18V6Z"/></svg>`;
const ICON_REWIND = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 12 20 5.5v13z"/><path d="M2 12 11 5.5v13z"/></svg>`;
const ICON_LIBRARY = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>`;
const ICON_SAVE = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h11l3 3v15H5z"/><path d="M8 3v5h7V3M8 21v-7h8v7"/></svg>`;
const ICON_RECORD = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle class="ic-rec" cx="12" cy="12" r="7.5"/><rect class="ic-recstop" x="6" y="6" width="12" height="12" rx="2"/></svg>`;
const ICON_METRONOME = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6l4 18H5zM6.5 15h11M12 15l6.5-9.5"/></svg>`;
const ICON_LIST = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg>`;
const ICON_TRASH = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>`;
// magnifier: round lens with a + / − inside, handle to the lower right
const ICON_ZOOM_IN = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="M15 15l5.5 5.5M7 10h6M10 7v6"/></svg>`;
const ICON_ZOOM_OUT = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="M15 15l5.5 5.5M7 10h6"/></svg>`;
const ICON_FRAME = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5v14M20 5v14M8 12h8M10.5 9.5 8 12l2.5 2.5M13.5 9.5 16 12l-2.5 2.5"/></svg>`;
const ICON_LOOP = `<svg viewBox="0 0 100 100" fill="currentColor" aria-hidden="true"><path d="M83.729,23.57c-0.007-0.562-0.32-1.084-0.825-1.337c-0.503-0.259-1.107-0.212-1.568,0.114l-5.944,4.262l-0.468,0.336c-6.405-6.391-15.196-10.389-24.938-10.389c-13.284,0-24.878,7.354-30.941,18.201l0.024,0.013c-0.548,1.183-0.124,2.607,1.026,3.271c0.001,0,0.001,0,0.002,0.001l8.136,4.697c1.218,0.704,2.777,0.287,3.48-0.932c0.006-0.011,0.009-0.023,0.015-0.034c3.591-6.404,10.438-10.747,18.289-10.747c4.879,0,9.352,1.696,12.914,4.5l-1.001,0.719l-5.948,4.262c-0.455,0.327-0.696,0.89-0.611,1.447c0.081,0.558,0.471,1.028,1.008,1.208l25.447,8.669c0.461,0.162,0.966,0.084,1.367-0.203c0.399-0.29,0.629-0.746,0.627-1.23L83.729,23.57z"/><path d="M79.904,61.958c0,0-0.001,0-0.002-0.001l-8.136-4.697c-1.218-0.704-2.777-0.287-3.48,0.932c-0.006,0.011-0.009,0.023-0.015,0.034c-3.591,6.404-10.438,10.747-18.289,10.747c-4.879,0-9.352-1.696-12.914-4.5l1.001-0.719l5.948-4.262c0.455-0.327,0.696-0.89,0.611-1.447c-0.081-0.558-0.471-1.028-1.008-1.208l-25.447-8.669c-0.461-0.162-0.966-0.084-1.367,0.203c-0.399,0.29-0.629,0.746-0.627,1.23l0.092,26.828c0.007,0.562,0.32,1.084,0.825,1.337c0.503,0.259,1.107,0.212,1.568-0.114l5.944-4.262l0.468-0.336c6.405,6.391,15.196,10.389,24.938,10.389c13.284,0,24.878-7.354,30.941-18.201L80.93,65.23C81.478,64.046,81.055,62.623,79.904,61.958z"/></svg>`;

function setPlayIcon(playing) {
  const b = $('#playBtn');
  if (b) b.classList.toggle('playing', !!playing);
}

// Keep the phone screen awake while playing (Screen Wake Lock API). Gated to
// mobile so it doesn't block screensavers on a laptop. The OS drops the lock
// when the tab is hidden, so it's re-acquired on visibility change while playing.
const IS_MOBILE = (() => {
  try { return matchMedia('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent); }
  catch { return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent); }
})();
let wakeLock = null;
async function acquireWakeLock() {
  if (!IS_MOBILE || !('wakeLock' in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* denied or not visible — ignore */ }
}
async function releaseWakeLock() {
  try { await wakeLock?.release(); } catch {}
  wakeLock = null;
}

// ---------- small helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const el = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
};
const fmtMs = (s) => `${fmt(s)}.${Math.floor((s % 1) * 10)}`;
let toastTimer;
function toast(msg) {
  let t = $('.toast');
  if (!t) { t = el('<div class="toast"></div>'); document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1600);
}

// ---------- app state ----------
const state = {
  audioCtx: null,
  gain: null,
  engine: null,
  song: null,
  buffer: null, // the summed-mix buffer (duration/peaks/bounds only)
  tracks: [], // loaded stems: { id, name, buffer, volume, muted }
  peaks: null,
  loops: [],
  librarySearch: '',
  libraryOpen: false,
  markers: [],
  selectedMarkers: new Set(),
  markersExpanded: false,
  span: 1, // marker-loop window size (in marker intervals)
  spanCustomOpen: false, // the Custom span input is showing
  markerWinIdx: 0, // start marker index of the loop window
  markerLoopActive: false,
  draftLoop: null, // { start, end }
  loopOn: false,
  speed: 1,
  pitch: 0,
  volume: 1, // output gain multiplier (boost quiet stems)
  playing: false,
  // Visual EQ: this song's settings, the selected band, and the saved presets
  eq: normalizeEq(null),
  eqSel: 2,
  eqPresets: loadEqPresets(),
  eqExpanded: false,
  // Sheet music: { parsed, map } for the open song (null = none / not loaded),
  // sync mode, and the bar (in playing order) picked for syncing
  score: null,
  scoreSync: false,
  scoreSel: null,
};

let wave;

// One-line keypad: preset buttons + a number field with stepper arrows (the
// same look as the loop-size keypad). Buttons carry data-<id>="<value>".
// back-arrow with a U-turn: "reset"
const ICON_RESET = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9.5 5.5 5 10l4.5 4.5"/><path d="M5 10h9.5a4.25 4.25 0 0 1 0 8.5H11"/></svg>`;
const ICON_STEP_UP = `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 6.5 5 3l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_STEP_DOWN = `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
function segLine({ id, label, values, fmt = String, min, max, title }) {
  return `<div class="ctlrow" title="${title}">
        <span class="ctllabel muted">${label}</span>
        <div class="segline" id="${id}Seg">
          ${values.map((v) => `<button class="seg-btn" data-${id}="${v}">${fmt(v)}</button>`).join('')}
          <div class="spanfield" id="${id}Field">
            <input type="number" id="${id}Custom" class="spaninput" min="${min}" max="${max}" step="1"${min >= 0 ? ' inputmode="numeric"' : ''} aria-label="${title}" />
            <span class="spinbtns"><button class="spinbtn" id="${id}Up" tabindex="-1" aria-label="Increase">${ICON_STEP_UP}</button><button class="spinbtn" id="${id}Down" tabindex="-1" aria-label="Decrease">${ICON_STEP_DOWN}</button></span>
          </div>
        </div>
      </div>`;
}
// Highlight the matching button, or the field when the value isn't a preset
// (or while you're typing in it); keep the field showing the current value.
function syncSegLine(id, value) {
  const inp = $(`#${id}Custom`);
  if (!inp) return;
  const typing = document.activeElement === inp;
  let match = false;
  document.querySelectorAll(`[data-${id}]`).forEach((b) => {
    const on = Number(b.dataset[id]) === value;
    if (on) match = true;
    b.classList.toggle('on', on && !typing);
  });
  $(`#${id}Field`).classList.toggle('on', !match || typing);
  if (!typing) inp.value = String(value);
  $(`#${id}Up`).disabled = value >= Number(inp.max);
  $(`#${id}Down`).disabled = value <= Number(inp.min);
}
function wireSegLine(id, get, set) {
  document.querySelectorAll(`[data-${id}]`).forEach((b) => (b.onclick = () => set(Number(b.dataset[id]))));
  $(`#${id}Up`).onclick = () => set(get() + 1);
  $(`#${id}Down`).onclick = () => set(get() - 1);
  wireSegField(id, get, set, () => syncSegLine(id, get()));
}
// The typed number field of a keypad line.
function wireSegField(id, get, set, sync) {
  const inp = $(`#${id}Custom`);
  inp.addEventListener('focus', () => { inp.select(); sync(); });
  // apply as you type only once the number is in range (typing "7" on the way to "75" must not jump to 25)
  inp.addEventListener('input', () => {
    const v = parseInt(inp.value, 10);
    if (!isNaN(v) && v >= Number(inp.min) && v <= Number(inp.max)) set(v);
  });
  inp.addEventListener('change', () => {
    const v = parseInt(inp.value, 10);
    if (!isNaN(v)) set(v); // out of range: set() clamps it
    inp.value = String(get());
  });
  inp.addEventListener('blur', () => sync());
}
// Pitch: −12 −1 [value] +1 +12 — the buttons step from the current value.
function syncPitchLine() {
  const inp = $('#pitchCustom');
  if (!inp) return;
  if (document.activeElement !== inp) inp.value = String(state.pitch);
  $('#pitchField').classList.toggle('on', state.pitch !== 0); // lit whenever the pitch is shifted
  document.querySelectorAll('[data-pitchstep]').forEach((b) => {
    b.disabled = Number(b.dataset.pitchstep) < 0 ? state.pitch <= -12 : state.pitch >= 12;
  });
  $('#pitchReset').disabled = state.pitch === 0;
}

// ---------- shell ----------
function render() {
  const app = $('#app');
  app.innerHTML = `
  <div class="drawer-backdrop" id="libBackdrop"></div>
  <aside class="drawer" id="libDrawer" aria-label="Projects" inert>
    <div class="drawer-head">
      <h2>Projects <span class="muted" id="libCount"></span></h2>
      <span style="flex:1"></span>
      <button class="btn ghost hidden" id="installBtn">Install</button>
      <button class="iconbtn" id="libraryClose" title="Close (Esc)" aria-label="Close projects">✕</button>
    </div>
    <input id="librarySearch" type="search" class="libsearch" placeholder="Filter projects" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" aria-label="Filter projects by name" />
    <label class="dropzone compact" id="dropzone">
      <input type="file" id="fileInput" accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac" multiple hidden />
      <strong>＋ New project</strong> <span class="muted">from audio files, or drop them here</span>
    </label>
    <div class="foldernote hidden" id="folderNote"><span id="folderNoteText"></span> <button class="btn" id="folderNoteBtn">Make folders…</button></div>
    <div class="songlist" id="songlist"></div>
  </aside>

  <div class="drawer-backdrop" id="foldersBackdrop"></div>
  <div class="popup hidden" id="foldersPanel" role="dialog" aria-label="Make project folders">
    <div class="drawer-head">
      <h2>Project folders</h2>
      <span style="flex:1"></span>
      <button class="iconbtn" id="foldersClose" title="Close (Esc)" aria-label="Close">✕</button>
    </div>
    <div class="bookmsg" id="foldersMsg" role="status"></div>
    <button class="btn primary" id="foldersGo"></button>
    <div class="booklist" id="foldersList"></div>
  </div>

  <div class="drawer-backdrop" id="bookBackdrop"></div>
  <div class="popup hidden" id="bookPanel" role="dialog" aria-label="Songbook">
    <div class="drawer-head">
      <h2>Songbook</h2>
      <span style="flex:1"></span>
      <button class="iconbtn" id="bookClose" title="Close (Esc)" aria-label="Close songbook">✕</button>
    </div>
    <input id="bookSearch" type="search" class="libsearch hidden" placeholder="Search tunes…" autocomplete="off" aria-label="Search tunes" />
    <div class="bookmsg muted hidden" id="bookMsg" role="status"></div>
    <button class="btn primary hidden" id="bookConnect">Connect Google Drive</button>
    <div class="booklist" id="bookList"></div>
  </div>

  <div class="drawer-backdrop" id="markersBackdrop"></div>
  <div class="popup hidden" id="markersPanel" role="dialog" aria-label="Markers">
    <div class="drawer-head">
      <h2>Markers</h2>
      <span style="flex:1"></span>
      <button class="iconbtn" id="markersClose" title="Close (Esc)" aria-label="Close markers">✕</button>
    </div>
    <div class="everybars hidden" id="everyBars">
      <div class="everyrow">
        <label for="everyCustom">Add a marker every</label>
        <div class="spanfield">
          <input type="number" id="everyCustom" class="spaninput" min="1" max="64" step="1" value="2" inputmode="numeric" />
          <span class="spinbtns"><button class="spinbtn" id="everyUp" tabindex="-1" aria-label="More bars">${ICON_STEP_UP}</button><button class="spinbtn" id="everyDown" tabindex="-1" aria-label="Fewer bars">${ICON_STEP_DOWN}</button></span>
        </div>
        <span id="everyUnit">bars</span>
        <button class="btn" id="everyAdd">Add</button>
      </div>
      <div class="everymsg muted" role="status"><span id="everyMsg"></span> <button class="btn ghost hidden" id="everyUndo">Undo</button></div>
    </div>
    <div class="markerhead">
      <label class="checkall"><input type="checkbox" id="markerSelectAll" /><span class="muted" style="font-size:12px">Select all</span></label>
      <button class="btn" id="deleteSelectedMarkers" disabled>Delete selected</button>
    </div>
    <div class="savedloops" id="markerlist"></div>
  </div>

  <div class="panel" id="emptyState">
    <div class="playerhead">
      <h2>Slowdowner</h2>
      <button class="libbtn" data-open-library title="Open library">${ICON_LIBRARY}<span>Projects</span></button>
    </div>
    <div class="startnote">
      <span class="spin" id="startSpin" aria-hidden="true">⟳</span>
      <div role="status"><b id="startHead">Opening…</b><p id="startMore"></p></div>
      <button class="btn primary hidden" id="startBtn"></button>
      <div class="startbar hidden" id="startBar"><i></i></div>
    </div>
  </div>

  <div class="panel hidden" id="player">
    <div class="playerhead">
      <h2 id="songTitle">—</h2>
      <button class="libbtn" data-open-library title="Open library">${ICON_LIBRARY}<span>Projects</span></button>
    </div>
    <div class="offnote hidden" id="offNote"><span>Not connected to Google Drive: changes stay on this device, and those from your other devices don’t show.</span><button class="btn" id="offConnect">Connect</button></div>
    <div class="wavewrap"><canvas class="wave" id="wave"></canvas><div class="waveloading hidden" id="waveLoading"><span class="spin">⟳</span> <span id="waveLoadingText">Loading…</span></div></div>
    <div class="wavetools">
      <span class="wavetools-l scorebar hidden" id="scoreBar">
        <span class="seg sheetseg hidden" id="sheetSeg" role="group" aria-label="Sheet music on show"></span>
        <span class="seg sheetseg hidden" id="viewSeg" role="group" aria-label="Show"><button class="seg-btn" data-view="score">Score</button><button class="seg-btn" data-view="chords">Chords</button></span>
        <button class="chip" id="scoreSyncBtn" title="Line the sheet music up with the recording">Sync</button>
        <span class="muted scorestatus" id="scoreStatus"></span>
      </span>
      <span class="wavetools-r">
        <span class="mono muted zoomlevel" id="zoomLevel" title="Zoom level (1× = whole song)">1×</span>
        <button class="btn zoombtn" id="zoomIn" title="Zoom in" aria-label="Zoom in">${ICON_ZOOM_IN}</button>
        <button class="btn zoombtn" id="zoomOut" title="Zoom out" aria-label="Zoom out">${ICON_ZOOM_OUT}</button>
        <button class="btn zoombtn" id="zoomFit" title="Fit whole song" aria-label="Fit whole song">⤢</button>
        <button class="btn zoombtn" id="zoomMarkers" title="Frame the first to last marker" aria-label="Frame the first to last marker" disabled>${ICON_FRAME}</button>
      </span>
    </div>
    <div class="scoresync hidden" id="scoreSyncTools">
        <button class="btn primary scoreset" id="scoreSet" title="Pin the picked bar's first beat to the playhead (B)">Bar 1 starts now</button>
        <button class="btn" id="scoreUnpin" title="Remove the picked bar's sync point">Unpin</button>
        <button class="btn ghost" id="scoreClear" title="Remove all sync points">Clear</button>
      </div>
    <div class="scoresynchint muted hidden" id="scoreSyncHint">Play the song and press the button on the first beat of each bar (a slower speed makes it easier), or pause right on a bar's first beat and press it. Tap a bar in the music to pick it. Bar lines show on the waveform while syncing.</div>
    <div class="scorewrap hidden" id="scoreWrap">
      <div class="scorestrip" id="scoreStrip"></div>
      <div class="scorestrip offstage" id="formStrip"></div>
      <div class="scoremsg muted hidden" id="scoreMsg"></div>
    </div>
    <div class="timerow"><span class="mono" id="curTime">0:00</span><span class="mono muted" id="loopReadout">No loop set</span><span class="mono muted" id="durTime">0:00</span></div>

    <div class="transportrow">
      <button class="btn tbtn" id="toStart" title="Back to start">⏮</button>
      <button class="btn rwbtn tbtn" id="rewind" title="Back 1 second">${ICON_REWIND}</button>
      <button class="btn tbtn" id="gradeRec" title="Record a take: counts in, then records you playing along" aria-label="Record a take">${ICON_RECORD}</button>
      <button class="playbtn-sm tbtn" id="playBtn" title="Play/pause (with your take, if there is one)" aria-label="Play/Pause">${ICON_PLAY}${ICON_PAUSE}</button>
      <button class="btn tbtn" id="countIn" title="4-beat count-in when you press play or go back to the start, and each time a loop starts again" aria-label="4-beat count-in">${ICON_METRONOME}<span class="countin-beat mono hidden" id="countInBeat"></span></button>
    </div>
    <div class="transportrow markerrow">
      <button class="btn tbtn" id="prevMarker" title="Previous marker (,) — moves the loop when a marker loop is on">◀</button>
      <button class="btn primary tbtn" id="addMarker" title="Add marker (M)">＋</button>
      <button class="btn tbtn" id="nextMarker" title="Next marker (.) — moves the loop when a marker loop is on">▶</button>
      <button class="btn tbtn" id="deleteCurrentMarker" title="Delete the marker at the playhead" disabled>🗑</button>
      <button class="btn tbtn" id="markersOpen" title="All markers" aria-label="All markers" aria-haspopup="dialog"><span class="markersicon">${ICON_LIST}<span class="mono" id="markersCount">0</span></span></button>
    </div>
    <div class="grademsg" id="gradeMsg" role="status"></div>
    <div class="gradewarn hidden" id="gradeWarn"><b>The song was recorded along with your bass.</b> It’s in your take too, and any marks are partly about the recording. If you use an amp over USB, turn the phone’s Bluetooth off and play the song through the USB device. On speakers, use headphones. Then record again.</div>
    <div class="loopsizerow">
      ${segLine({ id: 'span', label: `<button class="chip looptoggle" id="loopToggle" title="Loop on/off (L) — loops the marker span at the playhead (or the whole song)">${ICON_LOOP}</button>`, values: [1, 2, 3, 4, 5, 6], min: 1, max: 99, title: 'Loop size (in markers)' })}
    </div>
    <div class="speedrow">
      ${segLine({ id: 'speed', label: 'Speed', values: [35, 50, 65, 75, 85, 100], min: 25, max: 150, title: 'Playback speed (%)' })}
    </div>
    <div id="trackMix" class="trackmix">
      <button class="trackmix-head" aria-label="Show or hide the tracks"><span class="trackchev">▸</span> <span class="trackmix-title">Tracks</span> <span class="tracksum"></span></button>
      <div class="trackbody">
        <div id="trackRows"></div>
        <div id="takeRow"></div>
        <div class="control eqctl">
          <div class="eqhead">
            <button class="disclosure" id="eqToggle"><span id="eqChev">▸</span> EQ</button>
            <label class="eqon"><input type="checkbox" id="eqOn" /> On</label>
            <span style="flex:1"></span>
            <select id="eqPreset" class="eqselect" aria-label="EQ preset"></select>
            <button class="iconbtn" id="eqSave" title="Save as preset" aria-label="Save as preset">${ICON_SAVE}</button>
            <button class="iconbtn" id="eqDelete" title="Delete this preset" aria-label="Delete this preset">${ICON_TRASH}</button>
          </div>
          <div id="eqPanel" class="eqpanel hidden">
            <canvas id="eqCanvas" class="eqcanvas"></canvas>
            <div class="eqbands" id="eqBands"></div>
            <div class="eqedit">
              <div class="eqrow eqrow-top">
                <label class="eqbandon"><input type="checkbox" id="eqBandOn" /> Band <span id="eqBandNum">3</span></label>
                <select id="eqType" class="eqselect" aria-label="Band type">${EQ_TYPES.map(([t, n]) => `<option value="${t}">${n}</option>`).join('')}</select>
                <button class="btn ghost eqreset" id="eqBandReset" title="Reset this band">Reset</button>
              </div>
              <div class="eqrow"><span class="muted">Freq</span><input type="range" id="eqFreq" min="0" max="1000" step="1" /><span class="mono eqval" id="eqFreqVal"></span></div>
              <div class="eqrow" id="eqGainRow"><span class="muted">Gain</span><input type="range" id="eqGain" min="-24" max="24" step="0.5" /><span class="mono eqval" id="eqGainVal"></span></div>
              <div class="eqrow" id="eqQRow"><span class="muted">Q</span><input type="range" id="eqQ" min="0" max="1000" step="1" /><span class="mono eqval" id="eqQVal"></span></div>
              <div class="eqrow"><span class="muted">Output</span><input type="range" id="eqOut" min="-24" max="12" step="0.5" /><span class="mono eqval" id="eqOutVal"></span></div>
            </div>
            <div class="eqhint muted">Drag a dot: ↔ frequency, ↕ boost/cut · scroll on the graph for width (Q) · double-tap a dot to flatten it</div>
          </div>
        </div>
        <div class="control delayctl">
          <div class="eqhead">
            <span class="delayname">Delay</span>
            <span class="mono" id="delayNow"></span>
            <span style="flex:1"></span>
            <button class="btn ghost" id="gradeDelay" title="Plays clicks and listens for them, to find how late sound gets back to the app on this device">Measure delay</button>
          </div>
          <select id="gradeMic" class="eqselect hidden" aria-label="Input to record"></select>
          <div class="grademsg" id="delayMsg" role="status"></div>
        </div>
      </div>
    </div>

    <div class="control scorectl">
      <span class="muted scorectl-label">Sheet music</span>
      <span class="scorename" id="scoreName"></span>
      <span style="flex:1"></span>
      <button class="btn" id="scoreBook" title="Pick a tune from the songbook in your Google Drive" aria-haspopup="dialog">Songbook…</button>
      <label class="btn scoreadd" id="scoreAddBtn" title="Add a MusicXML file (.mxl or .musicxml, e.g. exported from MuseScore)"><span id="scoreAddLabel">Add…</span><input type="file" id="scoreFile" hidden /></label>
      <button class="btn hidden" id="scoreExport" title="Download the sheet on show as a MusicXML file, to print from MuseScore for instance">Export</button>
      <button class="btn ghost hidden" id="scoreRemove">Remove</button>
    </div>
    <div class="control scorectl transcribectl">
      <span class="muted scorectl-label" id="transcribeLabel">Write down the notes of</span>
      <select id="transcribeStem" class="eqselect" aria-label="Stem to notate"></select>
      <button class="btn" id="transcribeGo" title="Opens the notation page: it writes the notes from the sound, you correct them and save them in this project">Notate</button>
    </div>
    <label class="scoreopt hidden" id="scoreFormOpt"><input type="checkbox" id="scoreForm" /> Keep the form going to the end of the track (empty bars with the chords)</label>
    <label class="scoreopt hidden" id="scoreDegOpt"><input type="checkbox" id="scoreDeg" /> Chord degrees under the notes</label>
    <div class="scorelayout hidden" id="scoreLayoutOpt">
      <span class="scorelayout-item"><span class="muted">Bars per line</span>
        <span class="seg">${[1, 2, 3, 4, 6, 8, 12, 16].map((n) => `<button class="seg-btn" data-bpl="${n}">${n}</button>`).join('')}</span></span>
      <span class="scorelayout-item"><span class="muted">Size</span>
        <span class="seg">${['S', 'M', 'L'].map((z) => `<button class="seg-btn" data-ssize="${z}">${z}</button>`).join('')}</span></span>
    </div>

    <div class="control">
      <div class="ctlrow" title="Pitch (semitones)">
        <span class="ctllabel muted">Pitch</span>
        <div class="segline" id="pitchSeg">
          <button class="seg-btn" data-pitchstep="-12" title="Down an octave">−12</button>
          <button class="seg-btn" data-pitchstep="-1" title="Down a semitone">−1</button>
          <div class="spanfield pitchfield" id="pitchField"><input type="number" id="pitchCustom" class="spaninput" min="-12" max="12" step="1" aria-label="Pitch (semitones)" /></div>
          <button class="seg-btn" data-pitchstep="1" title="Up a semitone">+1</button>
          <button class="seg-btn" data-pitchstep="12" title="Up an octave">+12</button>
          <button class="seg-btn segicon" id="pitchReset" title="Reset pitch to 0" aria-label="Reset pitch to 0">${ICON_RESET}</button>
        </div>
      </div>
    </div>

    <div class="hint">
      Tap the waveform to seek · drag to pan when zoomed ·
      <kbd>Space</kbd> play/pause · <kbd>←</kbd>/<kbd>→</kbd> nudge · <kbd>L</kbd> loop · <kbd>M</kbd> marker · <kbd>,</kbd>/<kbd>.</kbd> prev/next marker
    </div>
  </div>

  <div class="panel">
    <h2>Sync — Google Drive</h2>
    <div id="syncSetup" class="looprow" style="align-items:center">
      <input id="clientId" class="btn" style="flex:1; min-width:200px" placeholder="Paste your Google OAuth Client ID" />
      <button class="btn" id="saveClientId">Save</button>
    </div>
    <div class="looprow" style="align-items:center; margin-top:8px">
      <button class="btn primary" id="connectDrive">Connect Google Drive</button>
      <button class="btn hidden" id="syncNow">Sync now</button>
      <button class="btn ghost hidden" id="disconnectDrive">Disconnect</button>
      <span class="muted mono" id="syncStatus" style="font-size:13px; margin-left:auto">Not connected</span>
    </div>
    <div class="hint">Each project is a folder in “Slowdowner” in your own Drive, with its audio, markers, loops, settings and sheet music. Sign in with the same Google account on your laptop and phone to share everything.</div>
  </div>

  <div class="muted" id="buildStamp" style="text-align:center; font-size:11px; margin-top:4px">Slowdowner · v${__BUILD_NUMBER__} · ${__BUILD_TIME__} UTC</div>`;

  wireShell();
}

// ---------- audio setup ----------
// Recovery is capped: repeated failures usually mean the *device* is down
// (no output device, dead Bluetooth default, audio service stopped). Auto-
// retrying in that case just thrashes, so after a few tries we stop and hand
// control back to the user with a manual Reconnect button.
const recovery = { attempts: 0, windowStart: 0, lastAt: 0 };
const MAX_ATTEMPTS = 3;
const WINDOW_MS = 12000;

function ensureAudio() {
  if (state.audioCtx) return state.audioCtx;
  // Medium ('balanced') audio buffers: on a Pixel 8 this played best. Small
  // ('interactive', the browser default) was a bit worse, and large ('playback')
  // made on-screen playback stutter. The locked-phone problem is handled by
  // switching the stretch to a lighter setting while hidden (see engineConfigFor).
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try { ctx = new AC({ latencyHint: diagLatency() }); } catch { ctx = new AC(); }
  diagWatchContext(ctx);
  const gain = ctx.createGain();
  gain.gain.value = state.volume;
  // Brick-wall-ish limiter so boosting quiet stems can't clip harshly.
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -1.5;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.1;
  // The EQ sits between the engines and the master gain: engines feed
  // `busIn`, the EQ (or its bypass) feeds `gain`.
  const eq = createEqChain(ctx, gain);
  state.busIn = eq.input;
  state.eqChain = eq;

  gain.connect(limiter);
  limiter.connect(ctx.destination);

  // Bind the error handler to THIS context so a replaced/closed context can't
  // keep firing recoveries. Store it so we can detach before closing.
  const onError = () => {
    if (ctx === state.audioCtx) recoverAudio('renderer error');
  };
  ctx.__onError = onError;
  ctx.addEventListener('error', onError);

  state.audioCtx = ctx;
  state.gain = gain;
  state.limiter = limiter;
  return ctx;
}

function teardownCtx() {
  cancelAnimationFrame(raf);
  try { state.engine?.dispose(); } catch {}
  const old = state.audioCtx;
  if (old) {
    try { old.removeEventListener('error', old.__onError); } catch {}
    try { old.close(); } catch {}
  }
  state.engine = null;
  state.audioCtx = null;
  state.gain = null;
  state.limiter = null;
  state.playing = false;
  setPlayIcon(false);
  releaseWakeLock();
}

let recovering = false;
async function recoverAudio(reason) {
  if (recovering) return;
  const now = Date.now();
  if (now - recovery.lastAt < 1200) return; // debounce error storms
  recovery.lastAt = now;

  // reset the attempt window if it's been quiet for a while
  if (now - recovery.windowStart > WINDOW_MS) {
    recovery.windowStart = now;
    recovery.attempts = 0;
  }
  recovery.attempts++;
  if (recovery.attempts > MAX_ATTEMPTS) {
    teardownCtx();
    showAudioFailBanner();
    return;
  }

  recovering = true;
  console.warn('Recovering audio:', reason, `(attempt ${recovery.attempts})`);
  toast('Audio device changed — reconnecting…');

  const wasPlaying = state.playing;
  let pos = 0;
  try { pos = state.engine ? state.engine.getPosition() : 0; } catch {}

  teardownCtx();

  try {
    const ctx = ensureAudio();
    try { await ctx.resume(); } catch {}
    if (ctx.state !== 'running') throw new Error('context not running after resume');
    if (state.tracks.length) {
      state.engine = await buildEngine();
      await state.engine.load(state.tracks.slice(0, diagSingleStem() ? 1 : undefined).map((t) => ({ buffer: t.buffer, name: t.name, volume: t.volume })));
      state.tracks.forEach((t, i) => { if (t.muted) state.engine.setTrackMuted(i, true); });
      prepareBlendSoon(300);
      applyEngineParams();
      state.engine.seek(pos);
      updatePlayhead(pos);
      if (wasPlaying) {
        state.engine.play();
        state.playing = true;
        setPlayIcon(true);
        acquireWakeLock();
        raf = requestAnimationFrame(loop);
      }
    }
    hideAudioFailBanner();
    recovery.attempts = 0; // success — clear the counter
    toast(wasPlaying ? 'Audio reconnected' : 'Audio ready');
  } catch (err) {
    console.error('Audio recovery failed:', err);
    teardownCtx();
    // A failed rebuild means the device really is unavailable — surface it now.
    showAudioFailBanner();
  } finally {
    recovering = false;
  }
}

function showAudioFailBanner() {
  let b = $('#audioFail');
  if (!b) {
    b = el(`
      <div id="audioFail" class="audiofail">
        <div>
          <strong>Audio device unavailable.</strong>
          Your browser can't open an audio output. Check that a working output
          device is set as default in Windows sound settings (disconnect any
          powered-off Bluetooth device), then reconnect.
        </div>
        <button class="btn primary" id="reconnectBtn">Reconnect audio</button>
      </div>`);
    $('#app').prepend(b);
    b.querySelector('#reconnectBtn').onclick = () => {
      // A real user gesture — reset the cap and try once more.
      recovery.attempts = 0;
      recovery.windowStart = Date.now();
      recovery.lastAt = 0;
      recoverAudio('manual reconnect');
    };
  }
  b.classList.remove('hidden');
}
function hideAudioFailBanner() {
  $('#audioFail')?.classList.add('hidden');
}

// Locked phone / other app: Android gives background audio only a small slice
// of the CPU, so the time-stretch drops to its lightest setting while hidden
// and goes back to full quality when you return.
let engineHidden = false;
function engineConfigFor(hidden) {
  const d = diagEngineConfig();
  const onScreen = d === undefined ? DEFAULT_CONFIG : d;
  // One engine (a song without stems) at full quality costs about what two at
  // the lightest setting do, which keeps up when locked, so only stem songs
  // need to drop down (the lighter settings crackle, worse at slow speeds).
  const engines = diagSingleStem() ? 1 : state.tracks.length;
  if (hidden && engines > 1 && diagBackgroundLight()) return diagBackgroundConfig() ?? BACKGROUND_CONFIG;
  return onScreen;
}
let engineConfigApplied = null;
let engineSwap = Promise.resolve(); // serializes lock/unlock switches
const blendOn = () => diagBackgroundLight() && diagBlendWhileLocked();
function syncEngineToVisibility() {
  const hidden = document.visibilityState === 'hidden';
  if (!state.engine || hidden === engineHidden) return;
  engineHidden = hidden;
  const engine = state.engine;
  if (engine.hasBlend) {
    // Stem songs: while locked, play one full-quality engine on the stems summed
    // together (see engines/multi.js); the stem engines pause at the light
    // setting. If the blend isn't up to date, the stems go light until it is.
    const onScreen = engineConfigFor(false), light = engineConfigFor(true);
    engineSwap = engineSwap.then(async () => {
      if (state.engine !== engine) return;
      if (hidden) {
        const ok = await engine.enterBlend({
          stemConfig: light,
          stillWanted: () => document.visibilityState === 'hidden' && state.engine === engine,
        });
        engineConfigApplied = light;
        const setting = ` (${state.speed < BLEND_SLOW_BELOW ? 'slow-speed setting' : 'blend setting'} ${engine.blendSetting})`;
        diagNote(ok === 'ready' ? `stems -> blend${setting}` : ok === 'built' ? `blend built while locked: stems (light) -> blend${setting}` : 'no blend: stems -> light setting');
      } else {
        if (engine.inBlend) {
          await engine.exitBlend({ stemConfig: onScreen });
          diagNote('blend -> stems');
        } else if (JSON.stringify(engineConfigApplied) !== JSON.stringify(onScreen)) {
          await engine.reconfigure(onScreen);
          diagNote('engine -> foreground (full quality)');
        }
        engineConfigApplied = onScreen;
        prepareBlendSoon(300);
      }
    }).catch((e) => console.error('blend switch failed', e));
    return;
  }
  const config = engineConfigFor(hidden);
  if (JSON.stringify(config) === JSON.stringify(engineConfigApplied)) return; // nothing to change (no blip)
  engineConfigApplied = config;
  state.engine.reconfigure(config).catch((e) => console.error('reconfigure failed', e));
  diagNote(hidden ? 'engine -> background (locked setting)' : 'engine -> foreground (full quality)');
}

// Keep the stem blend up to date: built right after a stem song loads and
// rebuilt shortly after volume/mute changes (safe while playing, see
// engines/multi.js), so locking the phone is a quick handover.
let blendPrepTimer;
function blendConfig() {
  const m = diagBlendMode();
  if (!m) return BLEND_CONFIG;
  return m.screen ? engineConfigFor(false) : m.config;
}
function prepareBlendSoon(delay = 400) {
  clearTimeout(blendPrepTimer);
  const engine = state.engine;
  if (!engine?.hasBlend) return;
  blendPrepTimer = setTimeout(() => {
    if (state.engine !== engine || engine.blendReady() || engine.inBlend) return;
    engine.prepareBlend()
      .then((ok) => ok && state.engine === engine && diagNote('stem blend ready'))
      .catch((e) => console.error('blend build failed', e));
  }, delay);
}

async function buildEngine() {
  const ctx = ensureAudio();
  // Each stem routes through its own gain into the EQ bus, which then feeds
  // the shared master (state.gain).
  engineHidden = document.visibilityState === 'hidden';
  engineConfigApplied = engineConfigFor(engineHidden);
  const stems = diagSingleStem() ? 1 : state.tracks.length;
  return await createMultiEngine(ctx, state.busIn, {
    config: engineConfigApplied,
    // slowed down, the blend uses the on-screen setting (see BLEND_SLOW_BELOW)
    blend: stems > 1 && blendOn() ? { config: blendConfig(), slowConfig: engineConfigFor(false), slowBelow: BLEND_SLOW_BELOW } : null,
  });
}

// ---------- song loading ----------
async function decodeBlob(blob) {
  const ctx = ensureAudio();
  const arr = await blob.arrayBuffer();
  return await ctx.decodeAudioData(arr.slice(0));
}

let loadNo = 0; // (another project picked while one is loading: the first gives up)
let loadingSong = false, playWhenLoaded = false;
async function loadSong(song, opts) {
  const no = ++loadNo;
  playWhenLoaded = false;
  setLoading(true);
  try { await openSong(song, opts, () => no !== loadNo); } finally { if (no === loadNo) setLoading(false); }
  if (no === loadNo && playWhenLoaded && state.engine) { playWhenLoaded = false; togglePlay(); }
}
// Until a project is open only Play (it plays once it can) and Projects work: a
// marker placed now would be saved over the ones it has.
function setLoading(on) {
  loadingSong = on;
  const play = $('#playBtn');
  for (const part of $('#player').children) {
    if (part.matches('.playerhead, .offnote')) continue;
    if (part.contains(play)) for (const b of play.parentElement.children) { if (b !== play) b.inert = on; }
    else part.inert = on;
  }
  $('#player').classList.toggle('loading', on);
}
// Engines set up on the audio render thread, which only runs when the context is
// active. A project opened with a tap has it at once; one that opens by itself
// may have to wait: browsers allow no sound before the first tap or key.
async function soundOn(ctx, stale) { // → whether it is on
  if (ctx.state === 'running') return true;
  const EVENTS = ['pointerdown', 'pointerup', 'click', 'keydown'];
  const running = new Promise((r) => {
    const see = () => { if (ctx.state === 'running' || ctx.state === 'closed') { ctx.removeEventListener('statechange', see); r(ctx.state === 'running'); } };
    ctx.addEventListener('statechange', see);
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms, null));
  ctx.resume().catch(() => {});
  let on = await Promise.race([running, wait(400)]);
  if (on !== null || stale()) return !!on;
  showWaveLoading('Ready. Tap anywhere to turn the sound on', true);
  let tapped;
  const tap = new Promise((r) => { tapped = () => { ctx.resume().catch(() => {}); r(); }; });
  EVENTS.forEach((e) => window.addEventListener(e, tapped, true));
  on = await Promise.race([running, tap.then(() => wait(6000))]); // (still nothing: there is no working output)
  EVENTS.forEach((e) => window.removeEventListener(e, tapped, true));
  return !!on;
}

async function openSong(song, { autoplay = false } = {}, stale) {
  stopPlayback();
  grader.reset();
  const ctx = ensureAudio();
  if (ctx.state === 'suspended') ctx.resume().catch(() => {}); // (now, while the tap that opened it counts)
  state.song = song;
  try { localStorage.setItem('lastSongId', song.id); } catch {}
  state.speed = song.settings?.speed ?? 1;
  state.pitch = song.settings?.pitch ?? 0;
  state.eq = normalizeEq(song.settings?.eq);

  $('#player').classList.remove('hidden');
  $('#player').classList.toggle('withscore', !!scoreCfg()); // (a lower waveform)
  $('#songTitle').textContent = song.name;
  showWaveLoading(song.blob ? `Loading “${song.name}”…` : `Downloading “${song.name}”…`);

  const trackDefs = songTracks(song);
  const savedMix = song.settings?.trackVolumes || {};
  const buffers = [];
  const loadedTracks = [];
  for (let i = 0; i < trackDefs.length; i++) {
    const td = trackDefs[i];
    let blob = td.blob;
    if (!blob) {
      try { blob = await ensureTrackBlob(song, td, stale); } catch (e) { console.error(e); }
      if (stale()) return;
    }
    if (!blob) {
      // A stem (or single-track Drive song) isn't downloaded yet — back out so
      // auto-open can retry after sync.
      toast('This song isn’t downloaded — connect Drive to fetch it');
      hideWaveLoading();
      state.song = null;
      $('#player').classList.add('hidden');
      return;
    }
    showWaveLoading(`Loading “${song.name}”… (${i + 1}/${trackDefs.length})`);
    const buf = await decodeBlob(blob);
    if (stale()) return;
    buffers.push(buf);
    const mixKey = td.stem || td.id || String(i);
    const mix = (Array.isArray(savedMix) ? savedMix[i] : savedMix[mixKey]) || {};
    loadedTracks.push({
      id: td.id || String(i),
      stem: td.stem || null,
      mixKey,
      name: td.name || prettyStem(td.stem) || `Track ${i + 1}`,
      buffer: buf,
      volume: mix.volume == null ? (td.volume == null ? 1 : td.volume) : mix.volume,
      muted: !!mix.muted,
    });
  }
  state.tracks = loadedTracks;

  state.buffer = mixBuffers(ctx, buffers);
  state.peaks = computePeaks(state.buffer);
  wave.setPeaks(state.peaks, state.buffer.duration);
  updateZoomReadout();
  $('#durTime').textContent = fmt(state.buffer.duration);
  // Fill in duration for songs pulled from the Drive folder (unknown until decoded).
  if (!song.duration) {
    db.setSongDuration(song.id, state.buffer.duration).then(() => { schedulePush(); renderSongList(); });
  }

  // fresh engine (one Signalsmith engine per stem)
  if (state.engine) { state.engine.dispose(); state.engine = null; }
  const on = await soundOn(ctx, stale);
  if (stale()) return;
  if (!on) { hideWaveLoading(); showAudioFailBanner(); return; }
  try {
    const engine = await buildEngine();
    if (stale()) { engine.dispose(); return; }
    state.engine = engine;
    await state.engine.load(loadedTracks.slice(0, diagSingleStem() ? 1 : undefined).map((t) => ({ buffer: t.buffer, name: t.name, volume: t.volume })));
    loadedTracks.forEach((t, i) => { if (t.muted) engine.setTrackMuted(i, true); });
  } catch (err) {
    if (stale()) return;
    console.error('Engine load failed:', err);
    state.engine = null;
    hideWaveLoading();
    // This almost always means the audio device/renderer is unavailable.
    showAudioFailBanner();
    return; // don't rethrow — avoid an uncaught rejection
  }
  if (stale()) return;
  renderTrackMix();
  prepareBlendSoon(300);

  // loops
  state.draftLoop = null;
  state.loopOn = false;
  state.score = null;

  // markers
  song.markers = (await db.getSong(song.id))?.markers || song.markers; // (a sync may have brought some while it was loading)
  if (stale()) return;
  state.markers = (song.markers || []).slice().sort((a, b) => a - b);
  state.selectedMarkers.clear();
  state.markerLoopActive = false;
  state.markerWinIdx = 0;
  wave.setState({ markers: state.markers });

  // Loop is on by default: the first marker span (the playhead moves to marker 1),
  // or the whole song when there aren't enough markers.
  if (state.span > Math.max(1, state.markers.length - 1)) state.span = Math.max(1, state.markers.length - 1);
  toggleLoop(true);

  applyEngineParams();
  syncControls();
  renderMarkers();
  renderSongList();
  updatePlayhead(state.engine.getPosition()); // 0, or marker 1 when the default loop starts there
  setMediaMetadata(song);
  hideWaveLoading();
  grader.reset();
  loadScore(song); // sheet music, if any (drawn in the background)

  if (autoplay) togglePlay();
}
function showWaveLoading(text, tap = false) { // tap: nothing going on, waiting for one
  $('#waveLoading')?.classList.toggle('tap', tap);
  const t = $('#waveLoadingText'); if (t) t.textContent = text || 'Loading…';
  $('#waveLoading')?.classList.remove('hidden');
}
function hideWaveLoading() {
  $('#waveLoading')?.classList.add('hidden');
}

function applyEngineParams() {
  if (!state.engine) return;
  state.engine.setSpeed(state.speed);
  state.engine.setPitch(state.pitch);
  const l = state.loopOn && state.draftLoop ? state.draftLoop : null;
  // (with the count-in the app does the looping itself, see below)
  state.engine.setLoop(l && !countInLoops() ? l.start : null, l && !countInLoops() ? l.end : null);
  state.eqChain?.apply(state.eq);
}

// ---------- count-in ----------
// Optional (on by default, per device): Play and ⏮ count in first (see togglePlay, goToStart), and
// when a loop comes round, pause at its end, click four beats at the music's tempo there (from the synced sheet
// music, else its tempo marking, else 120 BPM; at the current speed), then
// start the loop again on what would be beat 5. Only while the app is on
// screen (in the background timers run late; the loop is seamless there).
let countInOn = localStorage.getItem('countInOn') !== '0';
const countIn = { active: false, timers: [], oscs: [], until: 0 };
function countInWanted() {
  return countInOn && document.visibilityState === 'visible';
}
const countInLoops = () => countInWanted() && state.loopOn && !!state.draftLoop;
// One beat (s, at the current speed) at song time `from`.
function countInBeat(from) {
  const sc = state.score;
  let secPerQ = 0.5, beatQ = 1;
  if (sc?.map) {
    const q = sc.map.timeToQ(from), d = sc.map.qToTime(q + 1) - sc.map.qToTime(q);
    if (d > 0.1 && d < 3) secPerQ = d;
    const i = q >= 0 ? tBarAtQ(q) : 0;
    const bt = i >= 0 ? tBar(i).beatType : 4;
    if (bt === 2 || bt === 4 || bt === 8) beatQ = 4 / bt;
  } else if (sc) secPerQ = scoreSecPerQ();
  return (secPerQ * beatQ) / state.speed;
}
function countInClick(when, accent) {
  const ctx = state.audioCtx;
  const osc = ctx.createOscillator(), g = ctx.createGain();
  osc.frequency.value = accent ? 1800 : 1300;
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(accent ? 0.5 : 0.35, when + 0.002);
  g.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
  osc.connect(g);
  g.connect(state.gain); // after the EQ
  osc.start(when);
  osc.stop(when + 0.07);
  osc.onended = () => { try { osc.disconnect(); g.disconnect(); } catch {} };
  countIn.oscs.push(osc);
}
function startCountIn(from = state.draftLoop?.start) {
  const ctx = state.audioCtx;
  if (from == null || !ctx || !state.engine) return;
  countIn.active = true;
  countIn.from = from;
  state.engine.pause();
  grader.paused(ctx.currentTime);
  state.engine.seek(from);
  const beat = countInBeat(from), t0 = ctx.currentTime + 0.02;
  const lat = state.engine.latency || 0;
  const show = (k) => { const b = $('#countInBeat'); b.textContent = k ? String(k) : ''; b.classList.toggle('hidden', !k); $('#countIn').classList.toggle('counting', !!k); };
  for (let k = 0; k < 4; k++) {
    countInClick(t0 + k * beat, k === 0);
    countIn.timers.push(setTimeout(() => show(k + 1), (0.02 + k * beat) * 1000));
  }
  // start a little early so the loop's first note sounds on beat 5
  const startIn = Math.max(0, 0.02 + 4 * beat - lat / 2);
  countIn.timers.push(setTimeout(() => {
    show(0);
    countIn.active = false;
    countIn.timers = [];
    countIn.oscs = [];
    if (!state.playing || !state.engine) return;
    countIn.until = performance.now() + 1000 * (lat + 0.1); // (heardPosition: no loop-wrap mapping yet)
    state.engine.play();
    grader.started(ctx.currentTime + 0.02, countIn.from); // (the engine starts 20 ms ahead)
  }, startIn * 1000));
}
function cancelCountIn() {
  if (!countIn.active) return;
  for (const t of countIn.timers) clearTimeout(t);
  const now = state.audioCtx?.currentTime ?? 0;
  for (const o of countIn.oscs) { try { o.stop(now); } catch {} }
  countIn.timers = [];
  countIn.oscs = [];
  countIn.active = false;
  $('#countInBeat').classList.add('hidden');
  $('#countIn').classList.remove('counting');
}
// The count-in is switched off, or the app leaves the screen, while it counts: play now.
function skipCountIn() {
  if (!countIn.active) return;
  cancelCountIn();
  if (!state.playing || !state.engine) return;
  state.engine.play();
  grader.started(state.audioCtx.currentTime + 0.02, countIn.from);
}
// Called every frame while playing: start the count-in when the loop's end is heard.
function checkCountIn() {
  if (countIn.active || !countInLoops() || !state.engine) return;
  const L = state.draftLoop, raw = state.engine.getPosition();
  if (raw < L.start) return; // (an intro before the loop plays into it)
  const lat = state.engine.latency || 0;
  const heard = raw - lat / 2 - (lat / 2) * state.speed + 0.015 * state.speed - outputDelay() * state.speed;
  if (heard >= L.end - 0.008 || raw >= (state.buffer?.duration ?? Infinity) - 0.02) startCountIn();
}

// ---------- transport ----------
// Go to `pos`: the song, the waveform and the sheet music together. Every jump
// (a tap on either, the markers, back / forward …) comes through here.
let jumped = null; // the last one: { pos, at, until }
function jumpTo(pos) {
  if (!state.engine) return;
  state.engine.seek(pos);
  if (countIn.active) countIn.from = pos; // (it starts there)
  const now = performance.now();
  jumped = { pos, at: now, until: now + 1000 * ((state.engine.latency || 0) + outputDelay() + 0.1) };
  wave.release();
  updatePlayhead(pos, true);
}
function updatePlayhead(pos, jump = false) {
  wave.setState({ position: pos });
  $('#curTime').textContent = fmt(pos);
  updateDeleteCurrentBtn();
  if (state.score) updateScoreCursor(state.playing && !countIn.active && !jump ? heardPosition() : pos, jump);
}
function updateZoomReadout() {
  const z = wave ? wave.zoom : 1;
  const el2 = $('#zoomLevel');
  if (el2) el2.textContent = (Number.isInteger(z) ? z : z.toFixed(1)) + '×';
}

let raf;
function loop(ts) {
  if (!state.engine) return;
  const pos = state.engine.getPosition();
  checkCountIn();
  grader.check();
  if (!state.playing) return; // (the take was cut short)
  updatePlayhead(countIn.active ? state.engine.getPosition() : pos);
  if (!state.loopOn && state.buffer && pos >= state.buffer.duration - 0.02) {
    pausePlayback();
    jumpTo(0);
    return;
  }
  raf = requestAnimationFrame(loop);
}

async function togglePlay() {
  if (loadingSong) { playWhenLoaded = true; return; } // (plays once it can)
  // If the audio graph died (device error), rebuild it on this user gesture —
  // a gesture gives resume() the best chance of succeeding.
  if (!state.engine || (state.audioCtx && state.audioCtx.state === 'closed')) {
    if (state.song) {
      recovery.attempts = 0;
      recovery.windowStart = Date.now();
      recovery.lastAt = 0;
      await recoverAudio('play gesture');
    }
    return;
  }
  if (state.playing) return pausePlayback();
  const ctx = ensureAudio();
  if (ctx.state === 'suspended') {
    try { await ctx.resume(); } catch {}
  }
  // Looping and past the loop: back to its start. Before the loop (an intro,
  // a lead-in) plays from there and runs into the loop, which then repeats.
  let from = state.engine.getPosition(), moved = false;
  if (state.loopOn && state.draftLoop && from >= state.draftLoop.end) { from = state.draftLoop.start; moved = true; }
  if (countInWanted()) { nowPlaying(); startCountIn(from); return; }
  if (moved || grader.hasTake) state.engine.seek(from); // (a take needs the exact spot)
  state.engine.play();
  grader.started(ctx.currentTime + 0.02, from); // (the engine starts 20 ms ahead)
  nowPlaying();
}
function nowPlaying() {
  state.playing = true;
  setPlayIcon(true);
  acquireWakeLock();
  if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing';
  sessionAudioPlay();
  raf = requestAnimationFrame(loop);
}
// Count in four beats, then play from `from` (recording a take).
async function playWithCountIn(from) {
  const ctx = ensureAudio();
  if (ctx.state === 'suspended') await ctx.resume();
  if (!state.engine) throw new Error('the audio isn’t ready');
  nowPlaying();
  startCountIn(from);
}

function pausePlayback() {
  if (!state.engine) return;
  cancelCountIn();
  state.engine.pause();
  grader.paused(state.audioCtx?.currentTime ?? 0);
  state.playing = false;
  setPlayIcon(false);
  releaseWakeLock();
  sessionAudioPause();
  if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
  cancelAnimationFrame(raf);
  grader.finish(); // (does nothing unless a take is being recorded)
}

// ---------- grade my playing ----------
const grader = createGrader({
  state,
  getScoreView: () => scoreView,
  startPlayback: playWithCountIn,
  stopPlayback,
  async ensureRunning() {
    const ctx = ensureAudio();
    if (ctx.state === 'suspended') await ctx.resume();
    return ctx;
  },
  // song position leaving the app right now (heardPosition without the device's delay)
  graphPosition: () => state.engine.getPosition() - (state.engine.latency / 2) * (1 + state.speed) + 0.015 * state.speed,
  outputDelay,
  toast,
  countingIn: () => countIn.active,
  moveTo: (pos) => jumpTo(pos),
  // start again from `pos`, the song and the take together
  restartAt(pos) {
    state.engine.pause();
    jumpTo(pos);
    state.engine.play();
    grader.started(state.audioCtx.currentTime + 0.02, pos);
  },
  mixChanged: () => syncTrackHead(),
  showTake(t) { // the red bar under the waveform
    if (wave && (wave.take?.start !== t?.start || wave.take?.end !== t?.end)) wave.setState({ take: t });
  },
  row: (opts) => mixRow(opts),
});

// Song position you're hearing right now: the engine's reported position runs
// ahead by its processing delay (about half input-side, half output-side, the
// output half scaled by speed), and it's refreshed every 30 ms (~15 ms old).
// Just after a loop wraps, what you hear is still the loop's end.
// How long sound takes to get from the audio graph to your ears (the
// device's audio output, Bluetooth headphones …), as the browser reports it.
function outputDelay() {
  const c = state.audioCtx;
  const d = (c?.baseLatency || 0) + (c?.outputLatency || 0);
  return d > 0 && d < 1 ? d : 0;
}
function heardPosition() {
  const lat = state.engine.latency || 0;
  const raw = state.engine.getPosition();
  const t = raw - lat / 2 - (lat / 2) * state.speed + 0.015 * state.speed - outputDelay() * state.speed;
  const now = performance.now();
  // just after a jump: from there on (not the end of the loop, nor where it was before)
  if (jumped && now < jumped.until) return Math.max(jumped.pos, Math.min(t, jumped.pos + ((now - jumped.at) / 1000) * state.speed));
  const loop = state.loopOn ? state.draftLoop : null;
  if (now < countIn.until) return Math.max(countIn.from, t); // (just after a count-in: where it starts)
  if (loop && raw >= loop.start && t < loop.start && loop.end > loop.start) return Math.max(loop.start, loop.end - (loop.start - t));
  return t;
}

function stopPlayback() {
  if (state.playing) pausePlayback();
}

function nudge(delta) {
  if (!state.engine) return;
  const p = Math.max(0, Math.min(state.engine.getPosition() + delta, state.buffer?.duration || 0));
  jumpTo(p);
}

// ---------- controls ----------
function setSpeed(pct, save = true) {
  state.speed = Math.max(25, Math.min(150, Math.round(pct))) / 100;
  syncSegLine('speed', Math.round(state.speed * 100));
  state.engine?.setSpeed(state.speed);
  grader.sync();
  if (save) persistSettings();
}
function setPitch(st, save = true) {
  state.pitch = Math.max(-12, Math.min(12, Math.round(st)));
  syncPitchLine();
  state.engine?.setPitch(state.pitch);
  grader.sync();
  if (save) persistSettings();
}
// (showing a project's settings is no change to it: nothing to save)
function syncControls() {
  setSpeed(state.speed * 100, false);
  setPitch(state.pitch, false);
  syncEqUI();
  updateLoopReadout();
}

// ---------- tracks: stem and take volumes, EQ, the recording delay ----------
// Folds away to one line: "Tracks — No Bass (110%), Bass (150%, Muted)".
// Open or closed is remembered on this device.
let tracksOpen = localStorage.getItem('tracksOpen') === '1';
const trackName = (t) => (state.tracks.length > 1 ? t.name : 'Song');
const trackSummary = () => [...state.tracks.map((t) => ({ ...t, name: trackName(t) })), ...(grader.hasTake ? [{ name: 'My take', ...grader.mix }] : [])]
  .map((t) => `${t.name} (${Math.round(t.volume * 100)}%${t.muted ? ', Muted' : ''})`).join(', ');
function syncTrackHead() {
  const box = $('#trackMix');
  if (!box) return;
  box.classList.toggle('closed', !tracksOpen);
  box.querySelector('.trackchev').textContent = tracksOpen ? '▾' : '▸';
  const sum = box.querySelector('.tracksum');
  const text = trackSummary();
  sum.textContent = tracksOpen || !text ? '' : `— ${text}`;
  sum.title = text;
}
// A mute button, name and volume slider. get() → { volume, muted }.
function mixRow({ name, get, setVolume, setMuted }) {
  const group = el(`
    <div class="trackgroup">
      <div class="trackrow">
        <button class="btn mutebtn" title="Mute/unmute"></button>
        <div class="tname">${escapeHtml(name)}</div>
        <input type="range" class="tvol" min="0" max="150" step="1" aria-label="${escapeHtml(name)} volume" />
        <div class="tval mono muted"></div>
        <button class="btn ghost volreset" title="Reset to 100%" aria-label="Reset ${escapeHtml(name)} volume to 100%">Reset</button>
      </div>
    </div>`);
  const row = group.querySelector('.trackrow'), slider = group.querySelector('.tvol'), mute = group.querySelector('.mutebtn'), reset = group.querySelector('.volreset');
  group.show = () => {
    const { volume, muted } = get();
    row.classList.toggle('muted-row', muted);
    mute.classList.toggle('on', muted);
    mute.textContent = muted ? '🔇' : '🔊';
    slider.value = String(Math.round(volume * 100));
    group.querySelector('.tval').textContent = `${Math.round(volume * 100)}%`;
    reset.disabled = Math.round(volume * 100) === 100;
  };
  slider.addEventListener('input', () => { setVolume(Number(slider.value) / 100); group.show(); });
  mute.onclick = () => { setMuted(!get().muted); group.show(); };
  reset.onclick = () => { // (a muted track stays muted)
    const { muted } = get();
    setVolume(1);
    if (muted) setMuted(true);
    group.show();
  };
  group.show();
  return group;
}
function trackRow(i) {
  const changed = () => {
    persistTrackMix();
    prepareBlendSoon(800); // the blend bakes in volumes/mutes
  };
  return mixRow({
    name: trackName(state.tracks[i]),
    get: () => state.tracks[i],
    setVolume(v) {
      const t = state.tracks[i];
      if (t.muted) { t.muted = false; state.engine?.setTrackMuted(i, false); }
      t.volume = v;
      state.engine?.setTrackVolume(i, v);
      changed();
    },
    setMuted(m) {
      state.tracks[i].muted = m;
      state.engine?.setTrackMuted(i, m);
      changed();
    },
  });
}
function renderTrackMix() {
  $('#trackRows')?.replaceChildren(...state.tracks.map((_, i) => trackRow(i)));
  syncTrackHead();
}

// ---------- EQ UI ----------
const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const freqToSlider = (f) => Math.round((1000 * Math.log(f / F_MIN)) / Math.log(F_MAX / F_MIN));
const sliderToFreq = (v) => Math.round(F_MIN * (F_MAX / F_MIN) ** (v / 1000) * 10) / 10;
const qToSlider = (q) => Math.round((1000 * Math.log(q / Q_MIN)) / Math.log(Q_MAX / Q_MIN));
const sliderToQ = (v) => Math.round(Q_MIN * (Q_MAX / Q_MIN) ** (v / 1000) * 100) / 100;
const fmtHz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, '')} kHz` : `${Math.round(f)} Hz`);
const fmtDb = (g) => `${g > 0 ? '+' : ''}${g.toFixed(1)} dB`;
let eqGraph;

// Saved presets live in localStorage and sync through the Drive manifest
// (whichever device changed the list most recently wins).
function loadEqPresets() {
  try {
    const v = JSON.parse(localStorage.getItem('eqPresets') || 'null');
    if (v && Array.isArray(v.items)) return v;
  } catch {}
  return { updatedAt: 0, items: [] };
}
function storeEqPresets(v) {
  state.eqPresets = v;
  try { localStorage.setItem('eqPresets', JSON.stringify(v)); } catch {}
}
function allEqPresets() {
  return [...BUILTIN_PRESETS, ...state.eqPresets.items.map((p) => ({ ...p, id: `user:${p.id}` }))];
}

function renderEqPresets() {
  const sel = $('#eqPreset');
  if (!sel) return;
  const cur = state.eq.preset && allEqPresets().some((p) => p.id === state.eq.preset) ? state.eq.preset : '';
  const opt = (p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`;
  sel.innerHTML =
    (cur ? '' : '<option value="">Custom</option>') +
    `<optgroup label="Built-in">${BUILTIN_PRESETS.map(opt).join('')}</optgroup>` +
    (state.eqPresets.items.length
      ? `<optgroup label="My presets">${state.eqPresets.items.map((p) => opt({ ...p, id: `user:${p.id}` })).join('')}</optgroup>`
      : '');
  sel.value = cur;
  $('#eqDelete').disabled = !cur.startsWith('user:');
}

function renderEqBands() {
  const box = $('#eqBands');
  if (!box) return;
  box.innerHTML = state.eq.bands.map((b, i) =>
    `<button class="eqchip ${b.on ? '' : 'off'} ${i === state.eqSel ? 'sel' : ''}" data-band="${i}" style="--c:${BAND_COLORS[i]}" title="Band ${i + 1}">${i + 1}</button>`
  ).join('');
  box.querySelectorAll('[data-band]').forEach((el) => (el.onclick = () => selectEqBand(Number(el.dataset.band))));
}

function syncEqUI() {
  const eq = state.eq;
  const b = eq.bands[state.eqSel];
  $('#eqOn').checked = eq.on;
  renderEqPresets();
  renderEqBands();
  $('#eqBandNum').textContent = String(state.eqSel + 1);
  $('#eqBandOn').checked = b.on;
  $('#eqType').value = b.type;
  $('#eqFreq').value = freqToSlider(b.freq);
  $('#eqFreqVal').textContent = fmtHz(b.freq);
  $('#eqGain').value = b.gain;
  $('#eqGainVal').textContent = hasGain(b.type) ? fmtDb(b.gain) : '—';
  $('#eqGainRow').classList.toggle('eqdim', !hasGain(b.type));
  $('#eqGain').disabled = !hasGain(b.type);
  $('#eqQ').value = qToSlider(b.q);
  $('#eqQVal').textContent = hasQ(b.type) ? b.q.toFixed(2) : '—';
  $('#eqQRow').classList.toggle('eqdim', !hasQ(b.type));
  $('#eqQ').disabled = !hasQ(b.type);
  $('#eqOut').value = eq.out;
  $('#eqOutVal').textContent = fmtDb(eq.out);
  if (eqGraph) { eqGraph.selected = state.eqSel; eqGraph.draw(); }
}

function selectEqBand(i) {
  state.eqSel = i;
  syncEqUI();
}

// Any edit to the bands/output: mark the preset as edited ("Custom"), apply, save.
function editEq(patch, bandIdx = state.eqSel) {
  if (bandIdx != null) Object.assign(state.eq.bands[bandIdx], patch.band || {});
  if (patch.out != null) state.eq.out = patch.out;
  state.eq.preset = null;
  state.eqChain?.apply(state.eq);
  syncEqUI();
  persistEq();
}

function applyEqPreset(id) {
  const p = allEqPresets().find((x) => x.id === id);
  if (!p) return;
  state.eq.bands = cloneBands(p.bands);
  state.eq.out = p.out || 0;
  state.eq.preset = id;
  state.eq.on = true; // picking a preset means you want to hear it
  state.eqChain?.apply(state.eq);
  syncEqUI();
  persistEq();
}

function saveEqPreset() {
  const cur = state.eq.preset?.startsWith('user:') ? state.eqPresets.items.find((p) => `user:${p.id}` === state.eq.preset) : null;
  const raw = prompt('Save EQ preset as:', cur ? cur.name : 'My EQ');
  const name = raw?.trim();
  if (!name) return;
  const items = state.eqPresets.items.map((p) => ({ ...p }));
  let p = items.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (p && !(cur && cur.id === p.id) && !confirm(`Replace the preset “${p.name}”?`)) return;
  if (!p) { p = { id: db.uid() }; items.push(p); }
  Object.assign(p, { name, bands: cloneBands(state.eq.bands), out: state.eq.out });
  storeEqPresets({ updatedAt: Date.now(), items });
  state.eq.preset = `user:${p.id}`;
  syncEqUI();
  persistEq();
  schedulePush();
  toast(`Saved preset “${name}”`);
}

function deleteEqPreset() {
  const id = state.eq.preset;
  const p = state.eqPresets.items.find((x) => `user:${x.id}` === id);
  if (!p || !confirm(`Delete the preset “${p.name}”?`)) return;
  storeEqPresets({ updatedAt: Date.now(), items: state.eqPresets.items.filter((x) => x !== p) });
  state.eq.preset = null;
  syncEqUI();
  persistEq();
  schedulePush();
}

function toggleEqPanel(force) {
  state.eqExpanded = force != null ? force : !state.eqExpanded;
  try { localStorage.setItem('eqExpanded', state.eqExpanded ? '1' : '0'); } catch {}
  $('#eqPanel').classList.toggle('hidden', !state.eqExpanded);
  $('#eqChev').style.transform = state.eqExpanded ? 'rotate(90deg)' : 'none';
  if (state.eqExpanded) {
    if (!eqGraph) {
      eqGraph = new EqGraph($('#eqCanvas'), {
        getEq: () => state.eq,
        getChain: () => state.eqChain,
        isPlaying: () => state.playing,
        onSelect: (i) => { state.eqSel = i; syncEqUI(); },
        onChange: (i, band) => editEq({ band }, i),
      });
    }
    eqGraph.selected = state.eqSel;
    eqGraph.draw();
    eqGraph.startSpectrum();
  } else {
    eqGraph?.stopSpectrum();
  }
}

function initEqUI() {
  $('#eqToggle').onclick = () => toggleEqPanel();
  $('#eqOn').addEventListener('change', (e) => { state.eq.on = e.target.checked; state.eqChain?.apply(state.eq); syncEqUI(); persistEq(); });
  $('#eqPreset').addEventListener('change', (e) => { if (e.target.value) applyEqPreset(e.target.value); });
  $('#eqSave').onclick = () => saveEqPreset();
  $('#eqDelete').onclick = () => deleteEqPreset();
  $('#eqBandOn').addEventListener('change', (e) => editEq({ band: { on: e.target.checked } }));
  $('#eqType').addEventListener('change', (e) => {
    const type = e.target.value;
    // sensible width for the new type: Butterworth for cuts/shelves, 1 for the rest
    editEq({ band: { type, q: type === 'highpass' || type === 'lowpass' || !hasQ(type) ? 0.71 : 1, on: true } });
  });
  $('#eqBandReset').onclick = () => editEq({ band: { ...defaultBands()[state.eqSel] } });
  $('#eqFreq').addEventListener('input', (e) => editEq({ band: { freq: sliderToFreq(Number(e.target.value)) } }));
  $('#eqGain').addEventListener('input', (e) => editEq({ band: { gain: Number(e.target.value) } }));
  $('#eqQ').addEventListener('input', (e) => editEq({ band: { q: clampNum(sliderToQ(Number(e.target.value)), Q_MIN, Q_MAX) } }));
  $('#eqOut').addEventListener('input', (e) => editEq({ out: Number(e.target.value) }, null));
  syncEqUI();
  let expanded = false;
  try { expanded = localStorage.getItem('eqExpanded') === '1'; } catch {}
  if (expanded) toggleEqPanel(true);
}

let eqTimer;
function persistEq() {
  if (!state.song) return;
  clearTimeout(eqTimer);
  eqTimer = setTimeout(() => {
    db.updateSongSettings(state.song.id, { eq: JSON.parse(JSON.stringify(state.eq)) }).then(schedulePush);
  }, 300);
}

let trackMixTimer;
function persistTrackMix() {
  syncTrackHead();
  if (!state.song) return;
  clearTimeout(trackMixTimer);
  trackMixTimer = setTimeout(() => {
    const trackVolumes = {};
    state.tracks.forEach((t) => { trackVolumes[t.mixKey] = { volume: t.volume, muted: t.muted }; });
    db.updateSongSettings(state.song.id, { trackVolumes }).then(schedulePush);
  }, 300);
}

// ---------- loops ----------
function updateLoopReadout() {
  const r = $('#loopReadout');
  const t = $('#loopToggle');
  if (!state.loopOn) {
    r.textContent = 'Loop off';
  } else if (state.markerLoopActive && state.draftLoop && state.markers.length >= state.span + 1) {
    const i = state.markerWinIdx, sp = state.span;
    r.textContent = `Loop M${i + 1} → M${i + sp + 1}  (${fmtMs(state.draftLoop.end - state.draftLoop.start)})`;
  } else {
    r.textContent = 'Loop: whole song';
  }
  t.classList.toggle('on', state.loopOn); // icon-only; the highlight shows on/off
  wave.setState({ loop: state.draftLoop });
  refreshScoreMarks();
  grader.sync();
}
// Loop on: with enough markers, loop the marker span at the playhead
// (re-anchored each time, so it follows the playhead); otherwise the whole song.
function toggleLoop(force) {
  state.loopOn = force != null ? force : !state.loopOn;
  if (state.loopOn) {
    if (state.markers.length >= state.span + 1) return markerLoopStart();
    state.markerLoopActive = false;
    if (state.buffer) state.draftLoop = { start: 0, end: state.buffer.duration };
  }
  applyEngineParams();
  updateLoopReadout();
}

// ---------- markers ----------
function addMarker() {
  if (!state.engine || !state.buffer) return;
  const t = state.engine.getPosition();
  if (state.markers.some((m) => Math.abs(m - t) < 0.08)) return; // avoid duplicates
  state.markers = [...state.markers, t].sort((a, b) => a - b);
  persistMarkers();
  renderMarkers();
  wave.setState({ markers: state.markers });
  toast('Marker placed');
}
function jumpMarker(dir) {
  if (!state.engine || !state.markers.length) return;
  const pos = state.engine.getPosition();
  const eps = 0.05;
  let target;
  if (dir > 0) target = state.markers.find((m) => m > pos + eps);
  else { const before = state.markers.filter((m) => m < pos - eps); target = before[before.length - 1]; }
  if (target == null) return; // no marker that way
  jumpTo(target);
}
// The marker nearest the playhead within a small tolerance (or null). Jumping
// via prev/next lands exactly on a marker, so this enables the delete button.
function markerAt(pos) {
  const eps = 0.12;
  let best = null, bd = eps;
  for (const m of state.markers) { const d = Math.abs(m - pos); if (d <= bd) { bd = d; best = m; } }
  return best;
}
function updateDeleteCurrentBtn() {
  const b = $('#deleteCurrentMarker');
  if (!b) return;
  const pos = state.engine ? state.engine.getPosition() : 0;
  b.disabled = markerAt(pos) == null;
}
function deleteCurrentMarker() {
  const pos = state.engine ? state.engine.getPosition() : 0;
  const m = markerAt(pos);
  if (m != null) deleteMarker(m);
}
function deleteMarker(t) {
  state.markers = state.markers.filter((m) => m !== t);
  state.selectedMarkers.delete(t);
  persistMarkers();
  renderMarkers();
  wave.setState({ markers: state.markers });
}
function deleteSelectedMarkers() {
  if (!state.selectedMarkers.size) return;
  state.markers = state.markers.filter((m) => !state.selectedMarkers.has(m));
  state.selectedMarkers.clear();
  persistMarkers();
  renderMarkers();
  wave.setState({ markers: state.markers });
}
function toggleSelectAllMarkers(checked) {
  state.selectedMarkers = new Set(checked ? state.markers : []);
  renderMarkers();
}
// The list of markers, in a panel on top of the page.
function toggleMarkersPanel(force) {
  state.markersExpanded = force != null ? force : !state.markersExpanded;
  $('#markersPanel').classList.toggle('hidden', !state.markersExpanded);
  $('#markersBackdrop').classList.toggle('open', state.markersExpanded);
  renderMarkers();
  $(state.markersExpanded ? '#markersClose' : '#markersOpen').focus({ preventScroll: true });
}
// Markers from the sheet music: one every so many bars, all along the recording.
let everyAdded = null; // the last ones added: { song, times }, for Undo
const everyCount = () => Math.max(1, Math.min(64, Math.round(Number($('#everyCustom').value)) || 2));
// Which sheet says where the bars are: the one on show, as for a tap on the music, if
// it is lined up, else the chords. → { id, cfg }, or null with nothing lined up.
const linedUp = (id) => {
  const cfg = sheets.cfgOf(state.song, id);
  return cfg?.sync?.length && (sheets.fileOf(state.song, id).blob || (state.score && id === scoreId())) ? { id, cfg } : null;
};
const everySheet = () => linedUp(scoreId()) || linedUp(null);
function syncEveryBars() {
  const box = $('#everyBars'), song = state.song;
  if (!box) return;
  box.classList.toggle('hidden', !song || !(song.settings?.score || sheets.sheetsOf(song).length));
  const ready = !!(state.buffer && song && everySheet());
  $('#everyAdd').disabled = $('#everyCustom').disabled = !ready;
  $('#everyUp').disabled = !ready || everyCount() >= 64;
  $('#everyDown').disabled = !ready || everyCount() <= 1;
  $('#everyUnit').textContent = everyCount() === 1 ? 'bar' : 'bars';
  if (everyAdded && (everyAdded.song !== song || !everyAdded.times.some((t) => state.markers.includes(t)))) everyAdded = null;
  $('#everyUndo').classList.toggle('hidden', !everyAdded);
  $('#everyMsg').textContent = !ready ? 'Line the sheet music up with the recording first (Sync, above the music).'
    : everyAdded ? `Added ${everyAdded.times.length} marker${everyAdded.times.length === 1 ? '' : 's'}.` : '';
}
async function addEveryBars() {
  const song = state.song, from = song && everySheet(), every = everyCount();
  if (!from || !state.buffer) return;
  try {
    const read = async (s) => {
      const parsed = s.id === scoreId() && state.score ? state.score.parsed : parseScore(await sheetText(s.cfg, sheets.fileOf(song, s.id).blob));
      return { score: parsed, map: makeSyncMap(s.cfg.sync, 60 / (parsed.tempo || 120)), points: s.cfg.sync, form: s.cfg.form !== false };
    };
    const main = await read(from), chart = from.id ? linedUp(null) : null, kept = from.id && from.cfg.stem !== null && !chart ? from.cfg.chart : null;
    // (a transcription is one long pass: the chords, if they are lined up too, say where each chorus begins;
    // with no chord sheet, those kept with the transcription)
    const readKept = async () => {
      const parsed = parseScore(await sheets.chartText(kept));
      return { score: parsed, map: makeSyncMap(kept.sync, 60 / (kept.tempo || 120)), points: kept.sync, form: kept.form };
    };
    const count = chart ? await read(chart).catch(() => main) : kept?.sync.length ? await readKept().catch(() => main) : main;
    if (state.song !== song || !state.buffer) return;
    const { score: parsed, map } = main;
    const all = barTimes(count.score, count.map, every, { form: count.form, duration: state.buffer.duration, on: count === main ? null : { score: parsed, map, points: count.points } });
    const near = Math.max(0.05, Math.min(0.25, (map.qToTime(parsed.totalQ) - map.qToTime(0)) / parsed.totalQ / 2)); // half a beat
    const times = all.filter((t) => !state.markers.some((m) => Math.abs(m - t) < near)); // (that bar has one already)
    $('#everyCustom').value = String(every);
    if (!times.length) { toast('Those bars already have markers'); return; }
    everyAdded = { song, times };
    changeMarkers([...state.markers, ...times].sort((a, b) => a - b));
  } catch (e) {
    console.error('Markers from the sheet music failed:', e);
    toast('Couldn’t read the sheet music');
  }
}
function undoEveryBars() {
  if (!everyAdded) return;
  const gone = new Set(everyAdded.times);
  everyAdded = null;
  changeMarkers(state.markers.filter((t) => !gone.has(t)));
}
// Many markers at once: a loop between two of them stays on the same stretch.
function changeMarkers(next) {
  const a = next.indexOf(state.markers[state.markerWinIdx]), b = next.indexOf(state.markers[state.markerWinIdx + state.span]);
  const looping = state.loopOn && state.markerLoopActive;
  state.markers = next;
  if (looping && a >= 0 && b > a) { state.markerWinIdx = a; state.span = b - a; }
  persistMarkers();
  renderMarkers();
  wave.setState({ markers: next });
  if (looping && state.markerLoopActive && !(a >= 0 && b > a)) applyMarkerLoop({ seekToStart: false });
}
function updateMarkerSelectionUI() {
  // keep the selection set limited to markers that still exist
  for (const t of [...state.selectedMarkers]) if (!state.markers.includes(t)) state.selectedMarkers.delete(t);
  const n = state.selectedMarkers.size;
  const del = $('#deleteSelectedMarkers');
  if (del) del.disabled = n === 0;
  const all = $('#markerSelectAll');
  if (all) {
    all.checked = state.markers.length > 0 && n === state.markers.length;
    all.indeterminate = n > 0 && n < state.markers.length;
  }
}
function persistMarkers() {
  if (!state.song) return;
  const was = state.song.markers || [];
  state.song.markers = state.markers;
  db.setMarkers(state.song.id, state.markers, was).then(schedulePush);
}
// The open project's markers were changed on another device: show them.
async function refreshMarkersFromDb() {
  const song = state.song, had = state.markers;
  if (!song || loadingSong) return;
  const next = ((await db.getSong(song.id))?.markers || []).slice().sort((a, b) => a - b);
  if (state.song !== song || state.markers !== had || loadingSong || next.join() === had.join()) return; // (changed here meanwhile: next time)
  const from = had[state.markerWinIdx]; // the loop stays where it is
  state.markers = song.markers = next;
  state.markerWinIdx = Math.max(0, next.indexOf(from));
  renderMarkers();
  wave.setState({ markers: next });
  toast('Markers updated from your other device');
}
function renderMarkers() {
  const fb = $('#zoomMarkers');
  if (fb) fb.disabled = state.markers.length < 2;
  const count = $('#markersCount');
  if (count) count.textContent = String(state.markers.length);
  syncEveryBars();
  const box = $('#markerlist');
  if (!box) return;
  if (!state.markers.length) {
    box.innerHTML = `<div class="muted" style="font-size:13px">No markers. Play the song and tap <strong>＋</strong> (or press M) to drop one.</div>`;
    updateMarkerSelectionUI();
    clampMarkerLoop();
    updateDeleteCurrentBtn();
    return;
  }
  box.innerHTML = '';
  state.markers.forEach((t, i) => {
    const row = el(`
      <div class="savedloop">
        <input type="checkbox" class="markercheck" ${state.selectedMarkers.has(t) ? 'checked' : ''} aria-label="Select marker ${i + 1}" />
        <button class="iconbtn" title="Go to marker">▶</button>
        <div class="lname"><span class="mdot" style="background:${markerColor(i)}"></span>Marker ${i + 1}</div>
        <div class="lrange mono">${fmtMs(t)}</div>
        <button class="iconbtn" title="Delete">🗑</button>
      </div>`);
    const cb = row.querySelector('.markercheck');
    cb.onchange = () => { cb.checked ? state.selectedMarkers.add(t) : state.selectedMarkers.delete(t); updateMarkerSelectionUI(); };
    row.querySelector('button[title="Go to marker"]').onclick = () => jumpTo(t);
    row.querySelector('.lname').onclick = () => jumpTo(t);
    row.querySelector('button[title="Delete"]').onclick = () => deleteMarker(t);
    box.appendChild(row);
  });
  updateMarkerSelectionUI();
  clampMarkerLoop();
  updateDeleteCurrentBtn();
}

// ---------- loop between markers ----------
function setSpan(n) {
  const maxSpan = Math.max(1, state.markers.length - 1);
  state.span = Math.max(1, Math.min(maxSpan, Math.round(n)));
  updateSpanSelect();
  const maxIdx = state.markers.length - 1 - state.span;
  if (state.markerWinIdx > maxIdx) state.markerWinIdx = Math.max(0, maxIdx);
  if (state.markerLoopActive && state.loopOn) applyMarkerLoop({ seekToStart: false });
  else updateMarkerLoopReadout();
}
function updateSpanSelect() {
  const maxSpan = Math.max(1, state.markers.length - 1), span = state.span;
  const custom = state.spanCustomOpen || span > 6; // the number box is "selected"
  document.querySelectorAll('#spanSeg [data-span]').forEach((b) => {
    const n = Number(b.dataset.span);
    b.disabled = n > maxSpan;
    b.classList.toggle('on', !custom && n === span);
  });
  const inp = $('#spanCustom');
  if (!inp) return;
  $('#spanField').classList.toggle('on', custom);
  $('#spanUp').disabled = span >= maxSpan;
  $('#spanDown').disabled = span <= 1;
  inp.max = String(maxSpan);
  if (document.activeElement !== inp) inp.value = String(span);
}
// Loop the marker span that starts at (or before) the playhead.
function markerLoopStart() {
  const pos = state.engine ? state.engine.getPosition() : 0;
  let j = 0;
  for (let k = 0; k < state.markers.length; k++) { if (state.markers[k] <= pos + 0.05) j = k; else break; }
  const maxIdx = state.markers.length - 1 - state.span;
  state.markerWinIdx = Math.max(0, Math.min(j, maxIdx));
  state.markerLoopActive = true;
  applyMarkerLoop({ seekToStart: false }); // keep playing from where we are if it's inside the span
}
function markerLoopStep(dir) {
  if (state.markers.length < state.span + 1) return;
  const maxIdx = state.markers.length - 1 - state.span;
  state.markerWinIdx = Math.max(0, Math.min(state.markerWinIdx + dir, maxIdx));
  applyMarkerLoop();
}
// ◀ / ▶: with a marker loop on, slide the loop one marker; otherwise jump the
// playhead to the previous / next marker.
function markerNav(dir) {
  if (state.loopOn && state.markerLoopActive) markerLoopStep(dir);
  else jumpMarker(dir);
}
function applyMarkerLoop({ play = false, seekToStart = true } = {}) {
  const i = state.markerWinIdx, sp = state.span;
  if (i + sp >= state.markers.length) return;
  const start = state.markers[i];
  const end = state.markers[i + sp];
  state.draftLoop = { start, end };
  state.loopOn = true;
  applyEngineParams();
  const pos = state.engine ? state.engine.getPosition() : start;
  // Outside the span, move the playhead to its start (the engine would jump
  // there on play anyway); inside it, keep going from where we are.
  if (seekToStart || pos < start || pos > end) {
    jumpTo(start);
  }
  updateLoopReadout();
  updateMarkerLoopReadout();
  if (play && state.engine && !state.playing) togglePlay();
}
function updateMarkerLoopReadout() {
  updateLoopReadout(); // marker-window info now lives in the main loop readout
}
function clampMarkerLoop() {
  const maxSpan = Math.max(1, state.markers.length - 1);
  if (state.span > maxSpan) state.span = maxSpan;
  updateSpanSelect();
  const maxIdx = state.markers.length - 1 - state.span;
  if (state.markerWinIdx > maxIdx) state.markerWinIdx = Math.max(0, maxIdx);
  if (state.markers.length < state.span + 1 && state.markerLoopActive) {
    state.markerLoopActive = false;
    if (state.loopOn) toggleLoop(true); // too few markers left: fall back to the whole song
  }
  updateMarkerLoopReadout();
}

// ---------- sheet music: bars along the track ----------
// The score's own pass is chorus 1 (with its notes). With "keep the form
// going" (on unless switched off), the same form follows again and again to
// the end of the track: choruses 2, 3 … with the same bars and chord symbols
// but no notes. Bars are numbered along the track: i = chorus × (bars per
// chorus, in playing order) + bar.
const MAX_CHORUSES = 200;
const formOn = () => scoreCfg()?.form !== false;
function tBar(i) {
  const P = state.score.parsed, n = P.bars.length, k = Math.floor(i / n), b = P.bars[i - k * n];
  return { ...b, i, chorus: k, startQ: k * P.totalQ + b.startQ };
}
function tBarCount() {
  const sc = state.score, n = sc.parsed.bars.length;
  if (!formOn() || !sc.map || !state.buffer) return n;
  const k = Math.ceil(sc.map.timeToQ(state.buffer.duration) / sc.parsed.totalQ - 1e-6);
  return Math.max(1, Math.min(MAX_CHORUSES, k)) * n;
}
// The track bar at q (≥ 0), or -1 past the last one.
function tBarAtQ(q) {
  const P = state.score.parsed, n = P.bars.length, k = Math.floor(q / P.totalQ);
  const i = k * n + barAtQ(P, q - k * P.totalQ);
  return i < tBarCount() ? i : -1;
}
// q, or the start of the bar it is a hair away from (times are kept to the
// millisecond, and a hair before a bar is drawn at the end of the one before it).
function onBar(q) {
  const i = q > -0.02 ? tBarAtQ(Math.max(0, q + 0.02)) : -1, at = i >= 0 ? tBar(i).startQ : NaN;
  return Math.abs(q - at) < 0.02 ? at : q;
}
const multiChorus = () => tBarCount() > state.score.parsed.bars.length;

// ---------- markers and the loop, shown on the sheet music ----------
// A song time → { m, q } in the chorus on show (null if it falls elsewhere).
function scoreSpot(t) {
  const sc = state.score;
  if (!sc?.map) return null;
  const q = onBar(sc.map.timeToQ(t));
  if (q < -1e-6) return null;
  const i = tBarAtQ(Math.max(0, q));
  if (i < 0) return null;
  const b = tBar(i);
  return b.chorus === shownChorus ? { m: b.m, q: Math.max(0, q - b.startQ) } : null;
}
// The markers as coloured lines in the music, and the marker loop shaded.
let scoreMarksKey = '';
function refreshScoreMarks(force = false) {
  const sc = state.score, view = activeView();
  if (!sc || !view?.ready) return;
  const loop = state.loopOn && state.markerLoopActive && state.draftLoop ? state.draftLoop : null;
  const key = [shownChorus, shownForm, state.markers.join(','), loop ? `${loop.start},${loop.end}` : '', JSON.stringify(scoreCfg()?.sync || [])].join('|');
  if (!force && key === scoreMarksKey) return;
  scoreMarksKey = key;
  const marks = [];
  state.markers.forEach((t, k) => {
    const p = scoreSpot(t);
    if (p) marks.push({ ...p, color: markerColor(k), label: String(k + 1) });
  });
  const spans = [];
  if (loop && sc.map) {
    const qs = onBar(sc.map.timeToQ(loop.start)), qe = onBar(sc.map.timeToQ(loop.end));
    let i = tBarAtQ(Math.max(0, qs));
    for (let guard = 0; i >= 0 && i < tBarCount() && guard < 2000; i++, guard++) {
      const b = tBar(i);
      if (b.startQ >= qe - 1e-6) break;
      if (b.chorus !== shownChorus) continue;
      spans.push({ m: b.m, q0: Math.max(qs, b.startQ) - b.startQ, q1: Math.min(qe, b.startQ + b.lenQ) - b.startQ });
    }
  }
  for (const v of [scoreView, formView]) {
    if (!v?.ready) continue;
    v.setMarks(v === view ? marks : []);
    v.setLoop(v === view ? spans : []);
  }
}

// ---------- sheet music ----------
// The project's sheet (settings.sheets: its chords, and the notes transcribed from the recording) or a file
// added as it is (settings.score), one of them on show (see sheets.js), lined up with the recording by sync points [{ q, t }]: q = quarter
// notes along the track's bars (above), t = song seconds. The file itself is
// kept locally on the song and uploaded to Drive next to the audio.
let scoreView = null; // the score with its notes (chorus 1)
let formView = null; // the empty form (choruses 2, 3 …)
let shownChorus = 0;
let shownForm = false;
let scoreGen = 0;
const scoreId = () => sheets.shownId(state.song); // (null: the chords)
const scoreCfg = () => sheets.cfgOf(state.song, scoreId());
const activeView = () => (shownForm ? formView : scoreView);

function ensureScoreView() {
  if (!scoreView) {
    scoreView = new ScoreView($('#scoreStrip'), { onTap: (hit) => onScoreTap(hit, false) });
    scoreView.setLayout(scoreLayout());
  }
  return scoreView;
}
function ensureFormView() {
  if (!formView) {
    formView = new ScoreView($('#formStrip'), { onTap: (hit) => onScoreTap(hit, true) });
    formView.setLayout(scoreLayout());
  }
  return formView;
}

// Draw the empty form (once, when it's on).
async function ensureFormLoaded() {
  const sc = state.score;
  if (!sc || !formOn() || sc.formLoading || formView?.ready) return;
  sc.formLoading = true;
  let ok = false;
  try {
    const form = formOnlyXml(sc.text), shown = chordsOnly ? { text: form } : takeAbove(form);
    ok = await ensureFormView().load(shown.text, sc.parsed.lens, { grid: chordsOnly, above: shown.above });
  } catch (e) {
    console.error('The empty form failed:', e);
  }
  if (state.score !== sc) return;
  sc.formLoading = false;
  if (!ok) return;
  fitStrips();
  updateScoreCursor(scorePos());
}

// The two strips stay the same height, so nothing below jumps when they swap.
function fitStrips() {
  const a = $('#scoreStrip'), b = $('#formStrip');
  const h = Math.max(a.offsetHeight, formView?.ready ? b.offsetHeight : 0); // (only grows; reset per song)
  a.style.minHeight = b.style.minHeight = `${h}px`;
}

// Show chorus k: chorus 1 in the score, the others in the empty form.
function showChorus(k) {
  const form = k >= 1 && formOn() && !!formView?.ready;
  if (!form) k = 0;
  if (k === shownChorus && form === shownForm) return;
  shownChorus = k;
  if (form !== shownForm) {
    shownForm = form;
    $('#scoreStrip').classList.toggle('offstage', form);
    $('#formStrip').classList.toggle('offstage', !form);
    (form ? scoreView : formView)?.setCursor(null);
  }
  updatePins();
  refreshScoreMarks(true);
  showSelected();
}

function updatePins() {
  const sc = state.score;
  if (!sc) return;
  // (a transcription has a point at every bar: shown only while lining it up)
  const P = scoreId() && !state.scoreSync ? [] : scoreCfg()?.sync || [], base = shownChorus * sc.parsed.totalQ;
  const ms = sc.parsed.bars.filter((b) => P.some((p) => Math.abs(p.q - (base + b.startQ)) < 1e-6)).map((b) => b.m);
  for (const v of [scoreView, formView]) if (v?.ready) v.setPins(v === activeView() ? ms : []);
}

function showSelected() {
  const sc = state.score;
  let m = null;
  if (sc && state.scoreSync && state.scoreSel != null && state.scoreSel < tBarCount()) {
    const b = tBar(state.scoreSel);
    if (b.chorus === shownChorus) m = b.m;
  }
  for (const v of [scoreView, formView]) if (v?.ready) v.setSelected(v === activeView() ? m : null);
}

// Keep a sheet's file on this device (id null: the chords).
async function storeScoreFile(song, id, blob, at) {
  if (id) {
    await db.patchSheetFile(song.id, id, { blob, at });
    song.sheetFiles = { ...song.sheetFiles, [id]: { ...song.sheetFiles?.[id], blob, at } };
  } else {
    await db.patchSong(song.id, { scoreBlob: blob, scoreAt: at });
    song.scoreBlob = blob;
    song.scoreAt = at;
  }
}
async function ensureScoreBlob(song, id) {
  const f = sheets.fileOf(song, id);
  if (f.blob) return f.blob;
  const file = sheets.driveIdOf(sheets.cfgOf(song, id));
  if (file && drive.isConnected()) {
    const at = await drive.modifiedTime(file), blob = await drive.downloadFile(file);
    await storeScoreFile(song, id, blob, at);
    return blob;
  }
  return null;
}
// Has the file been saved again in Drive (in MuseScore, say) since this device
// fetched it? Then show the new one.
async function refreshScoreFile(song, id, gen) {
  const fileId = () => sheets.driveIdOf(sheets.cfgOf(song, id));
  const file = fileId(), had = sheets.fileOf(song, id);
  if (!file || !had.blob || had.dirty || !drive.isConnected()) return;
  try {
    const at = await drive.modifiedTime(file);
    if (at === had.at) return;
    const blob = await drive.downloadFile(file);
    const changed = (await blob.text()) !== (await had.blob.text());
    if (changed) parseScore(await scoreText(blob)); // (unreadable: keep the one that works)
    if (fileId() !== file) return;
    await storeScoreFile(song, id, blob, at);
    if (changed && gen === scoreGen && !state.scoreSync) loadScore(song);
  } catch (e) { console.warn('Sheet music not refreshed:', e.message); }
}

function showScoreMsg(text) {
  const m = $('#scoreMsg');
  m.textContent = text || '';
  m.classList.toggle('hidden', !text);
}

// A sheet as it is shown: all bars of the recording, also when its file has only the
// choruses that were transcribed.
async function sheetText(cfg, blob) {
  const text = await scoreText(blob);
  if (!cfg?.part) return text;
  return wholeSheet(text, cfg.part, cfg.sync, cfg.chart ? { ...cfg.chart, text: await sheets.chartText(cfg.chart) } : null);
}

const scorePos = () => (state.engine ? (state.playing ? heardPosition() : state.engine.getPosition()) : 0);

async function loadScore(song) {
  const gen = ++scoreGen;
  scoreMarksKey = '';
  grader.scoreChanged();
  state.score = null;
  state.scoreSync = false;
  state.scoreSel = null;
  scoreView?.clear();
  formView?.clear();
  shownChorus = 0;
  shownForm = false;
  $('#scoreStrip').classList.remove('offstage');
  $('#formStrip').classList.add('offstage');
  $('#scoreStrip').style.minHeight = $('#formStrip').style.minHeight = '';
  showScoreMsg('');
  syncScoreUI();
  if (!scoreCfg()) return;
  await settleChords(song);
  if (gen !== scoreGen) return;
  nameAdded(song);
  const id = scoreId();
  $('#scoreWrap').classList.remove('hidden'); // laid out before drawing (the view measures it)
  showScoreMsg('Loading sheet music…');
  try {
    const blob = await ensureScoreBlob(song, id);
    if (gen !== scoreGen) return;
    if (!blob) { showScoreMsg('The sheet music isn’t on this device yet: connect Google Drive to fetch it.'); return; }
    const text = await sheetText(scoreCfg(), blob);
    const parsed = parseScore(text);
    const notes = parsed.notes.some((n) => n.length), pick = !!parsed.chords.length && (notes || !!id); // (two ways to show it)
    chordsOnly = !!parsed.chords.length && (!pick || (localStorage.getItem(viewKey()) || (notes ? 'score' : 'chords')) === 'chords');
    ensureScoreView().setLayout(scoreLayout());
    formView?.setLayout(scoreLayout());
    // (degrees the file carries itself make way for the app's own row)
    ensureScoreView().setDegrees(degreeInfo(parsed));
    scoreView.tempoMark = !id;
    const full = joinChorusMarks(parsed.chords.length ? withoutDegreeText(text) : text);
    const shown = chordsOnly ? { text: notes ? formOnlyXml(full) : full } : takeAbove(full); // (the grid draws its own marks)
    const ok = await scoreView.load(shown.text, parsed.lens, { grid: chordsOnly, above: shown.above });
    if (gen !== scoreGen || !ok) return;
    state.score = { parsed, map: null, text, pick };
    showScoreMsg('');
    rebuildScoreMap();
    fitStrips();
    refreshScoreFile(song, id, gen);
  } catch (e) {
    console.error('Sheet music failed:', e);
    if (gen === scoreGen) showScoreMsg(`Couldn’t show the sheet music: ${e.message}`);
  }
  if (gen !== scoreGen) return;
  syncScoreUI();
  updateScoreCursor(state.engine ? state.engine.getPosition() : 0);
}

// Tempo used when only one bar is pinned: the score's tempo marking, else 120.
function scoreSecPerQ() {
  const bpm = state.score?.parsed.tempo || 120;
  return 60 / bpm;
}

function rebuildScoreMap() {
  if (!state.score) return;
  state.score.map = makeSyncMap(scoreCfg()?.sync, scoreSecPerQ());
  if (state.scoreSel != null && state.scoreSel >= tBarCount()) state.scoreSel = tBarCount() - 1;
  updatePins();
  updateWaveBars();
  if (multiChorus()) ensureFormLoaded();
}

// Chord degrees under the notes (a device-wide preference, on by default).
let showDegrees = localStorage.getItem('scoreDegrees') !== '0';
function degreeInfo(P) {
  if (!showDegrees || !P?.chords.length) return null;
  return (m, q, pc) => {
    const c = chordAt(P, m, q);
    return c && !c.noChord ? { text: degreeLabel(pc, c) } : null;
  };
}
function applyDegrees() {
  const P = state.score?.parsed;
  if (!P || !scoreView?.ready) return;
  scoreView.setDegrees(degreeInfo(P));
  refitStrips();
}

// How the music is laid out (per device): bars per line (2 on a phone, 4 on a
// wider screen, unless picked; twice that where there are only chords, picked
// apart from it) and the size of the notes.
// Score or Chords is only a way of looking at the same sheet, remembered per song on
// this device (without a choice: its notes, if it has any).
let chordsOnly = false; // shown as a grid of chords
const viewKey = () => `sheetView:${state.song?.id}`;
function showView(view) {
  if (!state.score?.pick || (view === 'chords') === chordsOnly) return;
  localStorage.setItem(viewKey(), view);
  const syncing = state.scoreSync, sel = state.scoreSel;
  loadScore(state.song).then(() => { if (syncing && state.score) { state.scoreSel = sel; toggleScoreSync(true); } });
}
const barsKey = () => (chordsOnly ? 'scoreBarsPerLineChords' : 'scoreBarsPerLine');
const SCORE_SIZES = { S: 0.82, M: 1, L: 1.2 };
function scoreLayout() {
  const narrow = matchMedia('(max-width: 600px)').matches;
  const bpl = Math.min(narrow ? 8 : 16, Number(localStorage.getItem(barsKey())) || (narrow ? 2 : 4) * (chordsOnly ? 2 : 1)); // (a phone held upright has no room for 12)
  const size = SCORE_SIZES[localStorage.getItem('scoreSize')] ? localStorage.getItem('scoreSize') : 'M';
  return { barsPerLine: bpl, zoom: (narrow ? 0.75 : 0.9) * SCORE_SIZES[size], size };
}
function setScoreLayout(key, value) {
  localStorage.setItem(key, String(value));
  const L = scoreLayout();
  scoreView?.setLayout(L);
  formView?.setLayout(L);
  syncScoreLayoutUI();
  refitStrips();
  refreshScoreMarks(true);
  updateScoreCursor(scorePos());
}
function syncScoreLayoutUI() {
  const L = scoreLayout();
  document.querySelectorAll('[data-bpl]').forEach((b) => b.classList.toggle('on', Number(b.dataset.bpl) === L.barsPerLine));
  document.querySelectorAll('[data-ssize]').forEach((b) => b.classList.toggle('on', b.dataset.ssize === L.size));
}
// (the strips' height starts over: the new lines may be shorter)
function refitStrips() {
  $('#scoreStrip').style.minHeight = $('#formStrip').style.minHeight = '';
  fitStrips();
}

// "Keep the form going" on / off (per song, synced).
function setScoreForm(on) {
  const song = state.song;
  if (!scoreCfg()) return;
  const id = scoreId();
  if (id) { // (the chords every sheet of the project has)
    useChords(song, { ...scoreCfg().chart, form: on }).then(() => { schedulePush(); return state.song === song && loadScore(song); }).catch((e) => toast(`Not changed: ${e.message}`));
    return;
  }
  song.settings = sheets.patched(song.settings, id, { form: on });
  db.patchScore(song.id, { form: on }, id).then(schedulePush);
  rebuildScoreMap();
  syncScoreUI();
  updateScoreCursor(scorePos());
  updateLoopReadout();
}

const ordinal = (n) => `${n}${n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;
const barName = (b) => `${multiChorus() ? `Chorus ${b.chorus + 1} · ` : ''}Bar ${b.label}${b.pass > 1 ? ` (${ordinal(b.pass)} time)` : ''}`;

// (jump: a new place was picked, so the music goes there even if it was just scrolled by hand)
function updateScoreCursor(pos, jump = false) {
  const sc = state.score;
  if (!sc || !scoreView?.ready) return;
  let cur = null, q = 0;
  if (sc.map) {
    q = onBar(sc.map.timeToQ(pos));
    const i = q >= -1e-6 ? tBarAtQ(Math.max(0, q)) : -1;
    if (i >= 0) cur = tBar(i);
  }
  // the chorus on show: the cursor's (while syncing and paused, the picked bar's)
  let k = cur ? cur.chorus : 0;
  if (state.scoreSync && !state.playing && state.scoreSel != null && state.scoreSel < tBarCount()) k = tBar(state.scoreSel).chorus;
  showChorus(k);
  const inBar = cur ? Math.max(0, q - cur.startQ) : 0;
  refreshScoreMarks(); // (cheap unless the markers, loop or chorus changed; first, as the loop decides where the music sits)
  activeView().setCursor(cur && cur.chorus === shownChorus ? cur.m : null, inBar, jump);
  if (sc.map && q < -1e-6) scoreView.showStart(); // before bar 1 (an intro): the music waits at its start
  else if (sc.map && !cur && jump) scoreView.showEnd(); // past its last bar
}

// The bars as lines on the waveform while syncing (pinned bars brighter).
function updateWaveBars() {
  const sc = state.score;
  if (!wave) return;
  wave.setState({ hideMarkers: !!(sc && state.scoreSync) }); // syncing: bar lines only
  if (!sc?.map || !state.scoreSync) { wave.setState({ bars: [] }); return; }
  const P = scoreCfg()?.sync || [];
  const dur = state.buffer?.duration || Infinity;
  const n = sc.parsed.bars.length, count = tBarCount();
  const bars = [];
  for (let i = 0; i < count; i++) {
    const b = tBar(i);
    const t = sc.map.qToTime(b.startQ);
    if (t < 0 || t > dur) continue;
    bars.push({ t, label: b.chorus > 0 && i % n === 0 ? `Ch${b.chorus + 1}` : b.label, pin: P.some((p) => Math.abs(p.q - b.startQ) < 1e-6) });
  }
  wave.setState({ bars });
}

function onScoreTap({ m }, isForm) {
  const sc = state.score;
  if (!sc || isForm !== shownForm) return;
  // the bar in the chorus on show (a repeated bar: the time through it nearest the playhead)
  const n = sc.parsed.bars.length, base = shownChorus * n;
  const occ = [];
  sc.parsed.bars.forEach((b, j) => { if (b.m === m && base + j < tBarCount()) occ.push(base + j); });
  if (!occ.length) return;
  let i = occ[0];
  if (sc.map && occ.length > 1 && state.engine) {
    const now = state.engine.getPosition(), d = (x) => Math.abs(sc.map.qToTime(tBar(x).startQ) - now);
    i = occ.reduce((best, x) => (d(x) < d(best) ? x : best), occ[0]);
  }
  if (state.scoreSync) { state.scoreSel = i; syncScoreUI(); return; }
  if (!sc.map) { toast('Line the music up with the recording first: tap Sync'); return; }
  const dur = state.buffer?.duration || 0;
  const t = Math.max(0, Math.min(dur, sc.map.qToTime(tBar(i).startQ)));
  jumpTo(t);
}

function toggleScoreSync(force) {
  if (!state.score) return;
  const was = state.scoreSync;
  state.scoreSync = force ?? !state.scoreSync;
  if (was && !state.scoreSync) linedUpNow(state.song);
  if (state.scoreSync && state.scoreSel == null) {
    const sc = state.score;
    const q = sc.map && state.engine ? sc.map.timeToQ(state.engine.getPosition()) : 0;
    const i = q > 0 ? tBarAtQ(q) : 0;
    state.scoreSel = i < 0 ? 0 : i;
  }
  updatePins();
  syncScoreUI();
  updateScoreCursor(scorePos());
}

// Done lining up: chords that were added become the project's sheet; sheets that share
// these chords get their new places.
async function linedUpNow(song) {
  const id = scoreId(), cfg = scoreCfg();
  if (!(cfg?.sync?.length > 1)) return;
  if (id && cfg.stem !== null) return;
  if (id) {
    clearTimeout(scorePersistTimer);
    keepSync = null;
    try { await useChords(song, { ...cfg.chart, sync: cfg.sync }); } catch (e) { toast(`Not saved: ${e.message}`); return; }
    schedulePush();
  } else if (!chordsOnly || state.score?.pick) return; // (a sheet with notes stays as it is)
  if (state.song === song && !state.scoreSync) await loadScore(song);
}

// Pin the picked bar's first beat to the playhead (the heard position while
// playing), then pick the next bar so you can keep tapping along.
function scoreSetBar() {
  const sc = state.score;
  if (!sc || !state.scoreSync || state.scoreSel == null || !state.engine) return;
  const t = state.playing ? heardPosition() : state.engine.getPosition();
  const b = tBar(state.scoreSel);
  setScoreSync(withSyncPoint(scoreCfg()?.sync, b.startQ, Math.max(0, t)));
  if (state.scoreSel < tBarCount() - 1) state.scoreSel++;
  syncScoreUI();
}

function scoreUnpin() {
  const sc = state.score;
  if (!sc || state.scoreSel == null) return;
  const q = tBar(state.scoreSel).startQ;
  setScoreSync((scoreCfg()?.sync || []).filter((p) => Math.abs(p.q - q) > 1e-6));
  syncScoreUI();
}

function scoreClear() {
  if (!(scoreCfg()?.sync || []).length) return;
  if (!confirm('Remove all the sync points for this sheet music?')) return;
  state.scoreSel = 0; // start again from bar 1
  setScoreSync([]);
  syncScoreUI();
  updateScoreCursor(scorePos());
}

let scorePersistTimer, keepSync = null; // (keepSync: points not in the store yet)
function setScoreSync(points) {
  const song = state.song;
  if (!scoreCfg()) return;
  const sheet = scoreId(), cfg = scoreCfg();
  const patch = { sync: points, ...(sheet && cfg.stem === null ? { chart: { ...cfg.chart, sync: points } } : {}) }; // (an empty sheet's bars are its chords')
  if (song.settings.bars) { song.settings = { ...song.settings, bars: null }; db.updateSongSettings(song.id, { bars: null }); } // (lined up anew)
  song.settings = sheets.patched(song.settings, sheet, patch);
  rebuildScoreMap();
  updateScoreCursor(scorePos());
  clearTimeout(scorePersistTimer);
  const id = song.id;
  keepSync = () => { keepSync = null; clearTimeout(scorePersistTimer); return db.patchScore(id, patch, sheet).then(schedulePush); };
  scorePersistTimer = setTimeout(() => keepSync?.(), 600);
}

function syncScoreUI() {
  const cfg = scoreCfg();
  const sc = state.score;
  $('#player').classList.toggle('withscore', !!cfg);
  $('#scoreWrap').classList.toggle('hidden', !cfg);
  $('#scoreBar').classList.toggle('hidden', !cfg);
  const own = !!scoreId(), empty = own && cfg.stem === null, from = own && cfg.chart?.name;
  $('#scoreName').textContent = $('#scoreName').title = !cfg ? '' : !own ? cfg.name : empty ? `Chords: ${from}` : `${sheets.sheetName(cfg, scoreId())}${from ? ` · chords: ${from}` : ''}`;
  $('#scoreAddLabel').textContent = !cfg ? 'Add…' : !own ? 'Replace…' : from ? 'Replace chords…' : 'Add chords…';
  $('#scoreRemove').textContent = onlyNotes() ? 'Delete notes' : 'Remove';
  $('#viewSeg').classList.toggle('hidden', !sc?.pick);
  for (const b of document.querySelectorAll('#viewSeg [data-view]')) { const on = (b.dataset.view === 'chords') === chordsOnly; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
  $('#scoreExport').classList.toggle('hidden', !cfg);
  $('#scoreRemove').classList.toggle('hidden', !cfg);
  syncSheetSeg();
  $('#scoreDegOpt').classList.toggle('hidden', !sc?.parsed.chords.length || chordsOnly);
  $('#scoreDeg').checked = showDegrees;
  $('#scoreFormOpt').classList.toggle('hidden', !sc || (own && !empty)); // (notes cover the whole track)
  $('#scoreLayoutOpt').classList.toggle('hidden', !sc);
  syncScoreLayoutUI();
  $('#scoreForm').checked = empty ? cfg.chart.form !== false : formOn();
  const syncing = !!(sc && state.scoreSync);
  const btn = $('#scoreSyncBtn');
  btn.textContent = syncing ? 'Done' : 'Sync';
  btn.classList.toggle('on', syncing);
  btn.disabled = !sc;
  $('#scoreSyncTools').classList.toggle('hidden', !syncing);
  $('#scoreSyncHint').classList.toggle('hidden', !syncing);
  const P = cfg?.sync || [];
  $('#scoreStatus').textContent = sc && !P.length && !syncing ? 'Not synced yet' : '';
  if (syncing) {
    const b = state.scoreSel != null && state.scoreSel < tBarCount() ? tBar(state.scoreSel) : null;
    $('#scoreSet').textContent = b ? `${barName(b)} starts now` : 'Pick a bar';
    $('#scoreSet').disabled = !b;
    $('#scoreUnpin').disabled = !b || !P.some((p) => Math.abs(p.q - b.startQ) < 1e-6);
    $('#scoreClear').disabled = !P.length;
  }
  showSelected();
  updateWaveBars();
  syncEveryBars();
  grader.sync();
}

// Whether the added sheet has notes in it, or only chords: found out from the file.
let addedNotes = null; // { song (its id), file (which one), notes }
const addedName = (song) => {
  const cfg = song.settings.score, known = addedNotes?.song === song.id && addedNotes.file === cfg.name;
  return sheets.sheetName(cfg, null, known ? addedNotes.notes : null);
};
async function nameAdded(song) {
  const cfg = song.settings?.score;
  if (!cfg) return;
  const notes = await sheets.hasNotes(song.scoreBlob);
  if (notes === null) return;
  addedNotes = { song: song.id, file: cfg.name, notes };
  if (state.song === song) syncSheetSeg();
}
// The sheet on show as a file, to print from MuseScore for instance.
async function exportSheet() {
  const song = state.song, cfg = scoreCfg(), id = scoreId();
  if (!cfg) return;
  try {
    const blob = await ensureScoreBlob(song, id);
    if (!blob) { toast('That sheet isn’t on this device yet: connect Google Drive'); return; }
    if (!id) await nameAdded(song);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = sheets.sheetFileName(song.name, id ? sheets.sheetName(cfg, id) : addedName(song), cfg.ext).replace(/[\\/:*?"<>|]+/g, '_');
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`Exported ${a.download}`);
  } catch (e) {
    console.error('Export failed:', e);
    toast(`Not exported: ${e.message}`);
  }
}

// Which sheet is on show: the added one, or the notes of a stem that was transcribed.
function syncSheetSeg() {
  const seg = $('#sheetSeg'), song = state.song, notes = sheets.sheetsOf(song), chords = song?.settings?.score;
  const all = [...(chords ? [[null, addedName(song)]] : []), ...notes.map((s) => [s.id, sheets.sheetName(s, s.id)])];
  seg.classList.toggle('hidden', all.length < 2);
  seg.replaceChildren(...all.map(([id, name]) => {
    const b = document.createElement('button');
    b.className = 'seg-btn';
    b.classList.toggle('on', id === scoreId());
    b.setAttribute('aria-pressed', String(id === scoreId()));
    b.setAttribute('aria-label', name);
    const [, short, rest] = /^(.*?)( sheet| notation)?$/.exec(name), more = document.createElement('span');
    more.className = 'more'; // (left out on a phone; the row below the music has the whole name)
    more.textContent = rest || '';
    b.append(short, more);
    b.onclick = () => showSheet(id);
    return b;
  }));
  syncTranscribe();
}
async function showSheet(id) {
  const song = state.song;
  if (!song || id === scoreId()) return;
  song.settings = { ...song.settings, sheet: id };
  await db.updateSongSettings(song.id, { sheet: id });
  schedulePush();
  if (state.song === song) await loadScore(song);
}

// Writing down a stem's notes: the transcriber, a page of its own (transcribe.html,
// on a computer only). It reads the project from this device's store and saves
// the notes back into it.
function syncTranscribe() {
  const song = state.song, sel = $('#transcribeStem');
  if (!song) return;
  const every = state.tracks.map((t) => ({ key: t.stem || t.id, name: t.name })), had = sheets.sheetsOf(song);
  // only the stems of one instrument: not what is left without it ("No bass"), unless its notes were written down before
  const alone = every.filter((t) => !(/^no[ _-]/i.test(t.key) || /^no[ _-]/i.test(t.name) || /^(instrumental|accompaniment|backing|music)\b/i.test(t.key)) || had.some((s) => s.stem === t.key));
  const list = alone.length ? alone : every, one = list.length === 1;
  const first = (scoreId() && sheets.cfgOf(song, scoreId()).stem) || list.find((t) => /^bass$/i.test(t.key))?.key || list.find((t) => /bass/i.test(t.key) && !/no.?bass/i.test(t.key))?.key || list[0]?.key;
  const key = [song.id, first, ...list.map((t) => t.key)].join('|');
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.replaceChildren(...list.map((t) => new Option(t.name, t.key, false, t.key === first)));
  }
  // one to choose from: no list, the button says which
  const done = had.some((s) => s.stem === sel.value), whole = every.length < 2, name = one && !whole ? list[0].name.replace(/^[A-Z][a-z]*$/, (w) => w.toLowerCase()) : '';
  sel.classList.toggle('hidden', one);
  $('#transcribeLabel').classList.toggle('hidden', one);
  $('#transcribeGo').textContent = done ? `Edit the ${name && `${name} `}notation` : name ? `Notate the ${name}` : whole ? 'Notate the whole recording' : 'Notate';
}
async function openTranscriber() {
  const song = state.song, cfg = song.settings?.score;
  stopPlayback();
  await keepSync?.();
  // (a file with notes is what the transcriber starts from, once it is known where they are)
  if (cfg && !cfg.sync?.length && !sheets.sheetsOf(song).length && await sheets.hasNotes(song.scoreBlob)) {
    if (confirm(`“${cfg.name}” has notes, but it isn’t lined up with the recording yet, so they can’t be used yet.\n\nOK: line it up now, then press Notate again.\n\nCancel: write down all notes from the recording instead.`)) {
      toggleScoreSync(true);
      $('#scoreWrap').scrollIntoView({ block: 'nearest' });
      return;
    }
  }
  location.href = `${import.meta.env.BASE_URL}transcribe.html#${new URLSearchParams({ project: state.song.id, stem: $('#transcribeStem').value })}`;
}

// Chords (or a sheet with notes) added to the project. With a sheet there already, a
// chord sheet takes the place of its chords; the notes and where the bars are stay.
// `bookId`: it is this file in the songbook, not one of the project's own.
async function attachScore(file, bookId = null) {
  const song = state.song;
  if (!song) return;
  let blob, parsed;
  try {
    blob = new Blob([await file.arrayBuffer()], { type: file.type || 'application/octet-stream' });
    parsed = parseScore(await scoreText(blob));
  } catch (e) {
    toast(`Couldn’t read that file: ${e.message}`);
    return;
  }
  const name = file.name.replace(/\.(mxl|musicxml|xml)$/i, ''), notes = parsed.notes.some((n) => n.length), chords = !!parsed.chords.length;
  const own = scoreId() && scoreCfg(), all = sheets.sheetsOf(song), empty = all.find((s) => s.stem === null);
  let sync = null, stripped = false; // (the points it starts with; its notes taken out)
  if (own && !(own === empty && (notes || !chords))) {
    if (!chords) { toast(`There are no chords in “${name}”`); return; }
    if (notes && !confirm(`“${name}” has notes too. Take only its chords? The notes you have here stay.`)) return;
    const had = all.find((s) => s.chart?.sync?.length)?.chart;
    try {
      sync = had ? movedSync(had.sync, await sheets.chartText(had), formOnlyXml(await scoreText(blob))) : sheets.keptSync(song);
      if (sync.length > 1) {
        await useChords(song, await sheets.keepChart(blob, { name, sync, form: had?.form }));
        schedulePush();
        toast(`Now with the chords of “${name}”`);
        await loadScore(song);
        return;
      }
    } catch (e) {
      console.error('Chords not replaced:', e);
      toast(`Chords not replaced: ${e.message}`);
      return;
    }
    if (notes) { stripped = true; blob = new Blob([formOnlyXml(await scoreText(blob))], { type: 'application/vnd.recordare.musicxml+xml' }); } // (to be lined up first)
  } else if (own) { // a sheet with notes instead of the empty one
    sync = own.sync || [];
    if (own.driveFileId && drive.isConnected()) drive.trash(own.driveFileId).catch(() => {});
    song.settings = sheets.without(song.settings, own.id);
    await db.updateSongSettings(song.id, { sheet: null, sheets: song.settings.sheets });
  }
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const old = song.settings?.score;
  const cfg = {
    name,
    ext: head[0] === 0x50 && head[1] === 0x4b ? 'mxl' : 'musicxml',
    driveFileId: null,
    ...(bookId && !stripped ? { bookId } : {}),
    sync: old ? old.sync || [] : sync || sheets.keptSync(song), // a corrected version of the same score keeps its sync
    ...(old?.form === false ? { form: false } : {}),
    added: Date.now(),
  };
  if (old?.driveFileId && drive.isConnected()) drive.deleteFile(old.driveFileId);
  await db.patchSong(song.id, { scoreBlob: blob, scoreAt: null });
  await db.updateSongSettings(song.id, { score: cfg, sheet: null });
  song.scoreBlob = blob;
  song.scoreAt = null;
  song.settings = { ...song.settings, score: cfg, sheet: null };
  schedulePush();
  toast(chords && !notes ? `Chords added (${parsed.measures} bars)` : `Sheet music added (${parsed.measures} bars)`);
  await loadScore(song);
  if (state.score && !(scoreCfg()?.sync || []).length) toggleScoreSync(true);
}

// The project's sheet with these chords (chart: see sheets.keepChart): made if there is
// none yet, one time through the form (shown again and again along the recording); if it
// has notes, only its chords change. `driveFileId`: the file in Drive a new one goes in.
async function useChords(song, chart, driveFileId = null) {
  const all = sheets.sheetsOf(song), shown = song.settings.sheet;
  const form = { ...chart, text: await sheets.chartText(chart) }, file = (text) => new Blob([text], { type: 'application/vnd.recordare.musicxml+xml' });
  const todo = [];
  if (!all.length || all.some((s) => s.stem === null)) {
    const was = all.find((s) => s.stem === null), had = was && sheets.fileOf(song, was.id).blob;
    const sheet = { id: was?.id || sheets.FIRST, stem: null, name: 'Chords', ext: 'musicxml', form: chart.form !== false, sync: chart.sync, chart, part: null, work: null, ...(was ? {} : { driveFileId }) };
    todo.push([sheet, had && (await had.text()) === form.text ? null : file(form.text)]);
  }
  for (const s of all) {
    if (s.stem === null) continue;
    const blob = await ensureScoreBlob(song, s.id);
    if (!blob) throw new Error('the notes aren’t on this device yet: connect Google Drive');
    const next = swapChords(await sheetText(s, blob), s.sync, form), bars = s.part && parseScore(await scoreText(blob)).measures;
    if (next) todo.push([{ id: s.id, chart: { ...chart, fresh: true } }, file(s.part ? cutSheet(next, s.part.from, bars) : next)]);
    else if (!(await sheets.sameChart(chart, s.chart))) todo.push([{ id: s.id, chart }, null]);
  }
  for (const [sheet, blob] of todo) {
    if (blob) await db.saveSheet(song.id, sheet, blob);
    else { const { id, ...patch } = sheet; await db.patchScore(song.id, patch, id); }
  }
  const now = await db.getSong(song.id), list = now.settings.sheets, there = list.filter((s) => !s.gone);
  const sheet = there.some((s) => s.id === shown) ? shown : there[0].id;
  await db.updateSongSettings(song.id, { sheet });
  song.settings = { ...song.settings, sheets: list, sheet };
  song.sheetFiles = now.sheetFiles;
}
// Chords that were added on their own and are lined up now: they go into the
// project's sheet, and are no sheet themselves any more.
async function settleChords(song) {
  const own = sheets.sheetsOf(song).find((s) => s.stem === null && s.chart);
  if (own && own.form === false && own.chart.form !== false) { // (build 137 wrote the form out over the whole recording)
    try { await useChords(song, own.chart); schedulePush(); } catch (e) { console.error('The chords stay as long as they are for now:', e); }
  }
  const sc = song.settings?.score;
  if (!sc) return;
  const sync = sc.sync?.length > 1 ? sc.sync : sheets.keptSync(song);
  if (sync.length < 2) return;
  try {
    const blob = await ensureScoreBlob(song, null);
    if (!blob) return;
    const parsed = parseScore(await scoreText(blob));
    if (!parsed.chords.length || parsed.notes.some((n) => n.length)) return; // (a sheet with notes of its own stays as it is)
    clearTimeout(scorePersistTimer);
    keepSync = null;
    const reuse = !sheets.sheetsOf(song).length && sc.driveFileId && sc.ext !== 'mxl' ? sc.driveFileId : null;
    await useChords(song, await sheets.keepChart(blob, { ...sc, sync }), reuse);
    await db.updateSongSettings(song.id, { score: null });
    await db.patchSong(song.id, { scoreBlob: null, scoreAt: null });
    song.settings = { ...song.settings, score: null };
    song.scoreBlob = song.scoreAt = null;
    if (sc.driveFileId && !reuse && drive.isConnected()) drive.trash(sc.driveFileId).catch((e) => console.warn('Still in Drive:', e.message));
    schedulePush();
  } catch (e) {
    console.error('The chords stay a sheet of their own for now:', e);
  }
}

// ---------- songbook: sheet music picked from the shared folder in Drive ----------
// Chords are copied into the project's sheet once lined up. A tune with notes is the file
// there: a change made to it in the songbook shows here too. Nothing done here touches it.
let book = null; // the tunes, once listed
let bookOpen = false;
let bookBusy = false;
function bookMsg(text, connect = false) {
  $('#bookMsg').textContent = text;
  $('#bookMsg').classList.toggle('hidden', !text);
  $('#bookConnect').classList.toggle('hidden', !connect);
}
function closeBook() {
  bookOpen = false;
  $('#bookPanel').classList.add('hidden');
  $('#bookBackdrop').classList.remove('open');
  $('#scoreBook').focus({ preventScroll: true });
}
async function openBook() {
  if (!state.song) return;
  bookOpen = true;
  $('#bookPanel').classList.remove('hidden');
  $('#bookBackdrop').classList.add('open');
  $('#bookClose').focus({ preventScroll: true });
  $('#bookSearch').value = '';
  book = null;
  renderBook();
  if (!drive.isConnected()) {
    bookMsg(drive.getClientId() ? 'The songbook is in your Google Drive.' : 'The songbook is in your Google Drive: set up Sync at the bottom of the page first.', !!drive.getClientId());
    return;
  }
  bookMsg('Looking in your Drive…');
  try {
    const tunes = await drive.listSongbook();
    book = tunes;
    bookMsg(!tunes ? 'No songbook found in this Google account.' : tunes.length ? '' : 'The songbook is empty.');
    renderBook();
  } catch (e) {
    console.error('Songbook failed:', e);
    bookMsg(`Couldn’t read the songbook: ${e.message}`, !drive.isConnected());
  }
}
const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function renderBook() {
  const list = $('#bookList'), q = plain($('#bookSearch').value), song = ` ${plain(state.song?.name || '')} `;
  $('#bookSearch').classList.toggle('hidden', !book?.length);
  const rows = (book || []).filter((t) => plain(t.title).includes(q));
  const fits = (t) => song.includes(` ${plain(t.title)} `); // the tune this recording is named after comes first
  rows.sort((a, b) => fits(b) - fits(a));
  list.replaceChildren(...rows.map((t) => {
    const row = document.createElement('div'), title = document.createElement('div'), parts = document.createElement('div');
    row.className = 'booktune';
    parts.className = 'bookparts';
    title.textContent = t.title;
    parts.append(...t.files.map((f) => {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = f.part;
      b.setAttribute('aria-label', `${t.title}: ${f.part}`);
      if (f.fingering) b.title = 'With fingering';
      b.onclick = () => pickTune(`${t.title} - ${f.part}`, f.id);
      return b;
    }));
    row.append(title, parts);
    return row;
  }));
  if (book?.length && !rows.length) bookMsg('No tunes match.');
  else if (book?.length) bookMsg('');
}
async function pickTune(name, id) {
  if (bookBusy) return;
  const song = state.song;
  if (song && scoreCfg() && !confirm(scoreId() ? `Use “${name}” for the chords of this song? Your notes and where the bars are stay.` : `Replace this song’s sheet music with “${name}”? Its sync points are kept.`)) return;
  bookBusy = true;
  bookMsg(`Getting ${name}…`);
  try {
    const blob = await drive.downloadFile(id);
    if (state.song !== song) return;
    if (bookOpen) closeBook();
    await attachScore(new File([blob], `${name}.musicxml`), id); // (its first bytes tell an .mxl)
  } catch (e) {
    console.error('Songbook failed:', e);
    bookMsg(`Couldn’t get ${name}: ${e.message}`, !drive.isConnected());
  } finally {
    bookBusy = false;
  }
}

// The notes go first, the chords stay; the empty sheet that leaves can go too.
const onlyNotes = () => { const cfg = scoreCfg(); return !!(scoreId() && cfg.stem !== null && cfg.chart?.sync?.length > 1 && sheets.sheetsOf(state.song).length === 1); };
async function removeScore() {
  const song = state.song;
  const cfg = scoreCfg(), id = scoreId();
  if (!cfg) return;
  if (id) {
    const keep = onlyNotes(), name = sheets.sheetName(cfg, id);
    if (!confirm(cfg.stem === null ? 'Remove the chords from this song? Where the bars are is remembered for the next sheet music you add.'
      : `Delete the notes of the ${name}? What was written down and corrected is lost.${keep ? ' The chords stay.' : ''}`)) return;
    if (cfg.stem !== null) await db.setSheetDraft(song.id, cfg.stem, null);
    if (keep) {
      const chart = { ...cfg.chart, sync: truePoints(cfg.chart.sync, cfg.sync) };
      delete chart.fresh;
      song.settings = sheets.patched(song.settings, id, { stem: null });
      await useChords(song, chart);
    } else {
      if (cfg.driveFileId && drive.isConnected()) drive.deleteFile(cfg.driveFileId);
      const bars = sheets.keptSync(song);
      song.settings = { ...sheets.without(song.settings, id), bars };
      await db.updateSongSettings(song.id, { sheet: null, sheets: song.settings.sheets, bars });
    }
    localStorage.removeItem(viewKey());
    schedulePush();
    await loadScore(song);
    return;
  }
  if (!confirm(`Remove “${cfg.name}” from this song?${cfg.sync?.length ? ' Where the bars are is remembered for the next sheet music you add.' : ''}`)) return;
  const bars = cfg.sync?.length ? cfg.sync : song.settings.bars || null;
  clearTimeout(scorePersistTimer);
  keepSync = null;
  if (cfg.driveFileId && drive.isConnected()) drive.deleteFile(cfg.driveFileId);
  await db.setScoreBlob(song.id, null);
  await db.updateSongSettings(song.id, { score: null, bars });
  song.scoreBlob = null;
  song.settings = { ...song.settings, score: null, bars };
  schedulePush();
  await loadScore(song);
}

// After a sync: pick up sheet music or sync points changed on another device.
async function refreshScoreFromDb() {
  const song = state.song;
  if (!song) return;
  const fresh = await db.getSong(song.id);
  if (!fresh || state.song !== song) return;
  const seen = (x) => { const id = sheets.shownId(x), cfg = sheets.cfgOf(x, id); return cfg && [id, sheets.driveIdOf(cfg), cfg.savedAt || 0]; };
  const all = (x) => JSON.stringify([x.settings?.score || null, x.settings?.sheet || null, x.settings?.sheets || []]);
  if (all(song) === all(fresh)) return;
  const a = seen(song), b = seen(fresh);
  const other = !a !== !b || (a && (a[0] !== b[0] || a[2] !== b[2] || (a[1] !== b[1] && !(!a[1] && b[1])))); // (not just our own upload finishing)
  const { score = null, sheet = null, sheets: list } = fresh.settings || {};
  if (state.scoreSync && other) return; // (busy lining it up: later)
  song.settings = { ...song.settings, score, sheet, ...(list ? { sheets: list } : {}) };
  song.sheetFiles = fresh.sheetFiles;
  if (other) {
    song.scoreBlob = fresh.scoreBlob || null;
    song.scoreAt = fresh.scoreAt || null;
    loadScore(song);
  } else if (!state.scoreSync) {
    rebuildScoreMap();
    syncScoreUI();
  }
}

// ⏮ / Home: the song, and the sheet music, back to the start. Playing, it counts in
// there again (if that's on).
function goToStart() {
  if (!state.engine) return;
  grader.interrupt('the playhead moved'); // (a recording ends here, and stops)
  jumpTo(0);
  if (state.playing && countInWanted()) { cancelCountIn(); startCountIn(0); }
  if (state.score && !state.score.map && scoreView?.ready && !state.scoreSync) { // (not lined up: nothing to follow)
    showChorus(0);
    scoreView.showStart();
  }
}

// ---------- library ----------
async function importFiles(files) {
  ensureAudio();
  // Group lalal.ai stems that share a base name into one multi-track song.
  const groups = new Map();
  for (const file of files) {
    const { base, stem } = parseLalalai(file.name);
    const key = stem ? `g:${base}` : `s:${file.name}`;
    if (!groups.has(key)) groups.set(key, { base, files: [] });
    groups.get(key).files.push({ file, stem });
  }
  let count = 0;
  for (const { base, files: gf } of groups.values()) {
    try {
      if (gf.length > 1) {
        gf.sort((a, b) => stemRank(a.stem) - stemRank(b.stem));
        const tracks = [];
        let dur = 0;
        for (const { file, stem } of gf) {
          const buf = await decodeBlob(file);
          dur = Math.max(dur, buf.duration);
          tracks.push({ id: db.uid(), name: prettyStem(stem), stem, filename: file.name, blob: file, driveFileId: null, volume: 1 });
        }
        await db.addSong({ name: base, duration: dur, tracks, driveBase: base });
        count++;
      } else {
        const { file, stem } = gf[0];
        const buf = await decodeBlob(file);
        const name = stem ? base : file.name.replace(/\.[^.]+$/, '');
        await db.addSong({ name, blob: file, duration: buf.duration });
        count++;
      }
    } catch (e) {
      console.error(e);
      toast(`Could not read ${base}`);
    }
  }
  await renderSongList();
  toast(count ? (count === 1 ? 'Project added' : `${count} projects added`) : 'Nothing added');
  // Upload the new songs (single-track and stems) to Drive and sync.
  if (drive.isConnected() && count) {
    updateSyncStatus('Uploading to Drive…');
    syncNow({ quiet: true });
  }
}

// ---------- sync (Google Drive) ----------
// Each project is a folder in Drive with its own project.json (projects.js). The
// manifest beside them holds the EQ presets, and the settings of songs that have
// no project.json.
async function buildManifest() {
  return { version: 3, updatedAt: Date.now(), entries: await projects.manifestEntries(), eqPresets: state.eqPresets };
}

async function applyManifest(manifest) {
  // EQ presets: the newer list (by its own updatedAt) wins
  const rp = manifest?.eqPresets;
  if (rp && Array.isArray(rp.items) && (rp.updatedAt || 0) > (state.eqPresets.updatedAt || 0)) {
    storeEqPresets(rp);
    renderEqPresets();
  }
  await projects.applyEntries(manifest?.entries);
}

let syncing = false;
let lastSyncAt = 0;
let editToastPending = false; // show the top-center toast only for your own edits

let syncToastTimer;
function showSyncToast(text, done) {
  let t = document.getElementById('syncToast');
  if (!t) { t = el('<div id="syncToast" class="synctoast"></div>'); document.body.appendChild(t); }
  t.innerHTML = done ? `✓ ${text}` : `<span class="spin">⟳</span> ${text}`;
  t.classList.toggle('done', !!done);
  t.classList.add('show');
  clearTimeout(syncToastTimer);
  if (done) syncToastTimer = setTimeout(() => t.classList.remove('show'), 1400);
}

async function syncNow({ quiet = false } = {}) { // → whether it went well
  if (!drive.isConnected() || syncing) return false;
  syncing = true;
  outOfSpace = false;
  lastSyncAt = Date.now();
  const say = (more, part = 0) => { // where it is (saving an edit just says so)
    if (!quiet) updateSyncStatus(more, true);
    start = { phase: 'busy', more, part };
    showStart();
    clearTimeout(slow);
    slow = setTimeout(() => { start.more = 'Still waiting for Google Drive. The connection may be slow.'; showStart(); if (!quiet) updateSyncStatus('Waiting for Drive…', true); }, 12000);
  };
  let slow, shown = Date.now();
  const first = !songCount;
  $('#syncNow').disabled = true;
  say('Checking Google Drive…');
  try {
    await uploadPending((name) => say(`Uploading ${name}…`)); // push any local-only songs up first
    const lib = await projects.readDrive(state.song?.id, (n, of, name) => {
      say(`Reading ${n} of ${of}: ${name}`, n / of);
      if (first && Date.now() - shown > 1000) { shown = Date.now(); renderSongList(); } // (those already here can be opened)
    }); // what the Drive folder holds
    if (lib.lost) await uploadPending((name) => say(`Uploading ${name}…`)); // (sheet music that was binned there)
    await refreshMarkersFromDb();
    say('Bringing everything in line…', 1);
    const remote = await drive.readManifest();
    if (remote) await applyManifest(remote); // loops/settings of songs without a project.json
    await projects.saveProjects();
    await drive.writeManifest(await buildManifest());
    folderPlan = await projects.planFolders(lib);
    start = { phase: 'ok' };
    await renderSongList();
    refreshScoreFromDb();
    autoOpenLast(); // a freshly-synced song may be the last one you had open
    lastSyncAt = Date.now();
    updateSyncStatus('Synced ' + new Date().toLocaleTimeString());
    if (editToastPending) { showSyncToast('Saved to Drive', true); editToastPending = false; }
    updateQuotaStatus(); // show free space when we have it
    return true;
  } catch (e) {
    console.error('Sync failed:', e);
    start = { phase: 'error', more: navigator.onLine === false ? 'This device is offline.' : outOfSpace ? 'It is full: free up some space.' : 'Something went wrong on the way.' };
    updateSyncUi(); // if the token expired, show Connect again
    if (outOfSpace) {
      updateSyncStatus('Google Drive is full — free up space');
      toast('Upload stopped: your Google Drive is out of space');
      if (editToastPending) { showSyncToast('Drive is full', true); editToastPending = false; }
    } else {
      updateSyncStatus(drive.isConnected() ? 'Sync error' : 'Session expired — click Connect');
      if (editToastPending) { showSyncToast('Save failed', true); editToastPending = false; }
    }
  } finally {
    clearTimeout(slow);
    syncing = false;
    $('#syncNow').disabled = false;
    renderSongList();
    refreshMarkersFromDb();
  }
}

// Upload what isn't in Drive yet. A Drive out-of-space error aborts the run and is surfaced.
let outOfSpace = false;
async function uploadPending(onFile) {
  try {
    await projects.uploadPending((songId, sheetId, driveFileId) => {
      if (state.song?.id === songId) state.song.settings = sheets.patched(state.song.settings, sheetId, { driveFileId });
    }, onFile);
  } catch (e) {
    if (drive.isQuotaError(e)) outOfSpace = true;
    throw e;
  }
}

function fmtBytes(n) {
  if (!n && n !== 0) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}
// Report free Drive space in the sync status (best-effort).
async function updateQuotaStatus() {
  try {
    const info = await drive.about();
    const q = info?.storageQuota;
    if (q && q.limit) {
      const free = Math.max(0, Number(q.limit) - Number(q.usage || 0));
      updateSyncStatus(`Synced ${new Date(lastSyncAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${fmtBytes(free)} free on Drive`);
    }
  } catch { /* ignore */ }
}

let pushTimer;
function schedulePush() {
  if (!drive.isConnected()) { updateSyncUi(); return; } // (says so over the project)
  editToastPending = true;
  updateSyncStatus('Saving…'); // status-line feedback
  showSyncToast('Saving…', false); // top-center toast so you notice
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => syncNow({ quiet: true }), 1200);
}

// Download the audio blob from Drive on demand and cache it locally.
async function ensureBlob(song, stale) {
  if (song.blob) return song.blob;
  if (song.driveFileId && drive.isConnected()) {
    const blob = await fetchAudio(song.driveFileId, song.name, stale);
    await db.setSongBlob(song.id, blob);
    return blob;
  }
  return null;
}

// Get a stem's audio blob. Multi-track stems are stored locally (not yet synced
// to Drive); the legacy single-track blob lives on the song and may need a fetch.
async function ensureTrackBlob(song, track, stale) {
  if (track.blob) return track.blob;
  if (track.id === 'main' && !song.tracks) return await ensureBlob(song, stale);
  if (track.driveFileId && drive.isConnected()) {
    const blob = await fetchAudio(track.driveFileId, [song.name, track.name].filter(Boolean).join(' · '), stale);
    await db.setTrackBlob(song.id, track.id, blob);
    return blob;
  }
  return null;
}

function updateSyncStatus(text, busy = false) {
  const el2 = $('#syncStatus');
  if (!el2) return;
  el2.textContent = text;
  el2.classList.toggle('busy', busy);
}

// The start screen (no project open): what is going on, and what you can do.
let start = { phase: 'off' }; // off (not connected), busy, ok, error; more: a line about it; part: how far, 0..1
let songCount = null; // (not known yet)
function showStart() {
  if (songCount === null) return; // ("Opening…")
  const { phase, more = '', part = 0 } = start, n = songCount, have = n === 1 ? '1 project' : `${n} projects`;
  const signIn = !!drive.getClientId() && !drive.isConnected();
  const [head, text, button, go] =
    phase === 'busy' ? [n ? have : 'Getting your projects from Google Drive', more, n && 'Open projects', openLibrary]
    : phase === 'ok' ? (n ? [have, 'Up to date with Google Drive. Pick one to start.', 'Open projects', openLibrary]
      : ['No projects yet', 'Add a recording under Projects, or put a folder with audio in “Slowdowner” in your Google Drive.', 'Open projects', openLibrary])
    : signIn ? ['Not connected to Google Drive', n ? `Connect to get what changed on your other devices. ${n === 1 ? 'The project' : `The ${have}`} on this device can be opened without it.` : 'Connect to see your projects here.', 'Connect', connectDrive]
    : phase === 'error' ? ['Couldn’t reach Google Drive', `${more}${n ? ' Projects already on this device still open.' : ''}`, 'Try again', () => syncNow()]
    : [n ? have : 'No projects yet', 'Set up Google Drive below to share projects between your devices.', 'Open projects', openLibrary];
  $('#startHead').textContent = head;
  $('#startMore').textContent = text;
  $('#startSpin').classList.toggle('hidden', phase !== 'busy');
  $('#startBtn').classList.toggle('hidden', !button);
  $('#startBtn').textContent = button || '';
  $('#startBtn').onclick = () => go();
  $('#startBar').classList.toggle('hidden', phase !== 'busy' || !part);
  $('#startBar i').style.width = `${Math.round(part * 100)}%`;
}

// Download a file, saying how far it is over the waveform and beside Sync.
async function fetchAudio(id, name, stale = () => false) {
  const mb = (n) => (n / 1048576).toFixed(1);
  let last = 0;
  updateSyncStatus(`Downloading “${name}”…`, true);
  const blob = await drive.downloadFile(id, (got, total) => {
    if (stale() || (performance.now() - last < 150 && got !== total)) return;
    last = performance.now();
    showWaveLoading(`Downloading “${name}”… ${total ? `${mb(got)} of ${mb(total)}` : mb(got)} MB`);
  });
  updateSyncStatus('Connected');
  return blob;
}
function updateSyncUi() {
  const connected = drive.isConnected();
  $('#connectDrive')?.classList.toggle('hidden', connected);
  $('#offNote')?.classList.toggle('hidden', connected || !drive.getClientId());
  $('#syncNow')?.classList.toggle('hidden', !connected);
  $('#disconnectDrive')?.classList.toggle('hidden', !connected);
  $('#syncSetup')?.classList.toggle('hidden', connected || !!drive.getClientId());
  updateSyncStatus(connected ? 'Connected' : 'Not connected');
  if (!connected && start.phase !== 'error') start = { phase: 'off' };
  showStart();
}

async function connectDrive() {
  if (!drive.getClientId()) { toast('Paste your Google Client ID first'); return; }
  updateSyncStatus('Signing in…', true);
  try {
    await drive.connect();
    updateSyncUi();
    await syncNow();
  } catch (e) {
    console.error(e);
    updateSyncStatus('Sign-in failed');
    toast('Google sign-in failed: ' + e.message);
  }
}
// Library drawer: slides in from the right; the search box gets focus on open.
function openLibrary() {
  state.libraryOpen = true;
  const drawer = $('#libDrawer');
  drawer.inert = false;
  drawer.classList.add('open');
  $('#libBackdrop').classList.add('open');
  const search = $('#librarySearch');
  search.focus({ preventScroll: true }); // synchronous, so phones raise the keyboard
  search.select();
  renderSongList();
}
function closeLibrary() {
  state.libraryOpen = false;
  const drawer = $('#libDrawer');
  drawer.classList.remove('open');
  $('#libBackdrop').classList.remove('open');
  if (drawer.contains(document.activeElement)) document.activeElement.blur();
  drawer.inert = true;
}
const isPinned = (s) => !!(s.settings?.pinned ?? s.settings?.favorite); // (favorite: a star, before there were pins)
// The list looks and works like Practice Tracker's: by name, the pinned ones on top.
const ICON_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3.5h8l-1 6.5 3 3.5H6L9 10z" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M12 13.5v7" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
const ICON_BIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4.5h4V7M7 7l.8 12.5h8.4L17 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
async function renderSongList() {
  const list = $('#songlist');
  const all = await db.getSongs();
  songCount = all.length;
  showStart();
  const count = $('#libCount');
  if (count) count.textContent = all.length ? `(${all.length})` : '';
  const squash = (t) => plain(t).replace(/ /g, ''), q = squash(state.librarySearch);
  const songs = all.filter((s) => squash(s.name).includes(q))
    .sort((a, b) => isPinned(b) - isPinned(a) || plain(a.name).localeCompare(plain(b.name)));
  const at = list.scrollTop;
  list.innerHTML = '';
  syncFolderNote();
  if (!songs.length) {
    list.append(el('<div class="muted" style="font-size:14px;padding:12px 8px"></div>'));
    list.firstChild.textContent = all.length ? `No project has “${state.librarySearch.trim()}” in its name.` : start.phase === 'busy' ? 'Getting your projects from Google Drive…' : 'No projects yet.';
    return;
  }
  songs.forEach((s, i) => {
    const pinned = isPinned(s), n = s.tracks?.length || 0;
    const away = s.tracks?.length ? s.tracks.some((t) => t.driveFileId && !t.blob) : s.driveFileId && !s.blob;
    const row = el(`
      <div class="song ${state.song?.id === s.id ? 'active' : ''} ${pinned && songs[i + 1] && !isPinned(songs[i + 1]) ? 'last' : ''}">
        <button class="song-open"><b>${escapeHtml(s.name)}</b><span>${n > 1 ? `${n} tracks · ` : ''}${s.duration ? fmt(s.duration) : ''}${away ? ' <i title="In Drive, not downloaded yet">☁︎</i>' : ''}</span></button>
        <button class="song-del" title="Delete" aria-label="Delete ${escapeHtml(s.name)}">${ICON_BIN}</button>
        <button class="song-pin" title="${pinned ? 'Unpin' : 'Pin to the top'}" aria-label="Pin ${escapeHtml(s.name)} to the top" aria-pressed="${pinned}">${ICON_PIN}</button>
      </div>`);
    row.querySelector('.song-open').onclick = () => { // load (no play), close the drawer, and reset the filter for next time
      loadSong(s);
      closeLibrary();
      state.librarySearch = '';
      $('#librarySearch').value = '';
    };
    row.querySelector('.song-pin').onclick = async () => {
      await db.updateSongSettings(s.id, { pinned: !pinned, favorite: undefined }); // syncs with the project's other settings
      if (state.song?.id === s.id) state.song.settings = { ...state.song.settings, pinned: !pinned, favorite: undefined };
      renderSongList();
      schedulePush();
    };
    row.querySelector('.song-del').onclick = () => deleteProject(s);
    list.appendChild(row);
  });
  list.scrollTop = at;
}

async function deleteProject(s) {
  const inDrive = s.folderId || s.driveFileId || s.tracks?.some((t) => t.driveFileId);
  if (inDrive && !drive.isConnected()) { toast('Connect Google Drive first: the project is there too'); return; }
  const what = s.folderId ? 'Its folder goes to the bin in your Google Drive, where you can get it back for 30 days.'
    : inDrive ? 'Its files go to the bin in your Google Drive, where you can get them back for 30 days.' : 'It is only on this device, so it can’t be brought back.';
  if (!confirm(`Delete “${s.name}”?\n\n${what}`)) return;
  try {
    if (s.folderId) await drive.trash(s.folderId);
    else for (const id of [s.driveFileId, ...(s.tracks || []).map((t) => t.driveFileId), s.settings?.score?.driveFileId, ...sheets.sheetsOf(s).map((x) => x.driveFileId)]) if (id) await drive.trash(id);
  } catch (e) {
    console.error('Delete failed:', e);
    toast(/^Drive 403/.test(e.message) ? 'Slowdowner may not delete this one: it was put there by hand. Delete it in Google Drive.' : `Not deleted: ${e.message}`);
    return;
  }
  await db.deleteSong(s.id);
  if (state.song?.id === s.id) { stopPlayback(); state.song = null; $('#player').classList.add('hidden'); }
  renderSongList();
  schedulePush();
}

// ---------- loose songs into project folders ----------
let folderPlan = null; // after a sync: which songs still lie loose in Drive
let foldersOpen = false, foldersBusy = false;
let moveNo = false; // Drive refused a move with the everyday sign-in
function syncFolderNote() {
  const n = folderPlan?.projects.length || 0;
  $('#folderNote').classList.toggle('hidden', !n);
  $('#folderNoteText').textContent = `${n} ${n === 1 ? 'song isn’t' : 'songs aren’t'} in a project folder yet.`;
}
function closeFolders() {
  if (foldersBusy) return;
  foldersOpen = false;
  $('#foldersPanel').classList.add('hidden');
  $('#foldersBackdrop').classList.remove('open');
}
function openFolders() {
  if (!folderPlan?.projects.length) return;
  closeLibrary();
  foldersOpen = true;
  const { projects: P, leftover } = folderPlan, ask = moveNo || projects.mustAsk(folderPlan);
  if (ask) drive.loadGis().catch(() => {}); // (ready by the time the button is pressed: its window needs the click)
  $('#foldersPanel').classList.remove('hidden');
  $('#foldersBackdrop').classList.add('open');
  $('#foldersMsg').textContent = `In your Slowdowner folder in Google Drive, each song gets a folder of its own. Its files are moved in, with its markers, loops and settings. Nothing is copied or deleted.${ask ? ' Some files weren’t put there by Slowdowner, so Google will ask you to allow the move.' : ''} Before you start, open the new Slowdowner once on your other devices.`;
  const list = $('#foldersList');
  list.replaceChildren(...P.map((p) => {
    const box = el('<div class="booktune"><b></b><div class="muted folderfiles"></div></div>');
    box.querySelector('b').textContent = p.name;
    box.querySelector('.folderfiles').append(...p.files.map((f) => { const d = document.createElement('div'); d.textContent = f.name; return d; }));
    return box;
  }));
  if (leftover.length) {
    const box = el('<div class="booktune"><b>Left where they are</b><div class="muted folderfiles"></div></div>');
    box.querySelector('.folderfiles').textContent = `No song uses these: ${leftover.map((f) => f.name).join(', ')}`;
    list.append(box);
  }
  $('#foldersGo').textContent = `Make ${P.length} ${P.length === 1 ? 'folder' : 'folders'}`;
  $('#foldersGo').disabled = false;
}
async function runFolders() {
  if (foldersBusy || syncing || !folderPlan) { if (syncing) toast('Still syncing, try again in a moment'); return; }
  if (!drive.isConnected()) { toast('Connect Google Drive first'); return; }
  foldersBusy = true;
  $('#foldersGo').disabled = true;
  const say = (t) => { $('#foldersMsg').textContent = t; };
  let error = null;
  try {
    let token = null;
    if (moveNo || projects.mustAsk(folderPlan)) { say('Waiting for Google…'); token = await drive.askToMove(); }
    say('Getting the latest from your other devices…');
    if (!(await syncNow({ quiet: true }))) throw new Error('couldn’t sync');
    const plan = folderPlan;
    syncing = true; // (no sync while files are on the move)
    await projects.makeFolders(plan, token, (n, name) => say(`${n + 1} of ${plan.projects.length}: ${name}`));
  } catch (e) { console.error('Making folders failed:', e); error = e; if (/^Drive 403/.test(e.message)) moveNo = true; }
  foldersBusy = syncing = false;
  await syncNow({ quiet: true });
  if (state.song) { const s = await db.getSong(state.song.id); if (s) { state.song.folderId = s.folderId; state.song.name = s.name; } }
  if (error) {
    say(`Stopped: ${error.message}. What was moved is fine. Press the button to go on with the rest.`);
    $('#foldersGo').disabled = !folderPlan?.projects.length;
    if (folderPlan?.projects.length) $('#foldersGo').textContent = `Go on with ${folderPlan.projects.length}`;
  } else { moveNo = false; closeFolders(); toast('Every song has its project folder now'); }
}

// Open the song that was last loaded (on startup / after the first sync), unless
// the user has already opened something.
async function autoOpenLast() {
  if (state.song) return;
  let id;
  try { id = localStorage.getItem('lastSongId'); } catch {}
  if (!id) return;
  const song = await db.getSong(id);
  if (song && !state.song) loadSong(song);
}

// ---------- persistence ----------
let persistTimer;
function persistSettings() {
  if (!state.song) return;
  clearTimeout(persistTimer);
  const { song: { id }, speed, pitch } = state; // (another project may be open by then)
  persistTimer = setTimeout(() => {
    db.updateSongSettings(id, { speed, pitch }).then(schedulePush);
  }, 300);
}

// ---------- media session ----------
// Headset buttons and lock-screen controls go through the Media Session. On
// Android, Chrome only routes them to a page that is playing an <audio>/<video>
// element (Web Audio alone doesn't count), so a silent looping <audio> plays
// alongside our playback to own the session.
let sessionAudio = null;
function silentWavUrl(secs = 10, sr = 8000) {
  // 8-bit mono PCM; 128 = silence. 10 s because Chrome ignores very short media.
  const n = secs * sr, b = new ArrayBuffer(44 + n), v = new DataView(b);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); v.setUint32(4, 36 + n, true); ws(8, 'WAVE'); ws(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  ws(36, 'data'); v.setUint32(40, n, true);
  new Uint8Array(b, 44).fill(128);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function sessionAudioPlay() {
  if (!('mediaSession' in navigator)) return;
  if (!sessionAudio) {
    sessionAudio = new Audio(silentWavUrl());
    sessionAudio.loop = true;
    // Paused from outside (a call, another app taking the audio, the system):
    // pause our playback too. Our own pauses happen after state.playing = false.
    // (the event comes a little late: ignore it if playback has started again since)
    sessionAudio.addEventListener('pause', () => { if (state.playing && sessionAudio.paused) pausePlayback(); });
  }
  sessionAudio.play().catch(() => {});
}
function sessionAudioPause() {
  try { sessionAudio?.pause(); } catch {}
}

function setMediaMetadata(song) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: song.name, artist: 'Slowdowner' });
  const h = navigator.mediaSession;
  const set = (action, fn) => { try { h.setActionHandler(action, fn); } catch {} }; // unsupported actions throw
  set('play', () => { if (!state.playing) togglePlay(); });
  set('pause', () => { if (state.playing) pausePlayback(); });
  set('stop', () => { if (state.playing) pausePlayback(); });
  set('seekbackward', () => nudge(-5));
  set('seekforward', () => nudge(5));
  // no tracks to skip: next/previous jump between markers (or slide the marker loop)
  set('nexttrack', () => markerNav(1));
  set('previoustrack', () => markerNav(-1));
}

// ---------- ui helpers ----------
function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ---------- wiring ----------
function wireShell() {
  wave = new Waveform($('#wave'), {
    onSeek: (t) => jumpTo(t),
  });

  // sync (Google Drive)
  const clientIdInput = $('#clientId');
  clientIdInput.value = drive.getClientId();
  $('#saveClientId').onclick = () => {
    drive.setClientId(clientIdInput.value);
    updateSyncUi();
    toast(drive.getClientId() ? 'Client ID saved — now Connect' : 'Client ID cleared');
  };
  $('#connectDrive').onclick = $('#offConnect').onclick = () => connectDrive();
  $('#syncNow').onclick = () => syncNow();
  $('#disconnectDrive').onclick = () => { drive.disconnect(); updateSyncUi(); toast('Disconnected'); };
  updateSyncUi();
  if (drive.isConnected()) {
    // Remembered token still valid — sync, no popup.
    syncNow();
  }
  // If the token has expired, we do NOT auto-prompt (that would pop a window on
  // every load); the Connect button is shown for a one-click reconnect.

  // Auto-pull when you return to this tab/device, so edits made on another
  // device show up without tapping "Sync now" (throttled to avoid churn).
  const maybeAutoSync = () => {
    if (!drive.isConnected()) updateSyncUi(); // (signed out meanwhile)
    if (document.visibilityState === 'visible' && drive.isConnected() && Date.now() - lastSyncAt > 8000) {
      syncNow();
    }
  };
  document.addEventListener('visibilitychange', maybeAutoSync);
  // count-in: off screen the engine loops on its own again (and back on screen, the app does)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { grader.interrupt('the app went to the background'); skipCountIn(); }
    applyEngineParams();
  });
  const showCountIn = () => { $('#countIn').classList.toggle('on', countInOn); $('#countIn').setAttribute('aria-pressed', String(countInOn)); };
  showCountIn();
  $('#countIn').onclick = () => {
    countInOn = !countInOn;
    localStorage.setItem('countInOn', countInOn ? '1' : '0');
    showCountIn();
    if (!countInOn) skipCountIn();
    applyEngineParams();
  };
  window.addEventListener('focus', maybeAutoSync);

  // The OS releases the screen wake lock when the tab is hidden; re-acquire it
  // when we come back if a track is still playing.
  document.addEventListener('visibilitychange', () => {
    syncEngineToVisibility();
    if (document.visibilityState === 'visible' && state.playing) acquireWakeLock();
  });

  document.querySelectorAll('[data-open-library]').forEach((b) => (b.onclick = () => openLibrary()));
  $('#libraryClose').onclick = () => closeLibrary();
  $('#libBackdrop').onclick = () => closeLibrary();
  $('#librarySearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); }); // (puts the phone's keyboard away)
  $('#librarySearch').addEventListener('input', (e) => { state.librarySearch = e.target.value; renderSongList(); });

  const fileInput = $('#fileInput');
  fileInput.addEventListener('change', () => { if (fileInput.files.length) importFiles([...fileInput.files]); fileInput.value = ''; });

  const dz = $('#dropzone');
  ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('audio') || /\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(f.name));
    if (files.length) importFiles(files);
  });

  $('#playBtn').onclick = () => togglePlay();
  $('#toStart').onclick = () => goToStart();
  $('#rewind').onclick = () => nudge(-1); // back 1s; keeps playing if it was playing
  $('#zoomIn').onclick = () => { wave.zoomBy(2); updateZoomReadout(); };
  $('#zoomOut').onclick = () => { wave.zoomBy(0.5); updateZoomReadout(); };
  $('#zoomFit').onclick = () => { wave.fit(); updateZoomReadout(); };
  $('#zoomMarkers').onclick = () => {
    if (state.markers.length < 2) return;
    wave.frameRange(state.markers[0], state.markers[state.markers.length - 1]);
    updateZoomReadout();
  };
  $('#loopToggle').onclick = () => toggleLoop();

  // sheet music
  $('#scoreExport').onclick = exportSheet;
  const scoreFile = $('#scoreFile');
  scoreFile.addEventListener('change', () => { if (scoreFile.files[0]) attachScore(scoreFile.files[0]); scoreFile.value = ''; });
  $('#scoreRemove').onclick = () => removeScore();
  for (const b of document.querySelectorAll('#viewSeg [data-view]')) b.onclick = () => showView(b.dataset.view);
  $('#scoreBook').onclick = () => openBook();
  $('#transcribeStem').onchange = () => syncTranscribe();
  $('#transcribeGo').onclick = () => openTranscriber();
  $('#bookClose').onclick = $('#bookBackdrop').onclick = () => closeBook();
  $('#bookSearch').oninput = () => renderBook();
  $('#folderNoteBtn').onclick = () => openFolders();
  $('#foldersClose').onclick = $('#foldersBackdrop').onclick = () => closeFolders();
  $('#foldersGo').onclick = () => runFolders();
  $('#bookConnect').onclick = async () => { await connectDrive(); if (bookOpen && drive.isConnected()) openBook(); };
  $('#scoreSyncBtn').onclick = () => toggleScoreSync();
  $('#scoreForm').onchange = (e) => setScoreForm(e.target.checked);
  $('#scoreDeg').onchange = (e) => {
    showDegrees = e.target.checked;
    localStorage.setItem('scoreDegrees', showDegrees ? '1' : '0');
    applyDegrees();
  };
  document.querySelectorAll('[data-bpl]').forEach((b) => (b.onclick = () => setScoreLayout(barsKey(), b.dataset.bpl)));
  document.querySelectorAll('[data-ssize]').forEach((b) => (b.onclick = () => setScoreLayout('scoreSize', b.dataset.ssize)));
  $('#scoreSet').onclick = () => scoreSetBar();
  $('#scoreUnpin').onclick = () => scoreUnpin();
  $('#scoreClear').onclick = () => scoreClear();

  $('#addMarker').onclick = () => addMarker();
  $('#prevMarker').onclick = () => markerNav(-1);
  $('#nextMarker').onclick = () => markerNav(1);
  $('#deleteCurrentMarker').onclick = () => deleteCurrentMarker();
  $('#markersOpen').onclick = () => toggleMarkersPanel(true);
  $('#markersClose').onclick = $('#markersBackdrop').onclick = () => toggleMarkersPanel(false);
  $('#everyCustom').addEventListener('focus', (e) => e.target.select());
  $('#everyCustom').addEventListener('input', syncEveryBars);
  $('#everyCustom').addEventListener('change', (e) => { e.target.value = String(everyCount()); syncEveryBars(); });
  $('#everyCustom').addEventListener('keydown', (e) => { if (e.key === 'Enter') addEveryBars(); });
  $('#everyUp').onclick = () => { $('#everyCustom').value = String(Math.min(64, everyCount() + 1)); syncEveryBars(); };
  $('#everyDown').onclick = () => { $('#everyCustom').value = String(Math.max(1, everyCount() - 1)); syncEveryBars(); };
  $('#everyAdd').onclick = addEveryBars;
  $('#everyUndo').onclick = undoEveryBars;
  $('#markerSelectAll').onchange = (e) => toggleSelectAllMarkers(e.target.checked);
  $('#deleteSelectedMarkers').onclick = () => deleteSelectedMarkers();


  document.querySelectorAll('#spanSeg [data-span]').forEach((b) => (b.onclick = () => {
    state.spanCustomOpen = false;
    setSpan(Number(b.dataset.span));
  }));
  $('#spanUp').onclick = () => setSpan(state.span + 1);
  $('#spanDown').onclick = () => setSpan(state.span - 1);
  $('#spanCustom').addEventListener('focus', (e) => { state.spanCustomOpen = true; updateSpanSelect(); e.target.select(); });
  $('#spanCustom').addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10);
    if (v >= 1) setSpan(v);
  });
  $('#spanCustom').addEventListener('change', (e) => { e.target.value = String(state.span); }); // show the clamped value
  $('#spanCustom').addEventListener('blur', () => { state.spanCustomOpen = false; updateSpanSelect(); }); // 1-6 get their button back

  wireSegLine('speed', () => Math.round(state.speed * 100), setSpeed);

  document.querySelectorAll('[data-pitchstep]').forEach((b) => (b.onclick = () => setPitch(state.pitch + Number(b.dataset.pitchstep))));
  wireSegField('pitch', () => state.pitch, setPitch, syncPitchLine);
  $('#pitchReset').onclick = () => setPitch(0);

  $('#trackMix .trackmix-head').onclick = () => {
    tracksOpen = !tracksOpen;
    try { localStorage.setItem('tracksOpen', tracksOpen ? '1' : '0'); } catch {}
    syncTrackHead();
  };
  initEqUI();
  grader.init();
  syncTrackHead();


  window.addEventListener('keydown', (e) => {
    if (state.libraryOpen) { if (e.key === 'Escape') closeLibrary(); return; } // no player shortcuts behind the drawer
    if (foldersOpen) { if (e.key === 'Escape') closeFolders(); return; }
    if (bookOpen) { if (e.key === 'Escape') closeBook(); return; } // no player shortcuts behind the songbook
    if (state.markersExpanded && e.key === 'Escape') { toggleMarkersPanel(false); return; }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (loadingSong) return;
    else if (e.code === 'ArrowLeft') nudge(e.shiftKey ? -1 : -5);
    else if (e.code === 'ArrowRight') nudge(e.shiftKey ? 1 : 5);
    else if (e.key.toLowerCase() === 'l') toggleLoop();
    else if (e.key.toLowerCase() === 'm') addMarker();
    else if (e.key === ',') markerNav(-1);
    else if (e.key === '.') markerNav(1);
    else if (e.key.toLowerCase() === 'b' && state.scoreSync) scoreSetBar();
    else if (e.code === 'Home') goToStart();
  });

  // PWA install
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    const btn = $('#installBtn');
    btn.classList.remove('hidden');
    btn.onclick = async () => { btn.classList.add('hidden'); e.prompt(); };
  });
}

// ---------- boot ----------
render();
initDiag({
  getCtx: () => state.audioCtx,
  getPosition: () => (state.engine ? state.engine.getPosition() : null),
  isPlaying: () => state.playing,
  getInfo: () => ({ song: state.song?.name, stems: state.tracks.length, speed: state.speed, pitch: state.pitch, eq: state.eq?.on }),
  toast,
});
renderSongList().then(autoOpenLast);

// Actively pull new versions: check for a waiting/updated service worker on
// load, tell it to activate, and reload once it takes over. Combined with the
// no-cache headers on index.html/sw.js, this makes deploys show up on a normal
// refresh instead of getting stuck on an old cached build.
if ('serviceWorker' in navigator) {
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.ready.then((reg) => {
    const promote = (sw) => sw && sw.state === 'installed' && navigator.serviceWorker.controller && sw.postMessage?.({ type: 'SKIP_WAITING' });
    if (reg.waiting) promote(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const sw = reg.installing;
      sw?.addEventListener('statechange', () => promote(sw));
    });
    reg.update().catch(() => {});
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000); // hourly
  }).catch(() => {});
}

// Dev-only test harness (stripped from production build).
if (import.meta.env.DEV) {
  window.__app = {
    state,
    setSpeed,
    setPitch,
    togglePlay,
    toggleLoop,
    loadSong,
    importFiles,
    attachScore,
    buildManifest,
    applyManifest,
    db,
    getScoreView: () => scoreView,
    grid: { parseScore, readGrid, drawGrid },
    async loadDemo() {
      return this.loadUrl('/demo.wav', 'Demo tone.wav');
    },
    async loadUrl(url, name) {
      const res = await fetch(url);
      const blob = await res.blob();
      const file = new File([blob], name, { type: blob.type || 'audio/wav' });
      await importFiles([file]);
      const songs = await db.getSongs();
      await loadSong(songs.find((s) => s.name === name.replace(/\.[^.]+$/, '')) || songs[0]);
      return 'loaded';
    },
  };
}
