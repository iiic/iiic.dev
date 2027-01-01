/**
* [2026-12-04] Přijímání souborů na statickém webu do Cloudflare R2 (šablona domdocument-template, sekce „Statický web –
* přijímání souborů (Cloudflare R2)“ v Nastavení → Samostatné části a volby šablony, \FUNCTIONS\FILE_UPLOAD). Návštěvník
* pustí soubory kamkoli na stránku (drag & drop, modul js/modules/file-drop-upload.mjs) a ten je po potvrzení pošle sem:
*
*   GET  /api/upload             → { version, access, maxBytes, signedIn, user, quota } – smí návštěvník posílat soubory
*                                   (modul se ptá před odesláním, aby zbytečně neposílal soubor, který API odmítne);
*                                   [2026-12-08] quota = kolik do limitů kvóty zbývá (quotaStatus() v upload-quota.js), null =
*                                   kvóta vypnutá nebo nejde přečíst
*   POST /api/upload?name=…      tělo = obsah souboru, Content-Type = typ souboru → 201 { version, file: { name, size,
*                                   contentType, uploaded } }; soubor se uloží do R2 (vazba BUCKET_BINDING) proudově, bez
*                                   načtení do paměti Function
*
* Odpověď je vždy JSON. Chyba: { error: kód z ERRORS, message: popis } – modul podle kódu zobrazí přeložený text.
*
* Nastavení (wrangler.toml – zapisuje ho export z WordPressu, jen se zapnutou volbou a hostingem „web i API na Cloudflare
* Pages“):
*   UPLOAD_ACCESS     kdo smí soubory posílat: ACCESS_SIGNED_IN (jen přihlášení přístupovým klíčem – relace z D1,
*                     functions/_lib/session.js) nebo ACCESS_ANYONE (kdokoli); jiná hodnota nebo chybějící proměnná =
*                     přijímání vypnuté (404)
*   UPLOAD_MAX_BYTES  největší soubor v bajtech, nejvýš MAX_BYTES_LIMIT (víc Cloudflare na tarifech Free a Pro
*                     do Function nepustí – tělo požadavku nejvýš 100 MB, odpoví sám 413)
*   [[r2_buckets]] binding = "UPLOADS"  bucket R2, do kterého se soubory ukládají (název bucketu z WordPressu)
*   [2026-12-08] UPLOAD_QUOTA_STORAGE_BYTES, UPLOAD_QUOTA_MONTHLY_BYTES, UPLOAD_QUOTA_MONTHLY_OPERATIONS  kvóta: uložená data
*                     v bucketu, přijatá data a operace R2 třídy A za kalendářní měsíc (functions/_lib/upload-quota.js;
*                     chybějící proměnná = bezplatný objem R2, 0 = bez limitu). Počítadla jsou v D1 (vazba DB), takže
*                     s kvótou API bez databáze soubory nepřijme.
*
* Kam se soubor uloží: klíč KEY_PREFIX + datum (UTC) + náhodné ID + vyčištěný název souboru (cleanFileName()), takže
* se dva soubory stejného jména nikdy nepřepíšou. Metadata objektu: typ obsahu, původní název, čas přijetí, ID a jméno
* přihlášeného účtu z D1 (bez přihlášení prázdné). IP adresa ani nic dalšího o návštěvníkovi se neukládá.
* Bucket není veřejný – soubory si provozovatel stáhne z administrace Cloudflare (R2 → bucket → Objects) nebo přes
* `wrangler r2 object get`. [2026-12-31] Se zapnutou volbou „Veřejné odkazy na přijaté soubory“ dostane každý soubor hned po
* uložení tajnou adresu /R2/<token>/<název> (functions/_lib/upload-links.js). Odpověď tohoto API ji schválně neobsahuje –
* soubory smí posílat i kdokoli cizí a z webu by se stalo anonymní úložiště; adresu dostane jen provozovatel (WordPress,
* oznámení).
*
* Ochrana: požadavek POST musí mít hlavičku Origin téhož webu (cizí stránka soubor poslat nemůže, CORS API nemá),
* hlavičku Content-Length (bez ní by R2 tělo nepřijalo a velikost by nešla ověřit předem) a velikost do UPLOAD_MAX_BYTES.
* Proti zahlcení: pravidlo Rate limiting v Cloudflare pro /api/upload (functions/README.md). [2026-12-08] Proti překročení
* limitů R2: kvóta – před uložením se pro soubor zarezervuje místo, soubor, který by limit překročil, API odmítne dřív, než
* ho začne ukládat (507 storage-full, 429 monthly-…). [2026-12-04] Na jiné adrese
* než hlavní (proměnná CANONICAL_ORIGINS – *.pages.dev, adresy nasazení) API odpoví 403 wrong-host, jinak by šlo Rate
* limiting zóny obejít (functions/_lib/canonical-origin.js).
*
* [2026-12-08] Oznámení vlastníkovi webu: když je ve WordPressu zapnuté (e-mail, notifikace v prohlížeči nebo webhook –
* nastavení leží v D1, ne ve wrangler.toml, protože adresy nemají být ve veřejném repozitáři), zapíše se soubor při
* začátku ukládání do fronty (trackUpload()) a po uložení ho finishUpload() označí jako hotový. Odeslání běží po odpovědi
* přes context.waitUntil() a soubory přijaté krátce po sobě spojí do jednoho oznámení (functions/_lib/upload-notify.js).
* Chyba oznámení ani chybějící tabulky v D1 přijetí souboru nikdy nezastaví.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/file-upload.test.mjs. Popis: functions/README.md,
* „Přijímání souborů do R2“.
*/

