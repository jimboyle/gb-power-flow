// The U.S. Energy Information Administration's open data API (api.eia.gov, v2). Every EIA call in the North America
// modules goes through here. Not a country module.
//
// Source and licence: EIA data are U.S. government works, public domain; EIA asks to be credited ("Source: U.S. Energy
// Information Administration"). https://www.eia.gov/about/copyrights_reuse.php
//
// Key: env EIA_KEY or a file named by EIA_KEY_FILE, else the systemd credential "eia" ($CREDENTIALS_DIRECTORY/eia, from /etc/power-flow/eia.key on the
// server), else eia.key at the repo root (git-ignored), else EIA's public DEMO_KEY, which allows only a few dozen calls an
// hour per address: enough to develop with, not to serve the map. Never print the key; errors name the route only.
//
// User-Agent: Akamai in front of api.eia.gov has answered 403 to some generic agents (node, Mozilla/5.0) and 200 to this
// one, which names the map. 429 means the key's budget is spent (DEMO_KEY: about 30 an hour, 50 a day, per address).
//
// Rate: EIA allows about 5 requests a second and 9,000 an hour per key. We stay far below: one request at a time, at
// least EIA_GAP_MS apart (default 400 ms), and at most EIA_PER_HOUR an hour (default 1,500; 25 with DEMO_KEY).
//
// Development cache: with EIA_CACHE=1, each reply is also kept on disk under inputs/na/eia-cache/ for EIA_CACHE_MIN
// minutes (default 60), so a module can be rebuilt and re-run without spending DEMO_KEY calls. Never set on the server.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readKey = f => { try { return fs.readFileSync(f, 'utf8').trim() || null; } catch { return null; } };
const KEY = process.env.EIA_KEY || (process.env.EIA_KEY_FILE && readKey(process.env.EIA_KEY_FILE)) ||
  (process.env.CREDENTIALS_DIRECTORY && readKey(path.join(process.env.CREDENTIALS_DIRECTORY, 'eia'))) || readKey(path.join(ROOT, 'eia.key')) || 'DEMO_KEY';
export const demo = KEY === 'DEMO_KEY';
const GAP = +process.env.EIA_GAP_MS || 400, PER_HOUR = +process.env.EIA_PER_HOUR || (demo ? 25 : 1500);
const CACHE = process.env.EIA_CACHE === '1' ? path.join(ROOT, 'inputs/na/eia-cache') : null, CACHE_MIN = +process.env.EIA_CACHE_MIN || 60;

const sent = [];   // times of the last hour's requests
let chain = Promise.resolve(), last = 0;
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

// One GET, queued behind the others. url: full URL without the key.
function queued(url, label) {
  const run = chain.then(async () => {
    const now = Date.now();
    while (sent.length && now - sent[0] > 36e5) sent.shift();
    if (sent.length >= PER_HOUR) throw bad(`EIA hourly call budget spent (${PER_HOUR}${demo ? ', DEMO_KEY' : ''}) for ${label}`);
    const wait = last + GAP - now; if (wait > 0) await nap(wait);
    last = Date.now(); sent.push(last);
    const sep = url.includes('?') ? '&' : '?';
    const r = await fetch(url + sep + 'api_key=' + encodeURIComponent(KEY), { headers: { 'User-Agent': 'power-flow-map/1.0 (+https://trath.io)' }, signal: AbortSignal.timeout(25000) });
    const text = await r.text();
    if (!r.ok) throw bad(`HTTP ${r.status} from EIA ${label}${r.status === 429 ? ' (rate limit)' : ''}`);
    let j; try { j = JSON.parse(text); } catch { throw bad(`EIA ${label} answered with something other than JSON`); }
    if (j.error) throw bad(`EIA ${label}: ${String(j.error).replace(KEY, '…').slice(0, 200)}`);
    // Cache only public rows and counts, never request metadata.
    return { response: { data: j.response?.data, total: j.response?.total } };
  });
  chain = run.catch(() => {});
  return run;
}

// Build the v2 query string. params: { frequency, data: ['value'], facets: { respondent: ['CISO'] }, start, end,
// sort: [['period', 'desc']], length, offset }
function query(params) {
  const q = [];
  const add = (k, v) => q.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  if (params.frequency) add('frequency', params.frequency);
  (params.data || []).forEach((d, i) => add(`data[${i}]`, d));
  for (const [f, vs] of Object.entries(params.facets || {})) for (const v of vs) add(`facets[${f}][]`, v);
  if (params.start) add('start', params.start);
  if (params.end) add('end', params.end);
  (params.sort || []).forEach(([c, d], i) => { add(`sort[${i}][column]`, c); add(`sort[${i}][direction]`, d); });
  add('offset', params.offset || 0);
  add('length', params.length || 5000);
  return q.join('&');
}

