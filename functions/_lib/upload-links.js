/**
* [2026-12-31] Tajné odkazy na soubory přijaté přes /api/upload (šablona domdocument-template, volba „Veřejné odkazy na
* přijaté soubory“ v sekci „Statický web – přijímání souborů (Cloudflare R2)“, \FUNCTIONS\UPLOAD_LINKS):
*
*   GET, HEAD  /R2/<token>/<název souboru>   vydá soubor z bucketu R2 každému, kdo adresu zná (trasa functions/R2/[[path]].js)
*
* Odkaz vznikne hned po uložení souboru (createLink() volá functions/_lib/upload.js), adresu dostane jen provozovatel webu:
* ukáže ji nástroj Nástroje → Přijaté soubory ve WordPressu (functions/_lib/upload-links-admin.js) a je v oznámení o novém
* souboru (functions/_lib/upload-notify.js). Odpověď /api/upload ji neobsahuje – soubory smí posílat i kdokoli cizí a web by
* se jinak stal anonymním úložištěm.
*
* Nastavení (wrangler.toml, zapisuje export z WordPressu jen se zapnutou volbou): ORIGIN_VARIABLE = hlavní adresa webu. Bez ní
* se odkazy nevytvářejí a i dřívější odpoví 404. Odkazy jsou v D1 (migrace 0019_ddt_upload_links.sql): token je 128 náhodných
* bitů, z obsahu ani názvu souboru ho odvodit nejde; název v adrese je jen pro čtení (jiný se přesměruje na správný).
*
* Soubory jsou od cizích lidí a vydávají se na stejné doméně, na které běží přihlašování, proto:
*   - prohlížeč zobrazí jen typy z INLINE_TYPES a prostý text, všechno ostatní (HTML, SVG, skripty…) jen stáhne,
*   - X-Content-Type-Options: nosniff a Content-Security-Policy se sandbox: ani zobrazený soubor nemůže nic spustit a nemá
*     přístup k ničemu na doméně. Video a zvuk otevřené přímo v prohlížeči proto potřebují media-src a povolený CORS
*     (ověřeno v Chromu 159 a Firefoxu, PDF také),
*   - vyhledávače adresu neuloží (X-Robots-Tag), stránka otevřená ze souboru ji nedostane (Referrer-Policy),
*   - Cache-Control: private, no-cache – soubor se neukládá v síti Cloudflare a prohlížeč se vždy zeptá (304), takže zrušený
*     odkaz přestane platit hned.
* Tajné adresy nepatří do statistik ani hlášení, které končí ve WordPressu: isLinkPath() a maskLinkPath() používají
* dashboard-referrers.js, dashboard-security.js a browser-reports.js.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/upload-links.test.mjs. Popis: functions/README.md,
* „Odkazy na přijaté soubory“.
*/

import { isCanonicalRequest } from './canonical-origin.js';

/** @type {String} proměnná [vars]: hlavní adresa webu https://doména (\VARS\UPLOAD_LINKS::ORIGIN_VARIABLE); bez ní odkazy vypnuté */
export const ORIGIN_VARIABLE = 'UPLOAD_LINKS_ORIGIN';

/** @type {String} vazba na bucket R2 (BUCKET_BINDING v upload.js – ten importuje tento soubor, import odtud by byl kruhový) */
export const BUCKET_BINDING = 'UPLOADS';

/** @type {String} začátek klíče přijatého souboru (KEY_PREFIX v upload.js) – odkaz na nic jiného z bucketu udělat nejde */
export const KEY_PREFIX = 'uploads/';

/** @type {String} začátek adresy odkazu – složka functions/R2/ */
export const PATH_PREFIX = '/R2/';

/** @type {Number} bajtů náhodné tajné části adresy */
export const TOKEN_BYTES = 16;

/** @type {RegExp} tajná část adresy */
export const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

/** @type {Number} klíčů v jednom dotazu (D1 dovolí nejvýš 100 parametrů) */
export const KEYS_LIMIT = 50;

/** @type {Set<String>} typy, které prohlížeč zobrazí – nic z nich neumí spustit skript; SVG a HTML sem nepatří */
export const INLINE_TYPES = new Set( [
	'image/apng', 'image/avif', 'image/bmp', 'image/gif', 'image/heic', 'image/heif', 'image/jpeg', 'image/jxl', 'image/png', 'image/tiff', 'image/vnd.microsoft.icon', 'image/webp', 'image/x-icon',
	'audio/aac', 'audio/flac', 'audio/mp3', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/opus', 'audio/wav', 'audio/webm', 'audio/x-flac', 'audio/x-m4a', 'audio/x-wav',
	'video/mp4', 'video/mpeg', 'video/ogg', 'video/quicktime', 'video/webm', 'video/x-m4v', 'video/x-matroska',
	'application/pdf',
] );

