// Norway, bidding zones NO1 to NO5, for /api/no (docs/COUNTRY.md).
//   Measured   flows between zones and across the borders, and national production, consumption and wind: Statnett
//              (driftsdata.statnett.no; no licence statement found)
//   Estimated  each zone's demand and production: Elhub (the metering hub) publishes them by zone only a day or two late
//   Prices     day-ahead for NO2 from Energinet (CC BY 4.0, "Source: Energinet (www.energidataservice.dk)"); imbalance
//              prices for all five zones from eSett (the Nordic imbalance settlement company, CC0)
// Nord Pool's feed is not used: its licence forbids republishing.
// No past times. Statnett's flow feed is a snapshot of now. Its map's time parameter (GetFlow?Ticks=) is not a usable
// history: for the pairs inside Norway and to Sweden and Finland, anything older than about ten minutes comes back as a
// recent value, different each time it is asked (tested 2026-12-04). So a past time is answered with 502.
import fs from 'node:fs';
import { dayAheadFor } from './dk.mjs';

const STATNETT = 'https://driftsdata.statnett.no/restapi';
const ELHUB = 'https://api.elhub.no/energy-data/v0/price-areas';                 // CC BY 4.0, at most 5 calls a second
const ESETT = 'https://api.opendata.esett.com/EXP14/Prices';
const ZONES = ['_NO1', '_NO2', '_NO3', '_NO4', '_NO5'];
const ESETT_MBA = { _NO1: '10YNO_1________2', _NO2: '10YNO_2________T', _NO3: '10YNO_3________J', _NO4: '10YNO_4________9', _NO5: '10Y1001A1001A48H' };   // from EXP14/MBAOptions
// Statnett's pairs. All must be present, or a zone's export (and so its estimated production) would be wrong.
const INTERNAL = [['NO1', 'NO2'], ['NO1', 'NO3'], ['NO1', 'NO5'], ['NO2', 'NO5'], ['NO3', 'NO4'], ['NO3', 'NO5']];
const FOREIGN = [['NO1', 'SE3'], ['NO3', 'SE2'], ['NO4', 'SE1'], ['NO4', 'SE2'], ['NO4', 'FI'], ['NO2', 'DK1'], ['NO2', 'DE'], ['NO2', 'NL'], ['NO2', 'EN']];
// neighbour -> `to`. EN is the English end of North Sea Link: counted in NO2's export, but not listed (Elexon meters it).
const TO = { SE1: 'SE', SE2: 'SE', SE3: 'SE', FI: 'FI', DK1: '_DK1', DE: 'DE', NL: 'NL', EN: null };
const GAS_ZONES = new Set(['_NO4', '_NO5']);   // zones with a gas station on the map; elsewhere "thermal" (largely waste heat) is Other

const HOUR = 36e5, QUARTER = 9e5, DAY = 864e5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sum = a => a.reduce((s, v) => s + v, 0);
const fail = msg => Object.assign(new Error(msg), { code: 502 });
const iso = t => new Date(t).toISOString();
const osloFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Oslo', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const oslo = t => osloFmt.format(new Date(t));   // "2026-12-04 15:00"
const osloOffset = t => Math.round((Date.parse(oslo(t).replace(' ', 'T') + 'Z') - t) / HOUR);
const osloMidnight = day => { const w = Date.parse(day + 'T00:00:00Z'); return w - osloOffset(w - HOUR) * HOUR; };

let windShare = null;   // each zone's share of installed wind capacity (NVE, in data/geo-no.json)
function windShares() {
  if (windShare) return windShare;
  const cap = JSON.parse(fs.readFileSync(new URL('../data/geo-no.json', import.meta.url), 'utf8')).cap;
  const total = sum(ZONES.map(z => cap[z].Wind));
  return windShare = Object.fromEntries(ZONES.map(z => [z, cap[z].Wind / total]));
}

