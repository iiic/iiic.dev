/**
* [2026-12-11] POST /api/pingback – XML-RPC pingback.ping( source, target ) od jiného webu (WordPress a další), že jeho
* stránka odkazuje na stránku tohoto webu. Statický web nemá xmlrpc.php – tahle trasa ho pro pingbacky nahrazuje a zmínku
* uloží do D1 stejně jako Webmention. Logika je ve functions/_lib/mentions.js, nastavení ve functions/README.md
* („Zmínky z jiných webů“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handlePingbackRequest } from '../_lib/mentions.js';

export const onRequest = ( context ) => handlePingbackRequest( context );
