// Mexico's live figures (docs/NA.md), served at /api/na/mx. Zones are CENACE's nine control regions; data/na/geo-mx.json
// (scripts/na/build_mx.mjs) holds their capacity, their load zones and a copy of the generation mix.
// Source: CENACE, Centro Nacional de Control de Energía (public market information, reuse with the source named):
//   Demand and generation  the "Gráfica de demanda" of each region, https://www.cenace.gob.mx/GraficaDemanda.aspx:
//                          hourly net demand and net generation, today only, in Mexico City time (UTC-6, no summer time).
//   Generation by fuel     not published live. "Energía generada por tipo de tecnología" is hourly, for the whole country,
//                          a month at a time, published about two weeks after the month ends. The split here is an ESTIMATE:
//                          that month's mean for the hour of day, shared between regions so that each region's fuels add up
//                          to its own measured generation (starting from its installed capacity).
//   Prices                 day-ahead zonal prices (PEND) from the SWPEND web service, MXN/MWh; a region's price is the mean
//                          of its load zones'.
//   Borders                Baja California is not connected to the rest of Mexico, so its demand less its generation is its
//                          net import from California. No other border is published live.
import fs from 'node:fs';
import { bad, fetchRetry, memo, replier, nap, sum } from '../util.mjs';

const H = 3600000, KEEP = 72 * H;
const UA = { 'User-Agent': 'power-flow map' };
const GRAPH = 'https://www.cenace.gob.mx/GraficaDemanda.aspx/obtieneValoresTotal';
const TECH = 'https://www.cenace.gob.mx/Paginas/SIM/Reportes/EnergiaGeneradaTipoTec.aspx';
const PEND = 'https://ws01.cenace.gob.mx:8082/SWPEND/SIM';
// the graph's numbers for the regions
const REGION = { _MXBCA: '1', _MXBCS: '2', _MXCEN: '3', _MXNES: '4', _MXNOR: '5', _MXNTE: '6', _MXOCC: '7', _MXORI: '8', _MXPEN: '9' };
const SYSTEM = { _MXBCA: 'BCA', _MXBCS: 'BCS' };   // the rest are the interconnected system, SIN

const goodPrices = new Map();   // SWPEND address -> its last good reply: published day-ahead prices do not change

let geoFile;
const geo = () => (geoFile ||= JSON.parse(fs.readFileSync(new URL('../../data/na/geo-mx.json', import.meta.url), 'utf8')));

// ---------- demand and generation
const seen = new Map();   // hour start -> { zone: { demand, gen } }, as far back as this process has been reading

async function graph(zone) {
  return fetchRetry(GRAPH, {
    timeout: 5000, tries: 2, wait: 500, label: 'CENACE demand graph',
    init: { method: 'POST', body: JSON.stringify({ gerencia: REGION[zone] }) }, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    as: async r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const { d } = await r.json();
      if (!d) { await nap(1000); throw new Error('empty reply'); }   // the page's own script asks again when this happens
      const rows = JSON.parse(d);
      if (!rows.some(r => +r.valorDemanda > 0)) throw new Error('no figures in the reply');
      return rows;
    },
  });
}

// The graph gives hours 1 to 24 of one day (hour-ending), sometimes after hour 24 of the day before, without the date.
function file(zone, rows) {
  const value = v => (v != null && String(v).trim() !== '' && Number.isFinite(+v) ? +v : null);
  const have = rows.map((r, i) => ({ h: +r.hora, before: i === 0 && +r.hora === 24 && rows.length > 24, demand: value(r.valorDemanda), gen: value(r.valorGeneracion) }))
    .filter(r => r.demand !== null && r.gen !== null && r.demand > 0 && r.gen >= 0);
  const now = Date.now();
  let day = Math.floor((now - 6 * H) / (24 * H)) * 24 * H + 6 * H;   // today's midnight in Mexico City, as UTC ms
  if (have.some(r => !r.before && day + (r.h - 1) * H > now)) day -= 24 * H;   // still showing yesterday
  for (const r of have) {
    const t = r.before ? day - H : day + (r.h - 1) * H;
    const at = seen.get(t) || seen.set(t, {}).get(t);
    at[zone] = { demand: r.demand, gen: r.gen };
  }
}