// rows of one v2 data route, all pages. route: 'electricity/rto/region-data' (no leading slash, no /data).
// maxRows guards against a query that would page for ever.
export async function eiaRows(route, params = {}, { maxRows = 50000 } = {}) {
  const rows = [];
  for (let offset = 0; ; ) {
    const url = `https://api.eia.gov/v2/${route}/data/?${query({ ...params, offset })}`;
    const j = await cached(url, () => queued(url, route));
    const page = j.response?.data || [];
    rows.push(...page);
    const total = +j.response?.total || 0;
    offset += page.length;
    if (!page.length || offset >= total || rows.length >= maxRows) break;
  }
  return rows;
}

async function cached(url, fn) {
  if (!CACHE) return fn();
  const f = path.join(CACHE, createHash('sha256').update(url).digest('hex').slice(0, 24) + '.json');
  try { const s = fs.statSync(f); if (Date.now() - s.mtimeMs < CACHE_MIN * 60000) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  const j = await fn();
  try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(f, JSON.stringify(j)); } catch {}
  return j;
}

// EIA's hourly periods: 'YYYY-MM-DDTHH' in UTC (with the UTC timezone facet absent, region-data periods are UTC and
// mark the END of the hour, as EIA-930 does). These convert to and from epoch ms of the hour's START.
export const periodToStart = p => Date.parse(p.length === 13 ? p + ':00:00Z' : p) - 36e5;
export const startToPeriod = ms => new Date(ms + 36e5).toISOString().slice(0, 13);

// Public Hourly Electric Grid Monitor. The same EIA-930 reports, without an API key.
// Each query covers the whole map. Interchange returns every pair in a flat data object.
export async function monitor(kind, codes, start, end) {
  const route = {region:'region_data', fuel:'region_data_by_fuel_type', flow:'interchange'}[kind];
  const types = {region:['D','NG','TI'], fuel:['NG_BY_FUEL'], flow:['ID']}[kind];
  const date = p => p.slice(5,7) + p.slice(8,10) + p.slice(0,4) + ' ' + p.slice(11) + ':00:00';
  const params = new URLSearchParams({start:date(start), end:date(end), frequency:'hourly', timezone:'UTC'});
  types.forEach((v,i) => params.set('type[' + i + ']', v));
  codes.forEach((v,i) => params.set('respondent[' + i + ']', v));
  const url = 'https://www.eia.gov/electricity/930-api/' + route + '/data?' + params;
  const j = await cached(url, async () => {
    const r = await fetch(url, {headers:{'User-Agent':'power-flow-map/1.0 (+https://trath.io)'}, signal:AbortSignal.timeout(18000)});
    if (!r.ok) throw bad('EIA Grid Monitor ' + route + ' HTTP ' + r.status);
    return r.json();
  });
  const rows = (j[0] || j).data;
  if (!Array.isArray(rows)) throw bad('Unexpected EIA Grid Monitor reply for ' + route);
  const own = new Set(codes);
  return rows.filter(r => own.has(r.RESPONDENT_ID)).map(r => {
    const stamp = r.TIMESTAMP_; // MM/DD/YYYY HH:mm:ss, UTC hour ending
    const period = stamp.slice(6,10)+'-'+stamp.slice(0,2)+'-'+stamp.slice(3,5)+'T'+stamp.slice(11,13);
    return {period, respondent:r.RESPONDENT_ID, fromba:r.RESPONDENT_ID, toba:r.TO_RESPONDENT_ID,
      type:r.TYPE_ID, fueltype:r.FUEL_TYPE_ID, value:r.VAL};
  });
}

// Public EIA Natural Gas bulk release. The archive is refreshed by the caller every six hours.
export async function naturalGas() {
  const r = await fetch('https://www.eia.gov/opendata/bulk/NG.zip', {
    headers: { 'User-Agent': 'power-flow-map/1.0 (+https://trath.io)' }, signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw bad('EIA NG.zip HTTP ' + r.status);
  const { unzip } = await import('./zip.mjs');
  const file = unzip(Buffer.from(await r.arrayBuffer())).find(([name]) => name === 'NG.txt');
  if (!file) throw bad('EIA NG.txt missing');
  return file[1];
}
