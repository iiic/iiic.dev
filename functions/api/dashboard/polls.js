/**
* [2026-12-23] /api/dashboard/polls – výsledky anket a jednotlivé hlasy pro WordPress (meta box „Výsledky“ na stránce
* ankety) a vynulování hlasů. Jen s tokenem podepsaným WordPressem (hlavička Authorization), volá se na <projekt>.pages.dev
* – cesta je v ADMIN_API_PATHS (functions/_lib/zone-settings.js). Logika je ve functions/_lib/polls.js. Nastavení:
* functions/README.md, „Ankety“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleAdminRequest } from '../../_lib/polls.js';

export const onRequest = handleAdminRequest;
