// US wholesale power prices, each from the ISO/RTO that clears them. Not served on its own: server/na/us.mjs merges
// isoPrices(t) into its reply. One representative price per EIA-930 balancing authority, in USD/MWh, hourly, stamped
// with the start of the hour in epoch ms. Terms of use and credits: docs/na/prices.md.
//
//   CAISO   OASIS (oasis.caiso.com): day-ahead LMP at TH_SP15; the other Western-market balancing areas at their own
//           load aggregation point (ELAP_*), day-ahead where they are in the extended day-ahead market, else 15-minute
//           real-time averaged to hours. © California ISO.
//   MISO    market report da_expost_lmp (docs.misoenergy.org), INDIANA.HUB. Source: MISO.
//   NYISO   day-ahead zonal LBMP (mis.nyiso.com/public/csv), plain mean of the 11 New York load zones. Source: NYISO.
//   ISO-NE  day-ahead hourly LMP report (iso-ne.com/histRpts), .H.INTERNAL_HUB. Source: ISO New England Inc.
//   SPP     day-ahead LMP by settlement location (portal.spp.org file browser), mean of SPPNORTH_HUB and
//           SPPSOUTH_HUB. Source: Southwest Power Pool.
//   PJM     Data Miner 2 da_hrl_lmps, Western Hub. Needs a free subscription key (env PJM_API_KEY or file inputs/na/prices/pjm.key);
//           without one PJM has no price.
//   ERCOT   Public API (api.ercot.com), report NP4-190-CD DAM Settlement Point Prices, HB_HUBAVG (hub average).
//           Needs an API Explorer account: subscription key + username + password (credentials below). ERCOT only
//           answers from US addresses (others get an Incapsula block page), so this works only on a US server.
//           Source: ERCOT.

import fs from 'node:fs';
import path from 'node:path';
import { unzip } from './zip.mjs';
import { fetchRetry, memo, nap } from '../util.mjs';

const H = 3600000, DAY = 24 * H, MIN = 60000;
const BEFORE = 50 * H, AFTER = 26 * H;
const BUDGET = 14000;   // ms: a source slower than this is left out of this reply; its fetch carries on into the cache

const round = v => Math.round(v * 100) / 100;
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const ymd = ms => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');

// ---------- time: market days are local days
// UTC ms of local midnight at the start of day 'YYYYMMDD' in zone tz (US clocks change at 02:00, never at midnight)
function midnight(day, tz) {
  const utc = Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8));
  const local = ms => { const p = {}; for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(ms)) p[x.type] = +x.value;
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute); };
  let ms = utc;
  for (let i = 0; i < 2; i++) ms = utc - (local(ms) - ms);
  return ms;
}
const localDay = (ms, tz) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: tz }).replaceAll('-', '');
function days(from, to, tz) {
  const out = [], last = localDay(to, tz);
  for (let d = localDay(from, tz); d <= last; d = ymd(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + DAY)) out.push(d);
  return out;
}

// ---------- files
function csv(line) {
  const out = []; let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) { if (c !== '"') cur += c; else if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur.replace(/\r$/, ''));
  return out;
}

// every file in a zip, as [name, text]
const get = (url, as, headers, timeout = 10000, tries = 2) => fetchRetry(url, { timeout, tries, headers, as: async r => {
  if (r.status === 404) return null;   // not published
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return as === 'buffer' ? Buffer.from(await r.arrayBuffer()) : as === 'json' ? r.json() : r.text();
} });

// One market day's file, parsed and shared. A day up to today is kept 6 hours and must exist; a later day may not be
// published yet (then []), and is asked again after 15 minutes. parse(text, day) -> [[startMs, price], ...]
function marketDay(key, day, tz, url, parse, fetcher = u => get(u, 'text')) {
  const ahead = day > localDay(Date.now(), tz);
  return memo(`usp:${key}:${day}`, ahead ? 15 * MIN : 6 * H, async () => {
    const text = await fetcher(url);
    if (text === null) { if (ahead) return []; throw new Error(`no file for ${day}`); }
    const rows = parse(text, day);
    if (!rows.length) throw new Error(`no hub rows in the file for ${day}`);
    return rows;
  });
}

