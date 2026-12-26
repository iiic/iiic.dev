/**
* [2026-12-23] Bing Webmaster Tools pro WordPress (šablona domdocument-template): část „Vyhledávání Bing“ na stránce Analytická
* data (admin-pages/analyticka-data.php, js/modules/admin-analytics.mjs) a nástroj Nástroje → Bing Webmaster Tools
* (admin-tools/bing-webmaster-tools.php, js/modules/admin-tool-bing-webmaster.mjs). Trasa /api/dashboard/bing-webmaster je
* functions/api/dashboard/bing-webmaster.js, logika je tady (kvůli testům v .site-checks/bing-webmaster.test.mjs).
*
*   GET   přehled webu (token WordPressu pro nástěnku, scope TOKEN_SCOPE z functions/_lib/dashboard.js – stejný jako u ostatních
*         zdrojů stránky Analytická data, načítá ho js/modules/analytics-data.mjs),
*   POST  jedna akce (token se scope ACTION_TOKEN_SCOPE, nejvýš ACTION_TOKEN_MAX_TTL): CO udělat, říká jen token – údaj
*         ACTION_CLAIM = { kind, url }; tělo požadavku se nečte (jako u Google Search Console). Druhy (ACTIONS): přidat web do
*         účtu, ověřit web, odeslat sitemapu, odebrat sitemapu, zjistit stav adresy v indexu.
*
* Proč přes Pages Function: WordPress (PHP) během požadavku nic nestahuje (pravidlo 17), API klíč Bingu nesmí být ve stránce
* ani v databázi WordPressu (ta jde do gitu) a API Bingu nemá CORS (ověřeno 23. 12. 2026: OPTIONS → 405, bez
* Access-Control-Allow-Origin). Klíč zná jen Cloudflare – tajná proměnná KEY_SECRET (Bing Webmaster Tools → Settings → API
* Access → API Key; platí pro všechny weby účtu). API: https://ssl.bing.com/webmaster/api.svc/json/<Metoda>?apikey=…,
* odpověď { "d": … }, chyba HTTP 400 { ErrorCode, Message } (ApiErrorCode – 3 = InvalidApiKey, 4 a 5 = omezení počtu dotazů,
* 7 = InvalidUrl, 11 = NotFound, 14 = NotAuthorized…), data jako "/Date(1316156400000-0700)/" (čas v ms a posun pásma Bingu).
*
* Web posílá WordPress v tokenu (údaj SITE_CLAIM): adresa webu tak, jak je v Bing Webmaster Tools (https://example.cz/).
*
* Odpověď GET (JSON, CORS pro všechny – bez cookies, bez platného tokenu nic nevydá):
*   settings  { key: je KEY_SECRET, keyError? { code, message, problem } – problem = KEY_PROBLEMS, bez kousku hodnoty }
*   bing      { site, sites, window, days, crawl, top, feeds, issues } nebo { error, sites?, site? }:
*     site    { url, verified, code } webu z tokenu v účtu (code = AuthenticationCode – kód pro soubor BingSiteAuth.xml)
*     sites   { items: [{ url, verified, code }] } – všechny weby účtu, ke kterému patří klíč
*     window  { since, lastDate } – první a poslední den s údaji o provozu
*     days    { items: [{ date, clicks, impressions }] } – prokliky a zobrazení po dnech (GetRankAndTrafficStats, denně)
*     crawl   { items: [{ date, crawled, errors, inIndex, inLinks, code2xx, code301, code302, code4xx, code5xx, other,
*             blocked, malware }] } – procházení po dnech za posledních 6 měsíců (GetCrawlStats)
*     top     { 7|30|90|365: { since, until, queries, pages } } – nejčastější dotazy a stránky (GetQueryStats, GetPageStats –
*             Bing je počítá po týdnech): { items: [{ key, clicks, impressions, position, clickPosition }] }
*     feeds   { items: [{ url, type, status, submitted, lastCrawled, urlCount, size, compressed }] } – sitemapy (GetFeeds)
*     issues  { items: [{ url, httpCode, issues: [ CRAWL_ISSUES ], inLinks }], total } – adresy s chybami procházení
* Část, která selže, má místo dat { error: { code, message, status?, bingCode? } } – ostatní části se vrátí i tak.
* Web, který v účtu není (BING_SITE_MISSING) nebo není ověřený (BING_SITE_UNVERIFIED), vrátí jen chybu, weby účtu a stav webu –
* nástroj pak nabídne přidání a ověření.
*
* Odpověď POST: { version, action: { kind, url }, sites? (přidání, ověření), verified? (ověření), feeds? (sitemapy),
* urlInfo? (stav adresy) }; chyba = { error: kód, message } s HTTP stavem (HttpError).
*
* Kolik dotazů: GET 7 podpožadavků (weby účtu + 6 částí souběžně), POST nejvýš 2 (bezplatný tarif Workers dovolí 50).
*
* API (ověřeno 23. 12. 2026): learn.microsoft.com/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi (metody,
* tvar odpovědí), learn.microsoft.com/bingwebmaster/getting-access (klíč), learn.microsoft.com/bingwebmaster/getting-started
* (chyby); s neplatným klíčem skutečná odpověď 400 {"ErrorCode":3,"Message":"ERROR!!! InvalidApiKey"}.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Bing Webmaster Tools“.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, SectionError, TOKEN_SCOPE, isoTime, json, numberOf, section, shortText, stringOf, verifySignedToken, wordpressClaims } from './dashboard.js';

/** @type {String} tajná proměnná projektu Pages s API klíčem Bing Webmaster Tools (\VARS\BING_WEBMASTER::KEY_SECRET) */
export const KEY_SECRET = 'BING_WEBMASTER_API_KEY';

