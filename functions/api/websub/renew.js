/**
* [2026-12-16] POST /api/websub/renew – obnoví odběry WebSub, kterým se blíží konec platnosti. Volá ji workflow
* .github/workflows/websub-renewal.yml (.site-checks/websub-renew.mjs), aby odběry vydržely i bez spuštěného WordPressu.
* Logika a popis odpovědi jsou ve functions/_lib/websub.js, nastavení ve functions/README.md („Novinky zpřátelených webů (WebSub)“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleRenewRequest } from '../../_lib/websub.js';

export const onRequest = ( context ) => handleRenewRequest( context );
