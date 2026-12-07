// The checks, written once (docs/COUNTRY.md). test/run.mjs and test/record.mjs use them.
import fs from 'node:fs';
import { parsePath } from '../scripts/eu_proj.mjs';

const QH = 900000, H = 3600000;
const FUELS = 'Wind Hydro Gas Nuclear Solar Biomass Oil Coal Storage Other'.split(' ');
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const ccOf = k => (k.startsWith('_') ? k.slice(1, 3) : k);   // '_DK1' and 'DK' name the same neighbour
const read = f => JSON.parse(fs.readFileSync(new URL(`../data/${f}`, import.meta.url), 'utf8'));
const geos = new Map();
export const geoOf = cc => (geos.has(cc) ? geos : geos.set(cc, read(`geo-${cc}.json`))).get(cc);
const tryGeo = cc => { try { return geoOf(cc); } catch { return null; } };   // France has no geo-fr.json (it predates the contract)

export const COUNTRIES = fs.readdirSync(new URL('../server/', import.meta.url))
  .map(f => /^([a-z]{2})\.mjs$/.exec(f)?.[1]).filter(Boolean).concat('fr').sort();

// ---------- per country. demand: the plausible MW range of a zone. maxGap: where the 15% balance limit cannot hold.
// check(reply, geo, case) and extra(reply, module) run on every reply. drift(reply, module) runs only with --live: it
// compares with a second publisher and prints what differs, without failing the run.
const MAX_GAP = 0.15;
const MAX_UNIT = 1.1;   // metered station output, against its drawn capacity
export const COUNTRY = {
  at: { demand: [3000, 14000] },
  be: { demand: [4000, 18000], maxGap: [0.25, "Elia's total load counts local generation its by-fuel figures leave out, and live fuels can be hours old"] },
  bg: { demand: [2000, 10000] },
  // ENTSO-E's generation figures appear to leave out part of the oil-fired plant (the module's own note): a steady ~20% shortfall
  cy: { demand: [200, 1600], maxGap: [0.25, 'part of the oil-fired plant is missing from ENTSO-E generation'] },
  cz: { demand: [3500, 13500] },
  de: {
    demand: [1000, 45000],
    // SMARD publishes no flows between the four control areas: internal paths are estimates, so no zone can balance. Germany can
    noBalance: 'no published flows between the four control areas',
    // SMARD's metered block output is trusted as published; the drawn capacities are JRC 2019 and predate uprates (Wehr A9 runs 1.7x)
    maxUnit: [1.75, 'SMARD metered output against JRC 2019 drawn capacity'],
    check(d) {
      const gap = sum(Object.values(d.zones).map(q => sum(Object.values(q.gen || {})) - (q.charge || 0) - (q.demand ?? 0))) + sum(d.borders.map(b => b.mw));
      const demand = d.national.demand;
      return Math.abs(gap) <= 0.20 * demand ? [] : [`Germany does not balance: ${Math.round(gap)} MW (${(100 * gap / demand).toFixed(1)}%, limit 20%)`];
    },
  },
  // demand = production + exchange by construction, and it includes the Viking Link export the borders leave out (Elexon meters Britain's links)
  dk: { demand: [300, 8000], capped: true, noBalance: 'circular by construction, plus Viking Link counted in demand but not in borders' },
  ee: { demand: [300, 2000] },
  es: {
    demand: [15000, 48000],
    extra(reply, es) {
      const out = [];
      const at = s => es.stampToMs(s), utc = s => Date.parse(s);
      if (at('2026-10-25 2A:00') !== utc('2026-10-25T00:00Z') || at('2026-10-25 2B:00') !== utc('2026-10-25T01:00Z')) out.push("REE's repeated autumn hour is misread");
      if (at('2026-10-25 03:00') !== utc('2026-10-25T02:00Z') || at('2026-03-29 01:55') !== utc('2026-03-29T00:55Z') || at('2026-03-29 03:00') !== utc('2026-03-29T01:00Z')) out.push('stamps around a clock change are misread');
      const f = es.figures({ dem: 30000, eol: 5000, nuc: 6000, gf: 0, car: 0, cc: 15000, hid: 8000, sol: 0, solFot: 0, solTer: 0, bio: 500, cogenResto: 2000, conb: 0, inter: -6500, icb: 0, impFra: 100, expFra: 0, impPor: 0, expPor: -3000, impMar: 0, expMar: -500, impAnd: 50, expAnd: 0 });
      const mw = to => f.borders.find(b => b.to === to).mw;
      if (mw('FR') !== -2950 || f.netImport !== -6500 || mw('AD') !== -50) out.push("a faulty France column must be rebuilt from the net exchange, and Andorra's counted as export");
      return out;
    },
  },
  fi: {
    demand: [5000, 17000],
    // Fingrid's figures for the moment of Statnett's national ones
    async drift(live, fi) {
      const f = await fi.respond((live.zones._FI.t ?? live.t) + QH - 1), out = [];
      if (Math.abs(f.zones._FI.demand / live.zones._FI.demand - 1) >= 0.05) out.push(`demand: Statnett ${live.zones._FI.demand}, Fingrid ${f.zones._FI.demand} MW`);
      for (const k of ['Nuclear', 'Hydro', 'Wind']) if (!(Math.abs(f.zones._FI.gen[k] - live.zones._FI.gen[k]) < Math.max(200, 0.1 * live.zones._FI.gen[k]))) out.push(`${k}: Statnett ${live.zones._FI.gen[k]}, Fingrid ${f.zones._FI.gen[k]} MW`);
      for (const x of live.borders) { const y = f.borders.find(y => y.to === x.to); if (y && Math.abs(x.mw) > 300 && Math.abs(y.mw) > 300 && Math.sign(x.mw) !== Math.sign(y.mw)) out.push(`flow with ${x.to} runs opposite ways: ${x.mw} and ${y.mw} MW`); }
      return out;
    },
  },
  fr: { france: true, down: 500 },   // franceResponse turns a failed fetch into 500, not 502
  gr: {
    demand: [2000, 12000],
    // the same hour in IPTO's two summary files, which the server does not use
    async extra(reply, gr) {
      if (!reply.source.includes('IPTO')) return [];
      const day = new Date(reply.t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Athens' }), i = Math.round((reply.t - gr.athensMidnight(day)) / H), out = [];
      const hourRows = async category => {
        const buf = await gr.iptoFile(category, day);
        if (!buf) return null;
        const got = {};
        let title = '';
        for (const r of gr.readXls(buf)[0].rows) { if (!r) continue; if (typeof r[1] === 'string' && /\(MWh\)/.test(r[1])) title = r[1].trim(); else if (/^\d\d-\d\d-\d{4}$/.test(r[0])) got[title] = r[1 + i]; }
        return got;
      };
      const flows = await hourRows('RealTimeSCADAImportsExports'), load = await hourRows('RealTimeSCADASystemLoad');
      if (!flows || !load) return out;
      for (const [name, to] of [['ALBANIA', 'AL'], ['FYROM', 'MK'], ['BULGARIA', 'BG'], ['TURKEY', 'TR'], ['ITALY', 'IT']]) {
        const ours = reply.borders.find(b => b.to === to)?.mw, theirs = flows[`${name} REALTIME NET (MWh)`];
        if (!(Math.abs(ours - theirs) <= 2)) out.push(`${to} flow ${ours} does not match IPTO's imports and exports file (${theirs})`);
      }
      const cable = (load['CRETE AC CABLES LOAD DEMAND (MWh)'] ?? 0) + (load['CRETE DC CABLES LOAD DEMAND (MWh)'] ?? 0);
      const theirs = load['NET LOAD WITHOUT CRETE (MWh)'] - cable;
      if (!(Math.abs(reply.zones._GR.demand - theirs) <= 3)) out.push(`demand ${reply.zones._GR.demand} does not match IPTO's system load file (${theirs})`);
      return out;
    },
  },
  hr: {
    demand: [900, 4500],
    extra(reply, hr) {
      return [['2026-12-04 21:49:24', '2026-12-04T20:51:00Z', '2026-12-04T20:49:24Z'], ['2026-07-01 12:00:00', '2026-07-01T10:01:00Z', '2026-07-01T10:00:00Z'],
        ['2026-10-25 02:30:00', '2026-10-25T00:31:00Z', '2026-10-25T00:30:00Z'], ['2026-10-25 02:30:00', '2026-10-25T01:31:00Z', '2026-10-25T01:30:00Z']]
        .filter(([s, now, want]) => hr.zagrebTime(s, Date.parse(now)) !== Date.parse(want)).map(([s, now]) => `Zagreb time ${s} seen at ${now} is misread`);
    },
  },
  hu: { demand: [3000, 11000], maxUnit: [1.15, 'Dunamenti 15 meters past its drawn capacity (170 MW against 154 MW drawn)'] },
  // Terna's published zonal supply and demand do not balance (the module notes the gap); small Calabria swings furthest (-46% seen live)
  it: { demand: [100, 40000], capped: true, maxGap: [0.5, "Terna's own zonal figures do not balance"] },
  lt: { demand: [700, 3500] },
  lu: { demand: [200, 1500] },
  lv: { demand: [200, 2000] },
  // Malta publishes no demand or generation: neither may be invented, and the one cable has a rating
  mt: {
    check: d => [
      ...(d.zones._MT.demand !== null || d.zones._MT.gen !== null ? ['demand or generation where none is published'] : []),
      ...(d.borders.length !== 1 || Math.abs(d.borders[0].mw) > 260 ? ["not one border within the cable's rating"] : []),
    ],
  },
  nl: { demand: [5000, 30000], capped: true, noBalance: 'no Dutch source gives border flows', maxUnit: [1.2, 'Maxima Centrale meters past its drawn capacity (507 MW against 437 MW drawn)'] },
  no: {
    demand: [100, 12000],
    // North Sea Link is counted in NO2's figures but not in the borders (Elexon meters it); the module says how much in a note
    gbNote: { zone: '_NO2', re: /North Sea Link: (\d+) MW (to|from) Great Britain/ },
    // after the link is added back, what is left is the skew between Statnett's zone figures and its flow snapshots (15% seen)
    maxGap: [0.2, "zone figures and flow snapshots of different times, North Sea Link added back"],
  },
  pl: {
    demand: [8000, 35000],
    maxUnit: [1.45, 'Biały Bór wind farm meters past its drawn capacity (92 MW against 65 MW drawn)'],
    // the exchange rate rule: PSE's złoty day-ahead price over the National Bank of Poland's rate is whole euro cents
    async drift() {
      const day = new Date(Date.now() - 72 * H).toISOString().slice(0, 10), since = new Date(Date.now() - 480 * H).toISOString().slice(0, 10);
      const pln = (await (await fetch('https://api.raporty.pse.pl/api/csdac-pln?' + new URLSearchParams({ $filter: `business_date eq '${day}'`, $first: '200' }))).json()).value;
      const rate = (await (await fetch(`https://api.nbp.pl/api/exchangerates/rates/a/eur/${since}/${day}/?format=json`)).json()).rates.filter(r => r.effectiveDate < day).at(-1);
      const off = sum(pln.map(r => { const c = r.csdac_pln / rate.mid * 100; return Math.abs(c - Math.round(c)); })) / pln.length;
      return off < 0.12 ? [] : [`PSE's ${day} prices are ${off.toFixed(3)} of a cent from whole cents at NBP's rate (a wrong rate gives about 0.25)`];
    },
    check(d, geo) {
      const out = [], at = new Map(geo.units.map(u => [u[0], u])), gen = d.zones._PL.gen || {};
      for (const f of FUELS) { const m = sum(Object.entries(d.units).filter(([id]) => at.get(id)?.[4] === f).map(([, v]) => v)); if (m > (gen[f] || 0) * 1.02 + 5) out.push(`metered ${f} stations (${m} MW) exceed the zone's ${gen[f] || 0} MW`); }
      if (d.notes.some(n => n.includes('no station for'))) out.push('a reporting PSE plant has no station');
      return out;
    },
  },
  pt: { demand: [2500, 12000] },
  // net import is Transelectrica's own figure, not our sum of the borders, so the two can disagree
  ro: {
    demand: [3000, 12000],
    // the station list (JRC, 2019) holds units Eurostat's installed-capacity figures count as shut: drawn Coal and Gas exceed them
    capSlack: 1.7,
    check(d) {
      const total = sum(d.borders.map(b => b.mw)), net = d.national.netImport;
      if (d.borders.every(b => b.kind === 'metered')) return Math.abs(total - net) <= Math.max(25, 0.05 * Math.abs(net)) ? [] : [`metered borders add to ${total} MW, net import is ${net} MW`];
      return d.notes.some(n => n.includes('schedules')) ? [] : ['scheduled borders without a note'];
    },
  },
  se: {
    demand: [100, 20000], capped: ['Hydro', 'Wind', 'Nuclear'],
    // eSett's preliminary day-after figures can disagree with the flows by gigawatts in one zone (SE3 -24% recorded; the module notes it)
    maxGap: [0.25, "eSett's preliminary figures do not balance across a day-old zone"],
    maxUnit: [1.15, 'Forsmark 1 is uprated past its drawn capacity (1105 MW against 986 MW drawn)'],
    // Energinet meters the two Danish cables too: if Statnett corrects its reversed signs, it shows here
    async drift(live) {
      const dk = await (await import('../server/dk.mjs')).respond(null);
      return ['_DK1', '_DK2'].flatMap(z => {
        const ours = live.borders.find(b => b.to === z).mw, theirs = -dk.borders.find(b => b.zone === z && b.to === 'SE').mw;
        return Math.abs(ours - theirs) <= Math.max(300, 0.4 * Math.abs(theirs)) ? [] : [`flow from ${z}: Statnett (sign turned) ${ours}, Energinet ${Math.round(theirs)} MW`];
      });
    },
  },
  si: {
    demand: [500, 3500],
    // the 25-hour day: BSP's quarter-hours (with 9B to 12B) must land where Borzen's UTC times put the same prices
    check(d, geo, name) {
      if (name !== 'dst') return [];
      const p = new Map(d.prices._SI);
      return [['2026-10-24T22:00Z', 193.4], ['2026-10-25T00:45Z', 214.54], ['2026-10-25T01:45Z', 184.83]]
        .filter(([at, v]) => p.get(Date.parse(at)) !== v).map(([at, v]) => `SIPX at ${at} is ${p.get(Date.parse(at))}, not ${v}`);
    },
  },
  sk: { demand: [1500, 6000] },
};

// ---------- the geo file: offline, once per country
export function checkGeo(cc) {
  if (COUNTRY[cc]?.france) return [];
  const g = geoOf(cc), out = [], bad = m => out.push('geo: ' + m), slack = COUNTRY[cc]?.capSlack ?? 1.05;
  const [x0, y0, x1, y1] = g.view, ids = new Set(g.units.map(u => u[0]));
  if (g.cc !== cc) bad(`cc is ${g.cc}`);
  for (const [z, q] of Object.entries(g.zones)) {
    if (!q.d?.startsWith('M')) { bad(`${z} has no outline`); continue; }
    if (q.island) continue;   // data-less islands are drawn but get no node: their cx, cy only places the country name
    const inside = parsePath(q.d).reduce((v, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > q.cy) !== (by > q.cy) && q.cx < (bx - ax) * (q.cy - ay) / (by - ay) + ax ? !o : o; }, v), false);
    if (!inside) bad(`${z} label point is outside its outline`);
  }
  if (ids.size !== g.units.length) bad('station ids are not unique');
  for (const u of g.units) {
    if (!g.zones[u[3]] || !FUELS.includes(u[4]) || !(u[6] > 0)) bad(`station ${u[5]}: zone, fuel or capacity`);
    const [x, y] = u.length > 7 ? [u[7], u[8]] : [u[1], u[2]];   // offshore wind: the landing point
    if (!(x >= x0 - 10 && x <= x1 + 10 && y >= y0 - 10 && y <= y1 + 10) && !/ in /.test(u[5])) bad(`station ${u[5]} is outside the view`);
  }
  for (const [z, caps] of Object.entries(g.cap || {})) {
    if (!g.zones[z]) bad(`capacity for unknown zone ${z}`);
    for (const f in caps) if (!FUELS.includes(f)) bad(`capacity fuel ${f}`);
    // only fuels the table counts: Norway's cap holds hydro and wind alone (build_no.mjs), its gas plants are drawn but not capped
    for (const f of FUELS) { const drawn = sum(g.units.filter(u => u[3] === z && u[4] === f).map(u => u[6])); if (f in caps && drawn > (caps[f] || 0) * slack + 1) bad(`${z} drawn ${f} (${Math.round(drawn)} MW) exceeds installed ${caps[f] || 0}`); }
  }
  for (const l of g.lines) if (!g.zones[l.zone]) bad(`line ${l.label} from unknown zone ${l.zone}`);
  for (const l of g.links || []) if (!g.zones[l[0]] || !g.zones[l[1]]) bad(`link ${l[3]} between unknown zones`);
  // shares split a border's flow across its drawn lines (src/countries.js weighs by share/sum). Two conventions:
  // one national figure split per neighbour country (de), or one figure per zone pair (se): either must cover fully
  for (const to of new Set(g.lines.map(l => ccOf(l.to)))) {
    const ls = g.lines.filter(l => ccOf(l.to) === to), s = sum(ls.map(l => l.share));
    if (Math.abs(s - 1) <= 1e-9) continue;
    for (const key of new Set(ls.map(l => `${l.zone}|${l.to}`))) { const p = sum(ls.filter(l => `${l.zone}|${l.to}` === key).map(l => l.share)); if (Math.abs(p - 1) > 1e-9) bad(`line shares to ${to} add to ${s}, and for ${key} to ${p}`); }
  }
  for (const key of ['a73', 'entsoe', 'ipto', 'pse']) for (const id of Object.values(g[key] || {})) if (!ids.has(id)) bad(`${key} table points at unknown station ${id}`);
  return out;
}

