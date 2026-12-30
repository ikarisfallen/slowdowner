import { mergeMarkers } from './together.js';
import { patched } from './sheets.js';

// The time of an edit: always after the last one known, also when that came from
// a device whose clock is ahead (else it would never be saved).
const later = (song) => Math.max(Date.now(), (song.updatedAt || 0) + 1);

// Minimal IndexedDB layer. Songs store the original audio blob so everything
// works offline; loops and per-song settings are keyed by song id.
const DB_NAME = 'slowdowner';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('songs')) {
        db.createObjectStore('songs', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('loops')) {
        const loops = db.createObjectStore('loops', { keyPath: 'id' });
        loops.createIndex('bySong', 'songId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        let out;
        Promise.resolve(fn(s)).then((v) => (out = v));
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// ---- Songs ----
// A song is either single-track (a `blob`) or multi-track (a `tracks` array of
// { id, name, blob, driveFileId, volume } — one per stem). loadSong normalizes
// both shapes, so single-track songs added before multi-track existed still work.
export async function addSong({ name, blob, duration, tracks, driveBase }) {
  const now = Date.now();
  const song = {
    id: uid(),
    name,
    blob: tracks ? null : blob,
    tracks: tracks || null,
    driveBase: driveBase || null, // base name that groups a multi-track song's stems in Drive
    duration,
    addedAt: now,
    updatedAt: now,
    driveFileId: null,
    settings: { speed: 1, pitch: 0, volume: 1 },
    markers: [],
  };
  await tx('songs', 'readwrite', (s) => s.put(song));
  return song;
}

// Record the Drive file id for one stem of a multi-track song (after upload).
export function setTrackDrive(songId, trackId, fileId) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song || !song.tracks) return;
    const t = song.tracks.find((t) => t.id === trackId);
    if (!t) return;
    t.driveFileId = fileId;
    song.updatedAt = later(song);
    s.put(song);
  });
}

// Cache a stem's downloaded blob locally (no updatedAt bump — not a user edit).
export function setTrackBlob(songId, trackId, blob) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song || !song.tracks) return;
    const t = song.tracks.find((t) => t.id === trackId);
    if (!t) return;
    t.blob = blob;
    s.put(song);
  });
}

// Sheet music: the file itself is kept locally on the song (`scoreBlob`, not
// synced through the manifest); its name, Drive id and sync points live in
// settings.score, which syncs with the other settings.
// Cache/replace the score file (no updatedAt bump: settings.score carries the change).
export function setScoreBlob(songId, blob) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song) return;
    song.scoreBlob = blob || null;
    s.put(song);
  });
}

// Record the score's Drive file id after upload (reads the latest settings so
// sync points edited meanwhile aren't lost).
export function setScoreDriveId(songId, fileId) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song?.settings?.score) return;
    song.settings = { ...song.settings, score: { ...song.settings.score, driveFileId: fileId } };
    song.updatedAt = later(song);
    s.put(song);
  });
}

// Change some of the score's settings (only those: the Drive id may have been
// set by an upload meanwhile).
// `id`: one of the project's own transcriptions instead (see sheets.js).
export function patchScore(songId, patch, id = null) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song || (!id && !song.settings?.score)) return;
    song.settings = patched(song.settings, id, patch);
    song.updatedAt = later(song);
    s.put(song);
  });
}
export const setScoreSync = (songId, sync, id = null) => patchScore(songId, { sync }, id);

// This device's copy of a transcription's file: { blob, at, dirty }. (No
// updatedAt bump.)
export function patchSheetFile(songId, id, patch) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song) return;
    song.sheetFiles = { ...song.sheetFiles, [id]: { ...song.sheetFiles?.[id], ...patch } };
    s.put(song);
  });
}

// The transcriber's work on a stem that isn't saved to the project yet (kept on
// this device only; null: none).
export function setSheetDraft(songId, stem, work) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song) return;
    song.sheetDrafts = { ...song.sheetDrafts, [stem]: work };
    s.put(song);
  });
}

