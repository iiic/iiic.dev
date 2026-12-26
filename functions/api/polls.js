/**
* [2026-12-23] /api/polls – hlasování v anketách šablony domdocument-template (blok a widget „Anketa“, modul
* js/modules/poll.mjs) ze statického webu i z webu WordPressu. Hlasuje se jen na hlavní adrese webu (CANONICAL_ORIGINS).
* Logika a popis odpovědi jsou ve functions/_lib/polls.js. Nastavení: functions/README.md, „Ankety“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handlePollsRequest } from '../_lib/polls.js';

export const onRequest = handlePollsRequest;