// ---------- a reply. asked: the t asked for, or the clock for a live call. offline: also check that prices cover the moment
export function checkReply(cc, d, { asked, offline, name }) {
  const cfg = COUNTRY[cc] || {}, out = [], bad = m => out.push(m);
  (function walk(v, at) {
    if (typeof v === 'number') { if (!Number.isFinite(v)) bad(`${at} is ${v}`); }
    else if (v && typeof v === 'object') for (const k in v) walk(v[k], `${at}.${k}`);
    else if (v === undefined) bad(`${at} is undefined`);
  })(d, 'reply');
  if (!(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H)) bad(`t ${stamp(d.t)} is not a quarter-hour within three hours before ${stamp(asked)}`);
  const series = (rows, at, lo, hi, width) => {
    rows.forEach((r, i) => {
      if (r.length !== width || !(r[0] % QH === 0) || (i && r[0] <= rows[i - 1][0])) bad(`${at}[${i}]: out of order, off the quarter-hour or wrong shape`);
      // an hour's slack below: ENTSO-E windows are rounded down to the hour, and Austria passes that hour through
      if (!(r[0] >= d.t - 51 * H && r[0] <= d.t + 26 * H)) bad(`${at}[${i}] is outside −50 h to +26 h`);
      for (const v of r.slice(1)) if (v !== null && !(v >= lo && v <= hi)) bad(`${at}[${i}] = ${v}`);
    });
  };
  if (cfg.france) return [...out, ...france(d, series)];

  const g = geoOf(cc), units = new Map(g.units.map(u => [u[0], u])), zones = Object.keys(d.zones || {});
  const known = (z, at) => { if (!g.zones[z]) bad(`${at}: unknown zone ${z}`); };
  const gens = (gen, at) => { for (const [f, v] of Object.entries(gen)) if (!FUELS.includes(f) || !(v >= 0)) bad(`${at} gen ${f} = ${v}`); };
  if (typeof d.source !== 'string' || !d.source) bad('no source');
  if (!zones.length || !Array.isArray(d.borders) || !d.prices || !d.imbalances || !d.units || !Array.isArray(d.notes) || d.national === undefined) return [...out, 'the reply is not in the shape of docs/COUNTRY.md'];
  for (const [z, q] of Object.entries(d.zones)) {
    known(z, 'zones');
    if (!('demand' in q) || !('gen' in q) || !(q.charge >= 0)) bad(`${z}: demand, gen or charge missing or negative`);
    // charging beyond the pumped-hydro and battery capacity would be a consumption series filed as charge (Bulgaria's bug)
    const chargeCap = (g.cap?.[z]?.Hydro || 0) + (g.cap?.[z]?.Storage || 0);
    if (q.charge > chargeCap + 20) bad(`${z} charge ${q.charge} MW exceeds the pumped-hydro and battery capacity ${chargeCap} MW`);
    if (q.demand !== null && cfg.demand && !(q.demand >= cfg.demand[0] && q.demand <= cfg.demand[1])) bad(`${z} demand ${q.demand} MW is outside ${cfg.demand.join(' to ')}`);
    if (q.t !== undefined && !(q.t <= d.t && d.t - q.t <= 36 * H)) bad(`${z}.t ${stamp(q.t)} is not within 36 h before t`);
    if (q.gen) {
      gens(q.gen, z);
      if (cfg.capped) for (const [f, v] of Object.entries(q.gen)) {
        if (Array.isArray(cfg.capped) ? !cfg.capped.includes(f) : f === 'Other' || f === 'Storage') continue;
        if (v > (g.cap[z]?.[f] || 0) * 1.15 + 50) bad(`${z} ${f} ${v} MW exceeds installed ${g.cap[z]?.[f] || 0} MW`);
      }
    }
    // the hard balance limit: a note does not excuse it
    if (q.demand !== null && q.gen && !cfg.noBalance) {
      // a one-zone country with no flow per border (Latvia, past) balances against its published net import
      const mine = d.borders.filter(b => b.zone === z || (b.zone === null && zones.length === 1));
      let flows = (!mine.length && zones.length === 1 ? d.national?.netImport ?? 0 : sum(mine.map(b => b.mw)))
        + sum((d.internal || []).map(([a, b, mw]) => (b === z ? mw : a === z ? -mw : 0)));
      // a Britain-bound cable counted in the zone's figures but not in the borders (Elexon meters it), its size read from the note
      if (cfg.gbNote && z === cfg.gbNote.zone) {
        const m = cfg.gbNote.re.exec(d.notes.join('\n'));
        if (m) flows += (m[2] === 'to' ? -1 : 1) * +m[1];   // "to" Britain is an export: a flow out of the zone
      }
      const gap = sum(Object.values(q.gen)) - q.charge - q.demand + flows, limit = cfg.maxGap?.[0] ?? MAX_GAP;
      if (!(Math.abs(gap) <= limit * q.demand)) bad(`${z} does not balance: gen ${sum(Object.values(q.gen))} − charge ${q.charge} − demand ${q.demand} + flows ${flows} = ${Math.round(gap)} MW (${(100 * gap / q.demand).toFixed(1)}%, limit ${100 * limit}%)`);
    }
  }
  if (d.national) {
    if (d.national.gen) gens(d.national.gen, 'national');
    if (d.national.demand !== null && !(d.national.demand > 0)) bad(`national demand ${d.national.demand}`);
  }
  for (const b of d.borders) {
    if (b.zone !== null) known(b.zone, 'borders');
    if (!(/^[A-Z]{2}$/.test(b.to) || /^_FR\d\d$/.test(b.to) || (b.to?.startsWith('_') && COUNTRIES.includes(ccOf(b.to).toLowerCase()) && geoOf(ccOf(b.to).toLowerCase()).zones[b.to]))) bad(`border to ${b.to}`);
    else if (ccOf(b.to) === 'GB') bad("Britain's links must not be in borders");
    // a border's line may be drawn from the neighbour's geo file instead (src/countries.js pools every country's lines): Skagerrak is Denmark's
    else if (!g.lines.some(l => ccOf(l.to) === ccOf(b.to)) && !tryGeo(ccOf(b.to).toLowerCase())?.lines.some(l => ccOf(l.to) === cc.slice(0, 2).toUpperCase())) bad(`no drawn line for the border to ${b.to}`);
    if (!Number.isFinite(b.mw) || !['metered', 'scheduled'].includes(b.kind)) bad(`border to ${b.to}: ${b.mw} ${b.kind}`);
  }
  for (const [a, b, mw] of d.internal || []) { known(a, 'internal'); known(b, 'internal'); if (!Number.isFinite(mw)) bad(`internal ${a} to ${b}: ${mw}`); }
  for (const [z, rows] of Object.entries(d.prices)) {
    known(z, 'prices');
    series(rows, `prices.${z}`, -600, 5000, 2);
    if (offline && !rows.some(r => r[0] <= d.t && d.t - r[0] < H)) bad(`prices.${z} do not cover ${stamp(d.t)}`);
  }
  for (const [z, rows] of Object.entries(d.imbalances)) { known(z, 'imbalances'); series(rows, `imbalances.${z}`, -20000, 20000, 3); }
  for (const [id, v] of Object.entries(d.units)) {
    const u = units.get(id);
    if (!u) bad(`unit ${id} is not a station in the geo file`);
    else if (!(v >= 0 && v <= u[6] * (cfg.maxUnit?.[0] ?? MAX_UNIT))) bad(`unit ${u[5]}: ${v} MW against capacity ${u[6]} MW`);
  }
  if (Object.keys(d.units).length && !(d.unitsAt <= d.t)) bad(`unitsAt ${d.unitsAt} is after t`);
  return [...out, ...(cfg.check?.(d, g, name) || [])];
}

