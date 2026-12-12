/**
* [2026-12-11] Micropub (W3C, www.w3.org/TR/micropub/) – příspěvky a obrázky z aplikací pro statický web (šablona
* domdocument-template, README „Publikování z aplikací (Micropub a IndieAuth)“, functions/README.md stejná sekce):
*
*   GET  /api/micropub?q=config         nastavení pro aplikaci (media endpoint, typy příspěvků); q=syndicate-to → []
*   POST /api/micropub                  nový příspěvek h-entry (x-www-form-urlencoded, multipart/form-data s fotkami,
*                                       nebo JSON) → 202 Accepted + Location = adresa, na které příspěvek bude
*   POST /api/micropub/media            obrázek (multipart, pole „file“) do R2 → 201 Created + Location
*   GET  /api/micropub/media/<soubor>   obrázek z R2 (náhled v aplikaci; WordPress si ho při importu stáhne)
*   GET  /api/micropub/queue            přijaté příspěvky pro export WordPressu – token podepsaný WordPressem (TOKEN_SCOPE),
*                                       po stránkách od kurzoru after (ID v D1)
*
* Statický web příspěvek hned zveřejnit nemůže: Function ho zapíše do D1 (migrations/0006_ddt_micropub.sql) a odpoví
* 202 Accepted (specifikace to pro zpracování později dovoluje). Další export ve WordPressu si příspěvky stáhne
* (\FUNCTIONS\MICROPUB\importQueue()), vytvoří z nich příspěvky (fotky stáhne do knihovny médií) a rovnou je zveřejní.
* Adresu v hlavičce Location Function předpoví: slug z mp-slug, názvu nebo začátku textu jako sanitize_title() WordPressu,
* struktura odkazů a časové pásmo z proměnných projektu, obsazenost podle souborů webu (env.ASSETS) a už přijatých
* příspěvků (sloupec path je UNIQUE). Kdyby WordPress slug přesto změnil, import uloží předpovězený jako starý slug
* a export z něj udělá přesměrování.
*
* Umí: h-entry s vlastnostmi name, content (text nebo { html }), summary, category, photo (adresa, { value, alt }, nebo
* soubor v multipart), published, post-status (published / draft), visibility (public / private) a příkaz mp-slug.
* Odmítne (400): úpravy a mazání (action), odpovědi, lajky, sdílení, záložky, citace, RSVP, video a zvuk – fáze 2.
* Ostatní vlastnosti (location, syndication…) tiše vynechá.
*
* Token: přístupový token IndieAuth (functions/_lib/indieauth.js) v hlavičce Authorization: Bearer, nebo v poli
* access_token těla (specifikace chce obojí). Oprávnění create = zveřejnit, draft = jen koncept, media (nebo create) =
* obrázky. Limity: USER_DAILY_POSTS a DAILY_POSTS příspěvků, USER_DAILY_MEDIA obrázků za 24 h; obrázky do MEDIA_MAX_BYTES
* a do kvóty přijímání souborů (functions/_lib/upload-quota.js – stejný bucket R2 jako /api/upload, vazba UPLOADS).
*
* Proměnné projektu ([vars] ve wrangler.toml, zapisuje export): MICROPUB_ORIGIN a MICROPUB_AUTHORS (indieauth.js),
* PERMALINK_VARIABLE (struktura odkazů statického webu, např. /%postname%/), TIMEZONE_VARIABLE (časové pásmo WordPressu).
* Konstanty odpovídají \VARS\MICROPUB ve functions.php šablony – při změně upravit obojí.
* Testy: .site-checks/micropub.test.mjs (D1 z .site-checks/d1-memory.mjs).
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import {
	CONSENT_PAGE_PATH,
	IndieAuthError,
	SCOPES,
	authenticateAccessToken,
	bearerOf,
	configOf,
	databaseError,
	errorResponse,
	gate,
	jsonResponse,
	limitedBody,
	nowSeconds,
} from './indieauth.js';
import { ERRORS as DASHBOARD_ERRORS, HttpError, isoTime, json, shortText, verifySignedToken, wordpressClaims } from './dashboard.js';
import { QuotaExceededError, QuotaUnavailableError, commitUpload, isQuotaActive, limitsOf, releaseUpload, reserveUpload } from './upload-quota.js';

/** @type {String} struktura odkazů statického webu (\VARS\MICROPUB::PERMALINK_VARIABLE); '' = adresu nejde předpovědět */
export const PERMALINK_VARIABLE = 'MICROPUB_PERMALINK';

/** @type {String} časové pásmo WordPressu – Europe/Prague nebo +01:00 (\VARS\MICROPUB::TIMEZONE_VARIABLE) */
export const TIMEZONE_VARIABLE = 'MICROPUB_TIMEZONE';

/** @type {String} vazba na bucket R2 (stejná jako přijímání souborů, \VARS\STATIC_EXPORT::CLOUDFLARE_R2_BINDING) */
export const BUCKET_BINDING = 'UPLOADS';

/** @type {String} \VARS\MICROPUB::TOKEN_SCOPE – token nástěnky ani jiných nástrojů tu neplatí a naopak */
export const TOKEN_SCOPE = 'ddt-micropub';

/** @type {Number} tvar odpovědi /api/micropub/queue (\VARS\MICROPUB::RESPONSE_VERSION) – WordPress jiný nepřijme */
export const RESPONSE_VERSION = 1;

/** @type {String} předpona klíčů obrázků v R2 (soubory z /api/upload mají uploads/) */
export const MEDIA_PREFIX = 'micropub/';

/** @type {Number} bajtů těla příspěvku bez souborů (x-www-form-urlencoded, JSON) */
export const MAX_BODY_BYTES = 1024 * 1024;

/** @type {Number} bajtů jednoho obrázku (\VARS\MICROPUB::MEDIA_MAX_BYTES; fotka z telefonu mívá 2–10 MB) */
export const MEDIA_MAX_BYTES = 20 * 1000 * 1000;

/** @type {Number} bajtů navíc pro hlavičky částí multipart */
const MULTIPART_OVERHEAD = 64 * 1024;

/** @type {Number} bajtů příspěvku s fotkami v multipart (request.formData() drží celé tělo v paměti Workeru – 128 MB) */
export const MULTIPART_MAX_BYTES = 50 * 1000 * 1000;

/** @type {Number} fotek v jednom příspěvku (\VARS\MICROPUB::MAX_PHOTOS) */
export const MAX_PHOTOS = 10;

/** @type {Number} rubrik a štítků v jednom příspěvku */
export const MAX_CATEGORIES = 20;

/** @type {Number} znaků názvu rubriky nebo štítku */
export const MAX_CATEGORY_LENGTH = 100;

/** @type {Number} znaků názvu příspěvku */
export const MAX_NAME_LENGTH = 300;

