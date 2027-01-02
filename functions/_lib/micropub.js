/**
* [2026-12-11] Micropub (W3C, www.w3.org/TR/micropub/) – příspěvky a obrázky z aplikací pro statický web (šablona
* domdocument-template, README „Publikování z aplikací (Micropub a IndieAuth)“, functions/README.md stejná sekce):
*
*   GET  /api/micropub?q=config         nastavení pro aplikaci (media endpoint, typy příspěvků); q=syndicate-to → []
*   GET  /api/micropub?q=source&url=…   [2026-12-15] příspěvek k úpravě (vlastnosti h-entry, i jen vybrané – properties[])
*   POST /api/micropub                  nový příspěvek h-entry (x-www-form-urlencoded, multipart/form-data s fotkami,
*                                       nebo JSON) → 202 Accepted + Location = adresa, na které příspěvek bude;
*                                       [2026-12-15] action=update (JSON: replace / add / delete), delete, undelete → 200
*   POST /api/micropub/media            obrázek (multipart, pole „file“) do R2 → 201 Created + Location
*   GET  /api/micropub/media/<soubor>   obrázek z R2 (náhled v aplikaci; WordPress si ho při importu stáhne)
*   GET  /api/micropub/queue            přijaté příspěvky pro export WordPressu – token podepsaný WordPressem (TOKEN_SCOPE),
*                                       po stránkách od kurzoru after (ID v D1); [2026-12-15] ?kind=actions = úpravy, smazání
*                                       a obnovení; POST = WordPress zapíše, jak příspěvky vypadají (storeSources())
*
* [2026-12-15] Úpravy a mazání (fáze 2): statický web příspěvky z WordPressu nezná, proto mu je export zapíše do D1
* (micropub_sources, migrations/0007_ddt_micropub_updates.sql – vlastnosti h-entry a účty, které příspěvek smí upravit;
* nový příspěvek z aplikace tam Function zapíše hned). Z nich Function odpovídá na q=source. Úpravu, smazání nebo obnovení
* zapíše do micropub_actions, hned je promítne do micropub_sources a odpoví 200 (specifikace pro úpravy 202 nezná). WordPress
* akce provede na začátku dalšího exportu (\FUNCTIONS\MICROPUB\applyActions()) – znovu ověří, že autor příspěvek smí upravit
* nebo smazat; smazaný příspěvek jde do koše a obnovení ho vrátí do původního stavu.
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
* soubor v multipart), [2026-12-15] in-reply-to (odpověď – adresa nebo citace h-cite; export pak cíli pošle Webmention,
* functions/_lib/webmention-send.js), [2026-12-16] like-of, repost-of a bookmark-of (líbí se, sdílení, záložka – stejně jako
* odpověď, příspěvek má nejvýš jednu reakci, REACTION_PROPERTIES), published, post-status (published / draft), visibility
* (public / private, [2027-01-02] unlisted = zveřejněný bez odkazů na webu) a příkaz mp-slug. Upravit jde name, content,
* summary, category, photo, reakce, post-status a visibility (UPDATABLE_PROPERTIES). Odmítne (400): citace, RSVP, video
* a zvuk. Ostatní vlastnosti (location, syndication…) tiše vynechá.
*
* Token: přístupový token IndieAuth (functions/_lib/indieauth.js) v hlavičce Authorization: Bearer, nebo v poli
* access_token těla (specifikace chce obojí). Oprávnění create = zveřejnit, draft = jen koncept, media (nebo create) =
* obrázky, [2026-12-15] update = upravit (zveřejnit koncept navíc create), delete = smazat i obnovit, undelete = obnovit.
* Upravit a smazat smí jen účet, kterému to dovolí WordPress (sloupec editors). Limity: USER_DAILY_POSTS a DAILY_POSTS
* příspěvků, USER_DAILY_MEDIA obrázků a USER_DAILY_ACTIONS úprav za 24 h; obrázky do MEDIA_MAX_BYTES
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
	{ type: 'reply', name: 'Odpověď' }, // [2026-12-15]
	{ type: 'like', name: 'Líbí se' }, // [2026-12-16]
	{ type: 'repost', name: 'Sdílení' },
	{ type: 'bookmark', name: 'Záložka' },
] );

/** @type {Number} [2026-12-15] adres, na které příspěvek odpovídá (in-reply-to) – WordPress má pro odpověď jedno pole; [2026-12-16] stejně u každé reakce */
export const MAX_IN_REPLY_TO = 1;

/**
* @type {Object<String, Object>} [2026-12-16] reakce na stránku jiného webu (\POSSIBILITIES\REACTION_KIND, \VARS\REACTIONS::PROPERTIES):
* vlastnost mf2 → { label (do hlášek), slug (začátek adresy příspěvku bez názvu a textu), alone (smí být bez názvu, textu
* a fotky – odpověď ne) }. Příspěvek má nejvýš jednu reakci s jednou adresou.
*/
export const REACTION_PROPERTIES = Object.freeze( {
	'in-reply-to': Object.freeze( { label: 'odpověď', slug: 'odpoved', alone: false } ),
	'like-of': Object.freeze( { label: 'označení „líbí se“', slug: 'libi-se', alone: true } ),
	'repost-of': Object.freeze( { label: 'sdílení', slug: 'sdileni', alone: true } ),
	'bookmark-of': Object.freeze( { label: 'záložka', slug: 'zalozka', alone: true } ),
} );

/** @type {String[]} [2026-12-15] vlastnosti, které jde upravit (action=update) – ostatní úprava odmítne; [2026-12-16] + like-of, repost-of, bookmark-of */
export const UPDATABLE_PROPERTIES = Object.freeze( [ 'name', 'content', 'summary', 'category', 'photo', ...Object.keys( REACTION_PROPERTIES ), 'post-status', 'visibility' ] );

/** @type {Set<String>} [2026-12-15] vlastnosti s jednou hodnotou – add je jen tam, kde zatím hodnota není */
const SINGLE_PROPERTIES = new Set( [ 'name', 'content', 'summary', ...Object.keys( REACTION_PROPERTIES ), 'post-status', 'visibility' ] );

/** @type {Object} [2026-12-15] akce Micropubu (vlastnost action) */
export const ACTIONS = Object.freeze( {
	UPDATE: 'update',
	DELETE: 'delete',
	UNDELETE: 'undelete',
} );

/** @type {Number} [2026-12-15] úprav, smazání a obnovení od jednoho autora za 24 h */
export const USER_DAILY_ACTIONS = 200;

/** @type {Object} [2026-12-15] druhy fronty pro WordPress (parametr kind na /api/micropub/queue, \VARS\MICROPUB::QUEUE_KIND_…) */
export const QUEUE_KINDS = Object.freeze( {
	POSTS: 'posts',
	ACTIONS: 'actions',
} );

/** @type {Number} [2026-12-15] bajtů těla zápisu stavu příspěvků z WordPressu (POST /api/micropub/queue) */
export const SOURCES_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** @type {Number} [2026-12-15] příspěvků v jednom zápisu (\VARS\MICROPUB::SOURCES_PER_REQUEST) */
export const SOURCES_MAX_ITEMS = 200;