/** @type {String} JSON rozhraní API Bing Webmaster Tools (za lomítko patří název metody) */
export const API_BASE = 'https://ssl.bing.com/webmaster/api.svc/json/';

/** @type {Number} verze tvaru odpovědi (\VARS\ANALYTICS::BING_RESPONSE_VERSION ve WordPressu – jiná se do historie nepřidá) */
export const RESPONSE_VERSION = 1;

/** @type {String} scope tokenu WordPressu pro akce (\VARS\BING_WEBMASTER::TOKEN_SCOPE) – token pro nástěnku akci neprovede a naopak */
export const ACTION_TOKEN_SCOPE = 'ddt-bing-webmaster';

/** @type {Number} s – nejdelší platnost tokenu pro akci (WordPress dává \VARS\BING_WEBMASTER::TOKEN_TTL) */
export const ACTION_TOKEN_MAX_TTL = 120;

/** @type {String} údaj tokenu WordPressu s adresou webu v Bing Webmaster Tools (\VARS\BING_WEBMASTER::SITE_CLAIM) */
export const SITE_CLAIM = 'bingWebmaster';

/** @type {String} údaj tokenu pro akci (\VARS\BING_WEBMASTER::ACTION_CLAIM) */
export const ACTION_CLAIM = 'bingAction';

/** @type {Object<String, String>} druhy akcí (\VARS\BING_WEBMASTER::ACTION_…) */
export const ACTIONS = Object.freeze( {
	ADD_SITE: 'add-site', // AddSite – přidá web do účtu (už přidaný nevadí); url = web
	VERIFY_SITE: 'verify-site', // VerifySite – Bing zkusí web ověřit (soubor BingSiteAuth.xml, značka meta nebo DNS); url = web
	SUBMIT_FEED: 'submit-feed', // SubmitFeed – odeslat sitemapu (i znovu)
	REMOVE_FEED: 'remove-feed', // RemoveFeed – odebrat sitemapu
	URL_INFO: 'url-info', // GetUrlInfo – stav adresy v indexu Bingu
} );

/** @type {Object<String, String>} kódy chyb (texty ve WordPressu: \FUNCTIONS\ANALYTICS\getApiErrorTexts()) */
export const ERRORS = Object.freeze( {
	KEY_MISSING: 'bing-key-missing', // chybí KEY_SECRET
	KEY_INVALID: 'bing-key-invalid', // hodnota KEY_SECRET nemá tvar klíče, nebo ho Bing odmítl (ApiErrorCode 3)
	THROTTLED: 'bing-throttled', // Bing omezil počet dotazů (ApiErrorCode 4 a 5)
	USER_BLOCKED: 'bing-user-blocked', // účet je v Bing Webmaster Tools zablokovaný (ApiErrorCode 6)
	INVALID_URL: 'bing-invalid-url', // neplatná adresa nebo parametr (ApiErrorCode 7 a 8)
	SITE_MISSING: 'bing-site-missing', // web v účtu Bing Webmaster Tools není
	SITE_UNVERIFIED: 'bing-site-unverified', // web je v účtu, ale není ověřený
	SITE_ACCESS: 'bing-site-access', // Bing odmítl údaje webu (NotFound, NotAllowed, NotAuthorized)
	DEPRECATED: 'bing-deprecated', // metoda API už nefunguje (ApiErrorCode 16)
	API: 'bing-api', // jiná chyba API Bingu
	NO_SITE: 'bing-no-site', // WordPress neposlal adresu webu
	NO_ACTION: DASHBOARD_ERRORS.NO_ACTION, // POST s tokenem bez platného údaje ACTION_CLAIM
} );

/** @type {Object<String, String>} co je s hodnotou KEY_SECRET špatně (bez kousku hodnoty – popis jde do databáze WordPressu a do gitu) */
export const KEY_PROBLEMS = Object.freeze( {
	WHITESPACE: 'whitespace', // mezera nebo konec řádku uvnitř (víc hodnot, nebo vložený text okolo)
	QUOTED: 'quoted', // v uvozovkách
	URL: 'url', // adresa místo klíče
	CHARACTERS: 'characters', // jiné znaky než písmena, číslice, - a _
	SHORT: 'short', // příliš krátká
} );