// France predates the contract: RTE's twelve regions and the national row (server.mjs, franceResponse)
function france(d, series) {
  const out = [], regions = Object.entries(d.regions || {});
  if (regions.length < 9) out.push(`only ${regions.length} regions`);
  for (const [code, r] of regions) {
    if (!(r.demand > 0)) { out.push(`region ${code} demand ${r.demand}`); continue; }
    const supply = sum(['nuclear', 'thermal', 'wind', 'solar', 'hydro', 'bio', 'pumping', 'battCharge', 'battDischarge', 'exchange'].map(k => r[k] || 0));
    if (Math.abs(supply - r.demand) > MAX_GAP * r.demand) out.push(`region ${code} does not balance: ${supply} MW against demand ${r.demand}`);
  }
  if (d.national && !(d.national.demand > 20000 && d.national.demand < 110000)) out.push(`national demand ${d.national.demand}`);
  series(d.prices, 'prices', -600, 5000, 2);
  series(d.imbalances, 'imbalances', -20000, 20000, 3);
  for (const [id, v] of Object.entries(d.units)) if (!(v > -2000 && v < 2000)) out.push(`unit ${id}: ${v} MW`);
  return out;
}

// ---------- the bugs we have had. Each runs a recorded case with some replies replaced by hand-made ones.
const compact = t => Date.parse(t.replace(/(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)/, '$1-$2-$3T$4:$5Z'));
const iso = t => new Date(t).toISOString().slice(0, 16) + 'Z';
// ENTSO-E document: series of { psr?, taking?, start, values } in quarter-hours
const xml = list => `<GL_MarketDocument>${list.map(s => `<TimeSeries>${s.taking ? '<outBiddingZone_Domain.mRID>x</outBiddingZone_Domain.mRID>' : '<inBiddingZone_Domain.mRID>x</inBiddingZone_Domain.mRID>'}`
  + `${s.psr ? `<MktPSRType><psrType>${s.psr}</psrType></MktPSRType>` : ''}<Period><timeInterval><start>${iso(s.start)}</start><end>${iso(s.start + s.values.length * QH)}</end></timeInterval><resolution>PT15M</resolution>`
  + `${s.values.map((v, i) => `<Point><position>${i + 1}</position><quantity>${v}</quantity></Point>`).join('')}</Period></TimeSeries>`).join('')}</GL_MarketDocument>`;
