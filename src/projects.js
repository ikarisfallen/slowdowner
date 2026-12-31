// Projects: the library as folders in Google Drive.
//
// A project is a folder in "Slowdowner", named after the song, holding
//   - its audio: one file for the whole song, or its stems
//   - project.json: markers, loops, settings (speed, volumes, EQ, pinned) and
//     which sheet music it uses
//   - its sheet music (see sheets.js). A file with notes can also be a tune in the
//     songbook (settings.score.bookId): then it stays there.
// The folder is the truth: rename it, add a stem or drop in a new folder in
// Drive, and the app follows.
//
// Audio lying loose in "Slowdowner" (how it was before projects) still counts as
// a song. Its settings are in the manifest beside it, as are those of a folder
// the app may not write in (one made by hand). makeFolders() turns loose songs
// into projects.
//
// Every device keeps its own copy of a project in db.js, with its bookkeeping:
//   folderId   the project's folder
//   jsonId     its project.json; jsonAt: that file's time when last read or
//              written here; jsonUpdated: the updatedAt it held then; jsonBase: what
//              it held (see together.js)
//   jsonSeen   the versions (updatedAt) that one was made from; project.json has
//              them as `seen`. Drive can't refuse a write over a version the writer
//              has not read, so a device that finds its own missing there knows it
//              was written over unread (jsonWrote: it wrote last; jsonPrev: the
//              jsonBase before that), and puts its changes back.
//   jsonNo     the app may not write there: settings go to the manifest
//   scoreLost  the id of a chords file that was found gone from Drive (binned by
//              hand): it goes up again from here
import * as db from './db.js';
import * as drive from './drive.js';
import { sheetsOf, merge, keepFiles, sheetName, sheetFileName, hasNotes } from './sheets.js';
import { baseOf, mergeMarkers, mergeLoops, mergeSettings, same } from './together.js';

// lalal.ai names its stems "<song>_<stem>_split_by_lalalai.mp3" (e.g. _bass /
// _no_bass), and so does our own splitter. Loose files sharing a base name are
// grouped into one multi-track song.
const LALALAI_RE = /^(.*?)_([a-z]+(?:_[a-z]+)*)_split_by_lalalai$/i;
const bare = (name) => name.replace(/\.[^.]+$/, '');
export function parseLalalai(filename) {
  const base = bare(filename);
  const m = base.match(LALALAI_RE);
  if (!m) return { base, stem: null };
  return { base: m[1], stem: m[2].toLowerCase() };
}
export function prettyStem(stem) {
  if (!stem) return 'Track';
  return stem.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}
// Order stems so the backing/minus-one track (e.g. "no_bass") comes first.
export function stemRank(stem) {
  if (!stem) return 50;
  if (/^no_/.test(stem)) return 0;
  if (/instrumental|accompaniment|backing|music/.test(stem)) return 1;
  return 10;
}

// The files that make up a project's sound. Two stems or more: those (a file of
// the whole song beside them stays unused). Else every file there is: one is the
// whole song, several with names of their own are its tracks.
export function pickAudio(files) {
  const all = files.map((f) => ({ f, stem: parseLalalai(f.name).stem }));
  const stems = all.filter((x) => x.stem);
  const use = stems.length > 1 ? stems : all.length > 1 ? all.map((x) => ({ f: x.f, stem: x.stem || bare(x.f.name) })) : all;
  return use.sort((a, b) => stemRank(a.stem) - stemRank(b.stem) || a.f.name.localeCompare(b.f.name));
}
const trackOf = ({ f, stem }) => ({ id: db.uid(), name: prettyStem(stem), stem, filename: f.name, driveFileId: f.id, blob: null, volume: 1 });

