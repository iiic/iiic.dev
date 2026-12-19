/**
* [2026-12-19] Google Search Console pro WordPress (šablona domdocument-template): část „Vyhledávání Google“ na stránce
* Analytická data (admin-pages/analyticka-data.php, js/modules/admin-analytics.mjs) a nástroj Nástroje → Google Search
* Console (admin-tools/google-search-console.php, js/modules/admin-tool-search-console.mjs). Trasa
* /api/dashboard/search-console je functions/api/dashboard/search-console.js, logika je tady (kvůli testům
* v .site-checks/dashboard-search-console.test.mjs).
*
*   GET   přehled vlastnosti (token WordPressu pro nástěnku, scope TOKEN_SCOPE z functions/_lib/dashboard.js – stejný jako
*         u ostatních zdrojů stránky Analytická data, načítá ho js/modules/analytics-data.mjs),
*   POST  jedna akce (token se scope ACTION_TOKEN_SCOPE, nejvýš ACTION_TOKEN_MAX_TTL): CO udělat, říká jen token – údaj
*         action = { kind, url, language? }; tělo požadavku se nečte (stejně jako změny v functions/_lib/zone-settings.js).
*         Druhy (ACTIONS): odeslat sitemapu, odebrat sitemapu, zkontrolovat adresu (URL Inspection).
*
* Proč přes Pages Function: WordPress (PHP) během požadavku nic nestahuje (pravidlo 17) a klíč servisního účtu Google
* nesmí být ve stránce ani v databázi WordPressu (ta jde do gitu). Zná ho jen Cloudflare – tajná proměnná KEY_SECRET
* (celý soubor JSON klíče servisního účtu, nebo ten soubor v base64). Funkce z něj podepíše JWT (RS256, WebCrypto)
* a vymění ho za přístupový token OAuth 2.0 (TOKEN_URL, grant jwt-bearer), který si instance pamatuje do vypršení.
* Servisní účet musí být v Search Console uživatelem vlastnosti (Nastavení → Uživatelé a oprávnění): na čtení stačí
* „Omezené“, odeslání a odebrání sitemapy chce „Úplné“. Bez toho API vrací 403 (PROPERTY_ACCESS).
*
* Vlastnost posílá WordPress v tokenu (údaj PROPERTY_CLAIM): „sc-domain:example.cz“ (doménová vlastnost), nebo adresa
* s lomítkem na konci (vlastnost s předponou adresy). Bez ní nic (NO_PROPERTY).
*
* Odpověď GET (JSON, CORS pro všechny – bez cookies, bez platného tokenu nic nevydá):
*   settings       { key: je KEY_SECRET, serviceAccount: e-mail servisního účtu (není tajný – patří do Search Console),
*                    projectId, keyError? }
*   searchConsole  { property, sites, window, days, top, sitemaps } nebo { error }:
*     property   { siteUrl, permissionLevel } vlastnosti z tokenu (siteOwner, siteFullUser, siteRestrictedUser…)
*     sites      { items: [{ siteUrl, permissionLevel }] } – všechny vlastnosti, ke kterým má servisní účet přístup
*     window     { since, until, days, timeZone, lastDate, firstIncompleteDate } – dny podle tichomořského času (Search
*                Console počítá dny v America/Los_Angeles), lastDate = poslední den s údaji, od firstIncompleteDate údaje
*                ještě přibývají (dataState: all – jako „čerstvé údaje“ v Search Console)
*     days       { items: [{ date, clicks, impressions, ctr, position }] } – od nejstaršího, dny bez údajů do lastDate = 0
*     top        { 7|30|90|365: { since, until, queries, pages, countries, devices, appearance } } – nejčastější hodnoty za
*                posledních N dní: { items: [{ key, clicks, impressions, ctr, position }] } (u zemí navíc country = kód
*                ISO 3166-1 alpha-2, Search Console vrací alpha-3)
*     sitemaps   { items: [{ path, type, isPending, isSitemapsIndex, lastSubmitted, lastDownloaded, warnings, errors,
*                contents: [{ type, submitted }] }] }
* Část, která selže, má místo dat { error: { code, message, status? } } – ostatní části se vrátí i tak. Analytické části
* (window, days, top) si instance pamatuje CACHE_SECONDS, vlastnosti a sitemapy ne (po akci POST jsou hned nové).
*
* Odpověď POST: { version, action: { kind, url }, sitemaps? (po odeslání a odebrání), inspection? (kontrola adresy) };
* chyba = { error: kód, message } s HTTP stavem (HttpError).
*
* Kolik dotazů: token (jen poprvé za hodinu), vlastnosti, sitemapy, dny a TOP_PERIODS × DIMENSIONS žebříčků = nejvýš 25
* podpožadavků (bezplatný tarif Workers dovolí 50). Dotazy na Search Analytics běží nejvýš po QUERY_CONCURRENCY.
*
* API (ověřeno 19. 12. 2026): developers.google.com/webmaster-tools/v1/searchanalytics/query, …/v1/sites/list,
* …/v1/sitemaps, …/v1/urlInspection.index/inspect, developers.google.com/identity/protocols/oauth2/service-account.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Google Search Console“.
*/

import { ERRORS, HttpError, SectionError, TOKEN_SCOPE, isoTime, json, numberOf, section, shortText, stringOf, verifySignedToken, wordpressClaims } from './dashboard.js';
import { toBase64Url } from './webauthn.js';

/** @type {Number} verze tvaru odpovědi (\VARS\ANALYTICS::SEARCH_CONSOLE_RESPONSE_VERSION ve WordPressu – jiná se do historie nepřidá) */
export const RESPONSE_VERSION = 1;

