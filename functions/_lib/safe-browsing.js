/**
* [2026-12-23] Google Safe Browsing pro šablonu domdocument-template: vedou stránky webu nebo odkazy v článcích na
* phishing, malware nebo nežádoucí software? Trasy:
*
*   POST /api/dashboard/safe-browsing   (functions/api/dashboard/safe-browsing.js) – WordPress: nástroj Nástroje → Safe
*        Browsing (vlastní web, odkazy v článcích a komentářích) a kontrola odkazů článku po uložení v editoru. Token
*        podepsaný WordPressem (scope TOKEN_SCOPE, nejvýš TOKEN_MAX_TTL s, údaj CLAIM = { action: check, sha256, count }):
*        tělo { urls: [ adresy ] } skládá WordPress a do tokenu dá jeho otisk SHA-256 – token nejde použít pro jiné adresy.
*   GET  /api/safe-browsing?part=N      (functions/api/safe-browsing.js) – veřejná, jediný vstup je číslo části: zkontroluje
*        vlastní web (úvodní stránku a adresy ze sitemapy nasazeného webu, env.ASSETS) po SITE_PART_SIZE adresách. Volá ji
*        každý den .site-checks/tls-check.mjs (workflow Kontrola certifikátů a TLS – nález = chyba běhu a e-mail z GitHubu)
*        pro všechny části. Odpověď se drží v Cache API SITE_CACHE_SECONDS, takže ji ani častá volání nezmění v mnoho
*        dotazů na Google.
*
* API: Safe Browsing v5 hashes:search (ověřeno 23. 12. 2026 – v4 Lookup API Google označil jako zastaralé). Do Googlu
* nejdou adresy, jen 4bajtové začátky otisků SHA-256 výrazů adresy (přípona domény + předpona cesty – expressionsOf()).
* Google vrátí celé otisky známých hrozeb se stejným začátkem a shodu porovná funkce. Postup podle
* developers.google.com/safe-browsing/v4/urls-hashing (normalizace adresy, výrazy) a referenční dokumentace v5
* (hashes:search, FullHashDetail, cacheDuration – odpověď i bez shody se smí používat jen po tuto dobu, viz prefixCache).
*
* Klíč: tajná proměnná KEY_SECRET (GOOGLE_API_KEY, stejná jako u Rychlosti webu – functions/_lib/dashboard-pagespeed.js;
* v omezení klíče musí být i „Safe Browsing API“). Safe Browsing API je jen pro nekomerční použití (jinak Web Risk API).
*
* Odpověď POST: { version, checked, invalid, expressions, prefixes, requests, cached, matches: [ { url, threats: [ typ ] } ] };
* GET: { version, origin, sitemap, part, parts, total, checked, invalid, matches, checkedAt }. Chyba { error: kód, message } s HTTP stavem.
* Typy hrozeb THREAT_TYPES; podrobnosti s atributem CANARY (ne k vymáhání) a FRAME_ONLY (jen pro rámce – odkazy a stránky
* webu se otevírají v okně) se nepočítají, neznámé typy a atributy se podle dokumentace zahodí.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Google Safe Browsing“. Testy:
* .site-checks/safe-browsing.test.mjs.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, SectionError, json, shortText, stringOf, verifySignedToken, wordpressClaims } from './dashboard.js';
import { KEY_SECRET, PAGESPEED_ERRORS, googleError } from './dashboard-pagespeed.js';
import { limitedText } from './mentions.js';

export { KEY_SECRET };

/** @type {Number} tvar odpovědi (\VARS\SAFE_BROWSING::RESPONSE_VERSION ve WordPressu) */
export const RESPONSE_VERSION = 1;

/** @type {String} */
export const SEARCH_URL = 'https://safebrowsing.googleapis.com/v5/hashes:search';

/** @type {String} scope tokenu WordPressu (\VARS\SAFE_BROWSING::TOKEN_SCOPE) */
export const TOKEN_SCOPE = 'ddt-safe-browsing';

/** @type {Number} s – nejdelší platnost tokenu */
export const TOKEN_MAX_TTL = 120;

/** @type {String} údaj tokenu s otiskem těla (\VARS\SAFE_BROWSING::CLAIM) */
export const CLAIM = 'safeBrowsing';

/** @type {String} */
export const ACTION_CHECK = 'check';

/** @type {String} veřejná trasa (bez lomítka na začátku) – volá ji .site-checks/tls-check.mjs */
export const SITE_PATH = 'api/safe-browsing';

/** @type {String} sitemapa WordPressu na nasazeném webu */
export const SITEMAP_PATH = '/wp-sitemap.xml';

/** @type {Array<String>} typy hrozeb v5 (FullHashDetail.threatType, discovery dokument 23. 12. 2026) */
export const THREAT_TYPES = Object.freeze( [ 'MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION' ] );

