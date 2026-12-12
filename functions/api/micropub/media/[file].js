/**
* [2026-12-11] GET /api/micropub/media/<soubor> – obrázek nahraný přes media endpoint Micropubu (z R2). Náhled v aplikaci
* a zdroj, odkud si ho WordPress při importu příspěvku stáhne do knihovny médií. Logika je ve functions/_lib/micropub.js.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleMediaFileRequest } from '../../../_lib/micropub.js';

export const onRequest = ( context ) => handleMediaFileRequest( context );
