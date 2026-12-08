// Gas storage and LNG terminals across Europe, each at the position its operator reports, from GIE's transparency
// platforms. Not a country module (the name is not two letters): server.mjs serves it at /api/gas-storage.
//
//   respond()  -> { t, day, source, storage: [site], lng: [site], countries: { cc: {...} }, notes[] }
//     storage site: { id, name, cc, operator, type, x, y, posFrom?, twh, full, inj, wd, wgv, status }
//                   posFrom: the retired entry whose position stands in (see facilities())
//                   twh gas in storage and wgv working gas volume in TWh; full in %; inj and wd GWh/d on the gas day
//                   type DSR depleted field, ASR aquifer, ASF salt cavern, SRC rock cavern, GRP a virtual storage group
//     lng site:     { id, name, cc, operator, type, x, y, sendOut, gwh, dtmi, full, dtrs, status }
//                   sendOut GWh/d into the grid; gwh LNG in the tanks and dtmi tank capacity, GWh; dtrs send-out
//                   capacity, GWh/d; type LAND or FSRU (floating)
//     countries:    { cc: { twh, wgv, full, inj, wd } } storage per country, as GIE totals it
//
// Sources: AGSI+ (agsi.gie.eu, storage) and ALSI (alsi.gie.eu, LNG), GIE's API manual v013 (6 March 2025). Free, with a
// personal key sent as the x-key header. The figures are what each storage and LNG operator reports under REMIT, for the
// gas day before (06:00 to 06:00 CET), published at 19:30 CET and again at 23:00. Positions are the operators' own
// latitude and longitude. Terms: GIE must be named as the source, or it can disable the key; the page says "GIE AGSI+ /
// ALSI". More than 60 calls a minute puts the key in a 60-second queue and repeat offenders are banned, so this asks for
// two documents per platform (the latest gas day, then the whole tree for it), one call at a time, and keeps them an hour.
//
// The key, first found of:
//   1. GIE_KEY in the environment;
//   2. systemd's credential directory (deploy/setup.sh passes /etc/power-flow/gie.key as credential "gie");
//   3. a file `gie.key` at the repository root (git-ignored), for running locally.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bad, nap, numeric } from './util.mjs';
import { lastGoodMemo } from './nordic.mjs';

