// Sweden, bidding zones SE1 to SE4, for /api/se (docs/COUNTRY.md).
// Live
//   Measured   each zone's consumption and production by type: Svenska kraftnät's figures on the ENTSO-E Transparency
//              Platform, an hour or two old, so each zone carries its own time. Flows between zones and across the borders:
//              Statnett's snapshot of now, the Norwegian TSO (driftsdata.statnett.no; no licence statement found)
//   Fallback   only when ENTSO-E has no usable quarter-hour in the last three: Statnett's national figures shared between
//              the zones by eSett's zone volumes of two days before, marked estimated
// ENTSO-E's newest consumption rows for Sweden are not consumption: they come out close to each zone's own production, and
// are corrected later (seen 2026-12-07). They disagree with the flows, so they are passed over. Statnett's national
// consumption for Sweden carries the same figure, so the fallback is rough while that lasts.
// Past times, from about a day back
//   Published  flows: Svenska kraftnät, the Swedish TSO (data.svk.se, "Physical Power Flows", CC BY 4.0). Zone production by
//              fuel and consumption: eSett, the Nordic imbalance settlement company (api.opendata.esett.com, EXP16 and EXP15)
// Prices       day-ahead for SE3 and SE4 from Energinet (CC BY 4.0, "Source: Energinet (www.energidataservice.dk)"), for
//              SE1 and SE2 from ENTSO-E; imbalance prices for all four zones from eSett EXP14
// Stations     output per unit from ENTSO-E, five days late. ENTSO-E Transparency Platform (6.1.A, 12.1.D, 16.1) is read
//              through server/entsoe.mjs; reuse allowed with the source named.
// eSett's data is free and open without a key; the research notes give its licence as CC0, which we could not confirm on
// eSett's own pages. Nord Pool's feed is not used: its licence forbids republishing.
// Statnett's flow feed is a snapshot of now and is never used for a past time. Between the last few minutes and the newest
// day eSett has published, there are no figures: 502.
import fs from 'node:fs';
import { dayAheadFor } from './dk.mjs';
import { dayAhead as entsoePrices, load, generation, series, latest, EIC } from './entsoe.mjs';

const STATNETT = 'https://driftsdata.statnett.no/restapi';
const ESETT = 'https://api.opendata.esett.com';
const SVK = 'https://data.svk.se/api/3/action/datastore_search?resource_id=4aa94b88-9f42-4f0a-a6a8-8e47aadc782a';
const ZONES = ['_SE1', '_SE2', '_SE3', '_SE4'];
const AREA = '10YSE-1--------K';   // Sweden's control area: ENTSO-E gives per-unit output for it, not for the bidding zones
const MBA = { _SE1: '10Y1001A1001A44P', _SE2: '10Y1001A1001A45N', _SE3: '10Y1001A1001A46L', _SE4: '10Y1001A1001A47J' };   // from EXP14/MBAOptions
// Zone pairs. A positive figure in `mw` below runs from the first area to the second.
const INTERNAL = [['SE1', 'SE2'], ['SE2', 'SE3'], ['SE3', 'SE4']];
const FOREIGN = [['SE1', 'NO4'], ['SE2', 'NO3'], ['SE2', 'NO4'], ['SE3', 'NO1'], ['SE1', 'FI'], ['SE3', 'FI'], ['SE3', 'DK1'], ['SE4', 'DK2'], ['SE4', 'DE'], ['SE4', 'PL'], ['SE4', 'LT']];
const TO = { NO1: '_NO1', NO3: '_NO3', NO4: '_NO4', DK1: '_DK1', DK2: '_DK2', FI: 'FI', DE: 'DE', PL: 'PL', LT: 'LT' };
const FUELS = ['Hydro', 'Wind', 'Nuclear', 'Solar', 'Other', 'Storage'];

const QUARTER = 9e5, HOUR = 36e5, DAY = 864e5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sum = a => a.reduce((s, v) => s + v, 0);
const fail = msg => Object.assign(new Error(msg), { code: 502 });
const iso = t => new Date(t).toISOString();
const seFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const local = t => seFmt.format(new Date(t));   // "2026-12-04 15:00", Swedish time

