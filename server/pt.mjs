// Portugal's live figures (docs/COUNTRY.md), served at /api/pt. One zone, _PT: mainland Portugal.
// Source: REN (Redes Energéticas Nacionais), the Portuguese transmission system operator, REN Data Hub, keyless.
//   Generation, consumption and storage  datahub.ren.pt/service/Electricity/ProductionBreakdown/1354 (the feed of the
//                                        Data Hub's own daily-balance chart), 15 minutes, about 20 to 40 minutes behind
//   Imports and exports                  datahub.ren.pt/service/Electricity/ImportBalance/1395, likewise
//   Day-ahead prices                     servicebus.ren.pt/datahubapi/electricity/ElectricityMarketPricesDaily (REN's
//                                        documented API), the Portuguese price of the Iberian market, published a day ahead
// Licence: REN states no open-data licence. The terms on www.ren.pt reserve its content and databases and require REN's
// permission to reuse them. Ask REN before publishing these figures.
// Imbalance prices are not shown: REN's market site reads them from a service that requires an API key.
// Both chart feeds hold past days, so past times work.

const CHART = 'https://datahub.ren.pt/service/Electricity/';
const PRICES = 'https://servicebus.ren.pt/datahubapi/electricity/ElectricityMarketPricesDaily';
const QH = 900000, H = 3600000;
// REN's series -> the map's fuels. "Consumption", "Consumption + Storage" and "Import Balance" are not generation.
const FUELS = { 'Hydro': 'Hydro', 'Wind': 'Wind', 'Solar': 'Solar', 'Natural Gas': 'Gas', 'Biomass': 'Biomass', 'Coal': 'Coal', 'Other Thermal': 'Other', 'Wave': 'Other', 'Battery Injection': 'Storage' };
const NEEDED = ['Consumption', 'Consumption + Storage', 'Hydro', 'Wind', 'Solar', 'Natural Gas'];

const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = v => Math.round(v);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

// ---------- days and clock times. REN's chart days are Portuguese days; hourly prices before October 2025 are Iberian
// market (Spanish) days.
const clockIn = zone => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const LISBON = clockIn('Europe/Lisbon'), MADRID = clockIn('Europe/Madrid');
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
      // the chart feeds say so with a 400, the documented API with a 404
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

// ---------- day-ahead prices, one Portuguese day at a time. A complete day is kept 6 hours, an incomplete one 15 minutes.
const priceDays = new Map();
function priceDay(day) {
  let e = priceDays.get(day);
  if (e && Date.now() - e.at < e.ttl) return e.p;
  e = { at: Date.now(), ttl: 15 * 60000 };
  const entry = e;
  e.p = request(`${PRICES}?culture=en-US&date=${day}`).then(j => {   // empty when not yet published
    const data = j.series.find(s => s.name === 'PT')?.data, labels = j.xAxis.categories;
    if (!data?.length) return [];
    const half = data.length / 2;
    let rows;
    if (data.length <= 50 && Number.isInteger(half) && labels[0] === '01:00' && data.slice(0, half).every((v, i) => v === data[half + i])) {
      // hourly days (before October 2025): REN lists the market day's hours twice over
      rows = data.slice(0, half).map((v, i) => [midnight(MADRID, day) + i * H, v]);
      entry.ttl = 6 * H;
    } else if (labels[0] === '00:00') {
      const start = midnight(LISBON, day);
      rows = data.map((v, i) => [start + i * QH, v]);
      if (rows.length >= (midnight(LISBON, nextDay(day)) - start) / QH) entry.ttl = 6 * H;
    } else throw new Error(`REN's day-ahead prices for ${day} are not laid out as expected`);
    return rows.filter(r => num(r[1]) !== null);
  }).catch(err => { if (priceDays.get(day) === entry) priceDays.delete(day); throw err; });
  priceDays.set(day, e);
  if (priceDays.size > 200) priceDays.delete(priceDays.keys().next().value);
  return e.p;
}
async function dayAhead(t, failed) {
  const got = await Promise.all(daysBetween(t - 50 * H, t + 26 * H).map(d => priceDay(d).catch(e => { failed.push(e.message); return []; })));
  const rows = new Map(got.flat());
  return [...rows].filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

async function build(asked) {
  const base = Math.floor(asked / QH) * QH, days = daysBetween(base - 3 * H, base);
  const [prodDays, flowDays] = await Promise.all([
    Promise.all(days.map(d => chartDay('ProductionBreakdown/1354', d, NEEDED))),
    Promise.all(days.map(d => chartDay('ImportBalance/1395', d, ['Imports', 'Exports']))),
  ]);
  const prod = new Map(prodDays.flatMap(m => [...m])), flows = new Map(flowDays.flatMap(m => [...m]));
  // a quarter-hour has data when consumption and every main series are filled and there is an import or an export figure
  const complete = k => {
    const p = prod.get(k), f = flows.get(k);
    return p && f && p.Consumption > 0 && NEEDED.every(n => p[n] !== null && p[n] !== undefined) && (num(f.Imports) !== null || num(f.Exports) !== null);
  };
  const t = [...prod.keys()].filter(k => k <= base && k >= base - 3 * H && complete(k)).sort((a, b) => b - a)[0];
  if (t === undefined) throw bad('no REN figures in the three hours before ' + iso(asked));

  const p = prod.get(t), f = flows.get(t), demand = round(p.Consumption), gen = {};
  for (const [series, fuel] of Object.entries(FUELS)) if (num(p[series]) !== null) gen[fuel] = (gen[fuel] || 0) + Math.max(0, p[series]);
  for (const fuel in gen) gen[fuel] = round(gen[fuel]);
  const charge = Math.max(0, round(p['Consumption + Storage'] - p.Consumption));
  // REN gives imports as positive figures and exports as negative ones, one of the two in each quarter-hour
  const netImport = round(Math.abs(f.Imports || 0) - Math.abs(f.Exports || 0));

  const failed = [], prices = await dayAhead(t, failed);
  const notes = [
    'Mainland Portugal only: the Azores and Madeira are separate island systems.',
    "Pumping and battery charging are REN's consumption with storage less its consumption.",
    'Spain is the only border; the flow is the net of REN\'s imports and exports.',
    'No imbalance prices: REN offers them only through a service that needs a key.',
  ];
  const gap = round(Object.values(gen).reduce((s, v) => s + v, 0) - charge - demand + netImport);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`REN's figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);

  const reply = {
    t, source: 'REN (Data Hub)',
    zones: { _PT: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders: [{ zone: '_PT', to: 'ES', mw: netImport, kind: 'metered' }],
    prices: prices.length ? { _PT: prices } : {},
    imbalances: {},
    units: {}, unitsAt: null,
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
