// Writes data/geo-be.json: Belgium's outline (one zone), every Elia-contracted unit of 10 MW or more that can be placed,
// installed capacity by fuel, and the border lines (docs/COUNTRY.md).
//   node scripts/build_be.mjs
// Sources (downloads are cached in inputs/be; delete a file there to fetch it again):
//   Outline       Eurostat GISCO, NUTS 2021 level 1: BE1, BE2, BE3 merged (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Units         Elia open data ods179, the latest daily list of contracted technical units: name, Pmax, fuel. CC BY 4.0
//   EIC codes     Elia open data ods202, unavailabilities of units (it carries each unit's EIC code). CC BY 4.0
//   Capacity      wind and solar: Elia's monitored capacity, ods086 and ods210. CC BY 4.0
//   Places        JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand
//                 tables below for units it lacks
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELIA = 'https://opendata.elia.be/api/explore/v2.1/catalog/datasets/';
const enc = encodeURIComponent;

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}
const records = (ds, q) => `${ELIA}${ds}/records?${Object.entries(q).map(([k, v]) => `${k}=${enc(v)}`).join('&')}`;

// ---------- offshore wind: [array lat, lon, landing]. Array positions: centre of each farm's outline in EMODnet Human
// Activities, "Wind farms (polygons)" (European Commission), read December 2026; Thornton Bank's two areas as in JRC.
// Landing points are approximate, from the author's knowledge: the Modular Offshore Grid and most farms' own cables come
// ashore at Zeebrugge (Stevin substation), C-Power's at Ostend.
const ZEEBRUGGE = [51.326, 3.184, 'Zeebrugge'], OSTEND = [51.236, 2.950, 'Ostend'];
const OFFSHORE = {
  'Thorntonbank - C-Power - Area NE': ['Thornton Bank NE (C-Power)', 51.556, 2.969, OSTEND],
  'Thorntonbank - C-Power - Area SW': ['Thornton Bank SW (C-Power)', 51.540, 2.921, OSTEND],
  'Belwind Phase 1': ['Belwind', 51.670, 2.806, ZEEBRUGGE],
  'Northwind': ['Northwind', 51.621, 2.900, ZEEBRUGGE],
  'Nobelwind Offshore Windpark': ['Nobelwind', 51.654, 2.831, ZEEBRUGGE],
  'Rentel Offshore WP': ['Rentel', 51.591, 2.945, ZEEBRUGGE],
  'Norther Offshore WP': ['Norther', 51.532, 3.010, ZEEBRUGGE],
  'Northwester 2': ['Northwester 2', 51.683, 2.753, ZEEBRUGGE],
  'Seastar Offshore WP': ['Seastar', 51.637, 2.861, ZEEBRUGGE],
  'Mermaid Offshore WP': ['Mermaid', 51.716, 2.744, ZEEBRUGGE],
};

// ---------- units JRC lacks (newer than 2019, or too small for it). Source of every row: the author's knowledge of the town
// or industrial site the unit's name points to; positions are approximate (a few km). [pattern on Elia's name, lat, lon]
const HAND = [
  // batteries
  [/Harelbeke.*BESS/i, 50.857, 3.310], [/Brecht E19 BESS/i, 51.350, 4.640], [/La Louvi.re BESS/i, 50.480, 4.190], [/Deux-Acren/i, 50.725, 3.850],
  [/Ville-Sur-Haine BESS/i, 50.470, 4.060], [/^Estor-Lux _ Storage/i, 50.000, 5.720], [/Estor-Lux II Aubange/i, 49.567, 5.794], [/Harmignies/i, 50.410, 4.010],
  [/Storage Vis. BESS/i, 50.735, 5.695], [/Balen BESS/i, 51.195, 5.180], [/Ruien Energy Storage/i, 50.757, 3.490], [/Battery Refinery Antwerp/i, 51.270, 4.340],
  [/BESS_Feluy/i, 50.570, 4.250], [/Vilvoorde BESS/i, 50.943, 4.432],
  // gas
  [/Aalst Syral/i, 50.945, 4.055], [/ANGLEUR TG/i, 50.608, 5.596], [/Ineos Phenolchemie/i, 51.270, 4.290], [/Ham GT$|^HAM3\d/i, 51.061, 3.741],
  [/Izegem/i, 50.925, 3.200], [/Luminus Seraing GT|^Seraing (GT3|ST2)/i, 50.603, 5.497], [/Fl.malle/i, 50.589, 5.410], [/^Eurosilo/i, 51.150, 3.805],
  [/Jemeppe-sur-Sambre (GT|ST)/i, 50.446, 4.668], [/Lillo Degussa/i, 51.305, 4.300], [/Oorderen Bayer/i, 51.315, 4.305], [/VPK Paper Oudegem/i, 51.020, 4.065],
  [/Wilmarsdonk/i, 51.280, 4.340], [/Zwijndrecht Lanxess/i, 51.235, 4.320], [/VILVOORDE GT/i, 50.943, 4.432],
  // waste, steam and other
  [/Beveren Sleco/i, 51.275, 4.270], [/Intradel Herstal/i, 50.680, 5.630], [/Ipalle Thumaide/i, 50.540, 3.630], [/LANGERBRUGGE STORA/i, 51.120, 3.750],
  [/Siomab/i, 50.893, 4.385], [/Tessenderlo Kerley/i, 51.100, 5.140], [/ISVAG/i, 51.160, 4.360],
  // turbojets
  [/^AALTER TJ/i, 51.090, 3.450], [/^BEERSE TJ/i, 51.320, 4.850], [/^CIERREUX TJ/i, 50.240, 5.910], [/^Noordschote TJ/i, 50.960, 2.810],
  [/^Zedelgem TJ/i, 51.140, 3.140], [/^Zeebrugge TJ/i, 51.320, 3.200], [/^Zelzate TJ/i, 51.190, 3.810],
  // solar
  [/Indaver Antwerp PV/i, 51.300, 4.320], [/Jemeppe-sur-Sambre PV/i, 50.446, 4.668], [/^KSP /i, 51.235, 5.250],
  // onshore wind
  [/AMB Gent WT Storm/i, 51.180, 3.815], [/Assenede/i, 51.220, 3.710], [/Wuustwezel/i, 51.390, 4.580], [/Froidchapelle/i, 50.150, 4.330],
  [/ICO Windpark Zeebrugge/i, 51.320, 3.215], [/Avernas/i, 50.700, 5.070], [/Villers-le-Bouillet/i, 50.575, 5.265], [/Sibelco/i, 51.220, 5.110],
  [/Estinnes/i, 50.400, 4.100], [/Powerport Zeebrugge/i, 51.335, 3.190], [/^ZEEBRUGGE WIND/i, 51.345, 3.200],
];
// JRC places this CHP near Deinze; it stands at INEOS in Zwijndrecht, Antwerp (author's knowledge, approximate)
const FIX = [[/^INESCO/i, 51.235, 4.335]];
// Waste incinerators that Elia's unit list files under "Other"; its generation figures report waste separately, and the map
// counts waste as Biomass, so their capacity goes there too
const WASTE = /Beveren Sleco|Intradel|Ipalle|Siomab|ISVAG/i;