async function get(url) {   // one retry
  let why;
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(1000);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)', Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
      if (r.ok) return await r.json();
      why = 'HTTP ' + r.status;
    } catch (e) { why = e.message; }
  }
  throw new Error(`${new URL(url).host}: ${why}`);
}
// Shared cache for the requests behind a reply: concurrent callers share one fetch, a failure is not kept, and the last
// good value (if any) is returned instead of a failure.
const store = new Map();
function memo(key, ttl, fn) {
  let e = store.get(key);
  if (e && (e.busy || Date.now() - e.at < ttl)) return e.p;
  const last = e?.value;
  e = { busy: true, at: Date.now(), value: last };
  store.set(key, e);
  e.p = fn().then(v => { e.busy = false; e.at = Date.now(); e.value = v; return v; }, err => {
    if (last !== undefined) { e.busy = false; e.at = Date.now() - ttl + 60000; console.warn('se:', err.message); return last; }   // try again in a minute
    store.delete(key); throw err;
  });
  if (store.size > 200) for (const [k, v] of store) if (!v.busy && Date.now() - v.at > 6 * HOUR) store.delete(k);
  return e.p;
}

// ---------- Statnett: the latest national figures. Numbers are strings with spaces ("18 248").
const overview = () => memo('overview', 2 * 60000, async () => {
  const j = await get(`${STATNETT}/ProductionConsumption/GetLatestDetailedOverview`);
  const cell = k => (j[k] || []).find(c => c.countryCode === 'SE');
  const val = k => { const s = String(cell(k)?.value ?? '').replace(/−/g, '-').replace(/[^\d-]/g, ''); return /\d/.test(s) ? Number(s) : null; };
  const at = Date.parse(cell('ConsumptionData')?.measuredAt);
  const o = { t: Math.floor(at / QUARTER) * QUARTER, demand: val('ConsumptionData'), hydro: val('HydroData'), nuclear: val('NuclearData'), wind: val('WindData'),
    other: (val('ThermalData') ?? 0) + (val('NotSpecifiedData') ?? 0) };
  if (!Number.isFinite(at) || !(o.demand > 0) || o.hydro == null || o.wind == null || o.nuclear == null) throw new Error('Statnett overview has no Swedish figures');
  return o;
});
// Statnett: physical flow on every pair of zones, now. Value is positive from OutArea to InArea, except on four of
// Sweden's cables, where the feed has the sign the other way round (checked 2026-12-04: against Svenska kraftnät's history
// at five earlier moments for all four, against Energinet live for the two Danish ones and Litgrid for Lithuania).
// `node test/run.mjs --live se` compares the Danish pair with Energinet, so a correction by Statnett shows up there.
const REVERSED = new Set(['SE3-DK1', 'SE4-DK2', 'SE4-DE', 'SE4-LT']);
// Every pair must be there, or a zone's net export (and so its estimated production) would be wrong.
async function snapshot() {
  const rows = await get(`${STATNETT}/Physicalflowmap/GetFlow`);
  if (!Array.isArray(rows)) throw new Error('Statnett flows: unexpected reply');
  const mw = new Map(); let at = Infinity;
  for (const [a, b] of [...INTERNAL, ...FOREIGN]) {
    const r = rows.find(r => (r.OutAreaElspotId === a && r.InAreaElspotId === b) || (r.OutAreaElspotId === b && r.InAreaElspotId === a));
    if (!r || !Number.isFinite(r.Value) || !(Date.now() - r.MeasureDate < 3 * HOUR)) throw new Error(`Statnett has no current flow for ${a}–${b}`);
    mw.set(`${a}-${b}`, (r.OutAreaElspotId === a ? r.Value : -r.Value) * (REVERSED.has(`${a}-${b}`) ? -1 : 1));
    at = Math.min(at, r.MeasureDate);
  }
  return { t: Math.floor(at / QUARTER) * QUARTER, mw };
}

