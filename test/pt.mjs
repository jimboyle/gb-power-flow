// Checks Portugal's geo file and server figures against REN's and ENTSO-E's live data (docs/COUNTRY.md). No web server needed.
//   node test/pt.mjs
import fs from 'node:fs';
import { respond } from '../server/pt.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-pt.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-pt.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._PT).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'pt' && geo.zones._PT?.d.startsWith('M'), 'zone _PT with an outline');
check(x1 - x0 > 180 && x1 - x0 < 400 && y1 - y0 > 500 && y1 - y0 < 700, 'view is the size of mainland Portugal');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
const inBox = (x, y) => x >= x0 - 3 && x <= x1 + 3 && y >= y0 - 3 && y <= y1 + 3;   // dams on the border river sit on the outline
for (const u of geo.units) {
  const offshore = u.length > 7, [x, y] = offshore ? [u[7], u[8]] : [u[1], u[2]];
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(inBox(x, y), `unit ${u[5]}: ${offshore ? 'landing point' : 'position'} inside Portugal's box`);
}
check(geo.units.some(u => u.length === 10), 'offshore wind with a landing point');
for (const f of Object.keys(geo.cap._PT)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) {
  const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0);
  if (drawn) console.log(`  drawn ${f}: ${Math.round(drawn)} MW`);
  check(drawn <= (geo.cap._PT[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`);
}
check(geo.lines.length > 0 && geo.lines.every(l => l.zone === '_PT' && l.to === '_ES'), 'every line goes to Spain');
check(Math.abs(geo.lines.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, 'line shares add to 1');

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
    check(q.demand > 2500 && q.demand < 12000, 'demand is plausible');
    check(q.gen && sum(q.gen) > 500, 'generation by fuel present');
    if (!q.gen) continue;
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Portugal):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(d.borders.length === 1 && d.borders[0].to === 'ES', 'one border, Spain');
  const rows = d.prices._PT;
  if (!rows) { console.log('  day-ahead prices: none'); check(false, 'day-ahead prices present'); }
  else {
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  day-ahead prices: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), 'prices in order and in the window');
    check(now && d.t - now[0] < H, "prices reach the figures' time");
  }
  console.log(`  imbalance prices: ${Object.keys(d.imbalances).length ? 'present' : 'none'}`);
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < 3 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
// older days: the spring clock change, and the hourly prices before October 2025
await run('Spring clock change 2025', Date.parse('2025-03-30T12:00:00Z'));
await run('Autumn clock change 2025, repeated hour', Date.parse('2025-10-26T01:30:00Z'));
// just after midnight the three hours before the asked time span two Portuguese days
await run('Just after Portuguese midnight', Math.floor(Date.now() / (24 * H)) * 24 * H + 60000);
// a day that has not started: REN has no data for it
try { await respond(Date.now() + 48 * H); check(false, 'a future time should throw'); }
catch (e) { console.log(`
A future time: ${e.code} ${e.message}`); check(e.code === 502 && e.message.startsWith('no REN figures'), 'an empty day is no data, not a failed request'); }
try { await respond(Date.parse('2000-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

// ---------- output per station, a week ago (ENTSO-E publishes it days late)
try {
  const asked = Date.now() - 8 * 24 * 3600e3;
  let d = await respond(asked);
  if (!Object.keys(d.units).length) { await new Promise(r => setTimeout(r, 20000)); d = await respond(asked); }   // a slow ENTSO-E
  const got = Object.entries(d.units);
  const name = id => geo.units.find(u => u[0] === id);
  console.log(`\nStations metered a week ago: ${got.length}, ${Math.round(got.reduce((s, u) => s + u[1], 0))} MW, from ${d.unitsAt ? new Date(d.unitsAt).toISOString().slice(0, 16) + 'Z' : '-'}`);
  console.log('  ' + got.filter(u => u[1] > 0).map(([id, mw]) => `${name(id)?.[5]} ${mw}`).join(', '));
  check(got.length >= 20 && d.unitsAt <= d.t, 'stations metered for a time a week ago');
  for (const [id, mw] of got) check(name(id) && mw >= 0 && mw <= name(id)[6] * 1.25 + 10, `metered station ${name(id)?.[5] ?? id}: ${mw} MW against capacity ${name(id)?.[6]}`);
  check(Object.keys(geo.a73 || {}).every(k => name(geo.a73[k])), 'every unit code points at a drawn station');
} catch (e) { check(false, 'stations a week ago: ' + e.message); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
