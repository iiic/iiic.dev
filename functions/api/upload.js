/**
* [2026-12-04] Přijímání souborů do Cloudflare R2 – Cloudflare Pages Function pro /api/upload (šablona
* domdocument-template, modul js/modules/file-drop-upload.mjs na statickém webu). Logika, nastavení a popis tras jsou
* ve functions/_lib/upload.js, popis ve functions/README.md („Přijímání souborů do R2“).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { handleRequest } from '../_lib/upload.js';

export const onRequest = ( context ) => handleRequest( context );
