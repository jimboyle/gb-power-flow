// Stocks in Bcf, trade and throughput in MMcf/day. See docs/na/gas.md.
import { naturalGas } from './eia.mjs';
import { ll } from './projection.mjs';
import { memo, fetchRetry, bad } from '../util.mjs';

const H = 3600000;
const date = d => d.slice(0,4) + '-' + d.slice(4,6) + (d.length > 6 ? '-' + d.slice(6) : '');
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
const totalIds = { caToUs:'NG.N9102CN2.M', usToCa:'NG.N9132CN2.M', mxToUs:'NG.N9102MX2.M', usToMx:'NG.N9132MX2.M' };
const lngId = 'NG.NGM_EPG0_EVT_NUS-Z00_MMCF.M';
const extra = { 'corpus-christi':[27.89,-97.26], 'cameron-calcasieu-pass':[29.76,-93.32], plaquemines:[29.65,-89.96] };

export function parseGas(text) {
  const series = new Map(), points = [], exports = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"series_id"')) continue;
    const s = JSON.parse(line);
    if (!s.data?.length) continue;
    if (s.f === 'W' && s.series_id.includes('_SWO_R') || s.series_id === 'NG.RNGWHHD.D') series.set(s.series_id, s.data);
    if (s.f !== 'M' || s.units !== 'Million Cubic Feet') continue;
    if (Object.values(totalIds).includes(s.series_id) || s.series_id === lngId) series.set(s.series_id,s.data);
    const match = /^(.+?, [A-Z]{2})\s+Natural Gas Pipeline (Imports From|Exports to) (Canada|Mexico), Monthly$/i.exec(s.name);
    if (match) points.push({ name:match[1], dir:/Imports/i.test(match[2])?'in':'out', border:match[3]==='Canada'?'CA-US':'MX-US', data:s.data });
    if (/_ENG_Y\w+-Z00_MMCF\.M$/.test(s.series_id)) exports.push({name:s.name.split(/\s+Liquefied Natural Gas/i)[0], data:s.data});
  }
  if (!series.size) throw bad('No EIA natural gas series');
  return {series,points,exports};
}

export function figures({series,points,exports}, t) {
  const until = new Date(t).toISOString().slice(0,10).replaceAll('-','');
  const latest = id => (series.get(id)||[]).filter(([d,v]) => d <= until && Number.isFinite(v));
  const history = latest('NG.RNGWHHD.D').slice(0,60).reverse().map(([d,v]) => [date(d),v]);
  const price = history.length ? {hub:'Henry Hub',unit:'$/MMBtu',day:history.at(-1)[0],value:history.at(-1)[1],series:history,credit:'EIA'} : null;
  const stocks = id => latest('NG.NW2_EPG0_SWO_R'+id+'_BCF.W');
  const week = stocks(48)[0]?.[0];
  function level(id) {
    const a = stocks(id), bcf = a[0]?.[1];
    if (!week || a[0]?.[0] !== week) return null;
    // Closest weekly observation to the same calendar day in each previous year.
    const prev = Array.from({length:5}, (_,i) => {
      const target = Date.parse((+week.slice(0,4)-i-1)+date(week).slice(4));
      return a.find(([d]) => Math.abs(Date.parse(date(d))-target) < 4*86400000)?.[1];
    });
    return {bcf, change:a[1]?bcf-a[1][1]:null, yearAgo:prev[0]??null, avg5:prev.every(Number.isFinite)?prev.reduce((a,b)=>a+b)/5:null};
  }
  const storage = week ? {week:date(week),unit:'Bcf',total:level(48),regions:{east:level(31),midwest:level(32),south_central:level(33),mountain:level(34),pacific:level(35)}} : null;
  const daily = (a,m) => {
    const v = a?.find(([d]) => d===m)?.[1];
    return Number.isFinite(v) ? v/new Date(Date.UTC(+m.slice(0,4), +m.slice(4), 0)).getUTCDate() : null;
  };
  const m = latest(totalIds.caToUs)[0]?.[0], l = latest(lngId)[0]?.[0];
  const borders = m ? {month:date(m),unit:'MMcf/d',points:{},totals:Object.fromEntries(Object.entries(totalIds).map(([k,id])=>[k,daily(series.get(id),m)]))} : null;
  if (m) for (const p of points) {
    const v = daily(p.data,m);
    if (v == null) continue;
    const key = slug(p.name).replace('sault-st-marie','sault-ste-marie').replace('rio-grande-tx','rio-grande-city-tx');
    (borders.points[key] ||= {name:p.name,border:p.border,in:null,out:null})[p.dir] = v;
  }
  const lng = l ? {month:date(l),unit:'MMcf/d',total:daily(series.get(lngId),l),terminals:{}} : null;
  if (l) for (const p of exports) {
    const out = daily(p.data,l);
    if (!out) continue;
    const id = slug(p.name.split(',')[0]), coords = extra[id];
    const [x,y] = coords ? ll(...coords) : [null,null];
    lng.terminals[id] = {name:p.name,out,x,y};
  }
  return {storage,borders,lng,price};
}

// CER CSV. Distinct key points can carry the same gas, so never add them up.
async function pipeline(system) {
  const csv = await fetchRetry('https://www.cer-rec.gc.ca/open/energy/throughput-capacity/'+system+'-throughput-and-capacity.csv',
    {as:'text',timeout:16000,tries:1});
  if (!csv.split('\n',1)[0].includes('Throughput (1000 m3/d)')) throw bad('CER columns changed');
  const records = new Map();
  for (const line of csv.trim().split(/\r?\n/).reverse()) {
    const [day,,,,,name,point,lat,lon,direction,trade,cap,v] = line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    if (!v || !Number.isFinite(+v) || !(+lat>0 && +lon<0)) continue;
    const id = system+'-'+slug(point);
    if (records.has(id)) continue;
    const [x,y] = ll(+lat,+lon);
    records.set(id,{id,system:name,name:point,x,y,day,direction,trade,mmcfd:+v*0.0353146667,capacity:cap && Number.isFinite(+cap)?+cap*0.0353146667:null});
  }
  return [...records.values()];
}

export async function respond(t) {
  const at = t ?? Date.now(), notes = [];
  const [us,...systems] = await Promise.allSettled([
    memo('na:gas:eia',6*H,async()=>parseGas(await naturalGas())),
    ...['ngtl','foothills','alliance','westcoast'].map(k=>memo('na:gas:'+k,24*H,()=>pipeline(k)))
  ]);
  const points = systems.flatMap(s=>s.status==='fulfilled'?s.value:[]).filter(p=>p.day<=new Date(at).toISOString().slice(0,10));
  if (us.status==='rejected' && !points.length) throw bad('Gas publishers unavailable');
  if (us.status==='rejected') notes.push('US gas data unavailable.');
  if (systems.some(s=>s.status==='rejected')) notes.push('Some Canadian pipeline reports are unavailable.');
  const canada = points.length ? {points,unit:'MMcf/d',day:points.map(p=>p.day).sort().at(-1)} : null;
  const blocks = us.status==='fulfilled' ? figures(us.value,at) : {storage:null,borders:null,lng:null,price:null};
  return {t:at,source:'US Energy Information Administration and Canada Energy Regulator',...blocks,canada,notes};
}
