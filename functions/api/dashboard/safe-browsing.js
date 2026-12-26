/**
* [2026-12-23] /api/dashboard/safe-browsing – Google Safe Browsing pro WordPress (nástroj Nástroje → Safe Browsing a kontrola
* odkazů článku po uložení), jen s tokenem podepsaným WordPressem. Logika functions/_lib/safe-browsing.js, popis
* functions/README.md, „Google Safe Browsing“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), upravovat ho ve šabloně.
*/

import { handleDashboardRequest } from '../../_lib/safe-browsing.js';

export const onRequest = ( context ) => handleDashboardRequest( context );
