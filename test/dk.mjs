// Checks data/geo-dk.json and server/dk.mjs against Energinet's live figures (docs/COUNTRY.md). No web server needed.
//   node test/dk.mjs
// Exits 1 if any check fails.
import fs from 'node:fs';
import { respond, dayAheadFor } from '../server/dk.mjs';

const FUELS = ['Wind', 'Solar', 'Hydro', 'Gas', 'Nuclear', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const failures = [];
const check = (ok, what) => { if (!ok) { failures.push(what); console.log('  FAIL', what); } };
const f = v => Math.round(v).toLocaleString('en-GB');
const when = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// ---------- the geo file
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-dk.json', import.meta.url)));
const zoneKeys = Object.keys(geo.zones);
console.log(`geo-dk.json: ${zoneKeys.length} zones, ${geo.units.length} stations, ${geo.lines.length} border lines, ${geo.links.length} internal link`);
check(geo.cc === 'dk' && zoneKeys.join() === '_DK1,_DK2', 'zones are _DK1 and _DK2');
for (const z of zoneKeys) { const q = geo.zones[z]; check(q.d.startsWith('M') && Number.isFinite(q.cx) && Number.isFinite(q.cy) && q.slug, `outline, label point and slug of ${z}`); }
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'station ids are unique');
for (const u of geo.units) check(zoneKeys.includes(u[3]) && FUELS.includes(u[4]) && u[6] > 0 && [u[1], u[2]].every(Number.isFinite) && (u.length === 7 || [u[7], u[8]].every(Number.isFinite)), `station ${u[5]}`);
for (const z of zoneKeys) for (const fuel of FUELS) {
  const drawn = geo.units.filter(u => u[3] === z && u[4] === fuel).reduce((s, u) => s + u[6], 0);
  check(drawn <= (geo.cap[z][fuel] || 0) * 1.02 + 1, `drawn ${fuel} in ${z} (${f(drawn)} MW) is within installed capacity (${f(geo.cap[z][fuel] || 0)} MW)`);
}
for (const l of geo.lines) check(zoneKeys.includes(l.zone) && [l.x1, l.y1, l.x2, l.y2].every(Number.isFinite) && l.share > 0, `line ${l.label}`);

