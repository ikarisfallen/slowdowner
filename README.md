# Slowdowner

A practice-focused audio player: **slow music down without changing pitch**, set
**A/B loop sections**, change **speed and pitch on the fly**, and **save loop
sections per song**. Runs as a PWA on laptop and Android (installs to the home
screen, works offline).

Built for learning songs by ear / transcription — the same job as The Great
Slowdowner or Music Speed Changer.

## Features

- Import MP3 / M4A / WAV / OGG / FLAC (stored locally in IndexedDB, offline-ready)
- Pitch-preserved time-stretch, 25%–150% speed
- Independent pitch shift, ±12 semitones
- Drag on the waveform to set an A/B loop; tap to seek
- Loop playback of a section
- Save multiple named sections per song; per-song speed/pitch/volume remembered
- Volume boost (up to 8×) with a limiter, for quiet stems (isolated bass/vocals)
- **Projects in Google Drive** — each song is a project: a folder in "Slowdowner" in your own
  Drive with its audio, markers, loops, settings and sheet music. Sign in with the same Google
  account on laptop + phone to share everything. See "Projects" and "Cloud sync" below.
- **Pins** — a pinned project stays at the top of the list; a box filters the list by name (both as in
  Practice Tracker).
- Keyboard: `Space` play/pause · `←`/`→` nudge (hold `Shift` = fine) · `A`/`B` loop points · `L` loop
- Android lock-screen / Bluetooth transport controls (MediaSession)
- **Record a take**: record yourself over the loop (any song, any speed). The take then
  plays along with the song at any speed (a red dot marks the one it was recorded at) and
  with any loop or none, with its own volume in Tracks; a red bar under the waveform shows
  the part it covers. With synced sheet music and a separate bass track, each
  note also gets a mark under the music: on time, ms late (+) or early (−) against the
  bass stem, `?` couldn't tell, `✕` not heard. Runs on the device (`src/gradeui.js`,
  `src/grade/`, `src/engines/stretch-buffer.js`).
- **Sheet music from the songbook**: *Songbook…* next to Sheet music lists the tunes in the shared
  `Songbook` folder of your Drive (filled by `cellobass-tools-utils/songbook`), each with its own files:
  chords, head, basslines, solos. *Add…* takes a MusicXML file instead.
- **One sheet per project**: line the chords up with the recording (*Sync*, then *Done*) and they become the
  project's own sheet: the form once, short enough to print. On screen it goes on, chorus after chorus, to the
  end of the recording. Notating writes the notes into that same sheet, only the choruses you pick, and
  *Export* gives it as one MusicXML file; along the recording the other choruses show just their chords.
  *Score | Chords* over the music only changes how it is shown: the staff, or an even grid of just the chords
  (up to 16 bars to a line, with its own bars-per-line setting). *Replace chords…* puts other chords in; the
  notes and the places of the bars stay. A file with notes of its own (a head, a written bass line) is shown
  as it is; one from the songbook follows the changes made to it there.
- **Lines that stay in step**: every line of the sheet music starts on a multiple of *Bars per line*. Where the
  bars are too crowded for that, that stretch is halved, and the next line is in step again.
- **Count-in**: four beats when you press play, when you go back to the start while playing, and before every repeat of a loop.
- **Notes written from the sound** (on a computer): *Notate* next to the sheet music takes one stem (the
  bass, or another that plays one note at a time), writes down its notes with the project's chords and sync
  points, and lets you correct them. *Choruses* (without chords: *Bars*) picks what goes in the sheet: a new
  one starts with the first chorus, and corrections in the others are kept. *Before bar 1* says what becomes
  of the bars before it (a vamp, say): hidden, one long rest with their number, or written in full. *Save to
  project* puts them in the project's sheet. If a file with notes of its own was added and lined up (*Sync*), it asks
  whether to start from those: they go in as written, fingerings and text included, in place of what is
  heard in those bars, only those bars go in the sheet, and saving puts it in the file's place. Without
  chords that go on to the end of the track, the project then shows just those bars too. A second stem gets
  a sheet of its own with the same chords; buttons over the music then switch between the two. *Time in the
  recording* (Parameters, Sheet layout) writes a small `@1:23` above every so many bars.

## Sound engine

Time-stretching uses **[Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/)**
(`signalsmith-stretch`) — a self-contained WASM/AudioWorklet engine with very
good quality, an exact playhead, and a permissive license. (Earlier versions
also shipped Rubber Band and SoundTouch for A/B comparison; Signalsmith won, so
they were removed.)

## Run it

```bash
npm install
npm run dev
```

The dev server prints a `Local` and a `Network` URL. Open the **Network** URL
(e.g. `http://192.168.0.186:5173`) on your Pixel while on the same Wi-Fi.