/** @type {String} tajná proměnná projektu Pages: JSON klíče servisního účtu Google (\VARS\SEARCH_CONSOLE::KEY_SECRET) */
export const KEY_SECRET = 'GOOGLE_SEARCH_CONSOLE_KEY';

/** @type {String} scope tokenu WordPressu pro akce (\VARS\SEARCH_CONSOLE::TOKEN_SCOPE) – token pro nástěnku akci neprovede a naopak */
export const ACTION_TOKEN_SCOPE = 'ddt-search-console';

/** @type {Number} s – nejdelší platnost tokenu pro akci (WordPress dává \VARS\SEARCH_CONSOLE::TOKEN_TTL) */
export const ACTION_TOKEN_MAX_TTL = 120;

/** @type {String} údaj tokenu WordPressu s vlastností Search Console (\VARS\SEARCH_CONSOLE::PROPERTY_CLAIM) */
export const PROPERTY_CLAIM = 'searchConsole';

/** @type {String} údaj tokenu pro akci (\VARS\SEARCH_CONSOLE::ACTION_CLAIM) */
export const ACTION_CLAIM = 'action';

/** @type {Object<String, String>} druhy akcí (\VARS\SEARCH_CONSOLE::ACTION_…) */
export const ACTIONS = Object.freeze( {
	SUBMIT_SITEMAP: 'submit-sitemap', // PUT …/sitemaps/{adresa} – Search Console si sitemapu stáhne znovu (oprávnění Úplné)
	DELETE_SITEMAP: 'delete-sitemap', // DELETE …/sitemaps/{adresa} – jen ze seznamu v Search Console, soubor na webu zůstane
	INSPECT: 'inspect', // URL Inspection – stav adresy v indexu Google (kvóta 2 000 kontrol denně na vlastnost)
} );

/** @type {String} OAuth 2.0 – výměna podepsaného JWT za přístupový token (jinou adresu z klíče funkce nepřijme) */
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** @type {String} Search Console API (webmasters v3): vlastnosti, sitemapy, Search Analytics */
export const API_BASE = 'https://www.googleapis.com/webmasters/v3';

/** @type {String} URL Inspection API */
export const INSPECTION_URL = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';

/** @type {Object<String, String>} rozsahy OAuth: čtení, a pro sitemapy zápis */
export const SCOPES = Object.freeze( {
	READ: 'https://www.googleapis.com/auth/webmasters.readonly',
	WRITE: 'https://www.googleapis.com/auth/webmasters',
} );

/** @type {String} časové pásmo dnů v Search Console */
export const TIME_ZONE = 'America/Los_Angeles';

/** @type {Number} dní po dnech, výchozí (WordPress drží historii \VARS\ANALYTICS::HISTORY_DAYS) */
export const DEFAULT_DAYS = 400;

/** @type {Number} dní nejvýš (Search Console drží 16 měsíců) */
export const MAX_DAYS = 490;

/** @type {Number[]} období žebříčků (dní) – stejná jako výběr období na stránce Analytická data (bez „vše uložené“) */
export const TOP_PERIODS = Object.freeze( [ 7, 30, 90, 365 ] );

/** @type {Object<String, Object>} žebříčky: klíč v odpovědi → dimenze Search Analytics a počet řádků */
export const DIMENSIONS = Object.freeze( {
	queries: { dimension: 'query', limit: 50 },
	pages: { dimension: 'page', limit: 50 },
	countries: { dimension: 'country', limit: 30 },
	devices: { dimension: 'device', limit: 5 },
	appearance: { dimension: 'searchAppearance', limit: 20 },
} );

/** @type {Number} s – jak dlouho si instance pamatuje analytické části (Search Console údaje přepočítává jednou za pár hodin) */
export const CACHE_SECONDS = 900;

/** @type {Number} dotazů Search Analytics najednou (krátkodobá kvóta „load“ u velkých vlastností) */
const QUERY_CONCURRENCY = 4;

/** @type {Number} s – platnost podepsaného JWT pro výměnu (Google přijme nejvýš hodinu) */
const ASSERTION_TTL = 3600;

/** @type {Number} s – přístupový token se přestane používat tolik před vypršením */
const ACCESS_TOKEN_MARGIN = 120;

/** @type {Number} ms */
const REQUEST_TIMEOUT = 15000;

/** @type {Number} znaků adresy v akci */
const URL_MAX_LENGTH = 2048;

