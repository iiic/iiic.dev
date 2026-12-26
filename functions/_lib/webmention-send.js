/**
* [2026-12-15] Odesílání zmínek (Webmention, W3C) z článků statického webu – odpovědi (in-reply-to z Micropubu nebo
* z pole „Odpověď na“ ve WordPressu) a podle nastavení i všechny odkazy v textu článků. Pages Function pro
* /api/webmention-send (functions/api/webmention-send.js), volá ji workflow .github/workflows/webmention-sending.yml
* skriptem .site-checks/webmention-send.mjs:
*
*   POST /api/webmention-send
*     → 200 { version, mode, sync: { added, changed, removed, retargeted, queued, recorded, initialized, pending,
*             unchanged } | null, syncError, sent, noEndpoint, retry, failed, results: [ … ], remaining, scheduled }
*     → 404 not-configured (nasazený web nemá webmention/outbox.json – odesílání ve WordPressu vypnuté)
*
* Jedno volání:
* 1. Synchronizace (syncSources()): přečte webmention/outbox.json z právě nasazeného webu (env.ASSETS – stejné nasazení
*    jako Function; zapisuje ho export, \FUNCTIONS\WEBMENTION_SEND) a porovná ho s tabulkou wm_sources:
*    - nový článek → zmínka všem jeho cílům,
*    - změněná verze (čas úpravy článku, u článku s prošlou platností i to) → zmínka starým i novým cílům (specifikace
*      3.1.3: odebraný odkaz se příjemci oznamuje taky – ověří zdroj a zmínku smaže),
*    - článek, který v seznamu není (smazaný nebo skrytý) → zmínka starým cílům (příjemce dostane 404 a zmínku smaže),
*    - stejná verze, jiné cíle (změna nastavení „jen odpovědi“ / „všechny odkazy“) → jen zapsat, nic neposílat.
*    Úplně první běh jen zapíše stav (stávající články nic neposílají – zapnutí odesílání neobešle celý archiv najednou).
*    Najednou nejvýš MAX_CHANGES článků, zbytek příště (remaining > 0 → skript volá znovu). Otisk zpracovaného seznamu se
*    pamatuje, takže volání po dokončení synchronizace tabulku článků vůbec nečte.
* 2. Odeslání (sendPending()): nejvýš BATCH_SIZE dvojic zdroj → cíl, které jsou na řadě. Hledání adresy pro zmínky podle
*    specifikace 3.1.2: stáhne cíl (přesměrování se sledují), nejdřív hlavička Link rel="webmention", pak první <link>
*    nebo <a> s rel="webmention" v pořadí dokumentu (bez komentářů a obsahu <script>, <style>, <template> …); relativní
*    adresa podle adresy cíle po přesměrování, prázdný href = cíl sám, parametry dotazu zůstanou. Pak POST
*    source=…&target=… (application/x-www-form-urlencoded); 2xx = odesláno. Cíl bez adresy pro zmínky = no-endpoint
*    (konec, nic se neopakuje). 408, 429, 5xx a chyba sítě = znovu s odkladem (RETRY_BASE_SECONDS × 2^pokus), po
*    MAX_ATTEMPTS pokusech konec; ostatní 4xx a přesměrování odpovědi na POST = konec hned. Výsledky jdou do wm_log
*    (posledních LOG_LIMIT) a do odpovědi (souhrn workflow).
*
* Bez tokenu: Function posílá jen to, co uvádí nasazený seznam z exportu, a jen jednou (položky si volání zamkne –
* UPDATE … RETURNING, odeslané se smažou). Cizí volání tedy nemůže poslat nic navíc ani nikoho zahltit – jen udělá dřív
* práci, kterou by udělal workflow. Běží jen na hlavní adrese webu (origin ze seznamu), na *.pages.dev ne.
* Adresy na localhost, v privátních sítích a bez tečky (intranet) se odmítají – Workers je stejně nedosáhnou.
*
* Limity bezplatného tarifu (Workers Free: 50 podrequestů – i přesměrování –, 50 dotazů D1 a ~10 ms CPU na volání):
* malé dávky, hromadné příkazy D1 přes json_each() a víc volání ze skriptu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Konstanty odpovídají \VARS\WEBMENTION_SEND ve functions.php šablony.
* Testy: .site-checks/webmention-send.test.mjs. Popis: functions/README.md, „Odesílání zmínek (Webmention)“.
*/

import { json } from './dashboard.js';
import { MAX_URL_LENGTH, limitedText, nowSeconds, urlOf } from './mentions.js';

/** @type {String} seznam článků a cílů z exportu (\VARS\WEBMENTION_SEND::MANIFEST_FILE) */
export const MANIFEST_FILE = 'webmention/outbox.json';

/** @type {String} trasa Function (\VARS\WEBMENTION_SEND::SEND_PATH) */
export const SEND_PATH = 'api/webmention-send';

/** @type {Number} verze seznamu, kterou Function zná (\VARS\WEBMENTION_SEND::MANIFEST_VERSION) */
export const MANIFEST_VERSION = 1;