/** @type {Object<String, String>} atributy podrobnosti (FullHashDetail.attributes) */
export const ATTRIBUTES = Object.freeze( { CANARY: 'CANARY', FRAME_ONLY: 'FRAME_ONLY' } );

/** @type {Number} adres v jednom POST (WordPress posílá po \VARS\SAFE_BROWSING::BATCH) */
export const MAX_URLS = 100;

/** @type {Number} adres vlastního webu (úvodní stránka + sitemapa) */
export const MAX_SITE_URLS = 2000;

/**
* @type {Number} adres vlastního webu v jednom GET (?part=N): normalizace a otisky 200 adres jsou pár ms CPU – bezplatný tarif
* Workers dovolí 10 ms, celý web najednou by se nevešel (tls-check volá části postupně)
*/
export const SITE_PART_SIZE = 200;

/** @type {Number} dílčích sitemap */
export const MAX_SITEMAPS = 30;

/** @type {Number} znaků adresy */
export const URL_MAX_LENGTH = 2048;

/** @type {Number} B – tělo POST */
export const MAX_BODY_BYTES = 262144;

/** @type {Number} začátků otisků v jednom dotazu na Google (API dovolí 1000, kratší adresa dotazu GET je bezpečnější) */
export const PREFIXES_PER_REQUEST = 250;

/** @type {Number} dotazů na Google za jedno volání (bezplatný tarif Workers dovolí 50 podpožadavků) */
export const MAX_REQUESTS = 30;

/** @type {Number} s – jak dlouho platí odpověď GET v Cache API (s nálezem nejvýš cacheDuration od Googlu) */
export const SITE_CACHE_SECONDS = 3600;

/** @type {Number} ms */
export const REQUEST_TIMEOUT = 15000;

/** @type {Object<String, String>} kódy chyb (texty ve WordPressu: \FUNCTIONS\SAFE_BROWSING\getTexts() → codes) */
export const ERRORS = Object.freeze( {
	KEY_MISSING: 'safe-browsing-key-missing', // chybí GOOGLE_API_KEY
	KEY_INVALID: 'safe-browsing-key-invalid', // Google klíč nezná
	KEY_BLOCKED: 'safe-browsing-key-blocked', // klíč nesmí volat Safe Browsing API (omezení klíče na jiná API)
	KEY_RESTRICTED: 'safe-browsing-key-restricted', // klíč omezený na weby (HTTP referrer) nebo IP adresy
	API_DISABLED: 'safe-browsing-api-disabled', // Safe Browsing API není v projektu Google Cloud zapnuté
	QUOTA: 'safe-browsing-quota', // vyčerpaný limit požadavků
	GOOGLE: 'safe-browsing-api', // jiná chyba API Googlu
	TIMEOUT: 'timeout',
	TOO_MANY: 'safe-browsing-too-many', // adres (otisků) na jedno volání příliš
	NO_ACTION: 'no-action', // token bez údaje CLAIM
	BODY: 'invalid-body', // tělo neodpovídá tokenu nebo nemá tvar { urls }
	PART: 'safe-browsing-part', // GET ?part= mimo rozsah
} );

/** @type {Object<String, String>} kód z googleError() (functions/_lib/dashboard-pagespeed.js) → kód Safe Browsing */
const GOOGLE_CODES = Object.freeze( {
	[ PAGESPEED_ERRORS.KEY_INVALID ]: ERRORS.KEY_INVALID,
	[ PAGESPEED_ERRORS.KEY_BLOCKED ]: ERRORS.KEY_BLOCKED,
	[ PAGESPEED_ERRORS.KEY_RESTRICTED ]: ERRORS.KEY_RESTRICTED,
	[ PAGESPEED_ERRORS.API_DISABLED ]: ERRORS.API_DISABLED,
	[ PAGESPEED_ERRORS.QUOTA ]: ERRORS.QUOTA,
} );

/** @type {String} */
const HEX = '0123456789ABCDEF';

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {Number} začátků otisků v paměti instance (prefixCache) */
const PREFIX_CACHE_LIMIT = 50000;

/**
* Paměť instance: začátek otisku (base64) → { expires (ms), hashes: [ { hash (base64), details } ] }. Dokumentace v5 chce
* odpověď používat jen do uplynutí cacheDuration – i bez shody (negativní výsledek se také má pamatovat).
*
* @type {Map<String, Object>}
*/
const prefixCache = new Map();

/** Vyprázdní paměť instance (testy). */
export const clearSafeBrowsingCache = function ()
{
	prefixCache.clear();
};

// -----------------------------------------------------------------------------------------------------------------------------
// Normalizace adresy a výrazy (developers.google.com/safe-browsing/v4/urls-hashing)

