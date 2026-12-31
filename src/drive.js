// Google Drive sync layer.
//
// Uses Google Identity Services (GIS) for an OAuth access token, then plain
// REST calls to the Drive API with that token. In the "Slowdowner" folder each
// project has a folder of its own: its audio, its sheet music and project.json
// (markers, loops, settings). Beside them, one JSON manifest holds what belongs
// to no project (see projects.js). The Client ID is supplied by the user
// (stored in localStorage), never hardcoded.
const CLIENT_ID_KEY = 'gdrive_client_id';
const FOLDER_KEY = 'gdrive_folder_id';
const TOKEN_KEY = 'gdrive_token';
const ACCOUNT_KEY = 'gdrive_account'; // (which account was connected, so Google needn't ask)
const FOLDER_NAME = 'Slowdowner';
const MANIFEST_NAME = 'slowdowner-library.json';
// drive.readonly lets the app SEE audio files you drop into the folder yourself;
// drive.file lets it create/update its own uploads and the manifest.
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file';

let tokenClient = null;
let accessToken = null;
let tokenExpiry = 0;

// Restore a cached token so a page refresh doesn't force a new sign-in. Tokens
// last ~1h; within that window we reuse it, and after it we try a silent
// refresh before prompting.
(function restoreToken() {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (raw) {
      const t = JSON.parse(raw);
      if (t && t.token && t.expiry > Date.now()) { accessToken = t.token; tokenExpiry = t.expiry; }
    }
  } catch {}
})();

function storeToken() {
  try { localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: accessToken, expiry: tokenExpiry })); } catch {}
}
function clearToken() {
  accessToken = null;
  tokenExpiry = 0;
  try { localStorage.removeItem(TOKEN_KEY); } catch {}
}

export function getClientId() {
  try { return localStorage.getItem(CLIENT_ID_KEY) || ''; } catch { return ''; }
}
export function setClientId(id) {
  try { localStorage.setItem(CLIENT_ID_KEY, (id || '').trim()); } catch {}
}
export function isConnected() {
  return !!accessToken && Date.now() < tokenExpiry;
}

export function loadGis() {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.oauth2) return resolve();
    const existing = document.querySelector('script[data-gis]');
    if (existing) { existing.addEventListener('load', () => resolve()); return; }
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    s.dataset.gis = '1';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not load Google sign-in (offline?)'));
    document.head.appendChild(s);
  });
}

// Google asks for the account and the permission only when it has to: the first time,
// and after disconnecting. After that its window closes by itself. (It does open one,
// so this has to come from a tap.)
const account = () => { try { return localStorage.getItem(ACCOUNT_KEY) || ''; } catch { return ''; } };
export async function connect() {
  const clientId = getClientId();
  if (!clientId) throw new Error('Set your Google Client ID first');
  await loadGis();
  return new Promise((resolve, reject) => {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      ...(account() ? { login_hint: account() } : {}),
      callback: (resp) => {
        if (resp.error) { reject(new Error(resp.error)); return; }
        accessToken = resp.access_token;
        tokenExpiry = Date.now() + (resp.expires_in - 60) * 1000;
        storeToken();
        if (!account()) about().then((a) => a.user?.emailAddress && localStorage.setItem(ACCOUNT_KEY, a.user.emailAddress)).catch(() => {});
        resolve(resp);
      },
      error_callback: (err) => reject(new Error(err?.type || 'sign-in cancelled')),
    });
    tokenClient.requestAccessToken({ prompt: '' });
  });
}

export function disconnect() {
  try {
    if (accessToken && window.google?.accounts?.oauth2) {
      window.google.accounts.oauth2.revoke(accessToken, () => {});
    }
  } catch {}
  clearToken();
  try { localStorage.removeItem(ACCOUNT_KEY); } catch {} // (another one can be picked)
}

async function ensureToken() {
  if (isConnected()) return accessToken;
  await connect();
  return accessToken;
}

