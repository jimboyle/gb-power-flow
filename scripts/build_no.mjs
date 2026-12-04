// Writes data/geo-no.json (docs/COUNTRY.md): Norway's five bidding zones, hydro stations of 10 MW and over, wind farms,
// gas plants, installed hydro and wind capacity by zone, and the lines to Sweden, Finland, Germany and the Netherlands.
//   node scripts/build_no.mjs
// Sources (downloaded into inputs/no on first run):
//   Zones      Eurostat GISCO, NUTS 2024 level 3 (the counties), 1:1 million, © EuroGeographics. NVE publishes bidding-zone
//              polygons (Nettomraader MapServer) but they run far out to sea: 469,000 km² against 327,000 km² of land.
//   Stations   NVE (Norwegian Water Resources and Energy Directorate), licence NLOD: map layers Vannkraft1 (hydro) and
//              Vindkraft2 (wind) for places; plant API for each plant's bidding zone and for capacity of every size
//   Gas, EICs  EU Joint Research Centre, Open Power Plants Database 2019 (CC BY 4.0), inputs/eu/jrc/JRC_OPEN_UNITS.csv
//   Lines      Norwegian substations from NVE's Nettanlegg4 layer (NLOD); far ends from the hand table below
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve, area } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'no');
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2024_4326_LEVL_3.geojson';
const NVE_MAP = 'https://kart.nve.no/enterprise/rest/services';
const NVE_API = 'https://api.nve.no/web';

async function input(name, url) {
  const f = path.join(IN, name);
  if (!fs.existsSync(f)) {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map build)' }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    const text = await r.text(), j = JSON.parse(text);
    if (j.error || j.exceededTransferLimit || j.properties?.exceededTransferLimit) throw new Error(`incomplete or failed reply: ${url}`);
    fs.mkdirSync(IN, { recursive: true }); fs.writeFileSync(f, text);
  }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
const query = (layer, where, fields = '*') => `${NVE_MAP}/${layer}/query?where=${encodeURIComponent(where)}&outFields=${fields}&f=geojson&outSR=4326`;

// Zone -> [name, slug, counties (NUTS 2024 level 3)]. Real zone borders do not follow county borders exactly.
const ZONES = {
  _NO1: ['NO1 Oslo', 'no1-oslo', ['NO081', 'NO084', 'NO083', 'NO085', 'NO020']],            // Oslo, Akershus, Østfold, Buskerud, Innlandet
  _NO2: ['NO2 Sørlandet', 'no2-sorlandet', ['NO092', 'NO0A1', 'NO094', 'NO093']],           // Agder, Rogaland, Telemark, Vestfold
  _NO3: ['NO3 Midt-Norge', 'no3-midt-norge', ['NO0A3', 'NO060']],                           // Møre og Romsdal, Trøndelag
  _NO4: ['NO4 Nord-Norge', 'no4-nord-norge', ['NO071', 'NO072', 'NO073']],                  // Nordland, Troms, Finnmark
  _NO5: ['NO5 Bergen', 'no5-bergen', ['NO0A2']],                                           // Vestland
};
// Indicative paths between zones, rough transfer capability in GW (only used if no measured internal flows)
const LINKS = [['_NO1', '_NO2', 3.5, 'Oslo – Sørlandet'], ['_NO1', '_NO5', 3.9, 'Oslo – Bergen'], ['_NO1', '_NO3', 0.5, 'Oslo – Midt-Norge'],
  ['_NO2', '_NO5', 0.7, 'Sørlandet – Bergen'], ['_NO3', '_NO5', 0.6, 'Midt-Norge – Bergen'], ['_NO3', '_NO4', 1.0, 'Midt-Norge – Nord-Norge']];

// Gas plants: [JRC plant name, display name, corrected lat, lon]. The JRC puts Melkøya some 130 km out to sea; the position
// here is the island off Hammerfest where the LNG plant stands (hand-read). "Hammerfest" and "Melkøya" are one plant.
const GAS = [['Naturkraft CCPP', 'Kårstø (Naturkraft)'], ['EVM', 'Mongstad'], ['Melkoya', 'Melkøya (Hammerfest LNG)', 70.690, 23.600]];