import { getSession } from './session.js';
// [2026-12-04] soubory jen na hlavní adrese webu, ne na *.pages.dev (tam neplatí Rate limiting zóny)
import { WRONG_HOST, isCanonicalRequest, wrongHostMessage } from './canonical-origin.js';
// [2026-12-08] kvóta – uložená data, přijatá data a operace za měsíc (počítadla v D1)
import { LIMITS, QuotaExceededError, QuotaUnavailableError, commitUpload, isQuotaActive, limitsOf, quotaStatus, releaseUpload, reserveUpload } from './upload-quota.js';
// [2026-12-08] oznámení vlastníkovi webu o přijatých souborech (e-mail, notifikace, webhook – nastavení v D1)
import { abortUpload, finishUpload, trackUpload } from './upload-notify.js';
// [2026-12-31] tajný odkaz na uložený soubor (jen se zapnutou volbou ve WordPressu)
import { linkUploadedFile } from './upload-links.js';

/** @type {String} proměnná s tím, kdo smí soubory posílat (\VARS\STATIC_EXPORT::UPLOAD_ACCESS_VARIABLE) */
export const ACCESS_VARIABLE = 'UPLOAD_ACCESS';

/** @type {String} proměnná s největší velikostí souboru v bajtech (\VARS\STATIC_EXPORT::UPLOAD_MAX_BYTES_VARIABLE) */
export const MAX_BYTES_VARIABLE = 'UPLOAD_MAX_BYTES';

/** @type {String} vazba na bucket R2 (\VARS\STATIC_EXPORT::CLOUDFLARE_R2_BINDING) */
export const BUCKET_BINDING = 'UPLOADS';

/** @type {String} jen přihlášení přístupovým klíčem (\POSSIBILITIES\FILE_UPLOAD::SIGNED_IN) */
export const ACCESS_SIGNED_IN = 'signed-in';

/** @type {String} kdokoli (\POSSIBILITIES\FILE_UPLOAD::ANYONE) */
export const ACCESS_ANYONE = 'anyone';

/**
* @type {Number} bajtů – limit těla požadavku Cloudflare na tarifech Free a Pro (100 MB, developers.cloudflare.com/workers/
* platform/limits/, ověřeno 4. 12. 2026); \VARS\STATIC_EXPORT::UPLOAD_MAX_BYTES_LIMIT
*/
export const MAX_BYTES_LIMIT = 100 * 1000 * 1000;

/** @type {String} začátek klíče každého přijatého souboru v bucketu */
export const KEY_PREFIX = 'uploads/';

/** @type {String} parametr adresy s názvem souboru */
export const NAME_PARAMETER = 'name';

/** @type {Number} znaků názvu souboru v klíči (klíč R2 smí mít nejvýš 1024 bajtů) */
export const MAX_NAME_LENGTH = 200;

/** @type {String} název souboru, ze kterého po vyčištění nic nezbylo */
export const FALLBACK_NAME = 'soubor';

/** @type {String} typ obsahu, když prohlížeč žádný neposlal nebo je neplatný */
export const FALLBACK_CONTENT_TYPE = 'application/octet-stream';

