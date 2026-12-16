/**
* [2026-12-16] Přihlášení aplikací pro Mastodon k účtu webu ve fediverzu – Cloudflare Pages Function pro /oauth/* (authorize,
* consent, token, revoke; adresy jsou dané API Mastodonu). Logika je ve functions/_lib/mastodon-oauth.js, popis ve
* functions/README.md („Přihlášení z aplikací pro Mastodon“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleOauthRequest } from '../_lib/mastodon-oauth.js';

export const onRequest = ( context ) => handleOauthRequest( context );