// Lines: [zone, to, label, share of that country's flow, NVE substation, far end lat, lon]. Far ends are hand-read
// approximate substation positions: Borgvik, Järpströmmen, Ritsem and Ajaure (Svenska kraftnät), Ivalo (Fingrid),
// Wilster (TenneT, NordLink converter) and Eemshaven (TenneT, NorNed converter).
// Shares are indicative capacities; the map uses them only when a flow does not say which line it is on.
const LINES = [
  ['_NO1', 'SE', 'Hasle – Borgvik', 0.55, 'Hasle', 59.355, 12.960],
  ['_NO3', 'SE', 'Nea – Järpströmmen', 0.25, 'Nea', 63.340, 13.470],
  ['_NO4', 'SE', 'Ofoten – Ritsem (to SE1)', 0.13, 'Ofoten', 67.725, 17.470],
  ['_NO4', 'SE', 'Røssåga – Ajaure (to SE2)', 0.07, 'Nedre Røssåga', 65.500, 15.730],
  ['_NO4', 'FI', 'Varangerbotn – Ivalo', 1, 'Varangerbotn', 68.660, 27.550],
  ['_NO2', 'DE', 'NordLink (Tonstad – Wilster)', 1, 'Ertsmyra', 53.925, 9.345],          // Ertsmyra is the converter station at Tonstad
  ['_NO2', 'NL', 'NorNed (Feda – Eemshaven)', 1, 'Feda', 53.435, 6.865],
];

function csv(text) {   // RFC 4180: quoted fields may hold commas and doubled quotes
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c !== '"') f += c; else if (text[i + 1] === '"') { f += c; i++; } else q = false; }
    else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f.replace(/\r$/, '')); rows.push(row); row = []; f = ''; } else f += c;
  }
  const head = rows.shift();
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const inRing = (x, y, r) => { let in_ = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) in_ = !in_; } return in_; };
const inGeom = (lon, lat, g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).some(p => p.reduce((v, r) => v !== inRing(lon, lat, r), false));
const km = (a, b, c, d) => Math.hypot((a - c) * 111, (b - d) * 111 * Math.cos(a * Math.PI / 180));
const norm = s => (s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/[^a-z0-9]/g, '');
const r1 = v => Math.round(v * 10) / 10;

