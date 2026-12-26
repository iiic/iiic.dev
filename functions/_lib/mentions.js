/**
* [2026-12-11] Zmínky z jiných webů – příjem oznámení Webmention (W3C) a pingback (XML-RPC) pro statický web (šablona
* domdocument-template, README šablony „Zmínky z jiných webů (Webmention a pingback)“, functions/README.md stejná sekce):
*
*   POST /api/webmention  source=…&target=… (application/x-www-form-urlencoded, functions/api/webmention.js)
*     → 202 { status: 'accepted', message } / 4xx { error, message } / 503 (zkusit znovu později)
*   POST /api/pingback    XML-RPC pingback.ping( source, target ) (functions/api/pingback.js)
*     → methodResponse s textem, nebo fault s kódem ze specifikace pingbacku (HTTP 200 jako každé XML-RPC)
*   GET  /api/mentions    přijaté zmínky pro WordPress (functions/api/mentions.js) – token podepsaný WordPressem
*     (scope TOKEN_SCOPE), po stránkách od nejstarší změny (kurzor since + after jako u komentářů z fediverza)
*
* Co Function dělá: zkontroluje adresy (zdroj http(s) mimo tento web, cíl stránka tohoto webu), že stránka cíle zmínky
* přijímá (má v <head> <link rel="webmention"> – export ho dává jen článkům s povolenými pingbacky), limity a uloží
* dvojici zdroj → cíl do D1 (migrations/0005_ddt_mentions.sql). Zdroj NESTAHUJE: ověří ho až WordPress (úloha na pozadí,
* \FUNCTIONS\MENTIONS) – Function, která by po každém oznámení stáhla cizí adresu, by šla zneužít k zahlcení cizích webů
* (stejný útok jako pingback DDoS). Opakované oznámení stejné dvojice jen posune čas změny: zdroj se změnil, WordPress ho
* ověří znovu (odkaz zmizel nebo stránka vrací 410 = komentář pryč, jak chce specifikace Webmention).
*
* Webmention i pingback končí ve stejné tabulce: odesílatel, který umí obojí, pošle jen jedno (Webmention má přednost),
* a kdyby poslal obojí, je to jedna zmínka (unikátní dvojice zdroj + cíl). Druh si zmínka nese podle posledního oznámení.
*
* Kde je web najde: hlavička Link rel="webmention" a X-Pingback ze souboru _headers (export, platí pro všechny adresy webu)
* a <link rel="webmention"> / <link rel="pingback"> v <head> článků, které zmínky přijímají.
*
* Proměnná projektu Cloudflare Pages: MENTIONS_ORIGIN ([vars] ve wrangler.toml, zapisuje export z WordPressu) – hlavní
* adresa webu (https://doména). Bez ní odpoví všechny tři trasy 404 not-configured (příjem ve WordPressu vypnutý).
* Veřejné trasy přijímají jen na této adrese (na *.pages.dev ne – tam neplatí pravidla zóny, Rate limiting ani WAF),
* trasa pro WordPress jen na *.pages.dev a s tokenem (je v ADMIN_API_PATHS ve functions/_lib/zone-settings.js).
*
* Konstanty odpovídají \VARS\MENTIONS ve functions.php šablony – při změně upravit obojí.
* Testy: .site-checks/mentions.test.mjs (D1 z .site-checks/d1-memory.mjs).
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, isoTime, json, shortText, verifySignedToken, wordpressClaims } from './dashboard.js';

/** @type {String} proměnná s hlavní adresou webu (\VARS\MENTIONS::ORIGIN_VARIABLE) */
export const ORIGIN_VARIABLE = 'MENTIONS_ORIGIN';

/** @type {String} cesty od kořene webu (\VARS\MENTIONS::WEBMENTION_PATH, PINGBACK_PATH, API_PATH) */
export const WEBMENTION_PATH = 'api/webmention';
export const PINGBACK_PATH = 'api/pingback';
export const API_PATH = 'api/mentions';

/** @type {String} \VARS\MENTIONS::TOKEN_SCOPE – token nástěnky ani jiných nástrojů tu neplatí a naopak */
export const TOKEN_SCOPE = 'ddt-mentions';

/** @type {Number} tvar odpovědi /api/mentions (\VARS\MENTIONS::RESPONSE_VERSION) – WordPress jiný nepřijme */
export const RESPONSE_VERSION = 1;

/** @type {Object} druh zmínky v mentions.kind (\VARS\MENTIONS::KIND_WEBMENTION, KIND_PINGBACK) */
export const KINDS = Object.freeze( {
	WEBMENTION: 'webmention',
	PINGBACK: 'pingback',
} );

/** @type {Number} znaků adresy zdroje i cíle (\VARS\MENTIONS::MAX_URL_LENGTH) */
export const MAX_URL_LENGTH = 2000;

/** @type {Number} bajtů těla oznámení Webmention (dvě adresy) */
export const MAX_FORM_BYTES = 8 * 1024;

