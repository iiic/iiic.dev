/**
* [2026-12-11] /api/micropub – Micropub endpoint (W3C): GET q=config / q=syndicate-to, POST nový příspěvek h-entry
* → 202 Accepted + Location (příspěvek vyjde s příštím exportem z WordPressu). Logika je ve functions/_lib/micropub.js,
* nastavení ve functions/README.md („Publikování z aplikací (Micropub a IndieAuth)“). Odpovídá jen na hlavní adrese webu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleMicropubRequest } from '../../_lib/micropub.js';

export const onRequest = ( context ) => handleMicropubRequest( context );