/** @type {Number} verze tvaru odpovědi – změna se musí promítnout do js/modules/file-drop-upload.mjs */
export const RESPONSE_VERSION = 1;

/** @type {Object<String, String>} kódy chyb – stejné klíče má modul v textech (\FUNCTIONS\FILE_UPLOAD\moduleSettings()) */
export const ERRORS = Object.freeze( {
	DISABLED: 'upload-disabled', // 404 – přijímání je vypnuté (bez UPLOAD_ACCESS)
	METHOD_NOT_ALLOWED: 'method-not-allowed', // 405
	FORBIDDEN_ORIGIN: 'forbidden-origin', // 403 – POST bez hlavičky Origin nebo z jiného webu
	WRONG_HOST, // [2026-12-04] 403 – požadavek na jiné adrese než hlavní (CANONICAL_ORIGINS, functions/_lib/canonical-origin.js)
	SERVER_MISCONFIGURED: 'server-misconfigured', // 500 – chybí vazba UPLOADS (bucket R2), s „jen přihlášení“ i DB
	LENGTH_REQUIRED: 'length-required', // 411 – bez Content-Length
	EMPTY_FILE: 'empty-file', // 400 – soubor s 0 bajty
	FILE_TOO_LARGE: 'file-too-large', // 413 – větší než UPLOAD_MAX_BYTES (odpověď má i maxBytes)
	UNAUTHENTICATED: 'unauthenticated', // 401 – „jen přihlášení“ bez platné relace
	STORAGE_FAILED: 'storage-failed', // 502 – R2 soubor neuložil
	STORAGE_FULL: 'storage-full', // [2026-12-08] 507 – soubor by překročil kvótu uložených dat v bucketu (odpověď má i quota)
	MONTHLY_BYTES_EXCEEDED: 'monthly-transfer-exceeded', // [2026-12-08] 429 – překročil by kvótu přijatých dat za měsíc (Retry-After)
	MONTHLY_OPERATIONS_EXCEEDED: 'monthly-uploads-exceeded', // [2026-12-08] 429 – kvóta operací R2 za měsíc je vyčerpaná (Retry-After)
	QUOTA_UNAVAILABLE: 'quota-unavailable', // [2026-12-08] 503 – kvótu nejde ověřit (D1, přepočet bucketu), soubor se raději nepřijme
	SERVER_ERROR: 'server-error', // 500 – jiná chyba
} );

/** @type {Object<String, Array>} [2026-12-08] překročený limit kvóty → [ HTTP, kód chyby, text ] */
const QUOTA_ERRORS = Object.freeze( {
	[ LIMITS.STORAGE ]: [ 507, ERRORS.STORAGE_FULL, 'Úložiště webu je plné – soubor by překročil kvótu uložených dat.' ],
	[ LIMITS.MONTHLY_BYTES ]: [ 429, ERRORS.MONTHLY_BYTES_EXCEEDED, 'Web tento měsíc přijal tolik dat, kolik dovoluje kvóta.' ],
	[ LIMITS.MONTHLY_OPERATIONS ]: [ 429, ERRORS.MONTHLY_OPERATIONS_EXCEEDED, 'Web tento měsíc přijal tolik souborů, kolik dovoluje kvóta.' ],
} );

/** @type {Number} [2026-12-08] s – Retry-After u QUOTA_UNAVAILABLE (první přepočet bucketu běží jinde, D1 neodpovídá) */
const QUOTA_RETRY_SECONDS = 60;

/** Chyba s kódem HTTP a kódem pro modul (ERRORS) */
export class UploadError extends Error
{

	constructor ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ extra = {}, /** @type {Object} */ headers = {} )
	{
		super( message );
		this.status = status;
		this.code = code;
		this.extra = extra;
		this.headers = headers;
	}

}

/** @returns {Response} odpověď JSON, kterou nikdo neukládá */
const json = function ( /** @type {Object} */ data, /** @type {Number} */ status = 200, /** @type {Object} */ headers = {} )
{
	return new Response( JSON.stringify( data ), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			...headers,
		},
	} );
};

/** @returns {String|null} ACCESS_SIGNED_IN / ACCESS_ANYONE, null = přijímání vypnuté */
export const accessOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const value = String( env?.[ ACCESS_VARIABLE ] ?? '' ).trim();

	return [ ACCESS_SIGNED_IN, ACCESS_ANYONE ].includes( value ) ? value : null;
};

