// Checks Poland's geo file and server figures against PSE's live data (docs/COUNTRY.md). No web server needed.
//   node test/pl.mjs
import fs from 'node:fs';
import { respond } from '../server/pl.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['DE', 'CZ', 'SK', 'LT', 'SE', 'UA'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-pl.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
const stations = new Map(geo.units.map(u => [u[0], u]));
console.log(`geo-pl.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} stations (${geo.units.reduce((s, u) => s + u[6], 0)} MW), ${Object.keys(geo.pse).length} PSE plant names, ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._PL).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'pl' && geo.zones._PL?.d.startsWith('M'), 'zone _PL with an outline');
check(x1 - x0 > 600 && x1 - x0 < 800 && y1 - y0 > 550 && y1 - y0 < 800, 'view is the size of Poland');
check(stations.size === geo.units.length, 'station ids are unique');
for (const u of geo.units) {
  const offshore = u.length > 7, [x, y] = offshore ? [u[7], u[8]] : [u[1], u[2]];
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `station ${u[5]}: zone, fuel, 10 MW or more`);
  check(x >= x0 && x <= x1 && y >= y0 && y <= y1, `station ${u[5]}: ${offshore ? 'landing point' : 'position'} inside Poland's box`);
}
check(Object.values(geo.pse).every(id => stations.has(id)), 'every PSE name points at a station');
for (const f of Object.keys(geo.cap._PL)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._PL[f] || 0) * 1.02 + 1, `drawn ${f} (${drawn} MW) within installed`); }
const country = to => (to.startsWith('_') ? to.slice(1, 3) : to);
for (const c of NEIGHBOURS) {
  const same = geo.lines.filter(l => country(l.to) === c);
  check(same.length && Math.abs(same.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${c}, shares adding to 1`);
}

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const took = Date.now() - start;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${took} ms, source ${d.source}`);
  check(took < 30000, "reply within the page's 30 s");
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW${q.est ? ', part estimated' : ''}`);
    console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 8000 && q.demand < 35000, 'demand is plausible');
    check(q.gen && sum(q.gen) > 6000, 'generation by fuel present');
    if (!q.gen) continue;
    check(q.gen.Coal > 1000, 'coal units present');
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Poland):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(NEIGHBOURS.every(c => d.borders.some(b => b.to === c)) && d.borders.length === 6, 'the six borders');

  const ids = Object.keys(d.units), gen = d.zones._PL.gen || {};
  console.log(`  stations metered: ${ids.length} at ${d.unitsAt ? stamp(d.unitsAt) : 'no time'}`);
  console.log('   ', ids.sort((a, b) => d.units[b] - d.units[a]).slice(0, 8).map(id => `${stations.get(id)?.[5]} ${d.units[id]}`).join(', '), '…');
  check(ids.length >= 30 && ids.every(id => stations.has(id) && d.units[id] >= 0 && d.units[id] <= stations.get(id)[6] * 1.15 + 20), 'metered stations are on the map and within capacity');
  check(d.unitsAt === d.t, "station output is for the figures' quarter-hour");
  for (const f of FUELS) { const m = ids.filter(id => stations.get(id)?.[4] === f).reduce((s, id) => s + d.units[id], 0); check(m <= (gen[f] || 0) * 1.02 + 5, `metered ${f} (${m} MW) within the zone's ${gen[f] || 0} MW`); }
  check(!d.notes.some(n => n.includes('no station for')), 'every reporting PSE plant has a station');

  for (const [name, rows, reach] of [['day-ahead prices', d.prices._PL, H], ['imbalance prices', d.imbalances._PL, 50 * H]]) {
    if (!rows) { console.log(`  ${name}: none`); check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; latest at or before the figures' time €${now?.[1]}/MWh (${stamp(now?.[0] ?? 0)})`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= reach, `${name} reach ${reach === H ? "the figures' time" : 'into the window'}`);
  }
  if (d.prices._PL) {   // the SDAC auction is in euro cents, so the right exchange rate gives whole cents back (within złoty rounding)
    const off = d.prices._PL.reduce((s, r) => s + Math.abs(r[1] * 100 - Math.round(r[1] * 100)), 0) / d.prices._PL.length;
    check(off < 1e-6, 'prices are given to the cent');
  }
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < 3 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);

// the exchange rate rule: PSE's złoty day-ahead price over the National Bank of Poland's rate should be whole euro cents
try {
  const day = new Date(Date.now() - 3 * 24 * H).toISOString().slice(0, 10), since = new Date(Date.now() - 20 * 24 * H).toISOString().slice(0, 10);
  const pln = (await (await fetch('https://api.raporty.pse.pl/api/csdac-pln?' + new URLSearchParams({ $filter: `business_date eq '${day}'`, $first: '200' }))).json()).value;
  const rate = (await (await fetch(`https://api.nbp.pl/api/exchangerates/rates/a/eur/${since}/${day}/?format=json`)).json()).rates.filter(r => r.effectiveDate < day).at(-1);
  const off = pln.reduce((s, r) => { const c = r.csdac_pln / rate.mid * 100; return s + Math.abs(c - Math.round(c)); }, 0) / pln.length;
  console.log(`\nExchange rate: ${day} prices over ${rate.mid} (NBP, ${rate.effectiveDate}) are on average ${off.toFixed(3)} of a cent from a whole cent`);
  check(off < 0.12, 'the rate PSE used (a wrong one gives about 0.25)');
} catch (e) { check(false, 'exchange rate check: ' + e.message); }

try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