// ---------- parsers (exported for the check)
export function parseMiso(text, day) {
  const line = text.split('\n').find(l => l.startsWith('INDIANA.HUB,Hub,LMP,'));
  if (!line) return [];
  const start = Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8), 5);   // MISO's market day is in EST all year
  return csv(line).slice(3, 27).flatMap((v, i) => (v.trim() === '' || !Number.isFinite(+v) ? [] : [[start + i * H, +v]]));
}

// NYISO and ISO-NE list the hours of the local day in order, 23 or 25 of them when the clocks change: the i-th row of a
// zone is the i-th hour after local midnight.
export function parseNyiso(text, day) {
  const zones = new Map();
  for (const l of text.split('\n').slice(1)) {
    const c = csv(l); if (c.length < 4 || ['H Q', 'NPX', 'O H', 'PJM'].includes(c[1])) continue;
    (zones.get(c[1]) || zones.set(c[1], []).get(c[1])).push(+c[3]);
  }
  const all = [...zones.values()];
  if (all.length !== 11 || all.some(z => z.length !== all[0].length)) return [];
  const start = midnight(day, 'America/New_York');
  return all[0].map((_, i) => [start + i * H, mean(all.map(z => z[i]))]);
}

export function parseIsne(text, day) {
  const start = midnight(day, 'America/New_York');
  return text.split('\n').filter(l => l.startsWith('"D"') && l.includes('".H.INTERNAL_HUB"')).map((l, i) => [start + i * H, +csv(l)[6]]);
}

export function parseSpp(text) {
  const lines = text.split('\n'), head = csv(lines[0]).map(s => s.trim().toUpperCase().replace(/[\s_]/g, ''));
  const iEnd = head.indexOf('GMTINTERVALEND'), iLoc = head.indexOf('SETTLEMENTLOCATION'), iLmp = head.indexOf('LMP');
  if (iEnd < 0 || iLoc < 0 || iLmp < 0) throw new Error('unexpected SPP columns');
  const hours = new Map();
  for (const l of lines.slice(1)) {
    const c = csv(l), loc = c[iLoc]?.trim();
    if (loc !== 'SPPNORTH_HUB' && loc !== 'SPPSOUTH_HUB') continue;
    const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)/.exec(c[iEnd].trim()); if (!m) continue;
    const t = Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5]) - H;
    (hours.get(t) || hours.set(t, []).get(t)).push(+c[iLmp]);
  }
  return [...hours].map(([t, v]) => [t, mean(v)]);
}

