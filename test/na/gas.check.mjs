// node test/na/gas.check.mjs [--live]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseGas, figures, respond } from '../../server/na/gas.mjs';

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
if (process.argv.includes('--live')) {
  const r = await respond(null);
  assert(r.storage.total.bcf>0 && r.price.value>0);
  assert(Math.abs(Object.values(r.storage.regions).reduce((a,b)=>a+b.bcf,0)-r.storage.total.bcf)<=3);
  assert(r.borders.totals.caToUs>0 && r.borders.totals.usToMx>0 && r.lng.total>0);
  assert(r.canada.points.length && r.canada.points.every(p=>Number.isFinite(p.mmcfd)));
  console.log(r.storage.week,r.borders.month,r.price.day,r.canada.points.length+' CER points');
}
console.log('ok gas');
