// Checks Luxembourg's geo file and server figures against live data (docs/COUNTRY.md). No web server needed.
//   node test/lu.mjs
import fs from 'node:fs';
import { respond } from '../server/lu.mjs';

const H = 3600000, QH = 900000, DAY = 864e5;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-lu.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-lu.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._LU).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'lu' && geo.zones._LU?.d.startsWith('M'), 'zone _LU with an outline');
check(x1 - x0 > 40 && x1 - x0 < 90 && y1 - y0 > 60 && y1 - y0 < 110, 'view is the size of Luxembourg');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 5, `unit ${u[5]}: zone, fuel, capacity`);
  check(u[1] >= x0 - 1 && u[1] <= x1 + 1 && u[2] >= y0 - 1 && u[2] <= y1 + 1, `unit ${u[5]}: position inside Luxembourg's box`);
}
const vianden = geo.units.filter(u => u[5].startsWith('Vianden ') && u[4] === 'Storage');
check(vianden.length === 11 && Math.abs(vianden.reduce((s, u) => s + u[6], 0) - 1294) < 5, 'eleven Vianden units, about 1294 MW');
for (const f of Object.keys(geo.cap._LU)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._LU[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`); }
for (const to of ['_DEAMP', '_BE', '_FR44']) {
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
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW${q.est ? ', estimated' : ''}`);
    console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 200 && q.demand < 1500, 'demand is plausible');
    check(q.gen && sum(q.gen) > 0, 'generation by fuel present');
    if (!q.gen) continue;
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Luxembourg):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(['DE', '_BE'].every(c => d.borders.some(b => b.to === c)), 'the German and Belgian borders');
  for (const [name, rows] of [['day-ahead prices', d.prices._LU], ['imbalance prices', d.imbalances._LU]]) {
    if (!rows) { console.log(`  ${name}: none`); check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= H, `${name} reach the figures' time`);
  }
  const metered = Object.entries(d.units);
  console.log(`  metered units: ${metered.length}${metered.length ? `, ${Math.round(sum(d.units))} MW` : ''}`);
  for (const [id, mw] of metered) check(geo.units.some(u => u[0] === id && mw >= 0 && mw <= u[6] * 1.1), `metered unit ${id} = ${mw} MW`);
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t <= 3 * H + QH, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
const old = await run('8 days ago (Vianden units published)', Date.now() - 8 * DAY);
if (old) check(Object.keys(old.units).length > 0, 'metered Vianden units for an older time');
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
