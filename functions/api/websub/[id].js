/**
* [2026-12-16] /api/websub/<id> – adresa odběru novinek zpřátelených webů (WebSub) pro hub: GET = ověření odběru, POST =
* doručení novinky. <id> je náhodný klíč odběru z D1. Logika je ve functions/_lib/websub.js, nastavení ve functions/README.md
* („Novinky zpřátelených webů (WebSub)“). Pevné cesty queue a renew mají přednost (soubory vedle).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleCallbackRequest } from '../../_lib/websub.js';

export const onRequest = ( context ) => handleCallbackRequest( context );
