// The transcriber's page (transcribe.html#project=<song>&stem=<stem>): writes down
// the notes of one stem of a project. The project comes out of this device's store
// (db.js), and the notes go back into it, into its sheet (sheets.js), with the edits, so that they can be taken up again here or on another computer.
// Without a project in the address it is the transcriber by itself: load files.
//
// The transcriber proper is dsp.js, transcribe.js, chords.js, notation.js and
// app.js: plain scripts that share window.BT.
import './style.css';
import * as osmd from 'opensheetmusicdisplay';
import SignalsmithStretch from 'signalsmith-stretch';
import * as db from '../db.js';
import * as drive from '../drive.js';
import * as projects from '../projects.js';
import { cfgOf, fileOf, sheetsOf, sheetName, sheetFileName, keepChart, chartText } from '../sheets.js';
import { scoreText, parseScore, makeSyncMap, fileNotes } from '../score.js';

window.opensheetmusicdisplay = osmd;
window.SignalsmithStretch = SignalsmithStretch;
const BT = (window.BT = window.BT || {});
const $ = (s) => document.querySelector(s);
const asked = new URLSearchParams(location.hash.slice(1));
addEventListener('hashchange', () => location.reload());

// the transcriber itself (once BT.project is known: it reads it as it starts)
async function start() {
  await import('./dsp.js');
  await import('./transcribe.js');
  await import('./chords.js');
  await import('./notation.js');
  await import('./app.js');
}

const instrumentOf = (stem, name) => {
  const s = `${stem} ${name}`;
  if (/no.?bass/i.test(s)) return 'melody';
  if (stem === 'main' || /bass/i.test(s)) return 'bass';
  return /cello/i.test(s) ? 'cello' : 'melody';
};

// One buffer of all the other stems, to play along with the one being written down.
function mix(buffers) {
  if (buffers.length < 2) return buffers[0] || null;
  const len = Math.max(...buffers.map((b) => b.length));
  const out = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: buffers[0].sampleRate });
  for (let c = 0; c < 2; c++) {
    const o = out.getChannelData(c);
    for (const b of buffers) {
      const x = b.getChannelData(Math.min(c, b.numberOfChannels - 1));
      for (let i = 0; i < x.length; i++) o[i] += x[i];
    }
  }
  return out;
}

