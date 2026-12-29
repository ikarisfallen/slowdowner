// Projects: the library as folders in Google Drive.
//
// A project is a folder in "Slowdowner", named after the song, holding
//   - its audio: one file for the whole song, or its stems
//   - project.json: markers, loops, settings (speed, volumes, EQ, pinned) and
//     which sheet music it uses
//   - its own sheet music, if it has any. Sheet music can also be a tune in the
//     songbook (settings.score.bookId): then the file stays in the songbook.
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
//              written here; jsonUpdated: the updatedAt it held then
//   jsonNo     the app may not write there: settings go to the manifest
import * as db from './db.js';
import * as drive from './drive.js';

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
async function applyData(local, e) {
  if ((e.updatedAt || 0) <= (local.updatedAt || 0)) return;
  const same = !!scoreFile(e.settings?.score) && scoreFile(e.settings?.score) === scoreFile(local.settings?.score);
  await db.patchSong(local.id, {
    duration: e.duration || local.duration, updatedAt: e.updatedAt,
    settings: e.settings || local.settings || {}, markers: e.markers || [],
    ...(same ? {} : { scoreBlob: null, scoreAt: null }), // replaced elsewhere: fetch the new one
  });
  await db.replaceLoops(local.id, e.loops || []);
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
// song being played, never taken away. → the listing (see drive.listLibrary)
export async function readDrive(openId) {
  const lib = await drive.listLibrary();
  let songs = await db.getSongs();
  const seen = new Set();

  // projects
  for (const p of lib.projects) {
    // (a move that was cut short: files of this project still lying outside)
    const mine = songs.find((s) => s.folderId === p.id);
    const files = p.audio.concat(mine ? lib.loose.audio.filter((f) => idsOf(mine).includes(f.id)) : []);
    if (!files.length) { if (mine) seen.add(mine.id); continue; }
    const audio = pickAudio(files);
    let song = mine || songs.find((s) => !s.folderId && idsOf(s).some((id) => files.some((f) => f.id === id)));
    if (!song) { song = newSong(p.name, { folderId: p.id }); songs.push(song); fitAudio(song, audio); await db.putSongRaw(song); }
    else {
      const was = song.name;
      const moved = song.folderId !== p.id;
      song.folderId = p.id;
      song.name = p.name;
      if (fitAudio(song, audio) || moved || was !== p.name) await db.putSongRaw(song);
    }
    seen.add(song.id);
    if (p.json && p.json.modifiedTime !== song.jsonAt) {
      let e = null;
      try { e = await drive.readJson(p.json.id); } catch (err) { if (!(err instanceof SyntaxError)) throw err; } // (unreadable: written anew)
      if (e) await applyData(song, e);
      await db.patchSong(song.id, { jsonId: p.json.id, jsonAt: p.json.modifiedTime, jsonUpdated: e?.updatedAt || 0, jsonNo: false });
    } else if (!p.json && song.jsonId) await db.patchSong(song.id, { jsonId: null, jsonAt: null, jsonUpdated: 0 });
    // sheet music put in the folder by hand
    const now = await db.getSong(song.id);
    if (now.settings?.score === undefined && p.scores.length === 1) {
      const f = p.scores[0];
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
    // (stems an older version took for songs of their own)
    if (many) for (const dup of loose.filter((s) => s !== song && has(s) && s.id !== openId)) await db.deleteSong(dup.id);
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

async function saveProject(s) {
  const data = await dataOf(s);
  try {
    const r = await drive.writeProject(s.folderId, s.jsonId || null, { app: 'Slowdowner', version: 1, ...data });
    await db.patchSong(s.id, { jsonId: r.id, jsonAt: r.modifiedTime, jsonUpdated: data.updatedAt, jsonNo: false });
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
    const files = idsOf(song).concat(song.settings?.score?.driveFileId || []).filter((id) => loose.has(id)).map((id) => loose.get(id));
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
