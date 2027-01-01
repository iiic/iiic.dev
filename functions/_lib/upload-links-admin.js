/**
* [2026-12-31] Přijaté soubory a jejich tajné odkazy pro WordPress – /api/dashboard/uploads (trasa functions/api/dashboard/
* uploads.js). Šablona domdocument-template: nástroj Nástroje → Přijaté soubory, PHP \FUNCTIONS\UPLOAD_LINKS, modul
* js/modules/admin-tool-received-files.mjs. Odkazy samotné: functions/_lib/upload-links.js.
*
*   GET ?offset=0                          → soubory v bucketu od nejnovějšího, PAGE_SIZE na stránku: { version, generatedAt,
*                                             links: { active, origin }, files: [ { key, name, size, contentType, uploadedAt,
*                                             userName, link: { url, createdAt } | null } ], offset, pageSize, total, since }
*                                             since = null: vypsané jsou všechny; jinak je v bucketu přes LIST_PAGES × LIST_LIMIT
*                                             souborů a výpis obsahuje jen soubory od tohoto dne
*   POST { action: 'create', key }         → odkaz na soubor; má-li už nějaký, dostane novou adresu a stará přestane platit
*                                             → { version, key, link }
*   POST { action: 'revoke', key }         → zruší odkaz (soubor zůstane) → { version, key, link: null }
*
* Přístup jen s krátkodobým tokenem podepsaným WordPressem (stejný klíč a tvar jako /api/dashboard, scope TOKEN_SCOPE). Volá ho
* prohlížeč administrátora na <projekt>.pages.dev (ADMIN_API_PATHS ve functions/_lib/zone-settings.js), do databáze WordPressu
* se nic neukládá. Odpověď JSON s CORS pro všechny (bez cookies), chyba { error, message }.
*
* Údaj TOOL_CLAIM v tokenu = adresa nástroje ve WordPressu: uloží se do D1 (upload_notify.links_url) a oznámení o nových
* souborech na ni pak odkazují (functions/_lib/upload-notify.js).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/upload-links.test.mjs. Popis: functions/README.md,
* „Odkazy na přijaté soubory“.
*/

import {
	ERRORS as DASHBOARD_ERRORS,
	HttpError,
	isoTime,
	json,
	numberOf,
	shortText,
	stringOf,
	verifySignedToken,
	wordpressClaims,
} from './dashboard.js';
import { recordOperations } from './upload-quota.js';
import { BUCKET_BINDING, KEYS_LIMIT, KEY_PREFIX, createLink, fileNameOf, isObjectKey, linksOriginOf, readLinks, revokeLink } from './upload-links.js';

/** @type {String} \VARS\UPLOAD_LINKS::TOKEN_SCOPE */
export const TOKEN_SCOPE = 'ddt-upload-links';

/** @type {String} údaj tokenu s adresou nástroje ve WordPressu (\VARS\UPLOAD_LINKS::TOOL_CLAIM) */
export const TOOL_CLAIM = 'tool';

/** @type {Number} tvar odpovědi – modul ve WordPressu (admin-tool-received-files.mjs) jiný odmítne */
export const RESPONSE_VERSION = 1;

/** @type {Number} souborů v jedné odpovědi */
export const PAGE_SIZE = KEYS_LIMIT;

/** @type {Number} objektů na stránku výpisu bucketu (nejvíc, co R2 dovolí) */
export const LIST_LIMIT = 1000;

/** @type {Number} stránek výpisu bucketu – každá je operace třídy A */
export const LIST_PAGES = 5;

/** @type {Number} dní, které se vypíšou z bucketu s víc než LIST_PAGES × LIST_LIMIT soubory */
export const RECENT_DAYS = 30;

/** @type {Number} znaků adresy nástroje */
const TOOL_URL_LIMIT = 500;

/** @type {Object<String, String>} kódy chyb – texty má modul ve WordPressu (\FUNCTIONS\UPLOAD_LINKS\getTexts()) */
export const ERRORS = Object.freeze( {
	...DASHBOARD_ERRORS,
	INVALID_REQUEST: 'invalid-request', // 400 – neplatné tělo, akce nebo klíč souboru
	FILE_MISSING: 'file-missing', // 404 – soubor už v bucketu není
	LINKS_OFF: 'links-off', // 409 – odkazy jsou v nasazené verzi webu vypnuté
} );

