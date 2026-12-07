// Finland, one zone _FI, for /api/fi (docs/COUNTRY.md).
// Live
//   Statnett, the Norwegian TSO (driftsdata.statnett.no; no licence statement found): national consumption and production by
//   type (about an hour old, and Statnett says part estimated), and the physical flow on each border, a snapshot of now.
// Past times
//   The two feeds behind the charts on www.fingrid.fi (Fingrid, the Finnish TSO). They are UNDOCUMENTED, carry no licence
//   statement and may change without notice. Only past times depend on them: if they break, live figures carry on.
//   Fingrid's documented open data API needs a key and is not used. Statnett's flow feed is never used for a past time.
// Prices       imbalance prices from eSett, the Nordic imbalance settlement company (api.opendata.esett.com, EXP14; free
//              without a key; the research notes give its licence as CC0, not confirmed on eSett's own pages).
//              Day-ahead price and per-station output: ENTSO-E Transparency Platform (12.1.D, 16.1.A), through
//              server/entsoe.mjs; reuse allowed with the source named.

import fs from 'node:fs';
import { dayAhead, series, latest, EIC } from './entsoe.mjs';

const STATNETT = 'https://driftsdata.statnett.no/restapi';
const FINGRID = 'https://www.fingrid.fi/api/graph';
const ESETT = 'https://api.opendata.esett.com/EXP14/Prices';
const MBA = '10YFI_1________U';   // eSett's own form of Finland's area code, from EXP14/MBAOptions
// Neighbour -> [Statnett's area code, Fingrid's dataset number]. Fingrid counts a positive flow as export from Finland.
const BORDERS = { _SE1: ['SE1', 60], _SE3: ['SE3', 61], _NO4: ['NO4', 57], EE: ['EE', 55] };

const QUARTER = 9e5, HOUR = 36e5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sum = a => a.reduce((s, v) => s + v, 0);
const mean = a => sum(a) / a.length;
const fail = msg => Object.assign(new Error(msg), { code: 502 });
const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
const helsinki = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Helsinki', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const local = t => helsinki.format(new Date(t)).replace(' ', 'T');   // "2026-12-04T21:45:00", Finnish time
const clock = t => local(t).slice(11, 16);

async function get(url, timeout = 13000, tries = 2) {
  let why;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(1000);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)', Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
      if (r.ok) return await r.json();
      why = 'HTTP ' + r.status;
    } catch (e) { why = e.message; }
  }
  throw new Error(`${new URL(url).host}: ${why}`);
}

// ---------- Statnett: the latest national figures. Numbers are strings with spaces ("12 133").
async function overview() {
  const j = await get(`${STATNETT}/ProductionConsumption/GetLatestDetailedOverview`);
  const cell = k => (j[k] || []).find(c => c.countryCode === 'FI');
  const val = k => { const s = String(cell(k)?.value ?? '').replace(/−/g, '-').replace(/[^\d-]/g, ''); return /\d/.test(s) ? Number(s) : null; };
  const at = Date.parse(cell('ConsumptionData')?.measuredAt);
  const o = { t: Math.floor(at / QUARTER) * QUARTER, demand: val('ConsumptionData'), nuclear: val('NuclearData'), hydro: val('HydroData'), wind: val('WindData'),
    thermal: val('ThermalData'), other: val('NotSpecifiedData') ?? 0, netImport: val('NetExchangeData') };
  if (!Number.isFinite(at) || !(o.demand > 0) || [o.nuclear, o.hydro, o.wind, o.thermal].includes(null)) throw new Error('Statnett overview has no Finnish figures');
  return o;
}
// Statnett: physical flow on each pair of areas, now. Value is positive from OutArea to InArea. All four borders must be
// there, or the net import would be wrong. Returns MW INTO Finland by neighbour.
async function snapshot() {
  const rows = await get(`${STATNETT}/Physicalflowmap/GetFlow`);
  if (!Array.isArray(rows)) throw new Error('Statnett flows: unexpected reply');
  const into = {}; let at = Infinity;
  for (const [to, [area]] of Object.entries(BORDERS)) {
    const r = rows.find(r => (r.OutAreaElspotId === 'FI' && r.InAreaElspotId === area) || (r.OutAreaElspotId === area && r.InAreaElspotId === 'FI'));
    if (!r || !Number.isFinite(r.Value) || !(Date.now() - r.MeasureDate < 3 * HOUR)) throw new Error(`Statnett has no current flow for FI–${area}`);
    into[to] = r.OutAreaElspotId === 'FI' ? -r.Value : r.Value;
    at = Math.min(at, r.MeasureDate);
  }
  return { t: Math.floor(at / QUARTER) * QUARTER, into };
}

