/**
* [2026-12-23] /api/dashboard/browser-reports – hlášení prohlížečů pro WordPress (šablona domdocument-template): přehled za
* zvolené období a kontrola nových hlášení pro nástěnku (nástroj Nástroje → Hlášení prohlížečů). Jen s platným tokenem
* podepsaným WordPressem (hlavička Authorization), logika a popis odpovědi jsou ve functions/_lib/browser-reports.js.
* Nastavení: functions/README.md, „Hlášení prohlížečů (Reporting API)“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleDashboardRequest } from '../../_lib/browser-reports.js';

export const onRequest = ( context ) => handleDashboardRequest( context );
