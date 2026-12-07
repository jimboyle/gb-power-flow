// Norway, bidding zones NO1 to NO5, for /api/no (docs/COUNTRY.md).
// Live
//   Measured   each zone's consumption and production by type: Statnett's figures on the ENTSO-E Transparency Platform,
//              about an hour old, so each zone carries its own time. Flows between zones and across the borders: Statnett's
//              snapshot of now (driftsdata.statnett.no; no licence statement found)
//   Fallback   only when ENTSO-E has no usable quarter-hour in the last three: Statnett's national figures shared between
//              the zones by Elhub's (the metering hub's) volumes of a day or two before, marked estimated
//   Prices     day-ahead for NO2 from Energinet (CC BY 4.0, "Source: Energinet (www.energidataservice.dk)"), for the
//              other four zones from ENTSO-E; imbalance prices for all five from eSett (the Nordic imbalance settlement
//              company, CC0)
// Nord Pool's feed is not used: its licence forbids republishing.
// Past times come from the ENTSO-E Transparency Platform alone (Statnett's own publication; through server/entsoe.mjs;
// reuse allowed with the source named): each zone's load, generation by type and the physical flows, all published, none
// estimated. Observed lags: load about 50 minutes, generation about 65, flows about 35. Statnett's flow feed is a snapshot
// of now and its time parameter (GetFlow?Ticks=) is not a usable history (tested 2026-12-04), so it is only used live.
import fs from 'node:fs';
import { dayAheadFor } from './dk.mjs';
import { dayAhead as entsoePrices, load, generation, flow, series, latest, EIC } from './entsoe.mjs';

const STATNETT = 'https://driftsdata.statnett.no/restapi';
const ELHUB = 'https://api.elhub.no/energy-data/v0/price-areas';                 // CC BY 4.0, at most 5 calls a second
const ESETT = 'https://api.opendata.esett.com/EXP14/Prices';
const ZONES = ['_NO1', '_NO2', '_NO3', '_NO4', '_NO5'];
const AREA = '10YNO-0--------C';   // Norway's control area: ENTSO-E gives per-unit output for it, not for the bidding zones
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

// ---------- per-station output: ENTSO-E Transparency Platform, 16.1.A (document A73), generating units of 100 MW and over,
// published five days after the day, so only past times that old have it.
// Not matched, each under half of the map's station or a different plant: Brokke G4, Nedre Vinstra G5, Rendal 2, Solberg 2.
// Station name in data/geo-no.json -> the EICs of its generating units, matched by the unit names ENTSO-E gives (and JRC's
// list of unit EICs by station).
export const UNITS = {
  'Kvilldal': ['50WG00000000906U', '50WG000000009021', '50WG000000009013', '50WG00000000904Y'],
  'Tonstad': ['50WG000000019000', '50WG00000001903V', '50WG00000001904T', '50WG00000001901Z', '50WG00000001902X'],
  'Aurland 1': ['50WG00000000066B', '50WG00000000070K', '50WG000000000695'],
  'Aurland 3': ['50WG00000000075A', '50WG00000000074C'],
  'Saurdal': ['50WGI00000014365', '50WG00000001463X', '50WG00000001439U', '50WG00000001458Q'],
  'Sy-Sima': ['50WG00000001476O', '50WG00000001474S'],
  'Lang-Sima': ['50WG00000001475Q', '50WG00000001477M'],
  'Svartisen': ['50WG00000001792E', '50WG00000001791G'],
  'Rana': ['50WG00000001307A', '50WG00000001302K', '50WG00000001305E', '50WG000000013096'],
  'Tokke': ['50WG000000018946', '50WG000000018954', '50WG000000018970', '50WG000000018962'],
  'Tyin': ['50WG00000001971E', '50WG00000001972C'],
  'Lysebotn II': ['50WG00000002639H', '50WG00000002640W'],
  'Nedre Røssåga': ['50WG00000002347U'],
  'Vamma': ['50WG00000002015I', '50WG000000023261'],
  'Evanger': ['50WG00000000341F', '50WG00000000342D', '50WG000000003473'],
  'Kobbelv': ['50WG00000000851T', '50WG00000000852R'],
  'Skjomen': ['50WG000000015056', '50WG00000001503A', '50WG000000015048'],
  'Vinje': ['50WG000000020734', '50WG000000020726', '50WG000000020718'],
  'Jostedal': ['50WG00000000781O'],
  'Mauranger': ['50WG00000001037D', '50WG00000001029C'],
  'Holen I-II': ['50WG00000000691P', '50WG00000000690R'],
  'Holen III': ['50WG00000000689C'],
  'Blåfalli Vik': ['50WG00000000132O'],
  'Tysso II': ['50WG000000019780', '50WG000000019772'],
  'Sønnå H': ['50WG00000001832S', '50WG00000001830W'],
  'Borgund': ['50WG000000001756', '50WG000000001748'],
  'Skjerka': ['50WG00000001502C', '50WG00000002328Y'],
  'Oksla': ['50WG00000001234B'],
  'Usta': ['50WG000000019926', '50WG00000001997X'],
  'Vemork': ['50WG000000020394', '50WG000000020386'],
  'Duge': ['50WG00000000286Y', '50WGI00000002855'],
  'Solhom': ['50WG00000001556Q', '50WG00000001555S'],
  'Siso': ['50WG00000001479I'],
  'Alta': ['50WG00000000015S'],
  'Dale II': ['50WG00000000252E'],
  'Grytten': ['50WG00000000565U'],
  'Trollheim': ['50WG00000001921T'],
  'Leirdøla': ['50WG00000000952N'],
  'Songa': ['50WG00000001557O'],
  'Naddvik': ['50WG00000001100W'],
  'Tjodan': ['50WG000000018881'],
  'Myster': ['50WG000000010852'],
  'Sundsbarm': ['50WG00000001755K'],
  'Mongstad': ['50WG000000003643'],
};
let ids = null;
const idOf = name => (ids ||= Object.fromEntries(JSON.parse(fs.readFileSync(new URL('../data/geo-no.json', import.meta.url), 'utf8')).units.map(u => [u[5], u[0]])))[name];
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
// Day-ahead for the zones Energinet does not give, around `asked`
const otherZones = asked => Promise.all(ZONES.filter(z => z !== '_NO2').map(z => soon(entsoePrices(EIC[z], asked - 53 * HOUR, asked + 26 * HOUR))
  .then(rows => [z, rows], e => { console.warn(`no: day-ahead ${z}:`, e.message); return [z, []]; })));