async function get(url) {   // one retry
  let why;
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(1200);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)', Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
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
    if (last !== undefined) { e.busy = false; e.at = Date.now() - ttl + 60000; console.warn('no:', err.message); return last; }   // try again in a minute
    store.delete(key); throw err;
  });
  if (store.size > 400) for (const [k, v] of store) if (!v.busy && Date.now() - v.at > 6 * HOUR) store.delete(k);
  return e.p;
}

// ---------- Statnett: the latest national figures. Numbers are strings with spaces ("24 773"); "-" means none.
const overview = () => memo('overview', 2 * 60000, async () => {
  const j = await get(`${STATNETT}/ProductionConsumption/GetLatestDetailedOverview`);
  const cell = k => (j[k] || []).find(c => c.countryCode === 'NO');
  const val = k => { const s = String(cell(k)?.value ?? '').replace(/−/g, '-').replace(/[^\d-]/g, ''); return /\d/.test(s) ? Number(s) : null; };
  const at = Date.parse(cell('ConsumptionData')?.measuredAt);
  const o = { t: Math.floor(at / QUARTER) * QUARTER, demand: val('ConsumptionData'), hydro: val('HydroData'), wind: val('WindData'),
    thermal: val('ThermalData') ?? 0, other: val('NotSpecifiedData') ?? 0 };
  if (!Number.isFinite(at) || !(o.demand > 0) || o.hydro == null || o.wind == null) throw new Error('Statnett overview has no Norwegian figures');
  return o;
});
// Statnett: physical flow on every pair of zones, now. Value is positive from OutArea to InArea.
async function snapshot() {
  const rows = await get(`${STATNETT}/Physicalflowmap/GetFlow`);
  if (!Array.isArray(rows)) throw new Error('Statnett flows: unexpected reply');
  const mw = new Map(); let at = Infinity;
  for (const [a, b] of [...INTERNAL, ...FOREIGN]) {
    const r = rows.find(r => (r.OutAreaElspotId === a && r.InAreaElspotId === b) || (r.OutAreaElspotId === b && r.InAreaElspotId === a));
    if (!r || !Number.isFinite(r.Value) || !(Date.now() - r.MeasureDate < 3 * HOUR)) throw new Error(`Statnett has no current flow for ${a}–${b}`);
    mw.set(`${a}-${b}`, r.OutAreaElspotId === a ? r.Value : -r.Value);   // MW from a to b
    at = Math.min(at, r.MeasureDate);
  }
  return { t: Math.floor(at / QUARTER) * QUARTER, mw };
}

// ---------- Elhub: metered consumption and production by zone and hour, a day or two late. Returns the latest day that is
// complete for all five zones, by Norwegian hour of day.
const elhub = () => memo('elhub', HOUR, async () => {
  const now = Date.now(), stamp = t => `${oslo(t).slice(0, 10)}T00:00:00${encodeURIComponent(`+0${osloOffset(t)}:00`)}`;
  const days = new Map();   // day -> zone -> kind -> start time -> { group: MWh }
  for (const [dataset, field, groupKey, kind] of [['CONSUMPTION_PER_GROUP_MBA_HOUR', 'consumptionPerGroupMbaHour', 'consumptionGroup', 'cons'],
    ['PRODUCTION_PER_GROUP_MBA_HOUR', 'productionPerGroupMbaHour', 'productionGroup', 'prod']]) {
    const j = await get(`${ELHUB}?dataset=${dataset}&startDate=${stamp(now - 8 * DAY)}&endDate=${stamp(now + DAY)}`);
    for (const area of j.data || []) {
      const z = '_' + area.id; if (!ZONES.includes(z)) continue;
      for (const r of area.attributes[field] || []) {
        const day = r.startTime.slice(0, 10), d = days.get(day) || days.set(day, {}).get(day);
        const hours = ((d[z] ||= { cons: new Map(), prod: new Map() })[kind]);
        (hours.get(r.startTime) || hours.set(r.startTime, {}).get(r.startTime))[r[groupKey]] = r.quantityKwh / 1000;
      }
    }
  }
  for (const day of [...days.keys()].sort().reverse()) {
    const d = days.get(day), next = oslo(osloMidnight(day) + 30 * HOUR).slice(0, 10), n = Math.round((osloMidnight(next) - osloMidnight(day)) / HOUR);
    if (!ZONES.every(z => d[z] && d[z].cons.size >= n && d[z].prod.size >= n)) continue;
    const byHour = new Map();
    for (const z of ZONES) for (const kind of ['cons', 'prod']) for (const [start, g] of d[z][kind]) {
      const h = +start.slice(11, 13), e = byHour.get(h) || byHour.set(h, { cons: {}, prod: {} }).get(h);
      e[kind][z] ??= kind === 'cons' ? sum(Object.values(g)) : g;
    }
    return { day, byHour };
  }
  throw new Error('Elhub has no complete day in the last week');
});

