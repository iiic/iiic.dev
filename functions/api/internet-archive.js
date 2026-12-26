/**
* [2026-12-23] /api/internet-archive – archivace stránek statického webu v Internet Archive (Save Page Now) po nasazení.
* Volá ji workflow .github/workflows/internet-archive.yml (skript .site-checks/internet-archive-save.mjs), jen na hlavní adrese
* webu. Logika a popis odpovědi jsou ve functions/_lib/internet-archive.js. Nastavení: functions/README.md, „Internet
* Archive (archivace a mrtvé odkazy)“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleSaveRequest } from '../_lib/internet-archive.js';

export const onRequest = ( context ) => handleSaveRequest( context );
