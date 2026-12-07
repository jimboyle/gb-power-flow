// Hungary's live figures (docs/COUNTRY.md), served at /api/hu. One zone, _HU.
// Sources:
//   MAVIR, the Hungarian transmission system operator: the spreadsheet exports behind the charts on its data publication
//   site (https://www.mavir.hu/rtdwweb/). No key. No licence or reuse terms are stated for the export. 15-minute means,
//   typically some minutes behind. Chart 20001: load, generation by fuel including solar behind the meter, and the net
//   import. Chart 5229: the physical flow on each border. Chart 22361: measured storage discharge and charging, filled
//   only up to the last midnight.
//   HUPX, the Hungarian Power Exchange: day-ahead prices, € per MWh, https://labs.hupx.hu/data/v1 (no key; no licence
//   stated for it). It holds only recent weeks.
//   No imbalance price was found in a keyless MAVIR export, so `imbalances` is empty.
//   ENTSO-E Transparency Platform (server/entsoe.mjs), where MAVIR publishes under EU Regulation 543/2013 (reuse allowed
//   with the source named): output per generating unit (16.1.A), about an hour behind. Needs the server's token.
// MAVIR allows 60 exports an hour from one address (its HTTP 429 says so: "meghaladta az óránként megengedett mértéket
// (60)"), and turns away quick bursts too. So requests go one at a time with a pause between them, at most LIMIT in any
// hour; today's sheets are kept 10 minutes and a finished day is fetched whole and kept, so that moving through past
// times costs few requests.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { EIC, series } from './entsoe.mjs';

const MAVIR = 'https://www.mavir.hu/rtdwweb/webuser/chart/';
const HUPX = 'https://labs.hupx.hu/data/v1/dam_aggregated_trading_data_15min';
const QH = 900000, H = 3600000, GAP = 8000, RETRY = 9000, QUIET = 300000;
const UA = { 'User-Agent': 'power-flow map' };
// chart 5229's physical-flow columns -> the map's neighbours. "UK" is MAVIR's code for Ukraine. Positive is into Hungary.
const BORDERS = { 'HU-AT': 'AT', 'HU-SK': 'SK', 'HU-RO': 'RO', 'HU-RS': 'RS', 'HU-HR': 'HR', 'HU-SI': 'SI', 'HU-UK': 'UA' };
// chart 20001's columns (MAVIR's Hungarian headings)
const COL = {
  load: 'Kiterjesztett teljes terhelés tény',                     // whole consumption, behind-the-meter solar included
  grid: 'Bruttó rendszerterhelés tény - üzemirányítási',          // gross system load: power plants plus net import
  plants: 'Hazai termelés (erőművi szumma)',                      // sum of power plants
  net: 'Import-export szaldó',
  small: 'SCTE PV termelés - tény',                               // producers' solar outside MAVIR's industrial figure
  home: 'HMKE PV termelés - tény',                                // household-scale solar, MAVIR's estimate
};
const FUELS = {   // the plant columns, all within `plants`
  Nuclear: ['Nukleáris erőművek'], Coal: ['Barnakőszén-lignit erőművek', 'Feketekőszén erőművek'], Gas: ['Gáz (fosszilis) erőművek'],
  Oil: ['Olaj (fosszilis) erőművek'], Wind: ['Szárazföldi szélerőművek'], Biomass: ['Biomassza erőművek', 'Szemétégető erőművek'],
  Hydro: ['Folyóvizes erőművek', 'Víztározós vízerőművek'], Other: ['Egyéb megújuló erőművek', 'Egyéb erőművek'], Solar: ['Ipari PV'],
};
const DISCHARGE = 'Energiatárolók - Mért tény kitárolás [MW]', CHARGE = 'Energiatárolók - Mért tény betárolás [MW]';

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const budapestDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Budapest' });
// the moment a Budapest calendar day starts (UTC+1 in winter, UTC+2 in summer)
function midnight(day) {
  const utc = Date.parse(day + 'T00:00:00Z');
  return [2 * H, H].map(o => utc - o).find(t => budapestDay(t) === day && budapestDay(t - 1) !== day) ?? utc - H;
}