/** @returns {Number} největší soubor v bajtech – neplatná hodnota nebo víc než MAX_BYTES_LIMIT = MAX_BYTES_LIMIT */
export const maxBytesOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const value = String( env?.[ MAX_BYTES_VARIABLE ] ?? '' ).trim();

	/** @type {Number} */
	const bytes = /^\d{1,12}$/.test( value ) ? Number( value ) : 0;

	return bytes > 0 && bytes <= MAX_BYTES_LIMIT ? bytes : MAX_BYTES_LIMIT;
};

/**
* Název souboru do klíče a metadat: jen poslední část cesty (bez složek a „..“), bez řídicích a formátovacích znaků
* (i přepínačů směru textu – „gpj.exe“ by se dal vydávat za obrázek), bez teček na začátku, nejvýš MAX_NAME_LENGTH
* znaků (přípona zůstane). Prázdný výsledek = FALLBACK_NAME.
*
* @returns {String}
*/
export const cleanFileName = function ( /** @type {*} */ value )
{

	/** @type {String} */
	let name = typeof value === 'string' ? value.normalize( 'NFC' ) : '';

	name = name.split( /[\\/]/u ).pop() ?? '';
	// bílé znaky (i tabulátor a konec řádku) nejdřív na mezeru, teprve pak pryč ostatní řídicí a formátovací znaky
	name = name.replace( /\s+/gu, ' ' ).replace( /[\p{Cc}\p{Cf}]/gu, '' ).replace( / {2,}/g, ' ' ).trim().replace( /^[.\s]+/u, '' );

	/** @type {String[]} */
	const characters = [ ...name ];

	if ( characters.length > MAX_NAME_LENGTH ) {

		/** @type {String} */
		const extension = name.match( /\.[\p{L}\p{N}]{1,16}$/u )?.[ 0 ] ?? '';

		/** @type {Number} */
		const extensionLength = [ ...extension ].length;

		name = characters.slice( 0, MAX_NAME_LENGTH - extensionLength ).join( '' ).trimEnd() + extension;
	}
	return name === '' ? FALLBACK_NAME : name;
};

/** @returns {String} typ obsahu bez parametrů (type/subtype malými písmeny), neplatný nebo chybějící = FALLBACK_CONTENT_TYPE */
export const contentTypeOf = function ( /** @type {String|null} */ header )
{

	/** @type {String} */
	const value = String( header ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

	return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test( value ) ? value : FALLBACK_CONTENT_TYPE;
};

/** @returns {String} klíč objektu v bucketu: uploads/RRRR-MM-DD/<id>/<název> */
export const objectKeyOf = function ( /** @type {String} */ name, /** @type {Date} */ date, /** @type {String} */ id )
{
	return KEY_PREFIX + date.toISOString().slice( 0, 10 ) + '/' + id + '/' + name;
};

/** @returns {Promise<Object|null>} platná relace, null = nepřihlášený nebo v projektu chybí databáze */
const sessionOf = async function ( /** @type {Request} */ request, /** @type {Object} */ env )
{
	return env?.DB && typeof env.DB.prepare === 'function' ? getSession( request, env ) : null;
};

/** GET / HEAD – smí návštěvník posílat soubory? */
const status = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {String} */ access, /** @type {Object} */ options )
{

	/** @type {Object|null} */
	const session = access === ACCESS_SIGNED_IN ? await sessionOf( request, env ) : null;

	return json( {
		version: RESPONSE_VERSION,
		access,
		maxBytes: maxBytesOf( env ),
		signedIn: access === ACCESS_SIGNED_IN ? session !== null : null, // „kdokoli“ = relace se nezjišťuje (žádný dotaz do D1)
		user: session ? { displayName: session.user.displayName } : null,
		quota: await quotaStatus( env, Math.floor( options.now().getTime() / 1000 ) ), // [2026-12-08] null = kvóta vypnutá (pak žádný dotaz do D1)
	} );
};

