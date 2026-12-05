// The Netherlands' live figures (docs/COUNTRY.md), served at /api/nl. One zone, _NL.
//
// Load and generation: Nationaal Energie Dashboard (NED, https://ned.nl; run with TenneT, Gasunie and the grid
// operators). NED's API needs a key. These are the static JSON files behind the charts on its public data portal, which
// answer without one. They are not a documented interface. Licence: NED's general terms (ned.nl/nl/algemene-voorwaarden,
// 31-08-2026) give free use with NED's logo and a link, and forbid passing its data on to third parties without NED's
// permission. ASK NED BEFORE PUBLISHING. NED says its figures are estimates.
// The files hold hourly figures for the current day only, and are rewritten about once an hour. So past times work only
// for hours still in those files, or seen since this server started (kept 48 hours).
// Day-ahead prices: RTE's eCO2mix market feed (perimeter NL); no licence stated for it.
// Not available without a key: cross-border flows from a Dutch source (the neighbours' meters and Elexon's BritNed figure
// are used by the map), imbalance prices and output per station (TenneT, ENTSO-E).

const NED = 'https://ned.nl/sites/default/files/dataset_chart_jsons/';
const RTE_MARKET = 'https://eco2mix.rte-france.com/curves/getDonneesMarche';
const QH = 900000, H = 3600000, MIN = 60000;
// NED's chart files -> the map's fuels. NED's total mix is the sum of these ten; "wkk" (combined heat and power) is
// listed apart from "aardgas" (gas-fired power stations) and is taken to be gas. "wind" is wind on land.
const GEN = {
  aardgas: 'Gas', wkk: 'Gas', steenkool: 'Coal', kernenergie: 'Nuclear', biomassa: 'Biomass', afval: 'Biomass', overig: 'Other',
  zeewind: 'Wind', wind: 'Wind', zon: 'Solar',
};
const LOAD = 'elektriciteitsverbruik', MIX = 'electriciteitsmix';
const NEEDED = [...Object.keys(GEN), LOAD];

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const num = v => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

async function getText(url) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (i) throw new Error(`${e.message} from ${url.split('?')[0]}`); await nap(1000); }
  }
}

// ---------- NED. `hours`: hour start -> { file name: { mw, part, co2 } }, filled from every fetch and kept 48 hours
const hours = new Map();
let nedFetch = null;   // { p, due }
async function readNed() {
  const names = [...NEEDED, MIX];
  const got = await Promise.allSettled(names.map(async name => {
    const rows = JSON.parse(await getText(`${NED}${name}-afgelopen-dag.json`));
    if (!Array.isArray(rows)) throw new Error('unexpected reply from NED, ' + name);
    return rows;
  }));
  const failed = [];
  got.forEach((g, i) => {
    if (g.status === 'rejected') { failed.push(g.reason.message); return; }
    for (const r of g.value) {
      if (r.classification !== 'Current' || r.granularity !== 'Hour') continue;   // forecasts are not measurements
      const t = Date.parse(String(r['validfrom (UTC)']).replace(' ', 'T') + 'Z');
      const kw = num(r['capacity (kW)']), kwh = num(r['volume (kWh)']), ef = num(r['emissionfactor (kg CO2/kWh)']);
      if (!Number.isFinite(t) || kw === null || t > Date.now()) continue;
      // "capacity" is the mean power over the part of the hour NED has; "volume" is the energy of that part
      const row = hours.get(t) || hours.set(t, {}).get(t);
      row[names[i]] = { mw: kw / 1000, part: kw > 0 && kwh !== null ? Math.min(1, kwh / kw) : 1, co2: ef === null ? null : ef * 1000 };
    }
  });
  for (const t of hours.keys()) if (Date.now() - t > 48 * H) hours.delete(t);
  return failed;
}
// The files change about once an hour, a minute or two past it: read again from four minutes past the next hour, or after
// ten minutes if the last read lacked the hour just ended, or after one minute if it failed
function ned() {
  if (nedFetch && Date.now() < nedFetch.due) return nedFetch.p;
  const at = Date.now(), entry = { due: Infinity };
  entry.p = readNed().then(failed => {
    const nextHour = Math.floor((at - 4 * MIN) / H) * H + H + 4 * MIN;
    const fresh = complete(Math.floor(at / H) * H - H) !== undefined;
    entry.due = failed.length ? Date.now() + MIN : Math.min(nextHour, fresh ? Infinity : at + 10 * MIN);
    return failed;
  });
  nedFetch = entry;
  return entry.p;
}
// The latest hour with load and every fuel, no earlier than `from` and no later than `to`
const complete = (from, to = Infinity) => [...hours.keys()].sort((a, b) => b - a).find(t => t >= from && t <= to && NEEDED.every(n => hours.get(t)[n]));

