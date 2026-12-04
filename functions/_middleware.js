/**
* [2026-12-04] Content-Security-Policy s nonce pro stránky statického webu (šablona domdocument-template, volba
* „Content-Security-Policy s nonce“ v sekci Statický export – hosting). Každá stránka HTML dostane nový nonce ve všech
* <script>, <style> a <link> se stylem a hlavičku Content-Security-Policy (nebo …-Report-Only) – functions/_lib/csp-nonce.js.
*
* Export tenhle soubor do repozitáře dá jen se zapnutou volbou a s hostingem „web i API na Cloudflare Pages“, spolu
* s pravidly .github/cloudflare-routes.json – workflow site-checks.yml je při nasazení zkopíruje do kořene webu jako
* _routes.json: obrázky, styly a skripty Function nespouští (nepočítají se do limitu požadavků Pages Functions).
* Middleware v kořeni functions/ běží i před API (functions/api/) – to pustí dál beze změny.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Content-Security-Policy s nonce“.
*/

import { handleRequest } from './_lib/csp-nonce.js';

export const onRequest = ( context ) => handleRequest( context );
