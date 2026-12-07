// Checks Spain's geo file and server figures against REE's live data (docs/COUNTRY.md). No web server needed.
//   node test/es.mjs
import fs from 'node:fs';
import { respond, stampToMs, figures } from '../server/es.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-es.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
const islands = Object.keys(geo.zones).filter(z => geo.zones[z].island);
console.log(`geo-es.json: ${Object.keys(geo.zones).length} zones (${islands.join(', ')} islands without data), ${geo.units.length} units (${sum(geo.units.map(u => u[6]))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._ES).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'es' && Object.values(geo.zones).every(z => z.d.startsWith('M')), 'every zone has an outline');
check(!geo.zones._ES.island && islands.join() === '_ES53,_ES70', 'one mainland zone and two island zones');
check(x1 - x0 > 900 && x1 - x0 < 1500 && y1 - y0 > 700 && y1 - y0 < 1200, 'view is the size of mainland Spain and the Balearics');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(u[3] === '_ES' && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside the view`);
}
for (const f of Object.keys(geo.cap._ES)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._ES[f] || 0) * 1.02 + 1, `drawn ${f} (${drawn} MW) within installed`); }
for (const to of ['_FR76', '_FR75', 'PT', 'MA', 'AD']) check(geo.lines.some(l => l.to === to), `a line to ${to}`);
for (const to of ['FR', 'PT', 'MA', 'AD']) { const same = geo.lines.filter(l => (to === 'FR' ? l.to.startsWith('_FR') : l.to === to)); check(Math.abs(same.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `shares to ${to} add to 1`); }

// ---------- the feed's clock-change stamps
check(stampToMs('2026-10-25 2A:00') === Date.parse('2026-10-25T00:00Z') && stampToMs('2026-10-25 2B:00') === Date.parse('2026-10-25T01:00Z'), 'repeated autumn hour');
check(stampToMs('2026-10-25 03:00') === Date.parse('2026-10-25T02:00Z') && stampToMs('2026-03-29 01:55') === Date.parse('2026-03-29T00:55Z') && stampToMs('2026-03-29 03:00') === Date.parse('2026-03-29T01:00Z'), 'around both clock changes');
// ---------- a faulty France column is replaced
const faulty = figures({ dem: 30000, eol: 5000, nuc: 6000, gf: 0, car: 0, cc: 15000, hid: 8000, sol: 0, solFot: 0, solTer: 0, bio: 500, cogenResto: 2000, conb: 0, inter: -6500, icb: 0, impFra: 100, expFra: 0, impPor: 0, expPor: -3000, impMar: 0, expMar: -500, impAnd: 50, expAnd: 0 });
check(faulty.borders.find(b => b.to === 'FR').mw === -2950 && faulty.netImport === -6500 && faulty.borders.find(b => b.to === 'AD').mw === -50, 'France from net exchange; Andorra counted as export');

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const lag = (asked - d.t) / 60000;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round(lag)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H, 'time within three hours before the one asked');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW${q.est ? ', part estimated' : ''}`);
    console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 15000 && q.demand < 48000, 'demand is plausible');
    check(q.gen && sum(q.gen) > 10000, 'generation by fuel present');
    if (!q.gen) continue;
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0) + (d.internal || []).reduce((s, [a, b, mw]) => s + (b === z ? mw : a === z ? -mw : 0), 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Spain):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  if (d.internal) console.log('  internal:', d.internal.map(([a, b, mw]) => `${a} to ${b} ${mw}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(['FR', 'PT', 'MA', 'AD'].every(c => d.borders.some(b => b.to === c)), 'the four borders');
  const rows = d.prices._ES;
  if (!rows) check(false, 'day-ahead prices present');
  else {
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  day-ahead prices: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), 'prices in order and in the window');
    check(now && d.t - now[0] <= H, 'prices reach the figures\' time');
  }
  console.log('  imbalance prices: none (not published without an ESIOS token)');
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
await run('A year ago', Date.now() - 365 * 24 * H);
try { await respond(Date.now() + 48 * H); check(false, 'a time with no data should throw'); }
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
  check(got.length >= 60 && d.unitsAt <= d.t, 'stations metered for a time a week ago');
  for (const [id, mw] of got) check(name(id) && mw >= 0 && mw <= name(id)[6] * 1.25 + 10, `metered station ${name(id)?.[5] ?? id}: ${mw} MW against capacity ${name(id)?.[6]}`);
  check(Object.keys(geo.a73 || {}).every(k => name(geo.a73[k])), 'every unit code points at a drawn station');
} catch (e) { check(false, 'stations a week ago: ' + e.message); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
