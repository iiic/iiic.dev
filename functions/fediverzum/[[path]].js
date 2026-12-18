/**
* [2026-12-17] Veřejný přehled příspěvků účtu webu ve fediverzu – Cloudflare Pages Function pro /fediverzum/. Stránku vytváří
* export, příspěvky do ní doplní functions/_lib/mastodon-profile.js (popis ve functions/README.md, „Přihlášení z aplikací pro
* Mastodon“). Cesta je \VARS\MASTODON_API::PROFILE_PATH v šabloně a PATHS.PROFILE v mastodon.js – při změně přejmenovat i složku.
* Jiné adresy pod /fediverzum/ Function pustí dál na soubory webu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleProfileRequest } from '../_lib/mastodon-profile.js';

export const onRequest = ( context ) => context.params.path?.length ? context.next() : handleProfileRequest( context );