/** @type {Number} verze odpovědi */
export const RESPONSE_VERSION = 1;

/** @type {Object} co export do seznamu dává (\POSSIBILITIES\WEBMENTION_SEND_MODE) – Function cíle bere, jak jsou */
export const MODES = Object.freeze( {
	REPLIES: 'replies', // jen odpovědi (in-reply-to)
	LINKS: 'links', // odpovědi a všechny odkazy v textu článků
} );

/** @type {Number} dvojic zdroj → cíl na jedno volání (každá jsou 2 požadavky + přesměrování) */
export const BATCH_SIZE = 5;

/** @type {Number} článků (změn) na jedno volání – změny jdou hromadnými příkazy, limit hlídá velikost a CPU */
export const MAX_CHANGES = 25;

/** @type {Number} cílů jednoho článku (víc se ignoruje – stejný limit má export, \VARS\WEBMENTION_SEND::MAX_TARGETS) */
export const MAX_TARGETS = 50;

/** @type {Number} pokusů o odeslání, pak konec (s odklady 10, 20, 40, 80 a 160 minut celkem asi 5 hodin) */
export const MAX_ATTEMPTS = 6;

/** @type {Number} sekund prvního odkladu po chybě (další dvojnásobné) */
export const RETRY_BASE_SECONDS = 600;

/** @type {Number} nejdelší odklad */
export const RETRY_MAX_SECONDS = 86400;

/** @type {Number} sekund, na které si volání zamkne položky fronty (dva požadavky po FETCH_TIMEOUT_MS) */
export const LEASE_SECONDS = 120;

/** @type {Number} ms na jeden požadavek (stažení cíle, odeslání) */
export const FETCH_TIMEOUT_MS = 10000;

/** @type {Number} výsledků v wm_log (starší se mažou) */
export const LOG_LIMIT = 1000;

/** @type {Number} bajtů seznamu z webu (tisíc článků po deseti odkazech je kolem 1 MB) */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** @type {Number} bajtů stránky cíle, ve kterých se hledá adresa pro zmínky (dál se nečte) */
export const MAX_PAGE_BYTES = 1024 * 1024;

/** @type {Number} bajtů odpovědi adresy pro zmínky (do popisu výsledku) */
const MAX_REPLY_BYTES = 4096;

/** @type {Number} bajtů JSON v jednom hromadném příkazu D1 (víc = další příkaz) */
const STATEMENT_JSON_BYTES = 256 * 1024;

/** @type {Number} znaků popisu výsledku a chyby */
const DETAIL_LIMIT = 300;

/** @type {Object} klíče wm_state */
export const STATE = Object.freeze( {
	INITIALIZED: 'initialized', // čas prvního zápisu stavu
	MANIFEST_HASH: 'manifest_hash', // otisk seznamu, který je celý zpracovaný
	LAST_SYNC: 'last_sync_at',
	LAST_SEND: 'last_send_at',
} );

/** @type {Object} výsledky v wm_log a v odpovědi */
export const RESULTS = Object.freeze( {
	SENT: 'sent',
	NO_ENDPOINT: 'no-endpoint', // cíl zmínky nepřijímá
	RETRY: 'retry', // jen v odpovědi – zkusí se znovu
	FAILED: 'failed', // vzdáno
} );

/** @type {Object} kódy chyb */
export const ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured',
	METHOD: 'method-not-allowed',
	WRONG_HOST: 'wrong-host',
	MANIFEST: 'manifest', // seznam je neplatný nebo příliš velký
	DATABASE: 'database', // D1 nedostupná nebo bez migrace 0008
	SERVER_MISCONFIGURED: 'server-misconfigured', // chybí vazba DB nebo ASSETS
} );

/** @type {Set<String>} adresy lokálního vývoje (wrangler pages dev) */
const LOCAL_HOSTNAMES = new Set( [ 'localhost', '127.0.0.1', '[::1]' ] );

/** @type {String} hlavička Accept při stahování cíle */
const PAGE_ACCEPT = 'text/html, application/xhtml+xml;q=0.9, */*;q=0.1';

/** @returns {String} text zkrácený na DETAIL_LIMIT znaků, bez zalomení */
const detailOf = ( /** @type {*} */ value ) => String( value?.message ?? value ?? '' ).replace( /\s+/g, ' ' ).trim().slice( 0, DETAIL_LIMIT );

/** @returns {Number} sekund odkladu po pokusu attempts (1 = první nepovedený) */
export const retryDelay = ( /** @type {Number} */ attempts ) => Math.min( RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.max( 0, attempts - 1 ) );

/** @returns {Boolean} zkusit znovu po odpovědi se stavem status? (0 = bez odpovědi) */
export const isRetryable = ( /** @type {Number} */ status ) => status === 0 || status === 408 || status === 429 || status >= 500;