// ---------- a MAVIR export is a one-sheet .xlsx: a zip with the cells as inline strings and numbers
function unzipEntry(buf, wanted) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a spreadsheet');
  for (let n = buf.readUInt16LE(e + 10), p = buf.readUInt32LE(e + 16); n; n--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), local = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + nl) === wanted) {
      const at = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(at, at + size);
      return (method ? zlib.inflateRawSync(data) : data).toString('utf8');
    }
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  throw new Error('no worksheet in the spreadsheet');
}
// -> Map: end of the quarter-hour (ms) -> { heading: number }. Empty cells are left out.
export function readSheet(buf) {
  const xml = unzipEntry(buf, 'xl/worksheets/sheet1.xml'), out = new Map();
  let head = null;
  for (const row of xml.matchAll(/<row [^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = {};
    for (const c of row[1].matchAll(/<c r="([A-Z]+)\d+"[^>]*?(?:\/>|>([\s\S]*?)<\/c>)/g)) cells[c[1]] = (c[2] || '').replace(/<[^>]+>/g, '');
    if (!head) { head = cells; continue; }
    // "2026.12.04 21:45:00 +0100" marks the END of the quarter-hour whose mean the row holds
    const m = /^(\d{4})\.(\d\d)\.(\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)$/.exec(cells.A || '');
    if (!m) continue;
    const v = {};
    for (const k in cells) if (k !== 'A' && cells[k] !== '' && head[k]) v[head[k].trim()] = Number(cells[k]);
    out.set(Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}${m[5]}:${m[6]}`), v);
  }
  return out;
}

// one MAVIR request at a time, GAP apart, and no more than LIMIT in any hour (MAVIR's cap is 60; the margin leaves room
// for anyone else on this address). A 429 means the hour's allowance is spent: MAVIR is left alone until the oldest
// request of the hour is an hour old. Any other refusal is retried once, then left alone for five minutes.
const LIMIT = 50, sent = [];
let queue = Promise.resolve(), lastCall = 0, quietUntil = 0;
function request(chart, from, to) {
  const url = `${MAVIR}${chart}/export?exportType=xlsx&fromTime=${from}&toTime=${to}&periodType=min&period=15`;
  const run = async () => {
    for (let i = 0; ; i++) {
      if (Date.now() < quietUntil) throw new Error(`MAVIR is refusing requests; chart ${chart} not asked`);
      while (sent.length && Date.now() - sent[0] > H) sent.shift();
      if (sent.length >= LIMIT) throw new Error(`MAVIR's hourly allowance is used up; chart ${chart} not asked`);
      await nap(Math.max(0, lastCall + GAP - Date.now()));
      sent.push(Date.now());
      try {
        const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
        if (r.status === 429) { quietUntil = (sent[0] ?? Date.now()) + H; throw Object.assign(new Error('HTTP 429 (hourly limit)'), { final: true }); }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return readSheet(Buffer.from(await r.arrayBuffer()));
      } catch (e) {
        if (i || e.final) { if (!e.final) quietUntil = Date.now() + QUIET; throw new Error(`${e.message} from MAVIR chart ${chart}`); }
        await nap(RETRY);
      } finally { lastCall = Date.now(); }
    }
  };
  const p = queue.then(run);
  queue = p.catch(() => {});
  return p;
}

// A chart's rows covering the quarter-hours that end in (from, to]. Once a Budapest day is over, it is fetched whole (with
// the three hours before it) and kept 6 hours; the current day is asked for as needed and kept 10 minutes.
const sheets = new Map();
function mavir(chart, from, to, now) {
  const day = budapestDay(to - 1), start = midnight(day), next = midnight(budapestDay(start + 36 * H));
  const over = next + H <= now;
  if (over) { from = start - 3 * H; to = next; }
  for (const [k, e] of sheets) if (now - e.at >= e.ttl) sheets.delete(k);
  const key = [chart, from, to].join();
  let e = sheets.get(key);
  if (!e) {
    e = { at: now, ttl: over ? 6 * H : 10 * 60000, p: request(chart, from, to) };
    e.p.catch(() => sheets.delete(key));
    sheets.set(key, e);
  }
  return e.p;
}

// HUPX day-ahead for a run of delivery days; published once a day, so a reply is kept 30 minutes
const priceCache = new Map();
async function dayAhead(t) {
  const url = `${HUPX}?filter=DeliveryDay__gte__${budapestDay(t - 53 * H)},DeliveryDay__lte__${budapestDay(t + 26 * H)}&limit=600`;
  for (const [k, e] of priceCache) if (Date.now() - e.at > H / 2) priceCache.delete(k);
  let e = priceCache.get(url);
  if (!e) {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`HTTP ${r.status} from HUPX`);
    const j = await r.json();
    if (!Array.isArray(j.data)) throw new Error('unexpected reply from HUPX');
    // ProductQH counts quarter-hours from Budapest midnight: 96 a day, 92 or 100 when the clocks change
    e = { at: Date.now(), rows: j.data.filter(d => num(d.Price) !== null).map(d => [midnight(d.DeliveryDay.slice(0, 10)) + (d.ProductQH - 1) * QH, d.Price]) };
    priceCache.set(url, e);
  }
  return [...e.rows].sort((a, b) => a[0] - b[0]);
}

