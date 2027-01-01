/**
* [2026-12-31] /R2/<token>/<název souboru> – tajný odkaz na soubor přijatý přes /api/upload (šablona domdocument-template, volba
* „Veřejné odkazy na přijaté soubory“). Soubor z bucketu R2 dostane každý, kdo adresu zná. Logika a ochrany jsou ve
* functions/_lib/upload-links.js, popis ve functions/README.md („Odkazy na přijaté soubory“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleFileRequest } from '../_lib/upload-links.js';

export const onRequest = ( context ) => handleFileRequest( context );