/** @type {Object<Number, String>} ApiErrorCode Bingu → kód chyby */
const API_ERROR_CODES = Object.freeze( {
	3: ERRORS.KEY_INVALID,
	4: ERRORS.THROTTLED,
	5: ERRORS.THROTTLED,
	6: ERRORS.USER_BLOCKED,
	7: ERRORS.INVALID_URL,
	8: ERRORS.INVALID_URL,
	11: ERRORS.SITE_ACCESS,
	13: ERRORS.SITE_ACCESS,
	14: ERRORS.SITE_ACCESS,
	16: ERRORS.DEPRECATED,
} );

/** @type {Number} ApiErrorCode NotFound (u stavu adresy = Bing adresu nezná) */
const API_NOT_FOUND = 11;

/** @type {Array.<String>} UrlWithCrawlIssues.CrawlIssues – příznaky po bitech od 1 (1 = Code301 … 256 = TimeOutErrors) */
export const CRAWL_ISSUES = Object.freeze( [ 'code301', 'code302', 'code4xx', 'code5xx', 'blockedByRobotsTxt', 'containsMalware', 'importantUrlBlockedByRobotsTxt', 'dnsErrors', 'timeOutErrors' ] );

/** @type {Array.<Number>} dní žebříčků dotazů a stránek (jako Search Console, \VARS\ANALYTICS – část Vyhledávání Bing) */
export const TOP_PERIODS = Object.freeze( [ 7, 30, 90, 365 ] );

/** @type {Number} položek v jednom žebříčku nejvýš */
export const TOP_LIMIT = 50;

/** @type {Number} adres s chybami procházení v odpovědi nejvýš (total = všechny) */
export const ISSUES_LIMIT = 200;

/** @type {Number} webů účtu v odpovědi nejvýš */
const SITES_LIMIT = 100;

/** @type {Number} sitemap v odpovědi nejvýš */
const FEEDS_LIMIT = 100;

/** @type {Number} ms – časový limit jednoho dotazu na Bing */
const REQUEST_TIMEOUT = 15000;

/** @type {Number} znaků adresy nejvýš */
const URL_MAX_LENGTH = 2048;

/** @type {RegExp} adresa webu v Bing Webmaster Tools: http(s), host, nepovinná cesta, lomítko na konci */
const SITE_PATTERN = /^https?:\/\/[^\s/?#@]{1,253}\/(?:[^\s?#]{0,500}\/)?$/;

/** @type {RegExp} kód pro ověření souborem BingSiteAuth.xml (AuthenticationCode – 32 šestnáctkových číslic) */
const CODE_PATTERN = /^[0-9A-F]{32}$/;

/** @type {RegExp} datum WCF JSON: /Date(ms) / nebo /Date(ms±hhmm)/ */
const WCF_DATE_PATTERN = /^\/Date\((-?\d{1,15})([+-])?(\d{2})?(\d{2})?\)\/$/;

/** @type {Number} s – aktuální čas (sekundy) */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Klíč, web a data

/**
* Rozbor hodnoty KEY_SECRET bez kousku hodnoty v popisu.
*
* @returns {Object} { present, key (oříznutý, jen bez problému), problem (KEY_PROBLEMS) | null, message }
*/
export const inspectApiKey = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const key = typeof value === 'string' ? value.trim() : '';

	if ( key === '' ) {
		return { present: false, key: '', problem: null, message: `Chybí tajná proměnná ${ KEY_SECRET } (API klíč Bing Webmaster Tools).` };
	}

	/** @type {Function} */
	const problem = ( /** @type {String} */ code, /** @type {String} */ message ) => ( { present: true, key: '', problem: code, message: `${ KEY_SECRET } (${ key.length } znaků): ${ message }` } );

	if ( /^["'„“”‚‘’].*["'“”‘’]$/s.test( key ) ) {
		return problem( KEY_PROBLEMS.QUOTED, 'hodnota je v uvozovkách – vložte jen klíč bez nich.' );
	}
	if ( /\s/.test( key ) ) {
		return problem( KEY_PROBLEMS.WHITESPACE, 'uvnitř je mezera nebo konec řádku – vložte jen samotný klíč (Bing Webmaster Tools → Settings → API Access → API Key).' );
	}
	if ( /^https?:/i.test( key ) ) {
		return problem( KEY_PROBLEMS.URL, 'je to adresa, ne API klíč – klíč je v Bing Webmaster Tools → Settings → API Access → API Key.' );
	}
	if ( !/^[A-Za-z0-9_-]+$/.test( key ) ) {
		return problem( KEY_PROBLEMS.CHARACTERS, 'obsahuje jiné znaky než písmena, číslice, - a _ – API klíč je jen z nich.' );
	}
	if ( key.length < 16 ) {
		return problem( KEY_PROBLEMS.SHORT, 'je příliš krátká na API klíč – zkopírujte ho celý.' );
	}
	return { present: true, key, problem: null, message: '' };
};

/** @returns {String} adresa webu v jednotném tvaru (malý host, lomítko na konci), '' = neplatná */
export const normalizeSite = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = stringOf( value ).trim();

	if ( text === '' || text.length > URL_MAX_LENGTH ) {
		return '';
	}
	try {

		/** @type {URL} */
		const url = new URL( text );

		if ( url.username || url.password || url.search || url.hash || ( url.protocol !== 'https:' && url.protocol !== 'http:' ) ) {
			return '';
		}

		/** @type {String} */
		const site = url.origin + url.pathname.replace( /\/?$/, '/' );

		return SITE_PATTERN.test( site ) ? site : '';
	} catch {
		return '';
	}
};