// The song record brought in line with its audio in Drive. Returns whether it changed.
export function fitAudio(song, audio) {
  const before = JSON.stringify([song.driveFileId, (song.tracks || []).map((t) => [t.id, t.driveFileId])]);
  if (audio.length === 1) {
    const id = audio[0].f.id;
    if (song.tracks?.length) { // was stems
      const t = song.tracks.find((x) => x.driveFileId === id);
      if (song.tracks.some((x) => !x.driveFileId)) return false; // (still going up)
      song.blob = t?.blob || null;
      song.tracks = null;
    } else if (song.driveFileId !== id && song.driveFileId) song.blob = null;
    song.driveFileId = id;
  } else {
    const old = song.tracks || [];
    const next = audio.map((a) => {
      const t = old.find((x) => x.driveFileId === a.f.id) || old.find((x) => !x.driveFileId && (x.stem || '') === (a.stem || ''));
      return t ? Object.assign(t, { driveFileId: a.f.id }) : trackOf(a);
    });
    song.tracks = next.concat(old.filter((x) => !x.driveFileId && !next.includes(x))); // (those still going up stay)
    song.driveFileId = null;
    song.blob = null;
  }
  return before !== JSON.stringify([song.driveFileId, (song.tracks || []).map((t) => [t.id, t.driveFileId])]);
}

const idsOf = (s) => (s.tracks?.length ? s.tracks.map((t) => t.driveFileId) : [s.driveFileId]).filter(Boolean);
const newSong = (name, more) => ({ id: db.uid(), name, duration: 0, addedAt: Date.now(), updatedAt: 0, settings: { speed: 1, pitch: 0, volume: 1 }, markers: [], driveFileId: null, driveBase: null, blob: null, tracks: null, ...more });

// ---- what is kept about a song: in its project.json, or in the manifest ----
async function dataOf(s) {
  const loops = await db.getLoops(s.id);
  return {
    name: s.name,
    ...(s.tracks?.length ? { multi: true } : {}),
    duration: s.duration || 0,
    updatedAt: s.updatedAt || 0,
    settings: s.settings || {},
    markers: s.markers || [],
    loops: loops.map((l) => ({ id: l.id, name: l.name, start: l.start, end: l.end, createdAt: l.createdAt })),
  };
}
const scoreFile = (sc) => sc?.driveFileId || sc?.bookId || null;
// Take in what another device saved, if it is newer. (Names and tracks come from
// the files themselves.)
// The transcriptions are brought together one by one, whichever side is newer.
async function applyData(old, e) {
  const local = await db.getSong(old.id); // (as it is now: a marker may have been placed while Drive was being read)
  if (!local) return;
  const mine = local.settings?.sheets, all = merge(mine, e.settings?.sheets), said = (l) => JSON.stringify(merge(l, []).map((s) => [s.id, s.at]).sort());
  const files = { sheetFiles: keepFiles(local.sheetFiles, mine, all) };
  if ((e.updatedAt || 0) <= (local.updatedAt || 0)) {
    if (said(all) !== said(mine)) await db.patchSong(local.id, { settings: { ...local.settings, sheets: all }, ...files });
    return;
  }
  const same = !!scoreFile(e.settings?.score) && scoreFile(e.settings?.score) === scoreFile(local.settings?.score);
  await db.patchSong(local.id, {
    duration: e.duration || local.duration,
    updatedAt: said(all) !== said(e.settings?.sheets) ? Date.now() : e.updatedAt, // (this device has more: to be saved again)
    settings: { ...(e.settings || local.settings || {}), ...(all.length ? { sheets: all } : {}) }, markers: e.markers || [],
    ...files,
    ...(same ? {} : { scoreBlob: null, scoreAt: null }), // replaced elsewhere: fetch the new one
  });
  await db.replaceLoops(local.id, e.loops || []);
}