/** @returns {Object} příkaz D1: hodnota stavu */
const stateStatement = ( /** @type {Object} */ db, /** @type {String} */ key, /** @type {String} */ value, /** @type {Number} */ now ) => db.prepare(
	'INSERT INTO wm_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( key ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
).bind( key, value, now );

// -----------------------------------------------------------------------------------------------------------------------------
// Adresy

/**
* Je adresa na veřejném internetu? Odmítá localhost, jména bez tečky (intranet), .local / .internal / .lan / home.arpa,
* IPv4 privátní, sdílené, loopback, link-local a multicast, IPv6 loopback, ULA, link-local a mapované IPv4. Parser URL
* převádí zápisy jako 0x7f.1 na 127.0.0.1, takže stačí kontrolovat tečkový zápis.
*
* @returns {Boolean}
*/
export const isPublicHost = function ( /** @type {String} */ hostname )
{

	/** @type {String} */
	const host = String( hostname ).toLowerCase().replace( /^\[|\]$/g, '' ).replace( /\.$/, '' );

	if ( host === '' || host === 'localhost' || /\.(?:localhost|local|internal|lan|home\.arpa)$/.test( host ) ) {
		return false;
	}
	if ( host.includes( ':' ) ) {
		return !/^(?:::|f[cd]|fe[89ab])/.test( host ); // :: (nespecifikovaná, ::1, ::ffff:…), fc00::/7, fe80::/10
	}

	/** @type {Number[]|null} */
	const octets = /^\d{1,3}(?:\.\d{1,3}){3}$/.test( host ) ? host.split( '.' ).map( Number ) : null;

	if ( octets === null ) {
		return host.includes( '.' );
	}

	const [ a, b ] = octets;

	return !( a === 0 || a === 10 || a === 127 || a >= 224
		|| ( a === 100 && b >= 64 && b <= 127 )
		|| ( a === 169 && b === 254 )
		|| ( a === 172 && b >= 16 && b <= 31 )
		|| ( a === 192 && b === 168 )
		|| ( a === 198 && ( b === 18 || b === 19 ) ) );
};

/** @returns {String} cíl zmínky: http(s) mimo tento web a mimo privátní sítě, bez fragmentu ('' = neplatný) */
export const targetUrlOf = function ( /** @type {*} */ value, /** @type {String} */ ownHost )
{

	/** @type {URL|null} */
	const url = urlOf( value );

	return url && url.host !== ownHost && isPublicHost( url.hostname ) ? url.href : '';
};

