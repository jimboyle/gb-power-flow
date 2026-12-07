// Portugal's live figures (docs/COUNTRY.md), served at /api/pt. One zone, _PT: mainland Portugal.
// Sources:
//   Generation, consumption and storage  REN (Redes Energéticas Nacionais), the transmission system operator, REN Data Hub,
//                                        keyless: datahub.ren.pt/service/Electricity/ProductionBreakdown/1354 (the feed of
//                                        the Data Hub's own daily-balance chart), 15 minutes, about 20 to 40 minutes behind.
//                                        REN states no open-data licence: the terms on www.ren.pt reserve its content and
//                                        databases and require REN's permission to reuse them. ASK REN BEFORE PUBLISHING.
//                                        Kept for now because REN's same figures on ENTSO-E are hourly and were 110 to 125
//                                        minutes behind (December 2026), well over an hour worse.
//   Border flow with Spain               ENTSO-E Transparency Platform, 12.1.G physical flows (server/entsoe.mjs)
//   Day-ahead prices                     ENTSO-E, 12.1.D: the Portuguese price of the Iberian market
//   Output per station                   ENTSO-E, 16.1.A (below)
// ENTSO-E's data are REN's and the market's own publications; its terms allow reuse with the source named.
// Imbalance prices are not shown.
// REN's chart feed holds past days, so past times work.
import fs from 'node:fs';
import { hasToken, EIC, series, latest, flow, dayAhead as entsoePrices } from './entsoe.mjs';

const CHART = 'https://datahub.ren.pt/service/Electricity/';
const QH = 900000, H = 3600000;
// REN's series -> the map's fuels. "Consumption", "Consumption + Storage" and "Import Balance" are not generation.
const FUELS = { 'Hydro': 'Hydro', 'Wind': 'Wind', 'Solar': 'Solar', 'Natural Gas': 'Gas', 'Biomass': 'Biomass', 'Coal': 'Coal', 'Other Thermal': 'Other', 'Wave': 'Other', 'Battery Injection': 'Storage' };
const NEEDED = ['Consumption', 'Consumption + Storage', 'Hydro', 'Wind', 'Solar', 'Natural Gas'];

const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = v => Math.round(v);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

// ---------- days and clock times. REN's chart days are Portuguese days.
const clockIn = zone => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const LISBON = clockIn('Europe/Lisbon');
const dayOf = (fmt, ms) => fmt.format(new Date(ms)).slice(0, 10);
function midnight(fmt, day) {   // the moment a local day starts
  const utc = Date.parse(day + 'T00:00:00Z'), probe = utc - 2 * H;
  return utc - (Date.parse(fmt.format(new Date(probe)).replace(' ', 'T') + 'Z') - probe);
}
const nextDay = day => new Date(Date.parse(day + 'T12:00:00Z') + 24 * H).toISOString().slice(0, 10);
function daysBetween(from, to) {
  const out = []; for (let d = dayOf(LISBON, from); d <= dayOf(LISBON, to); d = nextDay(d)) out.push(d);
  return out;
}
const ticks = day => String(BigInt(Date.parse(day + 'T00:00:00Z')) * 10000n + 621355968000000000n);   // .NET ticks

const EMPTY = { series: [], xAxis: { categories: [] } };
async function request(url, options = {}) {   // one retry. REN's "no data for this date" replies are an empty day
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...options, headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      // the chart feed says so with a 400 or a 404
      if (!r.ok) {
        if ((r.status === 400 || r.status === 404) && /no data/i.test(await r.text())) return EMPTY;
        throw new Error('HTTP ' + r.status);
      }
      const j = await r.json();
      if (!Array.isArray(j?.series) || !Array.isArray(j?.xAxis?.categories)) throw new Error('unexpected reply');
      return j;
    } catch (e) { if (i) throw new Error(`${e.message} from ${url.split('?')[0]}`); await nap(1000); }
  }
}

// One day of a chart feed as a Map: start of quarter-hour -> { series name: value }
async function chartDay(feed, day, needed) {
  const j = await request(`${CHART}${feed}?culture=en-GB&dayToSearchString=${ticks(day)}&useGasDate=false`, { method: 'POST', body: '' });
  const start = midnight(LISBON, day), n = Math.round((midnight(LISBON, nextDay(day)) - start) / QH), out = new Map();
  if (!j.series.some(s => s.data?.length)) return out;   // a day with nothing yet
  const missing = needed.filter(name => !j.series.some(s => s.name === name));
  if (missing.length) throw new Error(`REN's ${feed} has no series ${missing.join(', ')}`);
  for (let i = 0; i < n; i++) {
    const row = {};
    for (const s of j.series) if (i < (s.data?.length || 0)) row[s.name] = num(s.data[i]);
    if (!Object.keys(row).length) continue;
    // guards the time basis: the label of slot i must be the Portuguese clock time i quarter-hours into the day
    if (j.xAxis.categories[i] !== LISBON.format(new Date(start + i * QH)).slice(11)) throw new Error(`REN's ${feed} times for ${day} are not as expected`);
    out.set(start + i * QH, row);
  }
  return out;
}

