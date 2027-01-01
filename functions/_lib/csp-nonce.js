/**
* [2026-12-04] Content-Security-Policy s nonce pro statický web na Cloudflare Pages (šablona domdocument-template, volba
* „Content-Security-Policy s nonce“ v Nastavení → Samostatné části a volby šablony → Statický export – hosting,
* \FUNCTIONS\STATIC_EXPORT\getCspNonceMode()). Middleware functions/_middleware.js (export ho do repozitáře dá jen se
* zapnutou volbou a s hostingem „web i API na Cloudflare Pages“) volá handleRequest() pro každý požadavek, který podle
* _routes.json v kořeni webu spouští Pages Functions.
*
* Co dělá se stránkou HTML (GET a HEAD, adresa stránky – isPageRequest()):
* - vygeneruje nový náhodný nonce (NONCE_BYTES bajtů, base64) – pro každou odpověď jiný,
* - přidá ho atributem nonce ke každému <script> (i s src a i k import mapě nebo speculationrules), <style>
*   a <link> se stylem nebo přednačtením (needsNonce()) – HTMLRewriter Cloudflare, proudově, bez načtení celé stránky,
* - pošle hlavičku Content-Security-Policy (režim MODE_ENFORCE), nebo Content-Security-Policy-Report-Only (režim
*   MODE_REPORT_ONLY – prohlížeč nic neblokuje, porušení jen vypíše do konzole) s politikou z policyFor().
* Ostatní požadavky (API, soubory, které _routes.json nevynechal) projdou beze změny.
*
* Nonce je v HTML jen v odpovědi z Function, soubory ve statickém webu (a v gitu) ho nemají – výstup exportu je pro
* stejná data pořád stejný (pravidlo 14 šablony).
*
* Mezipaměť: stránka s nonce se nesmí potkat se starší hlavičkou nebo starším tělem. Prohlížeč by po odpovědi 304
* spojil uložené tělo (starý nonce) s hlavičkami nové odpovědi, takže Function u stránek odebere podmínky požadavku
* (If-None-Match, If-Modified-Since, Range, If-Range) a z odpovědi ETag a Last-Modified – stránka přijde vždy celá
* s novým nonce. Uloží-li si ji prohlížeč (pravidlo Cache-Control z Nástroje → Cache statického webu), uloží tělo
* i hlavičku spolu, takže si odpovídají.
*
* Nastavení (wrangler.toml, sekce [vars] – zapisuje ho export):
*   CSP_NONCE                    MODE_REPORT_ONLY / MODE_ENFORCE; jiná hodnota nebo chybějící proměnná = nic nedělat
*   CSP_SCRIPT_ATTRIBUTE_HASHES  hashe (sha256-…) obsahu atributů on…="…" ze stránek webu oddělené mezerou – export je
*                                spočítá ze všech stránek. Šablona je má u modulů ověřovaných přes SRI
*                                (\FUNCTIONS\TEMPLATE\verifiedModuleScript(): onload / onerror zapíše výsledek načtení)
*                                a nonce na obsluhu události v atributu nepůsobí – bez hashe s 'unsafe-hashes' by je
*                                politika zablokovala a moduly, které na výsledek čekají (Dialogic na webu), by se nespustily.
*   CSP_NONCE_SKIP               [2026-12-31] cesty stránek oddělené mezerou, které odejdou přesně tak, jak jsou v repozitáři: bez
*                                nonce, takže jejich HTML jde ověřit podle otisku (Nástroje → WAICT, pravidla pro jednotlivé stránky).
*                                Politiku mají v _headers, místo nonce s otisky svých skriptů a stylů
*   BROWSER_REPORTS_ORIGIN       [2026-12-23] hlavní adresa webu se zapnutým příjmem hlášení prohlížečů – politika dostane
*                                report-uri a report-to a stránka hlavičku Reporting-Endpoints (functions/_lib/browser-reports.js)
*
* Politika (policyFor()) – „strict CSP“ podle web.dev/articles/strict-csp:
*   script-src 'nonce-…' 'strict-dynamic' 'unsafe-hashes' 'sha256-…' https: 'unsafe-inline'
*     Spustí se jen skript s nonce a to, co sám načte ('strict-dynamic': moduly přes import(), skript komentářové služby
*     z comment-service.mjs). https: a 'unsafe-inline' jsou jen pro staré prohlížeče bez CSP 3 – nové je s nonce
*     a 'strict-dynamic' ignorují.
*   style-src 'self' 'nonce-…'
*     Styly z vlastního webu (i ty, které přidá JavaScript – knihovna Dialogic si svůj styl připojuje sama), cizí styly
*     a bloky <style> jen s nonce. [2026-12-18] Cizí styly šablona už nemá: odkaz na Google Fonts (Rubik) je pryč, písma
*     jsou jen z vlastního webu.
*   style-src-attr 'unsafe-inline'
*     Atributy style="…" v obsahu (bloky WordPressu) zůstávají povolené.
*   object-src 'none'; base-uri 'self'
*     Bez pluginů (<object>, <embed>) a bez cizího <base>, který by přesměroval relativní adresy skriptů s nonce.
*   report-uri https://doména/api/browser-reports; report-to default
*     [2026-12-23] Jen se zapnutým příjmem hlášení (proměnná BROWSER_REPORTS_ORIGIN, functions/_lib/browser-reports.js):
*     porušení politiky hlásí prohlížeč na /api/browser-reports – Chrome, Edge a Safari přes report-to (koncový bod default
*     z hlavičky Reporting-Endpoints, kterou stránce dá i tahle Function – nespoléhá na _headers), Firefox přes report-uri
*     (report-to nezná; prohlížeč, který zná oboje, report-uri ignoruje). V režimu jen hlásit tak porušení nekončí jen
*     v konzoli – nástroj Hlášení prohlížečů ve WordPressu je sečte.
*
* Politika ze souboru _headers: [2026-12-26] zůstane z ní frame-ancestors (kdo smí stránku vložit do rámu – frameAncestorsOf())
* jako další samostatná politika, vždy vynucovaná, i v režimu jen hlásit. Export ji dává stránkám povolení aplikace a návratu
* z přihlášení ('none' – clickjacking). Dřív zmizela s celou hlavičkou a platilo jen frame-ancestors z pravidla zóny
* (X-Frame-Options prohlížeč vedle frame-ancestors nepoužije). Ostatní direktivy z _headers se dál zahodí: script-src nebo
* default-src bez nonce by zablokovaly skripty a styly stránky. [2026-12-31] Netýká se stránek z CSP_NONCE_SKIP, ty mají v _headers
* celou politiku.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/csp-nonce.test.mjs. Popis: functions/README.md,
* „Content-Security-Policy s nonce“.
*/