/** @returns {String} text jako bajty UTF-8 (znak = bajt 0–255) */
const binaryOf = function ( /** @type {String} */ text )
{
	if ( !/[^\x00-\x7F]/.test( text ) ) { // ASCII = už bajty (rychlá cesta – bezplatný tarif Workers má 10 ms CPU)
		return text;
	}

	/** @type {String} */
	let binary = '';

	for ( const byte of textEncoder.encode( text ) ) {
		binary += String.fromCharCode( byte );
	}
	return binary;
};

/** @returns {String} opakovaně dekódované %XX, dokud nějaké zbývá (bajty) */
const unescapeAll = function ( /** @type {String} */ value )
{

	/** @type {String} */
	let current = value;

	if ( !current.includes( '%' ) ) {
		return current;
	}
	for ( let round = 0; round < 1024; round++ ) {

		/** @type {String} */
		const next = current.replace( /%([0-9A-Fa-f]{2})/g, ( match, hex ) => String.fromCharCode( parseInt( hex, 16 ) ) );

		if ( next === current ) {
			return current;
		}
		current = next;
	}
	return current;
};

/** @returns {String} bajty ≤ 32, ≥ 127, # a % jako %XX (velká písmena) */
const escapeBytes = function ( /** @type {String} */ value )
{
	if ( !/[\x00-\x20\x23\x25\x7F-\xFF]/.test( value ) ) {
		return value;
	}

	/** @type {String} */
	let escaped = '';

	for ( let index = 0; index < value.length; index++ ) {

		/** @type {Number} */
		const code = value.charCodeAt( index );

		escaped += code <= 32 || code >= 127 || code === 0x23 || code === 0x25 ? '%' + HEX[ code >> 4 ] + HEX[ code & 15 ] : value[ index ];
	}
	return escaped;
};

/** @returns {String|null} adresa IPv4 ve tvaru a.b.c.d z jakéhokoli zápisu (osmičkový, šestnáctkový, méně částí), null = není */
const ipv4Of = function ( /** @type {String} */ host )
{
	if ( !/^[0-9a-fx.]+$/i.test( host ) ) {
		return null;
	}

	/** @type {Array<String>} */
	const parts = host.split( '.' );

	if ( parts.length > 4 ) {
		return null;
	}

	/** @type {Array<Number>} */
	const numbers = [];

	for ( const part of parts ) {

		/** @type {Number} */
		let value;

		if ( /^0x[0-9a-f]+$/i.test( part ) ) {
			value = parseInt( part.slice( 2 ), 16 );
		} else if ( /^0[0-7]+$/.test( part ) ) {
			value = parseInt( part, 8 );
		} else if ( /^(?:0|[1-9][0-9]*)$/.test( part ) ) {
			value = Number( part );
		} else {
			return null;
		}
		if ( !Number.isSafeInteger( value ) ) {
			return null;
		}
		numbers.push( value );
	}

	/** @type {Number} */
	const last = numbers.pop();

	if ( numbers.some( ( number ) => number > 255 ) || last >= 256 ** ( 4 - numbers.length ) ) {
		return null;
	}

	/** @type {Number} */
	const address = numbers.reduce( ( sum, number, index ) => sum + number * 256 ** ( 3 - index ), last );

	return [ 3, 2, 1, 0 ].map( ( shift ) => Math.floor( address / 256 ** shift ) % 256 ).join( '.' );
};

/** @returns {String} cesta s vyřešenými /./ a /../ a bez opakovaných lomítek (lomítko na konci zůstane) */
const normalizePath = function ( /** @type {String} */ path )
{

	/** @type {Array<String>} */
	const segments = path.split( '/' );

	/** @type {Array<String>} */
	const kept = [];

	for ( const segment of segments.slice( 1 ) ) {
		if ( segment === '' || segment === '.' ) {
			continue;
		}
		if ( segment === '..' ) {
			kept.pop();
			continue;
		}
		kept.push( segment );
	}

	/** @type {String} */
	const last = segments[ segments.length - 1 ];

	return '/' + kept.join( '/' ) + ( kept.length && segments.length > 1 && [ '', '.', '..' ].includes( last ) ? '/' : '' );
};

