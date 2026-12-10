/**
* [2026-12-10] Schránka účtu webu ve fediverzu (ActivityPub) – Cloudflare Pages Function pro /api/activitypub/inbox
* (šablona domdocument-template, sekce „Statický web – fediverzum (ActivityPub)“). Sem posílají servery fediverza sledování,
* odpovědi, oblíbení a sdílení článků. Logika a popis jsou ve functions/_lib/activitypub-inbox.js, popis ve
* functions/README.md („Fediverzum (ActivityPub)“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleInboxRequest } from '../../_lib/activitypub-inbox.js';

export const onRequest = ( context ) => handleInboxRequest( context );