// ---------- day-ahead prices: 15-minute periods from Amsterdam midnight (the same clock as Paris)
const amsDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
function midnight(day) {
  const w = Date.parse(day + 'T00:00:00Z');
  const offset = t => Date.parse(new Date(t).toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).replace(' ', 'T') + 'Z') - t;
  return w - offset(w - offset(w));
}
const priceDays = new Map();   // day -> { at, p }
function priceDay(day) {
  const e = priceDays.get(day);
  if (e && Date.now() < e.until) return e.p;
  const entry = { until: Infinity };
  const fr = `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
  entry.p = getText(`${RTE_MARKET}?dateDeb=${fr}&dateFin=${fr}&mode=NORM`).then(x => {
    const m = new RegExp(`<donneesMarche date='${day}'>[\\s\\S]*?perimetre='NL'[^>]*>([\\s\\S]*?)</type>`).exec(x), out = [];
    const t0 = midnight(day);
    for (const v of m ? m[1].matchAll(/periode='(\d+)'>([^<]*)</g) : []) if (num(v[2].trim()) !== null) out.push([t0 + QH * +v[1], Number(v[2])]);
    // a day two days past will not change; others, and days not yet published, are asked again after 20 minutes
    entry.until = out.length && day < amsDay(Date.now() - 48 * H) ? Infinity : Date.now() + 20 * MIN;
    return out;
  }, err => { priceDays.delete(day); throw err; });
  priceDays.set(day, entry);
  return entry.p;
}
async function dayAhead(t, failed) {
  const days = new Set(); for (let x = t - 50 * H; x < t + 26 * H; x += 12 * H) days.add(amsDay(x)); days.add(amsDay(t + 26 * H));
  const got = await Promise.all([...days].map(d => priceDay(d).catch(e => { failed.push(e.message); return []; })));
  return got.flat().filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

async function build(asked) {
  const failed = await ned();
  const hour = complete(Math.floor(asked / H) * H - 3 * H, asked);
  const t = hour ?? Math.floor(asked / QH) * QH;
  const priceFailed = [], prices = await dayAhead(t, priceFailed);
  if (hour === undefined && !prices.some(r => r[0] <= t && t - r[0] < H)) throw bad(`no Dutch figures in the three hours before ${iso(asked)}${failed.length || priceFailed.length ? ': ' + [...failed, ...priceFailed][0] : ''}`);

  const notes = [];
  let demand = null, gen = null, co2 = null;
  if (hour !== undefined) {
    const row = hours.get(hour);
    demand = Math.round(row[LOAD].mw);
    gen = {};
    for (const [name, fuel] of Object.entries(GEN)) gen[fuel] = (gen[fuel] || 0) + Math.max(0, row[name].mw);
    for (const f in gen) gen[f] = Math.round(gen[f]);
    co2 = row[MIX]?.co2 != null ? Math.round(row[MIX].co2) : null;
    const gap = Object.values(gen).reduce((s, v) => s + v, 0) - demand;
    notes.push('Load and generation are hourly means from the Nationaal Energie Dashboard (ned.nl), which describes its figures as estimates. Gas includes its combined-heat-and-power category; Biomass includes waste.');
    notes.push(`These figures do not balance on their own: generation less load is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of load). No Dutch source of cross-border flows answers without a key, so that is net export together with grid losses, battery charging and error in the estimates. The flows shown are the neighbours' meters, and Elexon's for BritNed.`);
    const partial = NEEDED.filter(n => row[n].part < 0.99);
    if (partial.length) notes.push(`NED had only part of this hour for ${partial.map(n => (n === LOAD ? 'load' : GEN[n].toLowerCase() + (n === 'wind' ? ' on land' : ''))).join(', ')}: the figure is the mean of that part.`);
  } else {
    notes.push(`No Dutch load or generation for this time: ${failed.length ? "NED's chart files could not all be read." : "NED's files that answer without a key hold only the current day's hours."} Borders and day-ahead prices are still shown.`);
  }

  const reply = {
    t, source: 'NED (ned.nl), RTE',
    zones: { _NL: { demand, gen, charge: 0 } },
    national: { demand, gen, netImport: null, co2 },
    borders: [],
    prices: prices.length ? { _NL: prices } : {},
    imbalances: {},
    units: {}, unitsAt: null,
    notes,
  };
  // a reply is not kept if a request behind what it lacks failed
  return { reply, partial: [...(hour === undefined || hour < Math.floor(asked / H) * H - H ? failed : []), ...priceFailed] };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with a failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * MIN, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('nl:', [...new Set(partial)].join('; ')); drop(); }
      if (live && reply.zones._NL.gen) lastLive = reply;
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
