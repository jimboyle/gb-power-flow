// North America checks (docs/NA.md). Live: calls each module's respond() against the real sources and checks the reply
// and the geo file.
//   node test/na/check.mjs [cc ...] [--t=<ms>] [--geo-only] [--print]
// A country's own limits go in test/na/<cc>.cfg.mjs: export default { demand: [lo, hi] (MW, per zone), maxGap: [0.15, why],
// noBalance: why, check(reply, geo) -> [problems] }.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parsePath } from '../../scripts/na_proj.mjs';

const FUELS = 'Wind Hydro Gas Nuclear Solar Biomass Oil Coal Storage Other'.split(' ');
const H = 3600000, MIN5 = 300000, MAX_GAP = 0.15;
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const root = new URL('../../', import.meta.url);
const NA_CC = ['us', 'ca', 'mx'];
const geoOf = cc => { try { return JSON.parse(fs.readFileSync(new URL(`data/na/geo-${cc}.json`, root), 'utf8')); } catch { return null; } };
const zoneOwner = new Map(); for (const cc of NA_CC) for (const z of Object.keys(geoOf(cc)?.zones || {})) zoneOwner.set(z, cc);

export function checkGeo(cc) {
  const g = geoOf(cc), out = [], bad = m => out.push('geo: ' + m);
  if (!g) return [`geo: data/na/geo-${cc}.json missing`];
  if (g.cc !== cc) bad(`cc is ${g.cc}`);
  if (!Array.isArray(g.view) || g.view.length !== 4) bad('no view box');
  const [x0, y0, x1, y1] = g.view || [0, 0, 0, 0];
  for (const [z, q] of Object.entries(g.zones)) {
    if (!/^_[A-Z0-9]+$/.test(z)) bad(`zone key ${z}`);
    if (!q.d?.startsWith('M')) { bad(`${z} has no outline`); continue; }
    if (!q.name || !q.slug) bad(`${z} has no name or slug`);
    if (q.island) continue;
    const inside = parsePath(q.d).reduce((v, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > q.cy) !== (by > q.cy) && q.cx < (bx - ax) * (q.cy - ay) / (by - ay) + ax ? !o : o; }, v), false);
    if (!inside) bad(`${z} label point is outside its outline`);
  }
  const ids = new Set((g.units || []).map(u => u[0]));
  if (ids.size !== (g.units || []).length) bad('station ids are not unique');
  for (const u of g.units || []) {
    if (!g.zones[u[3]] || !FUELS.includes(u[4]) || !(u[6] > 0)) bad(`station ${u[5]}: zone ${u[3]}, fuel ${u[4]} or capacity ${u[6]}`);
    if (!(u[1] >= x0 - 50 && u[1] <= x1 + 50 && u[2] >= y0 - 50 && u[2] <= y1 + 50)) bad(`station ${u[5]} is outside the view`);
  }
  for (const [z, caps] of Object.entries(g.cap || {})) {
    if (!g.zones[z]) bad(`capacity for unknown zone ${z}`);
    for (const f in caps) if (!FUELS.includes(f)) bad(`capacity fuel ${f}`);
    for (const f of FUELS) { const drawn = sum((g.units || []).filter(u => u[3] === z && u[4] === f).map(u => u[6])); if (f in caps && drawn > (caps[f] || 0) * 1.05 + 1) bad(`${z} drawn ${f} ${Math.round(drawn)} MW exceeds installed ${caps[f]}`); }
  }
  for (const l of g.lines || []) if (!g.zones[l.zone]) bad(`line ${l.label} from unknown zone ${l.zone}`);
  return out;
}