/**
* Normalizace adresy pro Safe Browsing: bez tabulátorů a konců řádků, bez fragmentu, opakovaně dekódované %XX, doména
* bez teček na začátku a konci, malými písmeny, IDN jako punycode, IP adresa jako a.b.c.d, bez uživatele a portu, cesta
* s vyřešenými /./ a /../, nakonec bajty ≤ 32, ≥ 127, # a % jako %XX. Bez schématu = http://.
*
* @returns {Object|null} { scheme, host, path, query (null = bez ?), url }, null = adresa nemá doménu
*/
export const canonicalize = function ( /** @type {*} */ input )
{

	/** @type {String} */
	let text = stringOf( input ).replace( /[\t\r\n]/g, '' ).replace( /^[ \f\v]+|[ \f\v]+$/g, '' );

	/** @type {Number} */
	const hash = text.indexOf( '#' );

	if ( hash !== -1 ) {
		text = text.slice( 0, hash );
	}

	/** @type {String} */
	let scheme = 'http';

	/** @type {RegExpExecArray|null} */
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec( text );

	if ( schemeMatch ) {
		scheme = schemeMatch[ 1 ].toLowerCase();
		text = text.slice( schemeMatch[ 0 ].length );
	}

	/** @type {Number} */
	const authorityEnd = text.search( /[/?]/ );

	/** @type {String} */
	let host = authorityEnd === -1 ? text : text.slice( 0, authorityEnd );

	/** @type {String} */
	const rest = authorityEnd === -1 ? '' : text.slice( authorityEnd );

	/** @type {Number} */
	const queryStart = rest.indexOf( '?' );

	/** @type {String} */
	const rawPath = ( queryStart === -1 ? rest : rest.slice( 0, queryStart ) ) || '/';

	/** @type {String|null} */
	const rawQuery = queryStart === -1 ? null : rest.slice( queryStart + 1 );

	host = host.slice( host.lastIndexOf( '@' ) + 1 ).replace( /:\d*$/, '' );
	if ( /[^\x00-\x7F]/.test( host ) ) { // IDN → punycode (adresa s neplatným znakem zůstane jako bajty)
		try {
			host = new URL( `http://${ host }/` ).hostname;
		} catch {
			// ponechat
		}
	}
	host = unescapeAll( binaryOf( host ) ).replace( /^\.+|\.+$/g, '' ).replace( /\.{2,}/g, '.' ).replace( /[A-Z]/g, ( letter ) => letter.toLowerCase() );
	host = escapeBytes( ipv4Of( host ) ?? host );
	if ( host === '' ) {
		return null;
	}

	/** @type {String} */
	const path = escapeBytes( normalizePath( unescapeAll( binaryOf( rawPath ) ) ) );

	/** @type {String|null} */
	const query = rawQuery === null ? null : escapeBytes( unescapeAll( binaryOf( rawQuery ) ) );

	return { scheme, host, path, query, url: `${ scheme }://${ host }${ path }${ query === null ? '' : '?' + query }` };
};

/**
* Výrazy přípona domény + předpona cesty (nejvýš 5 × 6 = 30): přesná doména a až 4 přípony z posledních pěti částí (bez
* samotné domény nejvyššího řádu, u IP adresy žádné); cesta s dotazem, cesta bez dotazu, kořen a až 3 další adresáře
* od kořene (s lomítkem na konci).
*
* @returns {Array<String>} výrazy bez schématu, např. a.b.c/1/2.html?param=1 … b.c/
*/
export const expressionsOf = function ( /** @type {Object} */ canonical )
{

	/** @type {Array<String>} */
	const hosts = [ canonical.host ];

	if ( !/^\d{1,3}(?:\.\d{1,3}){3}$/.test( canonical.host ) ) {

		/** @type {Array<String>} */
		const parts = canonical.host.split( '.' );

		for ( let index = Math.max( 1, parts.length - 5 ); index <= parts.length - 2; index++ ) {
			hosts.push( parts.slice( index ).join( '.' ) );
		}
	}

	/** @type {Array<String>} */
	const paths = [];

	if ( canonical.query !== null ) {
		paths.push( `${ canonical.path }?${ canonical.query }` );
	}
	paths.push( canonical.path, '/' );

	/** @type {Array<String>} */
	const directories = canonical.path.split( '/' ).slice( 1, -1 );

	for ( let count = 1; count <= Math.min( 3, directories.length ); count++ ) {
		paths.push( `/${ directories.slice( 0, count ).join( '/' ) }/` );
	}

	/** @type {Array<String>} */
	const uniquePaths = [ ...new Set( paths ) ];

	return [ ...new Set( hosts.flatMap( ( host ) => uniquePaths.map( ( path ) => host + path ) ) ) ];
};

/** @returns {String} base64 bajtů */
const base64Of = function ( /** @type {Uint8Array} */ bytes )
{
	return btoa( String.fromCharCode( ...bytes ) );
};

/** @returns {Promise<Uint8Array>} SHA-256 výrazu (ASCII – normalizace vše ostatní zakódovala) */
export const hashOf = async function ( /** @type {String} */ expression )
{
	return new Uint8Array( await crypto.subtle.digest( 'SHA-256', textEncoder.encode( expression ) ) );
};

/** @returns {String} začátek otisku (4 bajty, base64) z celého otisku v base64; '' = neplatný */
const prefixOfHash = function ( /** @type {*} */ fullHash )
{
	try {

		/** @type {String} */
		const bytes = atob( stringOf( fullHash ) );

		return bytes.length === 32 ? btoa( bytes.slice( 0, 4 ) ) : '';
	} catch {
		return '';
	}
};