/** @type {Number} bajtů těla XML-RPC pingbacku (dvě adresy v XML) */
export const MAX_XML_BYTES = 16 * 1024;

/** @type {Number} bajtů stránky cíle, ve kterých se hledá <link rel="webmention"> (hlavička stránky má jednotky až desítky kB) */
export const MAX_PAGE_BYTES = 256 * 1024;

/** @type {Number} nových zmínek z jedné domény zdroje za HOST_WINDOW_SECONDS – víc = 429 */
export const HOST_LIMIT = 30;

/** @type {Number} s */
export const HOST_WINDOW_SECONDS = 3600;

/** @type {Number} nových zmínek ze všech webů za DAILY_WINDOW_SECONDS – víc = 503 s Retry-After (pojistka proti zaplavení D1) */
export const DAILY_LIMIT = 500;

/** @type {Number} s */
export const DAILY_WINDOW_SECONDS = 86400;

/** @type {Number} zmínek v jedné stránce /api/mentions bez parametru limit (\VARS\MENTIONS::PAGE_SIZE) */
export const DEFAULT_LIMIT = 50;

/** @type {Number} nejvíc zmínek v jedné stránce (\VARS\MENTIONS::MAX_ITEMS) */
export const MAX_LIMIT = 100;

/**
* @type {Number} s – zmínky změněné v posledních sekundách vrátí /api/mentions až příště. Kurzor (čas změny, ID) by jinak
* mohl přeskočit zmínku, která přijde ve stejné sekundě jako poslední vrácená a má menší ID.
*/
export const SETTLE_SECONDS = 2;

/** @type {Number} přesměrování v rámci webu při hledání stránky cíle (/clanek → /clanek/) */
const MAX_ASSET_REDIRECTS = 3;

/** @type {Object} kódy chyb v odpovědích { error, message } */
export const ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured', // příjem zmínek ve WordPressu vypnutý (chybí MENTIONS_ORIGIN)
	METHOD: 'method-not-allowed',
	WRONG_HOST: 'wrong-host', // požadavek na jiné adrese než MENTIONS_ORIGIN (.pages.dev)
	CONTENT_TYPE: 'unsupported-content-type',
	TOO_LARGE: 'too-large',
	INVALID_SOURCE: 'invalid-source', // chybí, není http(s), je delší než MAX_URL_LENGTH, nebo vede na tento web
	INVALID_TARGET: 'invalid-target', // chybí nebo není adresa tohoto webu
	SAME_URL: 'same-url', // zdroj a cíl jsou stejná adresa
	TARGET_NOT_FOUND: 'target-not-found', // stránka cíle na webu není
	TARGET_NOT_SUPPORTED: 'target-not-supported', // stránka cíle zmínky nepřijímá (nemá <link rel="webmention">)
	TOO_MANY: 'too-many-requests', // HOST_LIMIT
	BUSY: 'busy', // DAILY_LIMIT
	DATABASE: 'database', // D1 neodpověděla nebo chybí tabulka (migrace 0005)
	SERVER_MISCONFIGURED: 'server-misconfigured', // chybí vazba DB nebo ASSETS
	SERVER_ERROR: 'server-error',
} );

/**
* @type {Object} kódy chyb (fault) XML-RPC pingbacku – specifikace Pingback 1.0 (hixie.ch/specs/pingback) a obvyklé kódy
* XML-RPC serverů (specs.xmlrpc.com/spec/xmlrpc-faults) pro chyby požadavku
*/
export const FAULTS = Object.freeze( {
	GENERIC: 0,
	SOURCE_NOT_FOUND: 16, // 0x0010 – zdroj neexistuje
	TARGET_NOT_FOUND: 32, // 0x0020 – cíl neexistuje
	TARGET_NOT_SUPPORTED: 33, // 0x0021 – cíl nejde použít (pingbacky nepřijímá)
	ALREADY_REGISTERED: 48, // 0x0030 – stejný pingback už je přijatý
	ACCESS_DENIED: 49, // 0x0031 – limit
	UPSTREAM: 50, // 0x0032 – chyba serveru (databáze)
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
} );

/** @type {Object} CORS – odpověď na oznámení přečte i skript odesílatele v prohlížeči (formulář „Poslat Webmention“) */
const PUBLIC_CORS = Object.freeze( { 'Access-Control-Allow-Origin': '*' } );

/** @type {Object} CORS předběžného dotazu trasy pro WordPress (hlavička Authorization) */
const ADMIN_PREFLIGHT = Object.freeze( {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET',
	'Access-Control-Allow-Headers': 'Authorization',
	'Access-Control-Max-Age': '600',
} );

/** @type {Set<String>} adresy lokálního vývoje (wrangler pages dev) – na Cloudflare takový požadavek přijít nemůže */
const LOCAL_HOSTNAMES = new Set( [ 'localhost', '127.0.0.1', '[::1]' ] );

/** @returns {Number} */
export const nowSeconds = () => Math.floor( Date.now() / 1000 );

/** chyba s HTTP stavem a kódem pro odpověď */
export class MentionError extends Error {