// ---------- output per generating unit (ENTSO-E 16.1.A). Read through series() rather than the client's units(), which
// mixes a pumped set's consumption into its output. A station is given only when every unit of it has a figure.
let geo = null;
async function metered(t) {
  geo ||= JSON.parse(fs.readFileSync(new URL('../data/geo-hu.json', import.meta.url), 'utf8'));
  const DAY = 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const days = new Set([Math.floor((t - 3 * H) / DAY) * DAY, Math.floor(t / DAY) * DAY]);
  const docs = await Promise.all([...days].map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._HU}&periodStart=${stamp(d)}&periodEnd=${stamp(d + DAY)}`, d + 6 * DAY < Date.now() ? 6 * H : H / 2)));
  const got = new Map();   // unit -> its latest [time, MW] in the three hours up to t
  for (const s of docs.flat()) {
    if (!s.unit || (!s.in && s.out)) continue;
    for (const [at, v] of s.points) if (at <= t && at >= t - 3 * H && !(got.get(s.unit)?.[0] > at)) got.set(s.unit, [at, v]);
  }
  if (!got.size) return { units: {}, unitsAt: null };
  const newest = Math.max(...[...got.values()].map(p => p[0])), stations = new Map(), units = {};
  // a station's units: those geo.entsoe lists for it, otherwise the one that has the station's own code
  for (const [unit, id] of Object.entries(geo.entsoe || {})) (stations.get(id) || stations.set(id, []).get(id)).push(unit);
  for (const u of geo.units) if (!stations.has(u[0])) stations.set(u[0], [u[0]]);
  for (const [id, list] of stations) if (list.every(u => got.get(u)?.[0] > newest - H)) units[id] = Math.round(list.reduce((a, u) => a + got.get(u)[1], 0) * 10) / 10;
  return Object.keys(units).length ? { units, unitsAt: newest } : { units: {}, unitsAt: null };
}

async function build(asked, now) {
  const failed = [], base = Math.floor(asked / QH) * QH;
  // only quarter-hours that ended at least 2 minutes ago: MAVIR shows a running mean for the one still in progress
  const to = Math.min(base + QH, Math.floor((now - 120000) / QH) * QH), from = base - 3 * H;
  if (to <= from) throw bad('no data yet for ' + iso(asked));
  const pricesP = dayAhead(base).catch(e => { failed.push(e.message); return []; });
  // MAVIR's requests are paced, so ENTSO-E's are started now: metered(t) below then finds them already fetched
  metered(base).catch(() => {});
  const mix = await mavir(20001, from, to, now);
  const flows = await mavir(5229, from, to, now);
  const fuelCols = Object.values(FUELS).flat();
  const usable = [...mix.keys()].filter(end => end > from && end <= to).sort((a, b) => b - a).filter(end => {
    const m = mix.get(end), f = flows.get(end);
    return f && Object.keys(BORDERS).every(c => num(f[c]) !== null) && [COL.plants, COL.grid, COL.net, ...fuelCols].every(c => num(m[c]) !== null);
  });
  const whole = end => [COL.load, COL.small, COL.home].every(c => num(mix.get(end)[c]) !== null);
  // before MAVIR estimated solar behind the meter there is no whole-consumption column; the gross system load stands in
  const end = usable.find(whole) ?? usable[0];
  if (end === undefined) throw bad('no MAVIR load, generation and border flows in the three hours before ' + iso(asked));
  const t = end - QH, m = mix.get(end), full = whole(end);

  // storage is published a day at a time, so it is only asked for before today
  let storage = null;
  const dayOver = end <= midnight(budapestDay(now));
  if (dayOver) {
    const s = await mavir(22361, from, to, now).then(x => x.get(end), e => { failed.push(e.message); return null; });
    if (s && num(s[CHARGE]) !== null && num(s[DISCHARGE]) !== null) storage = s;
  }

  const gen = {};
  for (const [fuel, cols] of Object.entries(FUELS)) gen[fuel] = cols.reduce((a, c) => a + m[c], 0);
  // the plant sum holds storage discharge but has no column for it: what the listed fuels leave over
  const left = m[COL.plants] - Object.values(gen).reduce((a, v) => a + v, 0);
  gen.Storage = left;
  if (full) gen.Solar += m[COL.small] + m[COL.home];
  for (const f in gen) gen[f] = Math.max(0, Math.round(gen[f]));   // small negatives are stations drawing their own supply
  const charge = storage ? Math.max(0, Math.round(-storage[CHARGE])) : 0;
  const demand = Math.round(full ? m[COL.load] : m[COL.grid]) - charge;   // MAVIR's load includes what storage takes

  const borders = Object.entries(BORDERS).map(([col, c]) => ({ zone: '_HU', to: c, mw: Math.round(flows.get(end)[col]), kind: 'metered' }));
  const netImport = borders.reduce((s, b) => s + b.mw, 0);
  const prices = (await pricesP).filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  const station = await metered(t).catch(e => { failed.push(e.message); return { units: {}, unitsAt: null }; });

  const notes = [];
  notes.push(full
    ? `Solar includes ${Math.round(m[COL.home])} MW from household panels (MAVIR's estimate) and ${Math.round(m[COL.small])} MW from other producers outside its industrial figure; demand includes both.`
    : 'MAVIR gives no figure for solar behind the meter at this time, so neither solar nor demand includes it.');
  notes.push('Storage output is MAVIR\'s power-plant total less its listed fuels: it publishes no storage column there.');
  notes.push(storage ? 'Storage charging is MAVIR\'s measured figure and is taken out of its load to give demand.'
    : `${dayOver ? 'MAVIR gives no measured storage charging for this time' : 'MAVIR publishes storage charging only after the day ends'}, so none is shown and demand includes it.`);
  const gap = Math.round(Object.values(gen).reduce((s, v) => s + v, 0) - charge - demand + netImport);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand), the difference between MAVIR's load and border publications.`);
  if (!prices.length) notes.push('No day-ahead price from HUPX for this time (its open feed holds only recent weeks, or the request failed).');
  notes.push('No imbalance price: none found in MAVIR\'s open exports.');

  const reply = {
    t, source: 'MAVIR, HUPX; station output: ENTSO-E Transparency Platform',
    zones: { _HU: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _HU: prices } : {},
    imbalances: {},
    ...station,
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
    e.p = build(live ? now : t, now).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('hu:', [...new Set(partial)].join('; ')); drop(); }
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