import { ENDPOINT_NAME, reportUrlOf } from './browser-reports.js';
import { isLinkPath } from './upload-links.js'; // [2026-12-31]

/** @type {String} [2026-12-23] hlavička s koncovými body Reporting API (report-to v politice na ni odkazuje) */
export const REPORTING_HEADER = 'Reporting-Endpoints';

/** @type {String} proměnná s režimem (\VARS\STATIC_EXPORT::CSP_MODE_VARIABLE) */
export const MODE_VARIABLE = 'CSP_NONCE';

/** @type {String} proměnná s hashi atributů on… (\VARS\STATIC_EXPORT::CSP_HASHES_VARIABLE) */
export const HASHES_VARIABLE = 'CSP_SCRIPT_ATTRIBUTE_HASHES';

/** @type {String} [2026-12-31] proměnná s cestami stránek, které odejdou beze změny (\VARS\STATIC_EXPORT::CSP_SKIP_VARIABLE) */
export const SKIP_VARIABLE = 'CSP_NONCE_SKIP';

/** @type {String} jen hlásit (\POSSIBILITIES\CSP_NONCE::REPORT_ONLY) */
export const MODE_REPORT_ONLY = 'report-only';

/** @type {String} vynucovat (\POSSIBILITIES\CSP_NONCE::ENFORCE) */
export const MODE_ENFORCE = 'enforce';

/** @type {Object.<String, String>} režim => hlavička odpovědi */
export const HEADERS = Object.freeze( {
	[ MODE_REPORT_ONLY ]: 'Content-Security-Policy-Report-Only',
	[ MODE_ENFORCE ]: 'Content-Security-Policy',
} );

/** @type {String} [2026-12-26] direktiva, kterou určuje _headers, ne politika s nonce – kdo smí stránku vložit do rámu */
const FRAME_ANCESTORS = 'frame-ancestors';

/** @type {Number} náhodných bajtů nonce (128 bitů – web.dev doporučuje aspoň 128) */
export const NONCE_BYTES = 16;

/** @type {Number} nejvíc hashů atributů v politice (\VARS\STATIC_EXPORT::CSP_MAX_ATTRIBUTE_HASHES) */
export const MAX_ATTRIBUTE_HASHES = 100;

/** @type {String} atribut s nonce */
export const NONCE_ATTRIBUTE = 'nonce';

/** @type {RegExp} hash-source z CSP 3 (bez uvozovek) */
const HASH_PATTERN = /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/;

/** @type {Array.<String>} hodnoty rel u <link>, kterým nonce patří (styl, přednačtení skriptu nebo stylu, modul) */
const NONCED_LINK_RELS = [ 'stylesheet', 'preload', 'modulepreload' ];

