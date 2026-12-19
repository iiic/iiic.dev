/**
* [2026-12-19] /api/dashboard/search-console – Google Search Console pro WordPress (šablona domdocument-template):
* GET přehled vlastnosti (kliknutí a zobrazení ve vyhledávání Google po dnech, nejčastější dotazy, stránky, země
* a zařízení, sitemapy) pro stránku Analytická data, POST akce nástroje Google Search Console (odeslání a odebrání
* sitemapy, kontrola adresy). Jen s platným tokenem podepsaným WordPressem (hlavička Authorization), logika a popis
* odpovědi jsou ve functions/_lib/dashboard-search-console.js. Nastavení: functions/README.md, „Google Search Console“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleSearchConsoleRequest } from '../../_lib/dashboard-search-console.js';

export const onRequest = handleSearchConsoleRequest;