const ok = text => ({ status: 200, headers: [], text });
// the whole period an ENTSO-E request asks for, with the same figure in every quarter-hour
function flat(url, rows) {
  const q = new URL(url).searchParams, start = compact(q.get('periodStart')), n = (compact(q.get('periodEnd')) - start) / QH;
  return ok(xml(rows.map(r => ({ ...r, start, values: Array(n).fill(r.mw) }))));
}
const SE_PAIRS = ['SE1-SE2', 'SE2-SE3', 'SE3-SE4', 'SE1-NO4', 'SE2-NO3', 'SE2-NO4', 'SE3-NO1', 'SE1-FI', 'SE3-FI', 'SE3-DK1', 'SE4-DK2', 'SE4-DE', 'SE4-PL', 'SE4-LT'];
// Statnett's flow feed as sent: Value runs from the first area to the second; pairs not named carry nothing
const statnett = (now, sent) => ok(JSON.stringify(SE_PAIRS.map(p => { const [a, b] = p.split('-'); return { OutAreaElspotId: a, InAreaElspotId: b, Value: sent[p] || 0, MeasureDate: now }; })));

export const REGRESSIONS = {
  // Statnett sends four of Sweden's cables with the sign reversed: SE3–DK1, SE4–DK2, SE4–DE, SE4–LT (SE4–PL is the control)
  statnettSigns: {
    cc: 'se', base: 'live',
    setup: job => ({ patch: r => (r.url.endsWith('/Physicalflowmap/GetFlow') ? statnett(job.now, { 'SE3-DK1': 100, 'SE4-DK2': 200, 'SE4-DE': 300, 'SE4-LT': 400, 'SE4-PL': 500 }) : null) }),
    expect({ reply }) {
      return Object.entries({ _DK1: 100, _DK2: 200, DE: 300, LT: 400, PL: -500 }).flatMap(([to, mw]) => {
        const got = reply.borders.find(b => b.to === to)?.mw;
        return got === mw ? [] : [`flow into Sweden from ${to} is ${got}, not ${mw}`];
      });
    },
  },
  // Sweden's newest ENTSO-E load rows come out close to each zone's own production: they disagree with the flows and are skipped
  swedishBadLoad: {
    cc: 'se', base: 'live',
    setup(job) {
      const good = Math.floor(job.now / QH) * QH - QH, zone = u => ['44P', '45N', '46L', '47J'].findIndex(c => u.includes('10Y1001A1001A' + c));
      return {
        patch(r) {
          if (r.url.endsWith('/Physicalflowmap/GetFlow')) return statnett(job.now, { 'SE3-FI': 4000 });
          const i = zone(r.url);
          if (i < 0) return null;
          if (r.url.includes('documentType=A65')) return ok(xml([{ start: good, values: i === 2 ? [2000, 6000] : [1000, 1000] }]));
          if (r.url.includes('documentType=A75')) return ok(xml([{ psr: 'B14', start: good, values: i === 2 ? [6000, 6000] : [1000, 1000] }]));
          return null;
        },
      };
    },
    expect({ reply }, now) {
      const z = reply.zones._SE3, good = Math.floor(now / QH) * QH - QH;
      return z.demand === 2000 && z.t === good && !z.est ? [] : [`SE3 should show the older good row (demand 2000 at ${iso(good)}), got ${JSON.stringify(z)}`];
    },
  },
  // Bulgaria: pumping and battery consumption is charge; a coal station's own use is not
  bulgarianCharge: {
    cc: 'bg', base: 'past',
    setup: () => ({
      patch: r => (r.url.includes('documentType=A75') ? flat(r.url, [{ psr: 'B14', mw: 2000 }, { psr: 'B02', mw: 1000 }, { psr: 'B02', mw: 50, taking: true },
        { psr: 'B10', mw: 200 }, { psr: 'B10', mw: 300, taking: true }, { psr: 'B25', mw: 40, taking: true }]) : null),
    }),
    expect({ reply }) {
      const z = reply.zones._BG;
      return z.charge === 340 && z.gen?.Coal === 1000 && z.gen?.Hydro === 200 ? [] : [`want charge 340, Coal 1000, Hydro 200; got ${JSON.stringify(z)}`];
    },
  },
  // The Netherlands' demand is ENTSO-E's load as published, which leaves out embedded solar: nothing is added back
  dutchDemand: {
    cc: 'nl', base: 'past',
    setup: () => ({
      patch: r => (r.url.includes('documentType=A65') ? flat(r.url, [{ mw: 12345 }])
        : r.url.includes('documentType=A75') ? flat(r.url, [{ psr: 'B04', mw: 9000 }, { psr: 'B16', mw: 8000 }]) : null),
    }),
    expect: ({ reply }) => (reply.zones._NL.demand === 12345 && reply.national.demand === 12345 ? [] : [`demand should be 12345, got ${reply.zones._NL.demand}`]),
  },
};
