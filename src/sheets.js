// A project's sheet music: which files it has, and which one is on show.
//
//   settings.sheets   the project's own sheet: a chord sheet once that is lined up, one
//                     time through the form (stem null), until the transcriber writes
//                     a stem's notes in it. A second stem gets a sheet of its own with
//                     the same chords.
//                     [{ id, stem, name, ext, driveFileId, sync, form, savedAt, work,
//                     chart, part, at }] (chart: its chords, one time through: see
//                     keepChart; part: which bars of the recording its file has, if not
//                     all of them: see onesheet.js)
//   settings.score    a file added as it is: one with notes of its own (a head, a
//                     written bass line), which stays that way, or chords that are not
//                     lined up yet. A tune in the songbook (bookId) or a file of the
//                     project's own (driveFileId)
//   settings.sheet    the id of the one on show (none: settings.score)
//   settings.bars     where the bars are (sync points) after the last of them was removed:
//                     for the next one that is added
//
// `savedAt` changes with the file, `at` with anything about it. `work` is what
// the transcriber needs to go on: the edits made by hand and its settings.
// A sheet taken away stays in the list as { id, gone, at }, so that two devices
// can always be brought together sheet by sheet (merge): work done on one is
// never lost to a marker moved on the other.
//
// The files themselves are kept on the song record of each device: scoreBlob /
// scoreAt, and sheetFiles[id] = { blob, at, dirty (to be uploaded) }.
// Everywhere below, id null means settings.score.
import { scoreText, parseScore, formOnlyXml, truePoints } from './score.js';

export const sheetsOf = (song) => (song?.settings?.sheets || []).filter((s) => !s.gone);
export function shownId(song) {
  const all = sheetsOf(song), id = song?.settings?.sheet;
  if (all.some((s) => s.id === id)) return id;
  return song?.settings?.score ? null : all[0]?.id ?? null;
}
export const FIRST = 'form'; // the id of the sheet made from the chords: the same on every device
export const cfgOf = (song, id) => (id ? sheetsOf(song).find((s) => s.id === id) : song?.settings?.score) || null;
export const driveIdOf = (cfg) => cfg?.driveFileId || cfg?.bookId || null;

// The settings with some of one sheet's fields changed.
export function patched(settings, id, patch) {
  if (!id) return settings?.score ? { ...settings, score: { ...settings.score, ...patch } } : settings;
  return { ...settings, sheets: (settings?.sheets || []).map((s) => (s.id === id && !s.gone ? { ...s, ...patch, at: Date.now() } : s)) };
}
export const without = (settings, id) => ({ ...settings, sheet: null, sheets: (settings.sheets || []).map((s) => (s.id === id ? { id, gone: true, at: Date.now() } : s)) });

// Two devices' lists as one: for each sheet, what was changed last.
export function merge(a, b) {
  const out = new Map();
  for (const s of [...(a || []), ...(b || [])]) if (!out.has(s.id) || (s.at || 0) > (out.get(s.id).at || 0)) out.set(s.id, s);
  return [...out.values()];
}

export const fileOf = (song, id) => (id ? song.sheetFiles?.[id] || {} : { blob: song.scoreBlob || null, at: song.scoreAt || null });
// The cached files that still belong to `next` (the rest are fetched again).
export function keepFiles(files, before, next) {
  const out = {};
  for (const [id, f] of Object.entries(files || {})) {
    const a = (before || []).find((s) => s.id === id), b = (next || []).find((s) => s.id === id);
    if (b && !b.gone && (f.dirty || (a && a.savedAt === b.savedAt))) out[id] = f;
  }
  return out;
}

// What a sheet is called: on the buttons, in its file's name in Drive and in one
// that is exported. `notes`: whether the project's own file (id null) has notes in
// it, or only chords (null: not known yet).
export function sheetName(cfg, id, notes = null) {
  if (id) return cfg?.stem === null ? 'Chords' : `${cfg?.name || 'Notes'} transcription`;
  const part = / - ((?:.+ )?(?:chords|head|bassline|solo))$/i.exec(cfg?.name || '')?.[1];
  return part ? part[0].toUpperCase() + part.slice(1) : notes === false ? 'Chords' : 'Added sheet';
}

// A sheet's chords, kept with it: { name, xml (the chart without its notes, zipped),
// sync, form, tempo }. `fresh`: they were replaced, and the transcriber hasn't gone
// over the notes with them yet. null: that file has no chords.
export async function keepChart(blob, cfg) {
  const text = await scoreText(blob), parsed = parseScore(text);
  if (!parsed.chords.length) return null;
  const zipped = await new Response(new Blob([formOnlyXml(text)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  return { name: cfg.name, xml: btoa(Array.from(new Uint8Array(zipped), (b) => String.fromCharCode(b)).join('')), sync: cfg.sync || [], form: cfg.form !== false, tempo: parsed.tempo || null };
}
export async function chartText(chart) {
  const bytes = Uint8Array.from(atob(chart.xml), (c) => c.charCodeAt(0));
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}
export async function sameChart(a, b) {
  if (!a || !b) return !a && !b;
  const rest = (c) => JSON.stringify([c.sync.map((p) => [p.q, p.t]), c.form]);
  return rest(a) === rest(b) && (a.xml === b.xml || (await chartText(a)) === (await chartText(b)));
}
// Where the bars are, for sheet music added after the last one was removed: the sync
// points the latest transcription was written with, or those of what was removed. []: none.
export function keptSync(song) {
  const of = (s) => truePoints(s.chart?.sync?.length ? s.chart.sync : s.work?.seed, s.sync).map(({ q, t }) => ({ q, t }));
  return sheetsOf(song).slice().sort((a, b) => (b.at || 0) - (a.at || 0)).map(of).find((p) => p.length) || song.settings?.bars || [];
}

export const sheetFileName = (song, name, ext) => `${song} (${name}).${ext === 'mxl' ? 'mxl' : 'musicxml'}`;
export async function hasNotes(blob) {
  try { return blob ? /<pitch[\s>]/.test(await scoreText(blob)) : null; } catch { return null; }
}
