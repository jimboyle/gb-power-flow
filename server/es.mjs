// Spain's live figures (docs/COUNTRY.md), served at /api/es. One zone, _ES: the mainland ("peninsular") system. The
// Balearic and Canary systems are drawn on the map without figures.
// Source: Red Eléctrica de España (REE), the transmission system operator.
//   Demand, generation by technology and exchanges, every 5 minutes, a few minutes behind, with years of history: the
//     feed behind REE's own real-time demand chart (demanda.ree.es). It is keyless but not a documented API.
//   Day-ahead price, by quarter-hour: REData, REE's documented keyless API (apidatos.ree.es).
// Terms (https://www.ree.es/es/aviso-legal, section 5.1): the contents may be published on one's own web page for
// information, not commercially, naming REE as the source with the date of the data, and without distorting it.
// No imbalance prices: REE publishes them on ESIOS, whose API needs a token (it answers some calls without one, but that
// is undocumented), and REData has none.
// Output per station: ENTSO-E Transparency Platform (below).

import fs from 'node:fs';
import { hasToken, EIC, series, latest } from './entsoe.mjs';

const LIVE = 'https://demanda.ree.es/WSvisionaMovilesPeninsulaRest/resources/demandaGeneracionPeninsula';
const PRICES = 'https://apidatos.ree.es/es/datos/mercados/precios-mercados-tiempo-real';
const QH = 900000, H = 3600000;

const sum = a => a.reduce((s, v) => s + v, 0);
const round = Math.round;
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const madridFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const madrid = t => madridFmt.format(new Date(t));   // "2026-12-04 21:00"
const offset = t => round((Date.parse(madrid(t).replace(' ', 'T') + 'Z') - t) / H);
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const nap = ms => new Promise(r => setTimeout(r, ms));

// The live feed stamps rows in Madrid time. In the repeated hour of the autumn clock change it writes 2A (summer time)
// and 2B (winter time).
export function stampToMs(ts) {
  const m = /^(\d{4}-\d\d-\d\d) (\d{1,2})([AB])?:(\d\d)$/.exec(ts);
  if (!m) return NaN;
  const wall = Date.parse(`${m[1]}T${m[2].padStart(2, '0')}:${m[4]}:00Z`);
  return wall - (m[3] ? (m[3] === 'A' ? 2 : 1) : offset(wall - 2 * H)) * H;
}

async function get(url, parse) {   // one retry; both fit inside the page's 30 s
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      return parse(await r.text(), r.status);
    } catch (e) { if (i) throw new Error(`${new URL(url).host}: ${e.message}`); await nap(1000); }
  }
}

// One Madrid day of the live feed (it runs from 21:00 the evening before to 03:00 the morning after, or to now). The reply
// is JSONP: a({...});
const dayRows = day => get(`${LIVE}?callback=a&curva=DEMANDAAU&fecha=${day}`, (text, status) => {
  const from = text.indexOf('('), to = text.lastIndexOf(')');
  if (status !== 200 || !text.startsWith('a(') || to < from) throw new Error(`HTTP ${status} ${text.slice(0, 80)}`);
  const rows = JSON.parse(text.slice(from + 1, to)).valoresHorariosGeneracion;
  if (!Array.isArray(rows)) throw new Error('no rows in the reply');
  return rows;
});

// Day-ahead price, €/MWh. REData's series 600, "Precio mercado spot". A day not yet published is simply absent.
// The days asked for cover 50 h before to 26 h after any moment up to 3 h before `asked`.
async function dayAhead(asked, failed) {
  const day = ms => madrid(ms).slice(0, 10);
  try {
    const rows = await get(`${PRICES}?start_date=${day(asked - 53 * H)}T00:00&end_date=${day(asked + 26 * H)}T23:59&time_trunc=hour`, (text, status) => {
      const j = JSON.parse(text), s = j.included?.find(x => x.id === '600');
      if (!s) throw new Error(`HTTP ${status}, no spot price in the reply`);
      return s.attributes.values;
    });
    return rows.map(v => [Date.parse(v.datetime), v.value]).filter(r => Number.isFinite(r[1])).sort((a, b) => a[0] - b[0]);
  } catch (e) { failed.push(e.message); return []; }
}

const NEEDED = ['dem', 'eol', 'nuc', 'gf', 'car', 'cc', 'hid', 'sol', 'solFot', 'solTer', 'bio', 'cogenResto', 'conb', 'inter', 'icb', 'impFra', 'expFra', 'impPor', 'expPor', 'impMar', 'expMar', 'impAnd', 'expAnd'];

