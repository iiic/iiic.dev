/**
* [2026-12-23] /api/dashboard/orders – objednávky e-shopu pro WordPress (E-shop → Objednávky a Nastavení prodeje): výpis,
* detail, změna stavu, smazání osobních údajů, nastavení e-mailů. Jen s tokenem podepsaným WordPressem (hlavička
* Authorization), volá se na <projekt>.pages.dev – cesta je v ADMIN_API_PATHS (functions/_lib/zone-settings.js). Logika je
* ve functions/_lib/orders-admin.js. Nastavení: functions/README.md, „Objednávky e-shopu“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleAdminRequest } from '../../_lib/orders-admin.js';

export const onRequest = handleAdminRequest;
