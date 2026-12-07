// Checks Slovenia's geo file and server figures against live data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/si.mjs
import fs from 'node:fs';
import { respond } from '../server/si.mjs';

const H = 3600000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-si.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-si.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._SI).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'si' && geo.zones._SI?.d.startsWith('M'), 'zone _SI with an outline');
check(x1 - x0 > 150 && x1 - x0 < 320 && y1 - y0 > 100 && y1 - y0 < 250, 'view is the size of Slovenia');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] > 0, `unit ${u[5]}: zone, fuel, capacity`);
  check(u[1] >= x0 - 3 && u[1] <= x1 + 3 && u[2] >= y0 - 3 && u[2] <= y1 + 3, `unit ${u[5]}: position inside Slovenia's box`);
}
check(geo.units.some(u => u[4] === 'Nuclear' && u[6] === 696), 'Krško is drawn');
for (const f of Object.keys(geo.cap._SI)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._SI[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`); }
for (const to of ['_AT', 'IT', '_HR', '_HU']) {
  const same = geo.lines.filter(l => l.to === to);
  check(same.length && Math.abs(same.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${to}, shares adding to 1`);
}

// ---------- server
// settled: a time old enough for Borzen to have published imbalance prices
async function run(label, t, settled = false) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (lag ${Math.round((asked - d.t) / 60000)} min from the hour's start), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % H === 0 && d.t <= asked && asked - d.t < 4 * H, 'an hour starting within three hours before the one asked');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW${q.est ? ', part estimated' : ''}`);
    console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 500 && q.demand < 3500, 'demand is plausible');
    check(q.gen && sum(q.gen) > 300, 'generation by fuel present');
    if (!q.gen) continue;
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Slovenia):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(['IT', 'HR', 'AT', 'HU'].every(c => d.borders.some(b => b.to === c)), 'the four borders');
  for (const [name, rows, needed] of [['day-ahead prices', d.prices._SI, true], ['imbalance prices', d.imbalances._SI, settled]]) {
    if (!rows) { console.log(`  ${name}: none`); check(!needed, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.slice(1).join(' / €')}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] < H, `${name} reach the figures' time`);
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
if (live) check(Date.now() - live.t < 4 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
const week = await run('6 days ago (output per unit is out by then)', Date.now() - 6 * 24 * H);
if (week) check(Object.keys(week.units).length >= 4, 'metered stations for a six-day-old time');
await run('A settled month', Date.parse('2026-10-20T12:30:00Z'), true);
// the 25-hour day: BSP's quarter-hours (with 9B to 12B) must land where Borzen's UTC times put the same prices
const autumn = await run('The autumn clock change', Date.parse('2026-10-25T12:30:00Z'), true);
if (autumn) {
  const p = new Map(autumn.prices._SI);
  for (const [at, v] of [['2026-10-24T22:00Z', 193.4], ['2026-10-25T00:45Z', 214.54], ['2026-10-25T01:45Z', 184.83]]) check(p.get(Date.parse(at)) === v, `SIPX at ${at} is ${v}, got ${p.get(Date.parse(at))}`);
}
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
