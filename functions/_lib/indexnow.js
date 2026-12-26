/**
* [2026-12-22] Odeslání adresy do IndexNow z administrace WordPressu se skutečnou odpovědí vyhledávače – trasa /api/indexnow
* (functions/api/indexnow.js). Šablona domdocument-template: tlačítko „IndexNow“ v akcích řádku výpisu příspěvků
* (\FUNCTIONS\ADMIN\common_row_actions()), modul js/modules/admin-edit-helper.mjs, výsledek ukáže v oznámení Notific.
*
* Proč přes Pages Function: API IndexNow (api.indexnow.org, Bing, Naver, Seznam, Yandex) neposílají hlavičky CORS
* (ověřeno 22. 12. 2026 – ani na GET, ani na předběžný dotaz OPTIONS). Prohlížeč požadavek odeslat smí (režim no-cors),
* ale stavový kód odpovědi skriptu neukáže. WordPress (PHP) během požadavku nic nestahuje (pravidlo 17). Stav proto zjistí
* tahle funkce: odešle požadavek sama a vrátí, co vyhledávač odpověděl, s CORS.
*
*   POST (bez těla) s tokenem WordPressu (scope TOKEN_SCOPE, nejvýš TOKEN_MAX_TTL s)
*     → 200 { version, ok, status, statusText, endpoint, location, detail, url, attempts: [ … ] }
*       ok = vyhledávač odpověděl 2xx (200 OK = adresa přijata, 202 Accepted = přijata, klíč ověří později).
*       status 0 = žádné API neodpovědělo (attempts říká proč). 200 přijde i s neúspěchem IndexNow (400, 403, 422, 429…):
*       funkce udělala, co měla, výsledek je v těle.
*     → 4xx/5xx { error, message } – chyba funkce samotné (token, nastavení), IndexNow se nevolal.
*
* CO odeslat, říká jen token (údaj CLAIM = { url, key, keyLocation }) – stejně jako akce Search Console
* (functions/_lib/dashboard-search-console.js). Token vydá WordPress jen uživateli, který příspěvek smí upravovat, a jen
* s adresou zveřejněného příspěvku (\FUNCTIONS\INDEXNOW\ajaxToken()). Cizí ani ukradený token tak neodešle nic jiného
* než tu jednu adresu po dobu jeho platnosti. Adresy API funkce bere jen ze seznamu ENDPOINTS, ne z požadavku.
*
* Pořadí API je náhodné (rozložení zátěže; vyhledávače si adresy předávají navzájem, stačí jedno). Další API se zkusí jen
* po chybě sítě, vypršení času, přesměrování nebo 5xx – nejvýš MAX_ATTEMPTS. Odpověď 2xx a 4xx je konečná: 4xx (klíč,
* adresa, příliš mnoho požadavků) by jiné API vrátilo stejně. Přesměrování se nesleduje (redirect: manual), aby stav
* odpovídal tomu, co API opravdu vrátilo.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Konstanty odpovídají \VARS\INDEXNOW a \POSSIBILITIES\INDEXNOW_ENDPOINTS
* ve functions.php šablony. Testy: .site-checks/indexnow.test.mjs. Popis: functions/README.md, „IndexNow“.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, json, shortText, stringOf, verifySignedToken } from './dashboard.js';

/** @type {String} \VARS\INDEXNOW::TOKEN_SCOPE – token nástěnky ani jiných nástrojů tu neplatí a naopak */
export const TOKEN_SCOPE = 'ddt-indexnow';

/** @type {Number} s – nejdelší platnost tokenu (\VARS\INDEXNOW::TOKEN_TTL je kratší) */
export const TOKEN_MAX_TTL = 120;

/** @type {String} údaj tokenu s tím, co odeslat (\VARS\INDEXNOW::CLAIM) */
export const CLAIM = 'indexNow';

/** @type {Number} tvar odpovědi – modul ve WordPressu (admin-edit-helper.mjs) jiný nepoužije (\VARS\INDEXNOW::RESPONSE_VERSION) */
export const RESPONSE_VERSION = 1;

/** @type {String[]} adresy API IndexNow – stejné jako \POSSIBILITIES\INDEXNOW_ENDPOINTS ve functions.php */
export const ENDPOINTS = Object.freeze( [
	'https://api.indexnow.org/indexnow',
	'https://www.bing.com/indexnow',
	'https://searchadvisor.naver.com/indexnow',
	'https://search.seznam.cz/indexnow',
	'https://yandex.com/indexnow',
] );

/** @type {Number} nejvýš tolik API na jedno volání (každé je jeden podrequest, čeká se nejvýš REQUEST_TIMEOUT) */
export const MAX_ATTEMPTS = 3;

/** @type {Number} ms – čekání na jedno API */
export const REQUEST_TIMEOUT = 8000;

/** @type {Number} znaků adresy (\VARS\INDEXNOW::URL_MAX_LENGTH) */
export const URL_MAX_LENGTH = 2048;