/** @type {String} API webu (functions/api/) – stránky to nejsou */
const API_PREFIX = '/api/';

/** @type {RegExp} poslední část cesty stránky s příponou */
const PAGE_FILE_PATTERN = /\.html?$/i;

/** @type {Array.<String>} podmínky požadavku, po kterých by odpověď nebyla celá stránka s novým nonce */
const CONDITIONAL_REQUEST_HEADERS = [ 'If-None-Match', 'If-Modified-Since', 'If-Range', 'Range' ];

/** @type {Array.<String>} hlavičky původního souboru, které k tělu s nonce nepatří (délka se mění, validátory by vedly na 304) */
const FILE_RESPONSE_HEADERS = [ 'ETag', 'Last-Modified', 'Content-Length' ];

/** @returns {?String} režim z proměnné CSP_NONCE, null = vypnuto (chybí nebo neznámá hodnota) */
export const modeOf = function ( /** @type {Object} */ env )
{
	const mode = String( env?.[ MODE_VARIABLE ] ?? '' ).trim().toLowerCase();
	return Object.hasOwn( HEADERS, mode ) ? mode : null;
};

/** @returns {Array.<String>} platné hashe z proměnné CSP_SCRIPT_ATTRIBUTE_HASHES (bez opakování, nejvýš MAX_ATTRIBUTE_HASHES) */
export const attributeHashesOf = function ( /** @type {Object} */ env )
{
	const values = String( env?.[ HASHES_VARIABLE ] ?? '' ).split( /[\s,]+/ ).map( ( value ) => value.replace( /^'|'$/g, '' ) );
	return [ ...new Set( values.filter( ( value ) => HASH_PATTERN.test( value ) ) ) ].slice( 0, MAX_ATTRIBUTE_HASHES );
};

/** @returns {String} nový nonce: NONCE_BYTES náhodných bajtů v base64 (znaky povolené v nonce-source) */
export const createNonce = function ()
{
	const bytes = crypto.getRandomValues( new Uint8Array( NONCE_BYTES ) );
	return btoa( String.fromCharCode( ...bytes ) );
};

/**
* @param {String} reportUrl [2026-12-23] adresa příjmu hlášení (reportUrlOf()), '' = bez report-uri a report-to
* @returns {String} hodnota hlavičky Content-Security-Policy (popis direktiv v úvodu souboru)
*/
export const policyFor = function ( /** @type {String} */ nonce, /** @type {Array.<String>} */ attributeHashes = [], /** @type {String} */ reportUrl = '' )
{
	const nonceSource = `'nonce-${ nonce }'`;
	const hashSources = attributeHashes.length ? [ "'unsafe-hashes'", ...attributeHashes.map( ( hash ) => `'${ hash }'` ) ] : [];
	return [
		[ 'script-src', nonceSource, "'strict-dynamic'", ...hashSources, 'https:', "'unsafe-inline'" ],
		[ 'style-src', "'self'", nonceSource ],
		[ 'style-src-attr', "'unsafe-inline'" ],
		[ 'object-src', "'none'" ],
		[ 'base-uri', "'self'" ],
		...( reportUrl !== '' ? [ [ 'report-uri', reportUrl ], [ 'report-to', ENDPOINT_NAME ] ] : [] ),
	].map( ( directive ) => directive.join( ' ' ) ).join( '; ' );
};

/** @returns {String} [2026-12-23] hodnota hlavičky REPORTING_HEADER pro adresu příjmu hlášení */
export const reportingEndpointsFor = ( /** @type {String} */ reportUrl ) => `${ ENDPOINT_NAME }="${ reportUrl }"`;

/** @returns {Boolean} požadavek na stránku: GET / HEAD mimo API, adresa složky (/…/), souboru .html nebo bez přípony */
export const isPageRequest = function ( /** @type {Request} */ request )
{
	if ( request.method !== 'GET' && request.method !== 'HEAD' ) {
		return false;
	}
	const pathname = new URL( request.url ).pathname;
	if ( pathname.startsWith( API_PREFIX ) || isLinkPath( pathname ) ) { // [2026-12-31] přijatý soubor (/R2/…) není stránka, ani když se jmenuje .html – bez podmínek požadavku by nešlo přetáčet video
		return false;
	}
	const last = pathname.slice( pathname.lastIndexOf( '/' ) + 1 );
	return last === '' || PAGE_FILE_PATTERN.test( last ) || !last.includes( '.' );
};

/** @returns {Boolean} [2026-12-31] stránka má podle proměnné CSP_NONCE_SKIP odejít beze změny */
export const isUnchangedPage = function ( /** @type {Object} */ env, /** @type {Request} */ request )
{
	return String( env?.[ SKIP_VARIABLE ] ?? '' ).split( ' ' ).includes( new URL( request.url ).pathname );
};

