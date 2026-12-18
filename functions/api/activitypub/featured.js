/**
* [2026-12-17] Připnuté příspěvky účtu webu ve fediverzu – Cloudflare Pages Function pro /api/activitypub/featured (kolekce,
* na kterou odkazuje profil účtu). Logika je ve functions/_lib/mastodon-actions.js, popis ve functions/README.md
* („Přihlášení z aplikací pro Mastodon“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleFeaturedRequest } from '../../_lib/mastodon-actions.js';

export const onRequest = ( context ) => handleFeaturedRequest( context );