// ---------- from ENTSO-E: the flow with Spain (+ into Portugal) and the day-ahead price
async function spanishFlow(base, failed) {
  const from = base - 3 * H, to = base + QH;
  try {
    const [into, out] = await Promise.all([flow(EIC._ES, EIC._PT, from, to), flow(EIC._PT, EIC._ES, from, to)]);
    const back = new Map(out), rows = into.filter(r => back.has(r[0])).map(r => [r[0], r[1] - back.get(r[0])]);
    // 15-minute figures now, hourly in earlier years: a value stands for one period of the series' own length
    const step = rows.length > 1 ? Math.min(...rows.slice(1).map((r, i) => r[0] - rows[i][0])) : H;
    return k => { const p = latest(rows, k); return p && k - p[0] < step ? p[1] : null; };
  } catch (e) { failed.push(e.message); return () => null; }
}
async function dayAhead(t, failed) {
  // wide enough for any moment up to three hours before the one given
  try { return await entsoePrices(EIC._PT, t - 53 * H, t + 26 * H); }
  catch (e) { failed.push(e.message); return []; }
}

// ---------- output per station: ENTSO-E Transparency Platform, 16.1.A (REN's own publication; reuse allowed with the source
// named), generating units of 100 MW or more, published two to four days after the event, so only past moments have it. geo.a73
// (scripts/build_pt.mjs) names the station for a unit whose EIC code is not itself a station's id. Not entsoe.units():
// that adds a pumped-storage unit's consumption series to its output.
let places = null;
async function stationOutput(t, failed) {
  const none = { units: {}, unitsAt: null };
  if (!hasToken() || Date.now() - t < 6 * H) return none;
  places ||= (g => ({ ids: new Set(g.units.map(u => u[0])), a73: g.a73 || {} }))(JSON.parse(fs.readFileSync(new URL('../data/geo-pt.json', import.meta.url), 'utf8')));
  const day = Math.floor(t / (24 * H)) * 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const got = series(`documentType=A73&processType=A16&in_Domain=${EIC._PT}&periodStart=${stamp(day)}&periodEnd=${stamp(day + 24 * H)}`, Date.now() - t > 6 * 24 * H ? 6 * H : H);
  let timer, all;
  try {   // a slow reply is left to finish behind: the client keeps it for the next request
    all = await Promise.race([got, new Promise((_, no) => { timer = setTimeout(no, 15000, new Error('ENTSO-E unit output is slow')); })]);
  } catch (e) { failed.push(e.message); got.catch(() => {}); return none; } finally { clearTimeout(timer); }
  const units = {};
  let unitsAt = null;
  for (const s of all) {
    const id = places.a73[s.unit] || s.unit, p = s.in && places.ids.has(id) ? latest(s.points, t) : null;   // no "in" side: consumption
    if (!p || t - p[0] >= s.step) continue;
    units[id] = (units[id] || 0) + Math.max(0, p[1]);
    unitsAt = unitsAt === null ? p[0] : Math.min(unitsAt, p[0]);
  }
  for (const id in units) units[id] = Math.round(units[id]);
  return { units, unitsAt };
}

async function build(asked) {
  stationOutput(asked, []);   // started now, so that a slow ENTSO-E is not waited for twice over
  const base = Math.floor(asked / QH) * QH, days = daysBetween(base - 3 * H, base);
  const failed = [], priced = dayAhead(base, failed);
  const [prodDays, flowAt] = await Promise.all([
    Promise.all(days.map(d => chartDay('ProductionBreakdown/1354', d, NEEDED))),
    spanishFlow(base, failed),
  ]);
  const prod = new Map(prodDays.flatMap(m => [...m]));
  // a quarter-hour has data when consumption and every main series are filled
  const complete = k => { const p = prod.get(k); return p.Consumption > 0 && NEEDED.every(n => p[n] !== null && p[n] !== undefined); };
  const times = [...prod.keys()].filter(k => k <= base && k >= base - 3 * H && complete(k)).sort((a, b) => b - a);
  // the newest with a flow as well; with no flow at all, the newest REN has
  const t = times.find(k => flowAt(k) !== null) ?? times[0];
  if (t === undefined) throw bad('no REN figures in the three hours before ' + iso(asked));

  const p = prod.get(t), demand = round(p.Consumption), gen = {};
  for (const [series, fuel] of Object.entries(FUELS)) if (num(p[series]) !== null) gen[fuel] = (gen[fuel] || 0) + Math.max(0, p[series]);
  for (const fuel in gen) gen[fuel] = round(gen[fuel]);
  const charge = Math.max(0, round(p['Consumption + Storage'] - p.Consumption));
  const netImport = flowAt(t) === null ? null : round(flowAt(t)) + 0;

  const [spot, stations] = await Promise.all([priced, stationOutput(t, failed)]);
  const prices = spot.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  const notes = [
    'Mainland Portugal only: the Azores and Madeira are separate island systems.',
    "Pumping and battery charging are REN's consumption with storage less its consumption.",
    "Spain is the only border; the flow is the net of the two directions on ENTSO-E.",
    'No imbalance prices.',
  ];
  if (netImport === null) notes.push('ENTSO-E has no flow with Spain for this time, or could not be read.');
  else {
    const gap = round(Object.values(gen).reduce((s, v) => s + v, 0) - charge - demand + netImport);
    if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);
  }
  if (Object.keys(stations.units).length) notes.push('Output per station is metered for units of 100 MW or more (ENTSO-E); smaller ones share what is left by capacity.');

  const reply = {
    t, source: 'REN (Data Hub), ENTSO-E Transparency Platform',
    zones: { _PT: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders: netImport === null ? [] : [{ zone: '_PT', to: 'ES', mw: netImport, kind: 'metered' }],
    prices: prices.length ? { _PT: prices } : {},
    imbalances: {},
    ...stations,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('pt:', [...new Set(partial)].join('; ')); drop(); }
      if (live) lastLive = reply;
      return reply;
    }, err => { drop(); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 3 * H) return e.p;
  // refreshing the live figures: after 4 s, or if it fails, answer with the last good ones
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