// Save a transcription: its entry in the settings (new, or over the one with
// the same id), put on show, and its file, to be uploaded.
export function saveSheet(songId, sheet, blob) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(songId));
    if (!song) throw new Error('This project is no longer on this device');
    const list = song.settings?.sheets || [], old = list.find((x) => x.id === sheet.id), now = Date.now();
    const next = { driveFileId: null, ...(old?.gone ? {} : old), ...sheet, savedAt: now, at: now };
    song.settings = { ...song.settings, sheet: sheet.id, sheets: old ? list.map((x) => (x === old ? next : x)) : list.concat(next) };
    song.sheetFiles = { ...song.sheetFiles, [sheet.id]: { ...song.sheetFiles?.[sheet.id], blob, dirty: true, saved: now } };
    song.updatedAt = later(song);
    s.put(song);
    return song;
  });
}

// Markers as they are now. `was`: the list they were changed from; what another
// device brought in meanwhile then stays.
export function setMarkers(id, markers, was = null) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    song.markers = was ? mergeMarkers(was, markers, song.markers) : markers;
    song.updatedAt = later(song);
    s.put(song);
  });
}

// Direct upsert (used by sync to import remote songs, preserving their id).
export function putSongRaw(song) {
  return tx('songs', 'readwrite', (s) => s.put(song));
}

export function setSongBlob(id, blob) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    song.blob = blob;
    s.put(song);
  });
}

export function setSongDrive(id, driveFileId) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    song.driveFileId = driveFileId;
    song.updatedAt = later(song);
    s.put(song);
  });
}

// Change fields of the record itself that belong to this device's bookkeeping
// (which project folder it is, what was last read or saved there): not an edit,
// so no updatedAt bump.
// (patch: the fields, or a function that makes them from the record)
export function patchSong(id, patch) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    s.put({ ...song, ...(typeof patch === 'function' ? patch(song) : patch) });
  });
}

export function getSongs() {
  return tx('songs', 'readonly', (s) => reqP(s.getAll())).then((rows) =>
    rows.sort((a, b) => b.addedAt - a.addedAt)
  );
}

export function getSong(id) {
  return tx('songs', 'readonly', (s) => reqP(s.get(id)));
}

export function setSongDuration(id, duration) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song || song.duration === duration) return;
    song.duration = duration;
    s.put(song);
  });
}

export function updateSongSettings(id, settings) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    song.settings = { ...song.settings, ...settings };
    song.updatedAt = later(song);
    s.put(song);
  });
}

export function renameSong(id, name) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    song.name = name;
    s.put(song);
  });
}

export async function deleteSong(id) {
  await tx('songs', 'readwrite', (s) => s.delete(id));
  const loops = await getLoops(id);
  await Promise.all(loops.map((l) => deleteLoop(l.id)));
}

export function touchSong(id) {
  return tx('songs', 'readwrite', async (s) => {
    const song = await reqP(s.get(id));
    if (!song) return;
    song.updatedAt = later(song);
    s.put(song);
  });
}

// ---- Loops ----
export async function addLoop({ songId, name, start, end }) {
  const loop = { id: uid(), songId, name, start, end, createdAt: Date.now() };
  await tx('loops', 'readwrite', (s) => s.put(loop));
  await touchSong(songId);
  return loop;
}

export function getLoops(songId) {
  return tx('loops', 'readonly', (s) =>
    reqP(s.index('bySong').getAll(songId))
  ).then((rows) => rows.sort((a, b) => a.start - b.start));
}

export function updateLoop(loop) {
  return tx('loops', 'readwrite', (s) => s.put(loop)).then(() => touchSong(loop.songId));
}

export async function deleteLoop(id) {
  const loop = await tx('loops', 'readonly', (s) => reqP(s.get(id)));
  await tx('loops', 'readwrite', (s) => s.delete(id));
  if (loop) await touchSong(loop.songId);
}

// Replace all loops for a song with the given list (used by sync import).
export async function replaceLoops(songId, loops) {
  const existing = await getLoops(songId);
  await Promise.all(existing.map((l) => tx('loops', 'readwrite', (s) => s.delete(l.id))));
  await Promise.all(
    (loops || []).map((l) =>
      tx('loops', 'readwrite', (s) => s.put({ id: l.id || uid(), songId, name: l.name, start: l.start, end: l.end, createdAt: l.createdAt || Date.now() }))
    )
  );
}
