# US wholesale power prices (`server/na/us_prices.mjs`)

`isoPrices(t)` returns `{ prices, currency, priceKind, notes, partial }`, hourly rows in USD/MWh, from 50 h before `t`
to 26 h after. `server/na/us.mjs` merges it. Check: `node test/na/us_prices.check.mjs [--past=<ms>]`.

## Sources and terms

Terms read on 27 December 2026. MISO and ISO-NE prices are disabled. Set `MISO_PRICES=1` or `ISONE_PRICES=1` only with permission to fetch and display the data.

| Zone | Source | Price | Terms |
|---|---|---|---|
| `_CISO` | CAISO OASIS, `PRC_LMP` DAM, `TH_SP15_GEN-APND`, https://oasis.caiso.com | day-ahead | Use allowed if notices are kept and California ISO is credited. https://www.caiso.com/privacy-terms-of-use |
| Western areas | OASIS `ELAP_*`: `PRC_LMP` DAM (`_PACE`, `_PACW`, `_PGE`), else `PRC_RTPD_LMP` | day-ahead, else 15-min real-time as hourly mean | as CAISO |
| `_MISO` | `https://docs.misoenergy.org/marketreports/<day>_da_expost_lmp.csv`, `INDIANA.HUB` | day-ahead ex-post | **Restrictive.** Terms forbid publishing or publicly displaying site content, and automated access. https://www.misoenergy.org/meet-miso/legal-and-privacy/ |
| `_NYIS` | `https://mis.nyiso.com/public/csv/damlbmp/<day>damlbmp_zone.csv`, plain mean of 11 load zones | day-ahead | All rights reserved. Images, video and logos may not be reused; data is not addressed. https://www.nyiso.com/legal-notice |
| `_ISNE` | `https://www.iso-ne.com/histRpts/da-lmp/WW_DALMP_ISO_<day>.csv`, `.H.INTERNAL_HUB` | day-ahead | **Restrictive.** Says duplication or non-personal use may violate copyright. https://www.iso-ne.com/legal-privacy |
| `_SWPP` | SPP file browser `da-lmp-by-location`, mean of `SPPNORTH_HUB` and `SPPSOUTH_HUB` | day-ahead | No data clause seen. https://www.spp.org/terms-conditions/ |
| `_PJM` | Data Miner 2 `da_hrl_lmps`, Western Hub (pnode 51288) | day-ahead | Not checked: check Data Miner's redistribution terms before adding a key. |

Credits to show: California ISO, MISO, NYISO, ISO New England Inc., Southwest Power Pool, ERCOT (and PJM).

## Not working

- **ERCOT: US servers only.** Public API report NP4-190-CD (DAM Settlement Point Prices), `HB_HUBAVG`, day-ahead,
  Central prevailing time. Needs an API Explorer account (https://apiexplorer.ercot.com): subscription key, username,
  password, as `ERCOT_KEY=`, `ERCOT_USER=`, `ERCOT_PASSWORD=` lines in `/etc/power-flow/ercot.env` (root only;
  setup.sh passes it as credential `ercot`) or the file named by `ERCOT_ENV_FILE`. Sign-in works from anywhere, but the
  data API answers non-US addresses with an Incapsula block page (checked 2026-12-27 from Ireland, the UK and Germany),
  so this only works once the server is in the US. Not yet checked against ERCOT's own price display. Terms: not read
  (www.ercot.com is bot-walled); check before relying on it.
- **PJM: no price** without a key (`api.pjm.com` answers 401). The keyed code is written but **untested**. Get a free
  key, then set `PJM_API_KEY` or put it in `inputs/na/prices/pjm.key`.
- **SPP: no price from here.** `portal.spp.org` and `marketplace.spp.org` do not accept a connection from the
  development machine. The code is written to SPP's published file layout and tested only on made-up rows. It may work
  from the production server; check there. A failure is remembered for 15 minutes.
- Western areas with no price in OASIS: `_CHPD`, `_DOPD`, `_GCPD`, `_IID`, `_PSCO`.

## Behaviour

- Never throws. `partial` holds failed requests; ERCOT, and PJM without a key, appear only in `notes`.
- A source slower than 14 s is left out of that reply. Its request carries on into the cache.
- OASIS allows one request per few seconds, so ours are queued 5.2 s apart. Cold calls take 8 to 14 s; warm calls a few
  ms. Several past moments asked at once can leave CAISO out of the first reply.
- Cache: published day files 6 h, tomorrow's missing file 15 min, CAISO day-ahead 30 min, real-time 5 min.
- NYISO keeps daily files about ten days; older days come from the monthly zip.
- Market days: MISO is EST all year; NYISO and ISO-NE are Eastern prevailing (23 and 25 hour days handled); CAISO and
  SPP give GMT times.
