/**
* [2026-12-11] GET /api/mentions – zmínky z jiných webů (Webmention a pingback) pro WordPress (šablona domdocument-template:
* stránka Komentáře, js/modules/admin-mentions.mjs). Jen s platným tokenem podepsaným WordPressem (scope ddt-mentions), do
* D1 nic nezapisuje. Logika a popis odpovědi jsou ve functions/_lib/mentions.js, nastavení ve functions/README.md
* („Zmínky z jiných webů“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleMentionsRequest } from '../_lib/mentions.js';

export const onRequest = ( context ) => handleMentionsRequest( context );
