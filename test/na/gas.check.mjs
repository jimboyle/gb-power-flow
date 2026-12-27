// node test/na/gas.check.mjs [--live]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseGas, parseWeekly, figures, mexico, thin, GJ_PER_MMCF, respond } from '../../server/na/gas.mjs';

const geo = JSON.parse(fs.readFileSync(new URL('../../data/na/gas.json',import.meta.url)));
assert.equal(geo.regions.length,5);
for (const cc of ['CA','US']) assert(geo.pipes.some(p=>p.cc===cc && p.d.startsWith('M')));
for (const border of ['CA-US','MX-US']) assert(geo.crossings.some(x=>x.border===border && x.point));
for (const p of [...geo.lng,...geo.storage,...geo.points]) assert(Number.isFinite(p.x) && Number.isFinite(p.y));
const rows = [
  ['NG.RNGWHHD.D','Spot',[['20240301',3.3],['20240228',2.8]]],
  ['NG.NW2_EPG0_SWO_R48_BCF.W','Lower 48',[['20240223',100],['20240216',115]]],
  ['NG.N9102CN2.M','Imports',[['202402',290]]],
  ['NG.N9132MX2.M','Exports',[['202402',580]]],
  ['NG.NA1277_YEPRT-NCA_2.M','Eastport, ID Natural Gas Pipeline Imports From Canada, Monthly',[['202402',58]]],
  ['NG.NGM_EPG0_EVT_NUS-Z00_MMCF.M','Total LNG',[['202402',870]]],
  ['NG.NGM_EPG0_ENG_YSPL-Z00_MMCF.M','Sabine Pass, LA Liquefied Natural Gas Exports, Monthly',[['202402',116]]]
];
const text = rows.map(([series_id,name,data])=>JSON.stringify({series_id,name,data,f:series_id.at(-1),units:'Million Cubic Feet'})).join('\n');
const d = figures(parseGas(text), Date.parse('2024-02-29'));
assert.equal(d.price.value,2.8);
assert.equal(d.storage.total.change,-15);
assert.equal(d.storage.total.avg5,null);
assert.equal(d.borders.totals.caToUs,10);
assert.equal(d.borders.totals.usToMx,20);
assert.equal(d.borders.totals.mxToUs,null);
assert.equal(d.borders.points['eastport-id'].in,2);
assert.equal(d.lng.total,30);
assert.equal(d.lng.terminals['sabine-pass'].out,4);
// The weekly release: newer than the bulk file, it gives the week; before its week, the bulk file does.
const release = {current_week:'2024-03-01', year_ago:'2023-03-02', series:[48,31,32,33,34,35].map(id=>({series_id:`png.nw2_epg0_swo_r${id}_bcf.w`, units:'billion cubic feet',
  data:[['2024-03-01',90],['2024-02-23',100],['2023-03-02',80]], calculated:{net_change:-10,'5yr-avg':70}}))};
const w = parseWeekly(release);
assert.deepEqual(figures(parseGas(text), Date.parse('2024-03-07'), w).storage.total, {bcf:90,change:-10,yearAgo:80,avg5:70});
assert.equal(figures(parseGas(text), Date.parse('2024-02-29'), w).storage.week,'2024-02-23');
assert.throws(() => parseWeekly({current_week:'2024-03-01',series:[]}));
const row = (name, q, extra) => ({Fecha:'46327','Nodo Comercial':name,Zona:'Zona 3',Cantidad:String(q),...extra});
const m = mexico([row('V061 RAMONES', 2*GJ_PER_MMCF, {Origen:'Importaci\u00f3n'}), row('V999 NEW', GJ_PER_MMCF, {Origen:'Nacional'})], [row('E001 A', 3*GJ_PER_MMCF), row('E002 B', '')]);
assert.equal(m.day,'2026-11-01');
assert.deepEqual([m.total.injection,m.total.imports,m.total.extraction],[3,2,3]);
assert(Number.isFinite(m.points[0].x) && m.points[1].x===null);
assert.equal(m.zones.find(z=>z.id==='3').nodes,1);
assert.deepEqual(thin([[0,0],[1,0.1],[2,0]],1),[[0,0],[2,0]]);
if (process.argv.includes('--live')) {
  // CENAGAS's slow downloads carry on in the background after a reply goes without them: ask again for up to 4 minutes.
  let r = await respond(null);
  for (let i = 0; i < 24 && process.env.CENAGAS !== '0' && r.notes.some(n => /CENAGAS .*(loading|unavailable)/.test(n)); i++) {
    await new Promise(ok => setTimeout(ok, 10000)); r = await respond(null);
  }
  assert(r.storage.total.bcf>0 && r.price.value>0);
  assert(Math.abs(Object.values(r.storage.regions).reduce((a,b)=>a+b.bcf,0)-r.storage.total.bcf)<=3);
  assert(r.borders.totals.caToUs>0 && r.borders.totals.usToMx>0 && r.lng.total>0);
  assert(r.canada.points.length && r.canada.points.every(p=>Number.isFinite(p.mmcfd)));
  if (process.env.CENAGAS !== '0') {
    const x = r.mexico;
    assert(x.points.length>15 && x.zones.length===9 && x.pipes.length>=5, r.notes.join(' '));
    assert(x.total.injection>2000 && x.total.injection<9000 && Math.abs(x.total.injection/x.total.extraction-1)<0.15);
    console.log('CENAGAS',x.day,Math.round(x.total.injection),'in',Math.round(x.total.extraction),'out',x.pipes.length,'systems');
  } else assert.equal(r.mexico,null);
  console.log(r.storage.week,r.borders.month,r.price.day,r.canada.points.length+' CER points');
}
console.log('ok gas');
