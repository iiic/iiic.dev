/**
* [2026-12-11] GET /api/micropub/queue – příspěvky z aplikací (Micropub) pro export WordPressu (šablona domdocument-template,
* \FUNCTIONS\MICROPUB\importQueue()). Jen s platným tokenem podepsaným WordPressem (scope ddt-micropub), do D1 nic
* nezapisuje. Logika a popis odpovědi jsou ve functions/_lib/micropub.js, nastavení ve functions/README.md („Publikování
* z aplikací (Micropub a IndieAuth)“). Volá se na *.pages.dev – cesta je v ADMIN_API_PATHS (functions/_lib/zone-settings.js).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleQueueRequest } from '../../_lib/micropub.js';

export const onRequest = ( context ) => handleQueueRequest( context );
