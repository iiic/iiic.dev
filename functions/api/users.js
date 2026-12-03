/**
* [2026-12-02] GET /api/users – účty z databáze D1 s jejich přístupovými klíči pro stránku Uživatelé → Uživatelé z Cloudflare
* D1 ve WordPressu (šablona domdocument-template). Jen s platným tokenem podepsaným WordPressem (hlavička Authorization),
* do D1 nic nezapisuje. Logika a popis odpovědi jsou ve functions/_lib/users.js. Nastavení: functions/README.md,
* „Účty z D1 ve WordPressu“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleUsersRequest } from '../_lib/users.js';

export const onRequest = handleUsersRequest;