// ---------- prices
// Day-ahead, NO2 only (Energinet publishes it beside Denmark's), €/MWh by quarter-hour. The service allows about one call
// a minute from an address (429 with Retry-After), so Denmark's module holds one table for both countries.
async function dayAhead(t) {   // NO2 only, from server/dk.mjs's Energinet table (one call for both countries)
  return dayAheadFor('NO2', t - 50 * HOUR, t + 26 * HOUR).catch(e => { console.warn('no: day-ahead:', e.message); return []; });
}
// Imbalance prices by quarter-hour: [start, € paid for a surplus (long), € charged for a shortfall (short)]
async function imbalance(z, t) {
  const from = iso(t - 50 * HOUR).slice(0, 10), to = iso(t + 50 * HOUR).slice(0, 10);
  const rows = await memo(`imb|${z}|${from}|${to}`, 15 * 60000, async () => {
    const j = await get(`${ESETT}?start=${from}T00:00:00.000Z&end=${to}T00:00:00.000Z&mba=${ESETT_MBA[z]}`);
    return j.filter(r => r.imblSalesPrice != null || r.imblPurchasePrice != null).map(r => [Date.parse(r.timestampUTC), r.imblSalesPrice, r.imblPurchasePrice]);
  }).catch(e => { console.warn(`no: imbalance ${z}:`, e.message); return []; });
  return rows.filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR).sort((a, b) => a[0] - b[0]);
}