async function api(url, opts = {}, retry = true) {
  const token = await ensureToken();
  const res = await fetch(url, {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) {
    // token expired or revoked — drop it; the user reconnects with one click
    // (a purely client-side app can't silently refresh without popping a window)
    clearToken();
    throw new Error('Drive session expired — click Connect');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Drive ${res.status}: ${body.slice(0, 200)}`);
  }
  return res;
}

const enc = encodeURIComponent;

export async function ensureFolder() {
  let id = null;
  try { id = localStorage.getItem(FOLDER_KEY); } catch {}
  if (id) {
    try {
      const r = await api(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,trashed`);
      const j = await r.json();
      if (!j.trashed) return id;
    } catch { /* fall through and re-find */ }
    id = null;
  }
  const q = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const r = await api(`https://www.googleapis.com/drive/v3/files?q=${enc(q)}&fields=files(id,name)&spaces=drive`);
  const j = await r.json();
  if (j.files?.length) {
    id = j.files[0].id;
  } else {
    const cr = await api('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    id = (await cr.json()).id;
  }
  try { localStorage.setItem(FOLDER_KEY, id); } catch {}
  return id;
}

// (into a project's folder, or beside them when none is given)
export async function uploadFile(name, blob, mimeType = 'audio/mpeg', folder = null) {
  const metadata = { name, parents: [folder || (await ensureFolder())], mimeType };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', blob);
  const r = await api(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',
    { method: 'POST', body: form }
  );
  return (await r.json()).id;
}

// New content for a file the app uploaded before. → its modifiedTime
export async function updateFile(id, blob, mimeType) {
  const r = await api(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media&fields=id,modifiedTime`, { method: 'PATCH', headers: { 'Content-Type': mimeType }, body: blob });
  return (await r.json()).modifiedTime;
}

// onProgress(bytes so far, bytes in all or 0 when not known)
export async function downloadFile(fileId, onProgress) {
  const r = await api(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
  if (!onProgress || !r.body) return await r.blob();
  const total = Number(r.headers.get('Content-Length')) || 0, reader = r.body.getReader(), parts = [];
  for (let got = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    onProgress((got += value.length), total);
  }
  return new Blob(parts, { type: r.headers.get('Content-Type') || '' });
}

// Storage quota for the signed-in account (shared across Drive/Gmail/Photos).
// { limit, usage, usageInDrive } in bytes; limit is absent for unlimited plans.
export async function about() {
  const r = await api('https://www.googleapis.com/drive/v3/about?fields=storageQuota,user');
  return await r.json();
}
export function isQuotaError(e) {
  return /storageQuotaExceeded|quotaExceeded|storage quota/i.test(e?.message || '');
}

const FOLDER_TYPE = 'application/vnd.google-apps.folder';
export const PROJECT_NAME = 'project.json';
const isAudio = (f) => /^audio\//.test(f.mimeType || '') || /\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(f.name);
const isScore = (f) => /\.(musicxml|mxl)$/i.test(f.name);

// Everything in these folders (all pages of it; 40 folders to a question).
async function inside(ids) {
  const some = [];
  for (let i = 0; i < ids.length; i += 40) {
    const q = `(${ids.slice(i, i + 40).map((id) => `'${id}' in parents`).join(' or ')}) and trashed=false`;
    some.push((async () => {
      const files = [];
      let page = '';
      do {
        const r = await api(`https://www.googleapis.com/drive/v3/files?q=${enc(q)}&fields=nextPageToken,files(id,name,mimeType,parents,modifiedTime,isAppAuthorized)&spaces=drive&pageSize=1000${page && '&pageToken=' + enc(page)}`);
        const j = await r.json();
        files.push(...(j.files || []));
        page = j.nextPageToken || '';
      } while (page);
      return files;
    })());
  }
  return (await Promise.all(some)).flat();
}

