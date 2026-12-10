/**
* [2026-12-10] GET /api/activitypub-comments – odpovědi z fediverza na články webu pro moderování ve WordPressu (šablona
* domdocument-template: Komentáře a widget „Fediverzum“ na nástěnce, js/modules/admin-activitypub-comments.mjs). Jen
* s platným tokenem podepsaným WordPressem (scope ddt-activitypub-comments), do D1 nic nezapisuje. Logika a popis odpovědi
* jsou ve functions/_lib/activitypub-admin.js, nastavení ve functions/README.md („Fediverzum (ActivityPub)“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleCommentsRequest } from '../_lib/activitypub-admin.js';

export const onRequest = ( context ) => handleCommentsRequest( context );
