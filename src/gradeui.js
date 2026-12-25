// "Grade my playing": record yourself over the loop (or from the playhead when
// the loop is off), then see how each note's timing and pitch compare.
// Recording lives in grade/recorder.js, the comparison in grade/grade.js (run
// in a worker); this file is the panel and the bookkeeping between them.
import { openMic, startRecording, measureDelay } from './grade/recorder.js';
import { scoreNotes } from './score.js';

export const IN_TIME = 30; // ms, at full speed
// Slowed down, the beats are further apart and the same slip is a smaller part
// of one: the allowance widens with them, up to 60 ms (about where two notes
// stop sounding together).
export const inTime = (speed) => Math.round(Math.min(60, Math.max(IN_TIME, IN_TIME / (speed || 1))));
// In a word: how a percentage reads.
const verdict = (p) => (p >= 85 ? 'Locked in' : p >= 65 ? 'Solid' : p >= 40 ? 'Getting there' : 'Loose');
export const IN_TUNE = 20; // cents
const MAX_TAKE = 300; // s
const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const noteName = (midi) => NAMES[((midi % 12) + 12) % 12];
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
const pct = (a, ok) => Math.round((100 * a.filter(ok).length) / a.length);

// app: { state, getScoreView, startPlayback(from), stopPlayback(), graphPosition(), outputDelay(), toast,
//   ensureRunning(), matchSettings({ speed, pitch, loop }), playFrom(pos) → audio-clock start, trackRow(i), row(opts) }
export function createGrader(app) {
  const { state } = app;
  const $ = (s) => document.querySelector(s);
  let mode = 'idle'; // idle | opening | recording | grading | measuring | listening
  let take = null; // while recording: { mic, rec, segments, key, from, offCount, okAt }
  let result = null; // { notes (with m, q), passes: [{ k, notes, partial }], tuning, … }
  let shown = 'all'; // the pass on show
  let message = '';
  let open = localStorage.getItem('gradeOpen') === '1';
  let gen = 0; // (a new song makes work in progress void)
  const tunings = new Map(); // song id → semitones
  let heardTake = null; // the graded take's sound: { audio, rate, level, loop, from, speed, pitch, starts, ends }
  let player = null; // while listening back: { src, gain, ctx, at, pos, first, span, offCount }
  const mix = { volume: Number(localStorage.getItem('takeVolume') ?? 1), muted: false }; // how loud your take plays

  // ---- the device's delay, per input ----
  const delays = () => { try { return JSON.parse(localStorage.getItem('gradeDelays')) || {}; } catch { return {}; } };
  // { delay (s), known }: measured, or a guess from what the browser reports
  function delayFor(mic) {
    const d = delays()[mic.deviceId || 'default'], out = app.outputDelay();
    // (measured with another output, e.g. since switched to Bluetooth: void)
    if (d && Math.abs((d.out || 0) - out) < 0.03) return { delay: d.delay, known: true };
    return { delay: out + (mic.latency || 0.01), known: false };
  }

  // ---- what's needed ----
  const bassIndex = () => {
    const i = state.tracks.findIndex((t) => t.stem === 'bass');
    return i >= 0 ? i : state.tracks.length === 1 ? 0 : -1;
  };
  function missing() {
    if (!state.score) return 'Add the bass line’s sheet music (below) to grade your playing against it.';
    if (!state.score.map) return 'Line the sheet music up with the recording first (Sync, under the music).';
    if (bassIndex() < 0) return 'This song has no separate bass track to compare your timing with.';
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
    listInputs(mic.deviceId);
    return mic;
  }
  const micError = (e) => (e.name === 'NotAllowedError' ? 'Recording needs permission to use the microphone.'
    : e.name === 'NotFoundError' ? 'No microphone or audio input found.' : `Couldn’t record: ${e.message}`);

  async function record() {
    if (mode === 'recording') { app.stopPlayback(); return; }
    if (mode !== 'idle') return;
    const need = missing();
    if (need) { app.toast(need); return; }
    const loop = state.loopOn && state.draftLoop ? { ...state.draftLoop } : null;
    const from = loop ? loop.start : state.engine.getPosition();
    if (!songNotes().some((n) => n.t >= from - 0.05 && n.t < (loop ? loop.end : Infinity))) {
      app.toast('The sheet music has no notes here');
      return;
    }
    const mine = gen;
    app.stopPlayback();
    clearResult();
    setMode('opening', 'Opening the microphone…');
    let mic = null;
    try {
      mic = await openInput();
      const tap = state.engine?.tracks[bassIndex()]?.engine.outputNode || null;
      const rec = await startRecording(state.audioCtx, mic, tap);
      if (mine !== gen) { mic.close(); rec.stop().catch(() => {}); return; }
      take = { mic, rec, loop, from, segments: [], key: settingsKey(), offCount: 0, okAt: 0, speed: state.speed, pitch: state.pitch, ctx: state.audioCtx };
      setMode('recording', loop ? 'Recording: play along as many times round as you like, then stop.' : 'Recording: play along, then stop.');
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
  }
  function paused(at) {
    const s = take?.segments[take.segments.length - 1];
    if (s && s.end == null) s.end = at;
  }
  // Every frame: a changed speed, pitch or loop, or a jump, ends the take there.
  function check() {
    if (mode === 'listening') { checkListening(); return; }
    if (mode !== 'recording' || !take) return;
    const seg = take.segments[take.segments.length - 1], now = take.ctx.currentTime;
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
    if (mode === 'listening') { stopListening(); return; }
    if (mode !== 'recording' || !take) return;
    const t = take, mine = gen;
    setMode('grading', 'Listening back…');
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
    if (!segments.length) { setMode('idle', 'That take was too short to grade.'); return; }
    let peak = 0;
    for (let i = 0; i < audio.mic.length; i += 3) peak = Math.max(peak, Math.abs(audio.mic[i]));
    if (peak < 0.004) { setMode('idle', 'Hardly any sound came in. Check that the right input is picked and turned up.'); return; }
    try {
      const sound = audio.mic.slice(); // (the grader takes the original)
      const input = gradingInput(t, segments, audio);
      const { result: r, error } = await runWorker(input.data, input.transfer);
      if (mine !== gen) return;
      if (error) throw new Error(error);
      tunings.set(state.song.id, r.tuning / 100);
      heardTake = { audio: sound, rate: audio.rate, level: input.level, loop: t.loop, from: t.from, speed: t.speed, pitch: t.pitch, starts: r.starts, end: Math.max(...segments.map((s) => s.end)) };
      setMode('idle', '');
      showResult(r, input.byId);
    } catch (e) {
      console.error('Grading failed:', e);
      if (mine === gen) setMode('idle', `Couldn’t grade that take: ${e.message}`);
    }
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
  function gradingInput(t, segments, audio) {
    const bi = bassIndex(), bass = state.tracks[bi].buffer, dur = bass.duration;
    const to = t.loop ? t.loop.end : Math.max(...segments.map((s) => s.pos + (s.end - s.at) * t.speed));
    const refStart = Math.max(0, t.from - 12), refEnd = Math.min(dur, to + 12);
    const ref = mono([bass], refStart, refEnd);
    const all = songNotes(), byId = new Map(all.map((n) => [n.id, n]));
    const { delay, known } = delayFor(t.mic);
    const data = {
      rate: audio.rate, ref, refStart, take: audio.mic, tap: audio.tap, segments, loop: t.loop, speed: t.speed, pitch: t.pitch,
      notes: all.filter((n) => n.t > refStart + 0.3 && n.t < refEnd - 0.3).map(({ id, t: at, d, midi }) => ({ id, t: at, d, midi })),
      delay, delayKnown: known, tuning: tunings.get(state.song.id),
    };
    // your take plays back about as loud as the bass track
    const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
    const level = Math.min(40, Math.max(0.2, rms(ref) / (rms(audio.mic) || 1)));
    const transfer = [ref.buffer, audio.mic.buffer, ...(audio.tap ? [audio.tap.buffer] : [])];
    if (data.tuning == null) {
      // the band's tuning (the other stems; else the bass itself)
      const band = state.tracks.filter((_, i) => i !== bi).map((x) => x.buffer), from = band.length ? band : [bass];
      data.tuningPieces = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85].map((f) => mono(from, f * dur, f * dur + 10));
      transfer.push(...data.tuningPieces.map((x) => x.buffer));
    }
    return { data, transfer, byId, level };
  }
  function runWorker(data, transfer) {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./grade/worker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => { w.terminate(); resolve(e.data); };
      w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'the grader stopped')); };
      w.postMessage(data, transfer);
    });
  }

  // ---- listening back ----
  // Your take on top of the recording: the time round that's on show, over and
  // over (All: each in turn). The passes are cut out of the take and laid end to
  // end, so they repeat in step with the player's own loop.
  function takeBuffer(ctx) {
    const T = heardTake, which = shown === 'all' ? result.passes.map((p) => p.k) : [shown];
    const span = T.loop ? (T.loop.end - T.loop.start) / T.speed : T.end - T.starts[0] + 0.5;
    const n = Math.round(span * which.length * T.rate), buf = ctx.createBuffer(1, n, T.rate), out = buf.getChannelData(0), fade = Math.round(0.005 * T.rate);
    which.forEach((k, i) => {
      const a = Math.round(T.starts[k] * T.rate), o = Math.round(i * span * T.rate), end = Math.round((i + 1) * span * T.rate);
      // (nothing recorded past where you stopped)
      const len = Math.min(end - o, n - o, T.audio.length - a);
      for (let j = Math.max(0, -a); j < len; j++) out[o + j] = T.audio[a + j] * Math.min(1, j / fade, (len - j) / fade);
    });
    return { buf, span, count: which.length };
  }
  const takeGain = () => (mix.muted ? 0 : mix.volume * (heardTake?.level ?? 1));

  async function listen() {
    if (mode !== 'idle' || !heardTake || !result) return;
    const mine = gen;
    app.stopPlayback();
    mode = 'listening'; // (first: the loop's count-in stays off while listening)
    try {
      const ctx = await app.ensureRunning();
      if (mine !== gen || mode !== 'listening') return;
      if (!state.engine) throw new Error('the audio isn’t ready');
      app.matchSettings(heardTake);
      playTake(null, 0);
      sync();
    } catch (e) {
      console.error('Playing the take failed:', e);
      app.stopPlayback();
      stopListening();
      if (mine === gen) setMode('idle', `Couldn’t play your take: ${e.message}`);
    }
  }
  // Start (or start over) the song and the take together, from song time `from`
  // (null: the beginning) in the turn'th time round.
  function playTake(from, turn) {
    dropPlayer();
    const T = heardTake, ctx = state.audioCtx;
    const { buf, span, count } = takeBuffer(ctx), start = T.loop ? T.loop.start : T.from;
    const inside = from != null && from >= start && from < start + span * T.speed - 0.05;
    const pos = inside ? from : start, into = (turn % count) * span + (pos - start) / T.speed;
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = buf;
    if (T.loop) { src.loop = true; src.loopStart = 0; src.loopEnd = span * count; }
    gain.gain.value = takeGain();
    src.connect(gain);
    gain.connect(state.gain); // (after the EQ: that's for the song)
    const at = app.playFrom(pos);
    src.start(at, into);
    player = { src, gain, ctx, at, pos, into, span, count, key: settingsKey(), offCount: 0 };
    const me = player;
    src.onended = () => { if (player === me && !T.loop) app.stopPlayback(); };
  }
  function dropPlayer() {
    const p = player;
    player = null;
    if (!p) return;
    try { p.src.stop(); } catch {}
    try { p.src.disconnect(); p.gain.disconnect(); } catch {}
  }
  function stopListening() {
    dropPlayer();
    if (mode !== 'listening') return;
    mode = 'idle';
    app.settingsBack();
    sync();
  }
  // Changed speed, pitch or loop: stop. A jump: carry on from there, in step.
  function checkListening() {
    const p = player, T = heardTake;
    if (!p) return;
    if (p.ctx !== state.audioCtx) { stopListening(); return; }
    if (p.key !== settingsKey()) { app.toast('Stopped: your take only fits its own speed, pitch and loop'); app.stopPlayback(); return; }
    const t = p.ctx.currentTime - p.at;
    if (t < 0.3) return;
    const start = T.loop ? T.loop.start : T.from, len = p.span * T.speed, now = app.graphPosition();
    let off = Math.abs(now - (start + ((p.pos - start + t * T.speed) % len)));
    if (T.loop) off = Math.min(off, Math.abs(len - off));
    if (off < 0.15) { p.offCount = 0; p.okAt = t; return; }
    if (++p.offCount > 1 && t - (p.okAt ?? 0) > 0.1) playTake(now, Math.floor((p.into + t) / p.span));
  }
  function listenButton() {
    if (mode !== 'listening') { listen(); return; }
    app.stopPlayback();
    stopListening(); // (if playback had already died)
  }

  // ---- measuring the delay ----
  async function measure() {
    if (mode !== 'idle') return;
    const mine = gen;
    app.stopPlayback();
    setMode('measuring', 'Listening for the clicks… hold a headphone right against the mic, or play them on the speaker.');
    let mic = null, text;
    try {
      const ctx = await app.ensureRunning();
      mic = await openInput();
      const d = await measureDelay(ctx, mic, state.limiter);
      if (d == null) text = 'Couldn’t hear the clicks clearly. Turn the volume up, hold the headphone closer to the mic and try again.';
      else {
        localStorage.setItem('gradeDelays', JSON.stringify({ ...delays(), [mic.deviceId || 'default']: { delay: d, out: app.outputDelay() } }));
        text = `Delay measured: ${Math.round(d * 1000)} ms. Takes now show whether you’re early or late overall.`;
      }
    } catch (e) {
      console.error('Measuring the delay failed:', e);
      text = micError(e);
    }
    mic?.close();
    mode = 'idle';
    if (mine === gen) message = text;
    sync();
  }

  // ---- the panel ----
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
    const box = $('#gradeBox');
    if (!box) return;
    box.classList.toggle('hidden', !state.song);
    box.classList.toggle('closed', !open);
    $('#gradeChev').textContent = open ? '▾' : '▸';
    const need = missing(), b = $('#gradeRec'), rec = mode === 'recording';
    b.textContent = rec ? '■ Stop and grade' : '● Record a take';
    b.classList.toggle('on', rec);
    b.disabled = !rec && (mode !== 'idle' || !!need);
    $('#gradeDelay').disabled = $('#gradeMic').disabled = mode !== 'idle';
    $('#gradeMsg').textContent = message || (mode === 'idle' && !result ? need : '');
    $('#gradeMsg').classList.toggle('busy', mode !== 'idle');
    $('#gradeHint').classList.toggle('hidden', !!result || mode !== 'idle');
    drawResult();
  }

  // ---- the result ----
  function showResult(r, byId) {
    const notes = r.notes.map((n) => ({ ...byId.get(n.id), ...n }));
    const passes = [];
    for (let k = 0; k < r.passes; k++) passes.push({ k, notes: notes.filter((n) => n.pass === k) });
    const full = Math.max(0, ...passes.map((p) => p.notes.length));
    for (const p of passes) p.partial = p.notes.length < 0.9 * full;
    result = { ...r, notes, passes: passes.filter((p) => p.notes.length), inTime: inTime(heardTake?.speed) };
    // show the last complete time round
    shown = (result.passes.filter((p) => !p.partial).pop() || result.passes[0])?.k ?? 'all';
    sync();
    drawOnScore();
  }
  function clearResult() {
    if (!result) return;
    if (mode === 'listening') { app.stopPlayback(); stopListening(); }
    result = heardTake = null;
    app.getScoreView()?.setGrades(null);
    sync();
  }
  const shownNotes = () => (shown === 'all' ? result.notes : result.passes.find((p) => p.k === shown)?.notes || []);

  function summary(notes) {
    const dts = notes.filter((n) => n.dt != null).map((n) => n.dt), cs = notes.filter((n) => n.cents != null).map((n) => n.cents);
    const count = (s) => notes.filter((n) => n.status === s).length;
    return {
      n: notes.length, wrong: count('wrong'), missed: count('missed'), dts, cs,
      time: dts.length ? pct(dts, (d) => Math.abs(d) <= result.inTime) : null,
      tune: cs.length ? pct(cs, (c) => Math.abs(c) <= IN_TUNE) : null,
    };
  }
  // Notes that keep coming out the same way: "A♭ tends 18 cents sharp".
  function habits() {
    const by = new Map();
    for (const n of result.notes) {
      if (n.cents == null) continue;
      const k = ((n.midi % 12) + 12) % 12;
      by.set(k, [...(by.get(k) || []), n.cents]);
    }
    return [...by].map(([k, c]) => ({ k, n: c.length, c: median(c) })).filter((h) => h.n >= 3 && Math.abs(h.c) >= 12)
      .sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 3)
      .map((h) => `${NAMES[h.k]} ${Math.round(Math.abs(h.c))} cents ${h.c > 0 ? 'sharp' : 'flat'}`);
  }

  // Where the recording itself plays something other than the music says.
  function disagreements() {
    const seen = new Map();
    for (const n of result.notes) if (n.stem != null) seen.set(n.id, n);
    const bars = state.score?.parsed.bars || [];
    const list = [...seen.values()].map((n) => `bar ${bars.find((b) => b.m === n.m)?.label ?? n.m + 1} (${noteName(n.stem)}, written ${noteName(n.midi)})`);
    return list.length > 4 ? [...list.slice(0, 4), `${list.length - 4} more`] : list;
  }

  function drawResult() {
    const box = $('#gradeResult');
    box.classList.toggle('hidden', !result);
    if (!result) { box.innerHTML = ''; return; }
    const s = summary(shownNotes()), row = (name, big, text) => `<div class="graderow"><span class="muted">${name}</span><b>${big}</b><span>${text}</span></div>`;
    const avgT = median(s.dts), avgC = median(s.cs), lines = [];
    if (s.time != null) {
      const lean = !result.delayKnown ? 'compared with your own average'
        : Math.abs(avgT) < 5 ? 'right on the recording’s time overall' : `${Math.round(Math.abs(avgT))} ms ${avgT > 0 ? 'late' : 'early'} overall`;
      lines.push(row('Timing', `${s.time}%`, `<b class="verdict">${verdict(s.time)}</b> · within ${result.inTime} ms · ${lean} · ${s.dts.length} of ${s.n} notes timed`));
    } else lines.push(row('Timing', '–', 'no note starts were clear enough'));
    if (s.tune != null) {
      const lean = Math.abs(avgC) < 4 ? 'in tune overall' : `${Math.round(Math.abs(avgC))} cents ${avgC > 0 ? 'sharp' : 'flat'} overall`;
      const rec = shownNotes().filter((n) => n.stemCents != null).map((n) => n.stemCents);
      const word = s.tune < 65 && rec.length >= 5 && s.tune >= pct(rec, (c) => Math.abs(c) <= IN_TUNE) - 5 ? 'Matches the record' : verdict(s.tune).replace('Locked in', 'In tune');
      lines.push(row('Pitch', `${s.tune}%`, `<b class="verdict">${word}</b> · within ${IN_TUNE} cents · ${lean} · ${s.cs.length} of ${s.n} notes measured`));
    } else lines.push(row('Pitch', '–', 'no pitch was clear enough'));
    lines.push(row('Notes', `${s.n - s.wrong - s.missed}/${s.n}`, [s.missed && `${s.missed} not heard`, s.wrong && `${s.wrong} different from the music`].filter(Boolean).join(' · ') || 'all there'));
    // (players wander off pitch on records too: something to measure yourself against)
    const theirs = shownNotes().filter((n) => n.stemCents != null).map((n) => n.stemCents);
    if (theirs.length >= 5) lines.push(`<div class="gradenote">For comparison, the bass on the recording is within ${IN_TUNE} cents on ${pct(theirs, (c) => Math.abs(c) <= IN_TUNE)}% of these notes.</div>`);
    const h = habits();
    if (h.length) lines.push(`<div class="gradenote">Tends to be off: ${h.join(', ')}</div>`);
    const dis = disagreements();
    if (dis.length) lines.push(`<div class="gradenote">The recording seems to play a different note from the music in ${dis.join(', ')}. Either one counts as right.</div>`);
    if (s.missed > 0.5 * s.n) lines.push('<div class="gradenote">More than half the notes weren’t heard. The input may be too quiet, or picking up the song.</div>');
    if (result.match != null && result.match < 0.3) lines.push('<div class="gradenote">The playback was hard to line up here, so timing may be off by a few hundredths of a second.</div>');
    if (!result.delayKnown) lines.push('<div class="gradenote">Early or late overall isn’t known until you measure the delay.</div>');
    const chip = (v, label) => `<button class="chip${shown === v ? ' on' : ''}" data-pass="${v}">${label}</button>`;
    const chips = result.passes.length > 1
      ? `<div class="gradepasses"><span class="muted">Each time round (timing · pitch)</span>${result.passes.map((p) => { const q = summary(p.notes); return chip(p.k, `${p.k + 1}${p.partial ? ' (part)' : ''}: ${q.time ?? '–'}% · ${q.tune ?? '–'}%`); }).join('')}${chip('all', 'All')}</div>` : '';
    const on = mode === 'listening';
    const play = `<div class="gradeplay"><button class="btn${on ? ' on' : ''}" id="gradePlay" title="Hear your take together with the recording">${on ? '■ Stop' : '▶ Play my take with the recording'}</button><div id="gradeMix"></div></div>`;
    box.innerHTML = `${chips}${play}${lines.join('')}
      <div class="gradelegend muted">On the music, top row: timing in ms (+ late, − early). Bottom row: pitch in cents (♯ sharp, ♭ flat). <i class="g-good">●</i> good, <i class="g-unsure">?</i> couldn’t tell, <i class="g-bad">✕</i> not heard, a red letter is the note heard instead.</div>
      <button class="btn ghost" id="gradeClear">Clear the grades</button>`;
    box.querySelectorAll('[data-pass]').forEach((b) => (b.onclick = () => {
      shown = b.dataset.pass === 'all' ? 'all' : Number(b.dataset.pass);
      drawResult();
      drawOnScore();
      if (mode === 'listening') playTake(null, 0);
    }));
    $('#gradePlay').onclick = listenButton;
    $('#gradePlay').disabled = mode !== 'idle' && !on;
    const setGain = () => { if (player) player.gain.gain.value = takeGain(); };
    $('#gradeMix').append(
      app.row({
        name: 'My take', get: () => mix,
        setVolume: (v) => { mix.volume = v; mix.muted = false; localStorage.setItem('takeVolume', String(v)); setGain(); },
        setMuted: (m) => { mix.muted = m; setGain(); },
      }),
      ...state.tracks.map((_, i) => app.trackRow(i)),
    );
    $('#gradeClear').onclick = clearResult;
  }

  // The tags under each note (for "All": the note's middle value over the passes).
  function drawOnScore() {
    const view = app.getScoreView();
    if (!result || !view?.ready) return;
    const by = new Map();
    for (const n of shownNotes()) by.set(n.id, [...(by.get(n.id) || []), n]);
    const tags = [];
    for (const list of by.values()) {
      const { m, mq } = list[0], dt = median(list.filter((n) => n.dt != null).map((n) => n.dt)), cents = median(list.filter((n) => n.cents != null).map((n) => n.cents));
      const most = (s) => list.filter((n) => n.status === s).length > list.length / 2;
      if (most('missed')) { tags.push({ m, q: mq, rows: [{ text: '✕', cls: 'g-bad' }] }); continue; }
      const time = dt == null ? { text: '?', cls: 'g-unsure' } : Math.abs(dt) <= result.inTime ? { text: '●', cls: 'g-good' } : { text: `${dt > 0 ? '+' : '−'}${Math.round(Math.abs(dt))}`, cls: 'g-off' };
      const tune = most('wrong') ? { text: noteName(list.find((n) => n.status === 'wrong').heard), cls: 'g-bad' }
        : cents == null ? { text: '?', cls: 'g-unsure' } : Math.abs(cents) <= IN_TUNE ? { text: '●', cls: 'g-good' } : { text: `${cents > 0 ? '♯' : '♭'}${Math.round(Math.abs(cents))}`, cls: 'g-off' };
      tags.push({ m, q: mq, rows: [time, tune] });
    }
    view.setGrades(tags);
  }

  function init() {
    $('#gradeHead').onclick = () => { open = !open; localStorage.setItem('gradeOpen', open ? '1' : '0'); sync(); };
    $('#gradeRec').onclick = record;
    $('#gradeDelay').onclick = measure;
    $('#gradeMic').onchange = (e) => localStorage.setItem('gradeMic', e.target.value);
    sync();
  }
  // Another song (or its sheet music changed): drop everything.
  function reset() {
    gen++;
    if (take) { take.rec.stop().catch(() => {}); take.mic.close(); take = null; }
    stopListening();
    heardTake = null;
    if (mode !== 'measuring') mode = 'idle';
    message = '';
    result = null;
    app.getScoreView()?.setGrades(null);
    sync();
  }
  return { init, sync, reset, check, started, paused, finish, interrupt, get recording() { return mode === 'recording'; }, get listening() { return mode === 'listening'; }, get result() { return result; } };
}
