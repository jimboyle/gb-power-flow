// Checks Hungary's geo file and server figures against live MAVIR, HUPX and ENTSO-E data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/hu.mjs
// It takes about three minutes and makes about seven MAVIR requests, of the 60 an hour MAVIR allows. It pauses between
// the moments it checks, since MAVIR also turns away quick bursts.
import fs from 'node:fs';
import { respond } from '../server/hu.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['AT', 'SK', 'RO', 'RS', 'HR', 'SI', 'UA'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const pause = () => new Promise(r => setTimeout(r, 60000));
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-hu.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-hu.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(sum(geo.units.map(u => u[6])))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._HU).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'hu' && geo.zones._HU?.d.startsWith('M'), 'zone _HU with an outline');
check(x1 - x0 > 400 && x1 - x0 < 650 && y1 - y0 > 220 && y1 - y0 < 450, 'view is the size of Hungary');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside Hungary's box`);
}
const paks = geo.units.filter(u => u[5].startsWith('Paks'));
check(paks.length === 8 && Math.abs(sum(paks.map(u => u[6])) - 1900) < 150, 'eight Paks units, about 1900 MW');
for (const f of Object.keys(geo.cap._HU)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = sum(geo.units.filter(u => u[4] === f).map(u => u[6])); check(drawn <= (geo.cap._HU[f] || 0) * 1.05 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed (${geo.cap._HU[f] || 0})`); }
for (const c of NEIGHBOURS) {
  const l = geo.lines.filter(x => x.to.replace('_', '') === c);
  check(l.length && Math.abs(sum(l.map(x => x.share)) - 1) < 1e-9, `lines to ${c}, shares adding to 1`);
}

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const lag = (asked - d.t) / 60000, took = Date.now() - start;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round(lag)} min before), took ${took} ms, source ${d.source}`);
  check(took < 30000, 'reply within 30 s');
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  const q = d.zones._HU;
  console.log(`  _HU: demand ${q.demand} MW, charge ${q.charge} MW`);
  console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
  check(q.demand > 3000 && q.demand < 11000, 'demand is plausible');
  for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
  check(q.gen.Nuclear > 200 && q.gen.Nuclear < 2200, 'nuclear is plausible');
  const flows = sum(d.borders.map(b => b.mw)), gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
  const explained = d.notes.some(n => n.includes('do not balance'));
  console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
  check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  console.log('  borders (+ into Hungary):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${flows} MW`);
  check(Math.abs(flows - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(d.borders.length === 7 && NEIGHBOURS.every(c => d.borders.some(b => b.to === c)), 'all seven borders');
  const rows = d.prices._HU;
  if (!rows) { console.log('  day-ahead prices: none'); check(false, 'day-ahead prices present'); }
  else {
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  day-ahead prices: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H + QH && (!i || r[0] > rows[i - 1][0])), 'prices in order and in the window');
    check(now && d.t - now[0] < QH, "prices reach the figures' time");
  }
  console.log(`  imbalance prices: ${d.imbalances._HU?.length ?? 'none'}`);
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
if (live) check(Date.now() - live.t < 3 * H, 'live figures are recent');
await pause();
const past = await run('30 hours ago', Date.now() - 30 * H);
if (past) check(Object.keys(past.units).length >= 15, 'metered stations for yesterday');
await pause();
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502 && e.message.startsWith('no MAVIR'), 'no data gives 502, and not because MAVIR refused'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
