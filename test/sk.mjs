// Checks Slovakia's geo file and server figures against live ENTSO-E data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/sk.mjs
import fs from 'node:fs';
import { respond } from '../server/sk.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['CZ', 'PL', 'HU', 'UA'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-sk.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-sk.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(sum(geo.units.map(u => u[6])))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._SK).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'sk' && geo.zones._SK?.d.startsWith('M'), 'zone _SK with an outline');
check(x1 - x0 > 330 && x1 - x0 < 520 && y1 - y0 > 150 && y1 - y0 < 320, 'view is the size of Slovakia');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside Slovakia's box`);
}
for (const [name, mw] of [['Mochovce', 1882], ['Bohunice', 1000], ['Gabčíkovo', 720], ['Čierny Váh', 734]]) {
  const got = sum(geo.units.filter(u => u[5].startsWith(name)).map(u => u[6]));
  check(Math.abs(got - mw) < 30, `${name}: ${Math.round(got)} MW, about ${mw} expected`);
}
for (const f of Object.keys(geo.cap._SK)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = sum(geo.units.filter(u => u[4] === f).map(u => u[6])); check(drawn <= (geo.cap._SK[f] || 0) * 1.05 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed (${geo.cap._SK[f] || 0})`); }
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
  if (took > 30000) console.log('  WARNING: reply took more than 30 s (ENTSO-E response time, and the test limit of 40 requests a minute)');
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  const q = d.zones._SK;
  console.log(`  _SK: demand ${q.demand} MW, charge ${q.charge} MW`);
  console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
  check(q.demand > 1500 && q.demand < 6000, 'demand is plausible');
  check(q.gen && sum(Object.values(q.gen)) > 1000, 'generation by fuel present');
  const total = sum(d.borders.map(b => b.mw));
  if (q.gen) {
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const gen = sum(Object.values(q.gen)), gap = gen - q.charge - q.demand + total, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${gen} - charge ${q.charge} - demand ${q.demand} + flows ${total} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Slovakia):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(d.borders.length === 4 && NEIGHBOURS.every(c => d.borders.some(b => b.to === c)), 'the four borders');
  const rows = d.prices._SK || [];
  const here = rows.filter(r => r[0] <= d.t).at(-1);
  console.log(`  day-ahead prices: ${rows.length}${rows.length ? `, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${here?.[1]}/MWh` : ''}`);
  check(rows.length > 40 && rows.every((x, i) => x[0] >= d.t - 50 * H && x[0] <= d.t + 26 * H && Number.isFinite(x[1]) && (!i || x[0] > rows[i - 1][0])), 'day-ahead prices present, in order and in the window');
  check(here && d.t - here[0] < H, "prices reach the figures' time");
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
await run('30 hours ago', Date.now() - 30 * H);
const week = await run('7 days ago', Date.now() - 7 * 24 * H);
if (week) check(Object.keys(week.units).length >= 12, 'metered stations for a week-old time');
try { await respond(Date.parse('2000-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502 && e.message.startsWith('no ENTSO-E'), 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
