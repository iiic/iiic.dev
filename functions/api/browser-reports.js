/**
* [2026-12-23] /api/browser-reports – příjem hlášení z prohlížečů návštěvníků (Reporting API, Network Error Logging,
* report-uri z Content-Security-Policy). Adresu dávají prohlížečům hlavičky ze souboru _headers a politika z functions/_middleware.js.
* Do D1 jdou jen souhrnné počty za den bez osobních údajů. Logika je ve functions/_lib/browser-reports.js. Nastavení:
* functions/README.md, „Hlášení prohlížečů (Reporting API)“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleReportRequest } from '../_lib/browser-reports.js';

export const onRequest = ( context ) => handleReportRequest( context );