// Day-ahead, NO2 (Energinet publishes it beside Denmark's), €/MWh by quarter-hour. The service allows about one call
// a minute from an address (429 with Retry-After), so Denmark's module holds one table for both countries.
async function dayAhead(t) {   // NO2 only, from server/dk.mjs's Energinet table (one call for both countries)
  return dayAheadFor('NO2', t - 50 * HOUR, t + 26 * HOUR).catch(e => { console.warn('no: day-ahead:', e.message); return []; });
}
// every zone's day-ahead price within the window of a reply for t
async function allPrices(t, early) {
  const [no2, others] = await Promise.all([dayAhead(t), early]);
  return Object.fromEntries([['_NO2', no2], ...others].map(([z, rows]) => [z, rows.filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR)])
    .filter(x => x[1].length).sort((a, b) => a[0].localeCompare(b[0])));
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

// ---------- flows ("A-B" -> MW from A to B) in the reply's shape. `gb` is North Sea Link, counted but not listed.
function exchanges(flows) {
  const netExport = Object.fromEntries(ZONES.map(z => [z, 0])), internal = [], borders = new Map(); let gb = 0, totalExport = 0;
  for (const [a, b] of INTERNAL) { const mw = flows.get(`${a}-${b}`); netExport['_' + a] += mw; netExport['_' + b] -= mw; internal.push(['_' + a, '_' + b, Math.round(mw)]); }
  for (const [a, b] of FOREIGN) {
    const mw = flows.get(`${a}-${b}`), z = '_' + a, to = TO[b];
    netExport[z] += mw; totalExport += mw;
    if (!to) gb += mw; else borders.set(`${z}|${to}`, (borders.get(`${z}|${to}`) || 0) - mw);
  }
  return { netExport, internal, gb, netImport: Math.round(-(totalExport - gb)),
    borders: [...borders].map(([k, mw]) => { const [zone, to] = k.split('|'); return { zone, to, mw: Math.round(mw), kind: 'metered' }; }) };
}
const gbNote = (gb, who) => `North Sea Link: ${Math.round(Math.abs(gb))} MW ${gb >= 0 ? 'to' : 'from'} Great Britain (${who}) is counted in NO2's balance but not in the borders or the net import: the map takes that link from Elexon.`;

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
function estimate([nat, eh], t, netExport) {
  if (Math.abs(t - nat.t) > 3 * HOUR) throw new Error('Statnett national figures are more than three hours old');
  const hour = +oslo(nat.t).slice(11, 13), e = eh.byHour.get(hour) || eh.byHour.get(hour - 1);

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
  const total = { Hydro: nat.hydro, Wind: nat.wind, Gas: gas, Other: nat.thermal - gas + nat.other };

  const notes = [
    `Norway's zone figures are estimates. Each zone's demand is Statnett's national consumption × the zone's share of consumption in the latest full Elhub day (${eh.day}), same hour of day.`,
    `Each zone's production is that demand plus the zone's measured net export (Statnett flows).`,
    `Wind is the zone's share of wind capacity (NVE) × national wind; thermal and unspecified output are national figures split by the zones' shares on that Elhub day; hydro is the rest.`,
    `Statnett's national consumption and production are for ${oslo(nat.t).slice(11)} Norwegian time, the latest published.`,
    ...(short.length ? [`The estimate does not balance in ${short.join(', ')}: demand is less than the measured net import, so production is shown as zero.`] : []),
  ];
  return { zones, demand: nat.demand, gen: total, notes };
}

