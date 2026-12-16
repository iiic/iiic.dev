/**
* [2026-12-16] Klientské API Mastodonu pro účet webu ve fediverzu – Cloudflare Pages Function pro /api/v2/* (aplikace Tusky,
* Elk, Phanpy…). Logika je ve functions/_lib/mastodon-api.js, popis ve functions/README.md („Přihlášení z aplikací pro
* Mastodon“). Bez zapnuté volby ve WordPressu (MASTODON_API_USERS) odpoví 404.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleApiRequest } from '../../_lib/mastodon-api.js';

export const onRequest = ( context ) => handleApiRequest( context );