/** @returns {Request} stejný požadavek bez podmínek (CONDITIONAL_REQUEST_HEADERS) – odpověď bude vždy celá stránka */
export const unconditionalRequest = function ( /** @type {Request} */ request )
{
	const headers = new Headers( request.headers );
	CONDITIONAL_REQUEST_HEADERS.forEach( ( name ) => headers.delete( name ) );
	return new Request( request, { headers } );
};

/** @returns {Boolean} odpověď je stránka HTML */
export const isHtmlResponse = function ( /** @type {Response} */ response )
{
	return ( response.headers.get( 'Content-Type' ) ?? '' ).trim().toLowerCase().startsWith( 'text/html' );
};

/** @returns {Boolean} <link> s tímto rel dostane nonce (styl, přednačtení, modul; rel může mít víc hodnot – „alternate stylesheet“) */
export const needsNonce = function ( /** @type {?String} */ rel )
{
	return String( rel ?? '' ).toLowerCase().split( /\s+/ ).some( ( value ) => NONCED_LINK_RELS.includes( value ) );
};

/**
* [2026-12-26] Direktivy frame-ancestors z vynucované politiky, kterou stránka dostala z _headers. Politik může být víc (odděluje
* je čárka) a platí všechny, v jedné politice platí jen první výskyt direktivy.
* @returns {Array.<String>} direktivy bez opakování, [] = žádná
*/
export const frameAncestorsOf = function ( /** @type {Headers} */ headers )
{
	const directives = ( headers.get( HEADERS[ MODE_ENFORCE ] ) ?? '' ).split( ',' )
		.map( ( policy ) => policy.split( ';' ).map( ( directive ) => directive.trim().split( /\s+/ ) ).find( ( [ name ] ) => name.toLowerCase() === FRAME_ANCESTORS ) )
		.filter( Boolean )
		.map( ( [ , ...sources ] ) => [ FRAME_ANCESTORS, ...sources ].join( ' ' ) );
	return [ ...new Set( directives ) ];
};

/** @returns {Headers} hlavičky stránky s nonce: bez FILE_RESPONSE_HEADERS, s politikou v hlavičce podle režimu a [2026-12-26] s frame-ancestors z _headers */
export const headersWithPolicy = function ( /** @type {Headers} */ original, /** @type {String} */ mode, /** @type {String} */ policy )
{
	const headers = new Headers( original );
	FILE_RESPONSE_HEADERS.forEach( ( name ) => headers.delete( name ) );
	Object.values( HEADERS ).forEach( ( name ) => headers.delete( name ) ); // politiku pro skripty a styly posílá jen tahle Function (jedna, s aktuálním nonce)
	headers.set( HEADERS[ mode ], policy );
	frameAncestorsOf( original ).forEach( ( directive ) => headers.append( HEADERS[ MODE_ENFORCE ], directive ) ); // [2026-12-26] další politika vedle té s nonce, prohlížeč dodrží obě
	return headers;
};

/**
* Middleware Pages Functions (functions/_middleware.js). Rewriter = třída HTMLRewriter (v testech náhrada).
* @returns {Promise.<Response>}
*/
export const handleRequest = async function ( /** @type {Object} */ context, /** @type {?Function} */ Rewriter = globalThis.HTMLRewriter )
{
	const mode = modeOf( context.env );
	if ( mode === null || typeof Rewriter !== 'function' || !isPageRequest( context.request ) || isUnchangedPage( context.env, context.request ) ) {
		return context.next();
	}
	const response = await context.next( unconditionalRequest( context.request ) );
	if ( !isHtmlResponse( response ) ) {
		return response;
	}
	const nonce = createNonce();
	const reportUrl = reportUrlOf( context.env ); // [2026-12-23] příjem hlášení prohlížečů ('' = vypnutý)
	const headers = headersWithPolicy( response.headers, mode, policyFor( nonce, attributeHashesOf( context.env ), reportUrl ) );
	if ( reportUrl !== '' ) {
		headers.set( REPORTING_HEADER, reportingEndpointsFor( reportUrl ) ); // stejnou hodnotu dává _headers – set ji nezdvojí
	}
	const addNonce = { element: ( element ) => { element.setAttribute( NONCE_ATTRIBUTE, nonce ); } };
	const addLinkNonce = {
		element: ( element ) =>
		{
			if ( needsNonce( element.getAttribute( 'rel' ) ) ) {
				element.setAttribute( NONCE_ATTRIBUTE, nonce );
			}
		},
	};
	return new Rewriter()
		.on( 'script', addNonce )
		.on( 'style', addNonce )
		.on( 'link', addLinkNonce )
		.transform( new Response( response.body, { status: response.status, statusText: response.statusText, headers } ) );
};