	constructor ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ headers = {} )
	{
		super( message );
		this.status = status;
		this.code = code;
		this.headers = headers;
	}

}

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení a adresy

/**
* Nastavení z proměnných projektu.
*
* @returns {Object|null} { origin, host, webmention, pingback }; null = příjem zmínek vypnutý (nebo neplatná adresa)
*/
export const configOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const value = String( env?.[ ORIGIN_VARIABLE ] ?? '' ).trim();

	if ( value === '' ) {
		return null;
	}
	try {

		/** @type {URL} */
		const url = new URL( value );

		if ( ( url.protocol !== 'https:' && !( url.protocol === 'http:' && LOCAL_HOSTNAMES.has( url.hostname ) ) ) || url.username !== '' || url.password !== '' || ( url.pathname !== '/' && url.pathname !== '' ) || url.search !== '' ) {
			return null;
		}
		return {
			origin: url.origin,
			host: url.host,
			webmention: url.origin + '/' + WEBMENTION_PATH,
			pingback: url.origin + '/' + PINGBACK_PATH,
		};
	} catch {
		return null;
	}
};

/**
* Adresa http(s) bez přihlašovacích údajů a fragmentu, nejvýš MAX_URL_LENGTH znaků.
*
* @returns {URL|null}
*/
export const urlOf = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' ) {
		return null;
	}

	/** @type {String} */
	const text = value.trim();

	if ( text === '' || text.length > MAX_URL_LENGTH || /[\u0000- \u007f]/.test( text ) ) {
		return null;
	}
	try {

		/** @type {URL} */
		const url = new URL( text );

		if ( ( url.protocol !== 'https:' && url.protocol !== 'http:' ) || url.hostname === '' || url.username !== '' || url.password !== '' ) {
			return null;
		}
		url.hash = '';
		return url.href.length <= MAX_URL_LENGTH ? url : null;
	} catch {
		return null;
	}
};

/** @returns {Boolean} je adresa na tomto webu? (doména bez ohledu na http / https; port musí sedět) */
const isOwnUrl = ( /** @type {Object} */ config, /** @type {URL} */ url ) => url.host === config.host;

/**
* Cíl zmínky: adresa stránky tohoto webu, uložená vždy s hlavní adresou (http://doména/x i https://doména/x je tentýž cíl).
*
* @returns {Object|null} { url, path } (path = cesta s dotazem pro hledání stránky); null = není adresa tohoto webu
*/
export const targetOf = function ( /** @type {Object} */ config, /** @type {*} */ value )
{

	/** @type {URL|null} */
	const url = urlOf( value );

	if ( !url || !isOwnUrl( config, url ) ) {
		return null;
	}

	/** @type {String} */
	const path = url.pathname + url.search;

	return { url: config.origin + path, path: url.pathname };
};

/**
* Text odpovědi nebo požadavku do limitu bajtů: celé, nebo (truncate) jen začátek.
*
* @returns {Promise<String|null>} null = větší než limit (bez truncate)
*/
export const limitedText = async function ( /** @type {Request|Response} */ message, /** @type {Number} */ limit, /** @type {Boolean} */ truncate = false, /** @type {String|null} */ stopAt = null )
{

	/** @type {Number} */
	const declared = Number( message.headers.get( 'Content-Length' ) ?? '0' );

	if ( declared > limit && !truncate ) {
		await message.body?.cancel().catch( () => {} );
		return null;
	}
	if ( !message.body ) {
		return '';
	}

	/** @type {ReadableStreamDefaultReader} */
	const reader = message.body.getReader();

	/** @type {TextDecoder} */
	const decoder = new TextDecoder();

	/** @type {String} */
	let text = '';

	/** @type {Number} */
	let size = 0;

	for ( ;; ) {
		const { done, value } = await reader.read();
		if ( done ) {
			break;
		}
		size += value.length;
		if ( size > limit ) {
			await reader.cancel().catch( () => {} );
			if ( !truncate ) {
				return null;
			}
			text += decoder.decode( value.subarray( 0, value.length - ( size - limit ) ) );
			return text;
		}
		text += decoder.decode( value, { stream: true } );
		if ( stopAt !== null && text.toLowerCase().includes( stopAt ) ) {
			await reader.cancel().catch( () => {} );
			return text;
		}
	}
	return text + decoder.decode();
};