/** @type {Object<String, String>} */
const CORS_PREFLIGHT = Object.freeze( {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type',
	'Access-Control-Max-Age': '600',
} );

/** @returns {Promise<*>} výsledek práce s D1; chybějící tabulka (migrace 0019) = NOT_MIGRATED, jiná chyba = DATABASE */
const withDatabase = async function ( /** @type {Promise} */ work )
{
	try {
		return await work;
	} catch ( error ) {
		console.error( error );
		if ( /no such table/i.test( String( error?.message ?? error ) ) ) {
			throw new HttpError( 503, ERRORS.NOT_MIGRATED, 'Tabulka odkazů v D1 chybí – migrace 0019_ddt_upload_links.sql ještě neproběhla (spustí ji workflow při nasazení).' );
		}
		throw new HttpError( 503, ERRORS.DATABASE, 'Databáze D1 neodpověděla: ' + shortText( error?.message ?? error ) );
	}
};

/** @returns {Promise<*>} výsledek práce s bucketem, chyba = BUCKET */
const withBucket = async function ( /** @type {Promise} */ work )
{
	try {
		return await work;
	} catch ( error ) {
		console.error( error );
		throw new HttpError( 502, ERRORS.BUCKET, 'Bucket R2 neodpověděl: ' + shortText( error?.message ?? error ) );
	}
};

/** @returns {Promise<Object>} { objects, pages, complete } – nejvýš LIST_PAGES stránek výpisu bucketu */
const listObjects = async function ( /** @type {Object} */ bucket, /** @type {Object} */ options = {} )
{

	/** @type {Object[]} */
	const objects = [];

	/** @type {String|null} */
	let cursor = null;

	let pages = 0;

	do {

		/** @type {Object} */
		const page = await bucket.list( { prefix: KEY_PREFIX, limit: LIST_LIMIT, include: [ 'httpMetadata', 'customMetadata' ], ...options, ...( cursor ? { cursor } : {} ) } );

		pages++;
		objects.push( ...page.objects );
		cursor = page.truncated && page.cursor ? page.cursor : null;
	} while ( cursor !== null && pages < LIST_PAGES );
	return { objects, pages, complete: cursor === null };
};

/** @returns {Number} čas uložení objektu (ms) */
const uploadedAt = ( /** @type {Object} */ object ) => new Date( object.uploaded ).getTime() || 0;

/** GET – stránka souborů od nejnovějšího i s odkazy */
const buildList = async function ( /** @type {Object} */ env, /** @type {Object} */ bucket, /** @type {Number} */ offset, /** @type {Number} */ time )
{

	/** @type {Object} */
	let list = await withBucket( listObjects( bucket ) );

	/** @type {Number} */
	let operations = list.pages;

	/** @type {String|null} */
	let since = null;

	if ( !list.complete ) { // výpis jde podle klíče = od nejstaršího dne, nejnovější soubory by v něm chyběly
		since = isoTime( time - RECENT_DAYS * 86400 ).slice( 0, 10 );
		list = await withBucket( listObjects( bucket, { startAfter: KEY_PREFIX + since } ) );
		operations += list.pages;
	}
	await recordOperations( env.DB, time, operations ).catch( () => null ); // bez tabulek kvóty (migrace 0002) nic

	/** @type {Object[]} */
	const objects = list.objects.filter( ( object ) => isObjectKey( object.key ) ).sort( ( a, b ) => uploadedAt( b ) - uploadedAt( a ) || ( a.key < b.key ? -1 : 1 ) );

	/** @type {Object[]} */
	const page = objects.slice( offset, offset + PAGE_SIZE );

	/** @type {Map<String, Object>} */
	const links = await withDatabase( readLinks( env, page.map( ( object ) => object.key ) ) );

	return {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		links: { active: linksOriginOf( env ) !== null, origin: linksOriginOf( env ) ?? '' },
		files: page.map( ( object ) => ( {
			key: object.key,
			name: fileNameOf( object.key ),
			size: numberOf( object.size ),
			contentType: stringOf( object.httpMetadata?.contentType ),
			uploadedAt: isoTime( uploadedAt( object ) / 1000 ),
			userName: stringOf( object.customMetadata?.userName ),
			link: linkOf( links.get( object.key ) ),
		} ) ),
		offset,
		pageSize: PAGE_SIZE,
		total: objects.length,
		since,
	};
};

