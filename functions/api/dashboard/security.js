/**
* [2026-12-18] GET /api/dashboard/security – provoz zóny podle zdroje (IP adresy, typy zařízení, operační systémy,
* prohlížeče, metody HTTP, země, verze HTTP) a bezpečnostní události pro stránku Analytická data ve WordPressu (šablona
* domdocument-template). Jen s platným tokenem podepsaným WordPressem (hlavička Authorization), logika a popis odpovědi
* jsou ve functions/_lib/dashboard-security.js. Nastavení: functions/README.md, „Údaje pro nástěnku WordPressu“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleSecurityRequest } from '../../_lib/dashboard-security.js';

export const onRequest = handleSecurityRequest;
