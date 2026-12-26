/**
* [2026-12-22] /api/dashboard/pagespeed – rychlost webu pro WordPress (šablona domdocument-template): GET Core Web Vitals
* návštěvníků z Chrome UX Report (celý web po týdnech a měřené stránky) pro stránku Analytická data a nástroj Rychlost webu,
* POST jedno měření PageSpeed Insights (Lighthouse) z nástroje a z automatického měření na nástěnce. Jen s platným tokenem
* podepsaným WordPressem (hlavička Authorization), logika a popis odpovědi jsou ve functions/_lib/dashboard-pagespeed.js.
* Nastavení: functions/README.md, „Rychlost webu (PageSpeed Insights a CrUX)“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handlePageSpeedRequest } from '../../_lib/dashboard-pagespeed.js';

export const onRequest = handlePageSpeedRequest;
