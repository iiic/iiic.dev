/**
* [2026-12-16] /api/websub/queue – odběry WebSub a doručené novinky pro WordPress (šablona domdocument-template,
* \FUNCTIONS\WEBSUB\exchange(); plugin Zpřátelené weby). Jen s platným tokenem podepsaným WordPressem (scope ddt-websub). Logika
* a popis odpovědi jsou ve functions/_lib/websub.js, nastavení ve functions/README.md („Novinky zpřátelených webů (WebSub)“).
* Volá se na *.pages.dev – cesta je v ADMIN_API_PATHS (functions/_lib/zone-settings.js).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleQueueRequest } from '../../_lib/websub.js';

export const onRequest = ( context ) => handleQueueRequest( context );