async function refresh(failed) {
  const got = await memo('mx:graph', 5 * 60000, async () => {
    const res = await Promise.allSettled(Object.keys(REGION).map(async z => file(z, await graph(z))));
    const errors = res.filter(r => r.status === 'rejected').map(r => r.reason.message);
    if (errors.length === res.length) throw new Error(errors[0]);
    return errors;
  });
  failed.push(...got);
  for (const t of seen.keys()) if (Date.now() - t > KEEP) seen.delete(t);
}

// ---------- the latest monthly generation by technology, as the mean MW of each fuel for each hour of the day
const FUEL_COLUMN = [[/eolica/i, 'Wind'], [/fotovoltaica|solar/i, 'Solar'], [/biomasa|biogas/i, 'Biomass'], [/carbo/i, 'Coal'], [/ciclo combinado|turbo ?gas/i, 'Gas'],
  [/combustion|termica convencional|diesel/i, 'Oil'], [/hidro/i, 'Hydro'], [/nucleo/i, 'Nuclear'], [/almacen|bateria/i, 'Storage'], [/./, 'Other']];   // geothermal is Other
const MONTHS = 'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre'.split(' ');

export function parseMix(csv) {
  const rows = csv.split(/\r?\n/).map(l => [...l.matchAll(/"([^"]*)"/g)].map(m => m[1].trim()));
  const head = rows.findIndex(r => r[0] === 'Sistema');
  const month = csv.match(/Mes de:\s*([a-z]+)\s+(\d{4})/i);
  if (head < 0 || !month) throw new Error('CENACE generation by technology: unexpected file');
  const fuels = rows[head].slice(3).map(name => FUEL_COLUMN.find(f => f[0].test(name))[1]);
  const hours = Array.from({ length: 24 }, () => ({})), n = new Array(24).fill(0);
  for (const r of rows.slice(head + 1)) {
    const h = +r[2] - 1;
    if (r[0] !== 'SEN' || !(h >= 0 && h < 24)) continue;   // hour 25 is the night summer time ends in Baja California
    n[h]++;
    fuels.forEach((f, i) => { hours[h][f] = (hours[h][f] || 0) + (+r[3 + i] || 0); });
  }
  if (n.some(v => !v)) throw new Error('CENACE generation by technology: hours missing');
  return { month: `${month[2]}-${String(MONTHS.indexOf(month[1].toLowerCase()) + 1).padStart(2, '0')}`, hours: hours.map((o, h) => Object.fromEntries(Object.entries(o).map(([f, v]) => [f, Math.round(v / n[h])]))) };
}

// The report is downloaded as the page's own CSV button does it: an ASP.NET postback of its hidden fields.
export async function latestMix() {
  const page = await fetch(TECH, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!page.ok) throw new Error(`HTTP ${page.status} from CENACE generation report`);
  const html = await page.text(), form = new URLSearchParams();
  for (const [tag] of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const name = tag.match(/name="([^"]*)"/)?.[1];
    if (name) form.set(name, (tag.match(/value="([^"]*)"/)?.[1] ?? '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
  }
  const button = 'ctl00$ContentPlaceHolder1$GridRadResultado$ctl00$ctl04$gbccolumn';
  form.set(button + '.x', '5'); form.set(button + '.y', '5');
  const r = await fetch(TECH, { method: 'POST', body: form, signal: AbortSignal.timeout(30000),
    headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded', cookie: page.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') } });
  if (!r.ok) throw new Error(`HTTP ${r.status} from CENACE generation report`);
  return parseMix(await r.text());
}

// the newest mix: CENACE's report, or the copy built into the geo file while it cannot be read
function mix(failed) {
  const update = memo('mx:mix', 12 * H, latestMix);
  let timer;
  const fallback = new Promise(resolve => { timer = setTimeout(()=>resolve(geo().mix), 6000); });
  return Promise.race([update, fallback]).catch(e => { failed.push(e.message); return geo().mix; }).finally(()=>clearTimeout(timer));
}