// What the Slowdowner folder holds: its projects (a folder with audio in it),
// and the files lying loose beside them.
// → { projects: [{ id, name, audio, scores, json }], loose: { audio, scores } }
export async function listLibrary() {
  const top = await inside([await ensureFolder()]);
  const folders = top.filter((f) => f.mimeType === FOLDER_TYPE);
  const kids = folders.length ? await inside(folders.map((f) => f.id)) : [];
  const projects = folders.map((d) => {
    const mine = kids.filter((f) => f.parents?.includes(d.id));
    return { id: d.id, name: d.name, audio: mine.filter(isAudio), scores: mine.filter(isScore), json: mine.find((f) => f.name === PROJECT_NAME) || null };
  });
  return { projects, loose: { audio: top.filter(isAudio), scores: top.filter(isScore) } };
}

// Is the file still in Drive? (The lists above can lag behind a move for a
// moment; asking for the file itself doesn't.) Any other trouble counts as yes.
export async function exists(id) {
  try {
    return !(await (await api(`https://www.googleapis.com/drive/v3/files/${id}?fields=trashed`)).json()).trashed;
  } catch (e) { return !/^Drive 404/.test(e.message); }
}
export async function modifiedTime(id) {
  return (await (await api(`https://www.googleapis.com/drive/v3/files/${id}?fields=modifiedTime`)).json()).modifiedTime;
}

export async function createProjectFolder(name) {
  const r = await api('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_TYPE, parents: [await ensureFolder()] }),
  });
  return (await r.json()).id;
}