// ---------- eSett: metered production by fuel and consumption, by zone and quarter-hour, in MWh (consumption negative).
// Returns Map(start ms -> { zone: { d, Hydro, Wind, Nuclear, Solar, Other, Storage } in MW }), only moments where all four
// zones have both. The newest day is preliminary: it may be missing, near zero, or incomplete in places.
async function volumes(from, to) {
  const range = z => `start=${iso(from)}&end=${iso(to)}&mba=${MBA[z]}`;
  const got = await Promise.all(ZONES.map(z => Promise.all([get(`${ESETT}/EXP16/Volumes?${range(z)}`), get(`${ESETT}/EXP15/Consumption?${range(z)}`)])));
  const out = new Map();
  ZONES.forEach((z, i) => {
    const [prod, cons] = got[i], used = new Map(cons.filter(r => r.total != null).map(r => [Date.parse(r.timestampUTC), -4 * r.total]));
    for (const r of prod) {
      const t = Date.parse(r.timestampUTC), d = used.get(t);
      if (!(d > 0) || !(r.total > 0)) continue;
      const mw = (...v) => 4 * sum(v.map(x => x || 0));
      (out.get(t) || out.set(t, {}).get(t))[z] = { d, Hydro: mw(r.hydro), Wind: mw(r.wind, r.windOffshore), Nuclear: mw(r.nuclear), Solar: mw(r.solar), Other: mw(r.thermal, r.other), Storage: mw(r.energyStorage) };
    }
  });
  for (const [t, v] of out) if (!ZONES.every(z => v[z])) out.delete(t);
  return out;
}
// The shares behind the live estimate, from the last ten days. Only days at least two behind are used: yesterday's figures
// are still filling in. Hydro and wind: each zone's share of the energy over up to seven complete days. Consumption and the
// small fuels: the latest complete day, by Swedish hour of day.
const shares = () => memo('shares', HOUR, async () => {
  const today = Math.floor(Date.now() / DAY) * DAY, rows = await volumes(today - 11 * DAY, today);
  const days = new Map();
  for (const [t, v] of rows) { const d = local(t).slice(0, 10); (days.get(d) || days.set(d, []).get(d)).push([t, v]); }
  const newest = local(Date.now() - 2 * DAY).slice(0, 10);
  const complete = [...days.keys()].filter(d => d <= newest && days.get(d).length >= 92).sort().reverse().slice(0, 7);   // 92: the day the clocks go forward
  if (!complete.length) throw new Error('eSett has no complete day for all four zones in the last ten');
  const week = k => { const e = ZONES.map(z => sum(complete.flatMap(d => days.get(d).map(([, v]) => v[z][k])))), all = sum(e); return Object.fromEntries(ZONES.map((z, i) => [z, e[i] / all])); };
  const byHour = new Map();
  for (const [t, v] of days.get(complete[0])) {
    const h = +local(t).slice(11, 13), e = byHour.get(h) || byHour.set(h, Object.fromEntries(ZONES.map(z => [z, { d: 0, small: 0 }]))).get(h);
    for (const z of ZONES) { e[z].d += v[z].d; e[z].small += v[z].Other + v[z].Solar + v[z].Storage; }
  }
  return { day: complete[0], first: complete.at(-1), hydro: week('Hydro'), wind: week('Wind'), byHour };
});

