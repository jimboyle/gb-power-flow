// Checks Austria's geo file and server figures against live ENTSO-E data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/at.mjs
import fs from 'node:fs';
import { respond } from '../server/at.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['DE', 'CZ', 'HU', 'SI', 'IT', 'CH'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-at.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-at.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._AT).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'at' && geo.zones._AT?.d.startsWith('M'), 'zone _AT with an outline');
check(x1 - x0 > 480 && x1 - x0 < 620 && y1 - y0 > 220 && y1 - y0 < 360, 'view is the size of Austria');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const [unit, id] of Object.entries(geo.entsoe)) check(geo.units.some(u => u[0] === id), `ENTSO-E unit ${unit} points at a station`);
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 50, `unit ${u[5]}: zone, fuel, 50 MW or more`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: inside Austria's box`);
}
for (const name of ['Malta-Hauptstufe', 'Limberg II', 'Limberg III', 'Altenwörth', 'KW Simmering']) check(geo.units.some(u => u[5] === name), `station ${name}`);
for (const f of Object.keys(geo.cap._AT)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._AT[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`); }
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
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW`);
    console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 3000 && q.demand < 14000, 'demand is plausible');
    check(q.gen && sum(q.gen) > 1000, 'generation by fuel present');
    if (!q.gen) continue;
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Austria):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(d.borders.length === 6 && NEIGHBOURS.every(c => d.borders.some(b => b.to === c)), 'the six borders');
  for (const [name, rows] of [['day-ahead prices', d.prices._AT]]) {
    if (!rows) { console.log(`  ${name}: none`); check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= H, `${name} reach the figures' time`);
  }
  const ids = Object.keys(d.units);
  console.log(`  metered stations: ${ids.length}${ids.length ? ` at ${stamp(d.unitsAt)}: ` + ids.map(i => `${geo.units.find(u => u[0] === i)?.[5]} ${d.units[i]}`).join(', ') : ''}`);
  for (const id of ids) { const u = geo.units.find(u => u[0] === id); check(u && d.units[id] <= u[6] * 1.3 + 20, `metered ${u?.[5] ?? id}: ${d.units[id]} MW against ${u?.[6]} MW`); }
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < 3 * H, 'live figures are recent');
const past = Date.now() - 30 * H, p = await run('30 hours ago', past);
if (p) check(past - p.t < H, 'past figures are for the time asked');
const week = await run('7 days ago (output per unit is out by then)', Date.now() - 7 * 24 * H);
if (week) check(Object.keys(week.units).length >= 8, 'metered stations for a week-old time');
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