/** @returns {String} adresa webu z tokenu WordPressu ('' = není) */
export const siteOf = function ( /** @type {Object} */ payload )
{
	return normalizeSite( payload?.[ SITE_CLAIM ] );
};

/** @returns {Boolean} patří adresa webu? (stejný původ a cesta začíná cestou webu) */
export const isUrlInSite = function ( /** @type {*} */ address, /** @type {String} */ site )
{
	if ( typeof address !== 'string' || address.length > URL_MAX_LENGTH || site === '' ) {
		return false;
	}
	try {

		/** @type {URL} */
		const url = new URL( address );

		/** @type {URL} */
		const base = new URL( site );

		return ( url.protocol === 'https:' || url.protocol === 'http:' ) && !url.username && !url.password && url.origin === base.origin && url.pathname.startsWith( base.pathname );
	} catch {
		return false;
	}
};

/**
* Datum z API Bingu: "/Date(1316156400000-0700)/" = čas v ms (UTC) a posun pásma, ve kterém Bing den počítá – den je
* datum v tom pásmu (2011-09-16). Bez posunu den podle UTC. Přijme i ISO 8601.
*
* @returns {Object|null} { time (s, UTC), date (RRRR-MM-DD) }
*/
export const bingDate = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' ) {
		return null;
	}

	/** @type {RegExpExecArray|null} */
	const match = WCF_DATE_PATTERN.exec( value.trim() );

	/** @type {Number} */
	let milliseconds;

	/** @type {Number} */
	let offset = 0;

	if ( match ) {
		milliseconds = Number( match[ 1 ] );
		if ( match[ 2 ] && match[ 3 ] ) {
			offset = ( match[ 2 ] === '-' ? -1 : 1 ) * ( Number( match[ 3 ] ) * 60 + Number( match[ 4 ] ?? 0 ) ) * 60000;
		}
	} else if ( /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test( value.trim() ) ) {

		/** @type {String} */
		const text = value.trim();

		milliseconds = Date.parse( text.length === 10 ? text + 'T00:00:00Z' : text );

		/** @type {RegExpExecArray|null} */
		const zone = /([+-])(\d{2}):?(\d{2})$/.exec( text );

		if ( zone && text.length > 10 ) {
			offset = ( zone[ 1 ] === '-' ? -1 : 1 ) * ( Number( zone[ 2 ] ) * 60 + Number( zone[ 3 ] ) ) * 60000;
		}
	} else {
		return null;
	}
	if ( !Number.isFinite( milliseconds ) || milliseconds < 0 ) {
		return null; // Bing dává „nikdy“ jako /Date(-62135596800000)/ (rok 1)
	}
	return { time: Math.floor( milliseconds / 1000 ), date: new Date( milliseconds + offset ).toISOString().slice( 0, 10 ) };
};

/** @returns {String|null} čas z API Bingu jako ISO 8601 (UTC), null = není */
const timeOf = function ( /** @type {*} */ value )
{

	/** @type {Object|null} */
	const date = bingDate( value );

	return date === null ? null : isoTime( date.time );
};

/** @returns {Number} celé nezáporné číslo */
const countOf = function ( /** @type {*} */ value )
{
	return Math.max( 0, Math.round( numberOf( value ) ) );
};

/** @returns {String} RRRR-MM-DD o days dní dřív (záporné = později) */
export const addDays = function ( /** @type {String} */ date, /** @type {Number} */ days )
{
	return new Date( Date.parse( date + 'T00:00:00Z' ) + days * 86400000 ).toISOString().slice( 0, 10 );
};

// -----------------------------------------------------------------------------------------------------------------------------
// API Bingu