export function checkReply(cc, d, cfg, asked) {
  const g = geoOf(cc), out = [], bad = m => out.push(m);
  (function walk(v, at) {
    if (typeof v === 'number') { if (!Number.isFinite(v)) bad(`${at} is ${v}`); }
    else if (v && typeof v === 'object') for (const k in v) walk(v[k], `${at}.${k}`);
    else if (v === undefined) bad(`${at} is undefined`);
  })(d, 'reply');
  if (!(d.t % MIN5 === 0 && d.t <= asked && asked - d.t <= (cfg.maxAgeHours ?? 6) * H)) bad(`t ${stamp(d.t)} is not a 5-minute mark within the reporting window before ${stamp(asked)}`);
  if (typeof d.source !== 'string' || !d.source) bad('no source');
  if (!d.zones || !Array.isArray(d.borders) || !d.prices || !d.units || !Array.isArray(d.notes) || d.national === undefined) return [...out, 'the reply is not in the shape of docs/NA.md'];
  const zones = Object.keys(d.zones);
  for (const [z, q] of Object.entries(d.zones)) {
    if (!g.zones[z]) bad(`zones: unknown zone ${z}`);
    if (!('demand' in q) || !('gen' in q) || !(q.charge >= 0)) bad(`${z}: demand, gen or charge missing or negative`);
    if (q.demand !== null && cfg.demand && !(q.demand >= cfg.demand[0] && q.demand <= cfg.demand[1])) bad(`${z} demand ${q.demand} MW is outside ${cfg.demand.join(' to ')}`);
    if (q.t !== undefined && !(q.t <= d.t && d.t - q.t <= 48 * H)) bad(`${z}.t ${stamp(q.t)} is not within 48 h before t`);
    if (q.gen) for (const [f, v] of Object.entries(q.gen)) if (!FUELS.includes(f) || !(v >= 0)) bad(`${z} gen ${f} = ${v}`);
    if (q.demand !== null && q.demand > 0 && q.gen && !cfg.noBalance) {
      // EIA publishes the zone total before the pairwise measurements. Compare the same hour.
      if (q.netGeneration!=null && Math.abs(sum(Object.values(q.gen))-q.charge-q.netGeneration)>0.05*Math.abs(q.netGeneration)+30)
        bad(z+' fuel mix disagrees with reported net generation');
      if (q.netImport==null && d.flowsAt!==undefined && d.flowsAt!==(q.t??d.t)) continue;
      const flows = q.netImport ?? (sum(d.borders.filter(b => b.zone === z).map(b => b.mw)) + sum((d.internal || []).map(([a, b, mw]) => (b === z ? mw : a === z ? -mw : 0))));
      const gap = sum(Object.values(q.gen)) - q.charge - q.demand + flows, limit = cfg.maxGap?.[0] ?? MAX_GAP;
      if (!(Math.abs(gap) <= limit * q.demand + 30)) bad(`${z} does not balance: gen ${Math.round(sum(Object.values(q.gen)))} − charge ${q.charge} − demand ${q.demand} + flows ${Math.round(flows)} = ${Math.round(gap)} MW (${(100 * gap / q.demand).toFixed(1)}%, limit ${100 * limit}%)`);
    }
  }
  for (const b of d.borders) {
    if (b.zone !== null && !g.zones[b.zone]) bad(`borders: unknown zone ${b.zone}`);
    const toOk = /^[A-Z]{2}$/.test(b.to) || (b.to?.startsWith('_') && zoneOwner.has(b.to) && zoneOwner.get(b.to) !== cc);
    if (!toOk) bad(`border to ${b.to}`);
    if (!Number.isFinite(b.mw) || !['metered', 'scheduled'].includes(b.kind)) bad(`border to ${b.to}: ${b.mw} ${b.kind}`);
  }
  for (const [a, b, mw] of d.internal || []) { if (!g.zones[a] || !g.zones[b]) bad(`internal ${a} to ${b}: unknown zone`); if (!Number.isFinite(mw)) bad(`internal ${a} to ${b}: ${mw}`); }
  for (const [z, rows] of Object.entries(d.prices)) {
    if (!g.zones[z]) bad(`prices: unknown zone ${z}`);
    rows.forEach((r, i) => { if (r.length !== 2 || !(r[0] % MIN5 === 0) || (i && r[0] <= rows[i - 1][0])) bad(`prices.${z}[${i}] out of order or wrong shape`);
      if (r[1] !== null && !(r[1] >= -1000 && r[1] <= 10000)) bad(`prices.${z}[${i}] = ${r[1]}`); });
  }
  for (const z of Object.keys(d.prices)) if (!d.currency?.[z]) bad(`prices.${z} has no currency`);
  const units = new Map((g.units || []).map(u => [u[0], u]));
  for (const [id, v] of Object.entries(d.units)) { const u = units.get(id); if (!u) bad(`unit ${id} not in the geo file`); else if (!(v >= 0 && v <= u[6] * 1.15)) bad(`unit ${u[5]}: ${v} MW against ${u[6]} MW`); }
  return [...out, ...(cfg.check?.(d, g) || [])];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), opt = k => args.find(a => a.startsWith(`--${k}`)), ccs = args.filter(a => !a.startsWith('--'));
  const tArg = opt('t=') ? +opt('t=').slice(4) : null;
  let fail = 0;
  for (const cc of ccs.length ? ccs : NA_CC.filter(c => fs.existsSync(new URL(`server/na/${c}.mjs`, root)))) {
    const problems = checkGeo(cc);
    const limits = new URL(`test/na/${cc}.cfg.mjs`, root);
    const cfg = fs.existsSync(limits) ? (await import(limits.href)).default : {};
    if (!opt('geo-only')) {
      const asked = tArg ?? Date.now(), t0 = Date.now();
      try {
        const m = await import(new URL(`server/na/${cc}.mjs`, root).href), d = await m.respond(tArg, {});
        if (opt('print')) console.log(JSON.stringify(d, null, 1).slice(0, 4000));
        problems.push(...checkReply(cc, d, cfg, asked));
        console.log(`${cc}: t ${stamp(d.t)}, ${Object.keys(d.zones).length} zones, ${d.borders.length} borders, ${(d.internal || []).length} internal, ${Object.keys(d.prices).length} priced, ${Date.now() - t0} ms`);
      } catch (e) { problems.push(`respond threw: ${e.stack || e.message}`); }
    }
    for (const p of problems) console.log(`  ${cc}: ${p}`);
    console.log(problems.length ? `FAIL ${cc} (${problems.length})` : `ok ${cc}`);
    fail += problems.length > 0;
  }
  process.exit(fail ? 1 : 0);
}