/** @type {String} typ souboru, který se jen stáhne */
const DOWNLOAD_TYPE = 'application/octet-stream';

/** @type {Number} s – Retry-After, když neodpoví D1 nebo R2 */
const RETRY_SECONDS = 30;

/** @type {Object<String, String>} hlavičky každé odpovědi trasy /R2/ */
const COMMON_HEADERS = Object.freeze( {
	'Access-Control-Allow-Origin': '*', // bez cookies; v režimu sandbox prohlížeč čte video a zvuk jako cizí stránka
	'Cross-Origin-Resource-Policy': 'cross-origin',
	'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; sandbox",
	'X-Content-Type-Options': 'nosniff',
	'X-Robots-Tag': 'noindex, nofollow, noarchive',
	'Referrer-Policy': 'no-referrer',
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Adresy

/** @returns {String|null} hlavní adresa webu bez lomítka na konci, null = odkazy jsou vypnuté */
export const linksOriginOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const value = String( env?.[ ORIGIN_VARIABLE ] ?? '' ).trim();

	try {

		/** @type {URL} */
		const url = new URL( value );

		return url.protocol === 'https:' && value.replace( /\/$/, '' ) === url.origin ? url.origin : null;
	} catch {
		return null;
	}
};

/** @returns {String} náhodná tajná část adresy */
export const randomToken = () => Array.from( crypto.getRandomValues( new Uint8Array( TOKEN_BYTES ) ), ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );

/** @returns {Boolean} klíč přijatého souboru (KEY_PREFIX + … + název; klíč R2 má nejvýš 1024 bajtů) */
export const isObjectKey = ( /** @type {*} */ key ) => typeof key === 'string' && key.startsWith( KEY_PREFIX ) && fileNameOf( key ) !== '' && key.length <= 1024;

/** @returns {String} název souboru z klíče objektu (poslední část) */
export const fileNameOf = ( /** @type {String} */ key ) => key.slice( key.lastIndexOf( '/' ) + 1 );

/** @returns {String} text do adresy a hlavičky; i !'()* – programy, které v textu hledají odkazy, by adresu u závorky ukončily */
const encodeStrict = ( /** @type {String} */ text ) => encodeURIComponent( text ).replace( /[!'()*]/g, ( character ) => '%' + character.charCodeAt( 0 ).toString( 16 ).toUpperCase() );

/** @returns {String} cesta odkazu */
const linkPathOf = ( /** @type {String} */ token, /** @type {String} */ key ) => PATH_PREFIX + token + '/' + encodeStrict( fileNameOf( key ) );

/** @returns {Object|null} { token, name } z cesty odkazu, null = jiná cesta */
export const parseLinkPath = function ( /** @type {String} */ pathname )
{
	if ( !pathname.startsWith( PATH_PREFIX ) ) {
		return null;
	}

	/** @type {String[]} */
	const [ token, ...rest ] = pathname.slice( PATH_PREFIX.length ).split( '/' );

	if ( !TOKEN_PATTERN.test( token ) ) {
		return null;
	}
	try {
		return { token, name: decodeURIComponent( rest.join( '/' ) ) };
	} catch { // neplatné kódování – přesměruje se na správný název
		return { token, name: '' };
	}
};

/** @returns {Boolean} cesta tajného odkazu – do statistik návštěvnosti nepatří */
export const isLinkPath = ( /** @type {String} */ pathname ) => pathname.startsWith( PATH_PREFIX );

/** @returns {String} cesta bez tajné části odkazu (/R2/…), jiná beze změny */
export const maskLinkPath = ( /** @type {String} */ pathname ) => isLinkPath( pathname ) ? PATH_PREFIX + '…' : pathname;

// -----------------------------------------------------------------------------------------------------------------------------
// Odkazy v D1

/**
* Vytvoří odkaz na soubor. Když už soubor odkaz má, dostane nový token a stará adresa přestane platit.
*
* @returns {Promise<Object>} { url, createdAt }
*/
export const createLink = async function ( /** @type {Object} */ db, /** @type {String} */ origin, /** @type {String} */ key, /** @type {Number} */ time )
{

	/** @type {String} */
	const token = randomToken();

	await db.prepare( 'INSERT INTO upload_links ( token, object_key, created_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( object_key ) DO UPDATE SET token = excluded.token, created_at = excluded.created_at' )
		.bind( token, key, time ).run();
	return { url: origin + linkPathOf( token, key ), createdAt: time };
};

/**
* Odkaz pro právě přijatý soubor (volá /api/upload). Chyba D1 ani chybějící migrace přijetí souboru nezastaví – odkaz jde
* vytvořit později ve WordPressu.
*/
export const linkUploadedFile = async function ( /** @type {Object} */ env, /** @type {String} */ key, /** @type {Number} */ time )
{

	/** @type {String|null} */
	const origin = linksOriginOf( env );

	if ( origin === null || typeof env.DB?.prepare !== 'function' ) {
		return;
	}
	try {
		await createLink( env.DB, origin, key, time );
	} catch ( error ) {
		console.error( 'Odkaz na přijatý soubor se nevytvořil (migrace 0019?)', error );
	}
};

/**
* Platné odkazy souborů podle klíčů (nejvýš KEYS_LIMIT). Chybu D1 vyhodí.
*
* @returns {Promise<Map<String, Object>>} klíč objektu → { url, createdAt }; soubor bez odkazu v ní není
*/
export const readLinks = async function ( /** @type {Object} */ env, /** @type {String[]} */ keys )
{

	/** @type {String|null} */
	const origin = linksOriginOf( env );

	/** @type {String[]} */
	const wanted = keys.filter( Boolean ).slice( 0, KEYS_LIMIT );

	if ( origin === null || wanted.length === 0 ) {
		return new Map();
	}

	/** @type {Object[]} */
	const rows = ( await env.DB.prepare( `SELECT token, object_key, created_at FROM upload_links WHERE object_key IN ( ${ wanted.map( () => '?' ).join( ', ' ) } )` ).bind( ...wanted ).all() ).results ?? [];

	return new Map( rows.map( ( row ) => [ String( row.object_key ), { url: origin + linkPathOf( String( row.token ), String( row.object_key ) ), createdAt: Number( row.created_at ) || 0 } ] ) );
};

/** Zruší odkaz na soubor (soubor zůstane) */
export const revokeLink = ( /** @type {Object} */ db, /** @type {String} */ key ) => db.prepare( 'DELETE FROM upload_links WHERE object_key = ?1' ).bind( key ).run();

// -----------------------------------------------------------------------------------------------------------------------------
// Vydání souboru

/** @returns {Response} odpověď bez souboru – prostý text, nikde se neukládá */
const textResponse = ( /** @type {Number} */ status, /** @type {String} */ text, /** @type {Object} */ headers = {} ) => new Response( text + '\n', {
	status,
	headers: { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
} );

/** @returns {Response} stejná pro neznámý i zrušený odkaz */
const notFound = () => textResponse( 404, 'Odkaz neexistuje nebo ho provozovatel webu zrušil.' );

/** @returns {Response} */
const unavailable = () => textResponse( 503, 'Soubor teď nejde načíst, zkuste to za chvíli.', { 'Retry-After': String( RETRY_SECONDS ) } );

/** @returns {Response} dočasné přesměrování – trvalé by si prohlížeč pamatoval i po zrušení odkazu */
const redirect = ( /** @type {String} */ location ) => new Response( null, { status: 302, headers: { ...COMMON_HEADERS, 'Cache-Control': 'no-store', Location: location } } );

/**
* @returns {Object|null} jeden rozsah z hlavičky Range pro bucket.get() ({ offset, length } / { offset } / { suffix }), null = celý
* soubor (bez hlavičky, neplatná nebo víc rozsahů – odpovědět celým souborem HTTP dovoluje)
*/
export const rangeOf = function ( /** @type {String|null} */ header )
{

	/** @type {RegExpExecArray|null} */
	const match = /^bytes=(?:(\d{1,15})-(\d{0,15})|-(\d{1,15}))$/.exec( String( header ?? '' ).replace( /\s+/g, '' ) );

	if ( !match ) {
		return null;
	}
	if ( match[ 3 ] !== undefined ) {
		return Number( match[ 3 ] ) > 0 ? { suffix: Number( match[ 3 ] ) } : null;
	}

	/** @type {Number} */
	const offset = Number( match[ 1 ] );

	if ( match[ 2 ] === '' ) {
		return { offset };
	}
	return Number( match[ 2 ] ) >= offset ? { offset, length: Number( match[ 2 ] ) - offset + 1 } : null;
};

/** @returns {Boolean} má prohlížeč stejnou verzi souboru? (If-None-Match; W/ přidává Cloudflare, když odpověď komprimuje) */
const isSameVersion = ( /** @type {String|null} */ header, /** @type {String} */ etag ) => String( header ?? '' ).split( ',' ).some( ( value ) => [ '*', etag ].includes( value.trim().replace( /^W\//, '' ) ) );

/** @returns {Object} Content-Type a Content-Disposition podle typu, který poslal prohlížeč odesílatele */
export const deliveryHeaders = function ( /** @type {String} */ name, /** @type {*} */ contentType )
{

	/** @type {String} */
	const type = String( contentType ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

	/** @type {Boolean} */
	const isText = type === 'text/plain';

	/** @type {Boolean} */
	const inline = isText || INLINE_TYPES.has( type );

	return {
		'Content-Type': isText ? 'text/plain; charset=utf-8' : inline ? type : DOWNLOAD_TYPE,
		'Content-Disposition': `${ inline ? 'inline' : 'attachment' }; filename="${ name.normalize( 'NFKD' ).replace( /\p{M}/gu, '' ).replace( /[^\x20-\x7e]|["\\%]/gu, '_' ) }"; filename*=UTF-8''${ encodeStrict( name ) }`,
	};
};

/** Vydá objekt z R2 */
const deliver = async function ( /** @type {Request} */ request, /** @type {Object} */ bucket, /** @type {String} */ key )
{

	/** @type {Boolean} */
	const isHead = request.method === 'HEAD';

	/** @type {Object|null} */
	const range = isHead ? null : rangeOf( request.headers.get( 'Range' ) );

	/** @type {Object|null} */
	let object;

	try {
		object = isHead ? await bucket.head( key ) : await bucket.get( key, range ? { range } : {} );
	} catch ( error ) {

		/** @type {Object|null} */
		const whole = range ? await bucket.head( key ) : null; // R2 vyhodí chybu i kvůli rozsahu za koncem souboru

		if ( whole && ( range.offset ?? 0 ) >= whole.size ) {
			return textResponse( 416, 'Požadovaná část souboru neexistuje.', { 'Content-Range': `bytes */${ whole.size }` } );
		}
		throw error;
	}
	if ( !object ) { // soubor smazaný v administraci Cloudflare
		return notFound();
	}

	/** @type {Object} */
	const headers = {
		...COMMON_HEADERS,
		...deliveryHeaders( fileNameOf( key ), object.httpMetadata?.contentType ),
		'Cache-Control': 'private, no-cache',
		'Accept-Ranges': 'bytes',
		ETag: object.httpEtag,
	};

	if ( isSameVersion( request.headers.get( 'If-None-Match' ), object.httpEtag ) ) {
		await object.body?.cancel();
		return new Response( null, { status: 304, headers } );
	}
	if ( range === null ) {
		return new Response( isHead ? null : object.body, { headers: { ...headers, 'Content-Length': String( object.size ) } } );
	}

	/** @type {String|null} */
	const expected = request.headers.get( 'If-Range' );

	if ( expected !== null && expected !== object.httpEtag ) { // prohlížeč navazuje na jinou verzi – poslat celý soubor znovu
		await object.body.cancel();
		return deliver( new Request( request.url ), bucket, key );
	}

	/** @type {Number} */
	const offset = range.suffix !== undefined ? Math.max( 0, object.size - range.suffix ) : range.offset;

	/** @type {Number} */
	const length = Math.min( range.length ?? object.size, object.size - offset );

	return new Response( object.body, { status: 206, headers: { ...headers, 'Content-Length': String( length ), 'Content-Range': `bytes ${ offset }-${ offset + length - 1 }/${ object.size }` } } );
};

/**
* Obsluha /R2/… (functions/R2/[[path]].js).
*
* @returns {Promise<Response>}
*/
export const handleFileRequest = async function ( /** @type {Object} */ context )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	/** @type {String|null} */
	const origin = linksOriginOf( env );

	/** @type {Object|undefined} */
	const bucket = env[ BUCKET_BINDING ];

	/** @type {String} */
	const pathname = new URL( request.url ).pathname;

	/** @type {Object|null} */
	const link = parseLinkPath( pathname );

	if ( request.method !== 'GET' && request.method !== 'HEAD' ) {
		return textResponse( 405, 'Metoda není povolená.', { Allow: 'GET, HEAD' } );
	}
	if ( link === null || origin === null || typeof bucket?.get !== 'function' || typeof env.DB?.prepare !== 'function' ) {
		return notFound();
	}
	if ( !isCanonicalRequest( request, env ) ) { // *.pages.dev – pravidla zóny platí jen na hlavní adrese
		return redirect( origin + pathname );
	}
	try {

		/** @type {String|null} */
		const key = await env.DB.prepare( 'SELECT object_key FROM upload_links WHERE token = ?1' ).bind( link.token ).first( 'object_key' );

		if ( !isObjectKey( key ) ) {
			return notFound();
		}
		if ( link.name !== fileNameOf( key ) ) { // useknutá nebo ručně upravená adresa
			return redirect( linkPathOf( link.token, key ) );
		}
		return await deliver( request, bucket, key );
	} catch ( error ) {
		console.error( 'Odkaz na přijatý soubor:', error );
		return unavailable();
	}
};
