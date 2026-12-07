// Romania's live figures (docs/COUNTRY.md), served at /api/ro. One zone, _RO.
// Sources, all keyless:
//   Transelectrica (the transmission system operator), www.transelectrica.ro
//     /sen-filter            live snapshot behind its grid map: consumption, output by fuel, storage, every tie line.
//                            Seconds old. No history.
//     SEN graph export       the same totals about every 10 minutes, for any past time: consumption, output by fuel and
//                            the net exchange, but no tie lines and no storage column. About 10 minutes behind.
//   Transelectrica DAMAS, newmarkets.transelectrica.ro: scheduled exchanges per border, estimated imbalance prices (lei)
//   OPCOM (the market operator), www.opcom.ro: day-ahead prices (euro), published the day before
//   BNR (National Bank of Romania), curs.bnr.ro: reference rates, to turn imbalance prices into euro
//   ENTSO-E Transparency Platform (server/entsoe.mjs), where Transelectrica publishes under EU Regulation 543/2013 (reuse
//     allowed with the source named): output per generating unit (16.1.A), three to four days late. Needs the token.
// Licences: none found for the Transelectrica, DAMAS, OPCOM or BNR figures; their terms of use have not been verified.
// Each is credited here.

import fs from 'node:fs';
import { EIC, series } from './entsoe.mjs';

const SEN = 'https://www.transelectrica.ro/sen-filter';
const GRAPH = 'https://www.transelectrica.ro/widget/web/tel/sen-grafic';
const DAMAS = 'https://newmarkets.transelectrica.ro/usy-durom-publicreportg01/00121002500000000000000000000100/publicReport/';
const OPCOM = 'https://www.opcom.ro/rapoarte-pzu-raportPIP-export-xml/';
const BNR = 'https://curs.bnr.ro/';
const QH = 900000, H = 3600000;

// sen-filter's tie-line keys by neighbour, as grouped by Transelectrica's own grid map. Positive is into Romania.
const TIES = {
  HU: ['SAND', 'BEKE1', 'BEKE2'], BG: ['VARN', 'DOBR', 'KOZL1', 'KOZL2', 'BALT', 'UCRS'],
  RS: ['DJER', 'PANCEVO21', 'PANCEVO22', 'KUSJ', 'SIP_', 'KIKI'], MD: ['VULC', 'COSE', 'UNGE', 'CIOA', 'GOTE'], UA: ['MUKA', 'Cod1'],
};
// fuel name on the map, sen-filter key; the order is also that of the graph export's columns 5 to 11.
// "Hidrocarburi" (gas and oil together) is counted as Gas.
const FUELS = [['Coal', 'CARB'], ['Gas', 'GAZE'], ['Hydro', 'APE'], ['Nuclear', 'NUCL'], ['Wind', 'EOLIAN'], ['Solar', 'FOTO'], ['Biomass', 'BMASA']];

const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString();
const round = v => Math.round(v);
const nap = ms => new Promise(r => setTimeout(r, ms));
const floorQ = ms => Math.floor(ms / QH) * QH;

// wall-clock time in a zone <-> milliseconds since the epoch
const wall = (ms, zone) => new Date(ms).toLocaleString('sv-SE', { timeZone: zone });   // "2026-12-04 22:07:44"
const offset = (ms, zone) => Date.parse(wall(ms, zone).replace(' ', 'T') + 'Z') - Math.floor(ms / 1000) * 1000;
const fromWall = (zone, y, m, d, h = 0, mi = 0, s = 0) => { const g = Date.UTC(y, m - 1, d, h, mi, s); return g - offset(g - offset(g, zone), zone); };
const RO = 'Europe/Bucharest', CET = 'Europe/Paris';

async function get(url, as = 'json', tries = 2, timeout = 8000) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(timeout) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return as === 'json' ? await r.json() : await r.text();
    } catch (e) { if (i >= tries) throw new Error(`${e.message} from ${url.split('?')[0]}`); await nap(500); }
  }
}
const optional = (p, failed, empty) => p.catch(e => { failed.push(e.message); return empty; });