/** @type {Number} znaků popisku obrázku (alt) */
export const MAX_ALT_LENGTH = 1000;

/** @type {Number} znaků adresy obrázku */
export const MAX_URL_LENGTH = 2000;

/** @type {Number} znaků slugu (sanitize_title() WordPressu povolí 200, adresa z aplikace má být krátká) */
export const MAX_SLUG_LENGTH = 80;

/** @type {Number} slovo-2, slovo-3… – kolik pokusů o volnou adresu */
const MAX_SLUG_ATTEMPTS = 20;

/** @type {Number} příspěvků od jednoho autora za 24 h – víc = 429 */
export const USER_DAILY_POSTS = 50;

/** @type {Number} příspěvků ze všech aplikací za 24 h (pojistka proti zaplavení D1) */
export const DAILY_POSTS = 200;

/** @type {Number} obrázků od jednoho autora za 24 h */
export const USER_DAILY_MEDIA = 100;

/** @type {Number} s */
const DAY_SECONDS = 86400;

/** @type {Number} příspěvků v jedné stránce /api/micropub/queue (\VARS\MICROPUB::PAGE_SIZE) */
export const DEFAULT_LIMIT = 20;

/** @type {Number} */
export const MAX_LIMIT = 50;

/** @type {Object} stav příspěvku (sloupec micropub_posts.status = post_status WordPressu) */
export const POST_STATUSES = Object.freeze( {
	PUBLISH: 'publish',
	DRAFT: 'draft',
} );

/** @type {Object[]} typy příspěvků pro q=config (aplikace podle nich nabízí formuláře) */
export const POST_TYPES = Object.freeze( [
	{ type: 'note', name: 'Poznámka' },
	{ type: 'article', name: 'Článek' },
	{ type: 'photo', name: 'Fotka' },
] );

/** @type {Object} vlastnosti, které web zatím neumí (fáze 2 – potřebují odesílání Webmention nebo jiný typ obsahu) */
const UNSUPPORTED_PROPERTIES = Object.freeze( {
	'in-reply-to': 'odpovědi',
	'like-of': 'označení „líbí se“',
	'repost-of': 'sdílení',
	'bookmark-of': 'záložky',
	'quotation-of': 'citace',
	rsvp: 'odpovědi na pozvánky (RSVP)',
	video: 'video',
	audio: 'zvuk',
	checkin: 'check-in',
} );

/** @type {Object<String, String>} typ obrázku → přípona souboru v R2 (SVG ne – mohl by spustit skript) */
export const IMAGE_TYPES = Object.freeze( {
	'image/jpeg': 'jpg',
	'image/png': 'png',
	'image/gif': 'gif',
	'image/webp': 'webp',
	'image/avif': 'avif',
} );

/** @type {RegExp} název souboru obrázku v adrese (UUID + přípona z IMAGE_TYPES) */
const MEDIA_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|gif|webp|avif)$/;

/** @type {Set<String>} slugy, které by se tloukly s jinými adresami webu (API, soubory, stránky šablony, archivy WordPressu) */
const RESERVED_SLUGS = new Set( [ 'api', 'wp-content', 'wp-includes', 'wp-admin', 'wp-json', 'feed', 'rss', 'rss2', 'rdf', 'atom', 'page', 'embed', 'comments', 'author', 'category', 'tag', 'search', 'trackback', CONSENT_PAGE_PATH, 'prihlaseni-pristupovym-klicem', 'activitypub', 'functions', 'migrations' ] );

/** @type {Object} kódy chyb Micropubu (odstavec 3.8 specifikace) */
export const ERRORS = Object.freeze( {
	UNAUTHORIZED: 'unauthorized', // chybí token
	INVALID_TOKEN: 'invalid_token', // neplatný, vypršelý nebo odvolaný token, účet už publikovat nesmí
	FORBIDDEN: 'forbidden',
	INSUFFICIENT_SCOPE: 'insufficient_scope',
	INVALID_REQUEST: 'invalid_request',
	TOO_MANY: 'too_many_requests',
	INSUFFICIENT_STORAGE: 'insufficient_storage',
	NOT_FOUND: 'not-found',
	METHOD: 'method-not-allowed',
	SERVER_MISCONFIGURED: 'server-misconfigured',
	SERVER_ERROR: 'server_error',
} );