// EIC codes Elia's list does not lend, from ENTSO-E's per-unit output (16.1.A), matched on the unit name it gives, which is
// the same as Elia's. server/be.mjs finds a station's metered output by this code.
const ENTSOE_EIC = {
  'Mermaid Offshore WP': '22W20200608B---3', 'Seastar Offshore WP': '22W20200608D---U', 'Northwester 2': '22W201909151---M',
};
// ENTSO-E meters the four Plate-Taille units as one, "PLATE-TAILLE T"; they are drawn as one station with its code
const PLATE_TAILLE = '22WPLATEX150208N';

const FUEL = { 'Natural Gas': 'Gas','Nuclear': 'Nuclear', 'Water': 'Hydro', 'Wind Offshore': 'Wind', 'Wind Onshore': 'Wind', 'Solar': 'Solar', 'Biofuels': 'Biomass', 'Other Fossil Fuels': 'Oil', 'Energy Storage': 'Storage' };
const fuelOf = u => FUEL[u.fueltypepublication] || (WASTE.test(u.technicalunit) ? 'Biomass' : 'Other');

const KEEP = new Set(['STEG', 'BESS', 'WKK', 'KSP', 'AMB', 'SCR', 'ICO', 'ISVAG', 'VPK', 'BASF', 'EDF', 'GTA', 'CCGT', 'ESS']);
const niceName = n => n.replace(/^((?:COO|PLATE-TAILLE) \d) T$/, '$1').replace(/\p{Lu}{3,}/gu, w => (KEEP.has(w) ? w : w[0] + w.slice(1).toLowerCase())).replace(/ _ /g, ' ').replace(/^TotalEnergies Integr Power .*Feluy$/, 'TotalEnergies Feluy BESS');

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Belgium' && r.status_g === 'COMMISSIONED');
}
const norm = s => s.toLowerCase().replace(/^(plate-taille) \d t$/, '$1 t').replace(/^inesco .*/, 'inesco wkk').replace(/[^a-z0-9]/g, '');

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const parts = ['BE1', 'BE2', 'BE3'].map(id => nuts.features.find(f => f.properties.NUTS_ID === id).geometry);
  const rings = geoRings(dissolve(parts), { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- Elia's unit list (the latest day) and EIC codes
  const latest = (await cached('inputs/be/units-date.json', records('ods179', { select: 'date', order_by: 'date desc', limit: '1' }))).results[0].date;
  const rows = await cached('inputs/be/units.json', `${ELIA}ods179/exports/json?where=${enc(`date = date'${latest}'`)}`);
  const list = [...new Map(rows.map(r => [r.technicalunit, r])).values()].sort((a, b) => a.technicalunit.localeCompare(b.technicalunit, 'en'));
  const eicRows = (await cached('inputs/be/eic.json', records('ods202', { select: 'max(lastupdated) as seen', group_by: 'productionunitname,uniteic', limit: '1000' }))).results;
  const eics = new Map();
  for (const r of eicRows.sort((a, b) => String(a.seen).localeCompare(String(b.seen)))) if (r.uniteic) eics.set(norm(r.productionunitname), r.uniteic);   // the most recently used code wins

  // ---------- stations of 10 MW or more
  const jrc = jrcRows(), jrcByEic = new Map(jrc.map(r => [r.eic_g, r])), jrcByName = new Map(jrc.map(r => [norm(r.name_g), r]));
  const units = [], missed = [], from = { offshore: 0, jrc: 0, hand: 0 };
  let n = 0;
  for (const u of list) {
    if (!(u.technicalpmax >= 10)) continue;
    const name = u.technicalunit, off = OFFSHORE[name], fix = FIX.find(f => f[0].test(name));
    let eic = ENTSOE_EIC[name] || eics.get(norm(name));
    const j = (eic && jrcByEic.get(eic)) || jrcByName.get(norm(name));
    if (!eic && j && norm(j.name_g) === name.toLowerCase().replace(/[^a-z0-9]/g, '')) eic = j.eic_g;   // only an exact unit match lends its code
    const hand = HAND.find(h => h[0].test(name));
    let at, how;
    if (off) { at = [off[1], off[2]]; how = 'offshore'; }
    else if (fix) { at = [fix[1], fix[2]]; how = 'hand'; }
    else if (j) { at = [+j.lat, +j.lon]; how = 'jrc'; }
    else if (hand) { at = [hand[1], hand[2]]; how = 'hand'; }
    else { missed.push(u); continue; }
    from[how]++;
    const row = [eic || `BE-${++n}`, ...ll(at[0], at[1]), '_BE', fuelOf(u), off ? off[0] : niceName(name), Math.round(u.technicalpmax * 10) / 10];
    if (off) row.push(...ll(off[3][0], off[3][1]), off[3][2]);
    units.push(row);
  }
  const plate = units.filter(u => /^Plate-Taille \d/.test(u[5]));
  if (plate.length) {
    const one = [PLATE_TAILLE, ...plate[0].slice(1)];
    one[5] = 'Plate-Taille'; one[6] = Math.round(plate.reduce((s, u) => s + u[6], 0) * 10) / 10;
    units.splice(units.indexOf(plate[0]), plate.length, one);
  }
  for (const name of Object.keys(OFFSHORE)) if (!list.some(u => u.technicalunit === name)) console.warn('offshore farm no longer in Elia\'s list:', name);
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity by fuel, MW
  const cap = {};
  for (const u of list) { const f = fuelOf(u); if (f === 'Wind' || f === 'Solar') continue; cap[f] = (cap[f] || 0) + (u.technicalpmax || 0); }
  const wind = (await cached('inputs/be/capacity-wind.json', records('ods086', { where: 'realtime is not null', order_by: 'datetime desc', limit: '40' }))).results;
  cap.Wind = wind.filter(r => r.datetime === wind[0].datetime).reduce((s, r) => s + r.monitoredcapacity, 0);
  cap.Solar = (await cached('inputs/be/capacity-solar.json', records('ods210', { where: "region = 'Belgium' and gridconnectiontype = 'Total' and measured is not null", order_by: 'datetime desc', limit: '1' }))).results[0].monitoredcapacity;
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Substation positions are real
  // ones, approximate, from the author's knowledge (Belgian ends agree with Elia's substation list, ods121). Shares are
  // indicative. Belgium lists the French border (be comes before fr); the Nemo Link to Britain is Elexon's and left out.
  const B = [
    ['_FR32', 'Avelin / Mastaing – Avelgem', 0.55, 50.781, 3.469, 50.538, 3.083],        // Avelgem; Avelin (Mastaing lies at 50.31, 3.30)
    ['_FR44', 'Lonny – Achêne, Moulaine – Aubange', 0.45, 50.261, 5.055, 49.818, 4.585],   // Achêne; Lonny
    ['NL', 'Zandvliet – Borssele / Rilland', 0.5, 51.370, 4.248, 51.433, 3.716],          // Zandvliet; Borssele
    ['NL', 'Van Eyck – Maasbracht', 0.5, 51.121, 5.774, 51.152, 5.886],
    ['DE', 'ALEGrO, Lixhe – Oberzier', 1, 50.754, 5.669, 50.867, 6.465],
    ['LU', 'Aubange – Schifflange', 1, 49.567, 5.794, 49.505, 6.012],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_BE', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'be', name: 'Belgium', view, zones: { _BE: { name: 'Belgium', d: pathOf(rings), cx, cy, slug: 'belgium' } }, links: [], units, cap: { _BE: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-be.json'), JSON.stringify(geo));

  const mw = Math.round(units.reduce((s, u) => s + u[6], 0));
  console.log(`Belgium: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Unit list of ${latest.slice(0, 10)}: ${list.length} units; ${units.length} drawn (${mw} MW): ${from.jrc} placed by JRC, ${from.offshore} offshore, ${from.hand} by hand; ${units.filter(u => !u[0].startsWith('BE-')).length} with an EIC code`);
  for (const u of missed) console.log(`  not placed: ${u.technicalunit}, ${u.technicalpmax} MW ${u.fueltypepublication}`);
  console.log('Installed MW:', Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
