/**
* [2026-12-17] Obrázky, videa a zvuk z příspěvků psaných v aplikacích pro Mastodon – Cloudflare Pages Function pro
* /api/activitypub/media/<soubor> (veřejné, z bucketu R2). Logika je ve functions/_lib/mastodon-media.js, popis ve
* functions/README.md („Přihlášení z aplikací pro Mastodon“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleMediaFileRequest } from '../../../_lib/mastodon-media.js';

export const onRequest = ( context ) => handleMediaFileRequest( context );
