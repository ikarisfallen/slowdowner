// A rest of several bars written as one: a thick bar with the number of bars over
// it. In the file they are ordinary bars, with <multiple-rest> in the first; drawn, the
// ones a sheet begins with become one bar here (OSMD cannot place such a rest in lines
// that keep a set number of bars, or tell where it is).

// The same score with the long rest it begins with as one bar: { n (how many bars it
// stands for), text }, or null when it has none.
export function leadRest(text) {
  if (!text.includes('<multiple-rest')) return null;
  const doc = new DOMParser().parseFromString(text, 'application/xml'), parts = [...doc.querySelectorAll('part')];
  const n = Math.round(+parts[0]?.querySelector(':scope > measure')?.querySelector('multiple-rest')?.textContent || 0);
  const all = parts.map((p) => [...p.querySelectorAll(':scope > measure')]);
  if (n < 2 || all.some((ms) => ms.length <= n || ms.slice(0, n).some((m) => m.querySelector('pitch, harmony')))) return null;
  for (const ms of all) {
    const m = ms[0], div = +(m.querySelector('divisions')?.textContent || 1), beats = +(m.querySelector('time > beats')?.textContent || 4), type = +(m.querySelector('time > beat-type')?.textContent || 4);
    ms.slice(1, n).forEach((x) => x.remove());
    m.querySelectorAll('measure-style').forEach((x) => x.remove());
    m.querySelectorAll(':scope > note, :scope > backup, :scope > forward').forEach((x) => x.remove());
    const rest = `<x>${`<note print-object="no"><rest/><duration>${(div * 4) / type}</duration><voice>1</voice></note>`.repeat(beats)}</x>`;
    const at = m.querySelector(':scope > barline[location="right"]');
    for (const r of [...new DOMParser().parseFromString(rest, 'application/xml').documentElement.children]) m.insertBefore(doc.importNode(r, true), at);
    m.setAttribute('implicit', 'yes'); // (the lines count from the bar after it)
  }
  return { n, text: new XMLSerializer().serializeToString(doc) };
}

// Draws it from x0 to x1 on the staff whose top line is at y; sp: between two staff lines.
export function drawLongRest(svg, { x0, x1, y, sp, n, color }) {
  const put = (tag, at, text) => {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const k in at) e.setAttribute(k, typeof at[k] === 'number' ? at[k].toFixed(1) : at[k]);
    if (text != null) e.textContent = text;
    svg.append(e);
  };
  const a = x0 + sp, b = Math.max(a + 2 * sp, x1 - sp), up = sp * 0.16;
  put('rect', { x: a, y: y + 1.65 * sp, width: b - a, height: 0.7 * sp, fill: color, stroke: 'none' });
  for (const x of [a, b - up]) put('rect', { x, y: y + sp, width: up, height: 2 * sp, fill: color, stroke: 'none' });
  put('text', { x: (a + b) / 2, y: y - 0.7 * sp, 'font-size': 2.3 * sp, 'font-family': 'Times New Roman, serif', 'font-weight': 'bold', 'text-anchor': 'middle', fill: color, stroke: 'none', class: 'long-rest' }, String(n));
}
