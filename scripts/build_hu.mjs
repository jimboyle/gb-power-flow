// Writes data/geo-hu.json: Hungary's outline (one zone), its larger power stations, installed capacity by fuel, and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_hu.mjs
// Sources (downloads are cached in inputs/hu; delete a file there to fetch it again):
//   Outline       Eurostat GISCO, NUTS 2021 level 1: HU1, HU2, HU3 merged (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Stations      JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand table
//                 below for a few it lacks
//   Capacity      Eurostat nrg_inf_epc, net maximum electrical capacity at the end of the latest year (CC BY 4.0);
//                 storage: the capacity MAVIR observes, from chart 22361 of its publication site (no licence stated)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';
import { readSheet } from '../server/hu.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return fs.readFileSync(f);
  const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const b = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, b);
  return b;
}

// ---------- JRC plants drawn, by JRC plant name -> the map's name. Others in JRC are left out: "szabályozási központ" rows
// are virtual power plants placed at a control room; Oroszlány, Tisza II and the Ajka lignite sets have closed (author's
// knowledge), whatever JRC's 2019 status says.
const NAMES = {
  'Paksi Atomerőmű': 'Paks', 'Mátrai Erőmű': 'Mátra', 'Dunamenti Erőmű': 'Dunamenti', 'Gönyűi Erőmű': 'Gönyű', 'Alpiq Csepel Erőmű': 'Csepel',
  'Kelenföldi Erőmű': 'Kelenföld', 'Kispesti Erőmű': 'Kispest', 'Újpesti Erőmű': 'Újpest', 'Debreceni Kombináltciklusú Erőmű': 'Debrecen',
  'Nyíregyházi Kombináltciklusú Erőmű': 'Nyíregyháza', 'Tatabánya Erőmű': 'Tatabánya', 'Bakonyi Gázturbinás Erőmű': 'Ajka gas turbine',
  'Bakonyi Bioerőmű': 'Ajka biomass', 'Pécsi Erőmű': 'Pécs', 'Pannongreen': 'Pécs Pannongreen', 'Litéri Gázturbinás Erőmű': 'Litér',
  'Sajószögedi Gázturbinás Erőmű': 'Sajószöged', 'Lőrinci Gázturbinás Erőmű': 'Lőrinci',
};
const FUEL = { 'Nuclear': 'Nuclear', 'Fossil Gas': 'Gas', 'Fossil Oil': 'Oil', 'Fossil Brown coal/Lignite': 'Coal', 'Biomass': 'Biomass' };
// stations JRC lacks: [name, fuel, MW, lat, lon]. Source of every row: the author's knowledge of the station and the town
// it stands by; capacities and positions are approximate.
const HAND = [
  ['Kisköre', 'Hydro', 28, 47.494, 20.517],
  ['Tiszalök', 'Hydro', 12.9, 48.026, 21.307],
  ['Kaposvár solar park', 'Solar', 100, 46.395, 17.840],
];

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Hungary' && r.status_g === 'COMMISSIONED');
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const parts = ['HU1', 'HU2', 'HU3'].map(id => nuts.features.find(f => f.properties.NUTS_ID === id).geometry);
  const rings = geoRings(dissolve(parts), { tol: 0.8, minArea: 5 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations of 10 MW or more, one entry per generating unit
  const units = [];
  for (const r of jrcRows()) {
    const name = NAMES[r.name_p];
    if (!name || !(+r.capacity_g >= 10) || /^Ajka_gép2345$/.test(r.name_g) || /^MÁPV/.test(r.name_g)) continue;
    // JRC types Mátra's two topping gas turbines as lignite
    const fuel = /^MÁG_/.test(r.name_g) ? 'Gas' : FUEL[r.type_g];
    if (!fuel) throw new Error('unknown JRC fuel ' + r.type_g);
    const no = /(\d+)_?$/.exec(r.name_g)?.[1], part = no ? ` ${no}` : ` ${r.name_g.split('_').pop()}`;
    units.push([r.eic_g, ...ll(+r.lat, +r.lon), '_HU', fuel, name + part, Math.round(+r.capacity_g * 10) / 10]);
  }
  HAND.forEach(([name, fuel, mw, lat, lon], i) => units.push([`HU-${i + 1}`, ...ll(lat, lon), '_HU', fuel, name, mw]));
  units.sort((a, b) => a[5].localeCompare(b[5], 'en'));
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity by fuel, MW
  const j = JSON.parse(await cached('inputs/hu/eurostat-capacity.json',
    'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?geo=HU&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&format=JSON'));
  const index = j.dimension.siec.category.index, year = Object.keys(j.dimension.time.category.index)[0];
  const stride = j.size.slice(j.id.indexOf('siec') + 1).reduce((a, b) => a * b, 1);
  const es = code => { if (!(code in index)) throw new Error('Eurostat has no ' + code); return j.value[index[code] * stride] || 0; };
  // Eurostat splits combustible plant into single fuels and combinations; a combination with gas counts as gas here, and
  // the solid-and-liquid one as coal (Mátra). This grouping is a choice made here, not Eurostat's.
  const cap = {
    Nuclear: es('N9000'), Hydro: es('RA100'), Wind: es('RA300'), Solar: es('RA420'),
    Gas: es('G3000') + es('LF_G3000') + es('SF_G3000') + es('SF_LF_G3000'),
    Coal: es('C0000') + es('SF_LF'), Oil: es('O4000'), Biomass: es('R5000_W6000'), Other: es('X9900'),
  };
  // storage: MAVIR's observable discharge capacity on the first morning of last month
  const d = new Date(), when = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1, 10);
  const sheet = readSheet(await cached('inputs/hu/mavir-storage.xlsx',
    `https://www.mavir.hu/rtdwweb/webuser/chart/22361/export?exportType=xlsx&fromTime=${when}&toTime=${when + 3600000}&periodType=min&period=15`));
  cap.Storage = [...sheet.values()].map(r => r['Energiatárolók - Összes megfigyelhető beépített teljesítmény - kitárolás [MW]']).filter(Number.isFinite).at(-1);
  if (!(cap.Storage > 0)) throw new Error('no storage capacity in MAVIR chart 22361');
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Substation positions are
  // approximate, from the author's knowledge; shares are indicative. Hungary's lines to Austria are dropped by the map in
  // favour of Austria's (at comes before hu); their ends match data/geo-at.json.
  const B = [
    ['_AT', 'Győr – Wien Südost', 0.4, 47.690, 17.670, 48.130, 16.470],
    ['_AT', 'Szombathely – Zurndorf', 0.6, 47.245, 16.650, 47.975, 17.000],
    ['SK', 'Győr / Gönyű – Gabčíkovo', 0.45, 47.735, 17.790, 47.880, 17.540],
    ['SK', 'Göd – Levice', 0.35, 47.690, 19.130, 48.215, 18.600],
    ['SK', 'Sajóivánka – Rimavská Sobota', 0.2, 48.270, 20.580, 48.380, 20.020],
    ['UA', 'Albertirsa – Zakhidnoukrainska (750 kV)', 0.6, 47.240, 19.600, 49.050, 23.900],
    ['UA', 'Kisvárda / Sajószöged – Mukacheve', 0.4, 48.220, 22.080, 48.440, 22.720],
    ['RO', 'Sándorfalva – Arad', 0.5, 46.360, 20.100, 46.190, 21.310],
    ['RO', 'Békéscsaba – Nădab', 0.5, 46.680, 21.090, 46.480, 21.500],
    ['RS', 'Sándorfalva – Subotica', 1, 46.360, 20.100, 46.080, 19.670],
    ['HR', 'Hévíz – Žerjavinec', 0.5, 46.790, 17.190, 45.880, 16.130],
    ['HR', 'Pécs – Ernestinovo', 0.5, 46.080, 18.230, 45.460, 18.660],
    ['SI', 'Hévíz – Cirkovce', 1, 46.790, 17.190, 46.410, 15.830],
  ];
  const lines = B.map(([to, label, share, a, b, c, e]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, e); return { zone: '_HU', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'hu', name: 'Hungary', view, zones: { _HU: { name: 'Hungary', d: pathOf(rings), cx, cy, slug: 'hungary' } }, links: [], units, cap: { _HU: cap }, lines };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-hu.json'), JSON.stringify(geo));

  console.log(`Hungary: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`${units.length} units drawn (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW), ${units.filter(u => !u[0].startsWith('HU-')).length} from JRC, ${HAND.length} by hand`);
  console.log(`Installed MW (Eurostat ${year}; storage MAVIR):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
