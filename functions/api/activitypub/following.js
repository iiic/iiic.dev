/**
* [2026-12-16] Účty, které web ve fediverzu sleduje – Cloudflare Pages Function pro /api/activitypub/following: kolekce jen
* s počtem (seznam se nevydává, stejně jako u sledujících). Logika je ve functions/_lib/mastodon-actions.js, popis ve
* functions/README.md („Přihlášení z aplikací pro Mastodon“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleFollowingRequest } from '../../_lib/mastodon-actions.js';

export const onRequest = ( context ) => handleFollowingRequest( context );