/**
* Jedna metoda API Bingu. GET s parametry v adrese, POST s tělem JSON (WrappedRequest – názvy parametrů metody). Chyba =
* SectionError s kódem podle ApiErrorCode (API_ERROR_CODES), u neznámého ERRORS.API; details.bingCode = číslo od Bingu.
*
* @returns {Promise<*>} hodnota d z odpovědi (null u metod bez výsledku)
*/
export const bingApi = async function ( /** @type {String} */ key, /** @type {String} */ method, /** @type {Object} */ { params = {}, body = undefined } = {} )
{

	/** @type {URL} */
	const url = new URL( API_BASE + method );

	for ( const [ name, value ] of Object.entries( params ) ) {
		url.searchParams.set( name, String( value ) );
	}
	url.searchParams.set( 'apikey', key );

	/** @type {Response} */
	let response;

	try {
		response = await fetch( url.toString(), {
			method: body === undefined ? 'GET' : 'POST',
			headers: { Accept: 'application/json', ...( body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' } ) },
			...( body === undefined ? {} : { body: JSON.stringify( body ) } ),
			signal: AbortSignal.timeout( REQUEST_TIMEOUT ),
		} );
	} catch ( error ) {
		if ( error?.name === 'TimeoutError' ) {
			throw new SectionError( DASHBOARD_ERRORS.TIMEOUT, `Bing neodpověděl do ${ REQUEST_TIMEOUT / 1000 } s.` );
		}
		throw new SectionError( ERRORS.API, shortText( error?.message ?? error ) ); // adresa s klíčem se do zprávy nedostane – fetch ji neuvádí
	}

	/** @type {*} */
	let data = null;

	try {

		/** @type {String} */
		const text = await response.text();

		data = text.trim() === '' ? null : JSON.parse( text );
	} catch {
		data = null;
	}
	if ( response.ok ) {
		return data && typeof data === 'object' && 'd' in data ? data.d : null;
	}

	/** @type {Number|null} */
	const bingCode = Number.isInteger( data?.ErrorCode ) ? data.ErrorCode : null;

	/** @type {String} */
	const message = shortText( stringOf( data?.Message ).replace( /^ERROR!+\s*/, '' ) || `HTTP ${ response.status }` );

	throw new SectionError( API_ERROR_CODES[ bingCode ] ?? ERRORS.API, message, { status: response.status, ...( bingCode !== null ? { bingCode } : {} ) } );
};

/** @returns {Object} web účtu { url, verified, code } */
export const siteSummary = function ( /** @type {*} */ site )
{

	/** @type {String} */
	const code = stringOf( site?.AuthenticationCode ).trim().toUpperCase();

	return { url: normalizeSite( site?.Url ), verified: site?.IsVerified === true, code: CODE_PATTERN.test( code ) ? code : null };
};

/** @returns {Promise<Object>} { items } – weby účtu podle adresy */
const readSites = async function ( /** @type {String} */ key )
{

	/** @type {*} */
	const data = await bingApi( key, 'GetUserSites' );

	return { items: ( Array.isArray( data ) ? data : [] ).map( siteSummary ).filter( ( item ) => item.url !== '' ).sort( ( a, b ) => a.url.localeCompare( b.url ) ).slice( 0, SITES_LIMIT ) };
};

/** @returns {Object} sitemapa { url, type, status, submitted, lastCrawled, urlCount, size, compressed } */
export const feedSummary = function ( /** @type {*} */ feed )
{
	return {
		url: shortText( feed?.Url ),
		type: shortText( feed?.Type ) || null,
		status: shortText( feed?.Status ) || null,
		submitted: timeOf( feed?.Submitted ),
		lastCrawled: timeOf( feed?.LastCrawled ),
		urlCount: countOf( feed?.UrlCount ),
		size: countOf( feed?.FileSize ),
		compressed: feed?.Compressed === true,
	};
};

/** @returns {Promise<Object>} { items } – sitemapy webu */
const readFeeds = async function ( /** @type {String} */ key, /** @type {String} */ site )
{

	/** @type {*} */
	const data = await bingApi( key, 'GetFeeds', { params: { siteUrl: site } } );

	return { items: ( Array.isArray( data ) ? data : [] ).map( feedSummary ).filter( ( item ) => item.url !== '' ).sort( ( a, b ) => a.url.localeCompare( b.url ) ).slice( 0, FEEDS_LIMIT ) };
};

/**
* Prokliky a zobrazení po dnech (GetRankAndTrafficStats). Stejný den dvakrát se sečte.
*
* @returns {Object} { items: [{ date, clicks, impressions }] } od nejstaršího
*/
export const trafficDays = function ( /** @type {*} */ data )
{

	/** @type {Map<String, Object>} */
	const days = new Map();

	for ( const row of Array.isArray( data ) ? data : [] ) {

		/** @type {Object|null} */
		const date = bingDate( row?.Date );

		if ( date === null ) {
			continue;
		}

		/** @type {Object} */
		const day = days.get( date.date ) ?? { date: date.date, clicks: 0, impressions: 0 };

		day.clicks += countOf( row?.Clicks );
		day.impressions += countOf( row?.Impressions );
		days.set( date.date, day );
	}
	return { items: [ ...days.values() ].sort( ( a, b ) => a.date.localeCompare( b.date ) ) };
};

/** @type {Object<String, String>} údaje procházení → pole CrawlStats */
const CRAWL_FIELDS = Object.freeze( {
	crawled: 'CrawledPages',
	errors: 'CrawlErrors',
	inIndex: 'InIndex',
	inLinks: 'InLinks',
	code2xx: 'Code2xx',
	code301: 'Code301',
	code302: 'Code302',
	code4xx: 'Code4xx',
	code5xx: 'Code5xx',
	other: 'AllOtherCodes',
	blocked: 'BlockedByRobotsTxt',
	malware: 'ContainsMalware',
} );

/**
* Procházení po dnech (GetCrawlStats – posledních 6 měsíců). Stejný den dvakrát = poslední záznam.
*
* @returns {Object} { items: [{ date, crawled, errors, inIndex, … }] } od nejstaršího
*/
export const crawlDays = function ( /** @type {*} */ data )
{

	/** @type {Map<String, Object>} */
	const days = new Map();

	for ( const row of Array.isArray( data ) ? data : [] ) {

		/** @type {Object|null} */
		const date = bingDate( row?.Date );

		if ( date !== null ) {
			days.set( date.date, { date: date.date, ...Object.fromEntries( Object.entries( CRAWL_FIELDS ).map( ( [ name, field ] ) => [ name, countOf( row?.[ field ] ) ] ) ) } );
		}
	}
	return { items: [ ...days.values() ].sort( ( a, b ) => a.date.localeCompare( b.date ) ) };
};

/** @returns {Number|null} průměrná pozice (Bing dává 0 nebo -1, když ji nezná) */
const positionOf = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const position = numberOf( value );

	return position > 0 ? position : null;
};

/**
* Žebříčky z GetQueryStats / GetPageStats: řádky jsou po týdnech (Date = začátek týdne), pro každé období TOP_PERIODS se
* sečtou řádky, které začínají v posledních N dnech před nejnovějším řádkem. Pozice = průměr vážený zobrazeními (kliknutím
* u clickPosition), jen z řádků, které ji mají.
*
* @returns {Object} { N: { since, until, items: [{ key, clicks, impressions, position, clickPosition }] } }
*/
export const topLists = function ( /** @type {*} */ data )
{

	/** @type {Array.<Object>} */
	const rows = ( Array.isArray( data ) ? data : [] ).map( ( row ) => ( { key: shortText( row?.Query ), date: bingDate( row?.Date )?.date ?? null, clicks: countOf( row?.Clicks ), impressions: countOf( row?.Impressions ), position: positionOf( row?.AvgImpressionPosition ), clickPosition: positionOf( row?.AvgClickPosition ) } ) ).filter( ( row ) => row.key !== '' && row.date !== null );

	/** @type {String|null} */
	const until = rows.reduce( ( latest, row ) => latest === null || row.date > latest ? row.date : latest, null );

	return Object.fromEntries( TOP_PERIODS.map( ( days ) => {

		/** @type {String|null} */
		const since = until === null ? null : addDays( until, -( days - 1 ) );

		/** @type {Map<String, Object>} */
		const groups = new Map();

		for ( const row of rows ) {
			if ( row.date < since ) {
				continue;
			}

			/** @type {Object} */
			const group = groups.get( row.key ) ?? { key: row.key, clicks: 0, impressions: 0, positionSum: 0, positionWeight: 0, clickSum: 0, clickWeight: 0 };

			group.clicks += row.clicks;
			group.impressions += row.impressions;
			if ( row.position !== null && row.impressions > 0 ) {
				group.positionSum += row.position * row.impressions;
				group.positionWeight += row.impressions;
			}
			if ( row.clickPosition !== null && row.clicks > 0 ) {
				group.clickSum += row.clickPosition * row.clicks;
				group.clickWeight += row.clicks;
			}
			groups.set( row.key, group );
		}

		/** @type {Array.<Object>} */
		const items = [ ...groups.values() ]
			.sort( ( a, b ) => b.clicks - a.clicks || b.impressions - a.impressions || a.key.localeCompare( b.key ) )
			.slice( 0, TOP_LIMIT )
			.map( ( group ) => ( {
				key: group.key,
				clicks: group.clicks,
				impressions: group.impressions,
				position: group.positionWeight > 0 ? Math.round( group.positionSum / group.positionWeight * 10 ) / 10 : null,
				clickPosition: group.clickWeight > 0 ? Math.round( group.clickSum / group.clickWeight * 10 ) / 10 : null,
			} ) );

		return [ String( days ), { since, until, items } ];
	} ) );
};

/** @returns {Array.<String>} příznaky CrawlIssues jako názvy (CRAWL_ISSUES) */
export const issueNames = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const flags = countOf( value );

	return CRAWL_ISSUES.filter( ( name, index ) => ( flags & ( 1 << index ) ) !== 0 );
};