async function main() {
  // ---- zones
  const nuts = await input('nuts3_2024.geojson', GISCO);
  const county = Object.fromEntries(nuts.features.map(f => [f.properties.NUTS_ID, f.geometry]));
  const zones = {}, geoms = {}, bb = [Infinity, Infinity, -Infinity, -Infinity]; let land = 0;
  for (const [z, [name, slug, ids]] of Object.entries(ZONES)) {
    const missing = ids.filter(i => !county[i]); if (missing.length) throw new Error('county missing: ' + missing);
    geoms[z] = dissolve(ids.map(i => county[i]));
    const rings = geoRings(geoms[z], { tol: 1.0, minArea: 5 }), [cx, cy] = labelPoint(rings);
    for (const r of rings) for (const [x, y] of r) { bb[0] = Math.min(bb[0], x); bb[1] = Math.min(bb[1], y); bb[2] = Math.max(bb[2], x); bb[3] = Math.max(bb[3], y); }
    land += rings.reduce((s, r) => s + area(r), 0);
    zones[z] = { name, d: pathOf(rings), cx, cy, slug };
  }
  // zone of a point: inside the outline, otherwise (a small island, a quay) the nearest outline
  const zoneAt = (lon, lat) => Object.keys(geoms).find(z => inGeom(lon, lat, geoms[z])) || Object.entries(geoms)
    .map(([z, g]) => [z, Math.min(...g.coordinates.flatMap(p => p[0].map(([a, b]) => km(lat, lon, b, a))))]).sort((a, b) => a[1] - b[1])[0][0];

  // ---- NVE's plant register: bidding zone of each plant, and installed capacity of every size
  const hydroReg = await input('hydro_register.json', `${NVE_API}/Powerplant/GetHydroPowerPlantsInOperation`);
  const windReg = await input('wind_register.json', `${NVE_API}/WindPowerplant/GetWindPowerPlantsInOperation`);
  const zoneNo = n => (/^[1-5]$/.test(String(n)) ? '_NO' + n : null);
  const hydroBy = new Map(hydroReg.map(r => [r.VannKraftverkID, r])), windBy = new Map(windReg.map(r => [r.AnleggsNr, r]));
  const cap = Object.fromEntries(Object.keys(ZONES).map(z => [z, { Hydro: 0, Wind: 0 }]));
  for (const r of hydroReg) { const z = zoneNo(r.ElspotomraadeNummer); if (z && r.VannKVType !== 'Pumpe' && r.MaksYtelse > 0) cap[z].Hydro += r.MaksYtelse; }   // pure pumps take power
  for (const r of windReg) { const z = zoneNo(r.ElspotomraadeNummer); if (z && r.InstallertEffekt_MW > 0) cap[z].Wind += r.InstallertEffekt_MW; }

  // ---- stations: [id, x, y, zone, fuel, name, MW]
  const jrc = csv(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8')).filter(r => r.country === 'Norway');
  const jrcPlants = [...new Map(jrc.map(r => [r.eic_p, r])).values()];
  const units = [], used = new Set(); let eics = 0, byPolygon = 0;
  const hydro = await input('hydro_points.json', query('Vannkraft1/MapServer/0', 'maksytelse_mw>=10', 'vannkraftverknr,vannkraftverknavn,maksytelse_mw'));
  // the layer has a few plants twice (one point per licence or outlet): keep one point per plant number
  const plants = [...new Map(hydro.features.map(f => [f.properties.vannkraftverknr, f])).values()];
  for (const f of plants.sort((a, b) => b.properties.maksytelse_mw - a.properties.maksytelse_mw)) {
    const p = f.properties, [lon, lat] = f.geometry.coordinates;
    let z = zoneNo(hydroBy.get(p.vannkraftverknr)?.ElspotomraadeNummer); if (!z) { z = zoneAt(lon, lat); byPolygon++; }
    // take the JRC's EIC code only where name, place and size all agree
    const match = jrcPlants.filter(r => /Hydro/.test(r.type_g) && !used.has(r.eic_p) && norm(r.name_p) === norm(p.vannkraftverknavn) && r.lat && km(lat, lon, +r.lat, +r.lon) < 15 && Math.abs(r.capacity_p / p.maksytelse_mw - 1) < 0.25);
    const id = match.length === 1 ? match[0].eic_p : `NO-${p.vannkraftverknr}`;
    if (match.length === 1) { used.add(id); eics++; }
    units.push([id, ...ll(lat, lon), z, 'Hydro', p.vannkraftverknavn, r1(p.maksytelse_mw)]);
  }
  const wind = await input('wind_points.json', query('Vindkraft2/MapServer/0', '1=1', 'anleggsnr,anleggnavn,effekt_mw_idrift,utavdriftdato'));
  for (const f of wind.features) {
    const p = f.properties; if (!(p.effekt_mw_idrift > 0) || p.utavdriftdato) continue;
    const [lon, lat] = f.geometry.coordinates;
    let z = zoneNo(windBy.get(p.anleggsnr)?.ElspotomraadeNummer); if (!z) { z = zoneAt(lon, lat); byPolygon++; }
    const name = /vind|wind|park/i.test(p.anleggnavn) ? p.anleggnavn : `${p.anleggnavn} wind farm`;
    units.push([`NO-W${p.anleggsnr}`, ...ll(lat, lon), z, 'Wind', name, r1(p.effekt_mw_idrift)]);
  }
  for (const [key, name, la, lo] of GAS) {
    const r = jrcPlants.find(r => r.name_p === key); if (!r) throw new Error('JRC plant missing: ' + key);
    const lat = la ?? +r.lat, lon = lo ?? +r.lon;
    units.push([r.eic_p, ...ll(lat, lon), zoneAt(lon, lat), 'Gas', name, +r.capacity_p]);
  }
  for (const c of Object.values(cap)) for (const k in c) c[k] = r1(c[k]);

  // ---- lines
  const names = LINES.map(l => `'${l[4]}'`).join(',');
  const subs = await input('substations.json', query('Nettanlegg4/MapServer/5', `eier='STATNETT SF' AND navn IN (${names})`, 'navn'));
  const lines = LINES.map(([zone, to, label, share, sub, fa, fo]) => {
    const s = subs.features.find(f => f.properties.navn === sub); if (!s) throw new Error('substation missing: ' + sub);
    const [x1, y1] = ll(s.geometry.coordinates[1], s.geometry.coordinates[0]), [x2, y2] = ll(fa, fo);
    return { zone, to, label, share, x1, y1, x2, y2 };
  });

  const geo = { cc: 'no', name: 'Norway', view: [Math.floor(bb[0]), Math.floor(bb[1]), Math.ceil(bb[2]), Math.ceil(bb[3])], zones, links: LINKS, units, cap, lines };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-no.json'), JSON.stringify(geo));

  console.log(`Norway: ${Object.keys(zones).length} zones (${Math.round(land / 1000)} thousand km²), ${units.length} stations, ${lines.length} lines; ${eics} hydro stations carry a JRC EIC code; ${byPolygon} zoned by outline`);
  for (const z of Object.keys(ZONES)) {
    const u = units.filter(u => u[3] === z), sum = f => Math.round(u.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0));
    console.log(`  ${z}: drawn hydro ${sum('Hydro')} of ${Math.round(cap[z].Hydro)} MW, wind ${sum('Wind')} of ${Math.round(cap[z].Wind)} MW, gas ${sum('Gas')} MW`);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