// ---------- per-station output: ENTSO-E Transparency Platform, 16.1.A (document A73), generating units of 100 MW and over,
// published five days after the day, so only past times that old have it.
// Not matched: Ligga and Porsi (one unit each, under half of the station) and the thermal plants, which are not on the map
// (Karlshamn, Värtaverket, Rya, Åbyverket, Halmstad, Öresundsverket).
// Station name in data/geo-se.json -> the EICs of its generating units, matched by the unit names ENTSO-E gives (and JRC's
// list of unit EICs by station).
export const UNITS = {
  'Forsmark 1': ['46WGU0000000137O', '46WGU0000000138M'],
  'Forsmark 2': ['46WGU0000000139K', '46WGU0000000140Z'],
  'Forsmark 3': ['46WGU0000000053U'],
  'Ringhals 3': ['46WGU0000000146N', '46WGU0000000147L'],
  'Ringhals 4': ['46WGU0000000148J', '46WGU0000000149H'],
  'Oskarshamn 3': ['46WGU0000000009X'],
  'Harsprånget': ['46WGU0000000025Z', '46WGU0000000026X', '46WGU0000000027V', '46WGU0000000028T'],
  'Stornorrfors': ['46WGU0000000042Z', '46WGU0000000043X', '46WGU0000000044V', '46WGU0000000045T'],
  'Letsi': ['46WGU0000000035W', '46WGU0000000036U', '46WGU0000000037S'],
  'Messaure': ['46WGU00000000305', '46WGU00000000313', '46WGU00000000321'],
  'Porjus': ['46WGU00000000232', '46WGU00000000240'],
  'Trängslet': ['46WGU0000000002A', '46WGU00000000038', '46WGU00000000046'],
  'Vietas': ['46WGU00000000216', '46WGU00000000224'],
  'Ritsem': ['46WGU00000000208'],
  'Seitevare': ['46WGU0000000034Y'],
  'Gallejaur': ['46WGU00000000402', '46WGU00000000410'],
  'Stalon': ['46WGU0000000046R'],
  'Bastusel': ['46WGU0000000039O'],
};
let ids = null;
const idOf = name => (ids ||= Object.fromEntries(JSON.parse(fs.readFileSync(new URL('../data/geo-se.json', import.meta.url), 'utf8')).units.map(u => [u[5], u[0]])))[name];
// series() is read directly: entsoe.units() also takes in the consumption series (pumping), at the same times as output.
// A station counts only when every one of its units has a figure in the two hours up to t.
async function metered(t) {
  const day = 864e5, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const out = { units: {}, unitsAt: null };
  if (t > Date.now() - 4 * day) return out;
  const days = [...new Set([t - 2 * 36e5, t].map(x => Math.floor(x / day) * day))];
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${AREA}&periodStart=${stamp(d)}&periodEnd=${stamp(d + day)}`, 6 * 36e5)))).flat();
  const now = new Map();   // unit EIC -> [start, MW]
  for (const s of all) {
    if (!s.unit || !s.in) continue;
    const p = latest(s.points, t);
    if (p && t - p[0] < 2 * 36e5 && !(now.get(s.unit)?.[0] > p[0])) now.set(s.unit, p);
  }
  for (const [name, eics] of Object.entries(UNITS)) {
    const id = idOf(name);
    if (!id || !eics.every(e => now.has(e))) continue;
    out.units[id] = Math.round(eics.reduce((s, e) => s + now.get(e)[1], 0));
    out.unitsAt = Math.max(out.unitsAt ?? 0, ...eics.map(e => now.get(e)[0]));
  }
  return out;
}
// ENTSO-E can take over 10 s, or queue behind other countries' requests: wait at most 18 s, inside the page's 30 s. A late
// fetch still lands in the client's cache for the next reply.
function soon(p, ms = 18000) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(no, ms, new Error(`ENTSO-E took over ${ms / 1000} s`)); })]).finally(() => clearTimeout(timer));
}

// ---------- prices
// Day-ahead for SE1 and SE2, €/MWh by quarter-hour, around `asked`
const north = asked => Promise.all(['_SE1', '_SE2'].map(z => soon(entsoePrices(EIC[z], asked - 53 * HOUR, asked + 26 * HOUR))
  .catch(e => { console.warn(`se: day-ahead ${z}:`, e.message); return []; })));
// Day-ahead, SE3 and SE4, €/MWh by quarter-hour, from server/dk.mjs's Energinet table (one call for every country; the
// service may make us wait a minute). A reply waits at most 8 s for it; the fetch carries on for the next one.
async function dayAhead(area, t) {
  let timer;
  const rows = dayAheadFor(area, t - 50 * HOUR, t + 26 * HOUR).catch(e => { console.warn(`se: day-ahead ${area}:`, e.message); return []; });
  return Promise.race([rows, new Promise(r => { timer = setTimeout(r, 8000, []); })]).finally(() => clearTimeout(timer));
}
// Imbalance prices by quarter-hour: [start, € paid for a surplus (long), € charged for a shortfall (short)]
async function imbalance(z, t) {
  const from = iso(t - 50 * HOUR).slice(0, 10), to = iso(t + 50 * HOUR).slice(0, 10);
  const rows = await memo(`imb|${z}|${from}|${to}`, 15 * 60000, async () => {
    const j = await get(`${ESETT}/EXP14/Prices?start=${from}T00:00:00.000Z&end=${to}T00:00:00.000Z&mba=${MBA[z]}`);
    return j.filter(r => r.imblSalesPrice != null || r.imblPurchasePrice != null).map(r => [Date.parse(r.timestampUTC), r.imblSalesPrice, r.imblPurchasePrice]);
  }).catch(e => { console.warn(`se: imbalance ${z}:`, e.message); return []; });
  return rows.filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR).sort((a, b) => a[0] - b[0]);
}
async function priced(t, early) {
  const [upper, se3, se4, ...imb] = await Promise.all([early, dayAhead('SE3', t), dayAhead('SE4', t), ...ZONES.map(z => imbalance(z, t))]);
  const [se1, se2] = upper.map(rows => rows.filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR));
  return {
    prices: Object.fromEntries([['_SE1', se1], ['_SE2', se2], ['_SE3', se3], ['_SE4', se4]].filter(x => x[1].length)),
    imbalances: Object.fromEntries(ZONES.map((z, i) => [z, imb[i]]).filter(x => x[1].length)),
  };
}

// ---------- flows, in the reply's shape. mw: Map("A-B" -> MW from A to B); a missing pair is left out.
function exchanges(mw) {
  const netImport = Object.fromEntries(ZONES.map(z => [z, 0])), internal = [], borders = [];
  for (const [a, b] of INTERNAL) { const v = mw.get(`${a}-${b}`); netImport['_' + a] -= v; netImport['_' + b] += v; internal.push(['_' + a, '_' + b, Math.round(v)]); }
  for (const [a, b] of FOREIGN) {
    const v = mw.get(`${a}-${b}`); if (v == null) continue;
    netImport['_' + a] -= v; borders.push({ zone: '_' + a, to: TO[b], mw: Math.round(-v), kind: 'metered' });
  }
  return { netImport, internal, borders, national: sum(borders.map(b => b.mw)) };
}

// ---------- ENTSO-E: each zone's measured load and generation by type (6.1.A, 16.1.B&C), for the live reply
let held = null;   // the last documents that arrived, used again if a refresh is late
async function zoneDocs(now) {
  const from = Math.floor((now - 4 * HOUR) / DAY) * DAY, to = Math.floor(now / DAY) * DAY + DAY;
  const [loads, gens] = await Promise.all([Promise.all(ZONES.map(z => load(EIC[z], from, to))), Promise.all(ZONES.map(z => generation(EIC[z], from, to)))]);
  return { loads, gens };
}
// The newest quarter-hour, at most three hours before t, at which every zone has both and they agree with the flows: summed
// over the zones, production − pumping − consumption differs from the zone's net export by no more than 20% of consumption.
// A generation row that has lost a fuel it had an hour before is still filling in. netExport: MW out of each zone, at t.
function newest({ loads, gens }, t, netExport) {
  const demandAt = loads.map(rows => new Map(rows));
  for (let q = Math.floor(t / QUARTER) * QUARTER; q >= t - 3 * HOUR; q -= QUARTER) {
    if (!ZONES.every((z, i) => demandAt[i].get(q) > 0 && gens[i].get(q))) continue;
    if (gens.some(g => g.get(q - HOUR) && Object.keys(g.get(q - HOUR).gen).some(f => !(f in g.get(q).gen)))) continue;
    const off = sum(ZONES.map((z, i) => Math.abs(sum(Object.values(gens[i].get(q).gen)) - gens[i].get(q).charge - demandAt[i].get(q) - netExport[z])));
    if (off > 0.2 * sum(demandAt.map(m => m.get(q)))) continue;
    const zones = {}, gen = {}, apart = [];
    ZONES.forEach((z, i) => {
      const row = gens[i].get(q), mine = {};
      for (const [f, v] of Object.entries(row.gen)) if (v >= 0.5) { mine[f] = Math.round(v); gen[f] = (gen[f] || 0) + mine[f]; }
      zones[z] = { demand: Math.round(demandAt[i].get(q)), gen: mine, charge: Math.round(row.charge), ...(q < t ? { t: q } : {}) };
      const gap = sum(Object.values(mine)) - zones[z].charge - zones[z].demand - netExport[z];
      if (Math.abs(gap) > 0.05 * zones[z].demand) apart.push(`${z.slice(1)} ${gap > 0 ? '+' : '−'}${Math.abs(Math.round(gap))} MW (${Math.round(100 * Math.abs(gap) / zones[z].demand)}%)`);
    });
    return { q, zones, gen, demand: sum(ZONES.map(z => zones[z].demand)), apart };
  }
  return null;
}

// ---------- the fallback: Statnett's national figures, shared between the zones
function estimate([nat, sh], t, x) {
  if (Math.abs(t - nat.t) > 3 * HOUR) throw new Error('Statnett national figures are more than three hours old');
  const hour = +local(nat.t).slice(11, 13), e = sh.byHour.get(hour) || sh.byHour.get(hour - 1);
  const allDemand = sum(ZONES.map(z => e[z].d)), allSmall = sum(ZONES.map(z => e[z].small));
  const zones = {}, short = [];
  for (const z of ZONES) {
    // demand: the national figure shared out; production: that demand less the zone's measured net import
    const demand = nat.demand * e[z].d / allDemand, output = demand - x.netImport[z];
    let left = Math.max(0, output);
    const take = v => { const y = Math.min(Math.max(0, v), left); left -= y; return y; };
    const nuclear = take(z === '_SE3' ? nat.nuclear : 0);   // every Swedish reactor is in SE3
    const other = take(allSmall ? nat.other * e[z].small / allSmall : 0);
    if (output < 0 || (z === '_SE3' && nuclear < nat.nuclear) ) short.push(z.slice(1));
    // hydro and wind make up the rest, both scaled by the same factor from the zone's usual share of each
    const h = nat.hydro * sh.hydro[z], w = nat.wind * sh.wind[z], k = h + w > 0 ? left / (h + w) : 0;
    const gen = { Hydro: Math.round(h + w > 0 ? h * k : left), Wind: Math.round(w * k) };
    if (nuclear) gen.Nuclear = Math.round(nuclear);
    if (other) gen.Other = Math.round(other);
    zones[z] = { demand: Math.round(demand), gen, charge: 0, est: true, ...(t - nat.t >= QUARTER ? { t: nat.t } : {}) };
  }
  const gen = { Hydro: nat.hydro, Nuclear: nat.nuclear, Wind: nat.wind, Other: nat.other };
  const built = sum(ZONES.map(z => sum(Object.values(zones[z].gen)))), published = sum(Object.values(gen));
  const gap = Math.round(published + x.national - nat.demand);
  const notes = [
    `Sweden's zone figures are estimates. Each zone's demand is Statnett's national consumption × the zone's share of consumption on ${sh.day} (eSett), same hour of day.`,
    `Each zone's production is that demand less the zone's measured net import (Statnett flows). All nuclear is in SE3; thermal and unspecified output (shown as Other) is shared by eSett's thermal and solar volumes of that day.`,
    `Hydro and wind are the rest of each zone's production, divided by national hydro and wind × the zone's share of each from ${sh.first} to ${sh.day} (eSett), so zone hydro and wind need not add up to the national figures.`,
    `Statnett's national consumption and production are for ${local(nat.t).slice(11)} Swedish time, the latest published.`,
    ...(Math.abs(gap) > 0.05 * nat.demand ? [`Statnett's national figures and flows do not balance: production + net import − consumption = ${gap} MW. So the zones' production adds up to ${Math.round(built)} MW, against ${Math.round(published)} MW published for the country.`] : []),
    ...(short.length ? [`The estimate does not balance in ${short.join(', ')}: the measured flows leave less production than the zone is known to have, so some is cut.`] : []),
  ];
  return { zones, demand: nat.demand, gen, notes };
}

