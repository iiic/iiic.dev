/**
* [2026-12-10] Sledující účtu webu ve fediverzu (ActivityPub) – Cloudflare Pages Function pro /api/activitypub/followers
* (šablona domdocument-template): kolekce jen s počtem sledujících z D1, seznam účtů se nevydává. Logika je
* ve functions/_lib/activitypub.js (handleFollowersRequest()), popis ve functions/README.md („Fediverzum (ActivityPub)“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleFollowersRequest } from '../../_lib/activitypub.js';

export const onRequest = ( context ) => handleFollowersRequest( context );