// Share the hour's national mix between the regions: start from each region's capacity, then scale by turns until each
// fuel's total has the national shares and each region's total is its own measured generation (iterative proportional
// fitting; the last step is the regions, so their totals are exact).
export function split(totals, national, cap) {
  const zones = Object.keys(totals), all = sum(Object.values(totals)), whole = sum(Object.values(national));
  const fuels = Object.keys(national).filter(f => national[f] > 0);
  const m = Object.fromEntries(zones.map(z => [z, Object.fromEntries(fuels.map(f => [f, (cap[z]?.[f] || 0) + (f === 'Gas' ? 0.01 : 0)]))]));
  for (let i = 0; i < 100; i++) {
    for (const f of fuels) { const s = sum(zones.map(z => m[z][f])), k = s > 0 ? national[f] / whole * all / s : 0; for (const z of zones) m[z][f] *= k; }
    for (const z of zones) { const s = sum(Object.values(m[z])), k = s > 0 ? totals[z] / s : 0; for (const f of fuels) m[z][f] *= k; }
  }
  return Object.fromEntries(zones.map(z => [z, Object.fromEntries(fuels.map(f => [f, Math.round(m[z][f])]).filter(e => e[1] > 0))]));
}

// ---------- day-ahead prices
const tijuana = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Tijuana', timeZoneName: 'shortOffset', hour: 'numeric' });
// a market day's midnight as UTC ms: the interconnected system runs on Mexico City time, Baja California Sur an hour
// behind it, Baja California on Pacific time with summer time
function midnight(system, date) {
  const utc = Date.parse(date + 'T00:00:00Z');
  if (system === 'SIN') return utc + 6 * H;
  if (system === 'BCS') return utc + 7 * H;
  const offset = +tijuana.formatToParts(utc + 8 * H).find(p => p.type === 'timeZoneName').value.replace('GMT', '');
  return utc - offset * H;
}

async function zonePrices(zone, t, failed) {
  const system = SYSTEM[zone] || 'SIN', zonas = geo().loadZones[zone] || [];
  const from = new Date(t - 50 * H - 8 * H).toISOString().slice(0, 10), to = new Date(t + 26 * H).toISOString().slice(0, 10);
  const groups = []; for (let i = 0; i < zonas.length; i += 10) groups.push(zonas.slice(i, i + 10));
  const got = await Promise.allSettled(groups.map(g => {
    const url = `${PEND}/${system}/MDA/${g.map(n => encodeURIComponent(n.replace(/ /g, '-'))).join(',')}/${from.replace(/-/g, '/')}/${to.replace(/-/g, '/')}/JSON`;
    // the next day's prices appear in the evening: ask again every half hour
    return memo('mx:' + url, H / 2, () => fetchRetry(url, { timeout: 7000, tries: 1, label: 'CENACE SWPEND' })).then(d => {
      goodPrices.delete(url); goodPrices.set(url, d); if (goodPrices.size > 60) goodPrices.delete(goodPrices.keys().next().value);
      return d;
    }, e => { if (goodPrices.has(url)) return goodPrices.get(url); throw e; });
  }));
  const hours = new Map();
  for (const r of got) {
    if (r.status === 'rejected') { failed.push(r.reason.message); continue; }
    for (const load of r.value.Resultados || []) for (const v of load.Valores) {
      if (v.pz === '' || !Number.isFinite(+v.pz)) continue;
      const at = midnight(system, v.fecha) + (+v.hora - 1) * H;
      (hours.get(at) || hours.set(at, []).get(at)).push(+v.pz);
    }
  }
  return [...hours].filter(([at]) => at >= t - 50 * H && at <= t + 26 * H).sort((a, b) => a[0] - b[0]).map(([at, v]) => [at, Math.round(100 * sum(v) / v.length) / 100]);
}

