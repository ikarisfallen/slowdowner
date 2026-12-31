// Quantises detected notes onto the beat grid, lays them out into measures
// and writes MusicXML.
(function (BT) {
  'use strict';

  const TPB = 12; // ticks per beat (quarter): 3 = 16th, 4 = triplet 8th, 6 = 8th

  // ---- beat grid helpers --------------------------------------------------
  function makeBeatMap(beats) {
    const n = beats.length;
    const period = (beats[n - 1] - beats[0]) / (n - 1);
    function timeToBeat(t) {
      if (t <= beats[0]) return (t - beats[0]) / period;
      if (t >= beats[n - 1]) return n - 1 + (t - beats[n - 1]) / period;
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (beats[mid] <= t) lo = mid; else hi = mid; }
      return lo + (t - beats[lo]) / (beats[lo + 1] - beats[lo]);
    }
    function beatToTime(b) {
      if (b <= 0) return beats[0] + b * period;
      if (b >= n - 1) return beats[n - 1] + (b - n + 1) * period;
      const i = Math.floor(b);
      return beats[i] + (b - i) * (beats[i + 1] - beats[i]);
    }
    return { timeToBeat, beatToTime };
  }

  // Grid definitions: candidate onset positions within a beat.
  // slot codes: d=downbeat, e=16th "e", n="and", a=16th "a", t1/t2=triplet partials
  function gridSlots(p) {
    const sw = p.swingPos;
    switch (p.grid) {
      case 'quarter': return [['d', 0]];
      case 'eighth': return [['d', 0], ['n', 0.5]];
      case 'sixteenth': return [['d', 0], ['e', 0.25], ['n', 0.5], ['a', 0.75]];
      case 'swing': return [['d', 0], ['n', sw]];
      case 'triplet': return [['d', 0], ['t1', 1 / 3], ['t2', 2 / 3]];
      case 'swingTrip':
      default: return [['d', 0], ['t1', 1 / 3], ['n', sw]];
    }
  }
  const isSwingGrid = p => p.grid === 'swing' || p.grid === 'swingTrip';

  function slotTick(slot, triplet) {
    switch (slot) {
      case 'd': return 0;
      case 'e': return 3;
      case 'n': return triplet ? 8 : 6;
      case 'a': return 9;
      case 't1': return 4;
      case 't2': return 8;
    }
    return 0;
  }

  // ---- quantisation ---------------------------------------------------------
  function quantize(notes, beatMap, p) {
    const slots = gridSlots(p);
    const off = p.timingOffsetMs / 1000;
    const readable = !!p.readable;
    // notes with a tick are where they were written down before: nothing to work out
    const given = notes.filter(n => n.tick != null);
    notes = notes.filter(n => n.tick == null);
    if (readable) notes = cleanUpNotes(notes, beatMap, off);

    // Snap a beat position to the nearest allowed slot. In readable mode lateness is
    // partly forgiven (laid-back playing, and attacks detected a little late), more so
    // for notes without a detected attack, whose measured start is likely late.
    const isTripSlot = sl => sl === 't1' || sl === 't2';
    function snap(b0, note, allowTriplets) {
      let beat = Math.floor(b0);
      const frac = b0 - beat;
      const forgive = !readable ? 1 : note.attack === false ? 0.4 : 0.6;
      let best = null, bestD = Infinity;
      for (const [slot, pos] of slots.concat([['d', 1]])) {
        if (!allowTriplets && isTripSlot(slot)) continue;
        const d = frac > pos ? (frac - pos) * forgive : pos - frac;
        if (d < bestD) { bestD = d; best = [slot, pos]; }
      }
      if (best[1] === 1) beat += 1;
      return { beat, slot: best[0] };
    }
    let cand = notes.map(note => {
      const b0 = beatMap.timeToBeat(note.start + off);
      const b1 = beatMap.timeToBeat(note.end + off);
      return Object.assign({ midi: note.midi, b0, b1, src: note }, snap(b0, note, true));
    });
    if (readable) {
      // A beat is written as a triplet only for a real triplet figure: a note on a
      // triplet partial with a clear attack plus another note in the same beat.
      const perBeat = new Map();
      for (const c of cand) {
        if (!perBeat.has(c.beat)) perBeat.set(c.beat, []);
        perBeat.get(c.beat).push(c);
      }
      cand = cand.map(c => {
        if (!isTripSlot(c.slot)) return c;
        const same = perBeat.get(c.beat);
        const real = same.length >= 2 && same.some(x => isTripSlot(x.slot) && x.src.attack !== false);
        return real ? c : Object.assign({}, c, snap(c.b0, c.src, false));
      });
    }
    // One "leader" note per grid position carries the line; a hand-inserted note at
    // an occupied position with a different pitch stacks on it as a chord tone.
    const placed = new Map(), members = [];
    for (const ev of cand) {
      const key = ev.beat + ':' + ev.slot;
      ev.key = key;
      const prev = placed.get(key);
      if (prev && (ev.src.added || prev.src.added) && ev.midi !== prev.midi) {
        if (!members.some(m => m.key === key && m.midi === ev.midi)) members.push(ev);
        continue;
      }
      const wins = !prev || (ev.src.manual && !prev.src.manual) ||
        (!prev.src.manual && (ev.b1 - ev.b0) > (prev.b1 - prev.b0));
      if (wins) placed.set(key, ev);
    }
    let evs = Array.from(placed.values());
    // (what was heard doesn't get in between notes that were written down before)
    const own = p.givenTicks;
    if (own) evs = evs.filter(ev => {
      const t = ev.beat * TPB + slotTick(ev.slot, isTripSlot(ev.slot));
      return ev.src.added || t < own[0] || t >= own[1];
    });

    // which beats are notated as triplets
    const tripletBeats = new Set();
    for (const ev of evs) {
      if (isTripSlot(ev.slot)) tripletBeats.add(ev.beat);
    }
    for (const n of given) for (const t of [n.tick, n.endTick]) if (t % 4 === 0 && t % TPB) tripletBeats.add(Math.floor(t / TPB));
    const isTrip = b => tripletBeats.has(b);
    for (const ev of evs.concat(members)) ev.tick = ev.beat * TPB + slotTick(ev.slot, isTrip(ev.beat));
    evs.sort((a, b) => a.tick - b.tick);

    // allowed end positions inside a beat, as [fraction, tick]
    function endSnaps(beat) {
      if (isTrip(beat)) return [[0, 0], [1 / 3, 4], [2 / 3, 8], [1, 12]];
      switch (p.grid) {
        case 'quarter': return [[0, 0], [1, 12]];
        case 'sixteenth': return [[0, 0], [0.25, 3], [0.5, 6], [0.75, 9], [1, 12]];
        case 'triplet': return [[0, 0], [1, 12]];
        case 'eighth': return [[0, 0], [0.5, 6], [1, 12]];
        default: return [[0, 0], [p.swingPos, 6], [1, 12]];
      }
    }

    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i], next = evs[i + 1];
      let end;
      if (next && next.b0 - ev.b1 < p.fillGapBeats) {
        end = next.tick;
      } else {
        const beat = Math.floor(ev.b1), frac = ev.b1 - beat;
        let best = null, bd = Infinity;
        for (const [pos, t] of endSnaps(beat)) {
          const dd = Math.abs(frac - pos);
          if (dd < bd) { bd = dd; best = t; }
        }
        end = beat * TPB + best;
        if (end <= ev.tick) {
          // at least one grid step
          const sb = Math.floor(ev.tick / TPB);
          const snaps = endSnaps(sb).map(s => sb * TPB + s[1]).filter(t => t > ev.tick);
          end = snaps.length ? snaps[0] : ev.tick + TPB;
        }
        if (next && end > next.tick) end = next.tick;
      }
      ev.endTick = end;
    }
    if (readable) simplifyDurations(evs, isTrip);
    // chord tones start out with their leader's length
    const leaderEnd = new Map(evs.map(ev => [ev.key, ev.endTick]));
    for (const m of members) m.endTick = leaderEnd.get(m.key) ?? m.tick + TPB;
    const all = evs.concat(members, given.map(n => ({ midi: n.midi, src: n, b0: n.tick / TPB, b1: n.endTick / TPB, tick: n.tick, endTick: n.endTick })))
      .sort((a, b) => a.tick - b.tick);
    applyTimingEdits(all, isTrip, b => tripletBeats.delete(b));
    limitSubdivision(all, isTrip, b => tripletBeats.delete(b), p.shortestNote);
    return { evs: all, isTrip };
  }

  // Hand edits of start/length (ticks, relative to the quantized position). The
  // part stays monophonic: neighbours are trimmed so notes never overlap.
  function applyTimingEdits(evs, isTrip, untrip) {
    if (!evs.some(ev => ev.src.timing)) { groupChords(evs); return; }
    // an edit that puts a note on a straight eighth turns that beat back into
    // straight eighths; other notes in it move off the triplet partials
    const straight = t => t % TPB === 6;
    for (const ev of evs) {
      const t = ev.src.timing;
      if (!t) continue;
      if (t.dStart) ev.tick += t.dStart;
      if (t.len) ev.endTick = ev.tick + t.len;
      if (straight(ev.tick)) untrip(Math.floor(ev.tick / TPB));
      if (straight(ev.endTick)) untrip(Math.floor(ev.endTick / TPB));
    }
    const fit = t => {
      const b = Math.floor(t / TPB), o = t - b * TPB;
      if (isTrip(b)) return o % 4 ? b * TPB + Math.round(o / 4) * 4 : t;
      return o === 4 || o === 8 ? b * TPB + 6 : t;
    };
    for (const ev of evs) {
      ev.tick = fit(ev.tick);
      ev.endTick = fit(ev.endTick);
      if (ev.endTick <= ev.tick) ev.endTick = ev.tick + 6;
    }
    groupChords(evs);
  }

  // Shortest note value: starts and ends move to the nearest multiple of that value
  // (whatever the grid, the hand edits or the readable-rhythm pass produced), notes
  // that land together merge, and none is shorter than one step. Triplet beats are
  // kept with an eighth minimum and straightened with a quarter minimum.
  const MIN_STEP = { sixteenth: 3, eighth: 6, quarter: 12 };
  function limitSubdivision(evs, isTrip, untrip, minNote) {
    const step = MIN_STEP[minNote] || 0;
    if (step <= 3 || !evs.length) return;
    const fit = (t, isEnd) => {
      const b = Math.floor((isEnd ? t - 1 : t) / TPB);
      if (isTrip(b)) {
        if (step < TPB) return t;
        untrip(b);
      }
      return Math.round(t / step) * step;
    };
    for (const ev of evs) {
      if (ev.src.tick != null && !ev.src.timing) continue; // (as written)
      ev.tick = fit(ev.tick, false);
      ev.endTick = Math.max(fit(ev.endTick, true), ev.tick + step);
    }
    groupChords(evs, step);
  }

  // Notes starting together: if any was inserted or moved by hand they form a chord
  // (one per pitch); otherwise (notes merged by the shortest-note limit) the first wins. Every chord gets one
  // shared length, and nothing rings past the next onset.
  function groupChords(evs, minLen = 6) {
    evs.sort((a, b) => a.tick - b.tick || (b.src.manual ? 1 : 0) - (a.src.manual ? 1 : 0));
    const out = [];
    for (let i = 0; i < evs.length;) {
      let j = i;
      while (j < evs.length && evs[j].tick === evs[i].tick) j++;
      let group = evs.slice(i, j);
      if (group.some(ev => ev.src.added || ev.src.timing)) {
        const seen = new Set();
        group = group.filter(ev => (seen.has(ev.midi) ? false : (seen.add(ev.midi), true)));
      } else group = group.slice(0, 1);
      out.push(group);
      i = j;
    }
    evs.length = 0;
    // A note lengthened by hand runs over what follows instead of being cut short. A later
    // note at another pitch stays, and the held note is tied into a chord with it; a later
    // note at the same pitch is merged into the held one (hidden if covered, otherwise it
    // starts where the held note ends). Shortening the note again brings them back.
    for (let gi = 0; gi < out.length; gi++) {
      const group = out[gi];
      // only the note(s) actually lengthened here, not notes stacked under a held note
      const held = group.filter(ev => !ev.cont && ev.src.timing && ev.src.timing.over);
      if (!held.length) continue;
      const end = Math.max(...held.map(ev => ev.endTick));
      let keep = null;
      for (let j = gi + 1; j < out.length && out[j][0].tick < end;) {
        const nx = out[j];
        const others = nx.filter(ev => !held.some(h => h.midi === ev.midi));
        if (others.length) {
          // stack: the held pitches continue (tied) on top of this note
          for (const h of held) if (!nx.some(ev => ev.midi === h.midi)) nx.push(Object.assign({}, h, { tick: nx[0].tick, cont: true }));
          for (const ev of nx) if (!ev.cont && held.some(h => h.midi === ev.midi)) ev.cont = true;
          j++;
          continue;
        }
        out.splice(j, 1);
        if (Math.max(...nx.map(ev => ev.endTick)) >= end + minLen) keep = nx;
      }
      if (keep) {
        for (const ev of keep) ev.tick = end;
        let at = gi + 1;
        while (at < out.length && out[at][0].tick < end) at++;
        out.splice(at, 0, keep);
      }
    }
    out.forEach((group, gi) => {
      const next = out[gi + 1];
      let end = Math.max(...group.map(ev => ev.endTick));
      if (next && end > next[0].tick) end = next[0].tick;
      if (end <= group[0].tick) end = next ? Math.min(group[0].tick + minLen, next[0].tick) : group[0].tick + minLen;
      for (const ev of group) { ev.endTick = end; evs.push(ev); }
    });
  }

  // Readable rhythm, before snapping: drop short octave/leap glitches and merge a
  // repeated pitch that has no new attack (one note detected twice).
  function cleanUpNotes(allNotes, beatMap, off) {
    // inserted notes (chord tones, fills) are kept as they are and don't count as
    // neighbours when judging the detected line
    const added = allNotes.filter(n => n.added);
    const notes = allNotes.filter(n => !n.added);
    const len = n => beatMap.timeToBeat(n.end + off) - beatMap.timeToBeat(n.start + off);
    let out = notes.filter((n, i) => {
      if (n.manual) return true;
      const prev = notes[i - 1], next = notes[i + 1];
      if (len(n) >= 0.4 || !prev || !next) return true;
      // a blip that leaps a fifth or more away from both neighbours
      return !(Math.abs(n.midi - prev.midi) >= 7 && Math.abs(n.midi - next.midi) >= 7);
    });
    const merged = [];
    for (const n of out) {
      const prev = merged[merged.length - 1];
      const gap = prev ? beatMap.timeToBeat(n.start + off) - beatMap.timeToBeat(prev.end + off) : Infinity;
      if (prev && !n.manual && !prev.manual && n.midi === prev.midi && n.attack === false && gap < 0.2) {
        merged[merged.length - 1] = Object.assign({}, prev, { end: n.end });
      } else merged.push(n);
    }
    return merged.concat(added).sort((a, b) => a.start - b.start);
  }

  // Readable rhythm, after snapping: write the intended length rather than the exact
  // one, so the part doesn't fill up with ties.
  //  - notes starting on a beat last whole beats (1, 2, 3 ...), or an eighth when the
  //    next note comes on the "and";
  //  - off-beat notes stop at the next beat unless they ring at least a further beat.
  function simplifyDurations(evs, isTrip) {
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i], next = evs[i + 1];
      const limit = next ? next.tick : Infinity;
      const s = ev.tick;
      let e = ev.endTick;
      const beat = Math.floor(s / TPB);
      if (isTrip(beat)) continue;
      if (s % TPB === 0) {
        // whole beats from how long it actually rang (rounded down unless it nearly
        // fills the next beat); the gap before the next note becomes a rest
        const played = ev.b1 - ev.b0;
        const len = played < 0.6 ? TPB / 2 : Math.max(1, Math.floor(played + 0.3)) * TPB; // short = eighth
        e = Math.min(s + len, limit);
      } else {
        const nextBeat = (beat + 1) * TPB;
        if (e > nextBeat) {
          const rest = e - nextBeat;
          e = rest < TPB ? nextBeat : nextBeat + Math.floor(rest / TPB) * TPB;
          e = Math.min(e, limit);
        }
      }
      // keep the end on a position the beat it falls in can express
      const eb = Math.floor((e - 1) / TPB);
      if (isTrip(eb) && e % 4 !== 0) e = Math.min(limit, e + (4 - (e % 4)));
      if (e > s) ev.endTick = e;
    }
  }

  // Performance-time beat position of a tick (puts swung "ands" where they sound).
  function tickToPerfBeat(tick, isTrip, p) {
    const b = Math.floor(tick / TPB), off = tick - b * TPB;
    if (off === 6 && !isTrip(b) && isSwingGrid(p)) return b + p.swingPos;
    return b + off / TPB;
  }

  // ---- layout into measures -------------------------------------------------
  const TYPE_BY_TICKS = {
    48: ['whole', 0], 36: ['half', 1], 24: ['half', 0], 18: ['quarter', 1], 12: ['quarter', 0],
    9: ['eighth', 1], 6: ['eighth', 0], 3: ['16th', 0],
  };

  // opts.barPhase: absolute beat index (mod bpb) where bars start, e.g. from a chord chart.
  // opts.chordEvents(fromBeat, toBeat): chord symbols to attach to measures.
  function buildScore(notes, beats, p, opts = {}) {
    const beatMap = makeBeatMap(beats);
    const { evs, isTrip } = quantize(notes, beatMap, p);
    const bpb = p.beatsPerBar;
    const mTicks = bpb * TPB;
    if (!evs.length) return { measures: [], events: [], beatMap, barStartBeat: 0, bpb };

    const firstBeat = Math.floor(evs[0].tick / TPB);
    let barStartBeat = opts.barPhase != null
      ? firstBeat - (((firstBeat - opts.barPhase) % bpb) + bpb) % bpb
      : firstBeat - (p.downbeatShift % bpb);
    // (a chart that starts before the first note: its bars are written, as rests)
    if (opts.startBeat != null) barStartBeat = Math.min(barStartBeat, opts.startBeat);
    const base = barStartBeat * TPB;
    const events = evs.map(ev => ({
      start: ev.tick - base, end: ev.endTick - base, midi: ev.midi, ghost: !!ev.src.ghost,
      perfStart: tickToPerfBeat(ev.tick, isTrip, p),
      perfEnd: tickToPerfBeat(ev.endTick, isTrip, p),
      src: ev.src, cont: !!ev.cont,
    }));
    // a held note tied into a chord sounds through its continuations (one attack)
    for (const ev of events) {
      if (!ev.cont) continue;
      let head = null;
      for (const o of events) if (!o.cont && o.src === ev.src && o.midi === ev.midi && o.start < ev.start) head = o;
      if (head) head.soundEnd = Math.max(head.soundEnd || head.perfEnd, ev.perfEnd);
    }
    const tripRel = beatInScore => isTrip(beatInScore + barStartBeat);
    const total = Math.max(...events.map(ev => ev.end));
    // notes that start together are written as one chord
    const groups = [];
    for (const ev of events) {
      const g = groups[groups.length - 1];
      if (g && g.start === ev.start) { g.midis.push(ev.midi); g.ghostOf.set(ev.midi, ev.ghost); g.end = Math.max(g.end, ev.end); }
      else groups.push({ start: ev.start, end: ev.end, midis: [ev.midi], ghostOf: new Map([[ev.midi, ev.ghost]]), contM: new Set() });
      if (ev.cont) groups[groups.length - 1].contM.add(ev.midi);
      else if (ev.src.extra) { const last = groups[groups.length - 1]; (last.extraOf = last.extraOf || new Map()).set(ev.midi, ev.src.extra); }
    }
    for (const g of groups) { g.midis.sort((a, b) => a - b); g.ghosts = g.midis.map(m => !!g.ghostOf.get(m)); }
    // per-note ties into a continuation (only the held pitches, not the whole chord)
    groups.forEach((g, i) => {
      const nx = groups[i + 1];
      g.tieOutM = nx && nx.start === g.end && nx.contM.size ? new Set(g.midis.filter(m => nx.contM.has(m))) : null;
      g.tieInM = g.contM.size ? g.contM : null;
    });
    const nMeasures = Math.max(1, Math.ceil(total / mTicks));

    const measures = [];
    let ei = 0;
    for (let m = 0; m < nMeasures; m++) {
      const m0 = m * mTicks, m1 = m0 + mTicks;
      const segs = [];
      let pos = m0;
      while (ei < groups.length && groups[ei].end <= m0) ei++;
      for (let j = ei; j < groups.length && groups[j].start < m1; j++) {
        const ev = groups[j];
        const s = Math.max(ev.start, m0), e = Math.min(ev.end, m1);
        if (s > pos) segs.push({ rest: true, s: pos, e: s });
        segs.push({ rest: false, s, e, extraOf: ev.start >= m0 ? ev.extraOf : null, midis: ev.midis, ghosts: ev.ghosts, midi: ev.midis[0], tieIn: ev.start < m0, tieOut: ev.end > m1,
          tieInM: ev.start >= m0 ? ev.tieInM : null, tieOutM: ev.end <= m1 ? ev.tieOutM : null });
        pos = e;
      }
      if (pos < m1) segs.push({ rest: true, s: pos, e: m1 });

      const items = [];
      for (const seg of segs) {
        const pieces = splitSegment(seg.s - m0, seg.e - m0, seg.rest, m, tripRel, bpb);
        pieces.forEach((pc, k) => {
          const it = Object.assign(pc, { rest: seg.rest, midi: seg.midi, midis: seg.midis, ghosts: seg.ghosts });
          if (!seg.rest) {
            it.tieStop = k > 0 || seg.tieIn;
            it.tieStart = k < pieces.length - 1 || seg.tieOut;
            it.tieInM = k === 0 ? seg.tieInM : null;
            it.extraOf = k === 0 ? seg.extraOf : null;
            it.tieOutM = k === pieces.length - 1 ? seg.tieOutM : null;
          }
          items.push(it);
        });
      }
      annotateBeamsAndTuplets(items);
      measures.push({ items, chords: [], marks: [] });
    }
    let chords = [];
    if (opts.chordEvents) {
      chords = opts.chordEvents(barStartBeat, barStartBeat + nMeasures * bpb);
      for (const c of chords) {
        const tick = Math.round((c.absBeat - barStartBeat) * TPB);
        const m = Math.floor(tick / mTicks);
        if (m >= 0 && m < nMeasures) measures[m].chords.push(Object.assign({}, c, { tick: tick - m * mTicks }));
      }
    }
    let marks = [];
    if (opts.markEvents) {
      marks = opts.markEvents(barStartBeat, barStartBeat + nMeasures * bpb);
      for (const r of marks) {
        const tick = Math.round((r.absBeat - barStartBeat) * TPB);
        const m = Math.floor(tick / mTicks);
        if (m >= 0 && m < nMeasures) measures[m].marks.push(Object.assign({}, r, { tick: tick - m * mTicks }));
      }
    }
    // passes through the chart's form: "Chorus n/N" and a double barline where each starts
    let choruses = [];
    if (opts.chorusEvents) {
      choruses = opts.chorusEvents(barStartBeat, barStartBeat + nMeasures * bpb);
      choruses.forEach(c => { c.total = choruses.length ? choruses[choruses.length - 1].n : 0; });
      for (const c of choruses) {
        const tick = Math.round((c.absBeat - barStartBeat) * TPB);
        const m = Math.floor(tick / mTicks);
        if (m >= 0 && m < nMeasures) measures[m].chorus = Object.assign({}, c, { tick: tick - m * mTicks });
      }
    }
    return { measures, events, beatMap, barStartBeat, bpb, isTrip, chords, marks, choruses };
  }

  // Split a note/rest spanning [s, e) ticks of measure m into notatable values.
  function splitSegment(s, e, rest, m, tripRel, bpb) {
    const mTicks = bpb * TPB;
    const out = [];
    if (rest && s === 0 && e === mTicks) {
      return [{ start: 0, dur: mTicks, type: 'whole', dots: 0, measureRest: true }];
    }
    const trip = b => tripRel(m * bpb + b);
    let pos = s, guard = 0;
    while (pos < e && guard++ < 200) {
      const b = Math.floor(pos / TPB), off = pos - b * TPB;
      const beatEnd = (b + 1) * TPB;
      if (off === 0 && !trip(b)) {
        let k = 0;
        while (b + k < bpb && pos + (k + 1) * TPB <= e && !trip(b + k)) k++;
        if (k >= 1) {
          let len = 12;
          if (bpb === 4 && b === 0 && k >= 4) len = 48;
          else if (b === 0 && k >= 3 && bpb >= 3) len = 36;
          else if (b % 2 === 0 && k >= 2) len = 24;
          const [type, dots] = TYPE_BY_TICKS[len];
          out.push({ start: pos, dur: len, type, dots });
          pos += len;
          continue;
        }
      }
      // syncopated quarter on the "and" of beat 1 or 3
      if (!rest && off === 6 && b % 2 === 0 && b + 1 < bpb && !trip(b) && !trip(b + 1) && pos + 12 <= e) {
        out.push({ start: pos, dur: 12, type: 'quarter', dots: 0 });
        pos += 12;
        continue;
      }
      const limit = Math.min(e, beatEnd), rem = limit - pos;
      if (trip(b)) {
        const len = rem >= 8 ? 8 : 4;
        const d = Math.min(len, rem);
        out.push({ start: pos, dur: d, type: d >= 8 ? 'quarter' : 'eighth', dots: 0, tuplet: true });
        pos += d;
        continue;
      }
      let len = 3;
      if (rem >= 9 && (off === 0 || off === 3)) len = 9;
      else if (rem >= 6) len = 6;
      else if (rem >= 3) len = 3;
      else len = rem;
      const [type, dots] = TYPE_BY_TICKS[len] || ['16th', 0];
      out.push({ start: pos, dur: len, type, dots });
      pos += len;
    }
    return out;
  }

  function annotateBeamsAndTuplets(items) {
    const beatOf = it => Math.floor(it.start / TPB);
    // tuplets: bracket each triplet beat
    const byBeat = new Map();
    items.forEach((it, i) => {
      if (!it.tuplet) return;
      const b = beatOf(it);
      if (!byBeat.has(b)) byBeat.set(b, []);
      byBeat.get(b).push(i);
    });
    for (const idx of byBeat.values()) {
      items[idx[0]].tupletStart = true;
      items[idx[idx.length - 1]].tupletStop = true;
    }
    // beams: consecutive short notes within the same beat
    let group = [];
    const flush = () => {
      if (group.length >= 2) {
        group.forEach((it, k) => {
          it.beam1 = k === 0 ? 'begin' : k === group.length - 1 ? 'end' : 'continue';
        });
        group.forEach((it, k) => {
          if (it.type !== '16th') return;
          const prev16 = k > 0 && group[k - 1].type === '16th';
          const next16 = k < group.length - 1 && group[k + 1].type === '16th';
          if (prev16 && next16) it.beam2 = 'continue';
          else if (next16) it.beam2 = 'begin';
          else if (prev16) it.beam2 = 'end';
          else it.beam2 = k === 0 ? 'forward hook' : 'backward hook';
        });
      }
      group = [];
    };
    // plain eighths are beamed by half bar (beats 1-2, 3-4), the usual jazz grouping;
    // triplets, 16ths and dotted figures are beamed per beat
    const perBeat = it => it.tuplet || it.type === '16th' || it.dots > 0;
    const groupKey = it => (perBeat(it) ? 'b' + beatOf(it) : 'h' + Math.floor(beatOf(it) / 2));
    for (const it of items) {
      const short = !it.rest && (it.type === 'eighth' || it.type === '16th') && it.dur < TPB;
      if (!short) { flush(); continue; }
      if (group.length && groupKey(group[0]) !== groupKey(it)) flush();
      group.push(it);
      const end = it.start + it.dur;
      if (perBeat(it) ? end % TPB === 0 : end % (2 * TPB) === 0) flush();
    }
    flush();
  }

  // ---- pitch spelling ---------------------------------------------------------
  const SHARPS = [['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]];
  const FLATS = [['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0], ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0]];
  const NEUTRAL = [['C', 0], ['C', 1], ['D', 0], ['E', -1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0]];
  const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];

  function spell(midi, fifths) {
    const pc = ((midi % 12) + 12) % 12;
    const table = fifths > 0 ? SHARPS : fifths < 0 ? FLATS : NEUTRAL;
    const [step, alter] = table[pc];
    return { step, alter, octave: Math.floor(midi / 12) - 1 };
  }
  function keyAlter(step, fifths) {
    if (fifths > 0) return SHARP_ORDER.indexOf(step) < fifths ? 1 : 0;
    if (fifths < 0) return SHARP_ORDER.slice().reverse().indexOf(step) < -fifths ? -1 : 0;
    return 0;
  }
  function spellNote(midi, fifths, chord) {
    const r = chord && BT.chords ? BT.chords.spellInChord(midi, chord) : null;
    let sp;
    if (r && typeof r === 'object') sp = r;
    else if (r === 'flats') sp = spell(midi, -1);
    else if (r === 'sharps') sp = spell(midi, 1);
    else sp = spell(midi, fifths);
    return plainSpelling(sp);
  }
  // Prefer the plain white-key name over C♭, F♭, E♯ and B♯ (B natural rather than C flat).
  function plainSpelling(sp) {
    if (sp.step === 'C' && sp.alter === -1) return { step: 'B', alter: 0, octave: sp.octave - 1 };
    if (sp.step === 'F' && sp.alter === -1) return { step: 'E', alter: 0, octave: sp.octave };
    if (sp.step === 'E' && sp.alter === 1) return { step: 'F', alter: 0, octave: sp.octave };
    if (sp.step === 'B' && sp.alter === 1) return { step: 'C', alter: 0, octave: sp.octave + 1 };
    return sp;
  }
  function noteName(midi, fifths) {
    const s = spell(midi, fifths || 0);
    return s.step + (s.alter > 0 ? '♯' : s.alter < 0 ? '♭' : '') + s.octave;
  }

  // ---- MusicXML -----------------------------------------------------------------
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // range {from, to} (measure indices) writes just those bars, as a standalone
  // document for the chunked sheet preview: the first bar restates clef/key/time
  // and the chord in effect; bar numbers stay the real ones.
  // bars {from, to, body, rest, base}: the bars that are written down at all (a few
  // choruses), in the file and in the preview; none: every one. Those before `body` are
  // empty, written as one long rest if `rest`; `base` is the bar numbered 1. (range.long:
  // that rest as the preview wants it, one bar with nothing in it.)
  function toMusicXML(score, p, meta, range, bars) {
    const body = (bars && bars.body) || 0, base = (bars && bars.base) || 0;
    const first = bars ? bars.from : 0, end = bars ? bars.to : score.measures.length;
    const from = range ? range.from : first, to = range ? range.to : end;
    const fifths = p.keyFifths;
    // written key signature: none (C, every accidental on the note) unless asked for;
    // the detected key still decides spelling (B♭ rather than A♯ in a flat key)
    const sigFifths = p.writeKeySig ? fifths : 0;
    const bpb = score.bpb;
    const transposing = p.clefMode === 'bass-transposing';
    const L = [];
    L.push('<?xml version="1.0" encoding="UTF-8" standalone="no"?>');
    L.push('<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">');
    L.push('<score-partwise version="4.0">');
    if (from === first) L.push(`  <work><work-title>${esc(meta.title || 'Bassline')}</work-title></work>`);
    L.push('  <identification>');
    L.push('    <creator type="composer"></creator>');
    L.push('    <encoding><software>Bassline Transcriber</software>' +
      `<encoding-date>${new Date().toISOString().slice(0, 10)}</encoding-date></encoding>`);
    L.push('  </identification>');
    L.push('  <part-list>');
    // plucked (pizz.) acoustic bass rather than arco double bass
    const [part, inst, sound, prog] = { cello: ['Cello', 'Violoncello', 'strings.cello', 43], melody: ['Melody', 'Piano', 'keyboard.piano', 1] }[meta.instrument]
      || ['Bass', 'Acoustic Bass', 'pluck.bass.acoustic', 33];
    L.push(`    <score-part id="P1"><part-name>${part}</part-name>` +
      `<score-instrument id="P1-I1"><instrument-name>${inst}</instrument-name>` +
      `<instrument-sound>${sound}</instrument-sound></score-instrument>` +
      `<midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>${prog}</midi-program></midi-instrument>` +
      '</score-part>');
    L.push('  </part-list>');
    L.push('  <part id="P1">');

    let prevChord = null;
    score.measures.forEach((meas, mi) => {
      if (mi < from || mi >= to) {
        if (meas.chords.length) prevChord = meas.chords[meas.chords.length - 1];
        return;
      }
      const blank = mi < body;
      if (blank) meas = { items: [{ rest: true, measureRest: true, start: 0, dur: bpb * TPB, dots: 0 }], chords: bars.rest ? [] : meas.chords, marks: [] };
      L.push(`    <measure number="${mi + 1 - base}">`);
      if (mi === from) {
        L.push('      <attributes>');
        L.push(`        <divisions>${TPB}</divisions>`);
        L.push(`        <key><fifths>${sigFifths}</fifths></key>`);
        L.push(`        <time${mi > first ? ' print-object="no"' : ''}><beats>${bpb}</beats><beat-type>4</beat-type></time>`);
        if (transposing) {
          L.push('        <clef><sign>F</sign><line>4</line></clef>');
          L.push('        <transpose><diatonic>0</diatonic><chromatic>0</chromatic><octave-change>-1</octave-change></transpose>');
        } else if (p.clefMode === 'treble') {
          L.push('        <clef><sign>G</sign><line>2</line></clef>');
        } else if (p.clefMode === 'bass') {
          L.push('        <clef><sign>F</sign><line>4</line></clef>');
        } else {
          L.push('        <clef><sign>F</sign><line>4</line><clef-octave-change>-1</clef-octave-change></clef>');
        }
        if (blank && bars.rest && !range) L.push(`        <measure-style><multiple-rest>${body - first}</multiple-rest></measure-style>`);
        L.push('      </attributes>');
        if (mi === first) {
          const bpm = Math.round(meta.bpm);
          L.push('      <direction placement="above"><direction-type><metronome parentheses="no">' +
            `<beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type>` +
            `<sound tempo="${bpm}"${part === 'Bass' ? ' pizzicato="yes"' : ''}/></direction>`);
          if (p.markSwing && isSwingGrid(p)) {
            // MusicXML 4.0 swing: visible "Swing" plus a 2:1 eighth-note swing for playback
            L.push('      <direction placement="above"><direction-type><words font-weight="bold">Swing</words></direction-type>' +
              '<sound><swing><first>2</first><second>1</second><swing-type>eighth</swing-type></swing></sound></direction>');
          }
        }
        if (mi && p.showChords && prevChord && !meas.chords.some(c => c.tick === 0)) {
          L.push('      ' + prevChord.xml); // restate the chord carried into this chunk
        }
      }
      if (!range && meta.times && meta.times[mi] && !(blank && bars.rest)) { // where this bar is in the recording (the preview draws it itself)
        L.push(`      <direction placement="above"><direction-type><words font-size="8">${esc(meta.times[mi])}</words></direction-type></direction>`);
      }
      const accState = new Map(); // "step+octave" -> alter currently in force
      const mChords = p.showChords ? meas.chords : [];
      const mMarks = p.showMarks ? meas.marks : [];
      let ci = 0, ri = 0, activeChord = null;
      // chord in effect at a tick in this measure (carried over from earlier measures)
      const chordAtTick = tick => {
        let c = prevChord;
        for (const x of meas.chords) if (x.tick <= tick) c = x;
        return c;
      };
      let chorusDone = !(p.showChorus && meas.chorus);
      for (const it of meas.items) {
        if (!chorusDone && meas.chorus.tick < it.start + it.dur) {
          chorusDone = true;
          const off = meas.chorus.tick - it.start;
          L.push('      <direction placement="above"><direction-type>' +
            `<words font-weight="bold" font-size="11" enclosure="rectangle">Chorus ${meas.chorus.n}</words></direction-type>` +
            (off > 0 ? `<offset>${off}</offset>` : '') + '</direction>');
        }
        while (ri < mMarks.length && mMarks[ri].tick < it.start + it.dur) {
          const r = mMarks[ri++];
          const off = r.tick - it.start;
          L.push('      <direction placement="above"><direction-type>' +
            `<rehearsal font-weight="bold" font-size="14">${esc(r.text)}</rehearsal></direction-type>` +
            (off > 0 ? `<offset>${off}</offset>` : '') + '</direction>');
        }
        // chord symbols go just before the note/rest they start on (offset if mid-note)
        while (ci < mChords.length && mChords[ci].tick < it.start + it.dur) {
          const c = mChords[ci++];
          const off = c.tick - it.start;
          const withOff = c.xml.includes('<staff>')
            ? c.xml.replace('<staff>', `<offset>${off}</offset><staff>`)
            : c.xml.replace(/<\/harmony>\s*$/, `<offset>${off}</offset></harmony>`);
          L.push('      ' + (off > 0 ? withOff : c.xml));
        }
        activeChord = chordAtTick(it.start);
        const pitches = it.rest ? [null] : (it.midis || [it.midi]);
        // a chord change in the middle of a held note (no notehead there for a lyric):
        // write the degree(s) against the new chord as small text at that beat
        if (p.showDegrees && !it.rest && BT.chords) {
          for (const c of meas.chords) {
            if (c.tick <= it.start || c.tick >= it.start + it.dur || !c.tones) continue;
            const text = pitches.map((m, k) => (it.ghosts && it.ghosts[k] ? '' : BT.chords.degreeLabel(m, c))).reverse().filter(Boolean).join('/');
            if (text) {
              L.push('      <direction placement="below"><direction-type><words font-size="7">' + esc(text) + '</words></direction-type>' +
                `<offset>${c.tick - it.start}</offset></direction>`);
            }
          }
        }
        if (it.extraOf) for (const m of pitches) { const x = it.extraOf.get(m); if (x && x.before) L.push('      ' + x.before); }
        pitches.forEach((noteMidi, ci2) => {
        const chordTone = ci2 > 0;
        const cutIn = mi === Math.max(first, body) && it.start === 0, cutOut = mi === end - 1 && it.start + it.dur === bpb * TPB; // (held from or into a bar that isn't written)
        const tieStop = !it.rest && !cutIn && (it.tieStop || !!(it.tieInM && it.tieInM.has(noteMidi)));
        const tieStart = !it.rest && !cutOut && (it.tieStart || !!(it.tieOutM && it.tieOutM.has(noteMidi)));
        const parts = chordTone ? ['<chord/>'] : [];
        if (it.rest) {
          parts.push(it.measureRest ? '<rest measure="yes"/>' : '<rest/>');
          parts.push(`<duration>${it.dur}</duration>`);
          parts.push('<voice>1</voice>');
          if (!it.measureRest) parts.push(`<type>${it.type}</type>`);
          for (let d = 0; d < it.dots; d++) parts.push('<dot/>');
          if (it.tuplet) parts.push('<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>');
        } else {
          const writtenMidi = transposing ? noteMidi + 12 : noteMidi;
          const sp = spellNote(writtenMidi, fifths, p.chordSpelling ? activeChord : null);
          parts.push('<pitch>' + `<step>${sp.step}</step>` + (sp.alter ? `<alter>${sp.alter}</alter>` : '') +
            `<octave>${sp.octave}</octave></pitch>`);
          parts.push(`<duration>${it.dur}</duration>`);
          if (tieStop) parts.push('<tie type="stop"/>');
          if (tieStart) parts.push('<tie type="start"/>');
          parts.push('<voice>1</voice>');
          parts.push(`<type>${it.type}</type>`);
          for (let d = 0; d < it.dots; d++) parts.push('<dot/>');
          const key = sp.step + sp.octave;
          const current = accState.has(key) ? accState.get(key) : keyAlter(sp.step, sigFifths);
          const ghost = !!(it.ghosts && it.ghosts[ci2]);
          if (current !== sp.alter && !tieStop && !ghost) {
            parts.push(`<accidental>${sp.alter === 1 ? 'sharp' : sp.alter === -1 ? 'flat' : 'natural'}</accidental>`);
          }
          accState.set(key, sp.alter);
          if (it.tuplet) parts.push('<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>');
          if (ghost) parts.push('<notehead>x</notehead>'); // ghost (dead) note
          if (it.beam1 && !chordTone) parts.push(`<beam number="1">${it.beam1}</beam>`);
          if (it.beam2 && !chordTone) parts.push(`<beam number="2">${it.beam2}</beam>`);
        }
        const nots = [];
        if (tieStop) nots.push('<tied type="stop"/>');
        if (tieStart) nots.push('<tied type="start"/>');
        if (it.tupletStart && !chordTone) nots.push('<tuplet type="start" bracket="yes"/>');
        if (it.tupletStop && !chordTone) nots.push('<tuplet type="stop"/>');
        const extra = it.extraOf && it.extraOf.get(noteMidi);
        if (extra && extra.notations) nots.push(extra.notations);
        if (nots.length) parts.push('<notations>' + nots.join('') + '</notations>');
        // chord degree under the note (one lyric line per chord tone, top note first)
        // (also on a tied continuation when the chord changes right there)
        const changesHere = tieStop && meas.chords.some(c => c.tick === it.start);
        const isGhost = !!(it.ghosts && it.ghosts[ci2]);
        if (p.showDegrees && !it.rest && !isGhost && (!tieStop || changesHere) && activeChord && BT.chords) {
          const deg = BT.chords.degreeLabel(noteMidi, activeChord);
          if (deg) {
            parts.push(`<lyric number="${pitches.length - ci2}" placement="below"><syllabic>single</syllabic>` +
              `<text font-size="7">${deg}</text></lyric>`);
          }
        }
        L.push((range && range.long ? '      <note print-object="no">' : '      <note>') + parts.join('') + '</note>');
        });
      }
      if (meas.chords.length) prevChord = meas.chords[meas.chords.length - 1];
      if (mi === end - 1) {
        L.push('      <barline location="right"><bar-style>light-heavy</bar-style></barline>');
      } else if (p.showChorus && score.measures[mi + 1].chorus && score.measures[mi + 1].chorus.tick === 0 && score.measures[mi + 1].chorus.n > 1) {
        L.push('      <barline location="right"><bar-style>light-light</bar-style></barline>'); // the form starts again
      }
      L.push('    </measure>');
    });
    L.push('  </part>');
    L.push('</score-partwise>');
    return L.join('\n');
  }

  BT.notation = { TPB, buildScore, toMusicXML, noteName, makeBeatMap };
})(window.BT = window.BT || {});