// ---------- imbalance prices by quarter-hour: [start, € paid for a surplus (long), € charged for a shortfall (short)]
const priceCache = new Map();
async function imbalances(t) {
  const day = ms => new Date(ms).toISOString().slice(0, 10), from = day(t - 50 * HOUR), to = day(t + 50 * HOUR), key = from + to;
  for (const [k, e] of priceCache) if (Date.now() - e.at >= 15 * 60000) priceCache.delete(k);
  let e = priceCache.get(key);
  if (!e) {
    const entry = e = { at: Date.now() };
    priceCache.set(key, e);
    e.p = get(`${ESETT}?start=${from}T00:00:00.000Z&end=${to}T00:00:00.000Z&mba=${MBA}`)
      .then(j => j.filter(r => r.imblSalesPrice != null || r.imblPurchasePrice != null).map(r => [Date.parse(r.timestampUTC), r.imblSalesPrice, r.imblPurchasePrice]))
      .catch(err => { if (priceCache.get(key) === entry) priceCache.delete(key); console.warn('fi: imbalance prices:', err.message); return null; });
  }
  const rows = await e.p;
  return rows && rows.filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR).sort((a, b) => a[0] - b[0]);
}

// ---------- per-station output: ENTSO-E Transparency Platform, 16.1.A (document A73), generating units of 100 MW and over,
// published five days after the day, so only past times that old have it.
// Not matched: Hanasaari and Salmisaari (closed, not on the map) and Suomenoja's gas turbine (a small part of that station).
// Station name in data/geo-fi.json -> the EICs of its generating units, matched by the unit names ENTSO-E gives (and JRC's
// list of unit EICs by station).
export const UNITS = {
  'Olkiluoto 1': ['44W-T-YV-100005U'],
  'Olkiluoto 2': ['44W-T-YV-100006S'],
  'Olkiluoto 3': ['44W-T-YV-100007Q'],
  'Loviisa 1': ['44W-T-YV-1000003', '44W-T-YV-1000011'],
  'Loviisa 2': ['44W-T-YV-100003Y', '44W-T-YV-100004W'],
  'Vuosaari (gas CHP)': ['44W-T-YT-1000182', '44W-T-YT-1000190', '44W-T-YT-100020F'],
  'Meri-Pori (coal)': ['44W-T-LV-100005C'],
  'Alholmens Kraft, Pietarsaari (peat and wood CHP)': ['44W-T-YT-100021D'],
  'Äänekoski mill (black liquor CHP)': ['44W-00000000010U'],
  'Vaskiluoto (coal CHP)': ['44W-T-YT-1000174', '44W-T-LV-1000078'],
  'Kemi mill (black liquor CHP)': ['44W-00000000045B'],
  'Keljonlahti (peat CHP)': ['44W-T-YT-1000239'],
  'Naantali (wood CHP)': ['44W-00000000009F'],
  'Kaukas mill, Lappeenranta (wood CHP)': ['44W-T-YT-100022B'],
  'Seinäjoki (peat CHP)': ['44W-T-YT-100011G'],
  'Toppila, Oulu (peat CHP)': ['44W-T-YT-1000166'],
  'Raahe steelworks (blast furnace gas CHP)': ['44W-00000000016I'],
  'Kymijärvi, Lahti (coal and waste-gas CHP)': ['44W-T-YT-1000247'],
  'Forssa reserve turbines': ['44W-T-KT-100000D', '44W-T-KT-100001B'],
};
let ids = null;
const idOf = name => (ids ||= Object.fromEntries(JSON.parse(fs.readFileSync(new URL('../data/geo-fi.json', import.meta.url), 'utf8')).units.map(u => [u[5], u[0]])))[name];
// series() is read directly: entsoe.units() also takes in the consumption series (pumping), at the same times as output.
// A station counts only when every one of its units has a figure in the two hours up to t.
async function metered(t) {
  const day = 864e5, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const out = { units: {}, unitsAt: null };
  if (t > Date.now() - 4 * day) return out;
  const days = [...new Set([t - 2 * 36e5, t].map(x => Math.floor(x / day) * day))];
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._FI}&periodStart=${stamp(d)}&periodEnd=${stamp(d + day)}`, 6 * 36e5)))).flat();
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
function soon(p) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(no, 18000, new Error('ENTSO-E took over 18 s')); })]).finally(() => clearTimeout(timer));
}

// Day-ahead price (fetched around `asked`) and station output (for the reply's own time), neither of which may fail a reply
function extras(asked) {
  let partial = false;
  const miss = (what, v) => e => { partial = true; console.warn(`fi: ${what}:`, e.message); return v; };
  const price = soon(dayAhead(EIC._FI, asked - 53 * HOUR, asked + 26 * HOUR)).catch(miss('day-ahead prices', []));
  return async t => ({
    prices: (await price).filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR),
    station: await soon(metered(t)).catch(miss('station output', { units: {}, unitsAt: null })),
    partial: () => partial,
  });
}

// ---------- the parts of a reply that live and past share
const STANDING = [
  'No flow to or from Russia is published (trade stopped in May 2022); its line is shown without one.',
];
function reply(t, source, zone, netImport, into, imb, { prices, station }, notes) {
  const { demand, gen } = zone;
  const gap = Math.round(sum(Object.values(gen)) - demand + netImport);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: production + net import − consumption = ${gap} MW (${(100 * gap / demand).toFixed(1)}% of consumption).`);
  return {
    t, source,
    zones: { _FI: zone },
    national: { demand, gen, netImport, co2: null },
    borders: Object.entries(into).map(([to, mw]) => ({ zone: '_FI', to, mw, kind: 'metered' })),
    prices: prices.length ? { _FI: prices } : {}, imbalances: imb?.length ? { _FI: imb } : {},
    ...station, notes: [...notes, station.unitsAt ? `Nuclear and the large thermal stations are their units' metered output (ENTSO-E) at ${clock(station.unitsAt)} Finnish time.`
      : 'ENTSO-E publishes per-station output five days late, so none is shown for this time.', ...(prices.length ? [] : ['No day-ahead price from ENTSO-E for this time.']), ...STANDING],
  };
}
const rounded = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v)]));

