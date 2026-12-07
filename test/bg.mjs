// Checks Bulgaria's geo file and server figures against ENTSO-E's data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/bg.mjs
import fs from 'node:fs';
import { respond } from '../server/bg.mjs';

const H = 3600000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-bg.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-bg.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${geo.units.reduce((s, u) => s + u[6], 0)} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._BG).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'bg' && geo.zones._BG?.d.startsWith('M'), 'zone _BG with an outline');
check(x1 - x0 > 350 && x1 - x0 < 700 && y1 - y0 > 200 && y1 - y0 < 600, 'view is the size of Bulgaria');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] > 0 && u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}`);
for (const f of FUELS) check(geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0) <= (geo.cap._BG[f] || 0), `drawn ${f} within installed`);
for (const to of ['_RO', 'RS', 'MK', '_GR', 'TR']) check(Math.abs(geo.lines.filter(l => l.to === to).reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${to}, shares adding to 1`);
check(Object.values(geo.entsoe).every(id => geo.units.some(u => u[0] === id)), 'every ENTSO-E unit maps to a station');

// ---------- server
// A slow ENTSO-E leaves things out of a first reply; ask again, as the page's next refresh would
async function complete(t, label) {
  const start = Date.now();
  let d = await respond(t);
  for (let i = 0; i < 3 && (!d.zones._BG.gen || !d.prices._BG || !d.unitsAt); i++) {
    console.log(`\n(${label}: reply after ${Date.now() - start} ms was incomplete; asking again)`);
    d = await respond(t);
  }
  return d;
}
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await complete(t, label); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % H === 0 && d.t <= asked && asked - d.t <= 4 * H, 'time within three hours before the one asked');
  const q = d.zones._BG;
  console.log(`  _BG: demand ${q.demand} MW, charge ${q.charge} MW${q.t ? `, its own time ${stamp(q.t)} (${Math.round((d.t - q.t) / H)} h before)` : ''}`);
  console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
  check(q.demand > 2000 && q.demand < 10000, 'demand is plausible');
  check(q.gen && sum(q.gen) > 1500, 'generation by fuel present');
  if (q.gen) {
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    // balance at the zone's own time, with the borders of that time
    const same = q.t ? await complete(q.t, "the zone's own time") : d, z = same.zones._BG;
    const into = same.borders.reduce((s, b) => s + b.mw, 0), gap = z.gen && !z.t ? sum(z.gen) - z.charge - z.demand + into : null;
    if (gap === null) check(false, 'figures at the zone\'s own time');
    else {
      const pc = 100 * gap / z.demand, explained = d.notes.some(n => n.includes('do not balance'));
      console.log(`    balance at ${stamp(same.t)}: gen ${sum(z.gen)} - charge ${z.charge} - demand ${z.demand} + borders ${into} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
      check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
    }
  }
  console.log('  borders (+ into Bulgaria):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(['RO', 'MK', 'GR', 'TR'].every(c => d.borders.some(b => b.to === c)), 'the four published borders');
  const rows = d.prices._BG || [];
  console.log(`  day-ahead prices: ${rows.length}${rows.length ? `, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${rows.filter(r => r[0] <= d.t).at(-1)?.[1]}/MWh` : ''}`);
  check(rows.length > 40 && rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), 'prices present, in order and in the window');
  console.log(`  stations metered: ${Object.keys(d.units).length}, ${sum(d.units)} MW${d.unitsAt ? ` for ${stamp(d.unitsAt)}` : ''}`);
  check(Object.keys(d.units).length >= 8 && Object.keys(d.units).every(id => geo.units.some(u => u[0] === id)), 'station output on known stations');
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
await run('Live', null);
await run('30 hours ago', Date.now() - 30 * H);
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