// A project.json just read (e; null: unreadable, to be written anew). Changed here
// too since it was last read or written: both are kept, and it is written again.
async function takeIn(old, file, e) {
  const local = await db.getSong(old.id);
  if (!local) return;
  const seen = { jsonId: file.id, jsonAt: file.modifiedTime, jsonUpdated: e?.updatedAt || 0, jsonNo: false, jsonWrote: false, ...(e ? { jsonBase: baseOf(e), jsonSeen: e.seen || [] } : {}) };
  if (!e || !local.jsonAt || !local.updatedAt) { // (never read here before)
    if (e) await applyData(local, e);
    await db.patchSong(local.id, seen);
    return;
  }
  const loopsHere = await db.getLoops(local.id).then((l) => l.map(({ songId, ...x }) => x));
  let loops = e.loops || [];
  await db.patchSong(local.id, (now) => {
    const unread = now.jsonWrote && !!e.seen && !e.seen.includes(now.jsonUpdated);
    const changed = unread || now.updatedAt > (now.jsonUpdated || 0), newer = now.updatedAt > (e.updatedAt || 0), base = (unread ? now.jsonPrev : now.jsonBase) || null;
    const mine = now.settings?.sheets, sheets = merge(mine, e.settings?.sheets);
    let settings = e.settings || now.settings || {}, markers = e.markers || [];
    if (changed) {
      settings = mergeSettings(base?.settings, now.settings, e.settings, newer);
      markers = mergeMarkers(base?.markers, now.markers, e.markers);
      loops = mergeLoops(base?.loops, loopsHere, e.loops, newer);
    }
    settings = { ...settings, ...(sheets.length ? { sheets } : {}) };
    const order = (x) => JSON.stringify(baseOf(x), (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
    const ids = (l) => (l || []).map((s) => [s.id, s.at]).sort();
    const more = !same(ids(sheets), ids(e.settings?.sheets)) || order({ settings, markers, loops }) !== order(e); // (this device has something to add)
    return {
      settings, markers,
      duration: e.duration || now.duration,
      updatedAt: more ? Math.max(Date.now(), (e.updatedAt || 0) + 1) : e.updatedAt,
      sheetFiles: keepFiles(now.sheetFiles, mine, sheets),
      ...(scoreFile(settings.score) === scoreFile(now.settings?.score) ? {} : { scoreBlob: null, scoreAt: null }), // replaced elsewhere: fetch the new one
      ...seen,
    };
  });
  if (!same(loops, loopsHere)) await db.replaceLoops(local.id, loops);
}

// Songs keep their settings in the manifest while they have no project.json:
// under the one file's id, `base:<name>` for loose stems, `folder:<id>` for a
// folder the app may not write in.
const inManifest = (s) => !s.folderId || s.jsonNo;
export async function manifestEntries() {
  const entries = {};
  for (const s of await db.getSongs()) {
    if (!inManifest(s) || !idsOf(s).length) continue; // (none: not uploaded yet)
    entries[s.folderId ? `folder:${s.folderId}` : s.tracks?.length ? `base:${s.driveBase || s.name}` : s.driveFileId] = await dataOf(s);
  }
  return entries;
}
export async function applyEntries(entries) {
  const songs = await db.getSongs();
  for (const [key, e] of Object.entries(entries || {})) {
    const base = key.replace(/^base:/, '');
    const local = key.startsWith('folder:') ? songs.find((s) => `folder:${s.folderId}` === key)
      : key.startsWith('base:') ? songs.find((s) => !s.folderId && s.driveBase === base) || songs.find((s) => !s.folderId && s.tracks && s.name === base)
      : songs.find((s) => !s.folderId && s.driveFileId === key);
    if (local && inManifest(local)) await applyData(local, e);
  }
}

// ---- reading Drive ----
// Bring this device in line with what is in the Slowdowner folder. `openId`: the
// song being played, never taken away. onStep(how many read, of how many, name).
// → the listing (see drive.listLibrary); `lost`: there is sheet music to go up again
export async function readDrive(openId, onStep = () => {}) {
  const lib = await drive.listLibrary();
  let songs = await db.getSongs();
  const seen = new Set();

  // projects
  let step = 0;
  for (const p of lib.projects) {
    onStep(++step, lib.projects.length, p.name);
    // (a move that was cut short: files of this project still lying outside)
    const mine = songs.find((s) => s.folderId === p.id);
    const files = p.audio.concat(mine ? lib.loose.audio.filter((f) => idsOf(mine).includes(f.id)) : []);
    if (!files.length) { if (mine) seen.add(mine.id); continue; }
    const audio = pickAudio(files);
    let song = mine || songs.find((s) => !s.folderId && idsOf(s).some((id) => files.some((f) => f.id === id)));
    if (song) song = await db.getSong(song.id) || song; // (as it is now)
    if (!song) { song = newSong(p.name, { folderId: p.id }); songs.push(song); fitAudio(song, audio); await db.putSongRaw(song); }
    else {
      const was = song.name;
      const moved = song.folderId !== p.id;
      song.folderId = p.id;
      song.name = p.name;
      if (fitAudio(song, audio) || moved || was !== p.name) await db.putSongRaw(song);
    }
    seen.add(song.id);
    if (p.json && p.json.modifiedTime !== song.jsonAt && !(p.json.id === song.jsonId && p.json.modifiedTime < song.jsonAt)) { // (older than what we wrote: the list lags behind)
      let e = null;
      try { e = await drive.readJson(p.json.id); } catch (err) { if (!(err instanceof SyntaxError)) throw err; } // (unreadable: written anew)
      await takeIn(song, p.json, e);
    } else if (!p.json && song.jsonId) await db.patchSong(song.id, { jsonId: null, jsonAt: null, jsonUpdated: 0 });
    // (a version from before transcriptions may have taken one for the chords)
    let now = await db.getSong(song.id);
    const wrong = now.settings?.score?.driveFileId;
    if (wrong && sheetsOf(now).some((s) => s.driveFileId === wrong)) {
      await db.patchSong(song.id, { settings: { ...now.settings, score: null }, scoreBlob: null, scoreAt: null, updatedAt: Date.now() });
      now = await db.getSong(song.id);
    }
    // Its sheet music binned in Drive by hand, though the project still uses it: this
    // device's copy goes up again. (Remove, in the app, is how to be rid of it.)
    const listed = new Set(p.scores.concat(lib.loose.scores).map((f) => f.id));
    const gone = async (id) => !!id && !listed.has(id) && !(await drive.exists(id));
    const chords = now.settings?.score?.driveFileId;
    if (now.scoreBlob && await gone(chords)) { await db.patchSong(song.id, { scoreLost: chords }); lib.lost = true; }
    for (const s of sheetsOf(now)) {
      if (now.sheetFiles?.[s.id]?.blob && await gone(s.driveFileId)) { await db.patchSheetFile(song.id, s.id, { dirty: true }); lib.lost = true; }
    }
    // Names from before they said which sheet it is: "(sheet music)", and "(Bass)" or
    // "(Bass transcription)" for "(Bass notation)"
    // (and one from when it had only chords, or has only chords again)
    for (const f of p.scores) {
      const x = sheetsOf(now).find((s) => s.driveFileId === f.id), end = x ? (f.name.endsWith(` (${x.name}).musicxml`) ? ` (${x.name}).musicxml` : / \((?:Chords|sheet music|Added sheet|[^()]+ (?:transcription|notation))\)\.musicxml$/.exec(f.name)?.[0]) : f.id === chords && / \(sheet music\)\.\w+$/.exec(f.name)?.[0];
      if (!f.isAppAuthorized || !end || !f.name.endsWith(end) || (!x && !now.scoreBlob)) continue;
      const name = sheetFileName(f.name.slice(0, -end.length), sheetName(x || now.settings.score, x?.id, x ? null : await hasNotes(now.scoreBlob)), f.name.split('.').pop());
      if (name === f.name) continue;
      try { await drive.renameFile(f, name); } catch (e) { console.warn('Not renamed:', f.name, e.message); }
    }
    // sheet music put in the folder by hand
    const scores = p.scores.filter((f) => !sheetsOf(now).some((s) => s.driveFileId === f.id));
    if (now.settings?.score === undefined && scores.length === 1) {
      const f = scores[0];
      await db.patchSong(song.id, { settings: { ...now.settings, score: { name: bare(f.name), ext: /\.mxl$/i.test(f.name) ? 'mxl' : 'musicxml', driveFileId: f.id, sync: [] } }, scoreBlob: null });
    }
  }

  // loose files: stems that share a base name make one song, any other file is one
  songs = await db.getSongs();
  const claimed = new Set(songs.filter((s) => s.folderId).flatMap(idsOf));
  const groups = new Map();
  for (const f of lib.loose.audio) {
    if (claimed.has(f.id)) continue;
    const { base, stem } = parseLalalai(f.name);
    const key = stem ? `g:${base}` : `s:${f.id}`;
    if (!groups.has(key)) groups.set(key, { base, files: [] });
    groups.get(key).files.push(f);
  }
  for (const { base, files } of groups.values()) {
    const audio = pickAudio(files), many = audio.length > 1, name = many ? base : bare(files[0].name);
    const has = (s) => idsOf(s).some((id) => files.some((f) => f.id === id));
    const loose = songs.filter((s) => !s.folderId);
    let song = (many && (loose.find((s) => s.tracks && s.driveBase === base) || loose.find((s) => s.tracks && s.name === base))) || loose.find(has);
    if (song) song = await db.getSong(song.id) || song;
    // (stems an older version took for songs of their own)
    if (many) for (const dup of loose.filter((s) => s.id !== song?.id && has(s) && s.id !== openId)) await db.deleteSong(dup.id);
    if (!song) { song = newSong(name, { driveBase: many ? base : null }); fitAudio(song, audio); await db.putSongRaw(song); }
    else {
      const was = [song.name, song.driveBase].join();
      if (!many) song.name = name;
      else song.driveBase = song.driveBase || base;
      if (fitAudio(song, audio) || was !== [song.name, song.driveBase].join()) await db.putSongRaw(song);
    }
    seen.add(song.id);
  }

  // Songs whose files are gone from Drive go from this device too (never the other
  // way round). Not uploaded yet: they stay.
  for (const s of await db.getSongs()) {
    if (seen.has(s.id) || s.id === openId || !idsOf(s).length) continue;
    let there = false;
    for (const id of idsOf(s)) if (await drive.exists(id)) { there = true; break; }
    if (!there) await db.deleteSong(s.id);
  }
  return lib;
}

// ---- writing Drive ----
// The folder a new song goes into (made the first time). A song lying loose in
// Drive has none until makeFolders().
export async function folderFor(song) {
  const s = await db.getSong(song.id);
  if (!s || s.folderId) return s?.folderId || null;
  if (idsOf(s).length) return null;
  const id = await drive.createProjectFolder(s.name);
  await db.patchSong(s.id, { folderId: id });
  return id;
}

// Upload songs added locally that aren't in Drive yet (single-track blobs and
// multi-track stems) and sheet music saved here. `onSheet(songId, sheetId,
// driveFileId)`: a sheet got its file. `onFile(name)`: that one is going up. Out of space throws; any other trouble
// leaves that file for the next time.
export async function uploadPending(onSheet = () => {}, onFile = () => {}) {
  const attempt = async (what, fn) => {
    onFile(what);
    try { await fn(); } catch (e) {
      console.error('Upload failed for', what, e);
      if (drive.isQuotaError(e)) throw e;
    }
  };
  for (const s of await db.getSongs()) {
    const sc = s.settings?.score, sheet = !!sc && (!sc.driveFileId || sc.driveFileId === s.scoreLost) && !sc.bookId && !!s.scoreBlob;
    const notes = sheetsOf(s).filter((x) => s.sheetFiles?.[x.id]?.dirty);
    const waiting = s.tracks?.length ? s.tracks.some((t) => !t.driveFileId && t.blob) : !s.driveFileId && s.blob;
    if (!waiting && !sheet && !notes.length) continue;
    const folder = await folderFor(s);
    if (s.tracks && s.tracks.length) {
      for (const t of s.tracks) {
        if (t.driveFileId || !t.blob) continue;
        const fname = t.filename || `${s.name}_${t.stem || t.name}_split_by_lalalai.mp3`;
        await attempt(fname, async () => db.setTrackDrive(s.id, t.id, await drive.uploadFile(fname, t.blob, t.blob.type || 'audio/mpeg', folder)));
      }
    } else if (!s.driveFileId && s.blob) {
      await attempt(s.name, async () => db.setSongDrive(s.id, await drive.uploadFile(s.name + '.mp3', s.blob, s.blob.type || 'audio/mpeg', folder)));
    }
    // sheet music (not an audio file, so the folder scan never mistakes it for a song)
    if (sheet) {
      const mxl = sc.ext === 'mxl';
      await attempt(`the sheet music of ${s.name}`, async () => {
        const id = await drive.uploadFile(sheetFileName(s.name, sheetName(sc, null, await hasNotes(s.scoreBlob)), sc.ext), s.scoreBlob, mxl ? 'application/vnd.recordare.musicxml' : XML, folder);
        await db.setScoreDriveId(s.id, id);
        onSheet(s.id, null, id);
      });
    }
    // transcriptions: over the file they had, or a new one
    for (const x of notes) {
      const { blob } = s.sheetFiles[x.id];
      await attempt(`the notes of ${s.name}`, async () => {
        let id = x.driveFileId, at = null;
        if (id && !(await drive.exists(id))) id = null; // (in the bin, where Drive takes changes without a word: a new one, in the project's folder)
        if (id) {
          try { at = await drive.updateFile(id, blob, XML); } catch (e) { if (!/^Drive 40[34]/.test(e.message) || drive.isQuotaError(e)) throw e; id = null; } // (gone, or not the app's own)
        }
        if (!id) {
          id = await drive.uploadFile(sheetFileName(s.name, sheetName(x, x.id)), blob, XML, folder);
          at = await drive.modifiedTime(id);
          await db.patchScore(s.id, { driveFileId: id }, x.id);
          onSheet(s.id, x.id, id);
        }
        const now = (await db.getSong(s.id))?.sheetFiles?.[x.id];
        await db.patchSheetFile(s.id, x.id, { at, dirty: !!now && now.saved !== s.sheetFiles[x.id].saved }); // (saved again meanwhile: once more)
      });
    }
  }
}
const XML = 'application/vnd.recordare.musicxml+xml';

async function saveProject(s) {
  // written by another device since we read it? Then that first.
  if (s.jsonId && s.jsonAt) {
    try {
      const at = await drive.modifiedTime(s.jsonId);
      if (at > s.jsonAt) {
        await takeIn(s, { id: s.jsonId, modifiedTime: at }, await drive.readJson(s.jsonId));
        s = await db.getSong(s.id);
        if (!s || (s.updatedAt || 0) <= (s.jsonUpdated || 0)) return;
      }
    } catch (e) { if (!/^Drive 40[34]/.test(e.message)) throw e; }
  }
  const data = await dataOf(s), seen = [...(s.jsonSeen || []), s.jsonUpdated].filter(Boolean).slice(-30);
  try {
    const r = await drive.writeProject(s.folderId, s.jsonId || null, { app: 'Slowdowner', version: 1, ...data, seen });
    await db.patchSong(s.id, { jsonId: r.id, jsonAt: r.modifiedTime, jsonUpdated: data.updatedAt, jsonBase: baseOf(data), jsonSeen: seen, jsonWrote: true, jsonPrev: s.jsonBase || null, jsonNo: false });
  } catch (e) {
    if (!/^Drive 40[34]/.test(e.message) || drive.isQuotaError(e)) throw e;
    await db.patchSong(s.id, { jsonNo: true });
  }
}
// project.json of every project changed on this device since it was last written.
export async function saveProjects() {
  for (const s of await db.getSongs()) {
    if (s.folderId && !s.jsonNo && idsOf(s).length && (s.updatedAt || 0) > (s.jsonUpdated || 0)) await saveProject(s);
  }
}

// ---- loose songs into folders ----
// What makeFolders() would do. → { projects: [{ song, name, files }], leftover }
export async function planFolders(lib) {
  const loose = new Map(lib.loose.audio.concat(lib.loose.scores).map((f) => [f.id, f]));
  const taken = new Set(lib.projects.map((p) => p.name)), projects = [];
  for (const song of (await db.getSongs()).sort((a, b) => a.name.localeCompare(b.name))) {
    const files = idsOf(song).concat(song.settings?.score?.driveFileId || [], sheetsOf(song).map((s) => s.driveFileId).filter(Boolean)).filter((id) => loose.has(id)).map((id) => loose.get(id));
    if (!files.length) continue;
    files.forEach((f) => loose.delete(f.id));
    let name = song.name;
    if (!song.folderId) for (let n = 2; taken.has(name); n++) name = `${song.name} (${n})`;
    taken.add(name);
    projects.push({ song, name, files });
  }
  return { projects, leftover: [...loose.values()] };
}
export const mustAsk = (plan) => plan.projects.some((p) => p.files.some((f) => !f.isAppAuthorized));

// Do it. The settings go into the folder first, then the files are moved (never
// copied or deleted), so one cut short can be run again and goes on from there.
export async function makeFolders(plan, token, onStep = () => {}) {
  await drive.backupManifest('slowdowner-library (before project folders).json');
  let done = 0;
  for (const p of plan.projects) {
    onStep(done, p.name);
    let s = await db.getSong(p.song.id);
    if (!s) continue;
    if (!s.folderId) {
      const folderId = await drive.createProjectFolder(p.name);
      await db.patchSong(s.id, { folderId, name: p.name, jsonId: null, jsonAt: null, jsonUpdated: 0, jsonNo: false });
      s = await db.getSong(s.id);
    }
    if (!s.jsonId && !s.jsonNo) await saveProject(s);
    for (const f of p.files) await drive.moveFile(f.id, s.folderId, token);
    done++;
  }
  return done;
}
