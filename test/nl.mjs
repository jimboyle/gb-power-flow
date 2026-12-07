// Checks the Netherlands' geo file and server figures against live data (docs/COUNTRY.md). No web server needed.
//   node test/nl.mjs
import fs from 'node:fs';
import { respond } from '../server/nl.mjs';
import { respond as belgium } from '../server/be.mjs';
import { respond as germany } from '../server/de.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-nl.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-nl.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._NL).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'nl' && geo.zones._NL?.d.startsWith('M'), 'zone _NL with an outline');
check(x1 - x0 > 180 && x1 - x0 < 300 && y1 - y0 > 260 && y1 - y0 < 360, 'view is the size of the Netherlands');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  const offshore = u.length > 7, [x, y] = offshore ? [u[7], u[8]] : [u[1], u[2]];
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(x >= x0 - 3 && x <= x1 + 3 && y >= y0 - 3 && y <= y1 + 3, `unit ${u[5]}: ${offshore ? 'landing point' : 'position'} inside the country's box`);
}
check(geo.units.filter(u => u.length === 10).length === 12, 'twelve offshore wind areas with landing points');
for (const f of Object.keys(geo.cap._NL)) check(FUELS.includes(f) && geo.cap._NL[f] >= 0, `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._NL[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`); }
for (const [cc, tos] of [['Belgium', ['_BE']], ['Germany', ['_DETEN', '_DEAMP']], ['Norway', ['_NO2']], ['Denmark', ['_DK1']]]) {
  const mine = geo.lines.filter(l => tos.includes(l.to));
  check(mine.length && Math.abs(mine.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${cc}, shares adding to 1`);
}

// ---------- server
async function run(label, t, needBalance) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const lag = (asked - d.t) / 60000;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round(lag)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % QH === 0 && d.t <= asked && asked - d.t < 4 * H, 'time within three hours before the one asked');
  const q = d.zones._NL;
  check(q && Object.keys(d.zones).length === 1, 'one zone, _NL');
  console.log(`  _NL: demand ${q.demand ?? 'none'}${q.demand == null ? '' : ' MW'}, charge ${q.charge} MW`);
  console.log('    gen:', q.gen ? Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', ') : 'none');
  if (needBalance) check(q.demand != null && q.gen, 'demand and generation present');
  if (q.gen) {
    check(q.demand > 5000 && q.demand < 30000, 'demand is plausible');
    check(sum(q.gen) > 2000 && sum(q.gen) < 45000, 'total generation is plausible');
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0 && (f === 'Other' || v <= (geo.cap._NL[f] || 0) * 1.05), `fuel ${f} = ${v} MW, within installed`);
    const gap = sum(q.gen) - q.charge - q.demand, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance without borders: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
    await neighbours(d.t, gap);
  } else check(d.notes.some(n => n.startsWith('No Dutch load')), 'a missing balance is explained');
  console.log('  borders:', d.borders.length ? d.borders.map(b => `${b.to} ${b.mw}`).join(', ') : 'none from a Dutch source', `; net import ${d.national.netImport}; CO2 ${d.national.co2 ?? 'none'}${d.national.co2 ? ' g/kWh' : ''}`);
  check(d.borders.length === 0 && d.national.netImport === null, 'no borders and no net import');
  const rows = d.prices._NL;
  if (!rows) { console.log('  day-ahead prices: none'); check(false, 'day-ahead prices present'); }
  else {
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  day-ahead prices: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), 'prices in order and in the window');
    check(now && d.t - now[0] < H, "prices reach the figures' time");
  }
  console.log('  imbalance prices:', Object.keys(d.imbalances).length ? 'present' : 'none');
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

// For information only, never a failure: what the neighbours and Elexon metered at about the same time. Denmark is not
// asked (Energinet allows very few calls) and Norway's flows exist only for now.
async function neighbours(t, gap) {
  const into = [];
  for (const [name, fn] of [['Belgium', belgium], ['Germany', germany]]) {
    try { const d = await fn(t + 45 * 60000); into.push([name, -d.borders.filter(b => b.to === 'NL').reduce((s, b) => s + b.mw, 0), d.t]); }
    catch (e) { console.log(`    cross-check: ${name} gave nothing (${e.message})`); }
  }
  try {
    const url = `https://data.elexon.co.uk/bmrs/api/v1/datasets/FUELINST?publishDateTimeFrom=${new Date(t + 30 * 60000).toISOString()}&publishDateTimeTo=${new Date(t + 40 * 60000).toISOString()}&fuelType=INTNED&format=json`;
    const r = (await (await fetch(url, { signal: AbortSignal.timeout(20000) })).json()).data[0];
    into.push(['Britain (BritNed)', -r.generation, Date.parse(r.startTime)]);   // Elexon counts into Britain
  } catch (e) { console.log(`    cross-check: Elexon gave nothing (${e.message})`); }
  if (!into.length) return;
  const net = into.reduce((s, r) => s + r[1], 0);
  console.log(`    cross-check, flow into the Netherlands: ${into.map(([n, mw, at]) => `${n} ${mw} MW at ${stamp(at).slice(11)}`).join(', ')}; together ${net} MW`);
  console.log(`    generation - load + those flows = ${gap + net} MW, which NorNed, COBRAcable (not asked here), losses and error would have to cover`);
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null, true);
if (live) check(Date.now() - live.t < 3 * H + QH, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H, true);
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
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