/** @type {RegExp} klíč podle protokolu IndexNow: 8–128 znaků a-z, A-Z, 0-9 a pomlčka */
export const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/;

/** @type {Number} znaků podrobnosti z těla odpovědi API */
export const DETAIL_LENGTH = 300;

/** @type {String} */
export const USER_AGENT = 'ddt-indexnow (domdocument-template)';

/** @type {Object<String, String>} kódy chyb – texty má modul ve WordPressu, message je česky z funkce */
export const ERRORS = Object.freeze( {
	...DASHBOARD_ERRORS,
	NO_SUBMISSION: 'no-submission', // 400 – token neříká, co odeslat (údaj CLAIM chybí nebo je neplatný)
} );

/** @type {Object<String, String>} proč pokus o jedno API nedostal odpověď (attempts[].error) */
export const ATTEMPT_ERRORS = Object.freeze( {
	NETWORK: 'network-error',
	TIMEOUT: 'timeout',
} );

/** @type {Object<String, String>} */
const CORS_PREFLIGHT = Object.freeze( {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'POST',
	'Access-Control-Allow-Headers': 'Authorization',
	'Access-Control-Max-Age': '600',
} );

/** @returns {Number} */
const nowSeconds = () => Math.floor( Date.now() / 1000 );

/** @returns {HttpError} 400 – token neříká, co odeslat */
const noSubmission = ( /** @type {String} */ message ) => new HttpError( 400, ERRORS.NO_SUBMISSION, message );

/** @returns {URL|null} adresa http(s) bez jména a hesla, nejvýš URL_MAX_LENGTH znaků */
const httpUrlOf = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' || value === '' || value.length > URL_MAX_LENGTH ) {
		return null;
	}
	try {

		/** @type {URL} */
		const url = new URL( value );

		return ( url.protocol === 'https:' || url.protocol === 'http:' ) && url.username === '' && url.password === '' ? url : null;
	} catch {
		return null;
	}
};

/**
* Údaj CLAIM z tokenu WordPressu: { url, key, keyLocation } – keyLocation ('' = soubor <klíč>.txt v kořeni webu adresy)
* musí být na stejném serveru jako adresa (protokol IndexNow).
*
* @returns {Object} { url, key, keyLocation }
*/
export const submissionOf = function ( /** @type {Object} */ payload )
{

	/** @type {*} */
	const claim = payload?.[ CLAIM ];

	if ( !claim || typeof claim !== 'object' || Array.isArray( claim ) ) {
		throw noSubmission( `Token WordPressu neříká, co odeslat (údaj ${ CLAIM }).` );
	}

	/** @type {URL|null} */
	const url = httpUrlOf( claim.url );

	if ( !url ) {
		throw noSubmission( `Adresa v tokenu WordPressu není adresa http(s):// (nejvýš ${ URL_MAX_LENGTH } znaků).` );
	}
	if ( typeof claim.key !== 'string' || !KEY_PATTERN.test( claim.key ) ) {
		throw noSubmission( 'Klíč IndexNow v tokenu WordPressu nemá tvar podle protokolu (8–128 znaků a-z, A-Z, 0-9 a pomlčka).' );
	}

	/** @type {String} */
	const keyLocationText = stringOf( claim.keyLocation );

	/** @type {URL|null} */
	const keyLocation = keyLocationText === '' ? null : httpUrlOf( keyLocationText );

	if ( keyLocationText !== '' && ( !keyLocation || keyLocation.host !== url.host ) ) {
		throw noSubmission( `Soubor s klíčem (keyLocation) musí být adresa http(s):// na stejném serveru jako odesílaná adresa (${ url.host }).` );
	}
	if ( !Number.isInteger( payload.iat ) || !Number.isInteger( payload.exp ) || payload.exp - payload.iat > TOKEN_MAX_TTL ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu pro IndexNow má příliš dlouhou platnost.' );
	}
	return { url: url.href, key: claim.key, keyLocation: keyLocation ? keyLocation.href : '' };
};

/** @returns {String[]} kopie seznamu v náhodném pořadí (Fisher–Yates; random() jako Math.random) */
export const shuffled = function ( /** @type {String[]} */ items, /** @type {Function} */ random = Math.random )
{

	/** @type {String[]} */
	const result = [ ...items ];

	for ( let i = result.length - 1; i > 0; i-- ) {

		/** @type {Number} */
		const j = Math.floor( random() * ( i + 1 ) );

		[ result[ i ], result[ j ] ] = [ result[ j ], result[ i ] ];
	}
	return result;
};

/** @returns {Boolean} po téhle odpovědi zkusit další API (přesměrování a chyba serveru – jinde to může projít) */
export const isRetryable = ( /** @type {Number} */ status ) => ( status >= 300 && status < 400 ) || status >= 500;

/** @returns {String} adresa API s parametry url, key a keyLocation (GET podle protokolu IndexNow) */
export const requestUrlOf = function ( /** @type {String} */ endpoint, /** @type {Object} */ submission )
{

	/** @type {URL} */
	const url = new URL( endpoint );

	url.searchParams.set( 'url', submission.url );
	url.searchParams.set( 'key', submission.key );
	if ( submission.keyLocation !== '' ) {
		url.searchParams.set( 'keyLocation', submission.keyLocation );
	}
	return url.href;
};

