/**
* [2026-12-10] GET /api/dashboard/activitypub – počty fediverza (sledující, oblíbení, sdílení, odpovědi, fronta rozesílání)
* pro stránku Analytická data a widget „Fediverzum“ na nástěnce WordPressu (šablona domdocument-template). Token
* nástěnky (scope ddt-dashboard), do D1 nic nezapisuje. Logika a popis odpovědi jsou ve functions/_lib/activitypub-admin.js.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleStatsRequest } from '../../_lib/activitypub-admin.js';

export const onRequest = ( context ) => handleStatsRequest( context );