// ---------- the live reply: measured zone figures from ENTSO-E, flows from Statnett
async function liveFigures() {
  const early = north(Date.now());
  let late = false;
  // ENTSO-E takes 10 to 25 s; the page gives a reply 30 s
  const docs = soon(zoneDocs(Date.now()), 24000).then(d => (held = d), e => { late = true; console.warn('se: zone figures:', e.message); return held; });
  const spare = Promise.all([overview(), shares()]).catch(e => e);   // for the fallback
  const flow = await snapshot();
  const t = flow.t, x = exchanges(flow.mw), clock = ms => local(ms).slice(11);
  const got = await docs, netExport = Object.fromEntries(ZONES.map(z => [z, -x.netImport[z]]));
  let fig = got && newest(got, t, netExport);
  if (fig) {
    fig.notes = [
      `Each zone's consumption and production by type are Svenska kraftnät's measured figures (ENTSO-E) for ${clock(fig.q)} Swedish time. Thermal output is mostly shown as Other.`,
      ...(fig.apart.length ? [`These figures do not balance (production + net import − consumption), the zone figures and the flows being of different times: ${fig.apart.join(', ')}.`] : []),
    ];
  } else {
    const from = await spare;
    if (from instanceof Error) throw from;
    fig = estimate(from, t, x);
    fig.notes.unshift(late ? 'ENTSO-E did not answer in time with measured zone figures, so these are estimated for now.'
      : 'ENTSO-E has no usable zone figures from the last three hours, so these are estimated.');
  }
  const notes = [
    ...fig.notes,
    `Flows are Statnett's snapshot at ${clock(t)} Swedish time. On the cables to Denmark, Germany and Lithuania the sign of its feed is turned round: as sent, it contradicts Svenska kraftnät.`,
    'ENTSO-E publishes per-station output five days late, so stations share these totals by capacity.',
  ];
  const p = await priced(t, early);
  return {
    partial: late, t, source: 'ENTSO-E Transparency Platform (Svenska kraftnät); Statnett; eSett; Energinet (www.energidataservice.dk)', zones: fig.zones,
    national: { demand: fig.demand, gen: fig.gen, netImport: x.national, co2: null },
    borders: x.borders, internal: x.internal, ...p, units: {}, unitsAt: null, notes,
  };
}

