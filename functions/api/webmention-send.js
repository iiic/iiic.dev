/**
* [2026-12-15] POST /api/webmention-send – odešle zmínky (Webmention) z článků statického webu podle seznamu
* webmention/outbox.json z exportu (šablona domdocument-template). Volá ji workflow .github/workflows/webmention-sending.yml
* (.site-checks/webmention-send.mjs). Logika a popis odpovědi jsou ve functions/_lib/webmention-send.js, nastavení ve
* functions/README.md („Odesílání zmínek (Webmention)“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleSendRequest } from '../_lib/webmention-send.js';

export const onRequest = ( context ) => handleSendRequest( context );