// ---------- one live reply: measured zone figures from ENTSO-E, flows from Statnett
async function norway() {
  const early = otherZones(Date.now());
  let late = false;
  // ENTSO-E takes 10 to 25 s; the page gives a reply 30 s
  const docs = soon(zoneDocs(Date.now()), 24000).then(d => (held = d), e => { late = true; console.warn('no: zone figures:', e.message); return held; });
  const spare = Promise.all([overview(), elhub()]).catch(e => e);   // for the fallback
  const snap = await snapshot();
  const t = snap.t, { netExport, internal, borders, gb, netImport } = exchanges(snap.mw), clock = ms => oslo(ms).slice(11);
  const got = await docs;
  let fig = got && newest(got, t, netExport);
  if (fig) {
    fig.notes = [
      `Each zone's consumption and production by type are Statnett's measured figures (ENTSO-E) for ${clock(fig.q)} Norwegian time.`,
      ...(fig.apart.length ? [`These figures do not balance (production − pumping − consumption − net export), the zone figures and the flows being of different times: ${fig.apart.join(', ')}.`] : []),
    ];
  } else {
    const from = await spare;
    if (from instanceof Error) throw from;
    fig = estimate(from, t, netExport);
    fig.notes.unshift(late ? 'ENTSO-E did not answer in time with measured zone figures, so these are estimated for now.'
      : 'ENTSO-E has no usable zone figures from the last three hours, so these are estimated.');
  }
  const [prices, ...imb] = await Promise.all([allPrices(t, early), ...ZONES.map(z => imbalance(z, t))]);
  const notes = [
    ...fig.notes,
    `Flows are Statnett's snapshot at ${clock(t)} Norwegian time.`,
    gbNote(gb, 'Statnett'),
    'ENTSO-E publishes per-station output five days late, so stations share these totals by capacity.',
  ];
  return {
    partial: late, t, source: 'ENTSO-E Transparency Platform (Statnett); Statnett; Elhub (CC BY 4.0); eSett; Energinet (www.energidataservice.dk)', zones: fig.zones,
    national: { demand: fig.demand, gen: fig.gen, netImport, co2: null },   // netImport: every border but North Sea Link, which Elexon meters
    borders, internal, prices,
    imbalances: Object.fromEntries(ZONES.map((z, i) => [z, imb[i]]).filter(x => x[1].length)),
    units: {}, unitsAt: null, notes,
  };
}

