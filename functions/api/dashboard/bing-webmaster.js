/**
* [2026-12-23] /api/dashboard/bing-webmaster – Bing Webmaster Tools pro WordPress (šablona domdocument-template): GET přehled
* webu (prokliky a zobrazení po dnech, procházení, nejčastější dotazy a stránky, sitemapy, chyby procházení) pro stránku
* Analytická data a nástroj Bing Webmaster Tools, POST akce nástroje (přidání a ověření webu, odeslání a odebrání sitemapy,
* stav adresy v indexu). Jen s platným tokenem podepsaným WordPressem (hlavička Authorization), logika a popis odpovědi jsou
* ve functions/_lib/bing-webmaster.js. Nastavení: functions/README.md, „Bing Webmaster Tools“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleBingWebmasterRequest } from '../../_lib/bing-webmaster.js';

export const onRequest = handleBingWebmasterRequest;