// The figures for one row of the feed (MW)
export function figures(r) {
  const pos = v => Math.max(0, v || 0), notes = [];
  // The feed's demand curve includes REE's estimate of what rooftop and other self-consumption solar uses on site:
  // its photovoltaic and thermal columns less its grid solar column. Both are taken out, leaving grid figures.
  const self = Math.max(0, r.solFot + r.solTer - r.sol), demand = r.dem - self;
  // Hydro: the feed's "hid" is net of pumping and "conb" (negative) is the pumping, so hid - conb is all water turbined.
  const hydro = r.hid - r.conb;
  const charge = pos(-r.conb) + pos(-r.consBat) + pos(-hydro);
  // "Other" is cogeneration and waste, which REE gives as one figure. Rows of some years have only the combined "aut"
  // column ("rest of the special regime") instead of that and biofuels.
  const old = !r.bio && !r.cogenResto;
  const raw = { Wind: r.eol, Hydro: hydro, Gas: (r.cc || 0) + (r.vap || 0), Nuclear: r.nuc, Solar: r.sol, Biomass: r.bio, Oil: r.gf, Coal: r.car, Storage: r.bat, Other: old ? r.aut : r.cogenResto };
  const gen = Object.fromEntries(Object.entries(raw).filter(([, v]) => v > 0).map(([f, v]) => [f, round(v)]));

  // Exchanges, + into Spain. Andorra: REE has put the flow to Andorra both in the export column (negative) and, lately, in
  // the import column (positive). Its net exchange only adds up if both count as export.
  const pt = r.impPor + r.expPor, ma = r.impMar + r.expMar, ad = r.expAnd - r.impAnd;
  let fr = r.impFra + r.expFra;
  const rest = r.inter - pt - ma - ad;
  if (Math.abs(rest - fr) > 200) {
    notes.push(`REE's France columns (${round(fr)} MW) disagree with its own net exchange; the French border is taken as that net exchange less the other borders, ${round(rest)} MW.`);
    fr = rest;
  }
  const borders = [['FR', fr], ['PT', pt], ['MA', ma], ['AD', ad]].map(([to, mw]) => ({ zone: '_ES', to, mw: round(mw) + 0, kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));
  const balearic = round(r.icb || 0), ceuta = round(r.iepc || 0);
  const gap = round(sum(Object.values(gen)) - round(charge) - round(demand) + netImport + balearic);

  notes.push('Figures are for the mainland (peninsular) grid. The Balearic, Canary, Ceuta and Melilla systems are not included.');
  if (self >= 1) notes.push(`Demand and solar are what passes through the grid. REE's estimate of ${round(self)} MW of solar used on site (self-consumption) is left out of both.`);
  notes.push("Hydro includes pumped-storage generation. Gas is combined-cycle and steam turbines; Other is cogeneration and waste, which REE gives together.");
  if (balearic) notes.push(`The cable to the Balearic Islands (${Math.abs(balearic)} MW ${balearic < 0 ? 'out of' : 'into'} the mainland) is domestic: it is not in the demand, the borders or the net import.`);
  if (ceuta) notes.push(`The cable to Ceuta carries ${Math.abs(ceuta)} MW ${ceuta < 0 ? 'out of' : 'into'} the mainland, also outside the demand and the borders.`);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);
  return { demand: round(demand), gen, charge: round(charge), borders, netImport, internal: balearic ? [['_ES', '_ES53', -balearic + 0]] : [], notes };
}

// ---------- output per station: ENTSO-E Transparency Platform, 16.1.A (REE's own publication; reuse allowed with the source
// named), generating units of 100 MW or more, published a day and a half or so after the event, so only past moments have it. geo.a73
// (scripts/build_es.mjs) names the station for a unit whose EIC code is not itself a station's id. Not entsoe.units():
// that adds a pumped-storage unit's consumption series to its output.
let places = null;
async function stationOutput(t, failed) {
  const none = { units: {}, unitsAt: null };
  if (!hasToken() || Date.now() - t < 6 * H) return none;
  places ||= (g => ({ ids: new Set(g.units.map(u => u[0])), a73: g.a73 || {} }))(JSON.parse(fs.readFileSync(new URL('../data/geo-es.json', import.meta.url), 'utf8')));
  const day = Math.floor(t / (24 * H)) * 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const got = series(`documentType=A73&processType=A16&in_Domain=${EIC._ES}&periodStart=${stamp(day)}&periodEnd=${stamp(day + 24 * H)}`, Date.now() - t > 6 * 24 * H ? 6 * H : H);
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
  const failed = [], day = madrid(Math.min(asked, Date.now())).slice(0, 10);   // the feed refuses a day to come
  // prices are asked for beside the figures, so that a slow REE still answers within the page's 30 s
  const [rows, spot] = await Promise.all([dayRows(day), dayAhead(asked, failed)]);
  // the latest quarter-hour row at or before the time asked, at most three hours before it, with every needed column
  let row, t = -Infinity;
  for (const r of rows) {
    const at = stampToMs(r.ts);
    if (at % QH === 0 && at <= asked && at >= asked - 3 * H && at > t && r.dem > 5000 && NEEDED.every(k => Number.isFinite(r[k]))) { row = r; t = at; }
  }
  if (!row) throw bad('no REE figures in the three hours before ' + iso(asked));
  const f = figures(row), prices = spot.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  if (!prices.length) f.notes.push('No day-ahead price from REData for this time.');
  const stations = await stationOutput(t, failed), metered = Object.keys(stations.units).length > 0;
  if (metered) f.notes.push('Output per station is metered for units of 100 MW or more (ENTSO-E); smaller ones share what is left by capacity.');
  const reply = {
    t, source: 'Red Eléctrica (REE): demanda.ree.es and REData' + (metered ? '; ENTSO-E Transparency Platform' : ''),
    zones: { _ES: { demand: f.demand, gen: f.gen, charge: f.charge } },
    national: { demand: f.demand, gen: f.gen, netImport: f.netImport, co2: null },
    borders: f.borders,
    ...(f.internal.length ? { internal: f.internal } : {}),
    prices: prices.length ? { _ES: prices } : {},
    imbalances: {},
    ...stations,
    notes: f.notes,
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
      if (partial.length) { console.warn('es:', [...new Set(partial)].join('; ')); drop(); }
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