async function liveFigures() {
  const more = extras(Date.now());
  const [flow, nat] = await Promise.all([snapshot(), overview()]);
  const t = flow.t;
  if (Math.abs(t - nat.t) > 3 * HOUR) throw new Error('Statnett national figures are more than three hours old');
  const into = rounded(flow.into), netImport = sum(Object.values(into));
  const gen = { Nuclear: nat.nuclear, Hydro: nat.hydro, Wind: nat.wind, Other: nat.thermal + nat.other };
  const zone = { demand: nat.demand, gen, charge: 0, ...(nat.t < t ? { t: nat.t } : {}) };
  const notes = [
    `Flows are Statnett's snapshot at ${clock(t)} Finnish time. Consumption and production are Statnett's latest national figures, for ${clock(nat.t)}; Statnett says they are partly estimated.`,
    ...(nat.netImport != null ? [`Statnett's net import at the time of its national figures was ${nat.netImport} MW; the flows shown add up to ${netImport} MW.`] : []),
    `Other is all thermal output (combined heat and power and condensing plant, whatever the fuel: ${nat.thermal} MW) plus ${nat.other} MW not specified. Statnett gives no solar figure. Thermal plants on the map share Other by capacity.`,
  ];
  const [imb, x] = await Promise.all([imbalances(t), more(t)]);
  return { ...reply(t, 'Statnett; eSett; ENTSO-E Transparency Platform', zone, netImport, into, imb, x, notes), partial: !imb || x.partial() };
}

