/**
* [2026-12-23] /api/safe-browsing – Google Safe Browsing vlastního webu (úvodní stránka a adresy ze sitemapy), veřejná trasa
* bez vstupu. Volá ji každý den .site-checks/tls-check.mjs (workflow Kontrola certifikátů a TLS). Logika
* functions/_lib/safe-browsing.js, popis functions/README.md, „Google Safe Browsing“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), upravovat ho ve šabloně.
*/

import { handleSiteRequest } from '../_lib/safe-browsing.js';

export const onRequest = ( context ) => handleSiteRequest( context );