/** @returns {Number} s z Duration („300s“, „3.5s“); 0 = neplatné */
export const durationSeconds = function ( /** @type {*} */ value )
{

	/** @type {RegExpExecArray|null} */
	const match = /^(\d+(?:\.\d+)?)s$/.exec( stringOf( value ) );

	return match ? Number( match[ 1 ] ) : 0;
};

/**
* Typy hrozeb, které platí pro stránku otevřenou v okně: platný typ, všechny atributy známé (jinak celou podrobnost
* zahodit), bez CANARY a FRAME_ONLY.
*
* @returns {Array<String>}
*/
const threatsOf = function ( /** @type {*} */ details )
{
	return ( Array.isArray( details ) ? details : [] )
		.filter( ( detail ) => THREAT_TYPES.includes( detail?.threatType ) )
		.filter( ( detail ) => ( Array.isArray( detail.attributes ) ? detail.attributes : [] ).every( ( attribute ) => Object.values( ATTRIBUTES ).includes( attribute ) ) )
		.filter( ( detail ) => !( detail.attributes ?? [] ).includes( ATTRIBUTES.CANARY ) && !( detail.attributes ?? [] ).includes( ATTRIBUTES.FRAME_ONLY ) )
		.map( ( detail ) => detail.threatType );
};

/** @returns {Promise<Object>} odpověď hashes:search; chyba = SectionError s kódem z ERRORS */
const searchHashes = async function ( /** @type {Array<String>} */ prefixes, /** @type {String} */ key, /** @type {Function} */ fetchImpl )
{

	/** @type {Response} */
	let response;

	try {
		response = await fetchImpl( `${ SEARCH_URL }?${ prefixes.map( ( prefix ) => 'hashPrefixes=' + encodeURIComponent( prefix ) ).join( '&' ) }`, {
			headers: { 'X-Goog-Api-Key': key, Accept: 'application/json' }, // klíč v hlavičce, ne v adrese
			signal: AbortSignal.timeout( REQUEST_TIMEOUT ),
		} );
	} catch ( error ) {
		if ( error?.name === 'TimeoutError' ) {
			throw new SectionError( ERRORS.TIMEOUT, `Google neodpověděl do ${ REQUEST_TIMEOUT / 1000 } s.` );
		}
		throw new SectionError( ERRORS.GOOGLE, shortText( error?.message ?? error ) );
	}

	/** @type {*} */
	let data = null;

	try {
		data = await response.json();
	} catch {
		data = null;
	}
	if ( !response.ok ) {

		/** @type {SectionError} */
		const error = googleError( response.status, data, 'safe-browsing' );

		throw new SectionError( GOOGLE_CODES[ error.code ] ?? ERRORS.GOOGLE, error.message, error.details );
	}
	if ( !data || typeof data !== 'object' || ( data.fullHashes !== undefined && !Array.isArray( data.fullHashes ) ) ) {
		throw new SectionError( ERRORS.GOOGLE, `Google vrátil nečekaná data (HTTP ${ response.status }).` );
	}
	return data;
};