// ---------- past: Fingrid's website feeds
// A window not asked for lately takes Fingrid 5 to 15 s or more (a repeat is quick), so: one long try inside the page's 30 s.
const fingrid = path => get(`${FINGRID}/${path}`, 27000, 1);
// Production and consumption every 3 minutes (solar every minute), UTC. NetImportExport and the like are not needed.
async function fingridSystem(from, to) {
  const j = await fingrid(`power-system-production?start=${iso(from)}&end=${iso(to)}`);
  if (!Array.isArray(j.Consumption) || !Array.isArray(j.HydroPower)) throw new Error('Fingrid production feed: unexpected reply');
  // quarter-hour start -> series name -> values. The feed can return more than was asked, so the caller picks its own times.
  const out = new Map();
  for (const [name, rows] of Object.entries(j)) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      if (!Number.isFinite(r.value)) continue;
      const q = Math.floor(Date.parse(r.startTime) / QUARTER) * QUARTER, e = out.get(q) || out.set(q, {}).get(q);
      (e[name] ||= []).push(r.value);
    }
  }
  return out;
}
// Border flows by quarter-hour. Timestamps are Finnish local time with no offset. On the night the clocks go back the feed
// has the repeated hour only once, and it is the summer-time one (checked on 26 October 2025): a stamp is read as the first
// of its two possible times, and the other hour has no figures. Returns Map(start -> { neighbour: MW into Finland }).
async function fingridFlows(from, to) {
  const ids = Object.values(BORDERS).map(([, id], i) => `configurationItems[${i}].variableId=${id}`).join('&');
  const j = await fingrid(`dataset?${ids}&start=${iso(from)}&end=${iso(to)}`);
  if (!Array.isArray(j)) throw new Error('Fingrid flow feed: unexpected reply');
  const out = new Map();
  for (const [z, [, id]] of Object.entries(BORDERS)) {
    const seen = {};
    for (const r of j.find(s => s.VariableId === id)?.Values || []) {
      const naive = Date.parse(r.Timestamp + 'Z'), fits = [naive - 3 * HOUR, naive - 2 * HOUR].filter(t => local(t) === r.Timestamp && t >= from && t <= to);
      const t = fits[Math.min(seen[r.Timestamp] || 0, fits.length - 1)];
      seen[r.Timestamp] = (seen[r.Timestamp] || 0) + 1;
      if (t === undefined || !Number.isFinite(r.Value)) continue;
      (out.get(t) || out.set(t, {}).get(t))[z] = -r.Value;
    }
  }
  return out;
}
// the map's fuel -> Fingrid's series. Solar is Fingrid's own estimate.
const SERIES = { Nuclear: ['NuclearPower'], Hydro: ['HydroPower'], Wind: ['WindPower'], Solar: ['SolarPower'],
  Other: ['CogenerationDistrictHeating', 'CogenerationIndustry', 'OtherProduction', 'PeakLoadPower'], Storage: ['BatteryDischargingPower'] };
const NEEDED = ['Consumption', 'NuclearPower', 'HydroPower', 'WindPower', 'CogenerationDistrictHeating', 'CogenerationIndustry'];

async function pastFigures(asked) {
  const last = Math.floor(asked / QUARTER) * QUARTER, from = last - 3 * HOUR, to = last + QUARTER;
  const more = extras(last);
  const [system, flows] = await Promise.all([fingridSystem(from, to), fingridFlows(from, to), imbalances(last)]);   // prices fetched alongside, to save time
  let t = last;
  // a quarter-hour counts when all four flows are there and all five of its 3-minute readings
  const complete = q => { const s = system.get(q), f = flows.get(q); return s && f && Object.keys(f).length === 4 && NEEDED.every(n => s[n]?.length >= 5) && q + QUARTER <= Date.now(); };
  while (t >= asked - 3 * HOUR && !complete(t)) t -= QUARTER;
  if (t < asked - 3 * HOUR) throw fail('Fingrid has no complete Finnish figures in the three hours before that time.');
  const s = system.get(t), into = rounded(flows.get(t)), gen = {};
  for (const [fuel, names] of Object.entries(SERIES)) {
    const v = Math.round(sum(names.map(n => (s[n] ? mean(s[n]) : 0))));
    if (v > 0) gen[fuel] = v;
  }
  const zone = { demand: Math.round(mean(s.Consumption)), gen, charge: 0 };
  const notes = [
    'Past figures are quarter-hour averages from the undocumented feeds behind Fingrid\'s website (no licence stated).',
    'Solar is Fingrid\'s estimate. Other is combined heat and power (district heating and industry) plus other and peak plant; thermal plants on the map share it by capacity. The feed shows battery discharge (Storage) but no charging.',
  ];
  const [imb, x] = await Promise.all([imbalances(t), more(t)]);
  return { ...reply(t, 'Fingrid (website feed); eSett; ENTSO-E Transparency Platform', zone, sum(Object.values(into)), into, imb, x, notes), partial: !imb || x.partial() };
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
      if (partial) entry.ttl = 60000;   // prices or station output failed: ask again in a minute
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
export function respond(t) {
  if (t == null) return live();
  const q = Math.floor(t / QUARTER) * QUARTER, recent = Date.now() - q < 3 * HOUR;
  const past = () => cached(q, recent ? 4 * 60000 : 6 * HOUR, () => pastFigures(q));
  if (Date.now() - t > 2 * QUARTER) return past();
  // as good as now: the live figures, if they are not newer than the time asked
  return live().then(r => (r.t <= t && t - r.t <= 3 * HOUR ? r : past()), past);
}
