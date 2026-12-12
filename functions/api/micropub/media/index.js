/**
* [2026-12-11] POST /api/micropub/media – media endpoint Micropubu: obrázek (multipart/form-data, pole file) do R2
* → 201 Created + Location. Logika je ve functions/_lib/micropub.js, nastavení ve functions/README.md („Publikování
* z aplikací (Micropub a IndieAuth)“). Odpovídá jen na hlavní adrese webu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleMediaUploadRequest } from '../../../_lib/micropub.js';

export const onRequest = ( context ) => handleMediaUploadRequest( context );