/** @type {Number} [2026-12-15] bajtů vlastností jednoho příspěvku v D1 (hodnota v D1 má nejvýš 2 MB) */
export const SOURCE_MAX_BYTES = 1000 * 1000;

/** @type {Number} [2026-12-15] účtů, které smí jeden příspěvek upravit */
const MAX_EDITORS = 50;

/** @type {Object} [2026-12-15] klíče micropub_state */
export const STATE = Object.freeze( {
	REVISION: 'sources_revision', // náhodné ID stavu ve WordPressu – jiné = WordPress zapíše všechny příspěvky znovu
	SYNCED_AT: 'sources_synced_at',
} );

/** @type {Object} vlastnosti, které web zatím neumí (potřebují jiný typ obsahu); [2026-12-15] odpovědi (in-reply-to) už umí, [2026-12-16] lajky, sdílení a záložky taky */
const UNSUPPORTED_PROPERTIES = Object.freeze( {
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
* @returns {Object} { type, properties: { název: [ hodnoty ] }, commands, action, url, update (null – úpravy jsou jen v JSON),
*   accessToken, form: true }
*/
export const requestOfForm = function ( /** @type {Iterable} */ entries )
{

	/** @type {Object} */
	const result = { type: 'h-entry', properties: {}, commands: {}, action: null, url: '', update: null, accessToken: null, form: true };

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
			result.url = textOf( value ); // [2026-12-15] adresa příspěvku pro action=delete / undelete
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
	if ( typeof data.action === 'string' ) { // [2026-12-15] úprava, smazání, obnovení: { action, url, replace, add, delete }
		return {
			type: '',
			properties: {},
			commands: {},
			action: data.action,
			url: typeof data.url === 'string' ? data.url : '',
			update: { replace: data.replace, add: data.add, delete: data.delete },
			accessToken: typeof data.access_token === 'string' ? data.access_token : null,
			form: false,
		};
	}

	/** @type {Object} */
	const result = { type: Array.isArray( data.type ) && typeof data.type[ 0 ] === 'string' ? data.type[ 0 ] : '', properties: {}, commands: {}, action: null, url: '', update: null, accessToken: typeof data.access_token === 'string' ? data.access_token : null, form: false };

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

/** @returns {*} první hodnota vlastnosti (undefined = žádná) */
const firstOf = ( /** @type {*} */ values ) => Array.isArray( values ) ? values[ 0 ] : undefined;

/*
	[2026-12-15] Kontroly jednotlivých vlastností h-entry – stejné pro nový příspěvek i úpravu (action=update). Každá dostane
	pole hodnot z žádosti a vrátí pole zkontrolovaných hodnot ([] = vlastnost hodnotu nemá), nebo vyhodí IndieAuthError.
	Do 15. 12. 2026 byly kontroly přímo v entryOf().
*/

/** @returns {String[]} název (jeden řádek) */
export const nameOf = function ( /** @type {*} */ values )
{

	/** @type {String} */
	const name = textOf( firstOf( values ) ).replace( /\s+/g, ' ' ).trim();

	if ( [ ...name ].length > MAX_NAME_LENGTH ) {
		throw invalid( `Název je delší než ${ MAX_NAME_LENGTH } znaků.` );
	}
	return name === '' ? [] : [ name ];
};

/** @returns {Array} obsah: [ text ] nebo [ { html, value? } ] */
export const contentOf = function ( /** @type {*} */ values )
{

	/** @type {*} */
	const content = firstOf( values );

	if ( typeof content === 'string' ) {
		return textOf( content ).trim() !== '' ? [ textOf( content ) ] : [];
	}
	if ( content && typeof content === 'object' && !( typeof File === 'function' && content instanceof File ) ) {
		if ( typeof content.html === 'string' && content.html.trim() !== '' ) {
			return [ { html: textOf( content.html ), ...typeof content.value === 'string' ? { value: textOf( content.value ) } : {} } ];
		}
		if ( typeof content.value === 'string' && content.value.trim() !== '' ) {
			return [ textOf( content.value ) ];
		}
		return [];
	}
	if ( content !== undefined ) {
		throw invalid( 'Obsah (content) musí být text nebo { html }.' );
	}
	return [];
};

/** @returns {String[]} shrnutí */
export const summaryOf = function ( /** @type {*} */ values )
{

	/** @type {String} */
	const summary = textOf( firstOf( values ) ).trim();

	return summary === '' ? [] : [ summary ];
};

/** @returns {String[]} rubriky a štítky (bez opakování; adresa = označená osoba h-card – web ji zatím nepoužije) */
export const categoriesOf = function ( /** @type {*} */ values )
{

	/** @type {String[]} */
	const categories = [];

	for ( const value of Array.isArray( values ) ? values : [] ) {

		/** @type {String} */
		const category = textOf( value ).replace( /\s+/g, ' ' ).trim();

		if ( category === '' || photoUrlOf( category ) ) {
			continue;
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
	return categories;
};

/**
* Fotky: adresa, { value, alt }, nebo soubor z multipart (jen u nového příspěvku – allowFiles).
*
* @returns {Object[]} [ { value, alt, file? } ] – soubor se do R2 nahraje až po kontrole všeho ostatního
*/
export const photosOf = function ( /** @type {*} */ values, /** @type {Boolean} */ allowFiles )
{

	/** @type {Array} */
	const list = Array.isArray( values ) ? values : [];

	if ( list.length > MAX_PHOTOS ) {
		throw invalid( `Příspěvek má víc než ${ MAX_PHOTOS } fotek.` );
	}

	/** @type {Object[]} */
	const photos = [];

	for ( const value of list ) {
		if ( typeof File === 'function' && value instanceof File ) {
			if ( !allowFiles ) {
				throw invalid( 'Fotka v úpravě musí být adresa – soubor pošlete nejdřív na media endpoint.' );
			}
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
	return photos;
};

/** @returns {Array} fotky v mf2: adresa, nebo { value, alt } */
const photoValues = ( /** @type {Object[]} */ photos ) => photos.map( ( photo ) => photo.alt === '' ? photo.value : { value: photo.value, alt: photo.alt } );

/**
* [2026-12-15] Odpověď: adresa příspěvku, na který příspěvek odpovídá – text, { value }, nebo citace h-cite
* { type: [ 'h-cite' ], properties: { url: [ … ] } } (z citace web použije jen adresu). [2026-12-16] Stejně každá reakce
* (REACTION_PROPERTIES) – property = její vlastnost.
*
* @returns {String[]}
*/
export const reactionUrlsOf = function ( /** @type {*} */ values, /** @type {String} */ property = 'in-reply-to' )
{

	/** @type {Boolean} */
	const reply = property === 'in-reply-to';

	/** @type {String[]} */
	const urls = [];

	for ( const value of Array.isArray( values ) ? values : [] ) {

		/** @type {*} */
		const candidate = value && typeof value === 'object' ? ( Array.isArray( value.properties?.url ) ? value.properties.url[ 0 ] : value.value ) : value;

		/** @type {String|null} */
		const url = photoUrlOf( candidate );

		if ( !url ) {
			throw invalid( reply
				? 'Odpověď (in-reply-to) musí být adresa http(s) příspěvku, na který odpovídáte.'
				: `Vlastnost ${ property } (${ REACTION_PROPERTIES[ property ]?.label ?? property }) musí být adresa http(s) stránky.` );
		}
		if ( !urls.includes( url ) ) {
			urls.push( url );
		}
	}
	if ( urls.length > MAX_IN_REPLY_TO ) {
		throw invalid( reply
			? `Příspěvek může odpovídat jen na ${ MAX_IN_REPLY_TO } adresu (in-reply-to).`
			: `Příspěvek může mít jen ${ MAX_IN_REPLY_TO } adresu ve vlastnosti ${ property }.` );
	}
	return urls;
};

/** @returns {String[]} [2026-12-15] adresa odpovědi (in-reply-to) – reactionUrlsOf() */
export const inReplyToOf = ( /** @type {*} */ values ) => reactionUrlsOf( values, 'in-reply-to' );

/**
* [2026-12-16] Reakce příspěvku (vlastnosti z REACTION_PROPERTIES s hodnotou) – víc než jedna = 400.
*
* @returns {String[]} [] nebo [ vlastnost ]
*/
export const reactionsOf = function ( /** @type {Object} */ properties )
{

	/** @type {String[]} */
	const found = Object.keys( REACTION_PROPERTIES ).filter( ( name ) => Array.isArray( properties?.[ name ] ) && properties[ name ].length > 0 );

	if ( found.length > 1 ) {
		throw invalid( `Příspěvek může reagovat jen jedním způsobem – má ${ found.join( ', ' ) }.` );
	}
	return found;
};

/** @returns {String[]} [ 'published' ] nebo [ 'draft' ] */
export const postStatusOf = function ( /** @type {*} */ values )
{

	/** @type {String} */
	const status = textOf( firstOf( values ) ).trim();

	if ( status !== '' && ![ 'published', 'draft' ].includes( status ) ) {
		throw invalid( 'post-status musí být published nebo draft.' );
	}
	return status === '' ? [] : [ status ];
};

/** @type {String[]} [2027-01-02] + unlisted: šablona umí článek, na který z webu nic nevede (\FUNCTIONS\UNLISTED) */
const VISIBILITIES = Object.freeze( [ 'public', 'unlisted', 'private' ] );

/** @returns {String[]} jedna z VISIBILITIES, [] = neuvedená */
export const visibilityOf = function ( /** @type {*} */ values )
{

	/** @type {String} */
	const visibility = textOf( firstOf( values ) ).trim();

	if ( visibility !== '' && !VISIBILITIES.includes( visibility ) ) {
		throw invalid( 'visibility musí být public, unlisted nebo private.' );
	}
	return visibility === '' ? [] : [ visibility ];
};

/** @type {Object<String, Function>} [2026-12-15] kontrola hodnot každé upravitelné vlastnosti (UPDATABLE_PROPERTIES) */
const PROPERTY_CHECKS = Object.freeze( {
	name: nameOf,
	content: contentOf,
	summary: summaryOf,
	category: categoriesOf,
	photo: ( /** @type {*} */ values ) => photoValues( photosOf( values, false ) ),
	...Object.fromEntries( Object.keys( REACTION_PROPERTIES ).map( ( name ) => [ name, ( /** @type {*} */ values ) => reactionUrlsOf( values, name ) ] ) ), // [2026-12-16] všechny reakce
	'post-status': postStatusOf,
	visibility: visibilityOf,
} );

/**
* Zkontroluje a převede vlastnosti h-entry na tvar, který dostane WordPress. Soubory (File z multipart) ve vlastnosti photo
* nahraje storeFile( file ) → adresa.
*
* @returns {Promise<Object>} { properties (mf2: name, content, summary, category, photo, in-reply-to, published, post-status,
*   visibility – vždy pole), status, published (sekundy), slugSource, visibility } – vyhodí IndieAuthError
*/
export const entryOf = async function ( /** @type {Object} */ request, /** @type {Object} */ { now, draftOnly, storeFile } )
{
	if ( request.action !== null && request.action !== '' ) {
		throw invalid( `Akce „${ shortText( request.action ) }“ nový příspěvek nevytváří.` );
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

	/** @type {Object} */
	const result = {};

	for ( const [ name, values ] of [
		[ 'name', nameOf( properties.name ) ],
		[ 'content', contentOf( properties.content ) ],
		[ 'summary', summaryOf( properties.summary ) ],
		[ 'category', categoriesOf( properties.category ) ],
		...Object.keys( REACTION_PROPERTIES ).map( ( name ) => [ name, reactionUrlsOf( properties[ name ], name ) ] ), // [2026-12-15] odpovědi, [2026-12-16] všechny reakce
	] ) {
		if ( values.length ) {
			result[ name ] = values;
		}
	}

	/** @type {String[]} [2026-12-16] nejvýš jedna reakce */
	const reactions = reactionsOf( result );

	/** @type {Object[]} */
	const photos = photosOf( properties.photo, true );

	if ( !result.name && !result.content && !photos.length && !reactions.some( ( name ) => REACTION_PROPERTIES[ name ].alone ) ) {
		throw invalid( reactions.length ? 'Odpověď nemá text, název ani fotku.' : 'Příspěvek nemá název, obsah ani fotku.' );
	}

	/** @type {Number} */
	let published = now;

	/** @type {String} */
	const publishedText = textOf( firstOf( properties.published ) ).trim();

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
	const postStatus = postStatusOf( properties[ 'post-status' ] )[ 0 ] ?? 'published';

	/** @type {String} */
	const status = postStatus === 'draft' || draftOnly ? POST_STATUSES.DRAFT : POST_STATUSES.PUBLISH;

	result[ 'post-status' ] = [ status === POST_STATUSES.DRAFT ? 'draft' : 'published' ];

	/** @type {String} */
	const visibility = visibilityOf( properties.visibility )[ 0 ] ?? 'public';

	result.visibility = [ visibility ];

	for ( const photo of photos ) { // vše ostatní je v pořádku – teď soubory do R2
		if ( photo.file ) {
			photo.value = await storeFile( photo.file );
		}
	}
	if ( photos.length ) {
		result.photo = photoValues( photos );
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
		slugSource: [ slugCommand, result.name?.[ 0 ] ?? '', firstWords( contentText ), result.summary?.[ 0 ] ?? '' ].find( ( text ) => slugOf( text ) !== '' ) ?? '',
		slugPrefix: reactions.length ? REACTION_PROPERTIES[ reactions[ 0 ] ].slug : 'prispevek', // [2026-12-16] adresa reakce bez názvu a textu: libi-se-<datum>…
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-15] Úpravy (action=update) a stav příspěvků pro q=source

/** @returns {Boolean} stejná hodnota vlastnosti? (fotka podle adresy, text přesně, jiný objekt podle JSON) */
const sameValue = function ( /** @type {*} */ a, /** @type {*} */ b )
{

	/** @type {Function} */
	const key = ( /** @type {*} */ value ) => typeof value === 'string'
		? value
		: ( value && typeof value === 'object' && typeof value.value === 'string' && !( 'html' in value ) ? value.value : JSON.stringify( value ) );

	return key( a ) === key( b );
};

/** @returns {Boolean} má vlastnost aspoň jednu hodnotu? */
const hasValues = ( /** @type {*} */ values ) => Array.isArray( values ) && values.length > 0;

/**
* Provede operace úpravy na vlastnostech (v pořadí replace, add, delete jako ostatní servery Micropubu). Původní objekt
* nemění.
*
* @param {Object} operations { replace: { název: [ hodnoty ] }, add: { … }, delete: { název: true | [ hodnoty ] } }
* @returns {Object} nové vlastnosti
*/
export const applyOperations = function ( /** @type {Object} */ properties, /** @type {Object} */ operations )
{

	/** @type {Object} */
	const result = JSON.parse( JSON.stringify( properties && typeof properties === 'object' ? properties : {} ) );

	for ( const [ name, values ] of Object.entries( operations?.replace ?? {} ) ) {
		if ( hasValues( values ) ) {
			result[ name ] = values;
		} else {
			delete result[ name ];
		}
	}
	for ( const [ name, values ] of Object.entries( operations?.add ?? {} ) ) {

		/** @type {Array} */
		const current = Array.isArray( result[ name ] ) ? result[ name ] : [];

		result[ name ] = [ ...current, ...values.filter( ( value ) => !current.some( ( existing ) => sameValue( existing, value ) ) ) ];
	}
	for ( const [ name, values ] of Object.entries( operations?.delete ?? {} ) ) {
		if ( values === true ) {
			delete result[ name ];
			continue;
		}

		/** @type {Array} */
		const remaining = ( Array.isArray( result[ name ] ) ? result[ name ] : [] ).filter( ( existing ) => !values.some( ( value ) => sameValue( existing, value ) ) );

		if ( remaining.length ) {
			result[ name ] = remaining;
		} else {
			delete result[ name ];
		}
	}
	return result;
};

/**
* Zkontroluje úpravu z aplikace ({ replace, add, delete } podle odstavce 3.4 specifikace) proti současným vlastnostem.
*
* @returns {Object} { operations (zkontrolované hodnoty – dostane je WordPress), properties (vlastnosti po úpravě) } – vyhodí IndieAuthError
*/
export const updateOf = function ( /** @type {Object|null} */ update, /** @type {Object} */ current )
{

	/** @type {Object} */
	const { replace, add, delete: remove } = update ?? {};

	if ( replace === undefined && add === undefined && remove === undefined ) {
		throw invalid( 'Úprava musí mít replace, add nebo delete.' );
	}

	/** @type {Function} */
	const isObject = ( /** @type {*} */ value ) => value !== null && typeof value === 'object' && !Array.isArray( value );

	/** @type {Function} */
	const checkName = function ( /** @type {String} */ name ) {
		if ( UPDATABLE_PROPERTIES.includes( name ) ) {
			return;
		}
		throw invalid( name === 'published'
			? 'Čas zveřejnění (published) web upravit neumí.'
			: [ 'url', 'mp-slug', 'slug' ].includes( name )
				? 'Adresu příspěvku úprava nezmění.'
				: `Vlastnost ${ shortText( name ) } web upravit neumí (umí ${ UPDATABLE_PROPERTIES.join( ', ' ) }).` );
	};

	/** @type {Object} */
	const operations = { replace: {}, add: {}, delete: {} };

	if ( replace !== undefined ) {
		if ( !isObject( replace ) ) {
			throw invalid( 'replace musí být objekt { vlastnost: [ hodnoty ] }.' );
		}
		for ( const [ name, values ] of Object.entries( replace ) ) {
			checkName( name );
			if ( !Array.isArray( values ) ) {
				throw invalid( `Hodnoty vlastnosti ${ name } v replace musí být pole.` );
			}
			operations.replace[ name ] = PROPERTY_CHECKS[ name ]( values.slice( 0, 100 ) );
		}
	}
	if ( add !== undefined ) {
		if ( !isObject( add ) ) {
			throw invalid( 'add musí být objekt { vlastnost: [ hodnoty ] }.' );
		}
		for ( const [ name, values ] of Object.entries( add ) ) {
			checkName( name );
			if ( !Array.isArray( values ) || !values.length ) {
				throw invalid( `Hodnoty vlastnosti ${ name } v add musí být neprázdné pole.` );
			}
			if ( SINGLE_PROPERTIES.has( name ) && hasValues( current?.[ name ] ) ) {
				throw invalid( `Vlastnost ${ name } už hodnotu má – na změnu použijte replace.` );
			}

			/** @type {Array} */
			const checked = PROPERTY_CHECKS[ name ]( values.slice( 0, 100 ) );

			if ( checked.length ) {
				operations.add[ name ] = checked;
			}
		}
	}
	if ( remove !== undefined ) {
		if ( Array.isArray( remove ) ) {
			for ( const name of remove ) {
				if ( typeof name !== 'string' ) {
					throw invalid( 'delete musí být pole názvů vlastností, nebo objekt { vlastnost: [ hodnoty ] }.' );
				}
				checkName( name );
				operations.delete[ name ] = true;
			}
		} else if ( isObject( remove ) ) {
			for ( const [ name, values ] of Object.entries( remove ) ) {
				checkName( name );
				if ( !Array.isArray( values ) ) {
					throw invalid( `Hodnoty vlastnosti ${ name } v delete musí být pole.` );
				}
				operations.delete[ name ] = values.slice( 0, 100 ).map( ( value ) => {
					if ( name === 'photo' ) {
						return photoUrlOf( value && typeof value === 'object' ? value.value : value ) ?? textOf( value );
					}
					return name === 'category' ? textOf( value ).replace( /\s+/g, ' ' ).trim() : value;
				} );
			}
		} else {
			throw invalid( 'delete musí být pole názvů vlastností, nebo objekt { vlastnost: [ hodnoty ] }.' );
		}
	}
	for ( const section of [ 'replace', 'add', 'delete' ] ) {
		if ( !Object.keys( operations[ section ] ).length ) {
			delete operations[ section ];
		}
	}
	if ( !Object.keys( operations ).length ) {
		throw invalid( 'Úprava nic nemění.' );
	}

	/** @type {Object} */
	const properties = applyOperations( current, operations );

	/** @type {String[]} [2026-12-16] nejvýš jedna reakce i po úpravě */
	const reactions = reactionsOf( properties );

	if ( !hasValues( properties.name ) && !hasValues( properties.content ) && !hasValues( properties.photo ) && !reactions.some( ( name ) => REACTION_PROPERTIES[ name ].alone ) ) {
		throw invalid( 'Po úpravě by příspěvek neměl název, obsah ani fotku.' );
	}
	if ( ( properties.category ?? [] ).length > MAX_CATEGORIES ) {
		throw invalid( `Příspěvek by měl víc než ${ MAX_CATEGORIES } rubrik a štítků.` );
	}
	if ( ( properties.photo ?? [] ).length > MAX_PHOTOS ) {
		throw invalid( `Příspěvek by měl víc než ${ MAX_PHOTOS } fotek.` );
	}
	for ( const name of reactions ) { // [2026-12-16] každá reakce, dřív jen in-reply-to
		if ( properties[ name ].length > MAX_IN_REPLY_TO ) {
			throw invalid( `Příspěvek může mít jen ${ MAX_IN_REPLY_TO } adresu ve vlastnosti ${ name }.` );
		}
	}
	return { operations, properties };
};

/** @returns {String} adresa jako klíč micropub_sources: bez fragmentu, %xx velkými písmeny; '' = jiný web nebo neplatná adresa */
export const sourceKeyOf = function ( /** @type {*} */ value, /** @type {Object} */ config )
{
	if ( typeof value !== 'string' || value.length > MAX_URL_LENGTH ) {
		return '';
	}
	try {

		/** @type {URL} */
		const url = new URL( value.trim() );

		if ( url.origin !== config.origin ) {
			return '';
		}
		url.hash = '';
		return url.href.replace( /%[0-9a-f]{2}/gi, ( match ) => match.toUpperCase() );
	} catch {
		return '';
	}
};

/** @type {String} sloupce micropub_sources */
const SOURCE_COLUMNS = 'SELECT url, uid, post_id, editors, properties, deleted FROM micropub_sources';

/** @returns {*} JSON z D1 (fallback při neplatném) */
const parsedJson = function ( /** @type {*} */ text, /** @type {*} */ fallback )
{
	try {
		return JSON.parse( String( text ) );
	} catch {
		return fallback;
	}
};

/** @returns {Object} řádek micropub_sources → { url, uid, postId, editors, properties, deleted } */
export const sourceOf = function ( /** @type {Object} */ row )
{

	/** @type {*} */
	const editors = parsedJson( row.editors, [] );

	/** @type {*} */
	const properties = parsedJson( row.properties, {} );

	return {
		url: String( row.url ),
		uid: String( row.uid ?? '' ),
		postId: Number( row.post_id ?? 0 ),
		editors: Array.isArray( editors ) ? editors.filter( ( id ) => typeof id === 'string' ) : [],
		properties: properties && typeof properties === 'object' && !Array.isArray( properties ) ? properties : {},
		deleted: Number( row.deleted ?? 0 ) === 1,
	};
};

/**
* Příspěvek podle adresy z aplikace: přesně, s lomítkem na konci i bez, a předpovězená adresa příspěvku z aplikace, který
* WordPress převzal pod jinou adresou (slug byl obsazený).
*
* @returns {Promise<Object|null>} sourceOf() – vyhodí IndieAuthError (databáze)
*/
export const findSource = async function ( /** @type {Object} */ db, /** @type {Object} */ config, /** @type {*} */ value )
{

	/** @type {String} */
	const key = sourceKeyOf( value, config );

	if ( key === '' ) {
		return null;
	}

	/** @type {URL} */
	const url = new URL( key );

	/** @type {String[]} */
	const keys = [ key ];

	if ( url.search === '' && url.pathname !== '/' ) {
		keys.push( url.pathname.endsWith( '/' ) ? key.slice( 0, -1 ) : key + '/' );
	}
	try {
		for ( const candidate of keys ) {

			/** @type {Object|null} */
			const row = await db.prepare( SOURCE_COLUMNS + ' WHERE url = ?1' ).bind( candidate ).first();

			if ( row ) {
				return sourceOf( row );
			}
		}

		/** @type {Object|null} */
		const post = await db.prepare( 'SELECT uid FROM micropub_posts WHERE path = ?1' ).bind( url.pathname + url.search ).first();

		if ( post ) {

			/** @type {Object|null} */
			const row = await db.prepare( SOURCE_COLUMNS + ' WHERE uid = ?1 ORDER BY post_id DESC LIMIT 1' ).bind( post.uid ).first();

			if ( row ) {
				return sourceOf( row );
			}
		}
	} catch ( error ) {
		throw databaseError( error );
	}
	return null;
};

/**
* Odpověď na q=source (odstavec 3.7.2 specifikace): bez properties[] celý příspěvek s typem, jinak jen vyžádané vlastnosti.
*
* @returns {Object}
*/
export const sourceResponseOf = function ( /** @type {Object} */ source, /** @type {String[]} */ requested )
{

	/** @type {Object} */
	const properties = { ...source.properties, url: [ source.url ] };

	if ( requested.length ) {
		return { properties: Object.fromEntries( requested.filter( ( name ) => Object.hasOwn( properties, name ) ).map( ( name ) => [ name, properties[ name ] ] ) ) };
	}
	return { type: [ 'h-entry' ], properties };
};

/**
* Zapíše nový příspěvek z aplikace do micropub_sources (q=source a úpravy ještě před převzetím do WordPressu). Chyba se jen
* zapíše do protokolu – příspěvek je přijatý i tak.
*
* @returns {Promise<void>}
*/
const recordNewSource = async function ( /** @type {Object} */ db, /** @type {Object} */ { url, uid, userId, properties }, /** @type {Number} */ now )
{
	try {
		await db.prepare( 'INSERT INTO micropub_sources ( url, uid, post_id, editors, properties, deleted, updated_at ) VALUES ( ?1, ?2, 0, ?3, ?4, 0, ?5 ) ON CONFLICT ( url ) DO UPDATE SET uid = excluded.uid, post_id = 0, editors = excluded.editors, properties = excluded.properties, deleted = 0, updated_at = excluded.updated_at' )
			.bind( url, uid, JSON.stringify( [ userId ] ), JSON.stringify( properties ), now ).run();
	} catch ( error ) {
		console.error( 'Micropub: nový příspěvek nejde zapsat do micropub_sources (q=source a úpravy ho neuvidí do dalšího exportu)', error );
	}
};

/** @returns {Promise<Boolean>} je adresa obsazená příspěvkem z WordPressu, o kterém Function ví (export ho ještě nemusel nasadit)? */
const sourceExists = async function ( /** @type {Object} */ db, /** @type {String} */ url )
{
	try {
		return !!await db.prepare( 'SELECT 1 AS taken FROM micropub_sources WHERE url = ?1' ).bind( url ).first();
	} catch {
		return false; // tabulka ještě není (migrace 0007) – stačí kontrola souborů webu
	}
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

		base = `${ entry.slugPrefix ?? 'prispevek' }-${ parts.year }-${ parts.monthnum }-${ parts.day }-${ parts.hour }${ parts.minute }`; // [2026-12-16] reakce: libi-se-…, sdileni-…, zalozka-…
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
			// [2026-12-15] + příspěvek z WordPressu, o kterém Function ví ze stavu příspěvků (export ho ještě nemusel nasadit)
			if ( taken || await assetExists( env.ASSETS, config.origin + path ) || await sourceExists( env.DB, sourceKeyOf( config.origin + path, config ) ) ) {
				continue;
			}
		}
		try {

			/** @type {Object|null} */
			const row = await env.DB.prepare(
				'INSERT INTO micropub_posts ( uid, user_id, client_id, path, slug, status, published, properties, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 ) RETURNING id'
			).bind( uid, auth.userId, auth.clientId, path, slug, entry.status, entry.published, properties, now ).first();

			// [2026-12-15] q=source a úpravy ještě před převzetím do WordPressu (adresa bez předpovědi = /?micropub=uid)
			await recordNewSource( env.DB, { url: sourceKeyOf( config.origin + path, config ), uid, userId: auth.userId, properties: entry.properties }, now );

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
	q: [ 'config', 'syndicate-to', 'source' ], // [2026-12-15] + source
} );

/** @type {Object<String, String[]>} [2026-12-15] oprávnění akcí (stačí jedno) */
const ACTION_SCOPES = Object.freeze( {
	[ ACTIONS.UPDATE ]: [ SCOPES.UPDATE ],
	[ ACTIONS.DELETE ]: [ SCOPES.DELETE ],
	[ ACTIONS.UNDELETE ]: [ SCOPES.UNDELETE, SCOPES.DELETE ],
} );

/** @returns {IndieAuthError} adresa, kterou web nezná */
const unknownSource = ( /** @type {Object} */ config, /** @type {String} */ value ) => invalid( sourceKeyOf( value, config ) === ''
	? `Adresa ${ shortText( value ) || '(prázdná)' } není adresa příspěvku na ${ config.origin }/.`
	: `Příspěvek ${ shortText( value ) } web nezná. Příspěvky napsané ve WordPressu Function uvidí po dalším exportu statického webu.` );

/**
* [2026-12-15] Úprava, smazání nebo obnovení příspěvku (odstavce 3.4 a 3.5 specifikace). Function akci zapíše do
* micropub_actions pro WordPress a hned ji promítne do micropub_sources (q=source ukáže příspěvek po úpravě). Na webu se
* změna projeví s dalším exportem – specifikace 202 Accepted pro úpravy nezná, proto 200 se zprávou.
*
* @returns {Promise<Response>} – vyhodí IndieAuthError
*/
export const handleAction = async function ( /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Object} */ auth, /** @type {Object} */ parsed, /** @type {Number} */ now )
{

	/** @type {String} */
	const value = textOf( parsed.url ).trim();

	if ( value === '' ) {
		throw invalid( 'Chybí adresa příspěvku (url).' );
	}

	/** @type {Object|null} */
	const source = await findSource( env.DB, config, value );

	if ( !source ) {
		throw unknownSource( config, value );
	}
	if ( !source.editors.includes( auth.userId ) ) {
		throw new IndieAuthError( 403, ERRORS.FORBIDDEN, 'Tento účet příspěvek upravit ani smazat nesmí (ve WordPressu k tomu nemá oprávnění).' );
	}
	if ( parsed.action === ACTIONS.DELETE && source.deleted ) {
		return jsonResponse( { status: 'unchanged', url: source.url, message: 'Příspěvek už je smazaný.' }, 200, PUBLIC_CORS );
	}
	if ( parsed.action === ACTIONS.UNDELETE && !source.deleted ) {
		return jsonResponse( { status: 'unchanged', url: source.url, message: 'Příspěvek smazaný není.' }, 200, PUBLIC_CORS );
	}
	if ( parsed.action === ACTIONS.UPDATE && source.deleted ) {
		throw invalid( 'Příspěvek je smazaný – nejdřív ho obnovte (action=undelete).' );
	}

	/** @type {Object} */
	let operations = {};

	/** @type {Object} */
	let properties = source.properties;

	if ( parsed.action === ACTIONS.UPDATE ) {
		( { operations, properties } = updateOf( parsed.update, source.properties ) );

		/** @type {Boolean} zveřejnění konceptu – jako nový příspěvek potřebuje oprávnění create */
		const publishes = [ operations.replace, operations.add ].some( ( section ) => section?.[ 'post-status' ]?.[ 0 ] === 'published' ) && source.properties[ 'post-status' ]?.[ 0 ] === 'draft';

		if ( publishes && !auth.scopes.has( SCOPES.CREATE ) ) {
			throw new IndieAuthError( 403, ERRORS.INSUFFICIENT_SCOPE, 'Zveřejnit koncept smí jen aplikace s oprávněním create.', { 'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="create"' } );
		}
		properties = { ...properties, updated: [ isoTime( now ) ] };
	}
	if ( await countSince( env.DB, 'SELECT COUNT(*) AS count FROM micropub_actions WHERE user_id = ?1 AND created_at > ?2', [ auth.userId, now - DAY_SECONDS ] ) >= USER_DAILY_ACTIONS ) {
		throw new IndieAuthError( 429, ERRORS.TOO_MANY, `Za posledních 24 hodin přišlo z tohoto účtu ${ USER_DAILY_ACTIONS } úprav a smazání – víc web nepřijme.`, { 'Retry-After': '3600' } );
	}
	try {
		await env.DB.batch( [
			env.DB.prepare( 'INSERT INTO micropub_actions ( url, uid, post_id, user_id, client_id, action, operations, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 )' )
				.bind( source.url, source.uid, source.postId, auth.userId, auth.clientId, parsed.action, JSON.stringify( operations ), now ),
			env.DB.prepare( 'UPDATE micropub_sources SET properties = ?2, deleted = ?3, updated_at = ?4 WHERE url = ?1' )
				.bind( source.url, JSON.stringify( properties ), parsed.action === ACTIONS.DELETE ? 1 : ( parsed.action === ACTIONS.UNDELETE ? 0 : Number( source.deleted ) ), now ),
		] );
	} catch ( error ) {
		throw databaseError( error );
	}
	return jsonResponse( {
		status: 'accepted',
		url: source.url,
		message: {
			[ ACTIONS.UPDATE ]: 'Úprava přijata – na webu se projeví s příštím exportem statického webu (q=source ji ukazuje už teď).',
			[ ACTIONS.DELETE ]: 'Příspěvek smazán – z webu zmizí s příštím exportem statického webu. WordPress ho dá do koše, obnovit ho jde akcí undelete.',
			[ ACTIONS.UNDELETE ]: 'Příspěvek obnoven – na web se vrátí s příštím exportem statického webu.',
		}[ parsed.action ],
	}, 200, PUBLIC_CORS );
};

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

			/** @type {Object} */
			const auth = await authorize( request, env, config, url.searchParams.get( 'access_token' ), [], now );

			/** @type {String} */
			const query = url.searchParams.get( 'q' ) ?? '';

			if ( query === 'config' ) {
				return jsonResponse( configResponseOf( env, config ), 200, PUBLIC_CORS );
			}
			if ( query === 'syndicate-to' ) {
				return jsonResponse( { 'syndicate-to': [] }, 200, PUBLIC_CORS );
			}
			if ( query === 'source' ) { // [2026-12-15] příspěvek k úpravě (odstavec 3.7.2 specifikace)

				/** @type {String} */
				const value = url.searchParams.get( 'url' ) ?? '';

				if ( value === '' ) {
					throw invalid( 'Chybí adresa příspěvku (url).' );
				}

				/** @type {Object|null} */
				const source = await findSource( env.DB, config, value );

				if ( !source ) {
					throw unknownSource( config, value );
				}
				if ( !source.editors.includes( auth.userId ) ) {
					throw new IndieAuthError( 403, ERRORS.FORBIDDEN, 'Tento účet příspěvek upravovat nesmí (ve WordPressu k tomu nemá oprávnění).' );
				}
				if ( source.deleted ) {
					throw invalid( 'Příspěvek je smazaný – obnoví ho action=undelete.' );
				}

				/** @type {String[]} */
				const requested = [ ...new Set( [ ...url.searchParams.getAll( 'properties[]' ), ...url.searchParams.getAll( 'properties' ) ] ) ].filter( ( name ) => name !== '' ).slice( 0, 50 );

				return jsonResponse( sourceResponseOf( source, requested ), 200, PUBLIC_CORS );
			}
			throw invalid( `Neznámý dotaz q=${ shortText( query ) } – web umí q=config, q=syndicate-to a q=source.` );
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

		if ( parsed.action !== null && parsed.action !== '' ) { // [2026-12-15] úprava, smazání, obnovení
			if ( !Object.values( ACTIONS ).includes( parsed.action ) ) {
				throw invalid( `Neznámá akce „${ shortText( parsed.action ) }“ – web umí update, delete a undelete.` );
			}
			if ( parsed.action === ACTIONS.UPDATE && parsed.form ) {
				throw invalid( 'Úpravy (action=update) se posílají jako JSON (application/json) – formulář je podle specifikace Micropub nemá.' );
			}
			return await handleAction( env, config, await authorize( request, env, config, parsed.accessToken, ACTION_SCOPES[ parsed.action ], now ), parsed, now );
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
// /api/micropub/queue – fronta pro WordPress (export): nové příspěvky, [2026-12-15] akce a zápis stavu příspěvků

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

/** @returns {Object} [2026-12-15] akce pro WordPress */
export const actionOf = ( /** @type {Object} */ row ) => ( {
	id: Number( row.id ),
	url: String( row.url ?? '' ),
	uid: String( row.uid ?? '' ),
	postId: Number( row.post_id ?? 0 ),
	userId: String( row.user_id ?? '' ),
	clientId: String( row.client_id ?? '' ),
	action: String( row.action ?? '' ),
	operations: ( ( value ) => value && typeof value === 'object' && !Array.isArray( value ) ? value : {} )( parsedJson( row.operations, {} ) ),
	createdAt: Number( row.created_at ?? 0 ),
} );

/** @returns {HttpError} chyba databáze pro WordPress (chybějící tabulky = migrace ještě neproběhla) */
const queueDatabaseError = function ( /** @type {*} */ error )
{
	console.error( error );

	/** @type {String} */
	const message = String( error?.message ?? error );

	return new HttpError( 500, DASHBOARD_ERRORS.DATABASE, /no such table/i.test( message )
		? `Tabulky publikování z aplikací v D1 chybí – migrace migrations/${ /micropub_(?:sources|actions|state)/.test( message ) ? '0007_ddt_micropub_updates.sql' : '0006_ddt_micropub.sql' } ještě neproběhla (spustí ji příští nasazení).`
		: shortText( message ) );
};

/** @returns {HttpError} neplatný zápis stavu od WordPressu */
const badSources = ( /** @type {String} */ message ) => new HttpError( 400, 'invalid-request', message );

/**
* [2026-12-15] Zkontroluje jeden příspěvek ze zápisu stavu (WordPress posílá { url, uid, postId, editors, properties, deleted }).
*
* @returns {Object} { url (klíč), uid, postId, editors, properties, deleted (0/1) } – vyhodí HttpError
*/
export const sourceItemOf = function ( /** @type {*} */ item, /** @type {Object} */ config )
{
	if ( !item || typeof item !== 'object' || Array.isArray( item ) ) {
		throw badSources( 'Položka sources musí být objekt.' );
	}

	/** @type {String} */
	const url = sourceKeyOf( item.url, config );

	if ( url === '' ) {
		throw badSources( `Adresa ${ shortText( item.url ) } není na ${ config.origin }/.` );
	}
	if ( !Number.isSafeInteger( item.postId ) || item.postId <= 0 ) {
		throw badSources( `${ url }: postId musí být kladné celé číslo.` );
	}
	if ( typeof item.uid !== 'string' || ( item.uid !== '' && !/^[A-Za-z0-9-]{8,64}$/.test( item.uid ) ) ) {
		throw badSources( `${ url }: neplatné uid.` );
	}
	if ( !Array.isArray( item.editors ) || item.editors.length > MAX_EDITORS || item.editors.some( ( id ) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test( id ) ) ) {
		throw badSources( `${ url }: editors musí být pole ID účtů.` );
	}
	if ( !item.properties || typeof item.properties !== 'object' || Array.isArray( item.properties ) ) {
		throw badSources( `${ url }: properties musí být objekt.` );
	}
	if ( typeof item.deleted !== 'boolean' ) {
		throw badSources( `${ url }: deleted musí být true nebo false.` );
	}
	if ( new TextEncoder().encode( JSON.stringify( item.properties ) ).length > SOURCE_MAX_BYTES ) {
		throw badSources( `${ url }: vlastnosti mají víc než ${ SOURCE_MAX_BYTES } bajtů.` );
	}
	return { url, uid: item.uid, postId: item.postId, editors: [ ...new Set( item.editors ) ], properties: item.properties, deleted: item.deleted ? 1 : 0 };
};

/**
* [2026-12-15] Zápis stavu příspěvků z WordPressu (POST /api/micropub/queue, \FUNCTIONS\MICROPUB\pushSources()):
*
*   { version, revision, appliedAction, reset, sources: [ { url, uid, postId, editors, properties, deleted } ], removed: [ adresy ] }
*
* reset = první dávka úplného zápisu (smaže příspěvky z WordPressu, nové z aplikací zůstanou); removed = adresy, které
* WordPress zapsal dřív a příspěvek už pod nimi není. Akce s ID nad appliedAction WordPress ještě neprovedl – promítnou se
* znovu do zapsaných vlastností, jinak by stav z exportu úpravu z aplikace na chvíli vrátil. Řádek stejného příspěvku pod
* jinou adresou (předpovězená adresa, změněný slug) se smaže. Pár příkazů D1 bez ohledu na počet příspěvků (json_each).
*
* @returns {Promise<Object>} { stored, removed, replayed } – vyhodí HttpError
*/
export const storeSources = async function ( /** @type {Object} */ db, /** @type {Object} */ config, /** @type {*} */ data, /** @type {Number} */ now )
{
	if ( !data || typeof data !== 'object' || data.version !== RESPONSE_VERSION ) {
		throw badSources( `Zápis stavu příspěvků musí mít version ${ RESPONSE_VERSION }.` );
	}
	if ( typeof data.revision !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test( data.revision ) ) {
		throw badSources( 'Chybí revision (náhodné ID stavu ve WordPressu).' );
	}
	if ( !Number.isSafeInteger( data.appliedAction ) || data.appliedAction < 0 ) {
		throw badSources( 'appliedAction musí být nezáporné celé číslo.' );
	}
	if ( !Array.isArray( data.sources ) || data.sources.length > SOURCES_MAX_ITEMS ) {
		throw badSources( `sources musí být pole nejvýš ${ SOURCES_MAX_ITEMS } příspěvků.` );
	}
	if ( !Array.isArray( data.removed ) || data.removed.length > 1000 || data.removed.some( ( url ) => typeof url !== 'string' ) ) {
		throw badSources( 'removed musí být pole adres (nejvýš 1000).' );
	}

	/** @type {Object[]} */
	const items = data.sources.map( ( item ) => sourceItemOf( item, config ) );

	/** @type {String[]} */
	const removed = data.removed.map( ( url ) => sourceKeyOf( url, config ) ).filter( ( url ) => url !== '' && !items.some( ( item ) => item.url === url ) );

	/** @type {Number} */
	let replayed = 0;

	try {

		/** @type {Object[]} */
		const pending = items.length ? ( await db.prepare( 'SELECT id, url, uid, post_id, action, operations FROM micropub_actions WHERE id > ?1 ORDER BY id LIMIT 1000' ).bind( data.appliedAction ).all() ).results ?? [] : [];

		for ( const row of pending ) {

			/** @type {Object} */
			const action = actionOf( row );

			for ( const item of items ) {
				if ( item.url !== action.url && !( action.uid !== '' && action.uid === item.uid ) && !( action.postId > 0 && action.postId === item.postId ) ) {
					continue;
				}
				if ( action.action === ACTIONS.UPDATE ) {
					item.properties = applyOperations( item.properties, action.operations );
				} else {
					item.deleted = action.action === ACTIONS.DELETE ? 1 : 0;
				}
				replayed++;
			}
		}

		/** @type {String} */
		const json = JSON.stringify( items );

		/** @type {Object[]} */
		const statements = [];

		if ( data.reset === true ) {
			statements.push( db.prepare( 'DELETE FROM micropub_sources WHERE post_id > 0' ) );
		}
		if ( items.length ) {
			statements.push(
				db.prepare( `DELETE FROM micropub_sources WHERE url NOT IN ( SELECT json_extract( value, '$.url' ) FROM json_each( ?1 ) )
					AND ( ( post_id > 0 AND post_id IN ( SELECT json_extract( value, '$.postId' ) FROM json_each( ?1 ) ) )
						OR ( uid != '' AND uid IN ( SELECT json_extract( value, '$.uid' ) FROM json_each( ?1 ) ) ) )` ).bind( json ),
				db.prepare( `INSERT INTO micropub_sources ( url, uid, post_id, editors, properties, deleted, updated_at )
					SELECT json_extract( value, '$.url' ), json_extract( value, '$.uid' ), json_extract( value, '$.postId' ), json_extract( value, '$.editors' ), json_extract( value, '$.properties' ), json_extract( value, '$.deleted' ), ?2
					FROM json_each( ?1 ) WHERE true
					ON CONFLICT ( url ) DO UPDATE SET uid = excluded.uid, post_id = excluded.post_id, editors = excluded.editors, properties = excluded.properties, deleted = excluded.deleted, updated_at = excluded.updated_at` ).bind( json, now )
			);
		}
		if ( removed.length ) {
			statements.push( db.prepare( 'DELETE FROM micropub_sources WHERE post_id > 0 AND url IN ( SELECT value FROM json_each( ?1 ) )' ).bind( JSON.stringify( removed ) ) );
		}
		for ( const [ key, value ] of [ [ STATE.REVISION, data.revision ], [ STATE.SYNCED_AT, String( now ) ] ] ) {
			statements.push( db.prepare( 'INSERT INTO micropub_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( key ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at' ).bind( key, value, now ) );
		}
		await db.batch( statements );
	} catch ( error ) {
		throw queueDatabaseError( error );
	}
	return { stored: items.length, removed: removed.length, replayed };
};

/**
* Pages Function pro /api/micropub/queue (functions/api/micropub/queue.js) – jen s tokenem podepsaným WordPressem:
*
*   GET  ?after=…&limit=…               nové příspěvky z aplikací (kind=posts, výchozí). Jen čte – příspěvky v D1 zůstávají
*                                       (cesty zůstávají zarezervované, WordPress si pamatuje kurzor a pozná už vytvořené podle uid).
*   GET  ?kind=actions&after=…&limit=…  [2026-12-15] úpravy, smazání a obnovení z aplikací + sourcesRevision (revize stavu v D1)
*   POST (JSON)                         [2026-12-15] zápis stavu příspěvků z WordPressu (storeSources())
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleQueueRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' } } );
	}
	try {
		if ( request.method !== 'GET' && request.method !== 'POST' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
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
		if ( request.method === 'POST' ) {

			/** @type {String|null} */
			const body = await limitedBody( request, SOURCES_MAX_BODY_BYTES );

			if ( body === null ) {
				throw new HttpError( 413, 'invalid-request', `Zápis stavu je větší než ${ SOURCES_MAX_BODY_BYTES } bajtů – WordPress ho má posílat po menších dávkách.` );
			}

			/** @type {*} */
			let data;

			try {
				data = JSON.parse( body );
			} catch {
				throw badSources( 'Tělo není platný JSON.' );
			}
			return json( { version: RESPONSE_VERSION, ...await storeSources( env.DB, config, data, time ) } );
		}

		/** @type {Number} */
		const after = Number( url.searchParams.get( 'after' ) ?? '0' );

		/** @type {Number} */
		const cursor = Number.isSafeInteger( after ) && after > 0 ? after : 0;

		/** @type {Number} */
		const limitValue = Number( url.searchParams.get( 'limit' ) ?? String( DEFAULT_LIMIT ) );

		/** @type {Number} */
		const limit = Number.isInteger( limitValue ) && limitValue > 0 ? Math.min( limitValue, MAX_LIMIT ) : DEFAULT_LIMIT;

		/** @type {String} */
		const kind = url.searchParams.get( 'kind' ) ?? QUEUE_KINDS.POSTS;

		if ( !Object.values( QUEUE_KINDS ).includes( kind ) ) {
			throw new HttpError( 400, 'invalid-request', `Neznámý druh fronty kind=${ shortText( kind ) }.` );
		}

		/** @type {Object[]} */
		let rows;

		/** @type {String} */
		let revision = '';

		try {
			if ( kind === QUEUE_KINDS.ACTIONS ) {

				/** @type {Object[]} */
				const [ actionRows, stateRows ] = ( await env.DB.batch( [
					env.DB.prepare( 'SELECT id, url, uid, post_id, user_id, client_id, action, operations, created_at FROM micropub_actions WHERE id > ?1 ORDER BY id LIMIT ?2' ).bind( cursor, limit + 1 ),
					env.DB.prepare( 'SELECT value FROM micropub_state WHERE key = ?1' ).bind( STATE.REVISION ),
				] ) ).map( ( result ) => Array.isArray( result?.results ) ? result.results : [] );

				rows = actionRows;
				revision = String( stateRows[ 0 ]?.value ?? '' );
			} else {
				const result = await env.DB.prepare(
					'SELECT id, uid, user_id, client_id, path, slug, status, published, properties, created_at FROM micropub_posts WHERE id > ?1 ORDER BY id LIMIT ?2'
				).bind( cursor, limit + 1 ).all();
				rows = Array.isArray( result?.results ) ? result.results : [];
			}
		} catch ( error ) {
			throw queueDatabaseError( error );
		}

		/** @type {Object[]} */
		const items = rows.slice( 0, limit ).map( ( row ) => kind === QUEUE_KINDS.ACTIONS ? actionOf( row ) : postOf( row, config ) );

		return json( {
			version: RESPONSE_VERSION,
			generatedAt: isoTime( time ),
			origin: config.origin,
			...kind === QUEUE_KINDS.ACTIONS ? { kind, sourcesRevision: revision } : {},
			items,
			next: { after: items.at( -1 )?.id ?? cursor },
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
