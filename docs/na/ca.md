# Canada

Build with `node scripts/na/build_ca.mjs`. Geography uses Statistics Canada boundaries and table 25-10-0022-01,
NRCan wind turbine data, and the 2017 NACEI plant and crossing inventories under the Open Government Licence – Canada.
The Alberta and Ontario generator lists also use operator reports. Some station coordinates are approximate.

The map counts provinces with both a load and a supply figure. It leaves the remaining provinces grey.
The interties can still carry measurements from a reporting neighbour.

- [IESO](https://reports-public.ieso.ca/public/) supplies Ontario generator output, hourly averages of
  five-minute demand and actual intertie flows, and day-ahead zonal prices. Hours end in fixed EST.
- [Hydro-Québec](https://donnees.hydroquebec.com/) provides demand, generation and interchanges.
  The generation midpoint is matched to the half-hour earlier start of the exchange period.
- [AESO](http://ets.aeso.ca/ets_web/ip/Market/Reports/CSDReportServlet?contentType=csv) supplies Alberta
  internal load, asset output and exchanges. Cogeneration is grouped with gas. The report's clock has no UTC
  offset: Alberta has kept UTC−6 all year since March 2026. The report titles only its gas blocks; the builder
  takes Hydro, Storage, Solar, Wind and Other from their order.
- AESO's [pool price report](http://ets.aeso.ca/ets_web/ip/Market/Reports/SMPriceReportServlet?contentType=csv)
  (`beginDate`, `endDate` as MMDDYYYY) supplies the hourly pool price, CAD/MWh, by hour ending, also for past times.
  [Terms](https://www.aeso.ca/legal/) of both: copying for non-commercial use only; other use needs written permission.
- [Yukon Energy](https://yukonenergy.ca/energy-in-yukon/electricity-101/electricity-generation?chart=current)
  publishes hourly hydro, wind, solar and thermal for the last day, inline in the page; it lags 1 to 3 hours.
  Yukon is isolated, so demand is the sum (estimated: includes losses). Thermal (LNG and diesel) is shown as gas.
  No reuse terms are published; the data is given "as is".
- [Nova Scotia Power](https://resourcesprd-nspower.aws.silvertech.net/oasis/current_report.shtml)
  publishes net load, wind and interchange. Non-wind generation is the balance, labelled Other.

Historical requests use available IESO, Hydro-Québec and Yukon Energy (24 h) observations and the AESO price.
The current-only AESO supply and Nova Scotia reports are omitted.

## New Brunswick: built, switched off (`NBPOWER=1`)

[NB Power](https://tso.nbpower.com/Public/en/SystemInformation_realtime.asp) publishes load, demand and scheduled
interchange with ISO-NE, EMEC, MPS, Québec, Nova Scotia and PEI (positive is export), in Atlantic time.
Its [terms](https://www.nbpower.com/en/terms-of-use) forbid copying, redistributing or republishing without written
permission, so it is off by default. No fuel mix is published: supply is demand plus net export, as Other.
EMEC and MPS (northern Maine) go to `US`. Where Québec or Nova Scotia report the same link, their figure is kept.

Past times are not read: the [hourly archive](https://tso.nbpower.com/Public/en/system_information_archive.aspx)
(ASP.NET form, month and year) is not implemented. tso.nbpower.com did not connect from the development machine
on 2026-12-27; it answered 200 from trath. `node inputs/na/ca/nbtest.mjs` tests the parser on a saved page.

## Not added (checked 2026-12-27)

- **Prince Edward Island**: the government's wind energy page and its data host `wdf.princeedwardisland.ca` sit
  behind a Radware bot check (302 to `validate.perfdrive.com`), from here and from trath. Not forced. The NB-PEI
  cable flow comes with New Brunswick.
- **Saskatchewan**: SaskPower publishes system load only (`/api/sitecore/Content/GetSystemLoad`, JSON, keyless,
  answers from trath). No generation or full interchange, and the page would draw a load-only province as all imports.
- **Newfoundland and Labrador**: [NL Hydro](https://nlhydro.com/about-us/our-electricity-system/supply-and-demand/)
  gives island demand (not Labrador) and Muskrat Falls and Churchill Falls output only: no provincial totals.
- **British Columbia**: BC Hydro answers from trath (actual intertie flows, BA load XLS), but its
  [legal terms](https://www.bchydro.com/siteinfo/legal.html) forbid re-use online, and the load file was last
  updated 2026-12-24, three days earlier. The interties are already measured by AESO and EIA.
- The Canadian Centre for Energy Information re-serves scraped utility data (including PEI and NB). Not used: an
  aggregator, freshness unchecked.