/**
* Adresy s chybami procházení (GetCrawlIssues) – nejvíc odkazovaných nahoře, nejvýš ISSUES_LIMIT.
*
* @returns {Object} { items: [{ url, httpCode, issues, inLinks }], total }
*/
export const crawlIssues = function ( /** @type {*} */ data )
{

	/** @type {Array.<Object>} */
	const items = ( Array.isArray( data ) ? data : [] )
		.map( ( row ) => ( { url: shortText( row?.Url ), httpCode: countOf( row?.HttpCode ), issues: issueNames( row?.Issues ), inLinks: countOf( row?.InLinks ) } ) )
		.filter( ( item ) => item.url !== '' )
		.sort( ( a, b ) => b.inLinks - a.inLinks || a.url.localeCompare( b.url ) );

	return { items: items.slice( 0, ISSUES_LIMIT ), total: items.length };
};

/** @returns {Object} stav adresy v indexu (GetUrlInfo) */
export const urlInfoSummary = function ( /** @type {*} */ info, /** @type {String} */ url )
{
	return {
		url,
		found: true,
		httpStatus: countOf( info?.HttpStatus ) || null,
		discovered: timeOf( info?.DiscoveryDate ),
		lastCrawled: timeOf( info?.LastCrawledDate ),
		documentSize: countOf( info?.DocumentSize ),
		anchorCount: countOf( info?.AnchorCount ),
		isPage: info?.IsPage === true,
		childUrls: countOf( info?.TotalChildUrlCount ),
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odpověď GET

/** @returns {Object} chyba části z výjimky (SectionError i neznámá) */
const errorOf = function ( /** @type {*} */ error )
{
	return error instanceof SectionError ? { code: error.code, message: error.message, ...error.details } : { code: DASHBOARD_ERRORS.SERVER_ERROR, message: shortText( error?.message ?? error ) };
};

/**
* Celá odpověď GET pro stránku Analytická data a nástroj Bing Webmaster Tools.
*
* @returns {Promise<Object>}
*/
export const buildBingReport = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time = now() )
{

	/** @type {Object} */
	const inspected = inspectApiKey( env?.[ KEY_SECRET ] );

	/** @type {Object} */
	const report = {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		target: { site: claims.site },
		settings: { key: inspected.present },
	};

	if ( !inspected.present ) {
		report.bing = { error: { code: ERRORS.KEY_MISSING, message: inspected.message } };
		return report;
	}
	if ( inspected.problem !== null ) {
		report.settings.keyError = { code: ERRORS.KEY_INVALID, message: inspected.message, problem: inspected.problem };
		report.bing = { error: { code: ERRORS.KEY_INVALID, message: inspected.message } };
		return report;
	}

	/** @type {Object} */
	let sites;

	try {
		sites = await readSites( inspected.key );
	} catch ( error ) {

		/** @type {Object} */
		const failure = errorOf( error );

		if ( failure.code === ERRORS.KEY_INVALID ) {
			report.settings.keyError = { code: ERRORS.KEY_INVALID, message: `Bing klíč ${ KEY_SECRET } odmítl (${ failure.message }) – zkontrolujte ho v Bing Webmaster Tools → Settings → API Access.`, problem: null };
		}
		report.bing = { error: failure };
		return report;
	}
	if ( claims.site === '' ) {
		report.bing = { error: { code: ERRORS.NO_SITE, message: 'WordPress neposlal adresu webu (nástroj Bing Webmaster Tools, nebo adresa statického webu v nastavení exportu).' }, sites };
		return report;
	}

	/** @type {Object|undefined} */
	const entry = sites.items.find( ( item ) => item.url === claims.site );

	if ( !entry ) {
		report.bing = { error: { code: ERRORS.SITE_MISSING, message: `Web ${ claims.site } v účtu Bing Webmaster Tools není – přidejte ho (nástroj, nebo bing.com/webmasters).` }, sites, site: null };
		return report;
	}
	if ( !entry.verified ) {
		report.bing = { error: { code: ERRORS.SITE_UNVERIFIED, message: `Web ${ claims.site } je v účtu Bing Webmaster Tools, ale není ověřený.` }, sites, site: entry };
		return report;
	}

	/** @type {Object} */
	const params = { params: { siteUrl: entry.url } };

	const [ days, crawl, queries, pages, feeds, issues ] = await Promise.all( [
		section( async () => trafficDays( await bingApi( inspected.key, 'GetRankAndTrafficStats', params ) ) ),
		section( async () => crawlDays( await bingApi( inspected.key, 'GetCrawlStats', params ) ) ),
		bingApi( inspected.key, 'GetQueryStats', params ).then( ( data ) => ( { data } ), ( error ) => ( { error: errorOf( error ) } ) ),
		bingApi( inspected.key, 'GetPageStats', params ).then( ( data ) => ( { data } ), ( error ) => ( { error: errorOf( error ) } ) ),
		section( () => readFeeds( inspected.key, entry.url ) ),
		section( async () => crawlIssues( await bingApi( inspected.key, 'GetCrawlIssues', params ) ) ),
	] );

	/** @type {Object} */
	const queryLists = queries.error ? null : topLists( queries.data );

	/** @type {Object} */
	const pageLists = pages.error ? null : topLists( pages.data );

	/** @type {Object} */
	const top = Object.fromEntries( TOP_PERIODS.map( ( length ) => {

		/** @type {String} */
		const period = String( length );

		/** @type {Object|null} */
		const reference = queryLists?.[ period ] ?? pageLists?.[ period ] ?? null;

		return [ period, {
			since: reference?.since ?? null,
			until: reference?.until ?? null,
			queries: queries.error ? { error: queries.error } : { items: queryLists[ period ].items },
			pages: pages.error ? { error: pages.error } : { items: pageLists[ period ].items },
		} ];
	} ) );

	/** @type {Array.<Object>} */
	const dayItems = days.items ?? [];

	report.bing = {
		site: entry,
		sites,
		window: { since: dayItems[ 0 ]?.date ?? null, lastDate: dayItems.at( -1 )?.date ?? null },
		days,
		crawl,
		top,
		feeds,
		issues,
	};
	return report;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Akce (POST)

/**
* Údaj ACTION_CLAIM z tokenu WordPressu: { kind, url } – adresa musí patřit webu z tokenu (u přidání a ověření je to web sám).
*
* @returns {Object} { kind, url }
*/
export const actionOf = function ( /** @type {Object} */ payload, /** @type {String} */ site )
{

	/** @type {*} */
	const action = payload?.[ ACTION_CLAIM ];

	if ( !action || typeof action !== 'object' || Array.isArray( action ) || !Object.values( ACTIONS ).includes( action.kind ) || typeof action.url !== 'string' ) {
		throw new HttpError( 400, ERRORS.NO_ACTION, `Token WordPressu neříká, co udělat (údaj ${ ACTION_CLAIM }).` );
	}
	if ( site === '' ) {
		throw new HttpError( 400, ERRORS.NO_SITE, 'Token WordPressu nemá adresu webu.' );
	}
	if ( action.kind === ACTIONS.ADD_SITE || action.kind === ACTIONS.VERIFY_SITE ? normalizeSite( action.url ) !== site : !isUrlInSite( action.url, site ) ) {
		throw new HttpError( 400, ERRORS.NO_ACTION, `Adresa ${ shortText( action.url ) } nepatří webu ${ site }.` );
	}
	if ( !Number.isInteger( payload.iat ) || !Number.isInteger( payload.exp ) || payload.exp - payload.iat > ACTION_TOKEN_MAX_TTL ) {
		throw new HttpError( 401, DASHBOARD_ERRORS.INVALID_TOKEN, 'Token WordPressu pro akci má příliš dlouhou platnost.' );
	}
	return { kind: action.kind, url: action.kind === ACTIONS.ADD_SITE || action.kind === ACTIONS.VERIFY_SITE ? site : action.url };
};

/**
* Provede akci z tokenu. Chyba Bingu = HttpError 502 (klíč 500) s kódem chyby (modul nástroje ukáže text podle kódu).
*
* @returns {Promise<Object>}
*/
export const applyAction = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Object} */ action )
{

	/** @type {Object} */
	const inspected = inspectApiKey( env?.[ KEY_SECRET ] );

	if ( !inspected.present || inspected.problem !== null ) {
		throw new HttpError( 500, inspected.present ? ERRORS.KEY_INVALID : ERRORS.KEY_MISSING, inspected.message );
	}

	/** @type {Object} */
	const result = { version: RESPONSE_VERSION, action: { kind: action.kind, url: action.url } };

	try {
		switch ( action.kind ) {
			case ACTIONS.ADD_SITE:
				await bingApi( inspected.key, 'AddSite', { body: { siteUrl: claims.site } } );
				result.sites = await section( () => readSites( inspected.key ) );
				break;
			case ACTIONS.VERIFY_SITE:
				result.verified = ( await bingApi( inspected.key, 'VerifySite', { body: { siteUrl: claims.site } } ) ) === true;
				result.sites = await section( () => readSites( inspected.key ) );
				break;
			case ACTIONS.SUBMIT_FEED:
			case ACTIONS.REMOVE_FEED:
				await bingApi( inspected.key, action.kind === ACTIONS.SUBMIT_FEED ? 'SubmitFeed' : 'RemoveFeed', { body: { siteUrl: claims.site, feedUrl: action.url } } );
				result.feeds = await section( () => readFeeds( inspected.key, claims.site ) );
				break;
			default: // ACTIONS.URL_INFO
				try {
					result.urlInfo = urlInfoSummary( await bingApi( inspected.key, 'GetUrlInfo', { params: { siteUrl: claims.site, url: action.url } } ), action.url );
				} catch ( error ) {
					if ( !( error instanceof SectionError ) || error.details?.bingCode !== API_NOT_FOUND ) {
						throw error;
					}
					result.urlInfo = { url: action.url, found: false }; // Bing adresu nezná (ještě ji neprocházel)
				}
		}
		return result;
	} catch ( error ) {
		if ( error instanceof SectionError ) {
			throw new HttpError( error.code === ERRORS.KEY_INVALID ? 500 : 502, error.code, error.message );
		}
		throw error;
	}
};

/**
* Pages Function pro /api/dashboard/bing-webmaster (functions/api/dashboard/bing-webmaster.js): předběžný dotaz CORS,
* GET (přehled, token pro nástěnku) a POST (akce, token ACTION_TOKEN_SCOPE). CORS pro všechny – bez cookies.
*
* @returns {Promise<Response>}
*/
export const handleBingWebmasterRequest = async function ( /** @type {EventContext} */ context )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'GET, POST',
					'Access-Control-Allow-Headers': 'Authorization',
					'Access-Control-Max-Age': '600',
				},
			} );
		}
		if ( request.method !== 'GET' && request.method !== 'POST' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = now();

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, request.method === 'GET' ? TOKEN_SCOPE : ACTION_TOKEN_SCOPE );

		/** @type {Object} */
		const claims = { ...wordpressClaims( payload ), site: siteOf( payload ) };

		if ( request.method === 'GET' ) {
			return json( await buildBingReport( context.env, claims, time ) );
		}
		return json( await applyAction( context.env, claims, actionOf( payload, claims.site ) ) );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
