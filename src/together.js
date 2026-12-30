// One project changed on two devices: bring the two together part by part, so that
// a marker placed on one is never lost to a speed changed on the other.
//
//   base    what both had when this device last read or wrote project.json
//           ({ settings, markers, loops }; null: not known)
//   mine    this device's, theirs: the one just read
//
// What only one of them changed is taken from that one. Changed on both: the one
// changed last (mineNewer). Without a base nothing is taken for deleted.
// Transcriptions are brought together in sheets.js.
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Markers: a list of times.
export function mergeMarkers(base, mine, theirs) {
  const had = new Set(base || []), here = new Set(mine || []), there = new Set(theirs || []);
  const keep = (t) => (here.has(t) && there.has(t)) || !had.has(t); // (in one only: new there, unless it was in both before)
  return [...new Set([...here, ...there])].filter(keep).sort((a, b) => a - b);
}

export function mergeLoops(base, mine, theirs, mineNewer) {
  const by = (l) => new Map((l || []).map((x) => [x.id, x]));
  const had = by(base), here = by(mine), there = by(theirs), out = [];
  for (const id of new Set([...here.keys(), ...there.keys()])) {
    const a = here.get(id), b = there.get(id), was = had.get(id);
    if (a && b) out.push(same(a, b) || same(a, was) ? b : same(b, was) ? a : mineNewer ? a : b);
    else if (!was || !same(a || b, was)) out.push(a || b); // (new, or changed after the other deleted it)
  }
  return out;
}

export function mergeSettings(base, mine, theirs, mineNewer) {
  const out = {};
  for (const k of new Set([...Object.keys(theirs || {}), ...Object.keys(mine || {})])) {
    if (k === 'sheets') continue;
    const a = mine?.[k], b = theirs?.[k];
    const pick = base ? (same(a, base[k]) ? b : same(b, base[k]) ? a : mineNewer ? a : b)
      : a === undefined ? b : b === undefined ? a : mineNewer ? a : b;
    if (pick !== undefined) out[k] = pick;
  }
  return out;
}

export const baseOf = ({ settings, markers, loops }) => {
  const { sheets, ...rest } = settings || {};
  return { settings: rest, markers: markers || [], loops: loops || [] };
};
export { same };
