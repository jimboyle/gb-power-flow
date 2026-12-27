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
  internal load, asset output and exchanges. Cogeneration is grouped with gas. The report's local clock has
  no UTC offset. A clock more than half an hour ahead of polling is treated as one hour ahead.
- [Nova Scotia Power](https://resourcesprd-nspower.aws.silvertech.net/oasis/current_report.shtml)
  publishes net load, wind and interchange. Non-wind generation is the balance, labelled Other.

Historical requests use available IESO and Hydro-Québec observations. The two current-only reports are omitted.