/**
* Zkontroluje adresy: výrazy → SHA-256 → začátky otisků (ty z paměti instance se neposílají) → hashes:search po
* PREFIXES_PER_REQUEST → shoda celých otisků. Výrazy a začátky se sdílí mezi adresami (stránky jednoho webu mají společnou
* doménu), takže i stovky adres jsou málo dotazů.
*
* @param {Array<String>} urls adresy (neplatné se jen započítají do invalid)
* @param {Object} options { key, fetch, now (ms) }
* @returns {Promise<Object>} { checked, invalid, expressions, prefixes, requests, cached, cacheSeconds (nejkratší
*   cacheDuration odpovědí, null = nic se neposílalo), matches: [ { url, threats } ] }
*/
export const lookup = async function ( /** @type {Array<String>} */ urls, { key, fetch: fetchImpl = fetch, now = Date.now() } = {} )
{

	/** @type {Map<String, String>} výraz → celý otisk (base64) */
	const hashes = new Map();

	/** @type {Map<String, String>} celý otisk → začátek */
	const prefixOf = new Map();

	/** @type {Array<Object>} */
	const entries = [];

	/** @type {Number} */
	let invalid = 0;

	for ( const url of urls ) {

		/** @type {Object|null} */
		const canonical = canonicalize( url );

		if ( canonical === null ) {
			invalid++;
			continue;
		}

		/** @type {Array<String>} */
		const expressions = expressionsOf( canonical );

		for ( const expression of expressions ) {
			hashes.set( expression, '' );
		}
		entries.push( { url: String( url ), expressions } );
	}

	/** @type {Array<String>} */
	const unique = [ ...hashes.keys() ];

	/** @type {Array<Uint8Array>} */
	const digests = await Promise.all( unique.map( hashOf ) );

	unique.forEach( ( expression, index ) => {

		/** @type {String} */
		const fullText = base64Of( digests[ index ] );

		hashes.set( expression, fullText );
		prefixOf.set( fullText, base64Of( digests[ index ].subarray( 0, 4 ) ) );
	} );
	for ( const entry of entries ) {
		entry.hashes = entry.expressions.map( ( expression ) => hashes.get( expression ) );
	}

	/** @type {Set<String>} */
	const prefixes = new Set( prefixOf.values() );

	/** @type {Map<String, Array<String>>} celý otisk hrozby → typy */
	const known = new Map();

	/** @type {Array<String>} */
	const missing = [];

	/** @type {Number} */
	let cached = 0;

	/** @type {Function} */
	const remember = ( /** @type {Array<Object>} */ items ) => {
		for ( const item of items ) {

			/** @type {Array<String>} */
			const threats = threatsOf( item.details );

			if ( threats.length ) {
				known.set( item.hash, [ ...new Set( [ ...( known.get( item.hash ) ?? [] ), ...threats ] ) ] );
			}
		}
	};

	for ( const prefix of prefixes ) {

		/** @type {Object|undefined} */
		const entry = prefixCache.get( prefix );

		if ( entry && entry.expires > now ) {
			cached++;
			remember( entry.hashes );
		} else {
			missing.push( prefix );
		}
	}

	/** @type {Array<Array<String>>} */
	const batches = [];

	for ( let index = 0; index < missing.length; index += PREFIXES_PER_REQUEST ) {
		batches.push( missing.slice( index, index + PREFIXES_PER_REQUEST ) );
	}
	if ( batches.length > MAX_REQUESTS ) {
		throw new SectionError( ERRORS.TOO_MANY, `Adres je na jedno volání příliš (${ missing.length } začátků otisků, nejvýš ${ MAX_REQUESTS * PREFIXES_PER_REQUEST }).` );
	}

	/** @type {Number|null} */
	let cacheSeconds = null;

	for ( const batch of batches ) {

		/** @type {Object} */
		const data = await searchHashes( batch, key, fetchImpl );

		/** @type {Number} */
		const seconds = durationSeconds( data.cacheDuration );

		/** @type {Map<String, Array<Object>>} začátek → otisky z odpovědi */
		const byPrefix = new Map( batch.map( ( prefix ) => [ prefix, [] ] ) );

		for ( const item of data.fullHashes ?? [] ) {

			/** @type {String} */
			const prefix = prefixOfHash( item?.fullHash );

			if ( byPrefix.has( prefix ) ) {
				byPrefix.get( prefix ).push( { hash: stringOf( item.fullHash ), details: item.fullHashDetails } );
			}
		}
		for ( const [ prefix, items ] of byPrefix ) {
			remember( items );
			if ( seconds > 0 ) {
				if ( prefixCache.size >= PREFIX_CACHE_LIMIT ) {
					prefixCache.clear();
				}
				prefixCache.set( prefix, { expires: now + seconds * 1000, hashes: items } );
			}
		}
		cacheSeconds = cacheSeconds === null ? seconds : Math.min( cacheSeconds, seconds );
	}

	/** @type {Array<Object>} */
	const matches = [];

	for ( const entry of entries ) {

		/** @type {Array<String>} */
		const threats = [ ...new Set( entry.hashes.flatMap( ( hash ) => known.get( hash ) ?? [] ) ) ].sort();

		if ( threats.length ) {
			matches.push( { url: entry.url, threats } );
		}
	}
	return { checked: entries.length, invalid, expressions: hashes.size, prefixes: prefixes.size, requests: batches.length, cached, cacheSeconds, matches };
};

/** @returns {HttpError} chyba lookup() jako odpověď (klíč a API = 503, Google = 502) */
const httpErrorOf = function ( /** @type {*} */ error )
{
	if ( error instanceof HttpError ) {
		return error;
	}
	if ( error instanceof SectionError ) {
		return new HttpError( [ ERRORS.KEY_INVALID, ERRORS.KEY_BLOCKED, ERRORS.KEY_RESTRICTED, ERRORS.API_DISABLED ].includes( error.code ) ? 503 : error.code === ERRORS.TOO_MANY ? 413 : 502, error.code, error.message );
	}
	throw error;
};

/** @returns {String} klíč z tajné proměnné; chybí = HttpError 503 */
const keyOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const key = stringOf( env?.[ KEY_SECRET ] ).trim();

	if ( key === '' ) {
		throw new HttpError( 503, ERRORS.KEY_MISSING, `V projektu Pages chybí tajná proměnná ${ KEY_SECRET } (API key Googlu s povoleným Safe Browsing API).` );
	}
	return key;
};

/** @returns {Promise<String>} SHA-256 textu (hex) */
const sha256Hex = async function ( /** @type {String} */ text )
{
	return [ ...new Uint8Array( await crypto.subtle.digest( 'SHA-256', textEncoder.encode( text ) ) ) ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );
};

