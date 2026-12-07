// Writes data/geo-mt.json: Malta's outline (one zone), Delimara power station, installed capacity by fuel and the cable
// to Sicily (docs/COUNTRY.md).
//   node scripts/build_mt.mjs
// Sources (the download is cached in inputs/mt; delete it to fetch it again):
//   Outline    Eurostat GISCO, NUTS level 1: MT0 (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Stations   Enemalta, Delimara Power Station (https://enemalta.com.mt/?p=13138): phase 4 205 MW and phase 3
//              152.8 MW on gas, phases 2A and 2B 180 MW on gasoil, held in reserve. JRC has no Maltese plants.
//              Positions: the author's knowledge, approximate
//   Capacity   Eurostat nrg_inf_epc, net maximum electrical capacity, latest year (reuse with the source named)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?format=JSON&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&geo=MT';

async function main() {
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'MT0').geometry, { tol: 0.2, minArea: 1 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  const units = [
    ['MT-1', ...ll(35.834, 14.555), '_MT', 'Gas', 'Delimara 3 and 4', 358],
    ['MT-2', ...ll(35.828, 14.557), '_MT', 'Oil', 'Delimara 2 (reserve)', 180],
  ];

  const file = path.join(ROOT, 'inputs', 'mt', 'eurostat-capacity.json');
  if (!fs.existsSync(file)) {
    const r = await fetch(EUROSTAT, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`${r.status} ${EUROSTAT}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, await r.text());
  }
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const siec = code => j.value[j.dimension.siec.category.index[code]] || 0;
  const cap = { Gas: siec('G3000'), Oil: siec('O4000'), Solar: siec('RA420'), Biomass: siec('R5000_W6000') };
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // The 200 MW AC cable from Magħtab to Terna's substation at Ragusa (positions: the author's knowledge, approximate).
  // Italy comes before Malta, so while Italy is on the map its line is the one drawn.
  const [x1, y1] = ll(35.945, 14.443), [x2, y2] = ll(36.925, 14.700);
  const lines = [{ zone: '_MT', to: '_ITSICI', label: 'Malta – Sicily interconnector (Magħtab – Ragusa)', share: 1, x1, y1, x2, y2 }];

  const geo = { cc: 'mt', name: 'Malta', view, zones: { _MT: { name: 'Malta', d: pathOf(rings), cx, cy, slug: 'malta' } }, links: [], units, cap: { _MT: cap }, lines };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-mt.json'), JSON.stringify(geo));

  console.log(`Malta: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${units.reduce((s, u) => s + u[6], 0)} MW)`);
  console.log(`Installed MW (Eurostat ${Object.keys(j.dimension.time.category.index)[0]}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