/**
* Seznam z exportu: { version, origin, mode, sources: [ { url, version, targets: [ … ] } ] }. Články mimo web, bez verze
* a neplatné cíle se vynechají (cíle bez opakování, seřazené, nejvýš MAX_TARGETS).
*
* @returns {Object} { origin, host, mode, sources: Map( url → { version, targets } ) } – vyhodí chybu
*/
export const manifestOf = function ( /** @type {String} */ text )
{

	/** @type {Object|null} */
	let data = null;

	try {
		data = JSON.parse( text );
	} catch {
		// níže
	}

	/** @type {URL|null} */
	let origin = null;

	try {
		origin = new URL( data?.origin );
	} catch {
		// níže
	}
	if ( data?.version !== MANIFEST_VERSION || !origin || origin.origin !== data.origin || !Object.values( MODES ).includes( data.mode ) || !Array.isArray( data.sources ) ) {
		throw new Error( `${ MANIFEST_FILE } má neznámou verzi nebo tvar – web je potřeba znovu exportovat.` );
	}

	/** @type {Map<String, Object>} */
	const sources = new Map();

	for ( const item of data.sources ) {

		/** @type {URL|null} */
		const url = urlOf( item?.url );

		if ( !url || url.origin !== origin.origin || typeof item.version !== 'string' || item.version === '' || item.version.length > 100 || !Array.isArray( item.targets ) || sources.has( url.href ) ) {
			continue;
		}

		/** @type {String[]} */
		const targets = [ ...new Set( item.targets.map( ( target ) => targetUrlOf( target, origin.host ) ).filter( ( target ) => target !== '' ) ) ].sort().slice( 0, MAX_TARGETS );

		sources.set( url.href, { version: item.version, targets } );
	}
	return { origin: origin.origin, host: origin.host, mode: data.mode, sources };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Hledání adresy pro zmínky (specifikace 3.1.2)

/**
* Hlavička Link (RFC 8288) – i víc hlaviček spojených čárkou (Headers.get()).
*
* @returns {Object[]} [ { url, rel } ] v pořadí hlavičky
*/
export const parseLinkHeader = function ( /** @type {String} */ value )
{

	/** @type {Object[]} */
	const links = [];

	/** @type {String} */
	const text = String( value ?? '' );

	/** @type {Number} */
	let index = 0;

	/** @returns {void} přeskočí mezery */
	const spaces = () => {
		while ( index < text.length && /\s/.test( text[ index ] ) ) {
			index++;
		}
	};

	while ( index < text.length ) {
		spaces();
		if ( text[ index ] === ',' ) {
			index++;
			continue;
		}
		if ( text[ index ] !== '<' ) {

			/** @type {Number} bez < – přeskočit do další čárky */
			const next = text.indexOf( ',', index );

			index = next === -1 ? text.length : next + 1;
			continue;
		}

		/** @type {Number} */
		const end = text.indexOf( '>', index );

		if ( end === -1 ) {
			break;
		}

		/** @type {Object} */
		const link = { url: text.slice( index + 1, end ), rel: '' };

		/** @type {Boolean} */
		let hasRel = false;

		index = end + 1;
		for ( ;; ) {
			spaces();
			if ( text[ index ] !== ';' ) {
				break;
			}
			index++;
			spaces();

			/** @type {Number} */
			const nameStart = index;

			while ( index < text.length && !/[\s=;,]/.test( text[ index ] ) ) {
				index++;
			}

			/** @type {String} */
			const name = text.slice( nameStart, index ).toLowerCase();

			/** @type {String} */
			let parameter = '';

			spaces();
			if ( text[ index ] === '=' ) {
				index++;
				spaces();
				if ( text[ index ] === '"' ) {
					index++;
					while ( index < text.length && text[ index ] !== '"' ) {
						if ( text[ index ] === '\\' ) {
							index++;
						}
						parameter += text[ index ] ?? '';
						index++;
					}
					index++;
				} else {

					/** @type {Number} */
					const valueStart = index;

					while ( index < text.length && !/[;,]/.test( text[ index ] ) ) {
						index++;
					}
					parameter = text.slice( valueStart, index ).trim();
				}
			}
			if ( name === 'rel' && !hasRel ) {
				hasRel = true; // RFC 8288: platí první rel
				link.rel = parameter;
			}
		}
		links.push( link );
	}
	return links;
};

/** @returns {Boolean} obsahuje hodnota rel (oddělená mezerami, bez ohledu na velikost písmen) webmention? */
const isWebmentionRel = ( /** @type {String} */ rel ) => String( rel ).toLowerCase().split( /[\t\n\f\r ]+/ ).includes( 'webmention' );

/** @returns {String} text s entitami HTML v adrese (&amp; &lt; &gt; &quot; &apos; &#N; &#xN;) převedenými na znaky */
const decodeEntities = ( /** @type {String} */ text ) => text.replace( /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));?/gi, ( match, decimal, hex, name ) => {
	if ( name ) {
		return { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' }[ name.toLowerCase() ];
	}

	/** @type {Number} */
	const code = decimal ? Number( decimal ) : parseInt( hex, 16 );

	return code > 0 && code <= 0x10ffff ? String.fromCodePoint( code ) : match;
} );

// [2026-12-26] Oba výrazy najdou i značku, která nekončí (konec stránky nebo neuzavřená uvozovka), a hledání pokračuje až za ní.
// Dřív se u ní vracely na další znak a stránka plná „<a “ se četla v čase s druhou mocninou délky: 128 kB pět vteřin, 1 MB minuty.