// ---------- the live snapshot: an array of one-key objects
async function snapshot() {
  const list = await get(SEN + '?_=' + Date.now());
  const v = Object.assign({}, ...list), m = String(v.row1_HARTASEN_DATA).match(/^(\d\d)\/(\d+)\/(\d+) (\d+):(\d+):(\d+)/);   // yy/m/d, Romanian time
  if (!m) throw new Error('no time in sen-filter');
  const num = k => { const x = v[k] === undefined || v[k] === '' ? NaN : Number(v[k]); return Number.isFinite(x) ? x : null; };
  const at = fromWall(RO, 2000 + +m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
  const demand = num('CONS'), sold = num('SOLD'), fuels = FUELS.map(f => num(f[1]));
  if (!(demand > 0) || sold === null || fuels.some(x => x === null)) throw new Error('sen-filter is missing totals');
  const ties = {};
  for (const [to, keys] of Object.entries(TIES)) { const have = keys.map(num).filter(x => x !== null); if (!have.length) throw new Error('sen-filter has no tie lines to ' + to); ties[to] = have.reduce((s, x) => s + x, 0); }
  return { at, demand, sold, fuels, storage: num('ISPOZ'), ties };
}

// ---------- the graph export, for past times: "dd-mm-yyyy hh:mm:ss;Consum;hourly mean;Productie;Sold;Carbune;...;Biomasa;|..."
async function history(from, to) {
  const q = new URLSearchParams({ p_p_id: 'SENGrafic_WAR_SENGraficportlet', p_p_lifecycle: '2', p_p_state: 'maximized', p_p_mode: 'view', p_p_cacheability: 'cacheLevelPage' });
  for (const [k, ms] of [['start', from], ['end', to]]) {
    const [y, m, d, h, mi] = wall(ms, RO).split(/\D/).map(Number);
    for (const [n, x] of Object.entries({ day: d, month: m, year: y, Hour: h, Minute: mi })) q.set(`_SENGrafic_WAR_SENGraficportlet_${k}_${n}`, x);
  }
  const text = await get(`${GRAPH}?${q}`, 'text');
  if (text.includes('<')) throw bad('the Transelectrica graph export answered with a web page');
  const rows = [];
  for (const line of text.split('|')) {
    const c = line.trim().split(';'), m = c[0].match(/^(\d\d)-(\d\d)-(\d{4}) (\d\d):(\d\d):(\d\d)$/);
    if (!m) continue;
    const v = c.slice(1, 12).map(x => parseFloat(x));
    if (v.length < 11 || v.some(x => !Number.isFinite(x)) || !(v[0] > 0)) continue;
    let at = fromWall(RO, +m[3], +m[2], +m[1], +m[4], +m[5], +m[6]);
    if (rows.length && at < rows.at(-1).at - H / 2) at += H;   // the repeated hour when the clocks go back
    rows.push({ at, demand: v[0], prod: v[2], sold: v[3], fuels: v.slice(4, 11), marked: c.slice(1, 12).some(x => /\.00$/.test(x)) });   // Transelectrica's own page shows ".00" values as estimated
  }
  return rows;
}

// Scheduled commercial exchanges for one quarter-hour: { HU: MW into Romania, ... }
async function scheduled(q) {
  const j = await get(`${DAMAS}scheduledExchanges?timeInterval.from=${iso(q)}&timeInterval.to=${iso(q + QH)}&pageInfo.pageSize=10`);
  const row = (j.itemList || []).find(r => Date.parse(r.timeInterval.from) === q);
  if (!row) throw new Error('DAMAS has no scheduled exchanges for ' + iso(q));
  const out = {};
  for (const to of Object.keys(TIES)) {
    const n = to.toLowerCase(), into = row[n + 'ro']?.commercial, from = row['ro' + n]?.commercial;
    if (into != null || from != null) out[to] = (into || 0) - (from || 0);
  }
  if (!Object.keys(out).length) throw new Error('DAMAS scheduled exchanges are empty for ' + iso(q));
  return out;
}

// ---------- day-ahead prices. OPCOM's delivery day and its intervals run on central European time (as the coupled market does).
const dayRows = new Map();   // a published day does not change
async function priceDay(day, failed) {   // day: "yyyy-mm-dd"
  if (dayRows.has(day)) return dayRows.get(day);
  const [y, m, d] = day.split('-').map(Number);
  const xml = await optional(get(`${OPCOM}${d}/${m}/${y}/en`, 'text', 1), failed, null);
  if (xml === null) return [];
  if (!xml.includes('<resultset')) { failed.push('unexpected reply from OPCOM'); return []; }
  const found = [...xml.matchAll(/<Interval>(\d+)<\/Interval>\s*<Price>\s*(-?[\d.]+)\s*<\/Price>/g)];
  const step = found.length > 30 ? QH : H, start = fromWall(CET, y, m, d);   // quarter-hours since October 2025, hours before
  const rows = found.map(r => [start + (r[1] - 1) * step, Number(r[2])]);
  if (rows.length) dayRows.set(day, rows);
  return rows;
}
async function dayAhead(t, failed) {
  const days = new Set(); for (let x = t - 50 * H; x < t + 26 * H; x += 12 * H) days.add(wall(x, CET).slice(0, 10)); days.add(wall(t + 26 * H, CET).slice(0, 10));
  const got = await Promise.all([...days].map(d => priceDay(d, failed)));
  return got.flat().filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

// ---------- lei per euro, by date
const rateFiles = new Map();
function rateFile(name) {
  let e = rateFiles.get(name);
  if (!e || Date.now() - e.at > H) {
    e = { at: Date.now(), p: get(BNR + name, 'text', 1).then(x => {
      const rows = [...x.matchAll(/<Cube date="([\d-]+)">(.*?)<\/Cube>/gs)].map(c => [c[1], Number(c[2].match(/currency="EUR">([\d.]+)</)?.[1])]).filter(r => r[1] > 0);
      if (!rows.length) throw new Error('no euro rate from BNR');
      return rows;
    }) };
    rateFiles.set(name, e);
    e.p.catch(() => { if (rateFiles.get(name) === e) rateFiles.delete(name); });
  }
  return e.p;
}
async function euroRates(t) {
  const first = wall(t - 50 * H - 10 * 24 * H, RO).slice(0, 4), last = wall(t + 26 * H, RO).slice(0, 4);
  const names = Date.now() - t < 3 * 24 * H ? ['nbrfxrates10days.xml'] : [...new Set([first, last])].map(y => `files/xml/years/nbrfxrates${y}.xml`);
  const rows = (await Promise.all(names.map(rateFile))).flat().sort((a, b) => a[0].localeCompare(b[0]));
  return ms => { const day = wall(ms, RO).slice(0, 10); return (rows.findLast(r => r[0] <= day) || rows[0])[1]; };
}

// Estimated imbalance prices: [start, euro for a party that is long, euro for one that is short]
async function imbalancePrices(t) {
  const [j, rate] = await Promise.all([
    get(`${DAMAS}estimatedImbalancePrices?timeInterval.from=${iso(floorQ(t - 50 * H))}&timeInterval.to=${iso(floorQ(t + 26 * H))}&pageInfo.pageSize=500`, 'json', 1),
    euroRates(t),
  ]);
  if (!Array.isArray(j.itemList)) throw new Error('unexpected reply from DAMAS');
  const eur = (v, at) => (typeof v === 'number' ? Math.round(100 * v / rate(at)) / 100 : null);
  return j.itemList.map(r => { const at = Date.parse(r.timeInterval.from); return [at, eur(r.estimatedPricePositiveImbalance, at), eur(r.estimatedPriceNegativeImbalance, at)]; })
    .filter(r => (r[1] !== null || r[2] !== null) && r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

// ---------- the figures: from the live snapshot (metered tie lines), or from the graph export and the schedules
async function liveFigures(now) {
  const s = await snapshot();
  if (now - s.at > 30 * 60000) throw new Error('sen-filter has not been updated since ' + iso(s.at));
  const gen = {}, notes = []; let charge = 0;
  FUELS.forEach(([f], i) => { gen[f] = s.fuels[i]; });
  if (s.storage > 0) gen.Storage = s.storage; else if (s.storage < 0) charge = -s.storage;
  const borders = Object.entries(s.ties).map(([to, mw]) => ({ zone: '_RO', to, mw: round(mw), kind: 'metered' }));
  return { t: floorQ(s.at), demand: s.demand, gen, charge, netImport: s.sold, borders, notes };
}

async function pastFigures(asked, failed) {
  const base = floorQ(asked), rows = await history(base - 3 * H, base + QH);
  const t = rows.map(r => floorQ(r.at)).filter(q => q <= asked && q >= base - 3 * H).sort((a, b) => b - a)[0];
  if (t === undefined) throw bad('no Transelectrica figures in the three hours before ' + iso(asked));
  const mine = rows.filter(r => floorQ(r.at) === t), mean = f => mine.reduce((s, r) => s + f(r), 0) / mine.length;
  const gen = {}, notes = [];
  FUELS.forEach(([f], i) => { gen[f] = mean(r => r.fuels[i]); });
  const rest = mean(r => r.prod - r.fuels.reduce((s, x) => s + x, 0));
  if (rest > 5) { gen.Storage = rest; notes.push(`Storage output (${round(rest)} MW) is Transelectrica's total production less its seven fuels: its history has no storage column.`); }
  if (mine.some(r => r.marked)) notes.push('Transelectrica marks some of these readings as estimated.');
  const netImport = mean(r => r.sold);
  const plan = await optional(scheduled(t), failed, null);
  const borders = plan ? Object.entries(plan).map(([to, mw]) => ({ zone: '_RO', to, mw: round(mw), kind: 'scheduled' })) : [];
  if (plan) notes.push(`Border flows for past times are Transelectrica's commercial schedules, not meters. They add up to ${borders.reduce((s, b) => s + b.mw, 0)} MW into Romania; the metered net import was ${round(netImport)} MW.`);
  else notes.push('No border-by-border figures for this time (Transelectrica\'s scheduled exchanges are missing, or the request failed); only the metered net import is given.');
  return { t, demand: mean(r => r.demand), gen, charge: 0, netImport, borders, notes };
}

// ---------- output per generating unit (ENTSO-E 16.1.A). Read through series() rather than the client's units(), which
// mixes a pumped set's consumption into its output. A station is given only when every unit of it has a figure.
let geo = null;
async function metered(t) {
  geo ||= JSON.parse(fs.readFileSync(new URL('../data/geo-ro.json', import.meta.url), 'utf8'));
  const DAY = 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const days = new Set([Math.floor((t - 3 * H) / DAY) * DAY, Math.floor(t / DAY) * DAY]);
  const docs = await Promise.all([...days].map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._RO}&periodStart=${stamp(d)}&periodEnd=${stamp(d + DAY)}`, d + 6 * DAY < Date.now() ? 6 * H : H / 2)));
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

async function build(asked, live) {
  const failed = [];
  let f = null;
  if (live) f = await liveFigures(asked).catch(e => { failed.push(e.message); return null; });
  if (!f) {
    f = await pastFigures(asked, failed);
    if (live) f.notes.push("Transelectrica's live snapshot is unavailable; these figures are from its history.");
  }
  const { t, notes } = f;
  const [prices, imbalances, station] = await Promise.all([dayAhead(t, failed), optional(imbalancePrices(t), failed, []),
    optional(metered(t), failed, { units: {}, unitsAt: null })]);

  const gen = {};
  for (const [k, v] of Object.entries(f.gen)) gen[k] = Math.max(0, round(v));
  if (f.gen.Solar < -0.5) notes.push(`Transelectrica gives solar as ${round(f.gen.Solar)} MW (the farms' own use); it is shown as 0.`);
  const demand = round(f.demand), charge = round(f.charge), netImport = round(f.netImport);
  const flows = f.borders.length ? f.borders.reduce((s, b) => s + b.mw, 0) : netImport;
  const gap = Object.values(gen).reduce((s, v) => s + v, 0) - charge - demand + flows;
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);
  if (f.borders.length && f.borders[0].kind === 'metered' && Math.abs(flows - netImport) > Math.max(25, 0.05 * Math.abs(netImport)))
    notes.push(`The tie lines add up to ${flows} MW into Romania, but Transelectrica's net exchange is ${netImport} MW.`);
  notes.push('Gas includes oil-fired output (Transelectrica reports "hydrocarbons"). Storage charging is not published separately.');
  if (imbalances.length) notes.push('Imbalance prices are Transelectrica\'s estimates in lei, converted at the National Bank of Romania\'s euro rate.');

  const reply = {
    t, source: 'Transelectrica, OPCOM, BNR; station output: ENTSO-E Transparency Platform',
    zones: { _RO: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders: f.borders,
    prices: prices.length ? { _RO: prices } : {},
    imbalances: imbalances.length ? { _RO: imbalances } : {},
    ...station,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : floorQ(t);
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t, live).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('ro:', [...new Set(partial)].join('; ')); drop(); }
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