// ---------- past replies: published figures only
// Svenska kraftnät's flows for one UTC day: Map(start ms -> Map("A-B" -> MW from A to B)). One row per direction in use;
// a pair with no flow, or no figure, has no row.
const svkDay = day => memo(`svk|${day}`, HOUR, async () => {
  const times = Array.from({ length: 96 }, (_, i) => iso(day + i * QUARTER).slice(0, 19));
  const j = await get(`${SVK}&limit=3000&filters=${encodeURIComponent(JSON.stringify({ start_time_utc: times }))}`);
  if (!j.success) throw new Error('Svenska kraftnät: unexpected reply');
  const out = new Map(), code = z => (z === 'DELU' ? 'DE' : z), pairs = [...INTERNAL, ...FOREIGN];
  for (const r of j.result.records) {
    const t = Date.parse(r.start_time_utc + 'Z'), from = code(r.from_bidding_zone), to = code(r.to_bidding_zone), v = Number(r.power);
    const pair = pairs.find(([a, b]) => (a === from && b === to) || (a === to && b === from));
    if (!pair || r.power == null || !Number.isFinite(v)) continue;
    const m = out.get(t) || out.set(t, new Map()).get(t), key = pair.join('-');
    m.set(key, (m.get(key) || 0) + (pair[0] === from ? v : -v));
  }
  return out;
});
const esettDay = day => memo(`vol|${day}`, HOUR, () => volumes(day, day + DAY));