const H = 3600000;
const memo = lastGoodMemo('gie', 8);
const tryRead = f => { try { return readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const key = () => process.env.GIE_KEY?.trim()
  || (process.env.CREDENTIALS_DIRECTORY && tryRead(path.join(process.env.CREDENTIALS_DIRECTORY, 'gie')))
  || tryRead(new URL('../gie.key', import.meta.url));

// ---------- the map's frame (scripts/eu_proj.mjs, copied: scripts/ is not deployed). Lambert azimuthal equal-area on
// GRS80, centred on 52°N 2°E, km, y down.
const D = Math.PI / 180, A = 6378137, E2 = 0.00669438002290, E = Math.sqrt(E2), LAT0 = 52 * D, LON0 = 2 * D;
const q = s => (1 - E2) * (s / (1 - E2 * s * s) - Math.log((1 - E * s) / (1 + E * s)) / (2 * E));
const QP = q(1), RQ = A * Math.sqrt(QP / 2), B1 = Math.asin(q(Math.sin(LAT0)) / QP);
const DD = A * (Math.cos(LAT0) / Math.sqrt(1 - E2 * Math.sin(LAT0) ** 2)) / (RQ * Math.cos(B1));
export function ll(lat, lon) {
  const b = Math.asin(q(Math.sin(lat * D)) / QP), dl = lon * D - LON0;
  const BB = RQ * Math.sqrt(2 / (1 + Math.sin(B1) * Math.sin(b) + Math.cos(B1) * Math.cos(b) * Math.cos(dl)));
  const x = BB * DD * Math.cos(b) * Math.sin(dl), y = (BB / DD) * (Math.cos(B1) * Math.sin(b) - Math.sin(B1) * Math.cos(b) * Math.cos(dl));
  return [Math.round(x / 100) / 10, Math.round(-y / 100) / 10];
}

// ---------- GIE: one call at a time, 1.5 s apart; a 429 waits out GIE's 60-second queue, once
let line = Promise.resolve(), lastCall = -Infinity;
function gie(host, query) {
  const run = async () => {
    const k = key();
    if (!k) throw bad('no GIE key (GIE_KEY, credential "gie" or gie.key)');
    for (let i = 0; ; i++) {
      await nap(Math.max(0, lastCall + 1500 - Date.now()));
      let r;
      try { r = await fetch(`https://${host}.gie.eu/api?${query}`, { headers: { 'x-key': k, 'User-Agent': 'power-flow map', Accept: 'application/json' }, signal: AbortSignal.timeout(45000) }); }
      catch (e) { throw bad(`${e.message} from GIE ${host.toUpperCase()}`); }
      finally { lastCall = Date.now(); }
      if (r.status === 429 && i < 1) { await r.text(); await nap(61000); continue; }
      if (!r.ok) throw bad(`GIE ${host.toUpperCase()} answered ${r.status}`);
      return r.json();
    }
  };
  const p = line.then(run, run);
  line = p.catch(() => {});
  return p;
}

// ENTSOG's codes, as in data/gas.json: Britain is UK. GIE files Britain twice: "GB" under EU for data up to 30 Dec 2020,
// "GB*" under Non-EU since; the old entries report nothing now, so they drop out with the other empty ones.
const cc = c => (c === 'GB' || c === 'GB*' ? 'UK' : c);
const label = s => String(s).replace(/\s*\(Post-Brexit\)\s*$/, '');
const n = numeric, r1 = v => (v == null ? null : Math.round(v * 10) / 10);
// the facilities of a GIE tree (type > country > company > facility), each with its country and operator; a facility
// that reports nothing that day (status N, every figure "-": the "historical data prior to…" entries) is left out. ALSI's
// "Additional Information" branch (AI) is left out too: its one entry, Spain's virtual balancing tank (TVB), is the
// commercial sum of the Spanish terminals listed under EU, so drawing it would count them twice.
//
// Position: the operator's latitude and longitude. A few current entries come with 0, 0 (2026-12-06: GSD's group, Kraak,
// the TEP hub, Panigaglia), while the same site's retired entry in that country still has its position; that one is used:
// an entry whose name starts the same ("UGS Kraak (historical data…)"), or one named in a group's brackets ("TEP Storage
// Hub (Allmenhausen, Kirchheiligen)" takes "UGS Allmenhausen"). A site with no position at all is left out and named in
// `unplaced`.
export function facilities(tree, unplaced = []) {
  const out = [], base = s => String(s).split(/\s*(?:\(|\/\/)/)[0].trim().toLowerCase();
  for (const t of tree.data || []) if (String(t.code).toLowerCase() !== 'ai') for (const c of t.children || []) {
    const all = (c.children || []).flatMap(co => (co.children || []).map(f => ({ f, co })));
    const placed = all.filter(({ f }) => +f.latitude && +f.longitude);
    for (const { f, co } of all) {
      if (f.status === 'N') continue;
      let pos = +f.latitude && +f.longitude ? f : null;
      if (!pos) {
        const named = (/\(([^)]*)\)/.exec(f.name)?.[1] || '').split(/,|&| and /).map(x => x.trim().toLowerCase()).filter(x => x.length > 3);
        pos = placed.find(p => p.f !== f && base(p.f.name) === base(f.name))?.f
          || placed.find(p => p.f !== f && named.some(x => base(p.f.name).endsWith(x)))?.f || null;
      }
      if (!pos) { unplaced.push(label(f.name)); continue; }
      out.push({ f: pos === f ? f : { ...f, latitude: pos.latitude, longitude: pos.longitude }, cc: cc(c.code), operator: co.name, from: pos === f ? null : label(pos.name) });
    }
  }
  return out;
}
export function storageSite({ f, cc, operator, from }) {
  const [x, y] = ll(+f.latitude, +f.longitude);
  return { id: f.code, name: label(f.name), cc, operator, type: f.type || null, x, y, ...(from ? { posFrom: from } : {}), twh: n(f.gasInStorage), full: n(f.full),
    inj: n(f.injection), wd: n(f.withdrawal), wgv: n(f.workingGasVolume), status: f.status };
}
export function lngSite({ f, cc, operator, from }) {
  const [x, y] = ll(+f.latitude, +f.longitude), gwh = n(f.inventory?.gwh), dtmi = n(f.dtmi?.gwh);
  return { id: f.code, name: label(f.name), cc, operator, type: f.type || null, x, y, ...(from ? { posFrom: from } : {}), sendOut: n(f.sendOut), gwh, dtmi,
    full: gwh != null && dtmi ? r1(100 * gwh / dtmi) : null, dtrs: n(f.dtrs), status: f.status };
}
export function countries(tree) {
  const out = {};
  for (const t of tree.data || []) if (String(t.code).toLowerCase() !== 'ai') for (const c of t.children || []) {
    if (n(c.workingGasVolume) == null) continue;
    out[cc(c.code)] = { twh: n(c.gasInStorage), wgv: n(c.workingGasVolume), full: n(c.full), inj: n(c.injection), wd: n(c.withdrawal) };
  }
  return out;
}

// the latest gas day a platform has published, then the whole tree for it
async function latest(host) {
  const head = await gie(host, 'type=eu&size=1');
  const day = head?.gas_day;
  if (!/^\d{4}-\d\d-\d\d$/.test(day || '')) throw bad(`GIE ${host.toUpperCase()} sent no gas day`);
  const tree = await gie(host, `date=${day}`);
  if (!Array.isArray(tree?.data) || !tree.data.length) throw bad(`GIE ${host.toUpperCase()} sent no data for ${day}`);
  return { day, tree };
}

export const respond = () => memo('latest', H, async () => {
  const s = await latest('agsi'), l = await latest('alsi');
  const unplaced = [], storage = facilities(s.tree, unplaced).map(storageSite), lng = facilities(l.tree, unplaced).map(lngSite);
  if (!storage.length && !lng.length) throw bad('GIE sent no facilities');
  const notes = [];
  if (unplaced.length) notes.push(`no position from GIE, not drawn: ${unplaced.join('; ')}`);
  if (s.day !== l.day) notes.push(`storage is for gas day ${s.day}, LNG for ${l.day}`);
  return { t: Date.now(), day: s.day, source: 'GIE AGSI+ / ALSI (agsi.gie.eu, alsi.gie.eu)', storage, lng, countries: countries(s.tree), notes };
});