/** POST – uloží tělo požadavku do R2 */
const upload = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {String} */ access, /** @type {Object} */ options )
{

	/** @type {URL} */
	const url = new URL( request.url );

	if ( request.headers.get( 'Origin' ) !== url.origin ) { // prohlížeč ji u POST posílá vždy, i na stejný web
		throw new UploadError( 403, ERRORS.FORBIDDEN_ORIGIN, 'Soubory sem smí posílat jen stránky tohoto webu.' );
	}

	/** @type {Object|undefined} */
	const bucket = env?.[ BUCKET_BINDING ];

	if ( !bucket || typeof bucket.put !== 'function' ) {
		throw new UploadError( 500, ERRORS.SERVER_MISCONFIGURED, `Chybí vazba ${ BUCKET_BINDING } na bucket R2 (wrangler.toml, viz functions/README.md).` );
	}
	if ( access === ACCESS_SIGNED_IN && !( env.DB && typeof env.DB.prepare === 'function' ) ) {
		throw new UploadError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 – bez ní nejde poznat přihlášené (wrangler.toml).' );
	}

	/** @type {String} */
	const lengthHeader = ( request.headers.get( 'Content-Length' ) ?? '' ).trim();

	if ( !/^\d{1,15}$/.test( lengthHeader ) ) {
		throw new UploadError( 411, ERRORS.LENGTH_REQUIRED, 'Požadavek musí mít hlavičku Content-Length.' );
	}

	/** @type {Number} */
	const length = Number( lengthHeader );

	/** @type {Number} */
	const maxBytes = maxBytesOf( env );

	if ( length === 0 || request.body === null ) {
		throw new UploadError( 400, ERRORS.EMPTY_FILE, 'Soubor je prázdný.' );
	}
	if ( length > maxBytes ) {
		throw new UploadError( 413, ERRORS.FILE_TOO_LARGE, `Soubor je větší než ${ maxBytes } bajtů.`, { maxBytes } );
	}

	/** @type {Object|null} */
	const session = await sessionOf( request, env ); // i u „kdokoli“ – přihlášenému se do metadat zapíše účet

	if ( access === ACCESS_SIGNED_IN && !session ) {
		throw new UploadError( 401, ERRORS.UNAUTHENTICATED, 'Soubory smí posílat jen přihlášení přístupovým klíčem.' );
	}

	/** @type {String} */
	const name = cleanFileName( url.searchParams.get( NAME_PARAMETER ) );

	/** @type {String} */
	const contentType = contentTypeOf( request.headers.get( 'Content-Type' ) );

	/** @type {Date} */
	const date = options.now();

	/** @type {String} */
	const id = options.randomId();

	/** @type {Object} [2026-12-08] limity kvóty (0 = bez limitu) */
	const limits = limitsOf( env );

	/** @type {Boolean} */
	const quota = isQuotaActive( limits );

	if ( quota && !( env.DB && typeof env.DB.batch === 'function' ) ) {
		throw new UploadError( 503, ERRORS.QUOTA_UNAVAILABLE, 'Chybí vazba DB na databázi D1 – bez ní nejde hlídat kvótu (wrangler.toml).', {}, { 'Retry-After': String( QUOTA_RETRY_SECONDS ) } );
	}

	/** @type {Object|null} [2026-12-08] místo zarezervované v kvótě (až po ověření požadavku a přihlášení – odmítnuté požadavky D1 nezatěžují) */
	let reservation = null;

	if ( quota ) {
		try {
			reservation = await reserveUpload( { db: env.DB, bucket, limits, bytes: length, time: Math.floor( date.getTime() / 1000 ), id } );
		} catch ( error ) {
			if ( error instanceof QuotaExceededError ) {

				/** @type {Array} */
				const [ httpStatus, code, message ] = QUOTA_ERRORS[ error.limit ] ?? QUOTA_ERRORS[ LIMITS.STORAGE ];

				/** @type {Number} */
				const retryAfter = Math.max( 1, error.resetsAt - Math.floor( date.getTime() / 1000 ) );

				throw new UploadError( httpStatus, code, message, { quota: { ...error.remaining, resetsAt: new Date( error.resetsAt * 1000 ).toISOString() } },
					httpStatus === 429 ? { 'Retry-After': String( retryAfter ) } : {} );
			}
			console.error( error );
			throw new UploadError( 503, ERRORS.QUOTA_UNAVAILABLE, error instanceof QuotaUnavailableError ? error.message : 'Kvótu teď nejde ověřit.', {}, { 'Retry-After': String( QUOTA_RETRY_SECONDS ) } );
		}
	}

	/** @type {Object|null} [2026-12-08] soubor ve frontě oznámení (null = oznámení vypnutá) – dokud se nahrává, oznámení za předchozí soubory dávky čeká */
	const tracking = await trackUpload( env, { id, time: Math.floor( date.getTime() / 1000 ) } );

	/** @type {String} */
	const key = objectKeyOf( name, date, id );

	/** @type {Object|null} */
	let object;

	try {
		object = await bucket.put( key, request.body, { // proudově – R2 zná délku z Content-Length
			httpMetadata: { contentType },
			customMetadata: {
				originalName: name,
				uploadedAt: date.toISOString(),
				userId: session ? String( session.user.id ) : '',
				userName: session ? String( session.user.displayName ) : '',
			},
		} );
	} catch ( error ) {
		console.error( error );
		object = null;
	}
	if ( !object ) {
		if ( reservation ) { // [2026-12-08] místo uvolnit hned, ne až po RESERVATION_SECONDS
			await releaseUpload( env.DB, reservation ).catch( ( error ) => console.error( error ) );
		}
		if ( tracking ) { // [2026-12-08] z fronty oznámení pryč – oznámení za předchozí soubory už nečeká na tento
			options.later( abortUpload( env, tracking, options.notify ) );
		}
		throw new UploadError( 502, ERRORS.STORAGE_FAILED, 'Soubor se nepodařilo uložit do R2.' );
	}
	if ( reservation ) { // [2026-12-08] soubor je uložený – chyba D1 tady odeslání nezmaří (počítadlo srovná příští přepočet bucketu)
		await commitUpload( env.DB, reservation, Number( object.size ?? length ) ).catch( ( error ) => console.error( 'Kvóta: uložený soubor se nezapočítal', error ) );
	}
	await linkUploadedFile( env, key, Math.floor( date.getTime() / 1000 ) ); // [2026-12-31] před oznámením, které odkaz posílá; chyba soubor nezmaří
	if ( tracking ) { // [2026-12-08] oznámení vlastníkovi až po odpovědi (context.waitUntil) – za celou dávku jedno
		options.later( finishUpload( env, tracking, { name, size: Number( object.size ?? length ), contentType, userName: session ? String( session.user.displayName ) : '', key }, options.notify ) );
	}
	return json( {
		version: RESPONSE_VERSION,
		file: { name, size: Number( object.size ?? length ), contentType, uploaded: date.toISOString() },
	}, 201 );
};