// ---------- NYISO: daily files are kept about ten days, then only in the month's zip
const NYIS = 'https://mis.nyiso.com/public/csv/damlbmp/';
async function nyisText(day) {
  const text = await get(`${NYIS}${day}damlbmp_zone.csv`, 'text');
  if (text !== null || Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`) > Date.now() - 3 * DAY) return text;
  const month = day.slice(0, 6) + '01';
  const files = await memo(`usp:nyis-month:${month}`, 6 * H, async () => { const b = await get(`${NYIS}${month}damlbmp_zone_csv.zip`, 'buffer'); return b ? new Map(unzip(b)) : new Map(); });
  return files.get(`${day}damlbmp_zone.csv`) ?? null;
}

// ---------- CAISO OASIS. It asks for no more than one request every few seconds, so they go one at a time.
const ELAPS = { AVA: '_AVA', AZPS: '_AZPS', BANC: '_BANC', BPAT: '_BPAT', CHPD: '_CHPD', DOPD: '_DOPD', EPE: '_EPE', GCPD: '_GCPD', IID: '_IID',
  IPCO: '_IPCO', LADWP: '_LDWP', NEVP: '_NEVP', NWMT: '_NWMT', PACE: '_PACE', PACW: '_PACW', PGE: '_PGE', PNM: '_PNM', PSCO: '_PSCO', PSEI: '_PSEI',
  SCL: '_SCL', SRP: '_SRP', TEPC: '_TEPC', TIDC: '_TIDC', TPWR: '_TPWR', WALC: '_WALC' };
const NODES = ['TH_SP15_GEN-APND', ...Object.keys(ELAPS).map(k => `ELAP_${k}-APND`)];
const zoneOfNode = n => (n === 'TH_SP15_GEN-APND' ? '_CISO' : ELAPS[n.slice(5, -5)]);

let oasisTail = Promise.resolve(), oasisLast = 0;
function oasis(params) {
  const url = 'https://oasis.caiso.com/oasisapi/SingleZip?' + new URLSearchParams({ ...params, resultformat: '6' });
  const run = oasisTail.then(async () => {
    for (let i = 1; ; i++) {
      await nap(Math.max(0, oasisLast + 5200 - Date.now()));
      oasisLast = Date.now();   // counted from the start of one request to the start of the next
      try {
        const files = unzip(await get(url, 'buffer', undefined, 12000, 1));
        const [name, text] = files[0];
        if (!name.endsWith('.csv')) {   // errors arrive as XML inside the zip
          const why = /<m:ERR_DESC>([^<]*)/.exec(text)?.[1] || 'OASIS error';
          if (/no data/i.test(why)) return '';
          throw new Error(why);
        }
        return text;
      } catch (e) { if (i >= 2) throw new Error('OASIS: ' + e.message); }
    }
  });
  oasisTail = run.catch(() => {});
  return run;
}

// OASIS rows -> Map(zone -> [[startMs of hour, mean price of its intervals], ...])
function oasisHours(text, column) {
  const out = new Map(); if (!text) return out;
  const lines = text.split('\n'), head = csv(lines[0]);
  const iStart = head.indexOf('INTERVALSTARTTIME_GMT'), iNode = head.indexOf('NODE'), iType = head.indexOf('LMP_TYPE'), iV = head.indexOf(column);
  if (Math.min(iStart, iNode, iType, iV) < 0) throw new Error('unexpected OASIS columns');
  const sums = new Map();
  for (const l of lines.slice(1)) {
    const c = l.split(','); if (c[iType] !== 'LMP') continue;
    const zone = zoneOfNode(c[iNode]), t = Math.floor(Date.parse(c[iStart]) / H) * H;
    if (!zone) continue;
    const z = sums.get(zone) || sums.set(zone, new Map()).get(zone);
    (z.get(t) || z.set(t, []).get(t)).push(+c[iV]);
  }
  for (const [zone, m] of sums) out.set(zone, [...m].map(([t, v]) => [t, mean(v)]));
  return out;
}

const oasisTime = ms => new Date(ms).toISOString().slice(0, 13).replaceAll('-', '') + ':00-0000';
async function caiso(t, from, to) {
  // day-ahead: whole days, so that calls within a day share one request
  const a = Math.floor(from / DAY) * DAY, b = (Math.floor(to / DAY) + 1) * DAY;
  const dayAhead = memo(`usp:caiso-da:${a}`, b > Date.now() ? 30 * MIN : 6 * H, async () =>
    oasisHours(await oasis({ queryname: 'PRC_LMP', version: '12', market_run_id: 'DAM', node: NODES.join(), startdatetime: oasisTime(a), enddatetime: oasisTime(b) }), 'MW'));
  // real-time (15-minute market), for the areas with no day-ahead price; nothing later than now exists
  const live = to > Date.now() - H;
  const start = live ? Math.floor(from / H) * H : a, end = live ? Math.ceil((Date.now() + H) / H) * H : Math.min(b, Math.floor(Date.now() / H) * H);
  const realTime = memo(`usp:caiso-rt:${live ? 'live' : start}`, live ? 5 * MIN : 6 * H, async () =>
    oasisHours(await oasis({ queryname: 'PRC_RTPD_LMP', version: '3', market_run_id: 'RTPD', node: NODES.slice(1).join(), startdatetime: oasisTime(start), enddatetime: oasisTime(end) }), 'PRC'));
  const got = await Promise.allSettled([dayAhead, realTime].map(p => within(p, BUDGET - 500)));   // one does not sink the other
  if (got.every(g => g.status === 'rejected')) throw got[0].reason;
  const [da, rt] = got.map(g => (g.status === 'fulfilled' ? g.value : new Map()));
  const out = {};
  for (const [zone, rows] of rt) out[zone] = { rows, kind: 'real-time 15-minute market LMP (hourly mean), load aggregation point' };
  for (const [zone, rows] of da) {
    // a market area is shown day-ahead only if its day-ahead prices reach the moment shown
    if (!rows.some(r => r[0] <= t && t - r[0] < 3 * H) && out[zone]) continue;
    out[zone] = { rows, kind: zone === '_CISO' ? 'day-ahead LMP, TH_SP15 hub' : 'day-ahead LMP, load aggregation point' };
  }
  const failed = got.filter(g => g.status === 'rejected').map(g => g.reason.message);
  return { zones: out, failed };
}

// ---------- the others
const byDay = (from, to, tz, one) => Promise.allSettled(days(from, to, tz).map(one)).then(got => {
  const ok = got.filter(g => g.status === 'fulfilled').flatMap(g => g.value), failed = got.filter(g => g.status === 'rejected').map(g => g.reason.message);
  if (!ok.length && failed.length) throw new Error(failed[0]);
  return { rows: ok, failed };
});
const single = (zone, kind, p) => p.then(({ rows, failed }) => ({ zones: { [zone]: { rows, kind } }, failed }));

const miso = (t, from, to) => single('_MISO', 'day-ahead ex-post LMP, Indiana hub', byDay(from, to, 'Etc/GMT+5', d =>
  marketDay('miso', d, 'Etc/GMT+5', `https://docs.misoenergy.org/marketreports/${d}_da_expost_lmp.csv`, parseMiso)));
const nyiso = (t, from, to) => single('_NYIS', 'day-ahead LBMP, mean of the 11 load zones', byDay(from, to, 'America/New_York', d =>
  marketDay('nyis', d, 'America/New_York', d, parseNyiso, nyisText)));
const isone = (t, from, to) => single('_ISNE', 'day-ahead LMP, internal hub', byDay(from, to, 'America/New_York', d =>
  marketDay('isne', d, 'America/New_York', `https://www.iso-ne.com/histRpts/da-lmp/WW_DALMP_ISO_${d}.csv`, parseIsne)));

// SPP's server does not answer from every network, so a failure is remembered for 15 minutes instead of being waited for
// again on every call.
let sppDown = { until: 0, why: '' };
async function spp(t, from, to) {
  if (Date.now() < sppDown.until) throw new Error(sppDown.why);
  try {
    return await single('_SWPP', 'day-ahead LMP, mean of SPP North and South hubs', byDay(from, to, 'America/Chicago', d =>
      marketDay('spp', d, 'America/Chicago', `https://portal.spp.org/file-browser-api/download/da-lmp-by-location?path=${encodeURIComponent(`/${d.slice(0, 4)}/${d.slice(4, 6)}/By_Day/DA-LMP-SL-${d}0100.csv`)}`,
        parseSpp, u => get(u, 'text', undefined, 8000, 1))));
  } catch (e) { sppDown = { until: Date.now() + 15 * MIN, why: e.message }; throw e; }
}

function pjmKey() {
  if (process.env.PJM_API_KEY) return process.env.PJM_API_KEY.trim();
  try { return fs.readFileSync(new URL('../../inputs/na/prices/pjm.key', import.meta.url), 'utf8').trim(); } catch { return ''; }   // git-ignored
}
// Untested: we have no PJM key yet.
function pjm(t, from, to) {
  const list = days(from, to, 'America/New_York'), us = d => `${d.slice(4, 6)}/${d.slice(6)}/${d.slice(0, 4)}`;
  const q = new URLSearchParams({ rowCount: '1000', startRow: '1', pnode_id: '51288', datetime_beginning_ept: `${us(list[0])} 00:00 to ${us(list.at(-1))} 23:00`,
    fields: 'datetime_beginning_utc,total_lmp_da' });
  return single('_PJM', 'day-ahead LMP, Western hub', memo(`usp:pjm:${list[0]}`, 30 * MIN, async () => {
    const j = await get('https://api.pjm.com/api/v1/da_hrl_lmps?' + q, 'json', { 'Ocp-Apim-Subscription-Key': pjmKey() });
    if (!j?.items) throw new Error('unexpected reply');
    return j.items.map(r => [Date.parse(r.datetime_beginning_utc + 'Z'), +r.total_lmp_da]);
  }).then(rows => ({ rows, failed: [] })));
}

// ---------- ERCOT
// Credentials, as KEY=value lines (ERCOT_KEY, ERCOT_USER, ERCOT_PASSWORD): env vars of those names, else the file named by
// ERCOT_ENV_FILE, else the systemd credential "ercot" ($CREDENTIALS_DIRECTORY/ercot, from /etc/power-flow/ercot.env on
// the server). Never logged.
function ercotCreds() {
  const out = { key: process.env.ERCOT_KEY, user: process.env.ERCOT_USER, password: process.env.ERCOT_PASSWORD };
  for (const f of [process.env.ERCOT_ENV_FILE, process.env.CREDENTIALS_DIRECTORY && path.join(process.env.CREDENTIALS_DIRECTORY, 'ercot')]) {
    if (!f) continue;
    let text = ''; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const m of text.matchAll(/^\s*(ERCOT_KEY|ERCOT_USER|ERCOT_PASSWORD)\s*=\s*(.*?)\s*$/gm)) {
      const v = m[2].replace(/^(["'])(.*)\1$/, '$2'), k = { ERCOT_KEY: 'key', ERCOT_USER: 'user', ERCOT_PASSWORD: 'password' }[m[1]];
      out[k] ||= v;
    }
  }
  return out.key && out.user && out.password ? out : null;
}
// ERCOT's sign-in (Azure AD B2C, password flow) gives an id_token valid for an hour; kept 50 minutes.
const ERCOT_CLIENT = 'fec253ea-0d06-4272-a5e6-b478baeecd70';
const ERCOT_TOKEN = 'https://ercotb2c.b2clogin.com/ercotb2c.onmicrosoft.com/B2C_1_PUBAPI-ROPC-FLOW/oauth2/v2.0/token';
const ercotToken = c => memo('usp:ercot-token', 50 * MIN, async () => {
  const body = new URLSearchParams({ username: c.user, password: c.password, grant_type: 'password',
    scope: `openid ${ERCOT_CLIENT} offline_access`, client_id: ERCOT_CLIENT, response_type: 'id_token' });
  const j = await fetchRetry(ERCOT_TOKEN, { init: { method: 'POST', body }, timeout: 15000, tries: 1, as: async r => {
    if (!r.ok) throw new Error('sign-in HTTP ' + r.status); return r.json(); } });
  if (!j?.id_token) throw new Error('sign-in gave no token');
  return j.id_token;
});
// One request for the whole span of Central-time market days. Rows come as arrays in the order of `fields`. Each day's
// rows are put in hour order (hourEnding, then the repeated hour flagged DST last) and given consecutive hours from
// local midnight, so 23- and 25-hour days come out right.
const ERCOT_TZ = 'America/Chicago';
function ercot(t, from, to) {
  const c = ercotCreds();
  const list = days(from, to, ERCOT_TZ), dash = d => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`;
  const ahead = list.at(-1) >= localDay(Date.now(), ERCOT_TZ);
  return single('_ERCO', 'day-ahead settlement point price, hub average (HB_HUBAVG)', memo(`usp:ercot:${list[0]}:${list.at(-1)}`, ahead ? 30 * MIN : 6 * H, async () => {
    const q = new URLSearchParams({ settlementPoint: 'HB_HUBAVG', deliveryDateFrom: dash(list[0]), deliveryDateTo: dash(list.at(-1)), size: '1000' });
    const headers = { 'Ocp-Apim-Subscription-Key': c.key, Authorization: 'Bearer ' + await ercotToken(c) };
    const j = await fetchRetry('https://api.ercot.com/api/public-reports/np4-190-cd/dam_stlmnt_pnt_prices?' + q, { headers, timeout: 12000, tries: 1, as: async r => {
      const text = await r.text();
      if (/Incapsula/.test(text)) throw new Error('ERCOT refused this server (it answers only US addresses)');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return JSON.parse(text);
    } });
    const names = (j.fields || []).map(f => f.name), col = n => names.indexOf(n);
    const get1 = (row, n) => Array.isArray(row) ? row[col(n)] : row[n];
    const byDay = new Map();
    for (const row of j.data || []) {
      const d = String(get1(row, 'deliveryDate')).replaceAll('-', ''), he = parseInt(get1(row, 'hourEnding'), 10), p = +get1(row, 'settlementPointPrice');
      if (!/^\d{8}$/.test(d) || !Number.isFinite(he) || !Number.isFinite(p)) continue;
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push([he, get1(row, 'DSTFlag') === true || /^(y|true)$/i.test(String(get1(row, 'DSTFlag'))) ? 1 : 0, p]);
    }
    const rows = [];
    for (const [d, hs] of byDay) {
      const m0 = midnight(d, ERCOT_TZ);
      hs.sort((a, b) => a[0] - b[0] || a[1] - b[1]).forEach(([, , p], i) => rows.push([m0 + i * H, p]));
    }
    return rows;
  }).then(rows => ({ rows, failed: [] })));
}

function within(p, ms) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(no, ms, new Error(`took over ${ms / 1000} s`)); })]).finally(() => clearTimeout(timer));
}

// t: the moment the map shows (ms), or null for now. Never throws. partial lists requests that failed and may work next
// time; a market that cannot be read at all with what we have (ERCOT, PJM without a key) is only in notes.
export async function isoPrices(t) {
  const at = t ?? Date.now(), from = at - BEFORE, to = at + AFTER;
  const sources = [['CAISO', caiso], ['NYISO', nyiso], ['SPP', spp]];
  // Only enable feeds with display restrictions after obtaining permission.
  if (process.env.MISO_PRICES === '1') sources.push(['MISO', miso]);
  if (process.env.ISONE_PRICES === '1') sources.push(['ISO-NE', isone]);
  const notes = [];
  if (ercotCreds()) sources.push(['ERCOT', ercot]); else notes.push('No price for ERCOT: its data needs an API account.');
  if (pjmKey()) sources.push(['PJM', pjm]); else notes.push('No price for PJM: its data needs a subscription key.');
  const out = { prices: {}, currency: {}, priceKind: {}, notes, partial: [] };
  const got = await Promise.allSettled(sources.map(([, fn]) => within(fn(at, from, to), BUDGET)));
  got.forEach((g, i) => {
    const name = sources[i][0];
    if (g.status === 'rejected') { out.partial.push(`${name} prices: ${g.reason.message}`); notes.push(`No ${name} prices just now.`); return; }
    for (const why of new Set(g.value.failed)) out.partial.push(`${name} prices: ${why}`);
    for (const [zone, { rows, kind }] of Object.entries(g.value.zones)) {
      const m = new Map(rows.filter(([s, p]) => s >= from && s <= to && Number.isFinite(p)).map(([s, p]) => [s, round(p)]));
      if (!m.size) continue;
      out.prices[zone] = [...m].sort((x, y) => x[0] - y[0]);
      out.currency[zone] = 'USD';
      out.priceKind[zone] = kind;
    }
  });
  return out;
}
