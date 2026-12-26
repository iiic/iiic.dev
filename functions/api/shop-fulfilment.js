/**
* [2026-12-24] POST /api/shop-fulfilment – jeden kousek synchronizace e-shopu se skladovou službou (předání objednávek
* z fronty, zásoby, stavy zásilek, vybrané dobírky, výdejní místa). Volá ho workflow .github/workflows/shop-fulfilment.yml
* (.site-checks/shop-fulfilment-sync.mjs), aby se objednávky předávaly i bez provozu webu a spuštěného WordPressu.
* Logika a popis odpovědi jsou ve functions/_lib/shop-fulfilment-run.js, nastavení ve functions/README.md („Expedice
* objednávek“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleFulfilmentRequest } from '../_lib/shop-fulfilment-run.js';

export const onRequest = ( context ) => handleFulfilmentRequest( context );