/** @returns {Object|null} odkaz do odpovědi */
const linkOf = ( /** @type {Object|undefined} */ link ) => link ? { url: link.url, createdAt: isoTime( link.createdAt ) } : null;

/** POST – vytvoří, vymění nebo zruší odkaz na soubor */
const changeLink = async function ( /** @type {Object} */ env, /** @type {Object} */ bucket, /** @type {*} */ data, /** @type {Number} */ time )
{

	/** @type {String} */
	const key = stringOf( data?.key );

	if ( !isObjectKey( key ) ) {
		throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Chybí platný klíč přijatého souboru (key).' );
	}
	switch ( data.action ) {
		case 'create': {

			/** @type {String|null} */
			const origin = linksOriginOf( env );

			if ( origin === null ) {
				throw new HttpError( 409, ERRORS.LINKS_OFF, 'Odkazy na přijaté soubory jsou v nasazené verzi webu vypnuté.' );
			}
			if ( !await withBucket( bucket.head( key ) ) ) {
				throw new HttpError( 404, ERRORS.FILE_MISSING, 'Soubor už v bucketu není.' );
			}
			return { version: RESPONSE_VERSION, key, link: linkOf( await withDatabase( createLink( env.DB, origin, key, time ) ) ) };
		}
		case 'revoke':
			await withDatabase( revokeLink( env.DB, key ) );
			return { version: RESPONSE_VERSION, key, link: null };
		default:
			throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Neznámá akce (create, revoke).' );
	}
};

/** Uloží adresu nástroje z tokenu pro oznámení o nových souborech; chyba (chybějící migrace) výpis nezastaví */
const rememberTool = async function ( /** @type {Object} */ db, /** @type {*} */ value )
{
	try {

		/** @type {URL} */
		const url = new URL( stringOf( value ) );

		if ( [ 'https:', 'http:' ].includes( url.protocol ) && url.username === '' && url.href.length <= TOOL_URL_LIMIT ) {
			await db.prepare( 'UPDATE upload_notify SET links_url = ?1 WHERE id = 1 AND links_url <> ?1' ).bind( url.href ).run();
		}
	} catch ( error ) {
		console.error( 'Adresa nástroje Přijaté soubory se neuložila:', error );
	}
};

/**
* Pages Function pro /api/dashboard/uploads (functions/api/dashboard/uploads.js).
*
* @param {Object} options pro testy: now() → s
* @returns {Promise<Response>}
*/
export const handleUploadsRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	try {
		if ( request.method === 'OPTIONS' ) { // předběžný dotaz CORS (hlavičky Authorization a Content-Type)
			return new Response( null, { status: 204, headers: CORS_PREFLIGHT } );
		}
		if ( ![ 'GET', 'POST' ].includes( request.method ) ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {URL} */
		const url = new URL( request.url );

		/** @type {Number} */
		const time = options.now?.() ?? Math.floor( Date.now() / 1000 );

		/** @type {Object} */
		const claims = await verifySignedToken( match[ 1 ], env.WORDPRESS_PUBLIC_KEY, url.origin, time, TOKEN_SCOPE );

		wordpressClaims( claims ); // neplatná hodnota v tokenu = 401

		if ( typeof env[ BUCKET_BINDING ]?.list !== 'function' ) {
			throw new HttpError( 503, ERRORS.NOT_CONFIGURED, `Běžící nasazení nemá vazbu ${ BUCKET_BINDING } na bucket R2 – přijímání souborů je ve WordPressu vypnuté, nebo export se zapnutým přijímáním ještě není nasazený.` );
		}
		if ( typeof env.DB?.batch !== 'function' ) {
			throw new HttpError( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml).' );
		}
		if ( request.method === 'POST' ) {
			return json( await changeLink( env, env[ BUCKET_BINDING ], await request.json().catch( () => null ), time ) );
		}
		await rememberTool( env.DB, claims[ TOOL_CLAIM ] );

		/** @type {String} */
		const offset = url.searchParams.get( 'offset' ) ?? '0';

		return json( await buildList( env, env[ BUCKET_BINDING ], /^\d{1,6}$/.test( offset ) ? Number( offset ) : 0, time ) );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