export async function readJson(id) {
  return await (await api(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).json();
}
// Write project.json: over the one with this id, else a new one in the folder.
// → { id, modifiedTime }
export async function writeProject(folder, id, obj) {
  const body = JSON.stringify(obj, null, 1), type = 'application/json';
  if (id) {
    const r = await api(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media&fields=id,modifiedTime`, { method: 'PATCH', headers: { 'Content-Type': type }, body });
    return await r.json();
  }
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name: PROJECT_NAME, parents: [folder], mimeType: type })], { type }));
  form.append('file', new Blob([body], { type }));
  return await (await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime', { method: 'POST', body: form })).json();
}

// Leave to move files the app didn't upload itself (dropped in by hand). Asked
// for once, when they are put into folders, and never kept: the everyday
// sign-in can only change the app's own files. Call it from a click (it opens
// Google's window).
export async function askToMove() {
  await loadGis();
  return new Promise((resolve, reject) => {
    window.google.accounts.oauth2.initTokenClient({
      client_id: getClientId(),
      scope: 'https://www.googleapis.com/auth/drive',
      include_granted_scopes: false,
      callback: (r) => (r.error ? reject(new Error(r.error)) : resolve(r.access_token)),
      error_callback: (e) => reject(new Error(e?.type || 'sign-in cancelled')),
    }).requestAccessToken({ prompt: '' });
  });
}
// Move a file from the Slowdowner folder into a project's folder. It stays the
// same file (same id): nothing is copied or uploaded again.
export async function moveFile(id, folder, token = null) {
  const url = `https://www.googleapis.com/drive/v3/files/${id}?addParents=${folder}&removeParents=${await ensureFolder()}&fields=id`;
  const opts = { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  if (!token) return void (await api(url, opts));
  const r = await fetch(url, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`Drive ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
}

// Another name for a file of the app's own. (Its time stays: what's in it is the same.)
export async function renameFile(f, name) {
  await api(`https://www.googleapis.com/drive/v3/files/${f.id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, modifiedTime: f.modifiedTime }) });
}

// To Drive's bin (30 days), with all that's in it.
export async function trash(id) {
  await api(`https://www.googleapis.com/drive/v3/files/${id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"trashed":true}' });
}

// The songbook: a folder shared by the practice apps, with songbook.json (the
// list) and a folder per song holding its MusicXML files: "<title> - Chords",
// "- Head", "- <player> Bassline", "- <player> Solo". (Files beside the list,
// in no song's folder, count too.) Filled by cellobass-tools-utils/songbook;
// only read here. Found by its list, as any folder may be called "Songbook".
// → [{ title, files: [{ id, part, fingering }] }], or null when there is no
// songbook.
export async function listSongbook() {
  const q = "name='songbook.json' and 'me' in owners and trashed=false";
  const r = await api(`https://www.googleapis.com/drive/v3/files?q=${enc(q)}&fields=files(id,parents)&orderBy=createdTime&spaces=drive`);
  const book = (await r.json()).files?.find((f) => f.parents?.length);
  if (!book) return null;
  const rows = (await (await api(`https://www.googleapis.com/drive/v3/files/${book.id}?alt=media`)).json()).tunes || [];
  const top = await inside([book.parents[0]]);
  const folders = new Map(top.filter((f) => f.mimeType === FOLDER_TYPE).map((f) => [f.id, f.name]));
  const files = top.concat(await inside([...folders.keys()]));
  // what's in the folder counts: a file dropped in by hand has no row in the list, only its name
  const tunes = new Map();
  for (const f of files) {
    if (!/\.(musicxml|mxl)$/i.test(f.name)) continue;
    const name = f.name.replace(/\.\w+$/, ''), m = name.match(/^(.+?) - ((?:.+ )?(?:chords|head|bassline|solo))$/i);
    const row = rows.find((t) => t.files?.some((x) => x.file === f.name));
    const folder = folders.get(f.parents?.[0]); // (a file with a name of its own belongs to the song whose folder it's in)
    const title = row?.title || folder || (m ? m[1] : name);
    if (!tunes.has(title)) tunes.set(title, { title, files: [] });
    tunes.get(title).files.push({ id: f.id, part: m ? m[2] : folder && name !== folder ? name.replace(`${folder} - `, '') : 'Sheet music', fingering: !!row?.files.find((x) => x.file === f.name).fingering });
  }
  const order = (p) => ['chords', 'head'].indexOf(p.toLowerCase()) >>> 0; // chords, head, then the rest
  const out = [...tunes.values()].sort((a, b) => a.title.localeCompare(b.title));
  for (const t of out) t.files.sort((a, b) => order(a.part) - order(b.part) || a.part.localeCompare(b.part));
  return out;
}

export async function deleteFile(fileId) {
  try { await api(`https://www.googleapis.com/drive/v3/files/${fileId}`, { method: 'DELETE' }); } catch {}
}

async function findManifestId() {
  const folderId = await ensureFolder();
  const q = `name='${MANIFEST_NAME}' and '${folderId}' in parents and trashed=false`;
  const r = await api(`https://www.googleapis.com/drive/v3/files?q=${enc(q)}&fields=files(id)&spaces=drive`);
  const j = await r.json();
  return j.files?.[0]?.id || null;
}

export async function readManifest() {
  const id = await findManifestId();
  if (!id) return null;
  const r = await api(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  return await r.json();
}

// A copy of the manifest as it was, under another name (made once).
export async function backupManifest(name) {
  const q = `name='${name}' and '${await ensureFolder()}' in parents and trashed=false`;
  const r = await api(`https://www.googleapis.com/drive/v3/files?q=${enc(q)}&fields=files(id)&spaces=drive`);
  if ((await r.json()).files?.length) return;
  const id = await findManifestId();
  if (id) await uploadFile(name, await downloadFile(id), 'application/json');
}

export async function writeManifest(obj) {
  const body = JSON.stringify(obj);
  const id = await findManifestId();
  if (id) {
    await api(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
  } else {
    const folderId = await ensureFolder();
    const metadata = { name: MANIFEST_NAME, parents: [folderId], mimeType: 'application/json' };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([body], { type: 'application/json' }));
    await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
      method: 'POST',
      body: form,
    });
  }
}