async function pastFigures(asked) {
  const last = Math.floor(asked / QUARTER) * QUARTER, days = [...new Set([last - 3 * HOUR, last].map(t => Math.floor(t / DAY) * DAY))];
  const early = north(last);
  const [flowDays, volDays] = await Promise.all([Promise.all(days.map(svkDay)), Promise.all(days.map(esettDay))]);
  const flows = new Map(flowDays.flatMap(m => [...m])), vols = new Map(volDays.flatMap(m => [...m]));
  let found = null;
  for (let t = last; t >= asked - 3 * HOUR && !found; t -= QUARTER) {
    const f = flows.get(t), v = vols.get(t);
    if (!f || !v || !INTERNAL.every(p => f.has(p.join('-')))) continue;
    const x = exchanges(f), demand = sum(ZONES.map(z => v[z].d));
    const gap = sum(ZONES.map(z => sum(FUELS.map(k => v[z][k])) - v[z].d)) + x.national;
    if (Math.abs(gap) <= 0.2 * demand) found = { t, v, f, x };   // further out than this, eSett's rows are still placeholders
  }
  if (!found) throw fail('No published Swedish figures for that time: eSett\'s zone volumes run about a day behind, and Statnett\'s live flows have no history.');
  const { t, v, f, x } = found;
  const zones = {}, natGen = {}, off = [];
  for (const z of ZONES) {
    const gen = {};
    for (const k of FUELS) if (v[z][k] >= 0.5) { gen[k] = Math.round(v[z][k]); natGen[k] = (natGen[k] || 0) + gen[k]; }
    zones[z] = { demand: Math.round(v[z].d), gen, charge: 0 };
    const gap = sum(Object.values(gen)) - zones[z].demand + x.netImport[z];
    if (Math.abs(gap) > 0.05 * zones[z].demand) off.push(`${z.slice(1)} ${gap > 0 ? '+' : '−'}${Math.abs(Math.round(gap))} MW (${Math.round(100 * Math.abs(gap) / zones[z].demand)}%)`);
  }
  const missing = FOREIGN.filter(p => !f.has(p.join('-'))).map(p => p.join('–'));
  const preliminary = local(t).slice(0, 10) > local(Date.now() - 2 * DAY).slice(0, 10);
  const notes = [
    'Past figures: zone production and consumption as metered (eSett), flows as published by Svenska kraftnät. Thermal output is shown as Other.',
    ...(preliminary ? ['eSett\'s figures for this day are preliminary and may still change.'] : []),
    ...(off.length ? [`The published figures do not balance (production + net import − consumption): ${off.join(', ')}.`] : []),
    ...(missing.length ? [`Svenska kraftnät has no flow for ${missing.join(', ')} at this time (none flowing, or not published): left out of the borders and the net import.`] : []),
  ];
  let partial = false;
  const [p, station] = await Promise.all([priced(t, early), soon(metered(t)).catch(e => { partial = true; console.warn('se: station output:', e.message); return { units: {}, unitsAt: null }; })]);
  notes.push(station.unitsAt ? `Reactors and the large hydro stations are their units' metered output (ENTSO-E) at ${local(station.unitsAt).slice(11)} Swedish time.`
    : 'ENTSO-E publishes per-station output five days late, so none is shown for this time.');
  return {
    partial, t, source: 'Svenska kraftnät (CC BY 4.0); eSett; ENTSO-E Transparency Platform; Energinet (www.energidataservice.dk)', zones,
    national: { demand: sum(ZONES.map(z => zones[z].demand)), gen: natGen, netImport: x.national, co2: null },
    borders: x.borders, internal: x.internal, ...p, ...station, notes,
  };
}