// ---------- one reply
async function norway() {
  const [flow, nat, eh] = await Promise.all([snapshot(), overview(), elhub()]);
  const t = flow.t, flows = flow.mw;
  if (Math.abs(t - nat.t) > 3 * HOUR) throw new Error('Statnett national figures are more than three hours old');
  const hour = +oslo(nat.t).slice(11, 13), e = eh.byHour.get(hour) || eh.byHour.get(hour - 1);

  const netExport = Object.fromEntries(ZONES.map(z => [z, 0])), internal = [], borders = new Map(); let gb = 0, totalExport = 0;
  for (const [a, b] of INTERNAL) { const mw = flows.get(`${a}-${b}`); netExport['_' + a] += mw; netExport['_' + b] -= mw; internal.push(['_' + a, '_' + b, Math.round(mw)]); }
  for (const [a, b] of FOREIGN) {
    const mw = flows.get(`${a}-${b}`), z = '_' + a, to = TO[b];
    netExport[z] += mw; totalExport += mw;
    if (!to) gb += mw; else borders.set(`${z}|${to}`, (borders.get(`${z}|${to}`) || 0) - mw);
  }

  const consTotal = sum(ZONES.map(z => e.cons[z])), prodOf = (z, k) => e.prod[z][k] || 0, prodTotal = k => sum(ZONES.map(z => prodOf(z, k)));
  const rest = z => prodOf(z, 'solar') + prodOf(z, 'other'), restTotal = sum(ZONES.map(rest));
  const zones = {}, thermal = { Gas: 0, Other: 0 }, short = [];
  for (const z of ZONES) {
    const demand = nat.demand * e.cons[z] / consTotal, output = demand + netExport[z];
    if (output < 0) short.push(z.slice(1));
    let left = Math.max(0, output);
    const take = v => { const x = Math.min(Math.max(0, v), left); left -= x; return Math.round(x); };
    const wind = take(nat.wind * windShares()[z]);
    const therm = take(nat.thermal * (prodTotal('thermal') ? prodOf(z, 'thermal') / prodTotal('thermal') : 0));
    const other = take(nat.other * (restTotal ? rest(z) / restTotal : 0));
    const gen = { Hydro: Math.round(left), Wind: wind }, kind = GAS_ZONES.has(z) ? 'Gas' : 'Other';
    if (therm) { gen[kind] = therm; thermal[kind] += therm; }
    if (other) gen.Other = (gen.Other || 0) + other;
    zones[z] = { demand: Math.round(demand), gen, charge: 0, est: true };
  }

  const gas = Math.min(thermal.Gas, nat.thermal);
  const national = { demand: nat.demand, gen: { Hydro: nat.hydro, Wind: nat.wind, Gas: gas, Other: nat.thermal - gas + nat.other }, netImport: Math.round(-(totalExport - gb)), co2: null };   // every border but North Sea Link, which Elexon meters (docs/COUNTRY.md)

  const [price, ...imb] = await Promise.all([dayAhead(t), ...ZONES.map(z => imbalance(z, t))]);
  const notes = [
    `Norway's zone figures are estimates. Each zone's demand is Statnett's national consumption × the zone's share of consumption in the latest full Elhub day (${eh.day}), same hour of day.`,
    `Each zone's production is that demand plus the zone's measured net export (Statnett flows).`,
    `Wind is the zone's share of wind capacity (NVE) × national wind; thermal and unspecified output are national figures split by the zones' shares on that Elhub day; hydro is the rest.`,
    `Flows are Statnett's current snapshot; its national consumption and production are for ${oslo(nat.t).slice(11)} Norwegian time, the latest published.`,
    `North Sea Link: ${Math.round(Math.abs(gb))} MW ${gb >= 0 ? 'to' : 'from'} Great Britain (Statnett) is counted in NO2's production but not in the borders or the net import: the map takes that link from Elexon.`,
    `Day-ahead prices are shown for NO2 only.`,
    ...(short.length ? [`The estimate does not balance in ${short.join(', ')}: demand is less than the measured net import, so production is shown as zero.`] : []),
  ];
  return {
    t, source: 'Statnett; Elhub (CC BY 4.0); eSett; Energinet (www.energidataservice.dk)', zones, national,
    borders: [...borders].map(([k, mw]) => { const [zone, to] = k.split('|'); return { zone, to, mw: Math.round(mw), kind: 'metered' }; }),
    internal, prices: price.length ? { _NO2: price } : {},
    imbalances: Object.fromEntries(ZONES.map((z, i) => [z, imb[i]]).filter(x => x[1].length)),
    units: {}, unitsAt: null, notes,
  };
}

// ---------- the reply cache: 4 minutes; concurrent callers share one fetch; failures not kept
let current = null, lastGood = null;
function live() {
  if (current && Date.now() - current.at < 4 * 60000) return current.p;
  const entry = { at: Date.now() };
  const p = entry.p = norway().then(v => {
    if (!v.prices._NO2) entry.at -= 3 * 60000;   // the day-ahead price was still waiting on Energinet: ask again in a minute
    return (lastGood = v);
  }, err => { current = null; throw Object.assign(new Error(err.message), { code: 502 }); });
  current = entry;
  if (!lastGood || Date.now() - lastGood.t > 3 * HOUR) return p;
  // a slow or failed refresh answers with the last good figures and finishes behind
  const old = lastGood; let timer;
  return Promise.race([p, new Promise(r => { timer = setTimeout(r, 4000, old); })]).catch(() => old).finally(() => clearTimeout(timer));
}
export async function respond(t) {
  const past = () => fail('No past figures for Norway: Statnett publishes the flows between zones only as a snapshot of now.');
  if (t != null && t < Math.floor(Date.now() / QUARTER) * QUARTER - QUARTER) throw past();
  const r = await live();
  if (t != null && (r.t > t || t - r.t > 3 * HOUR)) throw past();
  return r;
}