/** @returns {Array<String>} adresy z těla { urls } (http/https, nejvýš URL_MAX_LENGTH); chyba = HttpError */
const urlsOf = function ( /** @type {String} */ text )
{

	/** @type {*} */
	let data;

	try {
		data = JSON.parse( text );
	} catch {
		data = null;
	}
	if ( !Array.isArray( data?.urls ) || data.urls.length === 0 || data.urls.length > MAX_URLS || !data.urls.every( ( url ) => typeof url === 'string' && url.length <= URL_MAX_LENGTH && /^https?:\/\//i.test( url ) ) ) {
		throw new HttpError( 400, ERRORS.BODY, `Tělo požadavku musí být { urls: [ 1 až ${ MAX_URLS } adres http(s) ] }.` );
	}
	return data.urls;
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/dashboard/safe-browsing (WordPress)

/**
* Pages Function pro /api/dashboard/safe-browsing: předběžný dotaz CORS a POST s tokenem WordPressu (údaj CLAIM s otiskem
* těla). Bez cookies, CORS pro všechny – bez platného tokenu nic neudělá.
*
* @param {Object} context kontext Pages Function ({ request, env })
* @param {Object} options pro testy: now (s, token), fetch (Google)
* @returns {Promise<Response>}
*/
export const handleDashboardRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'POST',
					'Access-Control-Allow-Headers': 'Authorization, Content-Type',
					'Access-Control-Max-Age': '600',
				},
			} );
		}
		if ( request.method !== 'POST' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, options.now ?? Math.floor( Date.now() / 1000 ), TOKEN_SCOPE );

		wordpressClaims( payload ); // ověří ostatní údaje tokenu (účet, projekt…), i když je funkce nepotřebuje
		if ( payload.exp - payload.iat > TOKEN_MAX_TTL ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.INVALID_TOKEN, 'Token WordPressu pro Safe Browsing má příliš dlouhou platnost.' );
		}

		/** @type {*} */
		const claim = payload[ CLAIM ];

		if ( claim?.action !== ACTION_CHECK || typeof claim.sha256 !== 'string' ) {
			throw new HttpError( 400, ERRORS.NO_ACTION, 'Token WordPressu není pro kontrolu Safe Browsing.' );
		}

		/** @type {String|null} */
		const text = await limitedText( request, MAX_BODY_BYTES );

		if ( text === null || await sha256Hex( text ) !== claim.sha256 ) {
			throw new HttpError( 400, ERRORS.BODY, 'Adresy v požadavku nejsou ty, pro které WordPress vydal token.' );
		}

		/** @type {Array<String>} */
		const urls = urlsOf( text );

		/** @type {String} */
		const key = keyOf( context.env );

		/** @type {Object} */
		let result;

		try {
			result = await lookup( urls, { key, fetch: options.fetch ?? fetch } );
		} catch ( error ) {
			throw httpErrorOf( error );
		}
		return json( {
			version: RESPONSE_VERSION,
			checked: result.checked,
			invalid: result.invalid,
			expressions: result.expressions,
			prefixes: result.prefixes,
			requests: result.requests,
			cached: result.cached,
			matches: result.matches,
		} );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/safe-browsing (vlastní web, tls-check)

/** @returns {String} text z XML (entity &amp; &lt; &gt; &quot; &apos;) */
const xmlText = function ( /** @type {String} */ value )
{
	return value.replace( /&(amp|lt|gt|quot|apos);/g, ( match, name ) => ( { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } )[ name ] );
};

/** @returns {Array<String>} obsah prvků <loc> */
export const locsOf = function ( /** @type {String} */ xml )
{
	return [ ...xml.matchAll( /<loc>\s*([^<\s]+)\s*<\/loc>/g ) ].map( ( match ) => xmlText( match[ 1 ] ) );
};

/** @returns {Promise<String|null>} soubor nasazeného webu (env.ASSETS) podle cesty; null = není */
const assetText = async function ( /** @type {Object} */ env, /** @type {String} */ origin, /** @type {String} */ path )
{
	try {

		/** @type {Response} */
		const response = await env.ASSETS.fetch( new Request( origin + path ) );

		return response.ok ? await response.text() : null;
	} catch {
		return null;
	}
};

