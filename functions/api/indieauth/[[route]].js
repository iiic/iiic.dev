/**
* [2026-12-11] /api/indieauth/* – přihlášení aplikací účtem webu (IndieAuth) pro publikování přes Micropub: metadata,
* authorize (žádost → stránka souhlasu, výměna kódu za identitu), consent (stránka souhlasu), token, revoke, introspect.
* Logika je ve functions/_lib/indieauth.js, nastavení ve functions/README.md („Publikování z aplikací (Micropub
* a IndieAuth)“). Odpovídá jen na hlavní adrese webu (MICROPUB_ORIGIN).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleIndieAuthRequest } from '../../_lib/indieauth.js';

export const onRequest = ( context ) => handleIndieAuthRequest( context );