// ---------- the server
async function run(title, t) {
  console.log(`\n=== ${title}`);
  const asked = t ?? Date.now(), started = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${title}: respond threw ${e.code || ''} ${e.message}`); return; }
  console.log(`  figures for ${when(d.t)}, ${Math.round((asked - d.t) / 60000)} min before the time asked (answered in ${((Date.now() - started) / 1000).toFixed(1)} s); source: ${d.source}`);
  check(d.t % 900000 === 0 && d.t <= asked && asked - d.t <= 3 * 36e5, 't is a quarter-hour at most three hours before the time asked');

  const viking = (() => { const m = d.notes.map(n => /Viking Link: DK1 (imported|exported) (\d+) MW/.exec(n)).find(Boolean); return m ? (m[1] === 'imported' ? 1 : -1) * +m[2] : null; })();
  check(viking != null, 'the notes give the Viking Link flow');
  check(d.notes.some(n => n.includes('hourly mix')) && !d.notes.some(n => n.startsWith('No hourly fuel mix')), 'power station output is divided into fuels in both zones');
  for (const z of zoneKeys) {
    const q = d.zones[z];
    if (!q || q.demand == null || !q.gen) { check(false, `${z} has demand and generation`); continue; }
    const gen = Object.values(q.gen).reduce((s, v) => s + v, 0);
    const borders = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const internal = d.internal.reduce((s, [a, b, mw]) => s + (b === z ? mw : 0) - (a === z ? mw : 0), 0);
    const gap = gen - q.charge - q.demand + borders + internal;
    const left = gap + (z === '_DK1' ? viking || 0 : 0);   // Viking Link is left out of the borders and explained in the notes
    console.log(`  ${z}: demand ${f(q.demand)} MW${q.est ? ' (estimate)' : ''}; generation ${f(gen)} MW: ${Object.entries(q.gen).map(([k, v]) => `${k} ${f(v)}`).join(', ')}`);
    console.log(`        borders ${f(borders)}, internal ${f(internal)}; gap ${f(gap)} MW (${(100 * gap / q.demand).toFixed(1)}%)${z === '_DK1' ? `, ${f(left)} MW once Viking Link (${f(viking)} MW, in the notes) is added` : ''}`);
    check(q.demand > 300 && q.demand < 8000, `${z} demand is plausible`);
    check(Object.entries(q.gen).every(([k, v]) => FUELS.includes(k) && v >= 0), `${z} fuels are known and not negative`);
    check(Math.abs(left) <= 0.05 * q.demand, `${z} balances within 5% of demand`);
    for (const [k, v] of Object.entries(q.gen)) check(v <= (geo.cap[z][k] || 0) * 1.05 + 50, `${z} ${k} output (${f(v)} MW) fits installed capacity (${f(geo.cap[z][k] || 0)} MW)`);
  }
  const sum = d.borders.reduce((s, b) => s + b.mw, 0), n = d.national;
  console.log(`  borders (+ = into Denmark): ${d.borders.map(b => `${b.zone.slice(1)}–${b.to} ${f(b.mw)}`).join(', ')}`);
  console.log(`  Great Belt DK1 → DK2: ${d.internal.map(i => f(i[2])).join()} MW`);
  console.log(`  national: demand ${f(n.demand)} MW, net import ${f(n.netImport)} MW (borders ${f(sum)} + Viking ${f(viking)}), CO2 ${n.co2} g/kWh`);
  check(Math.abs(sum - n.netImport) <= Math.max(0.05 * Math.abs(n.netImport), 20), 'borders match the national net import (Viking Link left out of both)');
  for (const b of d.borders) check(geo.lines.some(l => l.zone === b.zone && (l.to === b.to || l.to.startsWith('_' + b.to))), `a line is drawn for ${b.zone}–${b.to}`);
  for (const z of zoneKeys) {
    const p = d.prices[z] || [], i = d.imbalances[z] || [];
    const now = p.filter(r => r[0] <= d.t).pop(), last = i[i.length - 1];
    console.log(`  ${z}: ${p.length} day-ahead prices (€${now?.[1]} at the time shown, listed to ${p.length ? when(p[p.length - 1][0]) : '–'}); ${i.length} imbalance prices (latest ${last ? `€${last[1]} for ${when(last[0])}` : '–'})`);
    check(p.length > 200 && now && d.t - now[0] < 36e5, `${z} has day-ahead prices around the time shown`);
    check(i.length > 100, `${z} has imbalance prices`);
  }
  console.log(`  metered stations: ${Object.keys(d.units).length}`);
  for (const note of d.notes) console.log('  note:', note);
  return d;
}

const live = await run('live', null);
if (live) check(Date.now() - live.t < 60 * 60000, 'live figures are less than an hour old');
await run('30 hours ago', Date.now() - 30 * 36e5);
// ---------- output per station, a week ago (ENTSO-E publishes it days late)
try {
  const asked = Date.now() - 8 * 24 * 3600e3;
  let d = await respond(asked);
  if (!Object.keys(d.units).length) { await new Promise(r => setTimeout(r, 20000)); d = await respond(asked); }   // a slow ENTSO-E
  const got = Object.entries(d.units);
  const name = id => geo.units.find(u => u[0] === id);
  console.log(`\nStations metered a week ago: ${got.length}, ${Math.round(got.reduce((s, u) => s + u[1], 0))} MW, from ${d.unitsAt ? new Date(d.unitsAt).toISOString().slice(0, 16) + 'Z' : '-'}`);
  console.log('  ' + got.filter(u => u[1] > 0).map(([id, mw]) => `${name(id)?.[5]} ${mw}`).join(', '));
  check(got.length >= 8 && d.unitsAt <= d.t, 'stations metered for a time a week ago');
  for (const [id, mw] of got) check(name(id) && mw >= 0 && mw <= name(id)[6] * 1.25 + 10, `metered station ${name(id)?.[5] ?? id}: ${mw} MW against capacity ${name(id)?.[6]}`);
  check(Object.keys(geo.a73 || {}).every(k => name(geo.a73[k])), 'every unit code points at a drawn station');
} catch (e) { check(false, 'stations a week ago: ' + e.message); }

const no2 = await dayAheadFor('NO2', Date.now() - 24 * 36e5, Date.now());
console.log(`NO2 day-ahead prices for server/no.mjs: ${no2.length}`);
check(no2.length > 80 && no2.every(r => r.length === 2 && Number.isFinite(r[1])), 'dayAheadFor still gives NO2 prices');
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exitCode = failures.length ? 1 : 0;
