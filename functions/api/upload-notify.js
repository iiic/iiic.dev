/**
* [2026-12-08] Nastavení oznámení o přijatých souborech z administrace WordPressu – Cloudflare Pages Function pro
* /api/upload-notify (šablona domdocument-template, modul js/modules/admin-upload-notify.mjs). Logika a popis jsou ve
* functions/_lib/upload-notify-admin.js, oznámení posílá functions/_lib/upload-notify.js, popis ve functions/README.md
* („Oznámení o nových souborech“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleNotifyRequest } from '../_lib/upload-notify-admin.js';

export const onRequest = ( context ) => handleNotifyRequest( context );