### Install on the phone (offline app)

For a real installable PWA with offline + a home-screen icon you need HTTPS (or
`localhost`). Easiest paths:

- **Build + host:** `npm run build` produces `dist/` — drop it on any static
  host (Netlify, Vercel, GitHub Pages, Cloudflare Pages). Open on the phone →
  browser menu → *Install app / Add to home screen*.
- **Local HTTPS preview:** `npm run preview` serves the built app on the LAN.
  Chrome allows install over `http://<lan-ip>` only in some cases; a hosted
  HTTPS URL is the reliable route.

## Projects

```
Slowdowner/
  Happy People/                    a project; the folder's name is its name
    Happy People_bass_split_by_lalalai.mp3       its stems …
    Happy People_no_bass_split_by_lalalai.mp3
    project.json                   markers, loops, settings, pinned, which sheet music
    Happy People (Bass notation).musicxml        its sheet (“Chords” while it has no notes yet)
  So What/
    So What.mp3                    … or one file for the whole song
    project.json
  slowdowner-library.json          EQ presets, and settings of songs without a project.json
```

- The folders are the truth: rename one, add stems, or drop in a new folder with audio, and the app follows at the
  next sync. With two stems or more, a file of the whole song beside them isn't used. Stems named by hand
  (`bass.mp3`, `drums.mp3`) work too.
- Sheet music with notes that was added is a tune in the songbook (`settings.score.bookId`, no copy in the folder) or a
  file in the folder (`driveFileId`). A single MusicXML file put in the folder by hand is picked up by itself.
- Audio lying loose in `Slowdowner` still works. The list then offers **Make folders…**, which shows what goes where and
  moves the files (nothing is copied or deleted), after saving the old settings file under another name. Files Slowdowner
  didn't upload itself need Google's leave to be moved; it is asked for that once and not kept.
- Versions before projects only see loose files: open the new version on every device before making folders.
- The project's sheet is a file in the folder, `<project> (Bass notation).musicxml`, one more per further stem
  (`settings.sheets`; see `src/sheets.js`). project.json also holds the edits made by hand and the chords, one
  time through the form (`chart`), so they can be
  taken up again on any computer. Two devices' notation is merged one by one, never overwritten whole.
- Deleting a project puts its folder in Drive's bin (30 days).

## Cloud sync (Google Drive)

One-time setup, then sign in on each device:

1. **Google Cloud Console** (console.cloud.google.com) → create a project.
2. **Enable the Drive API**: APIs & Services → Library → "Google Drive API" → Enable.
3. **OAuth consent screen**: External; add your Google account as a **test user**.
4. **Credentials** → Create Credentials → **OAuth client ID** → Web application →
   **Authorized JavaScript origins**: add `http://localhost:5173` (dev) and your
   deployed HTTPS URL. (No redirect URI needed — it uses the token flow.)
5. Copy the **Client ID**, paste it into the app's **Sync** panel → Save → **Connect**.

Scopes are `drive.readonly` (to see files you put there yourself, and the songbook) and
`drive.file` (to write its own). The Client ID lives in `localStorage`, never in the code.

## Architecture

- `src/engines/signalsmith.js` — the stretch engine adapter (rate, pitch,
  looping, position) behind a small `EngineController` interface.
- `src/drive.js` — Google Drive layer (GIS token auth + Drive REST): folders,
  upload/download, project.json and the manifest.
- `src/projects.js` — what a project is: brings the device in line with the folders, reads and
  writes each project.json, and makes folders for loose songs.
- `src/together.js` — one project changed on two devices: markers, loops and settings are brought
  together part by part, against what both had before. Only the same setting changed on both: the later one.
- `src/sheets.js` — a project's sheets, and which is on show. `src/onesheet.js` puts the bars that
  aren't in the file around those that are, for show, and other chords in a sheet that has notes.
- `src/chordgrid.js` — draws a sheet that has only chords.
- `transcribe.html`, `src/transcribe/` — the notation page (Notate). `main.js` ties it to the
  project; the rest came from the Bassline Transcriber (plain scripts on `window.BT`). Opened without a
  project it takes files, as it always did.
- `src/db.js` — IndexedDB: songs (with the original audio blob), saved loops,
  per-song settings.
- `src/waveform.js` — canvas waveform, playhead, loop region, tap/drag input.
- `src/main.js` — UI, transport, controls, MediaSession, persistence.

## Notes / next ideas

- `public/demo.wav` is a test tone used by a dev-only loader; safe to delete.
- Possible additions: waveform zoom for tight loops, loop-count / auto-speed-up
  drills, per-section pitch, cloud sync of the library.
