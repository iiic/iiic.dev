/**
* [2026-12-11] POST /api/webmention – oznámení Webmention (W3C) od jiného webu, že jeho stránka (source) odkazuje na
* stránku tohoto webu (target). Uloží ho do D1 k ověření a moderování ve WordPressu (šablona domdocument-template).
* Logika a popis odpovědí jsou ve functions/_lib/mentions.js, nastavení ve functions/README.md („Zmínky z jiných webů“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleWebmentionRequest } from '../_lib/mentions.js';

export const onRequest = ( context ) => handleWebmentionRequest( context );
