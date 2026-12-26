/**
* [2026-12-23] /api/orders – objednávky e-shopu šablony domdocument-template ze statického webu: založení, stav objednávky
* podle tajného odkazu a odstoupení od smlouvy (modul js/modules/shop-checkout.mjs), [2026-12-24] zásoby a výdejní místa. Přijímá jen na hlavní adrese webu
* (CANONICAL_ORIGINS). Logika a popis odpovědi jsou ve functions/_lib/orders.js. Nastavení: functions/README.md,
* „Objednávky e-shopu“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleOrdersRequest } from '../_lib/orders.js';
import { fulfilment } from '../_lib/shop-fulfilment-run.js';

export const onRequest = ( context ) => handleOrdersRequest( context, { fulfilment } );
