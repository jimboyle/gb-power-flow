// node scripts/fetch_ie_inputs.mjs   -> downloads the Irish build inputs into ./inputs/ie
//   units.json  registered SEM generating units (BM-001) with fuel types (BM-091)
//   met.json    each unit's largest metered output, overall and at night (BM-086), to tell solar from wind
//   osm.json    power plants on the island (OpenStreetMap, via Overpass)
//   nuts.geojson  Eurostat GISCO NUTS 2021 regions
// Town populations come from the npm package all-the-cities (see README).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'inputs', 'ie');
const SEMO = 'https://reports.sem-o.com';
const UA = { 'User-Agent': 'power-flow-map-build' };
async function text(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: UA, signal: AbortSignal.timeout(150000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.text();
}
const list = async (id, n) => JSON.parse(await text(`${SEMO}/api/v1/documents/static-reports?page_size=${n}&DPuG_ID=${id}&sort_by=PublishTime&order_by=DESC`)).items.map(i => i.ResourceName);
const doc = name => text(`${SEMO}/documents/${name}`);
const rows = xml => [...xml.matchAll(/<PUB_\w+ ([^>]*?)\/>/g)].map(m => Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map(x => [x[1], x[2].replace(/&amp;/g, '&')])));

await mkdir(OUT, { recursive: true });
const save = async (name, body) => { await writeFile(path.join(OUT, name), body); console.log('wrote inputs/ie/' + name); };

const registered = rows(await doc((await list('BM-001', 1))[0])).filter(x => x.UnitType === 'GEN');
const fuel = Object.fromEntries(rows(await doc((await list('BM-091', 1))[0])).map(x => [x.ResourceName, x.FuelType]));
await save('units.json', JSON.stringify(registered.map(x => ({ id: x.UnitID, f: fuel[x.UnitID] || '', n: x.UnitName || '' }))));

// every other recent daily meter file: about a month of days
const met = {};
for (const name of (await list('BM-086', 60)).filter((_, i) => i % 4 === 0)) {
  for (const m of (await doc(name)).matchAll(/ResourceName="(GU_\d+)"[^>]*?StartTime="[^T]+T(\d\d)[^"]*"[^>]*?MeteredMW="([-\d.]+)"/g)) {
    const s = met[m[1]] ||= { max: 0, night: 0 }, hour = +m[2], mw = +m[3];
    s.max = Math.max(s.max, mw);
    if (hour >= 19 || hour < 5) s.night = Math.max(s.night, mw);
  }
}
await save('met.json', JSON.stringify(met));

const query = '[out:json][timeout:90];nwr["power"="plant"](51.3,-10.8,55.5,-5.3);out center tags;';
let osm = null;
for (const host of ['https://overpass-api.de', 'https://overpass.kumi.systems', 'https://overpass.private.coffee']) {
  try {
    const body = await text(`${host}/api/interpreter`, { method: 'POST', body: new URLSearchParams({ data: query }) });
    JSON.parse(body);
    osm = body;
    break;
  } catch (e) { console.warn(e.message); }
}
if (!osm) throw new Error('no Overpass server answered; try again later');
await save('osm.json', osm);
await save('nuts.geojson', await text('https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2021_4326_LEVL_3.geojson'));