async function openProject(song, stem) {
  const tracks = song.tracks?.length ? song.tracks.map((t) => ({ key: t.stem || t.id, name: t.name, blob: t.blob })) : [{ key: 'main', name: 'Notes', blob: song.blob }];
  const mine = tracks.find((t) => t.key === stem);
  if (!mine?.blob) throw new Error('That stem isn’t on this computer yet: open the project in Slowdowner once, with Google Drive connected');
  // (its sheet: the one with this stem's notes, or the one still empty)
  let sheet = sheetsOf(song).find((s) => s.stem === stem) || sheetsOf(song).find((s) => s.stem === null) || null;

  // what to go on from: the project's copy, or later work on this computer
  const draft = song.sheetDrafts?.[stem], saved = sheet?.work || null;
  let work = draft && draft.at > (saved?.at || 0) ? draft : saved;

  // the chords, and where their bars are in the recording
  // (the sheet's own; a second stem has those of the first; else those of a file that was added)
  const kept = sheet?.chart || sheetsOf(song).find((s) => s.chart)?.chart || null, added = fileOf(song, null).blob;
  let cfg = cfgOf(song, null), blob = added, chart = null, parsed = null;
  if (!kept && added) try {
    parsed = parseScore(await scoreText(added));
    chart = await keepChart(added, cfg);
  } catch (e) { console.warn('No chords:', e.message); }
  if (kept) {
    chart = { ...kept };
    delete chart.fresh;
    cfg = kept;
    blob = new Blob([await chartText(kept)]);
    parsed = parseScore(await blob.text());
    parsed.tempo = kept.tempo;
  }
  let sync = parsed && cfg?.sync?.length ? cfg.sync.slice().sort((a, b) => a.q - b.q) : null, tempo = parsed?.tempo;
  if (!sync && work?.given?.sync) ({ sync, tempo } = work.given); // (begun from a file without chords, which is gone now)
  // A file that was added may have this line already: go on from its notes, and take its
  // place in the project. (Asked, as it can also be a head or another instrument's part.)
  let given = null, instead = null;
  const older = !!work && cfg?.added > work.at, edited = !!(work?.edits.length || work?.added.some((n) => n.q == null)); // (older: work from before that file was added; a note with a q came out of a file)
  if (!saved && work?.given && !kept && added && !older) instead = cfg; // (begun from it, not saved yet)
  else if (!saved && (older || !edited) && !kept && added && sync) {
    try { given = fileNotes(await scoreText(added)); } catch (e) { console.warn('No notes:', e.message); }
    if (given && confirm(`“${cfg.name}” already has notes. Start from them?\n\nOK: they go in where you lined them up, and when you save, this transcription takes the place of that file in the project.${older && edited ? ' Corrections you made here before and haven’t saved are lost.' : ''}\n\nCancel: ${older && edited ? 'go on with the corrections you made here before and haven’t saved' : 'write down all notes from the recording'}.`)) {
      instead = cfg;
      work = null;
      if (!chart?.sync) given.keep = { sync, tempo };
    } else {
      given = null;
      if (older && !edited) work = null; // (nor from the notes of a file that was there before)
    }
  }
  // chords these notes were not written with: something to save, also with no note changed
  let newChords = !!sheet?.stem && !!chart && (!!kept?.fresh || !sheet.chart);
  const idle = () => (newChords ? 'The chords were replaced: save to go over the notes with them' : '');

  document.title = $('#page-title').textContent = `${song.name} · ${sheetName(mine, stem)}`;
  $('#file-name').textContent = sync ? '' : parsed ? 'The chords aren’t lined up with the recording yet: this guesses where the bars are. Sync them in Slowdowner first for a better start.' : '';
  document.querySelectorAll('[data-files]').forEach((e) => (e.hidden = true));
  const save = $('#save-btn'), note = $('#save-note'), toDrive = $('#drive-btn');
  save.hidden = false;

  const plain = (w) => JSON.stringify({ ...w, at: 0 });
  let last = null, timer = 0, draftAt = 0; // (last: the work as the project has it)
  const changed = () => {
    if (last === null) return; // (still opening)
    clearTimeout(timer);
    timer = setTimeout(keep, 500);
    save.disabled = false;
  };
  async function keep() { // on this computer, at every change
    clearTimeout(timer);
    timer = 0;
    const w = BT.app.work();
    const same = plain(w) === last;
    save.disabled = same && !newChords;
    if (same) { if (draftAt) { draftAt = 0; await db.setSheetDraft(song.id, stem, null); note.textContent = idle(); } return; }
    draftAt = Date.now();
    await db.setSheetDraft(song.id, stem, { ...w, at: draftAt });
    note.textContent = 'Changes not saved to the project yet';
  }
  addEventListener('pagehide', () => { if (timer) keep(); });
  $('#back-btn').onclick = async (e) => { if (timer) { e.preventDefault(); await keep(); location.href = './'; } };

  BT.project = {
    name: song.name, exportName: sheetFileName(song.name, sheetName(mine, stem)), instrument: instrumentOf(stem, mine.name), work, sync, tempo: tempo || null, form: cfg?.form !== false,
    map: sync && makeSyncMap(sync, 60 / (tempo || 120)), changed, given,
  };
  await start();

  const buffers = [];
  for (const t of tracks) if (t !== mine && t.blob) buffers.push(await BT.dsp.decode(await t.blob.arrayBuffer()));
  await BT.app.loadProject({
    audio: await mine.blob.arrayBuffer(),
    track: mix(buffers), trackName: tracks.filter((t) => t !== mine && t.blob).map((t) => t.name).join(' + '),
    chart: parsed && blob ? new File([blob], `${cfg.name}.${cfg.ext || 'musicxml'}`) : null,
  });
  last = saved ? plain({ ...saved }) : '';
  if (work === saved && saved) last = plain(BT.app.work()); // (as opened: nothing to save)
  save.disabled = !!saved && work === saved && !newChords;
  note.textContent = work !== saved ? 'Changes not saved to the project yet' : idle();

  // ---- saving ----
  let oldFile = null; // (of the sheet this one took the place of: to Drive's bin)
  async function send() {
    note.textContent = 'Saving to Google Drive…';
    toDrive.hidden = true;
    try {
      await projects.uploadPending();
      if ((await projects.readDrive(song.id)).lost) await projects.uploadPending();
      await projects.saveProjects();
      const now = await db.getSong(song.id);
      if (now.sheetFiles?.[sheet.id]?.dirty) throw new Error('the upload didn’t go through');
      if (oldFile) { await drive.trash(oldFile).catch((e) => console.warn('Still in Drive:', e.message)); oldFile = null; }
      note.textContent = 'Saved, here and in Google Drive';
    } catch (e) {
      console.error('Not sent:', e);
      note.textContent = `Saved on this computer, but not in Google Drive: ${e.message}`;
      toDrive.hidden = false;
    }
  }
  save.onclick = async () => {
    const out = BT.app.written();
    if (!out) { note.textContent = 'There are no notes to save'; return; }
    save.disabled = true;
    try {
      const now = await db.getSong(song.id), id = sheet?.id, was = cfgOf(now, id), file = id ? fileOf(now, id) : {};
      if (was?.driveFileId && file.at && !file.dirty && drive.isConnected()) {
        const at = await drive.modifiedTime(was.driveFileId).catch(() => file.at);
        if (at !== file.at && !confirm('The notes in Google Drive were changed since they were last opened on this computer (in MuseScore, perhaps). Replace them with what is on this page?')) { save.disabled = false; return; }
      }
      const w = BT.app.work();
      sheet = { id: id && was ? id : db.uid(), stem, name: mine.name, ext: 'musicxml', form: false, sync: out.sync, part: out.part, ...(chart ? { chart } : {}), work: { ...w, at: Date.now() } };
      await db.saveSheet(song.id, sheet, new Blob([out.xml], { type: 'application/vnd.recordare.musicxml+xml' }));
      clearTimeout(timer);
      timer = 0;
      draftAt = 0;
      await db.setSheetDraft(song.id, stem, null);
      if (instead) {
        oldFile = instead.driveFileId || null;
        instead = null;
        await db.updateSongSettings(song.id, { score: null });
        await db.patchSong(song.id, { scoreBlob: null, scoreAt: null });
      }
      last = plain(w);
      newChords = false;
      localStorage.removeItem(`sheetView:${song.id}`); // (there are notes to show now)
    } catch (e) {
      console.error('Not saved:', e);
      note.textContent = `Not saved: ${e.message}`;
      save.disabled = false;
      return;
    }
    if (drive.isConnected()) await send();
    else {
      note.textContent = drive.getClientId() ? 'Saved on this computer' : 'Saved';
      toDrive.hidden = !drive.getClientId();
    }
  };
  toDrive.onclick = async () => {
    try { if (!drive.isConnected()) await drive.connect({ interactive: false }); } catch (e) { note.textContent = `Saved on this computer. Google Drive: ${e.message}`; return; }
    await send();
  };
  // Ctrl+S
  addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (!save.disabled) save.click(); } });
}

(async () => {
  const id = asked.get('project');
  if (!id) return start();
  const song = await db.getSong(id);
  if (!song) throw new Error('That project isn’t on this computer');
  await openProject(song, asked.get('stem') || 'main');
})().catch((e) => {
  console.error(e);
  $('#file-name').textContent = e.message;
});
if (import.meta.env.DEV) window.__bt = { db, BT };