// ---------- past: ENTSO-E's published figures. Whole UTC days are asked for, so that nearby times share the client's cache.
// ENTSO-E's code for the far end of a pair
const code = area => (area === 'EN' ? EIC.GB : EIC['_' + area]);
async function history(asked) {
  const from = Math.floor((asked - 3 * HOUR) / DAY) * DAY, to = Math.floor(asked / DAY) * DAY + DAY;
  const early = otherZones(asked);
  const pairs = [...INTERNAL, ...FOREIGN];
  const [loads, gens, flows] = await Promise.all([
    Promise.all(ZONES.map(z => load(EIC[z], from, to))), Promise.all(ZONES.map(z => generation(EIC[z], from, to))),
    Promise.all(pairs.map(async ([a, b]) => {   // MW from a to b
      const [out, back] = await Promise.all([flow(code(a), code(b), from, to), flow(code(b), code(a), from, to)]);
      const m = new Map(out);
      for (const [t, v] of back) m.set(t, (m.get(t) || 0) - v);
      return m;
    }))]);
  const demandAt = loads.map(rows => new Map(rows));
  // the newest quarter-hour with every zone's load and generation and every flow. A zone's generation row that has lost a
  // fuel it had an hour before is still filling in, and so is a country that is far from balancing.
  const whole = q => {
    if (!ZONES.every((z, i) => demandAt[i].get(q) > 0 && gens[i].get(q)) || !flows.every(m => m.has(q))) return false;
    if (gens.some(g => g.get(q - HOUR) && Object.keys(g.get(q - HOUR).gen).some(f => !(f in g.get(q).gen)))) return false;
    const demand = sum(demandAt.map(m => m.get(q))), made = sum(gens.map(g => sum(Object.values(g.get(q).gen)) - g.get(q).charge));
    const out = sum(FOREIGN.map((p, i) => flows[INTERNAL.length + i].get(q)));
    return Math.abs(made - demand - out) <= 0.15 * demand;
  };
  let t = Math.floor(asked / QUARTER) * QUARTER;
  while (t >= asked - 3 * HOUR && !whole(t)) t -= QUARTER;
  if (t < asked - 3 * HOUR) throw fail('ENTSO-E has no complete Norwegian figures in the three hours before that time.');

  const x = exchanges(new Map(pairs.map(([a, b], i) => [`${a}-${b}`, flows[i].get(t)])));
  const zones = {}, natGen = {}, off = [];
  ZONES.forEach((z, i) => {
    const row = gens[i].get(t), gen = {};
    for (const [f, v] of Object.entries(row.gen)) if (v >= 0.5) { gen[f] = Math.round(v); natGen[f] = (natGen[f] || 0) + gen[f]; }
    zones[z] = { demand: Math.round(demandAt[i].get(t)), gen, charge: Math.round(row.charge) };
    const gap = sum(Object.values(gen)) - zones[z].charge - zones[z].demand - x.netExport[z];
    if (Math.abs(gap) > 0.05 * zones[z].demand) off.push(`${z.slice(1)} ${gap > 0 ? '+' : '−'}${Math.abs(Math.round(gap))} MW (${Math.round(100 * Math.abs(gap) / zones[z].demand)}%)`);
  });
  let partial = false;
  const [prices, station, ...imb] = await Promise.all([allPrices(t, early),
    soon(metered(t)).catch(e => { partial = true; console.warn('no: station output:', e.message); return { units: {}, unitsAt: null }; }),
    ...ZONES.map(z => imbalance(z, t))]);
  const notes = [
    "Past figures: each zone's load, generation by type and the physical flows as published on the ENTSO-E Transparency Platform.",
    gbNote(x.gb, 'ENTSO-E'),
    station.unitsAt ? `The large hydro stations are their units' metered output (ENTSO-E) at ${oslo(station.unitsAt).slice(11)} Norwegian time.`
      : 'ENTSO-E publishes per-station output five days late, so none is shown for this time.',
    ...(off.length ? [`The published figures do not balance (production − pumping − consumption − net export): ${off.join(', ')}.`] : []),
  ];
  return {
    partial: partial || ZONES.some(z => !prices[z]),
    reply: {
      t, source: 'ENTSO-E Transparency Platform (Statnett); eSett; Energinet (www.energidataservice.dk)', zones,
      national: { demand: sum(ZONES.map(z => zones[z].demand)), gen: natGen, netImport: x.netImport, co2: null },
      borders: x.borders, internal: x.internal, prices,
      imbalances: Object.fromEntries(ZONES.map((z, i) => [z, imb[i]]).filter(v => v[1].length)),
      ...station, notes,
    },
  };
}
// past replies are kept 6 hours (4 minutes if within three hours of now, 1 if something optional was missing)
const pasts = new Map();
function past(q) {
  const now = Date.now();
  for (const [k, e] of pasts) if (now - e.at >= e.ttl) pasts.delete(k);
  let entry = pasts.get(q);
  if (entry) return entry.p;
  pasts.set(q, entry = { at: now, ttl: q < now - 3 * HOUR ? 6 * HOUR : 4 * 60000 });
  return (entry.p = history(q).then(({ reply, partial }) => { if (partial) entry.ttl = 60000; return reply; },
    err => { if (pasts.get(q) === entry) pasts.delete(q); throw fail(err.message); }));
}

// ---------- the live reply cache: 4 minutes; concurrent callers share one fetch; failures not kept
let current = null, lastGood = null;
function live() {
  if (current && Date.now() - current.at < 4 * 60000) return current.p;
  const entry = { at: Date.now() };
  const p = entry.p = norway().then(({ partial, ...v }) => {
    if (partial || ZONES.some(z => !v.prices[z])) entry.at -= 3 * 60000;   // a price or ENTSO-E's figures still waiting: ask again in a minute
    return (lastGood = v);
  }, err => { current = null; throw Object.assign(new Error(err.message), { code: 502 }); });
  current = entry;
  if (!lastGood || Date.now() - lastGood.t > 3 * HOUR) return p;
  // a slow or failed refresh answers with the last good figures and finishes behind
  const old = lastGood; let timer;
  return Promise.race([p, new Promise(r => { timer = setTimeout(r, 4000, old); })]).catch(() => old).finally(() => clearTimeout(timer));
}
export async function respond(t) {
  if (t == null) return live();
  if (!Number.isFinite(t)) throw fail('not a time');
  if (t >= Math.floor(Date.now() / QUARTER) * QUARTER - QUARTER) {   // as good as now: the live figures, if not later than asked
    const r = await live().catch(() => null);
    if (r && r.t <= t && t - r.t <= 3 * HOUR) return r;
  }
  return past(Math.floor(t / QUARTER) * QUARTER);
}