/**
* Adresy vlastního webu: úvodní stránka a adresy ze sitemapy WordPressu (index → dílčí sitemapy), jen se stejným
* originem jako první adresa sitemapy (adresa webu z exportu – i když se funkce volá na .pages.dev).
*
* @returns {Promise<Object>} { origin, sitemap (našla se), urls }
*/
export const siteUrls = async function ( /** @type {Object} */ env, /** @type {String} */ requestOrigin )
{

	/** @type {String|null} */
	const index = typeof env?.ASSETS?.fetch === 'function' ? await assetText( env, requestOrigin, SITEMAP_PATH ) : null;

	if ( index === null ) {
		return { origin: requestOrigin, sitemap: false, urls: [ requestOrigin + '/' ] };
	}

	/** @type {Array<String>} */
	let locs = locsOf( index );

	if ( /<sitemapindex[\s>]/.test( index ) ) {

		/** @type {Array<String>} */
		const pages = [];

		for ( const sitemap of locs.slice( 0, MAX_SITEMAPS ) ) {

			/** @type {String|null} */
			let path = null;

			try {
				path = new URL( sitemap ).pathname;
			} catch {
				path = null;
			}

			/** @type {String|null} */
			const text = path ? await assetText( env, requestOrigin, path ) : null;

			if ( text !== null ) {
				pages.push( ...locsOf( text ) );
			}
			if ( pages.length >= MAX_SITE_URLS ) {
				break;
			}
		}
		locs = pages;
	}

	/** @type {String} */
	let origin = requestOrigin;

	try {
		origin = locs.length ? new URL( locs[ 0 ] ).origin : requestOrigin;
	} catch {
		origin = requestOrigin;
	}
	return {
		origin,
		sitemap: true,
		urls: [ ...new Set( [ origin + '/', ...locs.filter( ( url ) => url.startsWith( origin + '/' ) ) ] ) ].slice( 0, MAX_SITE_URLS ),
	};
};

/**
* Pages Function pro /api/safe-browsing: GET (HEAD) s ?part=N (0 = první, výchozí) – zkontroluje část N vlastního webu
* (siteUrls(), po SITE_PART_SIZE adresách; počet částí v odpovědi parts). Výsledek drží Cache API (caches.default)
* SITE_CACHE_SECONDS, s nálezem nejvýš cacheDuration od Googlu.
*
* @param {Object} context kontext Pages Function ({ request, env })
* @param {Object} options pro testy: fetch (Google), cache (náhrada caches.default; null = bez paměti), now (ms)
* @returns {Promise<Response>}
*/
export const handleSiteRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method !== 'GET' && request.method !== 'HEAD' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Kontrola vlastního webu se spouští požadavkem GET.', { Allow: 'GET, HEAD' } );
		}

		/** @type {URL} */
		const requestUrl = new URL( request.url );

		/** @type {String} */
		const requestOrigin = requestUrl.origin;

		/** @type {String} */
		const partText = requestUrl.searchParams.get( 'part' ) ?? '0';

		if ( !/^\d{1,3}$/.test( partText ) || Number( partText ) >= Math.ceil( MAX_SITE_URLS / SITE_PART_SIZE ) ) {
			throw new HttpError( 400, ERRORS.PART, `Parametr part musí být číslo části od 0 do ${ Math.ceil( MAX_SITE_URLS / SITE_PART_SIZE ) - 1 }.` );
		}

		/** @type {Number} */
		const part = Number( partText );

		/** @type {Cache|null} */
		const cache = options.cache !== undefined ? options.cache : globalThis.caches?.default ?? null;

		/** @type {Request} klíč bez ostatních parametrů – jiný dotaz paměť neobejde */
		const cacheKey = new Request( `${ requestOrigin }/${ SITE_PATH }?ddt-cache=${ RESPONSE_VERSION }&part=${ part }` );

		/** @type {Response|undefined} */
		const hit = cache ? await cache.match( cacheKey ) : undefined;

		if ( hit ) {
			return hit;
		}

		/** @type {String} */
		const key = keyOf( context.env );

		/** @type {Object} */
		const site = await siteUrls( context.env, requestOrigin );

		/** @type {Number} */
		const parts = Math.max( 1, Math.ceil( site.urls.length / SITE_PART_SIZE ) );

		if ( part >= parts ) {
			throw new HttpError( 404, ERRORS.PART, `Web má jen ${ parts } částí po ${ SITE_PART_SIZE } adresách (part 0 až ${ parts - 1 }).` );
		}

		/** @type {Object} */
		let result;

		try {
			result = await lookup( site.urls.slice( part * SITE_PART_SIZE, ( part + 1 ) * SITE_PART_SIZE ), { key, fetch: options.fetch ?? fetch, now: options.now ?? Date.now() } );
		} catch ( error ) {
			throw httpErrorOf( error );
		}

		/** @type {Number} */
		const seconds = result.matches.length && result.cacheSeconds !== null ? Math.max( 0, Math.min( SITE_CACHE_SECONDS, Math.floor( result.cacheSeconds ) ) ) : SITE_CACHE_SECONDS;

		/** @type {Response} */
		const response = json( {
			version: RESPONSE_VERSION,
			origin: site.origin,
			sitemap: site.sitemap,
			part,
			parts,
			total: site.urls.length,
			checked: result.checked,
			invalid: result.invalid,
			matches: result.matches,
			checkedAt: new Date( options.now ?? Date.now() ).toISOString(),
		}, 200, { 'Cache-Control': `public, max-age=${ seconds }` } );

		if ( cache && seconds > 0 ) {
			await cache.put( cacheKey, response.clone() );
		}
		return response;
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
