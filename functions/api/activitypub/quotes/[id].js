/**
* [2026-12-17] Schválené citace příspěvků a článků webu – Cloudflare Pages Function pro /api/activitypub/quotes/<číslo>
* (dokument QuoteAuthorization, podle kterého si ostatní servery citaci ověří). Logika je ve functions/_lib/mastodon-quotes.js,
* popis ve functions/README.md („Přihlášení z aplikací pro Mastodon“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleQuoteAuthorizationRequest } from '../../../_lib/mastodon-quotes.js';

export const onRequest = ( context ) => handleQuoteAuthorizationRequest( context );
