// Takes: record yourself over the loop (or from the playhead when the loop is
// off). The take then plays along whenever the song does, until the next one
// replaces it. With synced sheet music and a separate bass track, each note also
// gets a mark under the music for its timing.
// Recording lives in grade/recorder.js, the comparison in grade/grade.js (run
// in a worker); this file is the controls and the bookkeeping between them.
import { openMic, startRecording, measureDelay } from './grade/recorder.js';
import { scoreNotes } from './score.js';
import { stretchBuffer } from './engines/stretch-buffer.js';

export const IN_TIME = 30; // ms, at full speed
// Slowed down, the beats are further apart and the same slip is a smaller part
// of one: the allowance widens with them, up to 60 ms (about where two notes
// stop sounding together).
export const inTime = (speed) => Math.round(Math.min(60, Math.max(IN_TIME, IN_TIME / (speed || 1))));
const MAX_TAKE = 300; // s
const KEEP_SPEEDS = 5; // how many speeds of a take to keep ready
const LONG_LOOP = 60; // s; up to here a loop's take is one looped buffer
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };

// app: { state, getScoreView, startPlayback(from), stopPlayback(), graphPosition(), outputDelay(), toast,
//   countingIn(), ensureRunning(), moveTo(pos), restartAt(pos), mixChanged(), row(opts),
//   showTake({ start, end } | null) }
export function createGrader(app) {
  const { state } = app;
  const $ = (s) => document.querySelector(s);
  let mode = 'idle'; // idle | opening | recording | grading | measuring
  let take = null; // while recording: { mic, rec, segments, key, from, offCount, okAt }
  let result = null; // { notes (with m, q; the time round on show), inTime, leak }
  let message = '', delayMessage = '';
  let gen = 0; // (a new song makes work in progress void)
  let scoreRev = 0; // (other sheet music: grading in progress is void, the take isn't)
  const tunings = new Map(); // song id → semitones
  let heardTake = null; // the graded take: { sound (speed → its AudioBuffer, null = failed), span (s of song), level, loop, from, to (where it ends in the song), speed, pitch }
  let player = null; // while the song plays: { ctx, at, pos, speed, loop (when and how it was started), take, srcs, gain }
  let making = false, makeTimer = 0; // (its sound at another speed)
  let okAt = 0, offCount = 0; // (when it was last seen in step with the song)
  const mix = { volume: Number(localStorage.getItem('takeVolume') ?? 1), muted: false }; // how loud your take plays
  let takeRow = null;

  // ---- the device's delay, per input ----
  const delays = () => { try { return JSON.parse(localStorage.getItem('gradeDelays')) || {}; } catch { return {}; } };
  // { delay (s), known }: measured, or a guess from what the browser reports
  function delayFor(mic) {
    const d = delays()[mic.deviceId || 'default'], out = app.outputDelay();
    // (measured with another output, e.g. since switched to Bluetooth: void)
    if (d && Math.abs((d.out || 0) - out) < 0.03) return { delay: d.delay, known: true };
    return { delay: out + (mic.latency || 0.01), known: false };
  }

  // the input in use: the one picked, else the last one opened
  const micId = () => {
    const d = delays(), last = localStorage.getItem('gradeMic') || localStorage.getItem('gradeLastMic');
    return last && d[last] ? last : last || Object.keys(d).pop() || 'default';
  };

  // ---- what grading needs ----
  const bassIndex = () => state.tracks.findIndex((t) => t.stem === 'bass');
  // Why a take over [from, to] can't be graded ('' = it can).
  function ungradable(from, to) {
    if (!state.score) return state.song?.settings?.score || state.song?.settings?.sheets?.some((s) => !s.gone) ? 'the sheet music isn’t loaded' : 'this song has no sheet music';
    if (!state.score.map) return 'the sheet music isn’t lined up with the recording yet (Sync, above the music)';
    if (bassIndex() < 0) return 'this song has no separate bass track';
    if (!songNotes().some((n) => n.t >= from - 0.05 && n.t < to)) return 'the sheet music has no notes here';
    return '';
  }
  // The score's notes with their song times (from the sync points).
  function songNotes() {
    const { parsed, map } = state.score;
    return scoreNotes(parsed).map((n, id) => {
      const t = map.qToTime(n.q);
      return { ...n, id, t, d: map.qToTime(n.q + n.d) - t };
    });
  }

  // ---- recording ----
  const settingsKey = () => JSON.stringify([state.speed, state.pitch, state.loopOn && state.draftLoop]);

  async function openInput() {
    const mic = await openMic(localStorage.getItem('gradeMic') || '');
    localStorage.setItem('gradeLastMic', mic.deviceId || 'default');
    listInputs(mic.deviceId);
    return mic;
  }
  const micError = (e) => (e.name === 'NotAllowedError' ? 'Recording needs permission to use the microphone.'
    : e.name === 'NotFoundError' ? 'No microphone or audio input found.' : `Couldn’t record: ${e.message}`);

  async function record() {
    if (mode === 'recording') { app.stopPlayback(); return; }
    if (mode !== 'idle' || !state.engine) return;
    const loop = state.loopOn && state.draftLoop ? { ...state.draftLoop } : null;
    const from = loop ? loop.start : state.engine.getPosition();
    const mine = gen;
    app.stopPlayback();
    clearTake();
    setMode('opening', 'Opening the microphone…');
    let mic = null;
    try {
      mic = await openInput();
      const tap = state.engine?.tracks[bassIndex()]?.engine.outputNode || null;
      const rec = await startRecording(state.audioCtx, mic, tap, state.limiter);
      if (mine !== gen) { mic.close(); rec.stop().catch(() => {}); return; }
      take = { mic, rec, loop, from, segments: [], key: settingsKey(), offCount: 0, okAt: 0, speed: state.speed, pitch: state.pitch, ctx: state.audioCtx };
      setMode('recording', loop ? 'Recording: play along as many times round as you like, then press pause.' : 'Recording: play along, then press pause.');
      await app.startPlayback(from);
    } catch (e) {
      console.error('Recording failed:', e);
      mic?.close();
      take = null;
      if (mine === gen) setMode('idle', micError(e));
    }
  }

  // Told by the player: playback started (audio-clock time, song time) / paused.
  function started(at, pos) {
    if (take) take.segments.push({ at, pos, end: null });
    else startTake(at, pos);
  }
  function paused(at) {
    dropPlayer();
    const s = take?.segments[take.segments.length - 1];
    if (s && s.end == null) s.end = at;
  }
  // Every frame. While recording: a changed speed, pitch or loop, or a jump, ends
  // the take there.
  function check() {
    if (mode !== 'recording' || !take) { follow(); return; }
    const seg = take.segments[take.segments.length - 1], now = take.ctx.currentTime;
    if (seg && !app.countingIn()) { // (the bar under the waveform grows along)
      const to = seg.pos + (now - seg.at) * take.speed;
      take.to = Math.max(take.to ?? take.from, take.loop ? Math.min(to, take.loop.end) : to);
      app.showTake({ start: take.from, end: take.to });
    }
    if (take.key !== settingsKey()) { interrupt('the speed, pitch or loop changed'); return; }
    if (!seg || seg.end != null || now < seg.at + 0.3) return;
    let want = seg.pos + (now - seg.at) * take.speed, off;
    const L = take.loop;
    if (L) {
      const len = L.end - L.start;
      if (want > L.end) want = L.start + ((want - L.start) % len);
      off = Math.abs(app.graphPosition() - want);
      off = Math.min(off, Math.abs(len - off));
    } else off = Math.abs(app.graphPosition() - want);
    // (out of place for a moment is only a late position report)
    if (off < 0.3) { take.offCount = 0; take.okAt = now; } else if (++take.offCount > 2 && now - take.okAt > 0.2) interrupt('the playhead moved');
    if (now - take.segments[0].at > MAX_TAKE) app.stopPlayback();
  }
  function interrupt(why) {
    if (mode !== 'recording' || !take) return;
    const seg = take.segments[take.segments.length - 1];
    if (seg && seg.end == null) seg.end = Math.max(seg.at, Math.min(take.ctx.currentTime, take.okAt || seg.at));
    app.toast(`Recording stopped: ${why}`);
    app.stopPlayback();
  }

  // Playback stopped: that's the take.
  async function finish() {
    if (mode !== 'recording' || !take) return;
    const t = take, mine = gen;
    setMode('grading', 'Getting your take ready…');
    await new Promise((r) => setTimeout(r, 600)); // (the last note is still on its way in)
    take = null;
    let audio;
    try {
      audio = await t.rec.stop();
    } catch (e) {
      if (mine === gen) setMode('idle', `Couldn’t record: ${e.message}`);
      return;
    } finally {
      t.mic.close();
    }
    if (mine !== gen) return;
    const segments = t.segments.filter((s) => s.end != null && s.end - s.at > 1).map((s) => ({ at: s.at - audio.start, end: s.end - audio.start, pos: s.pos }));
    if (!segments.length) { setMode('idle', 'That take was too short to keep.'); return; }
    let peak = 0;
    for (let i = 0; i < audio.mic.length; i += 3) peak = Math.max(peak, Math.abs(audio.mic[i]));
    if (peak < 0.004) { setMode('idle', 'Hardly any sound came in. Check that the right input is picked and turned up.'); return; }
    const sound = audio.mic.slice(); // (the worker takes the original)
    const end = Math.max(...segments.map((s) => s.end));
    const to = t.loop ? t.loop.end : Math.max(...segments.map((s) => s.pos + (s.end - s.at) * t.speed));
    const { delay, known } = delayFor(t.mic), old = delays()[t.mic.deviceId || 'default'];
    const level = takeLevel(t.from, to, sound), why = ungradable(t.from, to), rev = scoreRev;
    let start = null, note = '', leak = null, graded = false;
    if (!why) {
      try {
        const input = gradingInput(t, segments, audio, to);
        const { result: r, error } = await runWorker(input.data, input.transfer);
        if (mine !== gen) return;
        if (error) throw new Error(error);
        leak = r.leak;
        tunings.set(state.song.id, r.tuning / 100);
        if (!r.passes) throw new Error('none of the notes could be matched');
        if (rev !== scoreRev) throw new Error('the sheet music changed');
        start = r.starts[showResult(r, input.byId, t.speed)];
        graded = true;
      } catch (e) {
        console.error('Grading failed:', e);
        if (mine !== gen) return;
        note = `Couldn’t grade that take: ${e.message}.`;
      }
    } else {
      note = `Not graded: ${why}.`;
      const { result: r } = await runWorker({ rate: audio.rate, take: audio.mic, out: audio.out }, [audio.mic, audio.out].filter(Boolean).map((x) => x.buffer)).catch(() => ({}));
      if (mine !== gen) return;
      leak = r?.leak;
    }
    if (!graded) {
      result = { notes: [], leak };
      start = passStart(t, segments) + delay;
    }
    if (old && !known) note += ` Your measured delay (${Math.round(old.delay * 1000)} ms) wasn’t used: the sound now goes to another output. Measure it again (in Tracks) to get early and late right.`;
    else if (!known && !graded) note += ' It may play back a little early or late until you measure the delay (in Tracks).';
    const own = cutPass(sound, audio.rate, t, start, end);
    heardTake = { sound: new Map([[t.speed, own]]), span: t.loop ? t.loop.end - t.loop.start : own.duration * t.speed, level, loop: t.loop, from: t.from, to: t.loop ? Math.min(to, t.loop.start + (end + delay - start) * t.speed) : to, speed: t.speed, pitch: t.pitch };
    setMode('idle', note.trim());
    if (!state.playing) app.moveTo(t.from); // (ready to hear it)
  }

  // Where in the recording (s, before the delay) the last complete time round begins.
  function passStart(t, segments) {
    if (!t.loop) return segments[0].at;
    const len = (t.loop.end - t.loop.start) / t.speed, rounds = [];
    for (const s of segments) {
      for (let at = s.at + (t.loop.start - s.pos) / t.speed; at < s.end - 0.3; at += len) rounds.push({ at, got: Math.min(len, s.end - at) });
    }
    const full = Math.max(...rounds.map((r) => r.got));
    return rounds.filter((r) => r.got >= 0.9 * full).pop()?.at ?? segments[0].at;
  }
  // Your take plays back about as loud as the bass track (without one: a bit
  // under the whole song).
  function takeLevel(from, to, sound) {
    const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
    const bi = bassIndex(), tracks = bi >= 0 ? [state.tracks[bi]] : state.tracks;
    const song = Math.hypot(...tracks.map((x) => rms(mono([x.buffer], from, to)))) * (bi >= 0 ? 1 : 0.6);
    return Math.min(40, Math.max(0.2, song / (rms(sound) || 1)));
  }

  const mono = (buffers, t0, t1) => {
    const rate = buffers[0].sampleRate, a = Math.max(0, Math.round(t0 * rate)), b = Math.min(buffers[0].length, Math.round(t1 * rate));
    const out = new Float32Array(Math.max(0, b - a));
    for (const buf of buffers) {
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const x = buf.getChannelData(c), w = 1 / buf.numberOfChannels;
        for (let i = a; i < Math.min(b, x.length); i++) out[i - a] += x[i] * w;
      }
    }
    return out;
  };
  function gradingInput(t, segments, audio, to) {
    const bi = bassIndex(), bass = state.tracks[bi].buffer, dur = bass.duration;
    const refStart = Math.max(0, t.from - 12), refEnd = Math.min(dur, to + 12);
    const ref = mono([bass], refStart, refEnd);
    const all = songNotes(), byId = new Map(all.map((n) => [n.id, n]));
    const { delay, known } = delayFor(t.mic);
    const data = {
      rate: audio.rate, ref, refStart, take: audio.mic, tap: audio.tap, out: audio.out, segments, loop: t.loop, speed: t.speed, pitch: t.pitch,
      notes: all.filter((n) => n.t > refStart + 0.3 && n.t < refEnd - 0.3).map(({ id, t: at, d, midi }) => ({ id, t: at, d, midi })),
      delay, delayKnown: known, tuning: tunings.get(state.song.id),
    };
    const transfer = [ref.buffer, audio.mic.buffer, ...[audio.tap, audio.out].filter(Boolean).map((x) => x.buffer)];
    if (data.tuning == null) {
      // the band's tuning (the other stems; else the bass itself)
      const band = state.tracks.filter((_, i) => i !== bi).map((x) => x.buffer), from = band.length ? band : [bass];
      data.tuningPieces = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85].map((f) => mono(from, f * dur, f * dur + 10));
      transfer.push(...data.tuningPieces.map((x) => x.buffer));
    }
    return { data, transfer, byId };
  }
  function runWorker(data, transfer) {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./grade/worker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => { w.terminate(); resolve(e.data); };
      w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'the grader stopped')); };
      w.postMessage(data, transfer);
    });
  }

  // ---- playing it back ----
  // The take goes along with the song: each time the player starts (play, after
  // a count-in, a jump) it's lined up with the song on the audio clock, wherever
  // the two overlap: with the loop off, on, or another one. At another speed it's
  // slowed down or sped up like the song (made once per speed, see prepare). Only
  // the pitch has to be the one it was recorded with.
  function cutPass(audio, rate, t, start, end) { // the time round that's on show
    const span = t.loop ? (t.loop.end - t.loop.start) / t.speed : end - start + 0.5;
    const buffer = new AudioBuffer({ length: Math.round(span * rate), sampleRate: rate }), out = buffer.getChannelData(0);
    const a = Math.round(start * rate), fade = Math.round(0.005 * rate), len = Math.min(out.length, audio.length - a);
    for (let j = Math.max(0, -a); j < len; j++) out[j] = audio[a + j] * Math.min(1, j / fade, (len - j) / fade);
    return buffer;
  }
  const settingsFit = () => !!heardTake && heardTake.pitch === state.pitch;
  const fits = () => settingsFit() && !!heardTake.sound.get(state.speed);
  // Get the take ready for the speed that's set (once you've stopped changing it).
  function prepare() {
    clearTimeout(makeTimer);
    if (making || !settingsFit() || heardTake.sound.has(state.speed)) return;
    makeTimer = setTimeout(async () => {
      const T = heardTake, speed = state.speed;
      if (making || !T || T.sound.has(speed)) return;
      making = true;
      let made = null;
      try { made = await stretchBuffer(T.sound.get(T.speed), speed / T.speed); } catch (e) { console.error('The take at another speed failed:', e); }
      making = false;
      T.sound.set(speed, made);
      for (const k of T.sound.keys()) if (T.sound.size > KEEP_SPEEDS && k !== T.speed && k !== state.speed) T.sound.delete(k);
      sync(); // (and on to the next, if the speed changed meanwhile)
    }, 200);
  }
  const takeGain = () => (mix.muted ? 0 : mix.volume * (heardTake?.level ?? 1));
  const takeStart = () => (heardTake.loop ? heardTake.loop.start : heardTake.from);
  const takeEnd = () => (heardTake.loop ? heardTake.loop.end : heardTake.from + heardTake.span);

  const loopNow = () => (state.loopOn && state.draftLoop ? { ...state.draftLoop } : null);
  const sameLoop = (a, b) => (a && b ? a.start === b.start && a.end === b.end : !a && !b);
  // Will any of the take be heard, playing on from song time `pos`?
  function comingUp(pos) {
    const L = loopNow(), A = takeStart(), B = takeEnd();
    if (!L || pos >= L.end) return pos < B - 0.05;
    return (A < L.end - 0.05 && B > L.start + 0.05) || pos < Math.min(B, L.start) - 0.05;
  }

  // The take over one time round loop L (s, at the speed that's set), silent
  // where it doesn't reach: played as a loop it stays in step with the song.
  function roundOf(L) {
    const T = heardTake, sound = T.sound.get(state.speed);
    if (sameLoop(L, T.loop)) return sound;
    const key = `${state.speed}|${L.start}|${L.end}`;
    if (T.round?.key === key) return T.round.buffer;
    const rate = sound.sampleRate, x = sound.getChannelData(0), n = Math.round(((L.end - L.start) / state.speed) * rate);
    const buffer = new AudioBuffer({ length: n, sampleRate: rate }), out = buffer.getChannelData(0);
    const shift = Math.round(((takeStart() - L.start) / state.speed) * rate); // (where the take starts in the round)
    const a = Math.max(0, shift), b = Math.min(n, shift + x.length), fade = Math.round(0.005 * rate);
    for (let i = a; i < b; i++) out[i] = x[i - shift] * Math.min(1, (i - a) / fade, (b - i) / fade);
    T.round = { key, buffer };
    return buffer;
  }

  // The song plays on from `pos` at audio-clock time `at`: line the take up with
  // it. joining: the song was playing already (so ease in).
  function startTake(at, pos, joining = false) {
    dropPlayer(joining ? at : null);
    const ctx = state.audioCtx, speed = state.speed, L = loopNow();
    okAt = at; offCount = 0;
    if (!ctx) return;
    player = { ctx, at, pos, speed, loop: L, take: null, srcs: [], gain: null };
    if (!fits()) return;
    const gain = ctx.createGain(), A = takeStart(), B = takeEnd();
    player.take = heardTake;
    player.gain = gain;
    if (joining) {
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(takeGain(), at + 0.01);
    } else gain.gain.value = takeGain();
    gain.connect(state.gain); // (after the EQ: that's for the song)
    const add = (buffer) => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(gain);
      player.srcs.push(src);
      return src;
    };
    // the take between song times a and b, `later` s of song after the first time there
    const play = (a, b, later = 0) => {
      a = Math.max(a, A);
      if (!later) a = Math.max(a, pos);
      b = Math.min(b, B);
      if (b - a > 0.02) add(heardTake.sound.get(speed)).start(at + (a + later - pos) / speed, (a - A) / speed, (b - a) / speed);
    };
    if (!L || pos >= L.end) { play(pos, B); return; }
    play(pos, L.start); // (on the way into the loop)
    if (A >= L.end || B <= L.start) return;
    const len = L.end - L.start;
    if (len / speed <= LONG_LOOP) {
      const src = add(roundOf(L));
      src.loop = true;
      src.start(at + Math.max(0, L.start - pos) / speed, Math.max(0, pos - L.start) / speed);
    } else for (let k = 0; k < 30; k++) play(L.start, L.end, k * len); // (a whole song's worth of silence is a lot of memory)
  }
  // at: fade out by then; else stop now.
  function dropPlayer(at = null) {
    const p = player;
    player = null;
    if (!p?.gain) return;
    if (at != null) {
      p.gain.gain.setValueAtTime(p.gain.gain.value, Math.max(p.ctx.currentTime, at - 0.01));
      p.gain.gain.linearRampToValueAtTime(0, at);
    }
    for (const s of p.srcs) { try { if (at != null) s.stop(at); else s.stop(); } catch {} }
    const cut = () => { for (const s of p.srcs) { try { s.disconnect(); } catch {} } try { p.gain.disconnect(); } catch {} };
    if (at != null) setTimeout(cut, 200); else cut();
  }
  // Where the song is at audio-clock time t, going by when it was started.
  function songAt(t) {
    const { at, pos, speed, loop: L } = player, p = pos + (t - at) * speed;
    return L && p > L.end && pos < L.end ? L.start + ((p - L.start) % (L.end - L.start)) : p;
  }
  // Every frame. Another loop, or the take's own pitch again: line the take up
  // anew. After a jump or at another speed, start the two together again. (Out
  // of place for a moment is only a late position report.)
  function follow() {
    if (player && (player.ctx !== state.audioCtx || player.speed !== state.speed)) dropPlayer();
    if (player?.take && !fits()) { const { at, pos } = player; startTake(at, pos); } // (silent; keeps the time)
    if (!state.playing || !fits() || app.countingIn()) return;
    const now = app.graphPosition(), clock = state.audioCtx.currentTime;
    if (!player) {
      if (comingUp(now)) app.restartAt(Math.max(0, now));
      return;
    }
    if (player.take !== heardTake || !sameLoop(player.loop, loopNow())) {
      const at = Math.max(player.at, clock + 0.03);
      startTake(at, songAt(at), true);
      return;
    }
    if (clock - player.at < 0.3) return;
    let off = Math.abs(now - songAt(clock));
    if (player.loop) off = Math.min(off, Math.abs(player.loop.end - player.loop.start - off));
    if (off < 0.15) { okAt = clock; offCount = 0; return; }
    if (++offCount > 1 && clock - okAt > 0.1) { if (comingUp(now)) app.restartAt(Math.max(0, now)); else dropPlayer(); }
  }

  // ---- measuring the delay ----
  async function measure() {
    if (mode !== 'idle') return;
    app.stopPlayback();
    mode = 'measuring';
    delayMessage = 'Listening for the clicks… hold a headphone right against the mic or pickup, or play them on the speaker.';
    sync();
    let mic = null;
    try {
      const ctx = await app.ensureRunning();
      mic = await openInput();
      const d = await measureDelay(ctx, mic, state.limiter);
      if (d == null) delayMessage = 'Couldn’t hear the clicks clearly, so nothing was changed. Turn the volume up, hold the headphone closer and try again.';
      else {
        localStorage.setItem('gradeDelays', JSON.stringify({ ...delays(), [mic.deviceId || 'default']: { delay: d, out: app.outputDelay() } }));
        delayMessage = '';
        app.toast(`Delay measured: ${Math.round(d * 1000)} ms`);
      }
    } catch (e) {
      console.error('Measuring the delay failed:', e);
      delayMessage = micError(e);
    }
    mic?.close();
    mode = 'idle';
    sync();
  }

  // ---- the controls ----
  function setMode(m, text) {
    mode = m;
    message = text;
    sync();
  }
  async function listInputs(current) {
    const sel = $('#gradeMic');
    const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.label);
    sel.innerHTML = '';
    for (const d of list) sel.add(new Option(d.label, d.deviceId, false, d.deviceId === current));
    sel.classList.toggle('hidden', list.length < 2);
  }
  function sync() {
    const b = $('#gradeRec');
    if (!b || !takeRow) return;
    const rec = mode === 'recording', d = delays()[micId()];
    b.classList.toggle('on', rec);
    b.disabled = !rec && mode !== 'idle';
    b.setAttribute('aria-label', rec ? 'Stop recording' : 'Record a take');
    $('#gradeMsg').textContent = message;
    $('#gradeMsg').classList.toggle('busy', mode !== 'idle');
    $('#gradeWarn').classList.toggle('hidden', !result?.leak);
    $('#delayNow').textContent = d ? `${Math.round(d.delay * 1000)} ms` : 'not measured';
    $('#delayMsg').textContent = delayMessage;
    $('#delayMsg').classList.toggle('busy', mode === 'measuring');
    $('#gradeDelay').disabled = $('#gradeMic').disabled = mode !== 'idle';
    const T = heardTake;
    if (T) app.showTake({ start: T.from, end: T.to });
    else if (mode !== 'recording' && mode !== 'grading') app.showTake(null);
    prepare();
    takeRow.classList.toggle('notake', !settingsFit());
    // the tempo it was recorded at: under its name, and a red dot on the speed keypad
    const pct = T ? Math.round(T.speed * 100) : null, tempo = takeRow.querySelector('.taketempo');
    tempo.textContent = T ? `${pct}%` : '';
    tempo.title = T ? `Recorded at ${pct}% speed` : '';
    tempo.classList.toggle('busy', settingsFit() && !T.sound.has(state.speed)); // (being made for this speed)
    let preset = false;
    for (const k of document.querySelectorAll('[data-speed]')) {
      const here = Number(k.dataset.speed) === pct;
      preset ||= here;
      k.classList.toggle('taken', here);
      k.title = here ? 'Your take was recorded at this speed' : '';
    }
    $('#speedField').classList.toggle('taken', !!T && !preset && state.speed === T.speed);
    takeRow.querySelector('.takedel').disabled = !T;
    takeRow.querySelector('.takenote').textContent = !T ? 'No take recorded yet'
      : settingsFit() ? (T.sound.get(state.speed) === null ? 'Couldn’t play your take at this speed.' : '')
      : `Recorded at pitch ${T.pitch > 0 ? '+' : ''}${T.pitch}. Set that again to hear it.`;
    app.mixChanged();
  }

  // ---- the result ----
  // Marks the last complete time round; returns which one that is.
  function showResult(r, byId, speed) {
    const rounds = [];
    for (let k = 0; k < r.passes; k++) rounds.push(r.notes.filter((n) => n.pass === k));
    const full = Math.max(...rounds.map((p) => p.length));
    let k = rounds.length - 1;
    while (k > 0 && rounds[k].length < 0.9 * full) k--;
    result = { notes: rounds[k].map((n) => ({ ...byId.get(n.id), ...n })), inTime: inTime(speed), leak: r.leak };
    drawOnScore();
    return k;
  }
  function clearTake() {
    dropPlayer();
    result = heardTake = null;
    message = '';
    app.getScoreView()?.setGrades(null);
    sync();
  }

  // The mark under each note: on time, ms late (+) or early (−), couldn't tell, not heard.
  function drawOnScore() {
    const view = app.getScoreView();
    if (!result || !view?.ready) return;
    view.setGrades(result.notes.map(({ m, mq, dt, status }) => ({
      m, q: mq,
      rows: [status === 'missed' ? { text: '✕', cls: 'g-bad' } : dt == null ? { text: '?', cls: 'g-unsure' }
        : Math.abs(dt) <= result.inTime ? { text: '●', cls: 'g-good' } : { text: `${dt > 0 ? '+' : '−'}${Math.round(Math.abs(dt))}`, cls: 'g-off' }],
    })));
  }

  function init() {
    const setGain = () => { if (player?.gain) player.gain.gain.value = takeGain(); app.mixChanged(); };
    takeRow = app.row({
      name: 'My take', get: () => mix,
      setVolume: (v) => { mix.volume = v; mix.muted = false; localStorage.setItem('takeVolume', String(v)); setGain(); },
      setMuted: (m) => { mix.muted = m; setGain(); },
    });
    const del = document.createElement('button'), note = document.createElement('div'), tempo = document.createElement('small');
    tempo.className = 'taketempo mono';
    takeRow.querySelector('.tname').append(tempo);
    del.className = 'iconbtn takedel';
    del.title = 'Delete the take and its marks';
    del.textContent = '✕';
    del.onclick = clearTake;
    note.className = 'takenote muted';
    takeRow.querySelector('.trackrow').append(del);
    takeRow.append(note);
    $('#takeRow').append(takeRow);
    $('#gradeRec').onclick = record;
    $('#gradeDelay').onclick = measure;
    $('#gradeMic').onchange = (e) => { localStorage.setItem('gradeMic', e.target.value); delayMessage = ''; sync(); };
    if (navigator.mediaDevices?.enumerateDevices) listInputs(micId()).catch(() => {});
    sync();
  }
  // Other sheet music for this song: the marks go, the take stays.
  function scoreChanged() {
    scoreRev++;
    if (result) result = { ...result, notes: [] };
    if (mode === 'idle') message = '';
    app.getScoreView()?.setGrades(null);
    sync();
  }
  // Another song: drop everything.
  function reset() {
    gen++;
    if (take) { take.rec.stop().catch(() => {}); take.mic.close(); take = null; }
    dropPlayer();
    heardTake = null;
    if (mode !== 'measuring') mode = 'idle';
    message = '';
    result = null;
    app.getScoreView()?.setGrades(null);
    sync();
  }
  return { init, sync, reset, scoreChanged, check, started, paused, finish, interrupt, mix, get hasTake() { return !!heardTake; } };
}