// ---------- the reply cache: live 4 minutes, past moments 6 hours; concurrent callers share one fetch; failures not kept
const cache = new Map();
let lastLive = null;
function cached(key, ttl, build) {
  const now = Date.now();
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    const entry = e = { at: now, ttl };
    cache.set(key, e);
    e.p = build().then(({ partial, ...v }) => {
      if (partial || ZONES.some(z => !v.prices[z])) entry.at -= Math.max(0, entry.ttl - 60000);   // a price or the station output still waiting: ask again in a minute
      return v;
    }, err => { if (cache.get(key) === entry) cache.delete(key); throw fail(err.message); });
  }
  return e.p;
}
function live() {
  const p = cached('live', 4 * 60000, () => liveFigures().then(v => { const { partial, ...r } = v; lastLive = r; return v; }));
  if (!lastLive || Date.now() - lastLive.t > 3 * HOUR) return p;
  // a slow or failed refresh answers with the last good figures and finishes behind
  const old = lastLive; let timer;
  return Promise.race([p, new Promise(r => { timer = setTimeout(r, 4000, old); })]).catch(() => old).finally(() => clearTimeout(timer));
}
export async function respond(t) {
  if (t == null) return live();
  if (t >= Math.floor(Date.now() / QUARTER) * QUARTER - QUARTER) {   // as good as now
    const r = await live();
    if (r.t <= t && t - r.t <= 3 * HOUR) return r;
  }
  const q = Math.floor(t / QUARTER) * QUARTER;
  return cached(q, 6 * HOUR, () => pastFigures(q));
}