/** @type {Object} CORS – aplikace v prohlížeči čtou i hlavičku Location */
const PUBLIC_CORS = Object.freeze( { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Location' } );

/** @type {Object} předběžný dotaz CORS */
const PREFLIGHT = Object.freeze( {
	...PUBLIC_CORS,
	'Access-Control-Allow-Methods': 'GET, POST',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type',
	'Access-Control-Max-Age': '600',
} );

/** @returns {IndieAuthError} */
const invalid = ( /** @type {String} */ message ) => new IndieAuthError( 400, ERRORS.INVALID_REQUEST, message );

// -----------------------------------------------------------------------------------------------------------------------------
// Token

/**
* Přístupový token z hlavičky nebo pole access_token a jeho oprávnění.
*
* @param {String|null} formToken access_token z těla (nebo z dotazu u GET)
* @param {String[]} anyOf stačí jedno z oprávnění ([] = jakékoli)
* @returns {Promise<Object>} údaje tokenu (authenticateAccessToken()) – vyhodí IndieAuthError
*/
export const authorize = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ config, /** @type {String|null} */ formToken, /** @type {String[]} */ anyOf, /** @type {Number} */ now )
{

	/** @type {String|null} */
	const headerToken = bearerOf( request );

	if ( headerToken !== null && formToken !== null && formToken !== '' && headerToken !== formToken ) {
		throw invalid( 'Token je v hlavičce i v těle požadavku a liší se.' );
	}

	/** @type {String} */
	const token = headerToken ?? formToken ?? '';

	if ( token === '' ) {
		throw new IndieAuthError( 401, ERRORS.UNAUTHORIZED, 'Chybí přístupový token (Authorization: Bearer, nebo access_token).', { 'WWW-Authenticate': 'Bearer' } );
	}
	if ( !env.DB || typeof env.DB.prepare !== 'function' ) {
		throw new IndieAuthError( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
	}

	/** @type {Object|null} */
	const auth = await authenticateAccessToken( env.DB, config, token, now );

	if ( !auth ) {
		throw new IndieAuthError( 401, ERRORS.INVALID_TOKEN, 'Přístupový token je neplatný, vypršel, byl odvolán, nebo účet už na webu publikovat nesmí – přihlaste aplikaci znovu.', { 'WWW-Authenticate': 'Bearer error="invalid_token"' } );
	}
	if ( anyOf.length && !anyOf.some( ( scope ) => auth.scopes.has( scope ) ) ) {
		throw new IndieAuthError( 403, ERRORS.INSUFFICIENT_SCOPE, `Token nemá potřebné oprávnění (${ anyOf.join( ' nebo ' ) }).`, { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${ anyOf.join( ' ' ) }"` } );
	}
	return auth;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Adresa příspěvku

/**
* Slug jako sanitize_title() WordPressu pro latinku: bez diakritiky, malá písmena, číslice, pomlčky.
*
* @returns {String} '' = z textu slug nevznikne (jiné písmo, jen značky)
*/
export const slugOf = function ( /** @type {*} */ text )
{
	return String( typeof text === 'string' ? text : '' )
		.replace( /<[^>]*>/g, ' ' )
		.toLowerCase()
		.replace( /ß/g, 'ss' ).replace( /æ/g, 'ae' ).replace( /œ/g, 'oe' ).replace( /ø/g, 'o' ).replace( /đ/g, 'd' ).replace( /ł/g, 'l' ).replace( /þ/g, 'th' )
		.normalize( 'NFKD' ).replace( /\p{M}/gu, '' )
		.replace( /['’]/g, '' )
		.replace( /[^a-z0-9]+/g, '-' )
		.replace( /^-+|-+$/g, '' )
		.slice( 0, MAX_SLUG_LENGTH )
		.replace( /-+$/, '' );
};

/** @returns {String} prvních slov textu (slug poznámky bez názvu) */
const firstWords = ( /** @type {String} */ text, /** @type {Number} */ count = 6 ) => text.replace( /<[^>]*>/g, ' ' ).split( /\s+/ ).filter( Boolean ).slice( 0, count ).join( ' ' );

/**
* Části místního data a času v časovém pásmu WordPressu (IANA název nebo posun ±HH:MM).
*
* @returns {Object} { year, monthnum, day, hour, minute, second } – řetězce s nulami na začátku
*/
export const localParts = function ( /** @type {Number} */ seconds, /** @type {String} */ timeZone )
{

	/** @type {RegExpExecArray|null} */
	const offset = /^([+-])(\d{2}):(\d{2})$/.exec( timeZone );

	/** @type {Function} */
	const pad = ( /** @type {Number} */ value ) => String( value ).padStart( 2, '0' );

	if ( offset || timeZone === '' ) {

		/** @type {Date} */
		const date = new Date( ( seconds + ( offset ? ( offset[ 1 ] === '-' ? -1 : 1 ) * ( Number( offset[ 2 ] ) * 3600 + Number( offset[ 3 ] ) * 60 ) : 0 ) ) * 1000 );

		return { year: String( date.getUTCFullYear() ), monthnum: pad( date.getUTCMonth() + 1 ), day: pad( date.getUTCDate() ), hour: pad( date.getUTCHours() ), minute: pad( date.getUTCMinutes() ), second: pad( date.getUTCSeconds() ) };
	}
	try {

		/** @type {Object} */
		const parts = Object.fromEntries( new Intl.DateTimeFormat( 'en-GB', {
			timeZone,
			year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
		} ).formatToParts( new Date( seconds * 1000 ) ).map( ( part ) => [ part.type, part.value ] ) );

		return { year: parts.year, monthnum: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
	} catch {
		return localParts( seconds, '' ); // neznámé pásmo = UTC
	}
};

/**
* Cesta příspěvku podle struktury odkazů. Umí %year% %monthnum% %day% %hour% %minute% %second% %postname%; jiné značky
* (%post_id%, %category%, %author%) Function nezná.
*
* @returns {String|null} /…/slug/; null = adresu nejde předpovědět
*/
export const pathOf = function ( /** @type {String} */ structure, /** @type {String} */ slug, /** @type {Number} */ published, /** @type {String} */ timeZone )
{
	if ( !/^\/[A-Za-z0-9%_./-]*\/$/.test( structure ) || !structure.includes( '%postname%' ) ) {
		return null;
	}

	/** @type {Object} */
	const values = { ...localParts( published, timeZone ), postname: slug };

	/** @type {Boolean} */
	let known = true;

	/** @type {String} */
	const path = structure.replace( /%([a-z_]+)%/g, ( match, name ) => {
		if ( !( name in values ) ) {
			known = false;
		}
		return values[ name ] ?? match;
	} );

	return known ? path : null;
};

/** @returns {Promise<Boolean>} je na adrese soubor webu? (env.ASSETS – statické soubory stejného nasazení, bez sítě) */
const assetExists = async function ( /** @type {Object} */ assets, /** @type {String} */ url )
{
	if ( typeof assets?.fetch !== 'function' ) {
		return false;
	}

	/** @type {Response} */
	const response = await assets.fetch( new Request( url, { method: 'GET', redirect: 'manual' } ) );

	await response.body?.cancel().catch( () => {} );
	return response.status !== 404;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Vlastnosti příspěvku

/** @returns {String} text bez nulových znaků */
const textOf = ( /** @type {*} */ value ) => typeof value === 'string' ? value.replace( /\u0000/g, '' ) : '';

/** @returns {String|null} adresa http(s) bez přihlašovacích údajů, nejvýš MAX_URL_LENGTH znaků */
export const photoUrlOf = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' || value.length > MAX_URL_LENGTH || /[\u0000- \u007f]/.test( value.trim() ) ) {
		return null;
	}
	try {

		/** @type {URL} */
		const url = new URL( value.trim() );

		return [ 'http:', 'https:' ].includes( url.protocol ) && url.hostname !== '' && url.username === '' && url.password === '' ? url.href : null;
	} catch {
		return null;
	}
};

/**
* Žádost z formuláře (x-www-form-urlencoded nebo multipart): h, access_token, action, mp-* a vlastnosti s [] i bez.
* content[html] (některé aplikace) = obsah v HTML.
*
* @returns {Object} { type, properties: { název: [ hodnoty ] }, commands, action, accessToken }
*/
export const requestOfForm = function ( /** @type {Iterable} */ entries )
{

	/** @type {Object} */
	const result = { type: 'h-entry', properties: {}, commands: {}, action: null, accessToken: null };

	for ( const [ rawName, value ] of entries ) {
		if ( rawName === 'access_token' ) {
			result.accessToken = typeof value === 'string' ? value : null;
			continue;
		}
		if ( rawName === 'h' ) {
			result.type = 'h-' + textOf( value ).trim();
			continue;
		}
		if ( rawName === 'action' ) {
			result.action = textOf( value );
			continue;
		}
		if ( rawName === 'url' ) {
			continue;
		}
		if ( rawName === 'content[html]' ) {
			( result.properties.content ??= [] ).push( { html: textOf( value ) } );
			continue;
		}

		/** @type {String} */
		const name = rawName.endsWith( '[]' ) ? rawName.slice( 0, -2 ) : rawName;

		if ( !/^[a-z0-9][a-z0-9-]{0,63}$/.test( name ) ) {
			continue; // foo[bar] a podobné zápisy specifikace nezná
		}
		( name.startsWith( 'mp-' ) ? result.commands : result.properties )[ name ] ??= [];
		( name.startsWith( 'mp-' ) ? result.commands : result.properties )[ name ].push( value );
	}
	return result;
};

/**
* Žádost v JSON: { type: [ 'h-entry' ], properties: { … } } (hodnoty vždy pole), nebo { action, url, … }.
*
* @returns {Object} stejný tvar jako requestOfForm()
*/
export const requestOfJson = function ( /** @type {*} */ data )
{
	if ( !data || typeof data !== 'object' || Array.isArray( data ) ) {
		throw invalid( 'Tělo požadavku není objekt JSON.' );
	}
	if ( typeof data.action === 'string' ) {
		return { type: '', properties: {}, commands: {}, action: data.action, accessToken: null };
	}

	/** @type {Object} */
	const result = { type: Array.isArray( data.type ) && typeof data.type[ 0 ] === 'string' ? data.type[ 0 ] : '', properties: {}, commands: {}, action: null, accessToken: typeof data.access_token === 'string' ? data.access_token : null };

	if ( !data.properties || typeof data.properties !== 'object' || Array.isArray( data.properties ) ) {
		throw invalid( 'JSON příspěvku musí mít objekt properties.' );
	}
	for ( const [ name, values ] of Object.entries( data.properties ) ) {
		if ( !/^[a-z0-9][a-z0-9-]{0,63}$/.test( name ) ) {
			continue;
		}
		if ( !Array.isArray( values ) ) {
			throw invalid( `Vlastnost ${ name } musí být v JSON pole (i s jednou hodnotou).` );
		}
		( name.startsWith( 'mp-' ) ? result.commands : result.properties )[ name ] = values.slice( 0, 100 );
	}
	for ( const [ name, values ] of Object.entries( data ) ) { // příkazy mimo properties (některé aplikace)
		if ( name.startsWith( 'mp-' ) && Array.isArray( values ) ) {
			result.commands[ name ] ??= values.slice( 0, 100 );
		}
	}
	return result;
};

/**
* Zkontroluje a převede vlastnosti h-entry na tvar, který dostane WordPress. Soubory (File z multipart) ve vlastnosti photo
* nahraje storeFile( file ) → adresa.
*
* @returns {Promise<Object>} { properties (mf2: name, content, summary, category, photo, published, post-status,
*   visibility – vždy pole), status, published (sekundy), slugSource, visibility } – vyhodí IndieAuthError
*/
export const entryOf = async function ( /** @type {Object} */ request, /** @type {Object} */ { now, draftOnly, storeFile } )
{
	if ( request.action !== null && request.action !== '' ) {
		throw invalid( `Akci „${ shortText( request.action ) }“ web zatím neumí – přes Micropub jde jen vytvářet nové příspěvky (úpravy a mazání ve WordPressu).` );
	}
	if ( request.type !== 'h-entry' ) {
		throw invalid( `Web přijímá jen příspěvky h-entry, ne ${ shortText( request.type ) || '(bez typu)' }.` );
	}

	/** @type {Object} */
	const properties = request.properties;

	for ( const [ name, label ] of Object.entries( UNSUPPORTED_PROPERTIES ) ) {
		if ( Array.isArray( properties[ name ] ) && properties[ name ].length ) {
			throw invalid( `Web zatím nepřijímá ${ label } (vlastnost ${ name }).` );
		}
	}

	/** @type {Function} */
	const single = ( /** @type {String} */ name ) => Array.isArray( properties[ name ] ) ? properties[ name ][ 0 ] : undefined;

	/** @type {Object} */
	const result = {};

	/** @type {String} */
	const name = textOf( single( 'name' ) ).replace( /\s+/g, ' ' ).trim();

	if ( [ ...name ].length > MAX_NAME_LENGTH ) {
		throw invalid( `Název je delší než ${ MAX_NAME_LENGTH } znaků.` );
	}
	if ( name !== '' ) {
		result.name = [ name ];
	}

	/** @type {*} */
	const content = single( 'content' );

	if ( typeof content === 'string' ) {
		if ( textOf( content ).trim() !== '' ) {
			result.content = [ textOf( content ) ];
		}
	} else if ( content && typeof content === 'object' && !( typeof File === 'function' && content instanceof File ) ) {
		if ( typeof content.html === 'string' && content.html.trim() !== '' ) {
			result.content = [ { html: textOf( content.html ), ...typeof content.value === 'string' ? { value: textOf( content.value ) } : {} } ];
		} else if ( typeof content.value === 'string' && content.value.trim() !== '' ) {
			result.content = [ textOf( content.value ) ];
		}
	} else if ( content !== undefined ) {
		throw invalid( 'Obsah (content) musí být text nebo { html }.' );
	}

	/** @type {String} */
	const summary = textOf( single( 'summary' ) ).trim();

	if ( summary !== '' ) {
		result.summary = [ summary ];
	}

	/** @type {String[]} */
	const categories = [];

	for ( const value of Array.isArray( properties.category ) ? properties.category : [] ) {

		/** @type {String} */
		const category = textOf( value ).replace( /\s+/g, ' ' ).trim();

		if ( category === '' || photoUrlOf( category ) ) {
			continue; // adresa = označená osoba (h-card) – web je zatím nepoužije
		}
		if ( [ ...category ].length > MAX_CATEGORY_LENGTH ) {
			throw invalid( `Rubrika nebo štítek je delší než ${ MAX_CATEGORY_LENGTH } znaků.` );
		}
		if ( !categories.includes( category ) ) {
			categories.push( category );
		}
	}
	if ( categories.length > MAX_CATEGORIES ) {
		throw invalid( `Příspěvek má víc než ${ MAX_CATEGORIES } rubrik a štítků.` );
	}
	if ( categories.length ) {
		result.category = categories;
	}

	/** @type {Array} */
	const photoValues = Array.isArray( properties.photo ) ? properties.photo : [];

	if ( photoValues.length > MAX_PHOTOS ) {
		throw invalid( `Příspěvek má víc než ${ MAX_PHOTOS } fotek.` );
	}

	/** @type {Object[]} soubor z multipart se nahraje do R2 až po kontrole všeho ostatního (neplatný příspěvek nic neuloží) */
	const photos = [];

	for ( const value of photoValues ) {
		if ( typeof File === 'function' && value instanceof File ) {
			photos.push( { file: value, value: '', alt: '' } );
			continue;
		}

		/** @type {String|null} */
		const url = photoUrlOf( typeof value === 'object' && value !== null ? value.value : value );

		/** @type {String} */
		const alt = typeof value === 'object' && value !== null ? textOf( value.alt ).replace( /\s+/g, ' ' ).trim() : '';

		if ( !url ) {
			throw invalid( 'Fotka (photo) musí být adresa http(s), { value, alt }, nebo soubor v multipart/form-data.' );
		}
		if ( [ ...alt ].length > MAX_ALT_LENGTH ) {
			throw invalid( `Popisek fotky (alt) je delší než ${ MAX_ALT_LENGTH } znaků.` );
		}
		photos.push( { value: url, alt } );
	}
	if ( !result.name && !result.content && !photos.length ) {
		throw invalid( 'Příspěvek nemá název, obsah ani fotku.' );
	}

	/** @type {Number} */
	let published = now;

	/** @type {String} */
	const publishedText = textOf( single( 'published' ) ).trim();

	if ( publishedText !== '' ) {

		/** @type {Number} */
		const time = Date.parse( publishedText );

		if ( !Number.isFinite( time ) || time < 0 || time > Date.UTC( 2100, 0, 1 ) ) {
			throw invalid( 'Čas zveřejnění (published) není platné datum ISO 8601.' );
		}
		published = Math.floor( time / 1000 );
	}
	result.published = [ isoTime( published ) ];

	/** @type {String} */
	const postStatus = textOf( single( 'post-status' ) ).trim() || 'published';

	if ( ![ 'published', 'draft' ].includes( postStatus ) ) {
		throw invalid( 'post-status musí být published nebo draft.' );
	}

	/** @type {String} */
	const status = postStatus === 'draft' || draftOnly ? POST_STATUSES.DRAFT : POST_STATUSES.PUBLISH;

	result[ 'post-status' ] = [ status === POST_STATUSES.DRAFT ? 'draft' : 'published' ];

	/** @type {String} */
	const visibility = textOf( single( 'visibility' ) ).trim() || 'public';

	if ( visibility === 'unlisted' ) {
		throw invalid( 'Viditelnost unlisted (jen s odkazem) web neumí – statický web nemá stránky mimo výpisy a sitemapu. Použijte public nebo private.' );
	}
	if ( ![ 'public', 'private' ].includes( visibility ) ) {
		throw invalid( 'visibility musí být public nebo private.' );
	}
	result.visibility = [ visibility ];

	for ( const photo of photos ) { // vše ostatní je v pořádku – teď soubory do R2
		if ( photo.file ) {
			photo.value = await storeFile( photo.file );
		}
	}
	if ( photos.length ) {
		result.photo = photos.map( ( photo ) => photo.alt === '' ? photo.value : { value: photo.value, alt: photo.alt } );
	}

	/** @type {String} */
	const slugCommand = textOf( Array.isArray( request.commands[ 'mp-slug' ] ) ? request.commands[ 'mp-slug' ][ 0 ] : '' );

	/** @type {String} */
	const contentText = typeof result.content?.[ 0 ] === 'string' ? result.content[ 0 ] : String( result.content?.[ 0 ]?.value ?? result.content?.[ 0 ]?.html ?? '' );

	return {
		properties: result,
		status,
		published,
		visibility,
		slugSource: [ slugCommand, name, firstWords( contentText ), summary ].find( ( text ) => slugOf( text ) !== '' ) ?? '',
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Obrázky (R2)

/**
* Typ obrázku podle prvních bajtů (ne podle přípony nebo hlavičky – ty pošle kdokoli jakékoli).
*
* @returns {String|null} typ z IMAGE_TYPES
*/
export const imageTypeOf = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {Function} */
	const ascii = ( /** @type {Number} */ start, /** @type {Number} */ length ) => String.fromCharCode( ...bytes.subarray( start, start + length ) );

	if ( bytes.length >= 3 && bytes[ 0 ] === 0xFF && bytes[ 1 ] === 0xD8 && bytes[ 2 ] === 0xFF ) {
		return 'image/jpeg';
	}
	if ( bytes.length >= 8 && [ 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A ].every( ( byte, index ) => bytes[ index ] === byte ) ) {
		return 'image/png';
	}
	if ( bytes.length >= 6 && [ 'GIF87a', 'GIF89a' ].includes( ascii( 0, 6 ) ) ) {
		return 'image/gif';
	}
	if ( bytes.length >= 12 && ascii( 0, 4 ) === 'RIFF' && ascii( 8, 4 ) === 'WEBP' ) {
		return 'image/webp';
	}
	if ( bytes.length >= 12 && ascii( 4, 4 ) === 'ftyp' && [ 'avif', 'avis' ].includes( ascii( 8, 4 ) ) ) {
		return 'image/avif';
	}
	return null;
};

/** @returns {Promise<Number>} kolik řádků tabulky přibylo od času since (pro limity) */
const countSince = async function ( /** @type {Object} */ db, /** @type {String} */ sql, /** @type {Array} */ values )
{
	try {
		return Number( ( await db.prepare( sql ).bind( ...values ).first() )?.count ?? 0 );
	} catch ( error ) {
		throw databaseError( error );
	}
};

/**
* Uloží obrázek do R2 (kvóta jako /api/upload) a zapíše ho do D1.
*
* @returns {Promise<String>} adresa obrázku na webu – vyhodí IndieAuthError
*/
export const storeMedia = async function ( /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Object} */ auth, /** @type {File} */ file, /** @type {Number} */ now )
{

	/** @type {Object|undefined} */
	const bucket = env?.[ BUCKET_BINDING ];

	if ( !bucket || typeof bucket.put !== 'function' ) {
		throw new IndieAuthError( 503, ERRORS.SERVER_MISCONFIGURED, `Chybí vazba ${ BUCKET_BINDING } na bucket R2 (wrangler.toml – vytváří ho export z WordPressu).` );
	}
	if ( file.size > MEDIA_MAX_BYTES ) {
		throw new IndieAuthError( 413, ERRORS.INVALID_REQUEST, `Obrázek je větší než ${ MEDIA_MAX_BYTES / 1000000 } MB.` );
	}
	if ( file.size === 0 ) {
		throw invalid( 'Soubor je prázdný.' );
	}

	/** @type {Uint8Array} */
	const bytes = new Uint8Array( await file.arrayBuffer() );

	/** @type {String|null} */
	const contentType = imageTypeOf( bytes );

	if ( !contentType ) {
		throw new IndieAuthError( 415, ERRORS.INVALID_REQUEST, 'Web přijímá jen obrázky JPEG, PNG, GIF, WebP a AVIF (HEIC z iPhonu aplikace obvykle převede na JPEG sama).' );
	}
	if ( await countSince( env.DB, 'SELECT COUNT(*) AS count FROM micropub_media WHERE user_id = ?1 AND created_at > ?2', [ auth.userId, now - DAY_SECONDS ] ) >= USER_DAILY_MEDIA ) {
		throw new IndieAuthError( 429, ERRORS.TOO_MANY, `Za posledních 24 hodin přišlo z tohoto účtu ${ USER_DAILY_MEDIA } obrázků – víc web nepřijme.`, { 'Retry-After': '3600' } );
	}

	/** @type {String} */
	const id = crypto.randomUUID();

	/** @type {String} */
	const name = id + '.' + IMAGE_TYPES[ contentType ];

	/** @type {Object} */
	const limits = limitsOf( env );

	/** @type {Object|null} */
	let reservation = null;

	if ( isQuotaActive( limits ) ) {
		try {
			reservation = await reserveUpload( { db: env.DB, bucket, limits, bytes: bytes.length, time: now, id } );
		} catch ( error ) {
			if ( error instanceof QuotaExceededError ) {
				throw new IndieAuthError( 507, ERRORS.INSUFFICIENT_STORAGE, 'Úložiště webu pro soubory je plné nebo vyčerpalo měsíční limit – obrázek nejde přijmout.' );
			}
			if ( error instanceof QuotaUnavailableError ) {
				throw new IndieAuthError( 503, ERRORS.SERVER_MISCONFIGURED, 'Kvótu úložiště teď nejde ověřit – zkuste to později.', { 'Retry-After': '60' } );
			}
			throw error;
		}
	}
	try {
		await bucket.put( MEDIA_PREFIX + name, bytes, {
			httpMetadata: { contentType },
			customMetadata: { source: 'micropub', user: auth.userId, client: auth.clientId.slice( 0, 500 ) },
		} );
	} catch ( error ) {
		console.error( error );
		if ( reservation ) {
			await releaseUpload( env.DB, reservation ).catch( ( releaseError ) => console.error( releaseError ) );
		}
		throw new IndieAuthError( 503, ERRORS.SERVER_ERROR, 'Obrázek se nepodařilo uložit do R2 – zkuste to později.' );
	}
	if ( reservation ) {
		await commitUpload( env.DB, reservation, bytes.length ).catch( ( error ) => console.error( 'Kvóta: obrázek se nezapočítal', error ) );
	}
	try {
		await env.DB.prepare( 'INSERT INTO micropub_media ( key, user_id, client_id, content_type, size, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6 )' )
			.bind( MEDIA_PREFIX + name, auth.userId, auth.clientId, contentType, bytes.length, now ).run();
	} catch ( error ) {
		throw databaseError( error );
	}
	return config.endpoints.MEDIA + '/' + name;
};

/** @returns {Promise<FormData>} tělo multipart/form-data do limitu – vyhodí IndieAuthError */
const readMultipart = async function ( /** @type {Request} */ request, /** @type {Number} */ limit )
{

	/** @type {String} */
	const lengthHeader = ( request.headers.get( 'Content-Length' ) ?? '' ).trim();

	if ( !/^\d{1,15}$/.test( lengthHeader ) ) {
		throw new IndieAuthError( 411, ERRORS.INVALID_REQUEST, 'Požadavek se soubory musí mít hlavičku Content-Length.' );
	}
	if ( Number( lengthHeader ) > limit ) {
		throw new IndieAuthError( 413, ERRORS.INVALID_REQUEST, `Požadavek je větší než ${ Math.floor( limit / 1000000 ) } MB.` );
	}
	try {
		return await request.formData();
	} catch {
		throw invalid( 'Tělo multipart/form-data nejde přečíst.' );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Uložení příspěvku do D1

/**
* Zarezervuje adresu a uloží příspěvek. Slug: slugOf( slugSource ), obsazený (soubor webu, jiný příspěvek z aplikace,
* rezervované slovo, jen číslice) → slug-2, slug-3…
*
* @returns {Promise<Object>} { id, uid, path, url } – vyhodí IndieAuthError
*/
export const storePost = async function ( /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Object} */ auth, /** @type {Object} */ entry, /** @type {Number} */ now )
{
	if ( await countSince( env.DB, 'SELECT COUNT(*) AS count FROM micropub_posts WHERE user_id = ?1 AND created_at > ?2', [ auth.userId, now - DAY_SECONDS ] ) >= USER_DAILY_POSTS ) {
		throw new IndieAuthError( 429, ERRORS.TOO_MANY, `Za posledních 24 hodin přišlo z tohoto účtu ${ USER_DAILY_POSTS } příspěvků – víc web nepřijme.`, { 'Retry-After': '3600' } );
	}
	if ( await countSince( env.DB, 'SELECT COUNT(*) AS count FROM micropub_posts WHERE created_at > ?1', [ now - DAY_SECONDS ] ) >= DAILY_POSTS ) {
		throw new IndieAuthError( 503, ERRORS.TOO_MANY, 'Web dnes přijal příliš mnoho příspěvků z aplikací – zkuste to později.', { 'Retry-After': '3600' } );
	}

	/** @type {String} */
	const structure = String( env?.[ PERMALINK_VARIABLE ] ?? '' ).trim();

	/** @type {String} */
	const timeZone = String( env?.[ TIMEZONE_VARIABLE ] ?? '' ).trim();

	/** @type {String} */
	let base = slugOf( entry.slugSource );

	if ( base === '' ) {

		/** @type {Object} */
		const parts = localParts( entry.published, timeZone );

		base = `prispevek-${ parts.year }-${ parts.monthnum }-${ parts.day }-${ parts.hour }${ parts.minute }`;
	}
	if ( RESERVED_SLUGS.has( base ) || /^\d+$/.test( base ) ) { // jen číslice: WordPress by slug změnil (stránkování, archivy podle data)
		base += '-1';
	}

	/** @type {String} */
	const uid = crypto.randomUUID();

	/** @type {String} */
	const properties = JSON.stringify( entry.properties );

	for ( let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt++ ) {

		/** @type {String} */
		const slug = attempt === 1 ? base : `${ base.slice( 0, MAX_SLUG_LENGTH - 3 ).replace( /-+$/, '' ) }-${ attempt }`;

		/** @type {String|null} */
		const predicted = pathOf( structure, slug, entry.published, timeZone );

		/** @type {String} adresa jde předpovědět – jinak jen rezervace slugu (cesta podle uid, Location = úvodní stránka) */
		const path = predicted ?? `/?micropub=${ uid }`;

		if ( predicted ) {

			/** @type {Object|null} */
			let taken;

			try {
				taken = await env.DB.prepare( 'SELECT 1 AS taken FROM micropub_posts WHERE path = ?1 OR slug = ?2' ).bind( path, slug ).first();
			} catch ( error ) {
				throw databaseError( error );
			}
			if ( taken || await assetExists( env.ASSETS, config.origin + path ) ) {
				continue;
			}
		}
		try {

			/** @type {Object|null} */
			const row = await env.DB.prepare(
				'INSERT INTO micropub_posts ( uid, user_id, client_id, path, slug, status, published, properties, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 ) RETURNING id'
			).bind( uid, auth.userId, auth.clientId, path, slug, entry.status, entry.published, properties, now ).first();

			return { id: Number( row?.id ?? 0 ), uid, path, url: predicted ? config.origin + path : config.me };
		} catch ( error ) {
			if ( /UNIQUE/i.test( String( error?.message ?? error ) ) && predicted ) {
				continue; // souběžný příspěvek si adresu vzal mezitím
			}
			throw databaseError( error );
		}
	}
	throw new IndieAuthError( 409, ERRORS.INVALID_REQUEST, `Pro slug „${ base }“ není volná adresa – pošlete příspěvek s jiným mp-slug.` );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Trasy pro aplikace

/** @returns {Object} odpověď q=config */
export const configResponseOf = ( /** @type {Object} */ env, /** @type {Object} */ config ) => ( {
	...typeof env?.[ BUCKET_BINDING ]?.put === 'function' ? { 'media-endpoint': config.endpoints.MEDIA } : {},
	'syndicate-to': [],
	'post-types': POST_TYPES,
	q: [ 'config', 'syndicate-to' ],
} );

/**
* Pages Function pro /api/micropub (functions/api/micropub/index.js).
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleMicropubRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: PREFLIGHT } );
	}
	try {

		/** @type {Object} */
		const config = gate( request, env );

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		/** @type {URL} */
		const url = new URL( request.url );

		if ( request.method === 'GET' || request.method === 'HEAD' ) {
			await authorize( request, env, config, url.searchParams.get( 'access_token' ), [], now );

			/** @type {String} */
			const query = url.searchParams.get( 'q' ) ?? '';

			if ( query === 'config' ) {
				return jsonResponse( configResponseOf( env, config ), 200, PUBLIC_CORS );
			}
			if ( query === 'syndicate-to' ) {
				return jsonResponse( { 'syndicate-to': [] }, 200, PUBLIC_CORS );
			}
			throw invalid( query === 'source'
				? 'Dotaz q=source web neumí – úpravy příspěvků přes Micropub zatím nejsou (upravují se ve WordPressu).'
				: `Neznámý dotaz q=${ shortText( query ) } – web umí q=config a q=syndicate-to.` );
		}
		if ( request.method !== 'POST' ) {
			throw new IndieAuthError( 405, ERRORS.METHOD, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {String} */
		const contentType = ( request.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

		/** @type {Object} */
		let parsed;

		if ( contentType === 'application/x-www-form-urlencoded' ) {

			/** @type {String|null} */
			const body = await limitedBody( request, MAX_BODY_BYTES );

			if ( body === null ) {
				throw new IndieAuthError( 413, ERRORS.INVALID_REQUEST, `Tělo požadavku je větší než ${ MAX_BODY_BYTES } bajtů.` );
			}
			parsed = requestOfForm( new URLSearchParams( body ) );
		} else if ( contentType === 'multipart/form-data' ) {
			parsed = requestOfForm( await readMultipart( request, MULTIPART_MAX_BYTES ) );
		} else if ( contentType === 'application/json' ) {

			/** @type {String|null} */
			const body = await limitedBody( request, MAX_BODY_BYTES );

			if ( body === null ) {
				throw new IndieAuthError( 413, ERRORS.INVALID_REQUEST, `Tělo požadavku je větší než ${ MAX_BODY_BYTES } bajtů.` );
			}

			/** @type {*} */
			let data;

			try {
				data = JSON.parse( body );
			} catch {
				throw invalid( 'Tělo požadavku není platný JSON.' );
			}
			parsed = requestOfJson( data );
		} else {
			throw new IndieAuthError( 415, ERRORS.INVALID_REQUEST, 'Příspěvek se posílá jako application/x-www-form-urlencoded, multipart/form-data nebo application/json.' );
		}

		/** @type {Object} */
		const auth = await authorize( request, env, config, parsed.accessToken, [ SCOPES.CREATE, SCOPES.DRAFT ], now );

		/** @type {Boolean} */
		const hasFiles = Object.values( parsed.properties ).some( ( values ) => values.some( ( value ) => typeof File === 'function' && value instanceof File ) );

		if ( hasFiles && !auth.scopes.has( SCOPES.MEDIA ) && !auth.scopes.has( SCOPES.CREATE ) ) {
			throw new IndieAuthError( 403, ERRORS.INSUFFICIENT_SCOPE, 'Na posílání fotek potřebuje token oprávnění media nebo create.' );
		}

		/** @type {Object} */
		const entry = await entryOf( parsed, {
			now,
			draftOnly: !auth.scopes.has( SCOPES.CREATE ),
			storeFile: ( /** @type {File} */ file ) => storeMedia( env, config, auth, file, now ),
		} );

		/** @type {Object} */
		const stored = await storePost( env, config, auth, entry, now );

		return jsonResponse( {
			status: 'accepted',
			url: stored.url,
			message: entry.status === POST_STATUSES.DRAFT
				? 'Koncept přijat – objeví se ve WordPressu při příštím exportu statického webu.'
				: 'Příspěvek přijat – vyjde na této adrese s příštím exportem statického webu.',
		}, 202, { ...PUBLIC_CORS, Location: stored.url } );
	} catch ( error ) {
		if ( error instanceof IndieAuthError ) {
			return errorResponse( error, PUBLIC_CORS );
		}
		console.error( error );
		return errorResponse( new IndieAuthError( 500, ERRORS.SERVER_ERROR, 'Chyba serveru.' ), PUBLIC_CORS );
	}
};

/**
* Pages Function pro POST /api/micropub/media (functions/api/micropub/media/index.js) – soubor v poli „file“.
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleMediaUploadRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: PREFLIGHT } );
	}
	try {

		/** @type {Object} */
		const config = gate( request, env );

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		if ( request.method !== 'POST' ) {
			throw new IndieAuthError( 405, ERRORS.METHOD, 'Obrázek se posílá požadavkem POST (multipart/form-data, pole file).', { Allow: 'POST, OPTIONS' } );
		}
		if ( ( request.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase() !== 'multipart/form-data' ) {
			throw new IndieAuthError( 415, ERRORS.INVALID_REQUEST, 'Obrázek se posílá jako multipart/form-data s polem file.' );
		}

		/** @type {FormData} */
		const form = await readMultipart( request, MEDIA_MAX_BYTES + MULTIPART_OVERHEAD );

		/** @type {*} */
		const token = form.get( 'access_token' );

		/** @type {Object} */
		const auth = await authorize( request, env, config, typeof token === 'string' ? token : null, [ SCOPES.MEDIA, SCOPES.CREATE ], now );

		/** @type {*} */
		const file = form.get( 'file' );

		if ( !( typeof File === 'function' && file instanceof File ) ) {
			throw invalid( 'Chybí soubor v poli file.' );
		}

		/** @type {String} */
		const location = await storeMedia( env, config, auth, file, now );

		return jsonResponse( { url: location }, 201, { ...PUBLIC_CORS, Location: location } );
	} catch ( error ) {
		if ( error instanceof IndieAuthError ) {
			return errorResponse( error, PUBLIC_CORS );
		}
		console.error( error );
		return errorResponse( new IndieAuthError( 500, ERRORS.SERVER_ERROR, 'Chyba serveru.' ), PUBLIC_CORS );
	}
};

/**
* Pages Function pro GET /api/micropub/media/<soubor> (functions/api/micropub/media/[file].js). Obrázek je veřejný
* (adresu zná aplikace a WordPress, je náhodná); na *.pages.dev taky – jen čte.
*
* @returns {Promise<Response>}
*/
export const handleMediaFileRequest = async function ( { request, env, params } )
{

	/** @type {Object} */
	const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

	if ( !configOf( env ) ) {
		return new Response( 'Publikování z aplikací není zapnuté.\n', { status: 404, headers: { ...headers, 'Content-Type': 'text/plain; charset=UTF-8' } } );
	}
	if ( request.method !== 'GET' && request.method !== 'HEAD' ) {
		return new Response( null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } } );
	}

	/** @type {String} */
	const name = String( [ params?.file ?? '' ].flat()[ 0 ] ?? '' );

	/** @type {Object|undefined} */
	const bucket = env?.[ BUCKET_BINDING ];

	/** @type {Object|null} */
	const object = MEDIA_FILE_PATTERN.test( name ) && typeof bucket?.get === 'function' ? await bucket.get( MEDIA_PREFIX + name ) : null;

	if ( !object ) {
		return new Response( 'Obrázek neexistuje.\n', { status: 404, headers: { ...headers, 'Content-Type': 'text/plain; charset=UTF-8' } } );
	}

	/** @type {String} */
	const contentType = String( object.httpMetadata?.contentType ?? '' );

	return new Response( request.method === 'HEAD' ? null : object.body, {
		status: 200,
		headers: {
			'Access-Control-Allow-Origin': '*',
			'Content-Type': IMAGE_TYPES[ contentType ] ? contentType : 'application/octet-stream',
			'Content-Length': String( object.size ),
			'Cache-Control': 'public, max-age=31536000, immutable',
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': 'default-src \'none\'; sandbox',
			'Cross-Origin-Resource-Policy': 'cross-origin',
			...object.httpEtag ? { ETag: object.httpEtag } : {},
		},
	} );
};

// -----------------------------------------------------------------------------------------------------------------------------
// GET /api/micropub/queue – příspěvky pro WordPress

/** @returns {Object} příspěvek pro WordPress */
export const postOf = function ( /** @type {Object} */ row, /** @type {Object} */ config )
{

	/** @type {*} */
	let properties = {};

	try {
		properties = JSON.parse( String( row.properties ?? '{}' ) );
	} catch {
		properties = {};
	}

	/** @type {String} */
	const path = String( row.path ?? '' );

	return {
		id: Number( row.id ),
		uid: String( row.uid ?? '' ),
		userId: String( row.user_id ?? '' ),
		clientId: String( row.client_id ?? '' ),
		path,
		url: path.startsWith( '/?' ) ? config.me : config.origin + path,
		slug: String( row.slug ?? '' ),
		status: Object.values( POST_STATUSES ).includes( row.status ) ? row.status : POST_STATUSES.DRAFT,
		published: Number( row.published ?? 0 ),
		receivedAt: Number( row.created_at ?? 0 ),
		properties: properties && typeof properties === 'object' && !Array.isArray( properties ) ? properties : {},
	};
};

/**
* Pages Function pro /api/micropub/queue (functions/api/micropub/queue.js). Jen čte – příspěvky v D1 zůstávají (cesty
* zůstávají zarezervované, WordPress si pamatuje kurzor a pozná už vytvořené podle uid).
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleQueueRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Max-Age': '600' } } );
	}
	try {
		if ( request.method !== 'GET' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, OPTIONS' } );
		}

		/** @type {String|null} */
		const token = bearerOf( request );

		if ( !token ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = options.now ?? nowSeconds();

		/** @type {URL} */
		const url = new URL( request.url );

		wordpressClaims( await verifySignedToken( token, env?.WORDPRESS_PUBLIC_KEY, url.origin, time, TOKEN_SCOPE ) );

		/** @type {Object|null} */
		const config = configOf( env ?? {} );

		if ( !config ) {
			throw new HttpError( 404, 'not-configured', 'Publikování z aplikací na webu není zapnuté – nasazení nemá proměnnou MICROPUB_ORIGIN (zapíše ji export se zapnutou volbou „Publikovat z aplikací (Micropub)“).' );
		}
		if ( !env.DB ) {
			throw new HttpError( 500, DASHBOARD_ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
		}

		/** @type {Number} */
		const after = Number( url.searchParams.get( 'after' ) ?? '0' );

		/** @type {Number} */
		const limitValue = Number( url.searchParams.get( 'limit' ) ?? String( DEFAULT_LIMIT ) );

		/** @type {Number} */
		const limit = Number.isInteger( limitValue ) && limitValue > 0 ? Math.min( limitValue, MAX_LIMIT ) : DEFAULT_LIMIT;

		/** @type {Object[]} */
		let rows;

		try {
			const result = await env.DB.prepare(
				'SELECT id, uid, user_id, client_id, path, slug, status, published, properties, created_at FROM micropub_posts WHERE id > ?1 ORDER BY id LIMIT ?2'
			).bind( Number.isSafeInteger( after ) && after > 0 ? after : 0, limit + 1 ).all();
			rows = Array.isArray( result?.results ) ? result.results : [];
		} catch ( error ) {
			console.error( error );
			throw new HttpError( 500, DASHBOARD_ERRORS.DATABASE, /no such table/i.test( String( error?.message ?? error ) )
				? 'Tabulky publikování z aplikací v D1 chybí – migrace migrations/0006_ddt_micropub.sql ještě neproběhla (spustí ji příští nasazení).'
				: shortText( error?.message ?? error ) );
		}

		/** @type {Object[]} */
		const items = rows.slice( 0, limit ).map( ( row ) => postOf( row, config ) );

		return json( {
			version: RESPONSE_VERSION,
			generatedAt: isoTime( time ),
			origin: config.origin,
			items,
			next: { after: items.at( -1 )?.id ?? ( Number.isSafeInteger( after ) && after > 0 ? after : 0 ) },
			more: rows.length > limit,
		} );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
