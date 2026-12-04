// Sweden, bidding zones SE1 to SE4, for /api/se (docs/COUNTRY.md).
// Live
//   Measured   flows between zones and across the borders, and national consumption and production (hydro, nuclear, wind,
//              thermal, unspecified): Statnett, the Norwegian TSO (driftsdata.statnett.no; no licence statement found)
//   Estimated  each zone's demand and production, shared out by eSett's zone volumes, which are about two days behind
// Past times, from about a day back
//   Published  flows: Svenska kraftnät, the Swedish TSO (data.svk.se, "Physical Power Flows", CC BY 4.0). Zone production by
//              fuel and consumption: eSett, the Nordic imbalance settlement company (api.opendata.esett.com, EXP16 and EXP15)
// Prices       day-ahead for SE3 and SE4 from Energinet (CC BY 4.0, "Source: Energinet (www.energidataservice.dk)");
//              imbalance prices for all four zones from eSett EXP14
// eSett's data is free and open without a key; the research notes give its licence as CC0, which we could not confirm on
// eSett's own pages. Nord Pool's feed is not used: its licence forbids republishing.
// Statnett's flow feed is a snapshot of now and is never used for a past time. Between the last few minutes and the newest
// day eSett has published, there are no figures: 502.
import { dayAheadFor } from './dk.mjs';

const STATNETT = 'https://driftsdata.statnett.no/restapi';
const ESETT = 'https://api.opendata.esett.com';
const SVK = 'https://data.svk.se/api/3/action/datastore_search?resource_id=4aa94b88-9f42-4f0a-a6a8-8e47aadc782a';
const ZONES = ['_SE1', '_SE2', '_SE3', '_SE4'];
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
// test/se.mjs compares the Danish pair with Energinet, so a correction by Statnett shows up there.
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

// ---------- prices
// Day-ahead, SE3 and SE4 only, €/MWh by quarter-hour, from server/dk.mjs's Energinet table (one call for every country; the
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
async function priced(t) {
  const [se3, se4, ...imb] = await Promise.all([dayAhead('SE3', t), dayAhead('SE4', t), ...ZONES.map(z => imbalance(z, t))]);
  return {
    prices: Object.fromEntries([['_SE3', se3], ['_SE4', se4]].filter(x => x[1].length)),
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

// ---------- the live reply: Statnett's figures, shared between the zones
async function liveFigures() {
  const [flow, nat, sh] = await Promise.all([snapshot(), overview(), shares()]);
  const t = flow.t;
  if (Math.abs(t - nat.t) > 3 * HOUR) throw new Error('Statnett national figures are more than three hours old');
  const hour = +local(nat.t).slice(11, 13), e = sh.byHour.get(hour) || sh.byHour.get(hour - 1);
  const x = exchanges(flow.mw);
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
  const clock = ms => local(ms).slice(11);
  const notes = [
    `Sweden's zone figures are estimates. Each zone's demand is Statnett's national consumption × the zone's share of consumption on ${sh.day} (eSett), same hour of day.`,
    `Each zone's production is that demand less the zone's measured net import (Statnett flows). All nuclear is in SE3; thermal and unspecified output (shown as Other) is shared by eSett's thermal and solar volumes of that day.`,
    `Hydro and wind are the rest of each zone's production, divided by national hydro and wind × the zone's share of each from ${sh.first} to ${sh.day} (eSett), so zone hydro and wind need not add up to the national figures.`,
    `Flows are Statnett's snapshot at ${clock(t)} Swedish time; its national consumption and production are for ${clock(nat.t)}, the latest published. On the cables to Denmark, Germany and Lithuania the sign of Statnett's feed is turned round: as sent, it contradicts Svenska kraftnät.`,
    'Day-ahead prices are shown for SE3 and SE4 only.',
    ...(Math.abs(gap) > 0.05 * nat.demand ? [`Statnett's national figures and flows do not balance: production + net import − consumption = ${gap} MW. So the zones' production adds up to ${Math.round(built)} MW, against ${Math.round(published)} MW published for the country.`] : []),
    ...(short.length ? [`The estimate does not balance in ${short.join(', ')}: the measured flows leave less production than the zone is known to have, so some is cut.`] : []),
  ];
  const p = await priced(t);
  return {
    t, source: 'Statnett; eSett; Energinet (www.energidataservice.dk)', zones,
    national: { demand: nat.demand, gen, netImport: x.national, co2: null },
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
    'Day-ahead prices are shown for SE3 and SE4 only.',
    ...(preliminary ? ['eSett\'s figures for this day are preliminary and may still change.'] : []),
    ...(off.length ? [`The published figures do not balance (production + net import − consumption): ${off.join(', ')}.`] : []),
    ...(missing.length ? [`Svenska kraftnät has no flow for ${missing.join(', ')} at this time (none flowing, or not published): left out of the borders and the net import.`] : []),
  ];
  const p = await priced(t);
  return {
    t, source: 'Svenska kraftnät (CC BY 4.0); eSett; Energinet (www.energidataservice.dk)', zones,
    national: { demand: sum(ZONES.map(z => zones[z].demand)), gen: natGen, netImport: x.national, co2: null },
    borders: x.borders, internal: x.internal, ...p, units: {}, unitsAt: null, notes,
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
    e.p = build().then(v => {
      if (!v.prices._SE3 || !v.prices._SE4) entry.at -= Math.max(0, entry.ttl - 60000);   // day-ahead still waiting on Energinet: ask again in a minute
      return v;
    }, err => { if (cache.get(key) === entry) cache.delete(key); throw fail(err.message); });
  }
  return e.p;
}
function live() {
  const p = cached('live', 4 * 60000, () => liveFigures().then(v => (lastLive = v)));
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
