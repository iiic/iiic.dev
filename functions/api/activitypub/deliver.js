/**
* [2026-12-10] Rozesílání článků sledujícím ve fediverzu (ActivityPub) – Cloudflare Pages Function pro
* /api/activitypub/deliver (šablona domdocument-template). Volá ji workflow .github/workflows/activitypub-delivery.yml
* (skript .site-checks/activitypub-deliver.mjs) s tokenem ACTIVITYPUB_DELIVERY_TOKEN. Logika a popis jsou
* ve functions/_lib/activitypub-delivery.js, popis ve functions/README.md („Fediverzum (ActivityPub)“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleDeliverRequest } from '../../_lib/activitypub-delivery.js';

export const onRequest = ( context ) => handleDeliverRequest( context );
