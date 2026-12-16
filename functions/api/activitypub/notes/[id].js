/**
* [2026-12-16] Poznámky a sdílení napsané v aplikaci pro Mastodon – Cloudflare Pages Function pro
* /api/activitypub/notes/<číslo> (adresa je ID poznámky ve fediverzu): serverům JSON, prohlížeči stránka. Logika je ve
* functions/_lib/mastodon-actions.js, popis ve functions/README.md („Přihlášení z aplikací pro Mastodon“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleNoteRequest } from '../../../_lib/mastodon-actions.js';

export const onRequest = ( context ) => handleNoteRequest( context );
