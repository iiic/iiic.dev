/**
* [2026-12-26] Úmyslné chyby ve skriptu stránky pro kontrolu CodeQL (podrobně api.js): na řádcích s poznámkou „CodeQL: pravidlo“
* musí analýza to pravidlo najít. Soubor nic nespouští a na web se nedostane.
*/

const name = decodeURIComponent( location.hash.slice( 1 ) );

document.querySelector( 'h1' ).innerHTML = name; // CodeQL: js/xss
document.querySelector( 'p' ).innerHTML = document.querySelector( 'input' ).value; // CodeQL: js/xss-through-dom
location.href = new URLSearchParams( location.search ).get( 'next' ); // CodeQL: js/client-side-unvalidated-url-redirection
addEventListener( 'message', ( event ) => eval( event.data ) ); // CodeQL: js/code-injection
