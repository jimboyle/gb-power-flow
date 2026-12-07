// Checks Romania's geo file and server figures against live data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/ro.mjs
import fs from 'node:fs';
import { respond } from '../server/ro.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['HU', 'BG', 'RS', 'MD', 'UA'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-ro.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-ro.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._RO).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'ro' && geo.zones._RO?.d.startsWith('M'), 'zone _RO with an outline');
check(x1 - x0 > 550 && x1 - x0 < 900 && y1 - y0 > 400 && y1 - y0 < 750, 'view is the size of Romania');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] > 0, `unit ${u[5]}: zone, fuel, capacity`);
  check(u[1] >= x0 - 3 && u[1] <= x1 + 3 && u[2] >= y0 - 3 && u[2] <= y1 + 3, `unit ${u[5]}: inside Romania's box`);
}
for (const f of Object.keys(geo.cap._RO)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const to of ['_HU', 'BG', 'RS', 'MD', 'UA']) {
  const same = geo.lines.filter(l => l.to === to);
  check(same.length && Math.abs(same.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${to}, shares adding to 1`);
}

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const lag = (asked - d.t) / 60000;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round(lag)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW`);
    console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 3000 && q.demand < 12000, 'demand is plausible');
    check(sum(q.gen) > 1500, 'generation by fuel present');
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Romania):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0), net = d.national.netImport, metered = d.borders.every(b => b.kind === 'metered');
  console.log(`  net import ${net} MW (metered), sum of borders ${total} MW, difference ${total - net} MW`);
  check(NEIGHBOURS.every(c => d.borders.some(b => b.to === c)), 'all five borders');
  // metered tie lines must add up (25 MW of slack when the net is near zero); schedules cannot, and must say so
  if (metered) check(Math.abs(total - net) <= Math.max(25, 0.05 * Math.abs(net)), 'metered borders add up to net import');
  else check(d.notes.some(n => n.includes('schedules')), 'scheduled borders are explained in notes');
  for (const [name, rows] of [['day-ahead prices', d.prices._RO], ['imbalance prices', d.imbalances._RO]]) {
    if (!rows) { console.log(`  ${name}: none`); check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; last at or before the figures' time ${stamp(now?.[0] ?? 0)} €${now?.slice(1).join(' / ')}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= (name.startsWith('day') ? H : 3 * H), `${name} reach the figures' time`);
  }
  const ids = Object.keys(d.units);
  console.log(`  metered stations: ${ids.length}${ids.length ? ` at ${new Date(d.unitsAt).toISOString().slice(0, 16)}Z: ` + ids.map(i => `${geo.units.find(u => u[0] === i)?.[5]} ${d.units[i]}`).join(', ') : ''}`);
  for (const id of ids) { const u = geo.units.find(u => u[0] === id); check(u && d.units[id] <= u[6] * 1.3 + 20, `metered ${u?.[5] ?? id}: ${d.units[id]} MW against ${u?.[6]} MW`); }
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < H && live.borders.every(x => x.kind === 'metered'), 'live figures are recent, with metered borders');
await run('30 hours ago', Date.now() - 30 * H);
const week = await run('6 days ago (output per unit is out by then)', Date.now() - 6 * 24 * H);
if (week) check(Object.keys(week.units).length >= 20, 'metered stations for a six-day-old time');
try { await respond(Date.now() + 10 * 24 * H); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