/**
* Obsluha /api/upload (functions/api/upload.js).
*
* @param {Object} options pro testy: now() → Date, randomId() → String, [2026-12-08] waitUntil( promise ) (jinak
*                         context.waitUntil), notify = volby oznámení ({ sleep, now, fetch } – functions/_lib/upload-notify.js)
* @returns {Promise<Response>}
*/
export const handleRequest = async function ( /** @type {Object} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Function|null} [2026-12-08] práce po odpovědi (oznámení o souboru) */
	const waitUntil = options.waitUntil ?? ( typeof context.waitUntil === 'function' ? context.waitUntil.bind( context ) : null );

	/** @type {Object} */
	const settings = {
		now: options.now ?? ( () => new Date() ),
		randomId: options.randomId ?? ( () => crypto.randomUUID() ),
		notify: options.notify ?? {}, // [2026-12-08]
		later: ( /** @type {Promise} */ promise ) => { // [2026-12-08] chyba oznámení nahrávání nikdy neshodí
			const guarded = promise.catch( ( error ) => console.error( 'Oznámení o souborech:', error ) );
			waitUntil?.( guarded );
		},
	};

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	try {

		/** @type {String|null} */
		const access = accessOf( env );

		if ( access === null ) {
			throw new UploadError( 404, ERRORS.DISABLED, 'Přijímání souborů je na tomto webu vypnuté.' );
		}
		if ( !isCanonicalRequest( request, env ) ) { // [2026-12-04] i GET – modul pak chybu ukáže hned, ne až po odeslání
			throw new UploadError( 403, ERRORS.WRONG_HOST, wrongHostMessage( env ) );
		}
		if ( request.method === 'GET' || request.method === 'HEAD' ) {
			return await status( request, env, access, settings );
		}
		if ( request.method !== 'POST' ) {
			throw new UploadError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', {}, { Allow: 'GET, HEAD, POST' } );
		}
		return await upload( request, env, access, settings );
	} catch ( error ) {
		if ( error instanceof UploadError ) {
			return json( { error: error.code, message: error.message, ...error.extra }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