// ---------- the reply
async function build(asked, { now }) {
  const failed = [];
  if (now - asked < KEEP) await refresh(failed);
  const hours = [...seen.keys()].filter(h => h <= asked && asked - h <= 6 * H).sort((a, b) => b - a);
  if (!hours.length) throw bad(now - asked > 24 * H ? "CENACE's demand graph shows only the current day: no figures for that time" : 'no CENACE figures in the six hours before that time');
  // the latest hour most regions have; one that is behind shows its own latest, with its time
  const most = Math.max(...hours.map(h => Object.keys(seen.get(h)).length));
  const t = hours.find(h => Object.keys(seen.get(h)).length === most);
  // CENACE at times answers for a region with a stored copy, hours old or of the whole day before, or not at all. Leaving
  // the region out would put the national balance out by gigawatts, so show the same hour of the day before or, failing
  // that, its latest figures within a day, with their time.
  const figures = {}, old = [];
  const within = [...seen.keys()].filter(h => h <= t && t - h <= 24 * H).sort((a, b) => b - a);
  for (const z of Object.keys(REGION)) {
    const has = h => seen.get(h)?.[z];
    let h = hours.find(h => h <= t && has(h));
    if (h === undefined) { h = has(t - 24 * H) ? t - 24 * H : within.find(has); if (h !== undefined) old.push(z); }
    if (h !== undefined) figures[z] = { ...has(h), at: h };
  }
  const names = list => list.map(z => geo().zones[z].name).join(', ');
  const missing = Object.keys(REGION).filter(z => !figures[z]);
  if (missing.length > 4) throw bad(`CENACE gave figures for only ${9 - missing.length} of 9 regions`);   // no picture of the country: the last good reply stands
  if (old.length || missing.length) failed.push(`CENACE has no current figures for ${names([...old, ...missing])}`);

  const [m, ...priceRows] = await Promise.all([mix(failed), ...Object.keys(REGION).map(z => zonePrices(z, t, failed))]);
  const national = m.hours[new Date(t - 6 * H).getUTCHours()];
  const gen = split(Object.fromEntries(Object.entries(figures).map(([z, f]) => [z, f.gen])), national, geo().cap);

  const zones = {}, total = {};
  for (const [z, f] of Object.entries(figures)) {
    zones[z] = { demand: f.demand, gen: gen[z], charge: 0, est: true, ...(f.at < t ? { t: f.at } : {}) };
    for (const [fuel, v] of Object.entries(gen[z])) total[fuel] = (total[fuel] || 0) + v;
  }
  const bca = old.includes('_MXBCA') ? null : figures._MXBCA;   // no border flow from old figures
  const month = new Date(m.month + '-15T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const notes = [
    `CENACE publishes each region's demand and total generation live, but not the fuels. The split by fuel is an estimate from its hourly figures for ${month}, fitted to each region's measured generation.`,
    'CENACE publishes no live flows between regions or with Texas, Guatemala or Belize. Baja California\'s exchange with California is its demand less its generation.',
  ];
  if (old.length) notes.push(`CENACE has no current figures for ${names(old)}: older ones, at the time shown for the region, are used and counted in the national totals.`);
  if (missing.length) notes.push('No current reading for ' + names(missing) + '. Only reporting regions are counted.');
  const prices = Object.fromEntries(Object.keys(REGION).map((z, i) => [z, priceRows[i]]).filter(([, rows]) => rows.length));
  const reply = {
    t,
    source: 'CENACE (Centro Nacional de Control de Energía)',
    zones,
    national: { demand: sum(Object.values(zones).map(z => z.demand)), gen: total, netImport: null, co2: null },
    borders: bca ? [{ zone: '_MXBCA', to: '_CISO', mw: bca.demand - bca.gen, kind: 'scheduled', ...(bca.at < t ? { t: bca.at } : {}) }] : [],
    internal: [], prices,
    currency: Object.fromEntries(Object.keys(prices).map(z => [z, 'MXN'])),
    priceKind: Object.fromEntries(Object.keys(prices).map(z => [z, `day-ahead zonal price (PEND), mean of ${geo().loadZones[z].length} load zones`])),
    units: {},
    unitsAt: null,
    notes,
  };
  return { reply, partial: failed };
}

// The reply cache: util.mjs
export const respond = replier('na/mx', build, { step: H });