/** @type {RegExp} prvky, jejichž obsah není HTML (text i s „<a rel=webmention>“ uvnitř se nepočítá) */
const RAW_TEXT_ELEMENTS = /<(script|style|template|textarea|title|xmp|iframe|noembed|noframes|plaintext)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*(?:>[\s\S]*?(?:<\/\1\s*>|$)|$|(?=["']))/gi;

/** @type {RegExp} začátek prvku <a> nebo <link> s atributy; třetí skupina je prázdná, když značka nekončí */
const LINK_TAG = /<(a|link)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)(>|$|(?=["']))/gi;

/** @type {RegExp} atribut (název, hodnota v uvozovkách, apostrofech nebo bez nich) */
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/**
* První <link> nebo <a> s rel="webmention" a atributem href v pořadí dokumentu (bez komentářů a obsahu RAW_TEXT_ELEMENTS).
*
* @returns {String|null} href (entity převedené, může být '' = stránka sama); null = žádný
*/
export const webmentionHrefOf = function ( /** @type {String} */ html )
{

	/** @type {String} */
	const text = String( html ).replace( /<!--[\s\S]*?(?:-->|$)/g, ' ' ).replace( RAW_TEXT_ELEMENTS, ' ' );

	for ( const tag of text.matchAll( LINK_TAG ) ) {
		if ( tag[ 3 ] === '' ) {
			continue;
		}

		/** @type {Map<String, String>} první výskyt atributu platí (HTML) */
		const attributes = new Map();

		for ( const attribute of tag[ 2 ].matchAll( ATTRIBUTE ) ) {

			/** @type {String} */
			const name = attribute[ 1 ].toLowerCase();

			if ( !attributes.has( name ) ) {
				attributes.set( name, attribute[ 2 ] ?? attribute[ 3 ] ?? attribute[ 4 ] ?? '' );
			}
		}
		if ( attributes.has( 'href' ) && isWebmentionRel( attributes.get( 'rel' ) ?? '' ) ) {
			return decodeEntities( attributes.get( 'href' ) ).trim();
		}
	}
	return null;
};

/** @returns {String} adresa pro zmínky z href podle adresy stránky ('' = neplatná, mimo http(s) nebo v privátní síti) */
const endpointOf = function ( /** @type {String} */ href, /** @type {String} */ base )
{
	try {

		/** @type {URL} */
		const url = new URL( href, base );

		url.hash = '';
		return ( url.protocol === 'https:' || url.protocol === 'http:' ) && url.username === '' && url.password === '' && isPublicHost( url.hostname ) && url.href.length <= MAX_URL_LENGTH ? url.href : '';
	} catch {
		return '';
	}
};

/**
* Najde adresu pro zmínky cíle: hlavička Link, pak HTML.
*
* @param {Object} options { fetch, userAgent }
* @returns {Promise<Object>} { endpoint ('' = cíl zmínky nepřijímá), status (HTTP stav cíle, 0 = bez odpovědi), error, retryable }
*/
export const discoverEndpoint = async function ( /** @type {String} */ target, { fetch: fetchImpl = fetch, userAgent } )
{

	/** @type {Response} */
	let response;

	try {
		response = await fetchImpl( target, { headers: { Accept: PAGE_ACCEPT, 'User-Agent': userAgent }, redirect: 'follow', signal: AbortSignal.timeout( FETCH_TIMEOUT_MS ) } );
	} catch ( error ) {
		return { endpoint: '', status: 0, error: 'cíl neodpověděl: ' + detailOf( error ), retryable: true };
	}
	if ( !response.ok ) {
		await response.body?.cancel().catch( () => {} );
		return { endpoint: '', status: response.status, error: `cíl odpověděl HTTP ${ response.status }`, retryable: isRetryable( response.status ) };
	}

	/** @type {String} adresa po přesměrování (základ relativních adres) */
	const base = response.url || target;

	for ( const link of parseLinkHeader( response.headers.get( 'Link' ) ) ) {
		if ( isWebmentionRel( link.rel ) ) {
			await response.body?.cancel().catch( () => {} );

			/** @type {String} */
			const endpoint = endpointOf( link.url.trim(), base );

			return { endpoint, status: response.status, error: endpoint === '' ? 'neplatná adresa pro zmínky v hlavičce Link: ' + detailOf( link.url ) : '', retryable: false };
		}
	}

	/** @type {String} */
	const type = ( response.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

	if ( type !== 'text/html' && type !== 'application/xhtml+xml' ) {
		await response.body?.cancel().catch( () => {} );
		return { endpoint: '', status: response.status, error: '', retryable: false };
	}

	/** @type {String|null} */
	const href = webmentionHrefOf( await limitedText( response, MAX_PAGE_BYTES, true ) ?? '' );

	if ( href === null ) {
		return { endpoint: '', status: response.status, error: '', retryable: false };
	}

	/** @type {String} */
	const endpoint = endpointOf( href, base );

	return { endpoint, status: response.status, error: endpoint === '' ? 'neplatná adresa pro zmínky v HTML: ' + detailOf( href ) : '', retryable: false };
};

/**
* Pošle jednu zmínku (najde adresu a odešle).
*
* @param {Object} options { fetch, userAgent }
* @returns {Promise<Object>} { result (SENT, NO_ENDPOINT nebo FAILED – RETRY z FAILED určí volající podle retryable a počtu pokusů), retryable, endpoint, status, detail }
*/
export const sendMention = async function ( /** @type {String} */ source, /** @type {String} */ target, /** @type {Object} */ options )
{

	/** @type {Object} */
	const discovery = await discoverEndpoint( target, options );

	if ( discovery.endpoint === '' ) {
		if ( discovery.error === '' ) {
			return { result: RESULTS.NO_ENDPOINT, retryable: false, endpoint: '', status: discovery.status, detail: 'cíl zmínky nepřijímá (nemá adresu pro Webmention)' };
		}
		return { result: RESULTS.FAILED, retryable: discovery.retryable, endpoint: '', status: discovery.status, detail: discovery.error };
	}

	/** @type {Response} */
	let response;

	try {
		response = await ( options.fetch ?? fetch )( discovery.endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json, text/plain;q=0.9, */*;q=0.1', 'User-Agent': options.userAgent },
			body: new URLSearchParams( { source, target } ).toString(),
			redirect: 'manual',
			signal: AbortSignal.timeout( FETCH_TIMEOUT_MS ),
		} );
	} catch ( error ) {
		return { result: RESULTS.FAILED, retryable: true, endpoint: discovery.endpoint, status: 0, detail: 'adresa pro zmínky neodpověděla: ' + detailOf( error ) };
	}

	/** @type {String} */
	const reply = detailOf( await limitedText( response, MAX_REPLY_BYTES, true ).catch( () => '' ) );

	if ( response.status >= 200 && response.status < 300 ) {
		return { result: RESULTS.SENT, retryable: false, endpoint: discovery.endpoint, status: response.status, detail: response.headers.get( 'Location' ) ? 'stav: ' + detailOf( response.headers.get( 'Location' ) ) : reply };
	}
	return {
		result: RESULTS.FAILED,
		retryable: isRetryable( response.status ),
		endpoint: discovery.endpoint,
		status: response.status,
		detail: response.status >= 300 && response.status < 400 ? 'adresa pro zmínky přesměrovává (POST se nepřesměrovává)' : `HTTP ${ response.status }${ reply !== '' ? ': ' + reply : '' }`,
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Synchronizace se seznamem z exportu

/** @returns {String} otisk SHA-256 textu (hex) */
const sha256 = async ( /** @type {String} */ text ) => [ ...new Uint8Array( await crypto.subtle.digest( 'SHA-256', new TextEncoder().encode( text ) ) ) ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );

/** @returns {String[]} pole adres z JSON v D1 ([] = neplatné) */
const targetsOfRow = function ( /** @type {String} */ value )
{
	try {

		/** @type {*} */
		const parsed = JSON.parse( value );

		return Array.isArray( parsed ) ? parsed.filter( ( item ) => typeof item === 'string' ) : [];
	} catch {
		return [];
	}
};

/**
* Hromadné příkazy přes json_each(): položky rozdělené tak, aby JSON jednoho příkazu měl nejvýš STATEMENT_JSON_BYTES.
*
* @returns {Object[]} příkazy
*/
const bulkStatements = function ( /** @type {Object} */ db, /** @type {String} */ sql, /** @type {Array} */ items, /** @type {Array} */ extra = [] )
{

	/** @type {Object[]} */
	const statements = [];

	/** @type {Array} */
	let chunk = [];

	/** @type {Number} */
	let size = 0;

	for ( const item of items ) {

		/** @type {Number} */
		const itemSize = JSON.stringify( item ).length + 1;

		if ( chunk.length && size + itemSize > STATEMENT_JSON_BYTES ) {
			statements.push( db.prepare( sql ).bind( JSON.stringify( chunk ), ...extra ) );
			chunk = [];
			size = 0;
		}
		chunk.push( item );
		size += itemSize;
	}
	if ( chunk.length ) {
		statements.push( db.prepare( sql ).bind( JSON.stringify( chunk ), ...extra ) );
	}
	return statements;
};

/**
* Porovná seznam z exportu s wm_sources a zařadí zmínky do fronty.
*
* @param {Object} options { manifest (manifestOf()), hash (otisk textu seznamu), now, maxChanges }
* @returns {Promise<Object>} { added, changed, removed, retargeted, queued, recorded, initialized, pending, unchanged }
*/
export const syncSources = async function ( /** @type {Object} */ db, { manifest, hash, now = nowSeconds(), maxChanges = MAX_CHANGES } )
{

	/** @type {Object} */
	const summary = { added: 0, changed: 0, removed: 0, retargeted: 0, queued: 0, recorded: 0, initialized: false, pending: 0, unchanged: false };

	/** @type {Map<String, String>} */
	const state = new Map( ( await db.prepare( 'SELECT key, value FROM wm_state' ).all() ).results.map( ( row ) => [ row.key, row.value ] ) );

	if ( hash !== '' && state.get( STATE.MANIFEST_HASH ) === hash ) {
		summary.unchanged = true; // seznam už je celý zpracovaný – tabulka článků se nečte
		return summary;
	}

	/** @type {Map<String, Object>} */
	const known = new Map( ( await db.prepare( 'SELECT source, version, targets FROM wm_sources' ).all() ).results.map( ( row ) => [ row.source, { version: row.version, targets: targetsOfRow( row.targets ) } ] ) );

	/** @type {Boolean} první běh – jen zapsat stav, nic neposílat */
	const initializing = !state.has( STATE.INITIALIZED );

	/** @type {Object[]} změny v pořadí seznamu, smazané články nakonec */
	const changes = [];

	for ( const [ url, item ] of manifest.sources ) {

		/** @type {Object|undefined} */
		const row = known.get( url );

		if ( !row ) {
			changes.push( { kind: 'added', url, ...item, queue: item.targets } );
		} else if ( row.version !== item.version ) {
			changes.push( { kind: 'changed', url, ...item, queue: [ ...new Set( [ ...row.targets, ...item.targets ] ) ].sort() } );
		} else if ( row.targets.join( '\n' ) !== item.targets.join( '\n' ) ) {
			changes.push( { kind: 'retargeted', url, ...item, queue: [] } );
		}
	}
	for ( const [ url, row ] of known ) {
		if ( !manifest.sources.has( url ) ) {
			changes.push( { kind: 'removed', url, queue: row.targets } );
		}
	}

	/** @type {Object[]} první běh zapíše všechno, jinak nejvýš maxChanges */
	const batch = initializing ? changes : changes.slice( 0, maxChanges );

	/** @type {Object[]} */
	const statements = [];

	/** @type {Object[]} */
	const queue = initializing ? [] : batch.flatMap( ( change ) => change.queue.map( ( target ) => ( { s: change.url, t: target } ) ) );

	statements.push( ...bulkStatements(
		db,
		'INSERT INTO wm_sources ( source, version, targets, updated_at ) SELECT json_extract( value, \'$.s\' ), json_extract( value, \'$.v\' ), json_extract( value, \'$.t\' ), ?2 FROM json_each( ?1 ) WHERE true ON CONFLICT ( source ) DO UPDATE SET version = excluded.version, targets = excluded.targets, updated_at = excluded.updated_at',
		batch.filter( ( change ) => change.kind !== 'removed' ).map( ( change ) => ( { s: change.url, v: change.version, t: JSON.stringify( change.targets ) } ) ),
		[ now ]
	) );
	statements.push( ...bulkStatements( db, 'DELETE FROM wm_sources WHERE source IN ( SELECT value FROM json_each( ?1 ) )', batch.filter( ( change ) => change.kind === 'removed' ).map( ( change ) => change.url ) ) );
	statements.push( ...bulkStatements(
		db,
		'INSERT INTO wm_outbox ( source, target, attempts, next_at, created_at, last_error ) SELECT json_extract( value, \'$.s\' ), json_extract( value, \'$.t\' ), 0, ?2, ?2, \'\' FROM json_each( ?1 ) WHERE true ON CONFLICT ( source, target ) DO UPDATE SET attempts = 0, next_at = excluded.next_at, last_error = \'\'',
		queue,
		[ now ]
	) );
	if ( initializing ) {
		statements.push( db.prepare( 'INSERT OR IGNORE INTO wm_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( STATE.INITIALIZED, String( now ), now ) );
	}
	summary.pending = changes.length - batch.length;
	if ( summary.pending === 0 && hash !== '' ) {
		statements.push( stateStatement( db, STATE.MANIFEST_HASH, hash, now ) );
	}
	statements.push( stateStatement( db, STATE.LAST_SYNC, String( now ), now ) );
	await db.batch( statements );

	summary.initialized = initializing;
	if ( initializing ) {
		summary.recorded = batch.length;
	} else {
		for ( const change of batch ) {
			summary[ change.kind ]++;
		}
		summary.queued = queue.length;
	}
	return summary;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odeslání

/**
* Odešle zmínky z fronty, které jsou na řadě.
*
* @param {Object} options { origin (hlavní adresa webu – do User-Agent), limit, now, fetch }
* @returns {Promise<Object>} { sent, noEndpoint, retry, failed, results: [ { source, target, result, endpoint, status, detail, attempts } ] }
*/
export const sendPending = async function ( /** @type {Object} */ db, { origin, limit = BATCH_SIZE, now = nowSeconds(), fetch: fetchImpl = fetch } )
{

	/** @type {Object} */
	const summary = { sent: 0, noEndpoint: 0, retry: 0, failed: 0, results: [] };

	/** @type {Object} položky zamčené pro toto volání (souběžné volání je už nevybere) */
	const { results: claimed } = await db.prepare(
		'UPDATE wm_outbox SET next_at = ?1 + ?2 WHERE id IN ( SELECT id FROM wm_outbox WHERE next_at <= ?1 ORDER BY next_at, id LIMIT ?3 ) RETURNING id, source, target, attempts'
	).bind( now, LEASE_SECONDS, limit ).all();

	if ( !claimed.length ) {
		return summary;
	}

	/** @type {String} */
	const userAgent = `domdocument-template-webmention (+${ origin }/)`;

	/** @type {Object[]} */
	const statements = [];

	/** @type {Object[]} výsledky do wm_log */
	const logged = [];

	for ( const outcome of await Promise.all( claimed.map( async ( row ) => ( { row, ...await sendMention( row.source, row.target, { fetch: fetchImpl, userAgent } ) } ) ) ) ) {

		/** @type {Object} */
		const { row } = outcome;

		/** @type {String} */
		const result = outcome.result === RESULTS.FAILED && outcome.retryable && row.attempts + 1 < MAX_ATTEMPTS ? RESULTS.RETRY : outcome.result;

		summary[ { [ RESULTS.SENT ]: 'sent', [ RESULTS.NO_ENDPOINT ]: 'noEndpoint', [ RESULTS.RETRY ]: 'retry', [ RESULTS.FAILED ]: 'failed' }[ result ] ]++;
		summary.results.push( { source: row.source, target: row.target, result, endpoint: outcome.endpoint, status: outcome.status, detail: outcome.detail, attempts: row.attempts + 1 } );
		if ( result === RESULTS.RETRY ) {
			statements.push( db.prepare( 'UPDATE wm_outbox SET attempts = attempts + 1, next_at = ?2, last_error = ?3 WHERE id = ?1' ).bind( row.id, now + retryDelay( row.attempts + 1 ), outcome.detail ) );
			continue;
		}
		statements.push( db.prepare( 'DELETE FROM wm_outbox WHERE id = ?1' ).bind( row.id ) );
		logged.push( { s: row.source, t: row.target, r: result, e: outcome.endpoint, c: outcome.status, d: outcome.detail } );
	}
	statements.push( ...bulkStatements(
		db,
		'INSERT INTO wm_log ( source, target, result, endpoint, status, detail, created_at ) SELECT json_extract( value, \'$.s\' ), json_extract( value, \'$.t\' ), json_extract( value, \'$.r\' ), json_extract( value, \'$.e\' ), json_extract( value, \'$.c\' ), json_extract( value, \'$.d\' ), ?2 FROM json_each( ?1 )',
		logged,
		[ now ]
	) );
	if ( logged.length ) {
		statements.push( db.prepare( 'DELETE FROM wm_log WHERE id <= ( SELECT id FROM wm_log ORDER BY id DESC LIMIT 1 OFFSET ?1 )' ).bind( LOG_LIMIT ) );
	}
	statements.push( stateStatement( db, STATE.LAST_SEND, String( now ), now ) );
	await db.batch( statements );
	return summary;
};

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/webmention-send

/** @returns {Response} chyba { error, message } */
const errorResponse = ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ headers = {} ) => json( { error: code, message }, status, headers );

/**
* @param {Object} context kontext Pages Function ({ request, env })
* @param {Object} options pro testy: now (sekundy), fetch (odchozí požadavky)
* @returns {Promise<Response>}
*/
export const handleSendRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method !== 'POST' ) {
		return errorResponse( 405, ERRORS.METHOD, 'Odesílání zmínek se spouští požadavkem POST.', { Allow: 'POST' } );
	}
	if ( typeof env.ASSETS?.fetch !== 'function' || typeof env.DB?.batch !== 'function' ) {
		return errorResponse( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba databáze D1 (DB) ve wrangler.toml nebo statické soubory webu (ASSETS).' );
	}

	/** @type {URL} */
	const url = new URL( request.url );

	/** @type {Response} */
	const asset = await env.ASSETS.fetch( new URL( '/' + MANIFEST_FILE, url.origin ).href );

	if ( !asset.ok ) {
		await asset.body?.cancel().catch( () => {} );
		return errorResponse( 404, ERRORS.NOT_CONFIGURED, `Odesílání zmínek je vypnuté – nasazený web nemá ${ MANIFEST_FILE } (vytváří ho export se zapnutou volbou „Odesílat zmínky (Webmention)“).` );
	}

	/** @type {String|null} */
	const text = await limitedText( asset, MAX_MANIFEST_BYTES );

	/** @type {Object} */
	let manifest;

	try {
		if ( text === null ) {
			throw new Error( `${ MANIFEST_FILE } je větší než ${ MAX_MANIFEST_BYTES } bajtů.` );
		}
		manifest = manifestOf( text );
	} catch ( error ) {
		return errorResponse( 503, ERRORS.MANIFEST, detailOf( error ) );
	}
	if ( url.host !== manifest.host && !LOCAL_HOSTNAMES.has( url.hostname ) ) {
		return errorResponse( 403, ERRORS.WRONG_HOST, `Odesílání zmínek běží jen na adrese ${ manifest.origin }/${ SEND_PATH }.` );
	}

	/** @type {Number} */
	const now = options.now ?? nowSeconds();

	/** @type {Object} */
	const body = { version: RESPONSE_VERSION, mode: manifest.mode, sync: null, syncError: '', sent: 0, noEndpoint: 0, retry: 0, failed: 0, results: [], remaining: 0, scheduled: 0 };

	try {
		try {
			body.sync = await syncSources( env.DB, { manifest, hash: await sha256( text ), now } );
		} catch ( error ) {
			if ( /no such table/i.test( String( error?.message ?? error ) ) ) {
				throw error;
			}
			body.syncError = detailOf( error ); // fronta se odesílá i tak
		}
		Object.assign( body, await sendPending( env.DB, { origin: manifest.origin, now, fetch: options.fetch ?? fetch } ) );

		/** @type {Object|null} */
		const counts = await env.DB.prepare( 'SELECT ( SELECT COUNT(*) FROM wm_outbox WHERE next_at <= ?1 ) AS due, ( SELECT COUNT(*) FROM wm_outbox WHERE next_at > ?1 ) AS later' ).bind( now ).first();

		body.remaining = Number( counts?.due ?? 0 ) + Number( body.sync?.pending ?? 0 );
		body.scheduled = Number( counts?.later ?? 0 );
	} catch ( error ) {
		console.error( error );
		return errorResponse( 503, ERRORS.DATABASE, /no such table/i.test( String( error?.message ?? error ) )
			? 'Tabulky odesílání zmínek v D1 chybí – migrace 0008_ddt_webmention_send.sql ještě neproběhla (spustí ji workflow při nasazení).'
			: 'Databáze D1 neodpověděla: ' + detailOf( error ) );
	}
	return json( body );
};
