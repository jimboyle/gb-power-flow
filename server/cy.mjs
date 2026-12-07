// Cyprus's figures (docs/COUNTRY.md), served at /api/cy. One zone, _CY: an island system with no interconnector.
// Source: ENTSO-E Transparency Platform, carrying the publications of TSO Cyprus (EU Regulation 543/2013; reuse allowed
// with the source named), through server/entsoe.mjs:
//   load (6.1.A) and generation by type (16.1.B&C)  half-hours, about an hour behind (measured 7 December 2026)
//   output per unit (16.1.A)                        the five Vasilikos units, the next day
//   day-ahead price (12.1.D)                        half-hours, known the day before
// Generation runs about a fifth below load at every hour. TSO Cyprus's own chart (tsoc.org.cy) shows more conventional
// generation than ENTSO-E's oil figure (404 MW against 310 MW on 5 December 2026 at 00:00 UTC). That site is not used:
// it answers Node with a Cloudflare bot check, and states no licence.
import fs from 'node:fs';
import { hasToken, EIC, load, generation, units as unitOutput, dayAhead } from './entsoe.mjs';
import { bad, sum, isoMin as iso, optionalBy, replier } from './util.mjs';

const HH = 1800000, H = 3600000;

const WAIT = 24000;

let stationIds = null;   // ENTSO-E unit code -> station id, from the geo file (scripts/build_cy.mjs)
const stations = () => (stationIds ||= JSON.parse(fs.readFileSync(new URL('../data/geo-cy.json', import.meta.url), 'utf8')).entsoe);

async function build(asked) {
  if (!hasToken()) throw bad('no ENTSO-E token on this server, so no Cypriot figures');
  const failed = [], base = Math.floor(asked / HH) * HH, deadline = Date.now() + WAIT;
  const [loadRows, genRows, all, priceRows] = await Promise.all([
    load(EIC._CY, base - 3 * H, base + H), generation(EIC._CY, base - 3 * H, base + H),
    optionalBy(unitOutput(EIC._CY, base - 3 * H, base + HH), deadline, failed, new Map()),
    optionalBy(dayAhead(EIC._CY, base - 53 * H, base + 27 * H), deadline, failed, []),
  ]);
  const demandAt = new Map(loadRows);
  let t;
  for (let h = base; h >= base - 3 * H; h -= HH) if (demandAt.has(h) && genRows.get(h)?.gen.Oil !== undefined) { t = h; break; }
  if (t === undefined) throw bad('no ENTSO-E load and generation for Cyprus in the three hours before ' + iso(asked));

  const prices = priceRows.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  const ids = stations(), units = {};
  for (const [eic, u] of all) {
    const p = u.points.find(p => p[0] === t);
    if (p && ids[eic]) units[ids[eic]] = (units[ids[eic]] || 0) + p[1];
  }
  for (const id in units) units[id] = Math.max(0, Math.round(units[id]));

  const demand = Math.round(demandAt.get(t));
  const gen = Object.fromEntries(Object.entries(genRows.get(t).gen).map(([k, v]) => [k, Math.max(0, Math.round(v))]));
  const charge = Math.round(genRows.get(t).charge);
  const notes = ['Figures cover the grid run by TSO Cyprus. The north of the island has its own grid and is not included.'];
  const gap = Math.round(sum(Object.values(gen)) - charge - demand);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: generation less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand)${gap < 0 ? '. ENTSO-E\'s generation figures appear to leave out part of the oil-fired plant' : ''}.`);
  if (!Object.keys(units).length) notes.push('Station output is published the next day; until then stations are estimated from the oil total.');

  const reply = {
    t, source: 'TSO Cyprus via ENTSO-E Transparency Platform',
    zones: { _CY: { demand, gen, charge } },
    national: { demand, gen, netImport: 0, co2: null },
    borders: [],
    prices: prices.length ? { _CY: prices } : {},
    imbalances: {},
    units, unitsAt: Object.keys(units).length ? t : null,
    notes,
  };
  return { reply, partial: failed };
}

// The reply cache (util.mjs), by half-hour: times more than 36 hours old are kept 6 hours, and only a complete reply is a
// last good one.
export const respond = replier('cy', build, { step: HH, past: 36 * H, good: (reply, partial) => !partial.length });