/** @type {RegExp} <link> s rel obsahujícím webmention (hodnoty rel jsou oddělené mezerami, uvozovky volitelné) */
const WEBMENTION_LINK = /<link\b(?:[^>"']|"[^"]*"|'[^']*')*?\brel\s*=\s*(?:"[^"]*(?<![\w-])webmention(?![\w-])[^"]*"|'[^']*(?<![\w-])webmention(?![\w-])[^']*'|webmention(?=[\s>/]))/i;

/** @returns {Boolean} má HTML stránky <link rel="webmention">? */
export const hasWebmentionLink = ( /** @type {String} */ html ) => WEBMENTION_LINK.test( html );

/**
* Přijímá stránka cíle zmínky? Stránku čte ze stejného nasazení (env.ASSETS – statické soubory, bez sítě), přesměrování
* v rámci webu sleduje (Cloudflare Pages přesměruje /clanek na /clanek/). Přijímá = HTML s <link rel="webmention">.
*
* @returns {Promise<String>} 'ok', ERRORS.TARGET_NOT_FOUND, nebo ERRORS.TARGET_NOT_SUPPORTED
*/
export const targetAccepts = async function ( /** @type {Object} */ assets, /** @type {Object} */ config, /** @type {String} */ path )
{

	/** @type {String} */
	let url = config.origin + path;

	for ( let hop = 0; hop <= MAX_ASSET_REDIRECTS; hop++ ) {

		/** @type {Response} */
		const response = await assets.fetch( new Request( url, { method: 'GET', redirect: 'manual' } ) );

		if ( [ 301, 302, 303, 307, 308 ].includes( response.status ) ) {
			await response.body?.cancel().catch( () => {} );

			/** @type {URL|null} */
			let next = null;

			try {
				next = new URL( response.headers.get( 'Location' ) ?? '', url );
			} catch {
				next = null;
			}
			if ( !next || next.host !== new URL( url ).host ) {
				return ERRORS.TARGET_NOT_FOUND; // přesměrování mimo web (stará adresa článku na jiném webu)
			}
			url = config.origin + next.pathname + next.search;
			continue;
		}
		if ( response.status !== 200 ) {
			await response.body?.cancel().catch( () => {} );
			return ERRORS.TARGET_NOT_FOUND;
		}
		if ( !/^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test( response.headers.get( 'Content-Type' ) ?? '' ) ) {
			await response.body?.cancel().catch( () => {} );
			return ERRORS.TARGET_NOT_SUPPORTED; // obrázek, styl, soubor
		}

		/** @type {String} */
		const html = await limitedText( response, MAX_PAGE_BYTES, true, '</head>' ) ?? '';

		return hasWebmentionLink( html.split( /<\/head>/i, 1 )[ 0 ] ) ? 'ok' : ERRORS.TARGET_NOT_SUPPORTED;
	}
	return ERRORS.TARGET_NOT_FOUND;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Uložení do D1

/** @returns {MentionError} chyba dotazu do D1 – chybějící tabulka (migrace 0005) s radou */
const databaseError = function ( /** @type {*} */ error )
{
	console.error( error );
	return new MentionError( 503, ERRORS.DATABASE, /no such table/i.test( String( error?.message ?? error ) )
		? 'Tabulka zmínek v D1 chybí – migrace migrations/0005_ddt_mentions.sql ještě neproběhla (spustí ji příští nasazení).'
		: 'Databáze D1 neodpověděla – zkuste to později.' );
};

/**
* Uloží zmínku (nová dvojice zdroj → cíl), nebo posune čas změny už uložené (opakované oznámení = zdroj se změnil).
* Limity HOST_LIMIT a DAILY_LIMIT platí jen pro nové dvojice.
*
* @returns {Promise<Object>} { id, created (Boolean), previousKind } – vyhodí MentionError
*/
export const storeMention = async function ( /** @type {Object} */ db, /** @type {Object} */ { source, target, kind }, /** @type {Number} */ now = nowSeconds() )
{

	/** @type {String} */
	const host = new URL( source ).hostname.toLowerCase();

	/** @type {Array} */
	let results;

	try {
		results = await db.batch( [
			db.prepare( 'SELECT id, kind FROM mentions WHERE source = ?1 AND target = ?2' ).bind( source, target ),
			db.prepare( 'SELECT COUNT(*) AS count FROM mentions WHERE source_host = ?1 AND received_at > ?2' ).bind( host, now - HOST_WINDOW_SECONDS ),
			db.prepare( 'SELECT COUNT(*) AS count FROM mentions WHERE received_at > ?1' ).bind( now - DAILY_WINDOW_SECONDS ),
		] );
	} catch ( error ) {
		throw databaseError( error );
	}

	const [ existingRows, hostRows, dailyRows ] = results.map( ( /** @type {Object} */ result ) => Array.isArray( result?.results ) ? result.results : [] );

	/** @type {Object|undefined} */
	const existing = existingRows[ 0 ];

	try {
		if ( existing ) {
			await db.prepare( 'UPDATE mentions SET kind = ?1, updated_at = ?2, count = count + 1 WHERE id = ?3' ).bind( kind, now, existing.id ).run();
			return { id: Number( existing.id ), created: false, previousKind: String( existing.kind ) };
		}
	} catch ( error ) {
		throw databaseError( error );
	}
	if ( Number( hostRows[ 0 ]?.count ?? 0 ) >= HOST_LIMIT ) {
		throw new MentionError( 429, ERRORS.TOO_MANY, `Z domény ${ host } přišlo za poslední hodinu příliš mnoho zmínek – zkuste to později.`, { 'Retry-After': String( HOST_WINDOW_SECONDS ) } );
	}
	if ( Number( dailyRows[ 0 ]?.count ?? 0 ) >= DAILY_LIMIT ) {
		throw new MentionError( 503, ERRORS.BUSY, 'Web dnes přijal příliš mnoho zmínek – zkuste to později.', { 'Retry-After': String( HOST_WINDOW_SECONDS ) } );
	}
	try {

		/** @type {Object|null} */
		const row = await db.prepare(
			'INSERT INTO mentions ( source, target, kind, source_host, received_at, updated_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?5 ) '
			+ 'ON CONFLICT ( source, target ) DO UPDATE SET kind = excluded.kind, updated_at = excluded.updated_at, count = count + 1 RETURNING id'
		).bind( source, target, kind, host, now ).first();

		return { id: Number( row?.id ?? 0 ), created: true, previousKind: '' };
	} catch ( error ) {
		throw databaseError( error );
	}
};

/**
* Společná kontrola oznámení obou druhů: adresy, stránka cíle, uložení.
*
* @param {Object} options assets (env.ASSETS), now (sekundy)
* @returns {Promise<Object>} výsledek storeMention() – vyhodí MentionError
*/
export const receiveMention = async function ( /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Object} */ { source: sourceValue, target: targetValue, kind }, /** @type {Object} */ { now = nowSeconds() } = {} )
{
	if ( typeof sourceValue !== 'string' || sourceValue.trim() === '' ) {
		throw new MentionError( 400, ERRORS.INVALID_SOURCE, 'Chybí adresa zdroje (source).' );
	}
	if ( typeof targetValue !== 'string' || targetValue.trim() === '' ) {
		throw new MentionError( 400, ERRORS.INVALID_TARGET, 'Chybí adresa cíle (target).' );
	}

	/** @type {Object|null} */
	const target = targetOf( config, targetValue );

	if ( !target ) {
		throw new MentionError( 400, ERRORS.INVALID_TARGET, `Cíl (target) musí být stránka webu ${ config.origin }/.` );
	}

	/** @type {URL|null} */
	const source = urlOf( sourceValue );

	if ( !source ) {
		throw new MentionError( 400, ERRORS.INVALID_SOURCE, `Zdroj (source) musí být adresa http:// nebo https:// (nejvýš ${ MAX_URL_LENGTH } znaků).` );
	}
	if ( isOwnUrl( config, source ) ) { // web sám zmínky neposílá (a stejná adresa zdroje i cíle je chyba podle specifikace)
		throw source.pathname + source.search === new URL( target.url ).pathname + new URL( target.url ).search
			? new MentionError( 400, ERRORS.SAME_URL, 'Zdroj a cíl jsou stejná stránka.' )
			: new MentionError( 400, ERRORS.INVALID_SOURCE, 'Zdroj (source) je stránka tohoto webu – web zmínky sám sobě nepřijímá.' );
	}
	if ( !env.DB || typeof env.DB.batch !== 'function' ) {
		throw new MentionError( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
	}
	if ( typeof env.ASSETS?.fetch !== 'function' ) {
		throw new MentionError( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba ASSETS (statické soubory webu).' );
	}

	/** @type {String} */
	let accepts;

	try {
		accepts = await targetAccepts( env.ASSETS, config, target.path );
	} catch ( error ) {
		console.error( error );
		throw new MentionError( 503, ERRORS.SERVER_ERROR, 'Stránku cíle se nepodařilo přečíst – zkuste to později.' );
	}
	if ( accepts === ERRORS.TARGET_NOT_FOUND ) {
		throw new MentionError( 400, ERRORS.TARGET_NOT_FOUND, 'Stránka cíle (target) na webu není.' );
	}
	if ( accepts !== 'ok' ) {
		throw new MentionError( 400, ERRORS.TARGET_NOT_SUPPORTED, 'Stránka cíle (target) zmínky nepřijímá.' );
	}
	return storeMention( env.DB, { source: source.href, target: target.url, kind }, now );
};

/**
* Společný začátek veřejných tras: příjem zapnutý, metoda POST, adresa webu.
*
* @returns {Object} config – vyhodí MentionError
*/
const publicGate = function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {String} */ allow )
{

	/** @type {Object|null} */
	const config = configOf( env );

	if ( !config ) {
		throw new MentionError( 404, ERRORS.NOT_CONFIGURED, 'Tento web zmínky (Webmention ani pingback) nepřijímá.' );
	}
	if ( request.method !== 'POST' ) {
		throw new MentionError( 405, ERRORS.METHOD, `Oznámení se posílá požadavkem POST (${ allow }).`, { Allow: 'POST' } );
	}

	/** @type {URL} */
	const url = new URL( request.url );

	if ( url.host !== config.host && !LOCAL_HOSTNAMES.has( url.hostname ) ) {
		throw new MentionError( 403, ERRORS.WRONG_HOST, `Zmínky přijímá jen adresa ${ allow === 'pingback' ? config.pingback : config.webmention }.` );
	}
	return config;
};

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/webmention

/**
* Pages Function pro /api/webmention (functions/api/webmention.js) – oznámení podle W3C Webmention (odstavec 3.2):
* tělo application/x-www-form-urlencoded s parametry source a target, odpověď 202 (ověření proběhne později).
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleWebmentionRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: { ...PUBLIC_CORS, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', Allow: 'POST, OPTIONS' } } );
	}
	try {

		/** @type {Object} */
		const config = publicGate( request, env, 'webmention' );

		/** @type {String} */
		const contentType = ( request.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

		if ( contentType !== 'application/x-www-form-urlencoded' ) {
			throw new MentionError( 415, ERRORS.CONTENT_TYPE, 'Oznámení Webmention se posílá jako application/x-www-form-urlencoded (source=…&target=…).' );
		}

		/** @type {String|null} */
		const body = await limitedText( request, MAX_FORM_BYTES );

		if ( body === null ) {
			throw new MentionError( 413, ERRORS.TOO_LARGE, `Tělo požadavku je větší než ${ MAX_FORM_BYTES } bajtů.` );
		}

		/** @type {URLSearchParams} */
		const form = new URLSearchParams( body );

		/** @type {Object} */
		const stored = await receiveMention( env, config, { source: form.get( 'source' ), target: form.get( 'target' ), kind: KINDS.WEBMENTION }, { now: options.now ?? nowSeconds() } );

		return json( {
			status: 'accepted',
			message: stored.created
				? 'Zmínka přijata – web ověří, že zdroj na cíl odkazuje, a po schválení ji ukáže u článku.'
				: 'Zmínka už byla přijata – web zdroj ověří znovu (změněný nebo smazaný odkaz se projeví).',
		}, 202, PUBLIC_CORS );
	} catch ( error ) {
		if ( error instanceof MentionError ) {
			return json( { error: error.code, message: error.message }, error.status, { ...PUBLIC_CORS, ...error.headers } );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500, PUBLIC_CORS );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/pingback

/** @returns {String} text s entitami XML (&amp; &lt; &gt; &quot; &apos; &#N; &#xN;) převedenými na znaky */
const decodeXml = ( /** @type {String} */ text ) => text.replace( /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, ( match, decimal, hex, name ) => {
	if ( name ) {
		return { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' }[ name.toLowerCase() ];
	}

	/** @type {Number} */
	const code = decimal ? Number( decimal ) : parseInt( hex, 16 );

	return code > 0 && code <= 0x10FFFF ? String.fromCodePoint( code ) : match;
} );

/** @returns {String} text pro XML (& < > " ') */
const encodeXml = ( /** @type {String} */ text ) => String( text ).replace( /[&<>"']/g, ( character ) => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&apos;' }[ character ] ) );

/** @returns {String} hodnota řetězce XML-RPC (<string>…</string>, nebo text bez typu; i CDATA) */
const xmlString = function ( /** @type {String} */ inner )
{

	/** @type {RegExpExecArray|null} */
	const typed = /^\s*<string>([\s\S]*)<\/string>\s*$/.exec( inner );

	/** @type {String} */
	const value = typed ? typed[ 1 ] : inner;

	/** @type {RegExpExecArray|null} */
	const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec( value );

	return cdata ? cdata[ 1 ] : decodeXml( value );
};

/**
* Volání XML-RPC z těla požadavku (jen to, co pingback potřebuje: název metody a parametry řetězce). DTD a entity
* odmítne – XML se neparsuje celé, jen výrazy nad omezeným textem.
*
* [2026-12-26] Mezery okolo odstraňuje trim() a parametry se berou po jednom, ne výrazy s „\s*“ na začátku: u úmyslně
* připravené zprávy (16 kB samých tabulátorů) trvaly 100× déle, víc než Workers zdarma požadavku povolí. Našel to CodeQL.
*
* @returns {Object} { method, params } – vyhodí MentionError s kódem FAULTS v error.code
*/
export const parseMethodCall = function ( /** @type {String} */ xml )
{
	if ( /<!DOCTYPE|<!ENTITY/i.test( xml ) ) {
		throw new MentionError( 200, FAULTS.PARSE_ERROR, 'XML s DTD nebo entitami server nepřijímá.' );
	}

	/** @type {RegExpExecArray|null} */
	const call = /^(?:<\?xml[^>]*\?>\s*)?<methodCall>([\s\S]*)<\/methodCall>$/.exec( xml.trim() );

	if ( !call ) {
		throw new MentionError( 200, FAULTS.PARSE_ERROR, 'Tělo požadavku není volání XML-RPC (methodCall).' );
	}

	/** @type {String} */
	const method = /<methodName>([^<]*)<\/methodName>/.exec( call[ 1 ] )?.[ 1 ].trim() ?? '';

	if ( method === '' || method.length > 100 ) {
		throw new MentionError( 200, FAULTS.INVALID_REQUEST, 'Volání XML-RPC nemá methodName.' );
	}

	/** @type {String[]} */
	const params = [];

	for ( const part of call[ 1 ].split( '<param>' ).slice( 1 ) ) {

		/** @type {RegExpExecArray|null} */
		const value = /^\s*<value>([\s\S]*?)<\/value>\s*<\/param>/.exec( part );

		if ( value ) {
			params.push( xmlString( value[ 1 ] ) );
		}
	}
	return { method, params };
};

/** @returns {Response} odpověď XML-RPC (methodResponse s jedním řetězcem) */
export const xmlRpcResponse = ( /** @type {String} */ text ) => new Response(
	'<?xml version="1.0" encoding="UTF-8"?>\n<methodResponse><params><param><value><string>' + encodeXml( text ) + '</string></value></param></params></methodResponse>\n',
	{ status: 200, headers: { 'Content-Type': 'text/xml; charset=UTF-8', 'Cache-Control': 'no-store' } }
);

/** @returns {Response} chyba XML-RPC (fault) */
export const xmlRpcFault = ( /** @type {Number} */ code, /** @type {String} */ text, /** @type {Object} */ headers = {} ) => new Response(
	'<?xml version="1.0" encoding="UTF-8"?>\n<methodResponse><fault><value><struct>'
	+ '<member><name>faultCode</name><value><int>' + String( Math.trunc( code ) ) + '</int></value></member>'
	+ '<member><name>faultString</name><value><string>' + encodeXml( text ) + '</string></value></member>'
	+ '</struct></value></fault></methodResponse>\n',
	{ status: 200, headers: { 'Content-Type': 'text/xml; charset=UTF-8', 'Cache-Control': 'no-store', ...headers } }
);

/** @type {Object} chyba oznámení → kód fault pingbacku */
const FAULT_OF_ERROR = Object.freeze( {
	[ ERRORS.INVALID_SOURCE ]: FAULTS.SOURCE_NOT_FOUND,
	[ ERRORS.SAME_URL ]: FAULTS.TARGET_NOT_SUPPORTED,
	[ ERRORS.INVALID_TARGET ]: FAULTS.TARGET_NOT_FOUND,
	[ ERRORS.TARGET_NOT_FOUND ]: FAULTS.TARGET_NOT_FOUND,
	[ ERRORS.TARGET_NOT_SUPPORTED ]: FAULTS.TARGET_NOT_SUPPORTED,
	[ ERRORS.TOO_MANY ]: FAULTS.ACCESS_DENIED,
	[ ERRORS.BUSY ]: FAULTS.ACCESS_DENIED,
	[ ERRORS.DATABASE ]: FAULTS.UPSTREAM,
	[ ERRORS.SERVER_MISCONFIGURED ]: FAULTS.UPSTREAM,
	[ ERRORS.SERVER_ERROR ]: FAULTS.UPSTREAM,
} );

/**
* Pages Function pro /api/pingback (functions/api/pingback.js) – XML-RPC pingback.ping( zdroj, cíl ) podle specifikace
* Pingback 1.0. Chyby jsou fault s HTTP 200 (tak XML-RPC funguje); chyba mimo XML-RPC (vypnuto, jiná metoda než POST,
* jiná adresa) je obyčejná odpověď s HTTP stavem.
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handlePingbackRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{

	/** @type {Object} */
	let config;

	try {
		config = publicGate( request, env, 'pingback' );
	} catch ( error ) {
		return new Response( error.message + '\n', { status: error.status, headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'Cache-Control': 'no-store', ...error.headers } } );
	}
	try {

		/** @type {String|null} */
		const xml = await limitedText( request, MAX_XML_BYTES );

		if ( xml === null ) {
			return xmlRpcFault( FAULTS.INVALID_REQUEST, `Tělo požadavku je větší než ${ MAX_XML_BYTES } bajtů.` );
		}

		const { method, params } = parseMethodCall( xml );

		if ( method !== 'pingback.ping' ) {
			return xmlRpcFault( FAULTS.METHOD_NOT_FOUND, `Server umí jen pingback.ping, ne ${ method }.` );
		}
		if ( params.length !== 2 ) {
			return xmlRpcFault( FAULTS.INVALID_PARAMS, 'pingback.ping má dva parametry: adresu zdroje a adresu cíle.' );
		}

		/** @type {Object} */
		const stored = await receiveMention( env, config, { source: params[ 0 ], target: params[ 1 ], kind: KINDS.PINGBACK }, { now: options.now ?? nowSeconds() } );

		if ( !stored.created && stored.previousKind === KINDS.PINGBACK ) {
			return xmlRpcFault( FAULTS.ALREADY_REGISTERED, 'Tento pingback už byl přijat – web zdroj ověří znovu.' );
		}
		return xmlRpcResponse( 'Pingback přijat – web ověří, že zdroj na cíl odkazuje, a po schválení ho ukáže u článku.' );
	} catch ( error ) {
		if ( error instanceof MentionError ) {
			return xmlRpcFault( typeof error.code === 'number' ? error.code : FAULT_OF_ERROR[ error.code ] ?? FAULTS.GENERIC, error.message, error.headers['Retry-After'] ? { 'Retry-After': error.headers['Retry-After'] } : {} );
		}
		console.error( error );
		return xmlRpcFault( FAULTS.UPSTREAM, 'Chyba serveru.' );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// GET /api/mentions – zmínky pro WordPress

/** @returns {Number} celé číslo z databáze (jiné = 0) */
const integerOf = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const number = Number( value );

	return Number.isFinite( number ) ? Math.trunc( number ) : 0;
};

/** @returns {String} */
const textOf = ( /** @type {*} */ value ) => typeof value === 'string' ? value : '';

/**
* Parametry stránky z adresy: since (čas změny poslední zpracované zmínky), after (její ID), limit.
*
* @returns {Object} { since, after, limit }
*/
export const cursorOf = function ( /** @type {URLSearchParams} */ parameters )
{

	/** @type {Number} */
	const since = Number( parameters.get( 'since' ) ?? '0' );

	/** @type {Number} */
	const after = Number( parameters.get( 'after' ) ?? '0' );

	/** @type {Number} */
	const limit = Number( parameters.get( 'limit' ) ?? String( DEFAULT_LIMIT ) );

	return {
		since: Number.isSafeInteger( since ) && since > 0 ? since : 0,
		after: Number.isSafeInteger( after ) && after > 0 ? after : 0,
		limit: Number.isInteger( limit ) && limit > 0 ? Math.min( limit, MAX_LIMIT ) : DEFAULT_LIMIT,
	};
};

/** @returns {Object} zmínka pro WordPress */
export const mentionOf = ( /** @type {Object} */ row ) => ( {
	id: integerOf( row.id ),
	kind: Object.values( KINDS ).includes( row.kind ) ? row.kind : KINDS.WEBMENTION,
	source: textOf( row.source ),
	target: textOf( row.target ),
	receivedAt: integerOf( row.received_at ),
	updatedAt: integerOf( row.updated_at ),
	count: integerOf( row.count ),
} );

/**
* Zmínky změněné po kurzoru (od nejstarší změny), nejvýš limit. Změněné v posledních SETTLE_SECONDS se vrátí až příště.
*
* @returns {Promise<Object>} { items, next: { since, after }, more }
*/
export const readMentions = async function ( /** @type {Object} */ db, /** @type {Object} */ { since = 0, after = 0, limit = DEFAULT_LIMIT } = {}, /** @type {Number} */ time = nowSeconds() )
{

	/** @type {Object[]} */
	let rows;

	try {
		const result = await db.prepare(
			'SELECT id, kind, source, target, received_at, updated_at, count FROM mentions '
			+ 'WHERE updated_at <= ?1 AND ( updated_at > ?2 OR ( updated_at = ?2 AND id > ?3 ) ) ORDER BY updated_at, id LIMIT ?4'
		).bind( time - SETTLE_SECONDS, since, after, limit + 1 ).all(); // o jednu víc: pozná se, že jsou další
		rows = Array.isArray( result?.results ) ? result.results : [];
	} catch ( error ) {
		console.error( error );
		throw new HttpError( 500, DASHBOARD_ERRORS.DATABASE, /no such table/i.test( String( error?.message ?? error ) )
			? 'Tabulka zmínek v D1 chybí – migrace migrations/0005_ddt_mentions.sql ještě neproběhla (spustí ji příští nasazení).'
			: shortText( error?.message ?? error ) );
	}

	/** @type {Object[]} */
	const items = rows.slice( 0, limit ).map( mentionOf );

	/** @type {Object|undefined} */
	const last = items.at( -1 );

	return {
		items,
		next: last ? { since: last.updatedAt, after: last.id } : { since, after },
		more: rows.length > limit,
	};
};

/**
* Pages Function pro /api/mentions (functions/api/mentions.js). Jen čte – zmínky v D1 zůstávají (opakované oznámení se
* pozná podle dvojice zdroj + cíl).
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleMentionsRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: ADMIN_PREFLIGHT } );
	}
	try {
		if ( request.method !== 'GET' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = options.now ?? nowSeconds();

		/** @type {URL} */
		const url = new URL( request.url );

		wordpressClaims( await verifySignedToken( match[ 1 ], env?.WORDPRESS_PUBLIC_KEY, url.origin, time, TOKEN_SCOPE ) ); // údaje tokenu trasa nepotřebuje, jen je ověří

		/** @type {Object|null} */
		const config = configOf( env ?? {} );

		if ( !config ) {
			throw new HttpError( 404, ERRORS.NOT_CONFIGURED, `Příjem zmínek na webu není zapnutý – nasazení nemá proměnnou ${ ORIGIN_VARIABLE } (zapíše ji export se zapnutou volbou „Přijímat zmínky z jiných webů“).` );
		}
		if ( !env.DB ) {
			throw new HttpError( 500, DASHBOARD_ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
		}
		return json( {
			version: RESPONSE_VERSION,
			generatedAt: isoTime( time ),
			origin: config.origin,
			...await readMentions( env.DB, cursorOf( url.searchParams ), time ),
		} );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
