/**
* [2026-12-31] /api/dashboard/uploads – přijaté soubory a jejich tajné odkazy pro WordPress (šablona domdocument-template, nástroj
* Nástroje → Přijaté soubory): výpis, nový odkaz a zrušení odkazu. Jen s platným tokenem podepsaným WordPressem (hlavička
* Authorization), logika a popis odpovědi jsou ve functions/_lib/upload-links-admin.js. Popis: functions/README.md, „Odkazy
* na přijaté soubory“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleUploadsRequest } from '../../_lib/upload-links-admin.js';

export const onRequest = ( context ) => handleUploadsRequest( context );