/**
* Podrobnost z těla odpovědi API: u JSON message (a details[].message – tvar api.indexnow.org a Bingu), u prostého textu
* text. HTML (stránky s nápovědou) se nevrací. '' = nic.
*
* @returns {Promise<String>}
*/
export const detailOf = async function ( /** @type {Response} */ response )
{

	/** @type {String} */
	const type = ( response.headers.get( 'Content-Type' ) ?? '' ).toLowerCase();

	if ( !type.includes( 'json' ) && !type.startsWith( 'text/plain' ) ) {
		await response.body?.cancel();
		return '';
	}

	/** @type {String} */
	let text = '';

	try {
		text = ( await response.text() ).slice( 0, 4096 );
	} catch {
		return '';
	}
	if ( type.includes( 'json' ) ) {
		try {

			/** @type {*} */
			const data = JSON.parse( text );

			/** @type {String[]} */
			const parts = [ stringOf( data?.message ), ...( Array.isArray( data?.details ) ? data.details.map( ( item ) => stringOf( item?.message ) ) : [] ) ].filter( ( part ) => part !== '' );

			text = parts.length ? [ ...new Set( parts ) ].join( ' ' ) : '';
		} catch {
			// není platný JSON – vrátí se jako text
		}
	}

	/** @type {String} */
	const clean = text.replace( /[\p{Cc}\p{Cf}]+/gu, ' ' ).replace( /\s+/gu, ' ' ).trim();

	return clean.length > DETAIL_LENGTH ? clean.slice( 0, DETAIL_LENGTH - 1 ) + '…' : clean;
};

/**
* Odešle adresu do IndexNow: API v náhodném pořadí, další jen po chybě sítě, vypršení času, přesměrování nebo 5xx.
*
* @param {Object} options pro testy: fetch, random() (pořadí API), endpoints
* @returns {Promise<Object>} odpověď funkce (viz popis souboru)
*/
export const submit = async function ( /** @type {Object} */ submission, /** @type {Object} */ options = {} )
{

	/** @type {Function} */
	const fetchImpl = options.fetch ?? fetch;

	/** @type {Object[]} */
	const attempts = [];

	/** @type {Object|null} poslední odpověď, která přišla */
	let last = null;

	for ( const endpoint of shuffled( options.endpoints ?? ENDPOINTS, options.random ).slice( 0, MAX_ATTEMPTS ) ) {

		/** @type {String} */
		const origin = new URL( endpoint ).origin;

		/** @type {Response} */
		let response;

		try {
			response = await fetchImpl( requestUrlOf( endpoint, submission ), {
				method: 'GET',
				redirect: 'manual',
				headers: { 'User-Agent': USER_AGENT, Accept: 'application/json, text/plain;q=0.9, */*;q=0.1' },
				signal: AbortSignal.timeout( REQUEST_TIMEOUT ),
			} );
		} catch ( error ) {

			/** @type {String} */
			const name = String( error?.name ?? '' );

			attempts.push( {
				endpoint: origin,
				status: 0,
				error: name === 'TimeoutError' || name === 'AbortError' ? ATTEMPT_ERRORS.TIMEOUT : ATTEMPT_ERRORS.NETWORK,
				message: shortText( error?.message ?? error ),
			} );
			continue;
		}

		/** @type {Object} */
		const attempt = {
			endpoint: origin,
			status: response.status,
			statusText: shortText( response.statusText ),
			location: response.status >= 300 && response.status < 400 ? shortText( response.headers.get( 'Location' ) ?? '' ) : '',
			detail: await detailOf( response ),
		};

		attempts.push( attempt );
		last = attempt;
		if ( !isRetryable( response.status ) ) {
			break;
		}
	}
	return {
		version: RESPONSE_VERSION,
		ok: last !== null && last.status >= 200 && last.status < 300,
		status: last?.status ?? 0,
		statusText: last?.statusText ?? '',
		endpoint: last?.endpoint ?? '',
		location: last?.location ?? '',
		detail: last?.detail ?? '',
		url: submission.url,
		attempts,
	};
};

/**
* Pages Function pro /api/indexnow (functions/api/indexnow.js): předběžný dotaz CORS a POST s tokenem WordPressu.
* CORS pro všechny – bez cookies, bez platného tokenu nic neodešle.
*
* @param {Object} options pro testy: now() → s, fetch, random(), endpoints
* @returns {Promise<Response>}
*/
export const handleIndexNowRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) { // předběžný dotaz CORS (hlavička Authorization)
			return new Response( null, { status: 204, headers: CORS_PREFLIGHT } );
		}
		if ( request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env?.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, options.now?.() ?? nowSeconds(), TOKEN_SCOPE );

		return json( await submit( submissionOf( payload ), options ) );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
