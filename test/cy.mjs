// Checks Cyprus's geo file and server figures against ENTSO-E's data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/cy.mjs
import fs from 'node:fs';
import { respond } from '../server/cy.mjs';

const H = 3600000, HH = 1800000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-cy.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-cy.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._CY).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'cy' && geo.zones._CY?.d.startsWith('M'), 'zone _CY with an outline');
check(x1 - x0 > 150 && x1 - x0 < 350 && y1 - y0 > 80 && y1 - y0 < 300, 'view is the size of Cyprus');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10 && u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}`);
check(geo.lines.length === 0, 'no interconnectors');
check(Object.values(geo.entsoe).every(id => geo.units.some(u => u[0] === id)), 'every ENTSO-E unit maps to a station');

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % HH === 0 && d.t <= asked && asked - d.t <= 3 * H + HH, 'time within three hours before the one asked');
  const q = d.zones._CY;
  console.log(`  _CY: demand ${q.demand} MW, charge ${q.charge} MW`);
  console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
  check(q.demand > 200 && q.demand < 1600, 'demand is plausible');
  check(sum(q.gen) > 150, 'generation by fuel present');
  for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
  const gap = sum(q.gen) - q.charge - q.demand, pc = 100 * gap / q.demand, explained = d.notes.some(n => n.includes('do not balance'));
  console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
  check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  console.log('  borders: none');
  check(d.borders.length === 0 && d.national.netImport === 0, 'no borders, no net import');
  const rows = d.prices._CY || [];
  console.log(`  day-ahead prices: ${rows.length}${rows.length ? `, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${rows.filter(r => r[0] <= d.t).at(-1)?.[1]}/MWh` : ''}`);
  check(rows.length > 40 && rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), 'prices present, in order and in the window');
  console.log(`  stations metered: ${Object.keys(d.units).length}, ${sum(d.units)} MW`);
  check(Object.keys(d.units).every(id => geo.units.some(u => u[0] === id)), 'station output on known stations');
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
await run('Live', null);
const past = await run('30 hours ago', Date.now() - 30 * H);
if (past) check(Object.keys(past.units).length === 1, 'Vasilikos is metered 30 hours back');
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
