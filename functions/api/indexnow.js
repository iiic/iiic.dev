/**
* [2026-12-22] POST /api/indexnow – odešle adresu příspěvku do IndexNow a vrátí, co vyhledávač odpověděl (stavový kód).
* Volá ji tlačítko „IndexNow“ ve výpisu příspěvků WordPressu (js/modules/admin-edit-helper.mjs šablony domdocument-template)
* s tokenem podepsaným WordPressem. Logika a popis odpovědi jsou ve functions/_lib/indexnow.js, popis ve functions/README.md
* („IndexNow“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleIndexNowRequest } from '../_lib/indexnow.js';

export const onRequest = ( context ) => handleIndexNowRequest( context );