/** @type {RegExp} vlastnost: doménová (sc-domain: + doména malými písmeny, i punycode), nebo http(s) adresa s lomítkem na konci */
const PROPERTY_PATTERN = /^(?:sc-domain:(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}|https?:\/\/[^\s/?#]{1,253}\/(?:[^\s?#]{0,500}\/)?)$/;

/** @type {RegExp} e-mail servisního účtu (…@….iam.gserviceaccount.com, ale i starší …@developer.gserviceaccount.com) */
const EMAIL_PATTERN = /^[^\s@]{1,200}@[a-z0-9.-]{1,200}$/i;

/**
* [2026-12-19] Označení soukromého klíče v PEM (private_key v souboru klíče servisního účtu). Hranice se skládají
* (pemBoundary()), protože celé hranice BEGIN a END s pomlčkami v kódu hlásí gitleaks jako uniklý soukromý klíč
* (výchozí pravidlo private-key, workflow .github/workflows/secret-scan.yml) – tady i v testech.
* @type {String}
*/
export const PEM_LABEL = 'PRIVATE KEY';

/** @returns {String} hranice PEM soukromého klíče: kind = 'BEGIN' nebo 'END' */
export const pemBoundary = ( /** @type {String} */ kind ) => `-----${ kind } ${ PEM_LABEL }-----`;

/** @type {RegExp} soukromý klíč v PEM (PKCS #8) – hranice s obsahem mezi nimi */
const PEM_PATTERN = new RegExp( `${ pemBoundary( 'BEGIN' ) }[\\s\\S]+${ pemBoundary( 'END' ) }` );

/** @type {RegExp} jazyk výsledku kontroly adresy (languageCode, BCP-47) */
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

/**
* @type {Map<String, String>} kódy zemí: Search Console vrací ISO 3166-1 alpha-3 malými písmeny (Intl.DisplayNames
* ve WordPressu chce alpha-2). Neznámá země je „zzz“ – zůstane bez country.
*/
const COUNTRY_CODES = new Map( ( 'afg af ala ax alb al dza dz asm as and ad ago ao aia ai ata aq atg ag arg ar arm am abw aw aus au aut at aze az bhs bs bhr bh bgd bd brb bb blr by bel be blz bz ben bj bmu bm btn bt bol bo bes bq bih ba bwa bw bvt bv bra br iot io brn bn bgr bg bfa bf bdi bi cpv cv khm kh cmr cm can ca cym ky caf cf tcd td chl cl chn cn cxr cx cck cc col co com km cog cg cod cd cok ck cri cr civ ci hrv hr cub cu cuw cw cyp cy cze cz dnk dk dji dj dma dm dom do ecu ec egy eg slv sv gnq gq eri er est ee swz sz eth et flk fk fro fo fji fj fin fi fra fr guf gf pyf pf atf tf gab ga gmb gm geo ge deu de gha gh gib gi grc gr grl gl grd gd glp gp gum gu gtm gt ggy gg gin gn gnb gw guy gy hti ht hmd hm vat va hnd hn hkg hk hun hu isl is ind in idn id irn ir irq iq irl ie imn im isr il ita it jam jm jpn jp jey je jor jo kaz kz ken ke kir ki prk kp kor kr kwt kw kgz kg lao la lva lv lbn lb lso ls lbr lr lby ly lie li ltu lt lux lu mac mo mdg mg mwi mw mys my mdv mv mli ml mlt mt mhl mh mtq mq mrt mr mus mu myt yt mex mx fsm fm mda md mco mc mng mn mne me msr ms mar ma moz mz mmr mm nam na nru nr npl np nld nl ncl nc nzl nz nic ni ner ne nga ng niu nu nfk nf mkd mk mnp mp nor no omn om pak pk plw pw pse ps pan pa png pg pry py per pe phl ph pcn pn pol pl prt pt pri pr qat qa reu re rou ro rus ru rwa rw blm bl shn sh kna kn lca lc maf mf spm pm vct vc wsm ws smr sm stp st sau sa sen sn srb rs syc sc sle sl sgp sg sxm sx svk sk svn si slb sb som so zaf za sgs gs ssd ss esp es lka lk sdn sd sur sr sjm sj swe se che ch syr sy twn tw tjk tj tza tz tha th tls tl tgo tg tkl tk ton to tto tt tun tn tur tr tkm tm tca tc tuv tv uga ug ukr ua are ae gbr gb usa us umi um ury uy uzb uz vut vu ven ve vnm vn vgb vg vir vi wlf wf esh eh yem ye zmb zm zwe zw xkx xk' ).split( ' ' ).reduce( ( pairs, code, index, codes ) => index % 2 ? pairs : [ ...pairs, [ code, codes[ index + 1 ] ] ], [] ) );

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Vlastnost, adresy a dny

/** @returns {String} vlastnost z tokenu WordPressu ('' = WordPress ji neposlal), neplatná = token se odmítne */
export const propertyOf = function ( /** @type {Object} */ payload )
{

	/** @type {String} */
	const property = stringOf( payload?.[ PROPERTY_CLAIM ] );

	if ( property !== '' && !PROPERTY_PATTERN.test( property ) ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, `Token WordPressu má neplatnou vlastnost Search Console (údaj ${ PROPERTY_CLAIM }).` );
	}
	return property;
};

/** @returns {Boolean} adresa patří vlastnosti (doménová: doména nebo její subdoména, http i https; s předponou: začíná jí) */
export const isUrlInProperty = function ( /** @type {String} */ address, /** @type {String} */ property )
{

	/** @type {URL} */
	let url;

	try {
		url = new URL( address );
	} catch {
		return false;
	}
	if ( ( url.protocol !== 'https:' && url.protocol !== 'http:' ) || url.username !== '' || url.password !== '' || address.length > URL_MAX_LENGTH ) {
		return false;
	}
	if ( property.startsWith( 'sc-domain:' ) ) {

		/** @type {String} */
		const domain = property.slice( 'sc-domain:'.length );

		return url.hostname === domain || url.hostname.endsWith( '.' + domain );
	}
	return url.href.startsWith( property );
};

/** @returns {String} RRRR-MM-DD dne v tichomořském čase (dny Search Console) */
export const pacificDate = function ( /** @type {Number} */ time )
{

	/** @type {Object<String, String>} */
	const parts = Object.fromEntries( new Intl.DateTimeFormat( 'en-US', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' } ).formatToParts( new Date( time * 1000 ) ).map( ( part ) => [ part.type, part.value ] ) );

	return `${ parts.year }-${ parts.month }-${ parts.day }`;
};

/** @returns {String} RRRR-MM-DD posunuté o days dní */
export const addDays = function ( /** @type {String} */ date, /** @type {Number} */ days )
{
	return isoTime( Date.parse( date + 'T00:00:00Z' ) / 1000 + days * 86400 ).slice( 0, 10 );
};

/** @returns {Object} { since, until, days, timeZone } – posledních days dní podle tichomořského času včetně dneška */
export const searchWindow = function ( /** @type {Number} */ time, /** @type {Number} */ days = DEFAULT_DAYS )
{

	/** @type {String} */
	const until = pacificDate( time );

	return { since: addDays( until, -( days - 1 ) ), until, days, timeZone: TIME_ZONE };
};

/** @returns {Number} dní z parametru ?days= (1 až MAX_DAYS, jinak DEFAULT_DAYS) */
export const daysOf = function ( /** @type {URL|undefined} */ url )
{

	/** @type {Number} */
	const days = Number( url?.searchParams.get( 'days' ) ?? '' );

	return Number.isInteger( days ) && days >= 1 && days <= MAX_DAYS ? days : DEFAULT_DAYS;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Klíč servisního účtu a přístupový token

/**
* Klíč servisního účtu z tajné proměnné: JSON (jak ho stáhne Google Cloud), nebo ten JSON v base64.
*
* @returns {Object|null} { email, privateKey (PEM PKCS#8), keyId, projectId }; null = proměnná chybí; SectionError
*   GOOGLE_KEY_INVALID = proměnná není klíč servisního účtu
*/
export const parseServiceAccountKey = function ( /** @type {*} */ value )
{

	/** @type {String} */
	let text = String( value ?? '' ).trim();

	if ( text === '' ) {
		return null;
	}
	if ( !text.startsWith( '{' ) ) {
		try {
			text = new TextDecoder( 'utf-8', { fatal: true } ).decode( Uint8Array.from( atob( text.replace( /\s+/g, '' ) ), ( character ) => character.charCodeAt( 0 ) ) ).trim();
		} catch {
			text = '';
		}
	}

	/** @type {*} */
	let key = null;

	try {
		key = JSON.parse( text );
	} catch {
		key = null;
	}
	if ( !key || typeof key !== 'object' || key.type !== 'service_account' ) {
		throw new SectionError( ERRORS.GOOGLE_KEY_INVALID, `${ KEY_SECRET } není klíč servisního účtu Google (soubor JSON s "type": "service_account" – Google Cloud → IAM → Servisní účty → Klíče → Přidat klíč → JSON).` );
	}
	if ( !EMAIL_PATTERN.test( stringOf( key.client_email ) ) || !PEM_PATTERN.test( stringOf( key.private_key ) ) ) {
		throw new SectionError( ERRORS.GOOGLE_KEY_INVALID, `${ KEY_SECRET } nemá client_email nebo private_key (PEM PKCS#8) – vložte celý soubor JSON klíče beze změny.` );
	}
	if ( key.token_uri !== undefined && key.token_uri !== TOKEN_URL ) { // podepsaný JWT jinam neposílat
		throw new SectionError( ERRORS.GOOGLE_KEY_INVALID, `${ KEY_SECRET } má token_uri ${ shortText( key.token_uri ) } – funkce přijme jen ${ TOKEN_URL }.` );
	}
	return { email: key.client_email, privateKey: key.private_key, keyId: stringOf( key.private_key_id ), projectId: stringOf( key.project_id ) };
};

/** @returns {Promise<CryptoKey>} soukromý klíč RSA pro RS256 z PEM PKCS#8 */
const importPrivateKey = async function ( /** @type {String} */ pem )
{
	try {

		/** @type {String} */
		const base64 = pem.replaceAll( pemBoundary( 'BEGIN' ), '' ).replaceAll( pemBoundary( 'END' ), '' ).replace( /\\n|\s+/g, '' );

		return await crypto.subtle.importKey( 'pkcs8', Uint8Array.from( atob( base64 ), ( character ) => character.charCodeAt( 0 ) ), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [ 'sign' ] );
	} catch ( error ) {
		throw new SectionError( ERRORS.GOOGLE_KEY_INVALID, `Soukromý klíč v ${ KEY_SECRET } nejde načíst (${ shortText( error?.message ?? error ) }) – vložte celý soubor JSON klíče beze změny.` );
	}
};

/** @returns {Promise<String>} podepsaný JWT (RS256) pro výměnu za přístupový token */
export const signAssertion = async function ( /** @type {Object} */ key, /** @type {String} */ scope, /** @type {Number} */ time )
{

	/** @type {Function} */
	const encode = ( /** @type {Object} */ object ) => toBase64Url( textEncoder.encode( JSON.stringify( object ) ) );

	/** @type {String} */
	const input = encode( { alg: 'RS256', typ: 'JWT', ...( key.keyId ? { kid: key.keyId } : {} ) } ) + '.' + encode( { iss: key.email, scope, aud: TOKEN_URL, iat: time, exp: time + ASSERTION_TTL } );

	return input + '.' + toBase64Url( new Uint8Array( await crypto.subtle.sign( { name: 'RSASSA-PKCS1-v1_5' }, await importPrivateKey( key.privateKey ), textEncoder.encode( input ) ) ) );
};

/** @type {Map<String, Object>} e-mail | ID klíče | rozsah → { token, expires } */
const accessTokenCache = new Map();

/** @returns {Promise<Response>} fetch s časovým limitem (vyprší = SectionError TIMEOUT) */
const request = async function ( /** @type {String} */ url, /** @type {Object} */ options, /** @type {String} */ errorCode )
{
	try {
		return await fetch( url, { ...options, signal: AbortSignal.timeout( REQUEST_TIMEOUT ) } );
	} catch ( error ) {
		if ( error?.name === 'TimeoutError' ) {
			throw new SectionError( ERRORS.TIMEOUT, `Google neodpověděl do ${ REQUEST_TIMEOUT / 1000 } s.` );
		}
		throw new SectionError( errorCode, shortText( error?.message ?? error ) );
	}
};

/** @returns {Promise<*>} tělo odpovědi jako JSON, null = prázdné nebo jiné */
const responseJson = async function ( /** @type {Response} */ response )
{
	try {

		/** @type {String} */
		const body = await response.text();

		return body.trim() === '' ? null : JSON.parse( body );
	} catch {
		return null;
	}
};

/**
* Přístupový token OAuth 2.0 servisního účtu pro rozsah scope (instance si ho pamatuje do ACCESS_TOKEN_MARGIN před vypršením).
*
* @returns {Promise<String>}
*/
export const accessToken = async function ( /** @type {Object} */ key, /** @type {String} */ scope, /** @type {Number} */ time = now() )
{

	/** @type {String} */
	const cacheKey = `${ key.email }|${ key.keyId }|${ scope }`;

	/** @type {Object|undefined} */
	const cached = accessTokenCache.get( cacheKey );

	if ( cached && cached.expires > time ) {
		return cached.token;
	}

	/** @type {Response} */
	const response = await request( TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams( { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signAssertion( key, scope, time ) } ).toString(),
	}, ERRORS.GOOGLE_AUTH );

	/** @type {*} */
	const data = await responseJson( response );

	if ( !response.ok || typeof data?.access_token !== 'string' ) {
		throw new SectionError( ERRORS.GOOGLE_AUTH, shortText( [ data?.error, data?.error_description ].filter( Boolean ).join( ': ' ) || `HTTP ${ response.status }` ), { status: response.status } );
	}
	accessTokenCache.set( cacheKey, { token: data.access_token, expires: time + Math.max( 60, numberOf( data.expires_in ) || ASSERTION_TTL ) - ACCESS_TOKEN_MARGIN } );
	return data.access_token;
};

/**
* Dotaz na API Google s přístupovým tokenem. Chyba = SectionError: 403 bez přístupu k vlastnosti PROPERTY_ACCESS,
* vypnuté API v projektu Google Cloud GOOGLE_API_DISABLED, jinak GOOGLE_API s textem od Googlu.
*
* @returns {Promise<*>} odpověď JSON (null = prázdná, např. po PUT a DELETE sitemapy)
*/
export const googleApi = async function ( /** @type {String} */ token, /** @type {String} */ url, /** @type {Object} */ options = {} )
{

	/** @type {Response} */
	const response = await request( url, {
		method: options.method ?? 'GET',
		headers: { Authorization: `Bearer ${ token }`, Accept: 'application/json', ...( options.body !== undefined ? { 'Content-Type': 'application/json' } : {} ) },
		...( options.body !== undefined ? { body: JSON.stringify( options.body ) } : {} ),
	}, ERRORS.GOOGLE_API );

	/** @type {*} */
	const data = await responseJson( response );

	if ( response.ok ) {
		return data;
	}

	/** @type {String} */
	const message = shortText( data?.error?.message || data?.error_description || `HTTP ${ response.status }` );

	/** @type {Boolean} */
	const disabled = ( Array.isArray( data?.error?.details ) && data.error.details.some( ( detail ) => detail?.reason === 'SERVICE_DISABLED' ) ) || /has not been used in project|it is disabled/i.test( message );

	if ( disabled ) {
		throw new SectionError( ERRORS.GOOGLE_API_DISABLED, message, { status: response.status } );
	}
	throw new SectionError( response.status === 403 ? ERRORS.PROPERTY_ACCESS : ERRORS.GOOGLE_API, message, { status: response.status } );
};

/** @returns {String} adresa vlastnosti v API (siteUrl v cestě, i sc-domain: zakódované) */
const siteBase = function ( /** @type {String} */ property )
{
	return `${ API_BASE }/sites/${ encodeURIComponent( property ) }`;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Části odpovědi

/** @returns {Object} řádek Search Analytics { key?, clicks, impressions, ctr, position } */
const rowOf = function ( /** @type {*} */ row, /** @type {Boolean} */ withKey = true )
{
	return {
		...( withKey ? { key: shortText( Array.isArray( row?.keys ) ? row.keys[ 0 ] : '' ) } : {} ),
		clicks: numberOf( row?.clicks ),
		impressions: numberOf( row?.impressions ),
		ctr: numberOf( row?.ctr ),
		position: numberOf( row?.position ),
	};
};

/** @returns {Promise<*>} odpověď Search Analytics (dotaz za vlastnost, výsledky na webu, čerstvé údaje) */
const searchAnalytics = function ( /** @type {String} */ token, /** @type {String} */ property, /** @type {Object} */ body )
{
	return googleApi( token, `${ siteBase( property ) }/searchAnalytics/query`, { method: 'POST', body: { type: 'web', dataState: 'all', ...body } } );
};

/** @returns {String|null} první neúplný den z metadata odpovědi (API ho píše jako first_incomplete_date i firstIncompleteDate) */
const firstIncompleteOf = function ( /** @type {*} */ data )
{

	/** @type {String} */
	const value = stringOf( data?.metadata?.first_incomplete_date ?? data?.metadata?.firstIncompleteDate ).slice( 0, 10 );

	return /^\d{4}-\d{2}-\d{2}$/.test( value ) ? value : null;
};

/**
* Dny podle dotazu s dimenzí date → { items } od nejstaršího a poslední den s údaji. Dny bez řádku do posledního dne s údaji
* jsou 0 (Search Console den bez zobrazení vynechá), za ním nic (údaje ještě nejsou).
*
* @returns {Object} { lastDate, firstIncompleteDate, items }
*/
export const dailyRows = function ( /** @type {*} */ data, /** @type {Object} */ window )
{

	/** @type {Map<String, Object>} */
	const byDate = new Map();

	for ( const row of Array.isArray( data?.rows ) ? data.rows : [] ) {

		/** @type {String} */
		const date = stringOf( row?.keys?.[ 0 ] );

		if ( /^\d{4}-\d{2}-\d{2}$/.test( date ) && date >= window.since && date <= window.until ) {
			byDate.set( date, { date, ...rowOf( row, false ) } );
		}
	}

	/** @type {String|null} */
	const lastDate = byDate.size ? [ ...byDate.keys() ].sort().at( -1 ) : null;

	/** @type {Object[]} */
	const items = [];

	for ( let date = window.since; lastDate !== null && date <= lastDate; date = addDays( date, 1 ) ) {
		items.push( byDate.get( date ) ?? { date, clicks: 0, impressions: 0, ctr: 0, position: 0 } );
	}
	return { lastDate, firstIncompleteDate: firstIncompleteOf( data ), items };
};

/** @returns {Object} vlastnost ze seznamu vlastností */
const siteSummary = function ( /** @type {*} */ entry )
{
	return { siteUrl: shortText( entry?.siteUrl ), permissionLevel: shortText( entry?.permissionLevel ) };
};

/** @returns {Object} sitemapa zkrácená na to, co nástroj ukazuje */
export const sitemapSummary = function ( /** @type {*} */ sitemap )
{
	return {
		path: shortText( sitemap?.path ),
		type: shortText( sitemap?.type ) || null,
		isPending: sitemap?.isPending === true,
		isSitemapsIndex: sitemap?.isSitemapsIndex === true,
		lastSubmitted: stringOf( sitemap?.lastSubmitted ) || null,
		lastDownloaded: stringOf( sitemap?.lastDownloaded ) || null,
		warnings: numberOf( sitemap?.warnings ),
		errors: numberOf( sitemap?.errors ),
		contents: ( Array.isArray( sitemap?.contents ) ? sitemap.contents : [] ).map( ( content ) => ( { type: shortText( content?.type ), submitted: numberOf( content?.submitted ) } ) ),
	};
};

/** @returns {Promise<Object>} { items } sitemap vlastnosti */
const readSitemaps = async function ( /** @type {String} */ token, /** @type {String} */ property )
{

	/** @type {*} */
	const data = await googleApi( token, `${ siteBase( property ) }/sitemaps` );

	return { items: ( Array.isArray( data?.sitemap ) ? data.sitemap : [] ).map( sitemapSummary ).filter( ( item ) => item.path !== '' ) };
};

/** @returns {Promise<Array>} výsledky callbacků nad položkami, nejvýš limit najednou (v pořadí položek) */
const mapLimit = async function ( /** @type {Array} */ items, /** @type {Number} */ limit, /** @type {Function} */ callback )
{

	/** @type {Array} */
	const results = new Array( items.length );

	/** @type {Number} */
	let next = 0;

	await Promise.all( Array.from( { length: Math.min( limit, items.length ) }, async () => {
		while ( next < items.length ) {

			/** @type {Number} */
			const index = next++;

			results[ index ] = await callback( items[ index ] );
		}
	} ) );
	return results;
};

/** @returns {Object} žebříček s kódem země ISO 3166-1 alpha-2 u zemí */
const topItems = function ( /** @type {*} */ data, /** @type {String} */ part )
{
	return ( Array.isArray( data?.rows ) ? data.rows : [] ).map( ( row ) => {

		/** @type {Object} */
		const item = rowOf( row );

		return part === 'countries' ? { ...item, country: COUNTRY_CODES.get( item.key.toLowerCase() )?.toUpperCase() ?? null } : item;
	} ).filter( ( item ) => item.key !== '' );
};

/**
* Analytické části (window, days, top) – dny po dnech a žebříčky za TOP_PERIODS.
*
* @returns {Promise<Object>} { window, days, top }
*/
const readAnalytics = async function ( /** @type {String} */ token, /** @type {String} */ property, /** @type {Number} */ time, /** @type {Number} */ days )
{

	/** @type {Object} */
	const window = searchWindow( time, days );

	/** @type {Object[]} dotazy: dny + období × dimenze */
	const queries = [
		{ part: 'days', body: { startDate: window.since, endDate: window.until, dimensions: [ 'date' ], rowLimit: days + 10 } },
		...TOP_PERIODS.flatMap( ( period ) => Object.entries( DIMENSIONS ).map( ( [ part, definition ] ) => ( {
			period,
			part,
			body: { startDate: addDays( window.until, -( period - 1 ) ), endDate: window.until, dimensions: [ definition.dimension ], rowLimit: definition.limit },
		} ) ) ),
	];

	/** @type {Object[]} */
	const results = await mapLimit( queries, QUERY_CONCURRENCY, ( query ) => section( async () => ( { data: await searchAnalytics( token, property, query.body ) } ) ) );

	/** @type {Object} */
	const daily = results[ 0 ].error ? { error: results[ 0 ].error } : dailyRows( results[ 0 ].data, window );

	/** @type {Object} */
	const top = Object.fromEntries( TOP_PERIODS.map( ( period ) => [ String( period ), { since: addDays( window.until, -( period - 1 ) ), until: window.until } ] ) );

	queries.slice( 1 ).forEach( ( query, index ) => {

		/** @type {Object} */
		const result = results[ index + 1 ];

		top[ String( query.period ) ][ query.part ] = result.error ? { error: result.error } : { items: topItems( result.data, query.part ) };
	} );
	return {
		window: { ...window, lastDate: daily.lastDate ?? null, firstIncompleteDate: daily.firstIncompleteDate ?? null },
		days: daily.error ? daily : { items: daily.items },
		top,
	};
};

/** @type {Map<String, Object>} vlastnost | dní → { expires, cachedAt, analytics } */
const reportCache = new Map();

/**
* Celá odpověď GET pro stránku Analytická data a nástroj Google Search Console.
*
* @returns {Promise<Object>}
*/
export const buildSearchConsoleReport = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time = now(), /** @type {URL|undefined} */ url = undefined )
{

	/** @type {Object} */
	const report = {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		target: { property: claims.property },
		settings: { key: String( env[ KEY_SECRET ] ?? '' ).trim() !== '', serviceAccount: null, projectId: null },
	};

	/** @type {Object|null} */
	let key = null;

	try {
		key = parseServiceAccountKey( env[ KEY_SECRET ] );
	} catch ( error ) {
		report.settings.keyError = { code: error.code, message: error.message };
		report.searchConsole = { error: { code: error.code, message: error.message } };
		return report;
	}
	if ( key === null ) {
		report.searchConsole = { error: { code: ERRORS.GOOGLE_KEY_MISSING, message: `Chybí tajná proměnná ${ KEY_SECRET } (klíč servisního účtu Google ve formátu JSON).` } };
		return report;
	}
	report.settings.serviceAccount = key.email;
	report.settings.projectId = key.projectId || null;
	if ( claims.property === '' ) {
		report.searchConsole = { error: { code: ERRORS.NO_PROPERTY, message: 'WordPress neposlal vlastnost Search Console (nástroj Google Search Console, nebo adresa statického webu v nastavení exportu).' } };
		return report;
	}

	/** @type {String} */
	let token;

	try {
		token = await accessToken( key, SCOPES.READ, time );
	} catch ( error ) {
		report.searchConsole = { error: { code: error.code ?? ERRORS.SERVER_ERROR, message: shortText( error?.message ?? error ), ...( error.details ?? {} ) } };
		return report;
	}

	/** @type {Object} */
	const sites = await section( async () => {

		/** @type {*} */
		const data = await googleApi( token, `${ API_BASE }/sites` );

		return { items: ( Array.isArray( data?.siteEntry ) ? data.siteEntry : [] ).map( siteSummary ).filter( ( item ) => item.siteUrl !== '' ).sort( ( a, b ) => a.siteUrl.localeCompare( b.siteUrl ) ) };
	} );

	if ( sites.error?.code === ERRORS.GOOGLE_API_DISABLED ) { // API není v projektu Google Cloud zapnuté – ostatní dotazy by skončily stejně
		report.searchConsole = { error: sites.error };
		return report;
	}

	/** @type {Object|undefined} */
	const entry = sites.items?.find( ( item ) => item.siteUrl === claims.property );

	if ( !sites.error &&( !entry || entry.permissionLevel === 'siteUnverifiedUser' ) ) {
		report.searchConsole = {
			error: { code: ERRORS.PROPERTY_ACCESS, message: `Servisní účet ${ key.email } není uživatelem vlastnosti ${ claims.property }${ entry ? ' (vlastnost není ověřená)' : '' } – přidejte ho v Search Console (Nastavení → Uživatelé a oprávnění).` },
			sites,
		};
		return report;
	}

	/** @type {Number} */
	const days = daysOf( url );

	/** @type {String} */
	const cacheKey = `${ claims.property }|${ days }`;

	/** @type {Object|undefined} */
	const cached = reportCache.get( cacheKey );

	const [ analytics, sitemaps ] = await Promise.all( [
		cached && cached.expires > time ? Promise.resolve( { ...cached.analytics, cachedAt: cached.cachedAt } ) : readAnalytics( token, claims.property, time, days ),
		section( () => readSitemaps( token, claims.property ) ),
	] );

	if ( !( cached && cached.expires > time ) && !analytics.days.error && Object.values( analytics.top ).every( ( period ) => Object.keys( DIMENSIONS ).every( ( part ) => !period[ part ].error ) ) ) { // s chybou části ne – příště znovu
		reportCache.set( cacheKey, { expires: time + CACHE_SECONDS, cachedAt: isoTime( time ), analytics } );
	}
	report.searchConsole = { property: entry ?? { siteUrl: claims.property, permissionLevel: null }, sites, ...analytics, sitemaps };
	return report;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Akce (POST)

/**
* Údaj action z tokenu WordPressu: { kind, url, language } – adresa musí patřit vlastnosti z tokenu.
*
* @returns {Object}
*/
export const actionOf = function ( /** @type {Object} */ payload, /** @type {String} */ property )
{

	/** @type {*} */
	const action = payload?.[ ACTION_CLAIM ];

	if ( !action || typeof action !== 'object' || Array.isArray( action ) || !Object.values( ACTIONS ).includes( action.kind ) || typeof action.url !== 'string' ) {
		throw new HttpError( 400, ERRORS.NO_ACTION, 'Token WordPressu neříká, co udělat (údaj action).' );
	}
	if ( property === '' ) {
		throw new HttpError( 400, ERRORS.NO_PROPERTY, 'Token WordPressu nemá vlastnost Search Console.' );
	}
	if ( !isUrlInProperty( action.url, property ) ) {
		throw new HttpError( 400, ERRORS.NO_ACTION, `Adresa ${ shortText( action.url ) } nepatří vlastnosti ${ property }.` );
	}
	if ( !Number.isInteger( payload.iat ) || !Number.isInteger( payload.exp ) || payload.exp - payload.iat > ACTION_TOKEN_MAX_TTL ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu pro akci má příliš dlouhou platnost.' );
	}
	return { kind: action.kind, url: action.url, language: LANGUAGE_PATTERN.test( stringOf( action.language ) ) ? action.language : 'cs' };
};

/** @returns {Object} výsledek kontroly adresy zkrácený na to, co nástroj ukazuje */
export const inspectionSummary = function ( /** @type {*} */ result )
{

	/** @type {*} */
	const index = result?.indexStatusResult ?? {};

	/** @type {*} */
	const rich = result?.richResultsResult ?? null;

	/** @type {Function} */
	const urls = ( /** @type {*} */ list ) => ( Array.isArray( list ) ? list : [] ).map( shortText ).filter( Boolean ).slice( 0, 20 );

	return {
		link: stringOf( result?.inspectionResultLink ) || null,
		index: {
			verdict: shortText( index.verdict ) || null,
			coverageState: shortText( index.coverageState ) || null,
			robotsTxtState: shortText( index.robotsTxtState ) || null,
			indexingState: shortText( index.indexingState ) || null,
			pageFetchState: shortText( index.pageFetchState ) || null,
			lastCrawlTime: stringOf( index.lastCrawlTime ) || null,
			crawledAs: shortText( index.crawledAs ) || null,
			googleCanonical: shortText( index.googleCanonical ) || null,
			userCanonical: shortText( index.userCanonical ) || null,
			sitemap: urls( index.sitemap ),
			referringUrls: urls( index.referringUrls ),
		},
		richResults: rich ? {
			verdict: shortText( rich.verdict ) || null,
			items: ( Array.isArray( rich.detectedItems ) ? rich.detectedItems : [] ).map( ( item ) => ( {
				type: shortText( item?.richResultType ),
				items: ( Array.isArray( item?.items ) ? item.items : [] ).length,
				issues: ( Array.isArray( item?.items ) ? item.items : [] ).flatMap( ( detail ) => Array.isArray( detail?.issues ) ? detail.issues : [] ).map( ( issue ) => ( { message: shortText( issue?.issueMessage ), severity: shortText( issue?.severity ) } ) ).slice( 0, 20 ),
			} ) ),
		} : null,
	};
};

/**
* Provede akci z tokenu. Chyba Googlu = HttpError 502 s kódem chyby (modul nástroje ukáže text podle kódu).
*
* @returns {Promise<Object>}
*/
export const applyAction = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Object} */ action, /** @type {Number} */ time = now() )
{
	try {

		/** @type {Object|null} */
		const key = parseServiceAccountKey( env[ KEY_SECRET ] );

		if ( key === null ) {
			throw new SectionError( ERRORS.GOOGLE_KEY_MISSING, `Chybí tajná proměnná ${ KEY_SECRET }.` );
		}

		/** @type {Object} */
		const result = { version: RESPONSE_VERSION, action: { kind: action.kind, url: action.url } };

		if ( action.kind === ACTIONS.INSPECT ) {

			/** @type {*} */
			const data = await googleApi( await accessToken( key, SCOPES.READ, time ), INSPECTION_URL, { method: 'POST', body: { inspectionUrl: action.url, siteUrl: claims.property, languageCode: action.language } } );

			result.inspection = inspectionSummary( data?.inspectionResult );
			return result;
		}

		/** @type {String} */
		const token = await accessToken( key, SCOPES.WRITE, time );

		await googleApi( token, `${ siteBase( claims.property ) }/sitemaps/${ encodeURIComponent( action.url ) }`, { method: action.kind === ACTIONS.SUBMIT_SITEMAP ? 'PUT' : 'DELETE' } );
		result.sitemaps = await section( () => readSitemaps( token, claims.property ) );
		return result;
	} catch ( error ) {
		if ( error instanceof SectionError ) {
			throw new HttpError( error.code === ERRORS.GOOGLE_KEY_MISSING || error.code === ERRORS.GOOGLE_KEY_INVALID ? 500 : 502, error.code, error.message );
		}
		throw error;
	}
};

/** Vyprázdní paměť instance (testy). */
export const clearSearchConsoleCaches = function ()
{
	reportCache.clear();
	accessTokenCache.clear();
};

/**
* Pages Function pro /api/dashboard/search-console (functions/api/dashboard/search-console.js): předběžný dotaz CORS,
* GET (přehled, token pro nástěnku) a POST (akce, token ACTION_TOKEN_SCOPE). CORS pro všechny – bez cookies.
*
* @returns {Promise<Response>}
*/
export const handleSearchConsoleRequest = async function ( /** @type {EventContext} */ context )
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
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = now();

		/** @type {URL} */
		const url = new URL( request.url );

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, url.origin, time, request.method === 'GET' ? TOKEN_SCOPE : ACTION_TOKEN_SCOPE );

		/** @type {Object} */
		const claims = { ...wordpressClaims( payload ), property: propertyOf( payload ) };

		if ( request.method === 'GET' ) {
			return json( await buildSearchConsoleReport( context.env, claims, time, url ) );
		}

		return json( await applyAction( context.env, claims, actionOf( payload, claims.property ), time ) ); // sitemapy GET nikdy nebere z paměti instance – po akci jsou hned nové
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
