// Checks Italy's geo file and server figures against ENTSO-E's live data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/it.mjs
// At 40 requests a minute a cold reply waits for the client's throttle, so the 30 s rule is only checked at 100 or more.
import fs from 'node:fs';
import { respond } from '../server/it.mjs';

const H = 3600000, QH = 900000, DAY = 24 * H;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const ZONES = ['_ITNORD', '_ITCNOR', '_ITCSUD', '_ITSUD', '_ITCALA', '_ITSICI', '_ITSARD'];
const BORDERS = ['_ITNORD|FR', '_ITNORD|CH', '_ITNORD|AT', '_ITNORD|SI', '_ITSUD|GR', '_ITCSUD|ME', '_ITSICI|_MT', '_ITSARD|FR', '_ITCNOR|FR'];
const throttled = (+process.env.ENTSOE_PER_MIN || 150) < 100;
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-it.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
const stations = new Map(geo.units.map(u => [u[0], u]));
console.log(`geo-it.json: ${Object.keys(geo.zones).length} zones, ${geo.units.length} stations (${sum(geo.units.map(u => u[6]))} MW), ${Object.keys(geo.entsoe).length} ENTSO-E units, ${geo.links.length} links, ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
check(geo.cc === 'it' && ZONES.every(z => geo.zones[z]?.d.startsWith('M')) && Object.keys(geo.zones).length === 7, 'the seven zones with outlines');
check(x1 - x0 > 700 && x1 - x0 < 1200 && y1 - y0 > 1000 && y1 - y0 < 1400, 'view is the size of Italy');
check(stations.size === geo.units.length, 'station ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 1, `station ${u[5]}: zone, fuel, capacity`);
  check(u[1] >= x0 - 5 && u[1] <= x1 + 5 && u[2] >= y0 - 5 && u[2] <= y1 + 5, `station ${u[5]}: position inside Italy's box`);
}
check(Object.values(geo.entsoe).every(id => stations.has(id)), 'every ENTSO-E unit points at a station');
for (const z of ZONES) {
  for (const f of FUELS) {
    const drawn = sum(geo.units.filter(u => u[3] === z && u[4] === f).map(u => u[6]));
    check(drawn <= (geo.cap[z][f] || 0) + 1, `${z} drawn ${f} (${drawn} MW) within installed`);
  }
}
for (const key of BORDERS) {
  const [zone, to] = key.split('|'), mine = geo.lines.filter(l => l.zone === zone && l.to === to);
  check(mine.length && Math.abs(sum(mine.map(l => l.share)) - 1) < 1e-9, `lines ${zone} to ${to}, shares adding to 1`);
}

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const took = Date.now() - start;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${took} ms${throttled ? ' (throttled)' : ''}, source ${d.source}`);
  if (!throttled) check(took < 30000, "reply within the page's 30 s");
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  check(ZONES.every(z => d.zones[z]), 'all seven zones');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW${q.t ? `, as of ${stamp(q.t)}` : ''}`);
    console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
    check(geo.zones[z] && q.demand > 100 && q.demand < 40000, 'demand is plausible');
    for (const [f, v] of Object.entries(q.gen)) {
      check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
      check(v <= 1.15 * (geo.cap[z][f] || 0) + 50 || ['Other', 'Storage'].includes(f), `${z} ${f} ${v} MW within installed ${geo.cap[z][f] || 0}`);
    }
    const borders = sum(d.borders.filter(b => b.zone === z).map(b => b.mw));
    const internal = sum(d.internal.map(([a, b, mw]) => (b === z ? mw : a === z ? -mw : 0)));
    const gen = sum(Object.values(q.gen)), gap = gen - q.charge - q.demand + borders + internal, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance') && n.includes(z.slice(3)));
    console.log(`    balance: gen ${gen} - charge ${q.charge} - demand ${q.demand} + borders ${borders} + internal ${internal} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  internal (a>b MW):', d.internal.map(([a, b, mw]) => `${a.slice(3)}>${b.slice(3)} ${mw}`).join(', '));
  console.log('  borders (+ into Italy):', d.borders.map(b => `${b.zone.slice(3)}<${b.to} ${b.mw} ${b.kind}`).join(', '));
  check(BORDERS.every(k => d.borders.some(b => b.zone + '|' + b.to === k)), 'every border has a flow');
  const total = sum(d.borders.map(b => b.mw));
  console.log(`  national: demand ${d.national?.demand} MW, net import ${d.national?.netImport} MW, sum of borders ${total} MW`);
  check(d.national && Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');

  console.log('  day-ahead prices:');
  for (const z of ZONES) {
    const rows = d.prices[z];
    if (!rows) { check(false, `prices for ${z}`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`    ${z}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(now && d.t - now[0] <= H && rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${z} prices in order, in the window, up to the figures' time`);
  }

  const ids = Object.keys(d.units);
  console.log(`  stations metered: ${ids.length} at ${d.unitsAt ? stamp(d.unitsAt) : 'no time'}`);
  if (ids.length) console.log('   ', ids.sort((a, b) => d.units[b] - d.units[a]).slice(0, 8).map(id => `${stations.get(id)?.[5]} ${d.units[id]}`).join(', '), '…');
  check(ids.every(id => stations.has(id) && d.units[id] >= 0 && d.units[id] <= stations.get(id)[6] * 1.15 + 20), 'metered stations are on the map and within capacity');
  check(d.unitsAt === null || (d.unitsAt <= d.t && d.t - d.unitsAt <= 3 * H), "station output is no older than three hours");
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < 3 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
const older = await run('Four days ago (output by unit is published by then)', Date.now() - 4 * DAY);
if (older) {
  check(Object.keys(older.units).length >= 90, 'station output four days back');
  // metered stations against the zone's generation of the same fuel
  for (const z of ZONES) for (const f of ['Gas', 'Hydro', 'Coal', 'Oil']) {
    const m = sum(Object.entries(older.units).filter(([id]) => stations.get(id)?.[3] === z && stations.get(id)[4] === f).map(([, v]) => v));
    if (m > 1.05 * (older.zones[z]?.gen[f] || 0) + 50) console.log(`  note: ${z} metered ${f} stations ${m} MW exceed the zone's ${older.zones[z]?.gen[f] || 0} MW (the map scales them down)`);
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
