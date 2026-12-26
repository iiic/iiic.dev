/**
* [2026-12-23] /api/dashboard/internet-archive – Internet Archive pro WordPress (šablona domdocument-template): GET stav klíčů
* archive.org a archivace po nasazení, POST kontrola vnějších odkazů z článků s nejbližší kopií z Wayback Machine (nástroj
* Nástroje → Internet Archive). Jen s platným tokenem podepsaným WordPressem (hlavička Authorization), logika a popis odpovědi
* jsou ve functions/_lib/internet-archive.js. Nastavení: functions/README.md, „Internet Archive (archivace a mrtvé odkazy)“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleDashboardRequest } from '../../_lib/internet-archive.js';

export const onRequest = ( context ) => handleDashboardRequest( context );
