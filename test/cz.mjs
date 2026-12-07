// Checks Czechia's geo file and server figures against live data from ENTSO-E, ČEPS, OTE and ČNB (docs/COUNTRY.md). No web server
// needed.
//   ENTSOE_PER_MIN=40 node test/cz.mjs
import fs from 'node:fs';
import { respond } from '../server/cz.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['_DE50H', '_DETEN', '_PL', 'SK', '_AT'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-cz.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-cz.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._CZ).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'cz' && geo.zones._CZ?.d.startsWith('M'), 'zone _CZ with an outline');
check(x1 - x0 > 400 && x1 - x0 < 560 && y1 - y0 > 220 && y1 - y0 < 360, 'view is the size of Czechia');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside Czechia's box`);
}
for (const name of ['Temelín', 'Dukovany', 'Dlouhé Stráně']) check(geo.units.some(u => u[5].startsWith(name)), `station ${name}`);
for (const f of Object.keys(geo.cap._CZ)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._CZ[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`); }
for (const to of NEIGHBOURS) {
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
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW${q.est ? ', part estimated' : ''}`);
    console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 3500 && q.demand < 13500, 'demand is plausible');
    check(q.gen && sum(q.gen) > 3000, 'generation by fuel present');
    if (!q.gen) continue;
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0) + (d.internal || []).reduce((s, [a, b, mw]) => s + (b === z ? mw : a === z ? -mw : 0), 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
    check(Math.abs(pc) < 15, 'balance gap under 15% (more would mean a wrong sign or a missing series)');
  }
  console.log('  borders (+ into Czechia):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(NEIGHBOURS.every(c => d.borders.some(b => b.to === c)), 'all the borders');
  for (const [name, rows, slack] of [['day-ahead prices', d.prices._CZ, H], ['imbalance prices (estimate)', d.imbalances._CZ, 3 * H]]) {
    if (!rows) { console.log(`  ${name}: none`); check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at or before the figures' time €${now?.[1]}/MWh (${now ? stamp(now[0]) : '-'})`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= slack, `${name} reach the figures' time`);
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
if (live) check(Date.now() - live.t < 2 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
const old = await run('4 days ago (output per unit is out by then)', Date.now() - 96 * H);
if (old) check(Object.keys(old.units).length >= 8, 'metered stations for a four-day-old time');
await run('The night the clocks went back', Date.parse('2026-10-25T01:20:00Z'));
try { await respond(Date.parse('2001-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
