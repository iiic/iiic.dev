/**
* [2026-12-31] Testy tajných odkazů na přijaté soubory (functions/_lib/upload-links.js, trasa /R2/<token>/<název>): odkaz vznikne
* při nahrání (functions/_lib/upload.js) a odesílatel se ho nedozví, vydání souboru – hlavičky, co se zobrazí a co jen stáhne,
* části souboru (Range), HEAD, 304, přesměrování na správnou adresu, zrušený a vyměněný odkaz, chyby D1 a R2 – a API pro
* WordPress /api/dashboard/uploads (functions/_lib/upload-links-admin.js). Texty oznámení s odkazem (functions/_lib/upload-notify.js)
* a že se tajná adresa nedostane do statistik a hlášení, která končí ve WordPressu. Celé nahrání s oznámením zkouší
* upload-notify.test.mjs. Databáze: d1-memory.mjs (Node bez node:sqlite testy nad ní přeskočí), bucket R2 je tu náhrada.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test upload-links.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import { toBase64Url } from '../functions/_lib/webauthn.js';
import { ACCESS_ANYONE, ACCESS_VARIABLE, BUCKET_BINDING, KEY_PREFIX, handleRequest, objectKeyOf } from '../functions/_lib/upload.js';
import { MONTHLY_BYTES_VARIABLE, MONTHLY_OPERATIONS_VARIABLE, STORAGE_VARIABLE } from '../functions/_lib/upload-quota.js';
import { CANONICAL_ORIGINS_VARIABLE } from '../functions/_lib/canonical-origin.js';
import * as links from '../functions/_lib/upload-links.js';
import { ERRORS, LIST_LIMIT, LIST_PAGES, PAGE_SIZE, RESPONSE_VERSION, TOKEN_SCOPE, TOOL_CLAIM, handleUploadsRequest } from '../functions/_lib/upload-links-admin.js';
import { TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import { PUSH_MAX_PAYLOAD, buildMessage, pushPayload, webhookRequest } from '../functions/_lib/upload-notify.js';
import { isPageRequest } from '../functions/_lib/csp-nonce.js';
import { normalizeReport } from '../functions/_lib/browser-reports.js';
import { normalizePagePath } from '../functions/_lib/dashboard-security.js';

const { ORIGIN_VARIABLE, TOKEN_PATTERN, createLink, deliveryHeaders, handleFileRequest, isObjectKey, linkUploadedFile, linksOriginOf, maskLinkPath, parseLinkPath, randomToken, rangeOf, readLinks, revokeLink } = links;

const SITE = 'https://web.example.cz';
const API = 'https://projekt.pages.dev';
const T0 = 1_800_000_000;
const TOOL = 'https://wp.example.cz/wp-admin/tools.php?page=prijate-soubory';
const skip = sqlite ? false : 'Node bez node:sqlite';
const encoder = new TextEncoder();

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

/** Náhrada bucketu R2: put(), get() s částí souboru, head() a list() se stránkami jako skutečné R2 */
const createBucket = ( { pageLimit = LIST_LIMIT } = {} ) => {
	const objects = new Map();
	const calls = [];
	let failure = null;
	const run = ( name, value ) => {
		calls.push( name );
		if ( failure ) {
			throw new Error( failure );
		}
		return value();
	};
	const view = ( key ) => {
		const { bytes, ...rest } = objects.get( key );
		return { key, size: bytes.length, httpEtag: `"etag-${ bytes.length }-${ key.length }"`, ...rest };
	};
	return {
		objects,
		calls,
		fail: ( message ) => {
			failure = message;
		},
		add: ( key, bytes, { contentType = 'image/jpeg', uploaded = T0, userName = '' } = {} ) => objects.set( key, { bytes: typeof bytes === 'string' ? encoder.encode( bytes ) : bytes, uploaded: new Date( uploaded * 1000 ), httpMetadata: { contentType }, customMetadata: { userName } } ),
		put: async ( key, body, options ) => {
			const bytes = new Uint8Array( await new Response( body ).arrayBuffer() );
			return run( 'put', () => {
				objects.set( key, { bytes, uploaded: new Date( T0 * 1000 ), ...options } );
				return view( key );
			} );
		},
		head: async ( key ) => run( 'head', () => objects.has( key ) ? view( key ) : null ),
		get: async ( key, { range } = {} ) => run( 'get', () => {
			if ( !objects.has( key ) ) {
				return null;
			}
			const { bytes } = objects.get( key );
			let part = bytes;
			if ( range ) {
				const offset = range.suffix !== undefined ? Math.max( 0, bytes.length - range.suffix ) : range.offset;
				if ( offset >= bytes.length ) {
					throw new Error( 'get: The requested range is not satisfiable (10039)' );
				}
				part = bytes.slice( offset, range.length === undefined ? undefined : offset + range.length );
			}
			return { ...view( key ), body: new Response( part ).body };
		} ),
		list: async ( { prefix = '', cursor = '', startAfter = '', limit = 1000 } = {} ) => run( 'list', () => {
			const keys = [ ...objects.keys() ].filter( ( key ) => key.startsWith( prefix ) && key > ( cursor || startAfter ) ).sort();
			const page = keys.slice( 0, Math.min( limit, pageLimit ) );
			return { objects: page.map( view ), truncated: keys.length > page.length, ...( keys.length > page.length ? { cursor: page.at( -1 ) } : {} ) };
		} ),
	};
};

const envOf = ( d1, bucket, extra = {} ) => ( {
	[ ACCESS_VARIABLE ]: ACCESS_ANYONE,
	[ ORIGIN_VARIABLE ]: SITE,
	[ CANONICAL_ORIGINS_VARIABLE ]: SITE,
	[ STORAGE_VARIABLE ]: '0', // kvóta vypnutá – testuje ji upload-quota.test.mjs
	[ MONTHLY_BYTES_VARIABLE ]: '0',
	[ MONTHLY_OPERATIONS_VARIABLE ]: '0',
	[ BUCKET_BINDING ]: bucket,
	DB: d1,
	...extra,
} );

/** POST /api/upload */
const upload = ( env, name = 'fotka.jpg', body = 'obsah', contentType = 'image/jpeg' ) => handleRequest( {
	request: new Request( SITE + '/api/upload?name=' + encodeURIComponent( name ), { method: 'POST', headers: { Origin: SITE, 'Content-Length': String( encoder.encode( body ).length ), 'Content-Type': contentType }, body } ),
	env,
}, { now: () => new Date( T0 * 1000 ), waitUntil: () => null } );

/** GET /R2/… */
const open = ( env, url, { method = 'GET', headers = {} } = {} ) => handleFileRequest( { request: new Request( new URL( url, SITE ), { method, headers } ), env } );

/** Soubor v bucketu s odkazem → { key, url } */
const withLink = async ( env, name, bytes, options = {} ) => {
	const key = objectKeyOf( name, new Date( T0 * 1000 ), crypto.randomUUID() );
	env[ BUCKET_BINDING ].add( key, bytes, options );
	return { key, url: ( await createLink( env.DB, SITE, key, T0 ) ).url };
};

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );

/** /api/dashboard/uploads s tokenem WordPressu */
const admin = async ( env, { method = 'GET', query = '', body = undefined, claims = {}, token = true } = {} ) => {
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'https://wp.example.cz', aud: API, scope: TOKEN_SCOPE, sub: '1', iat: T0, exp: T0 + 300, account: '', project: 'projekt', [ TOOL_CLAIM ]: TOOL, ...claims } );
	const signed = input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
	const response = await handleUploadsRequest( {
		request: new Request( API + '/api/dashboard/uploads' + query, { method, headers: token ? { Authorization: 'Bearer ' + signed } : {}, body: body === undefined ? undefined : JSON.stringify( body ) } ),
		env: { WORDPRESS_PUBLIC_KEY: publicKey, ...env },
	}, { now: () => T0 } );
	return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json() };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Adresy

test( 'zapnutí jen s hlavní adresou webu https://, náhodný token, klíče jen přijatých souborů', () => {
	assert.equal( linksOriginOf( { [ ORIGIN_VARIABLE ]: SITE } ), SITE );
	assert.equal( linksOriginOf( { [ ORIGIN_VARIABLE ]: SITE + '/' } ), SITE );
	for ( const value of [ undefined, '', 'web.example.cz', 'http://web.example.cz', SITE + '/podadresar', SITE + '/?a=1', 'https://jmeno:heslo@web.example.cz' ] ) {
		assert.equal( linksOriginOf( { [ ORIGIN_VARIABLE ]: value } ), null, String( value ) );
	}
	const tokens = new Set( Array.from( { length: 200 }, randomToken ) );
	assert.equal( tokens.size, 200 );
	assert.ok( [ ...tokens ].every( ( token ) => TOKEN_PATTERN.test( token ) ) );
	assert.equal( links.KEY_PREFIX, KEY_PREFIX, 'stejný začátek klíče jako v upload.js' );
	assert.equal( links.BUCKET_BINDING, BUCKET_BINDING, 'stejná vazba jako v upload.js' );
	assert.ok( isObjectKey( 'uploads/2026-12-31/id/fotka.jpg' ) );
	for ( const key of [ 'micropub/2026/obrazek.jpg', 'uploads/', 'uploads/2026-12-31/', '/uploads/a', '', null, 'uploads/' + 'a'.repeat( 1024 ) ] ) {
		assert.equal( isObjectKey( key ), false, String( key ).slice( 0, 60 ) );
	}
	assert.deepEqual( parseLinkPath( '/R2/' + 'a'.repeat( 32 ) + '/%C5%99eka.jpg' ), { token: 'a'.repeat( 32 ), name: 'řeka.jpg' } );
	assert.deepEqual( parseLinkPath( '/R2/' + 'a'.repeat( 32 ) + '/%C5' ), { token: 'a'.repeat( 32 ), name: '' }, 'neplatné kódování' );
	for ( const path of [ '/', '/R2', '/R2/', '/R2/kratky/a.jpg', '/R2/' + 'A'.repeat( 32 ) + '/a.jpg', '/r2/' + 'a'.repeat( 32 ) + '/a.jpg', '/clanek/R2/' ] ) {
		assert.equal( parseLinkPath( path ), null, path );
	}
} );

test( 'části souboru: jeden rozsah z hlavičky Range, jinak celý soubor', () => {
	assert.deepEqual( rangeOf( 'bytes=0-99' ), { offset: 0, length: 100 } );
	assert.deepEqual( rangeOf( 'bytes=100-' ), { offset: 100 } );
	assert.deepEqual( rangeOf( 'bytes=-50' ), { suffix: 50 } );
	assert.deepEqual( rangeOf( 'bytes = 5 - 5' ), { offset: 5, length: 1 } );
	for ( const value of [ null, '', 'bytes=', 'bytes=-', 'bytes=-0', 'bytes=9-3', 'bytes=0-1,5-6', 'items=0-5', 'bytes=a-b' ] ) {
		assert.equal( rangeOf( value ), null, String( value ) );
	}
} );

test( 'co se v prohlížeči zobrazí a co jen stáhne; HTML, SVG ani skript nikdy jako takové', () => {
	for ( const type of [ 'image/png', 'image/jpeg', 'application/pdf', 'video/mp4', 'audio/mpeg', 'IMAGE/PNG; a=b' ] ) {
		const headers = deliveryHeaders( 'soubor', type );
		assert.match( headers[ 'Content-Disposition' ], /^inline;/, type );
		assert.equal( headers[ 'Content-Type' ], type.split( ';' )[ 0 ].toLowerCase() );
	}
	assert.equal( deliveryHeaders( 'a.txt', 'text/plain' )[ 'Content-Type' ], 'text/plain; charset=utf-8' );
	assert.match( deliveryHeaders( 'a.txt', 'text/plain' )[ 'Content-Disposition' ], /^inline;/ );
	for ( const type of [ 'text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml', 'text/javascript', 'text/css', 'multipart/x-mixed-replace', 'application/x-shockwave-flash', 'application/zip', '', undefined ] ) {
		const headers = deliveryHeaders( 'soubor.html', type );
		assert.equal( headers[ 'Content-Type' ], 'application/octet-stream', String( type ) );
		assert.match( headers[ 'Content-Disposition' ], /^attachment;/, String( type ) );
	}
	assert.equal( deliveryHeaders( 'Řeka "x" (1)\\.pdf', 'application/pdf' )[ 'Content-Disposition' ], 'inline; filename="Reka _x_ (1)_.pdf"; filename*=UTF-8\'\'%C5%98eka%20%22x%22%20%281%29%5C.pdf' );
	assert.equal( deliveryHeaders( '写真😀.png', 'image/png' )[ 'Content-Disposition' ], 'inline; filename="___.png"; filename*=UTF-8\'\'%E5%86%99%E7%9C%9F%F0%9F%98%80.png' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Nahrání a vydání souboru

test( 'odkaz vznikne hned při nahrání, funguje bez přihlášení a odesílatel ho nedostane', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = envOf( d1, createBucket() );
	const response = await upload( env, 'Žlutý kůň (1).jpg', 'obrázek' );
	assert.equal( response.status, 201 );
	const text = await response.text();
	const row = database.prepare( 'SELECT * FROM upload_links' ).get();
	assert.match( row.token, TOKEN_PATTERN );
	assert.equal( row.object_key, [ ...env[ BUCKET_BINDING ].objects.keys() ][ 0 ] );
	assert.equal( row.created_at, T0 );
	assert.ok( !text.includes( row.token ) && !text.includes( '/R2/' ), 'soubory smí posílat kdokoli – web nemá být anonymní úložiště' );

	const { url } = ( await readLinks( env, [ row.object_key ] ) ).get( row.object_key );
	assert.equal( url, `${ SITE }/R2/${ row.token }/%C5%BDlut%C3%BD%20k%C5%AF%C5%88%20%281%29.jpg` );
	const file = await open( env, url );
	assert.equal( file.status, 200 );
	assert.equal( await file.text(), 'obrázek' );
	assert.equal( file.headers.get( 'Content-Type' ), 'image/jpeg' );
	assert.equal( file.headers.get( 'Content-Length' ), String( encoder.encode( 'obrázek' ).length ) );
	assert.equal( file.headers.get( 'X-Content-Type-Options' ), 'nosniff' );
	assert.match( file.headers.get( 'Content-Security-Policy' ), /default-src 'none'.*; sandbox$/ );
	assert.match( file.headers.get( 'X-Robots-Tag' ), /noindex/ );
	assert.equal( file.headers.get( 'Referrer-Policy' ), 'no-referrer' );
	assert.equal( file.headers.get( 'Cache-Control' ), 'private, no-cache', 'zrušený odkaz musí přestat platit hned' );
	assert.equal( file.headers.get( 'Set-Cookie' ), null );
} );

test( 'vypnutá volba, chybějící migrace a chyba D1: soubor se přijme, odkaz nevznikne', { skip }, async () => {
	const off = await createD1();
	const offEnv = envOf( off.d1, createBucket(), { [ ORIGIN_VARIABLE ]: undefined } );
	assert.equal( ( await upload( offEnv ) ).status, 201 );
	assert.equal( off.database.prepare( 'SELECT COUNT(*) AS count FROM upload_links' ).get().count, 0 );

	const old = await createD1();
	old.database.exec( 'DROP TABLE upload_links' );
	assert.equal( ( await upload( envOf( old.d1, createBucket() ) ) ).status, 201 );

	const broken = await createD1( { failWhen: ( sql ) => sql.includes( 'upload_links' ) } );
	const env = envOf( broken.d1, createBucket() );
	assert.equal( ( await upload( env ) ).status, 201 );
	assert.equal( env[ BUCKET_BINDING ].objects.size, 1 );
	await linkUploadedFile( { [ ORIGIN_VARIABLE ]: SITE }, 'uploads/a/b/c.txt', T0 ); // bez databáze taky bez chyby
} );

test( 'neznámý, zrušený a vyměněný odkaz, smazaný soubor, vypnutá volba: 404 bez uložení do mezipaměti', { skip }, async () => {
	const { d1 } = await createD1();
	const env = envOf( d1, createBucket() );
	const { key, url } = await withLink( env, 'a.jpg', 'x' );
	assert.equal( ( await open( env, url ) ).status, 200 );
	for ( const path of [ '/R2', '/R2/', `/R2/${ 'f'.repeat( 32 ) }/a.jpg`, '/R2/neco/a.jpg', `/R2/${ encodeURIComponent( key ) }` ] ) {
		const response = await open( env, path );
		assert.equal( response.status, 404, path );
		assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
		assert.match( response.headers.get( 'Content-Type' ), /^text\/plain/ );
	}
	assert.equal( ( await open( { ...env, [ ORIGIN_VARIABLE ]: '' }, url ) ).status, 404, 'vypnutá volba vypne i dřívější odkazy' );
	assert.equal( ( await open( { ...env, [ BUCKET_BINDING ]: undefined }, url ) ).status, 404 );
	assert.equal( ( await open( { ...env, DB: undefined }, url ) ).status, 404 );

	const renewed = ( await createLink( d1, SITE, key, T0 + 5 ) ).url;
	assert.notEqual( renewed, url );
	assert.equal( ( await open( env, url ) ).status, 404, 'nová adresa zneplatní starou' );
	assert.equal( ( await open( env, renewed ) ).status, 200 );
	await revokeLink( d1, key );
	assert.equal( ( await open( env, renewed ) ).status, 404 );

	const gone = await withLink( env, 'b.jpg', 'x' );
	env[ BUCKET_BINDING ].objects.delete( gone.key ); // smazaný v administraci Cloudflare
	assert.equal( ( await open( env, gone.url ) ).status, 404 );
	d1.prepare( 'INSERT INTO upload_links ( token, object_key, created_at ) VALUES ( ?1, ?2, 0 )' ).bind( 'e'.repeat( 32 ), 'micropub/soukrome.jpg' ).run();
	env[ BUCKET_BINDING ].add( 'micropub/soukrome.jpg', 'x' );
	assert.equal( ( await open( env, `/R2/${ 'e'.repeat( 32 ) }/soukrome.jpg` ) ).status, 404, 'jen přijaté soubory, nic jiného z bucketu' );
} );

test( 'přesměrování: useknutý nebo jiný název na správný, .pages.dev na hlavní adresu', { skip }, async () => {
	const { d1 } = await createD1();
	const env = envOf( d1, createBucket() );
	const { url } = await withLink( env, 'řeka č. 1.jpg', 'x' );
	const { pathname } = new URL( url );
	const base = pathname.slice( 0, pathname.lastIndexOf( '/' ) );
	for ( const path of [ base, base + '/', base + '/jiny.jpg', base + '/%C5', base + '/a/b' ] ) {
		const response = await open( env, path );
		assert.equal( response.status, 302, path );
		assert.equal( response.headers.get( 'Location' ), pathname );
		assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
	}
	const other = await open( env, API + pathname );
	assert.equal( other.status, 302 );
	assert.equal( other.headers.get( 'Location' ), url );
	assert.equal( ( await open( env, 'http://localhost:8788' + pathname ) ).status, 200, 'místní vývoj' );
} );

test( 'metody, HEAD, části souboru (video), 304 a 416', { skip }, async () => {
	const { d1 } = await createD1();
	const env = envOf( d1, createBucket() );
	const bucket = env[ BUCKET_BINDING ];
	const { url } = await withLink( env, 'film.mp4', '0123456789', { contentType: 'video/mp4' } );
	const post = await open( env, url, { method: 'POST' } );
	assert.equal( post.status, 405 );
	assert.equal( post.headers.get( 'Allow' ), 'GET, HEAD' );

	bucket.calls.length = 0;
	const head = await open( env, url, { method: 'HEAD', headers: { Range: 'bytes=0-1' } } );
	assert.equal( head.status, 200 );
	assert.equal( head.headers.get( 'Content-Length' ), '10' );
	assert.equal( head.headers.get( 'Accept-Ranges' ), 'bytes' );
	assert.equal( await head.text(), '' );
	assert.deepEqual( bucket.calls, [ 'head' ], 'HEAD soubor z R2 nečte' );

	for ( const [ range, body, contentRange ] of [ [ 'bytes=0-3', '0123', 'bytes 0-3/10' ], [ 'bytes=4-', '456789', 'bytes 4-9/10' ], [ 'bytes=-3', '789', 'bytes 7-9/10' ], [ 'bytes=8-500', '89', 'bytes 8-9/10' ], [ 'bytes=-500', '0123456789', 'bytes 0-9/10' ] ] ) {
		const part = await open( env, url, { headers: { Range: range } } );
		assert.equal( part.status, 206, range );
		assert.equal( part.headers.get( 'Content-Range' ), contentRange );
		assert.equal( part.headers.get( 'Content-Length' ), String( body.length ) );
		assert.equal( await part.text(), body );
	}
	const outside = await open( env, url, { headers: { Range: 'bytes=10-' } } );
	assert.equal( outside.status, 416 );
	assert.equal( outside.headers.get( 'Content-Range' ), 'bytes */10' );
	const several = await open( env, url, { headers: { Range: 'bytes=0-1,4-5' } } );
	assert.equal( several.status, 200 );
	assert.equal( await several.text(), '0123456789' );

	const etag = several.headers.get( 'ETag' );
	for ( const value of [ etag, 'W/' + etag, `"jiny", ${ etag }`, '*' ] ) {
		const cached = await open( env, url, { headers: { 'If-None-Match': value } } );
		assert.equal( cached.status, 304, value );
		assert.equal( cached.headers.get( 'ETag' ), etag );
		assert.equal( await cached.text(), '' );
	}
	assert.equal( ( await open( env, url, { method: 'HEAD', headers: { 'If-None-Match': etag } } ) ).status, 304 );
	assert.equal( ( await open( env, url, { headers: { 'If-None-Match': '"jiny"' } } ) ).status, 200 );
	assert.equal( ( await open( env, url, { headers: { Range: 'bytes=0-1', 'If-Range': etag } } ) ).status, 206 );
	const changed = await open( env, url, { headers: { Range: 'bytes=0-1', 'If-Range': '"jiny"' } } );
	assert.equal( changed.status, 200, 'jiná verze souboru – celý znovu' );
	assert.equal( await changed.text(), '0123456789' );
} );

test( 'nedostupná D1 nebo R2: 503 s Retry-After, ne „odkaz neexistuje“', { skip }, async () => {
	const { d1 } = await createD1();
	const env = envOf( d1, createBucket() );
	const { url } = await withLink( env, 'a.jpg', 'x' );
	const broken = await createD1( { failWhen: () => true } );
	const database = await open( { ...env, DB: broken.d1 }, url );
	assert.equal( database.status, 503 );
	assert.equal( database.headers.get( 'Retry-After' ), '30' );
	env[ BUCKET_BINDING ].fail( 'R2 nedostupné' );
	assert.equal( ( await open( env, url ) ).status, 503 );
	assert.equal( ( await open( env, url, { headers: { Range: 'bytes=0-1' } } ) ).status, 503 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// API pro WordPress

test( 'API pro WordPress: CORS, jen s tokenem správného druhu, chybějící vazby a migrace', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = envOf( d1, createBucket() );
	const preflight = await admin( env, { method: 'OPTIONS', token: false } );
	assert.equal( preflight.status, 204 );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Methods' ), /POST/ );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Headers' ), /Authorization, Content-Type/ );
	assert.equal( ( await admin( env, { token: false } ) ).status, 401 );
	assert.equal( ( await admin( env, { claims: { scope: DASHBOARD_SCOPE } } ) ).data.error, ERRORS.INVALID_TOKEN );
	assert.equal( ( await admin( env, { claims: { aud: 'https://jiny.pages.dev' } } ) ).status, 401 );
	assert.equal( ( await admin( env, { method: 'DELETE' } ) ).status, 405 );
	assert.equal( ( await admin( { ...env, [ BUCKET_BINDING ]: undefined } ) ).data.error, ERRORS.NOT_CONFIGURED );
	assert.equal( ( await admin( { ...env, DB: undefined } ) ).data.error, ERRORS.SERVER_MISCONFIGURED );
	const ok = await admin( env );
	assert.equal( ok.status, 200 );
	assert.equal( ok.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( ok.headers.get( 'Cache-Control' ), 'no-store' );
	await upload( env );
	database.exec( 'DROP TABLE upload_links' );
	const missing = await admin( env );
	assert.equal( missing.status, 503 );
	assert.equal( missing.data.error, ERRORS.NOT_MIGRATED );
} );

test( 'API pro WordPress: soubory od nejnovějšího i s odkazy, stránkování, adresa nástroje pro oznámení', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = envOf( d1, createBucket( { pageLimit: 20 } ) );
	const bucket = env[ BUCKET_BINDING ];
	for ( let index = 0; index < PAGE_SIZE + 5; index++ ) { // víc stránek výpisu bucketu, klíče schválně v jiném pořadí než časy
		bucket.add( `uploads/2026-12-31/${ String( ( index * 37 ) % 100 ).padStart( 3, '0' ) }/s${ index }.png`, 'x'.repeat( index + 1 ), { contentType: 'image/png', uploaded: T0 + index, userName: index === 54 ? 'Jana' : '' } );
	}
	bucket.add( 'micropub/2026/jiny.jpg', 'x' );
	const newest = [ ...bucket.objects.keys() ].find( ( key ) => key.endsWith( '/s54.png' ) );
	const { url } = await createLink( d1, SITE, newest, T0 + 60 );
	const first = await admin( env );
	assert.equal( first.data.version, RESPONSE_VERSION );
	assert.deepEqual( first.data.links, { active: true, origin: SITE } );
	assert.equal( first.data.total, PAGE_SIZE + 5 );
	assert.equal( first.data.pageSize, PAGE_SIZE );
	assert.equal( first.data.since, null );
	assert.equal( first.data.files.length, PAGE_SIZE );
	assert.deepEqual( first.data.files[ 0 ], { key: newest, name: 's54.png', size: 55, contentType: 'image/png', uploadedAt: new Date( ( T0 + 54 ) * 1000 ).toISOString().replace( '.000Z', 'Z' ), userName: 'Jana', link: { url, createdAt: new Date( ( T0 + 60 ) * 1000 ).toISOString().replace( '.000Z', 'Z' ) } } );
	assert.equal( first.data.files[ 1 ].link, null );
	assert.deepEqual( first.data.files.map( ( file ) => file.name ), Array.from( { length: PAGE_SIZE }, ( _, index ) => `s${ PAGE_SIZE + 4 - index }.png` ) );
	const second = await admin( env, { query: `?offset=${ PAGE_SIZE }` } );
	assert.deepEqual( second.data.files.map( ( file ) => file.name ), [ 's4.png', 's3.png', 's2.png', 's1.png', 's0.png' ] );
	assert.equal( second.data.offset, PAGE_SIZE );
	assert.equal( database.prepare( 'SELECT links_url FROM upload_notify' ).get().links_url, TOOL );
	assert.equal( database.prepare( 'SELECT operations FROM upload_months' ).get().operations, 6, 'stránky výpisu jsou operace R2 třídy A' );
	for ( const tool of [ 'javascript:alert(1)', 'https://jmeno:heslo@wp.example.cz/', '', 5 ] ) {
		await admin( env, { claims: { [ TOOL_CLAIM ]: tool } } );
		assert.equal( database.prepare( 'SELECT links_url FROM upload_notify' ).get().links_url, TOOL, String( tool ) );
	}
	const off = await admin( { ...env, [ ORIGIN_VARIABLE ]: undefined } );
	assert.deepEqual( off.data.links, { active: false, origin: '' } );
	assert.equal( off.data.files[ 0 ].link, null );
} );

test( 'API pro WordPress: moc velký bucket ukáže nejnovější soubory, ne nejstarší', { skip }, async () => {
	const { d1 } = await createD1();
	const env = envOf( d1, createBucket( { pageLimit: 1 } ) );
	for ( let index = 0; index <= LIST_PAGES; index++ ) {
		env[ BUCKET_BINDING ].add( `uploads/2020-01-0${ index + 1 }/id/stary${ index }.png`, 'x', { uploaded: Date.UTC( 2020, 0, index + 1 ) / 1000 } );
	}
	const today = new Date( T0 * 1000 ).toISOString().slice( 0, 10 );
	env[ BUCKET_BINDING ].add( `uploads/${ today }/id/novy.png`, 'x', { uploaded: T0 } );
	const { data } = await admin( env );
	assert.deepEqual( data.files.map( ( file ) => file.name ), [ 'novy.png' ] );
	assert.equal( data.since, new Date( ( T0 - 30 * 86400 ) * 1000 ).toISOString().slice( 0, 10 ) );
} );

test( 'API pro WordPress: nový odkaz, výměna a zrušení', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = envOf( d1, createBucket() );
	const key = 'uploads/2026-12-01/id/starší soubor.pdf'; // nahraný dřív, než se odkazy zapnuly
	env[ BUCKET_BINDING ].add( key, 'pdf', { contentType: 'application/pdf' } );
	const created = await admin( env, { method: 'POST', body: { action: 'create', key } } );
	assert.equal( created.status, 200 );
	assert.equal( created.data.key, key );
	assert.equal( ( await open( env, created.data.link.url ) ).status, 200 );
	const renewed = await admin( env, { method: 'POST', body: { action: 'create', key } } );
	assert.notEqual( renewed.data.link.url, created.data.link.url );
	assert.equal( ( await open( env, created.data.link.url ) ).status, 404 );
	const revoked = await admin( env, { method: 'POST', body: { action: 'revoke', key } } );
	assert.deepEqual( revoked.data, { version: RESPONSE_VERSION, key, link: null } );
	assert.equal( ( await open( env, renewed.data.link.url ) ).status, 404 );
	assert.equal( env[ BUCKET_BINDING ].objects.has( key ), true, 'zrušení odkazu soubor nesmaže' );

	for ( const [ body, status, error ] of [
		[ { action: 'create', key: 'micropub/2026/x.jpg' }, 400, ERRORS.INVALID_REQUEST ],
		[ { action: 'create' }, 400, ERRORS.INVALID_REQUEST ],
		[ { action: 'smazat', key }, 400, ERRORS.INVALID_REQUEST ],
		[ null, 400, ERRORS.INVALID_REQUEST ],
		[ { action: 'create', key: 'uploads/2026-12-01/id/neni.pdf' }, 404, ERRORS.FILE_MISSING ],
	] ) {
		const response = await admin( env, { method: 'POST', body } );
		assert.equal( response.status, status, JSON.stringify( body ) );
		assert.equal( response.data.error, error );
	}
	const off = await admin( { ...env, [ ORIGIN_VARIABLE ]: undefined }, { method: 'POST', body: { action: 'create', key } } );
	assert.equal( off.status, 409 );
	assert.equal( off.data.error, ERRORS.LINKS_OFF );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM upload_links' ).get().count, 0 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení s odkazem

const SETTINGS = { siteName: 'Web', siteUrl: SITE + '/', filesUrl: 'https://dash.cloudflare.com/?to=/x/r2/overview', iconUrl: '', linksUrl: TOOL };
const fileOf = ( name, url = `${ SITE }/R2/${ 'a'.repeat( 32 ) }/${ encodeURIComponent( name ) }` ) => ( { name, size: 1500, contentType: 'image/png', userName: '', uploadedAt: T0, url } );
const webhook = ( url, message ) => JSON.parse( webhookRequest( { ...SETTINGS, webhookUrl: url }, message ).init.body );

test( 'oznámení o jednom souboru: adresa v e-mailu i zprávách, notifikace ho otevře a má tlačítko do WordPressu', () => {
	const file = fileOf( 'moje_fotka.png' );
	const message = buildMessage( SETTINGS, { count: 1, bytes: 1500, files: [ file ] } );
	assert.ok( message.text.includes( `• moje_fotka.png (1,5 kB) – nepřihlášený návštěvník\n${ file.url }\n` ), message.text );
	assert.ok( message.text.includes( `Kdo adresu zná, může soubor stáhnout. Odkazy zrušíte ve WordPressu (Nástroje → Přijaté soubory): ${ TOOL }\n` ), message.text );
	assert.ok( message.html.includes( `<br><a href="${ file.url }">${ file.url }</a></li>` ), message.html );
	assert.ok( message.html.includes( `<a href="${ TOOL }">Nástroje → Přijaté soubory</a>` ), message.html );
	assert.equal( message.url, file.url );
	const push = JSON.parse( new TextDecoder().decode( pushPayload( SETTINGS, message, T0 ) ) );
	assert.equal( push.url, file.url );
	assert.deepEqual( push.actions, [ { title: 'Odkazy ve WordPressu', url: TOOL } ] );
	assert.equal( push.body, 'moje_fotka.png (1,5 kB) – nepřihlášený návštěvník' );

	assert.ok( webhook( 'https://discord.com/api/webhooks/1/abc', message ).content.includes( `• moje\\_fotka.png (1,5 kB) – nepřihlášený návštěvník\n<${ file.url }>` ), 'adresa beze změny a bez náhledu' );
	const slack = webhook( 'https://hooks.slack.com/services/T/B/x', message );
	assert.ok( slack.text.includes( '\n' + file.url + '\n' ) );
	assert.equal( slack.unfurl_links, false );
	assert.equal( slack.unfurl_media, false );
	assert.ok( webhook( 'https://chat.googleapis.com/v1/spaces/A/messages?key=k', message ).text.includes( file.url ) );
	const telegram = webhook( 'https://api.telegram.org/bot1:x/sendMessage?chat_id=-1001', message );
	assert.ok( telegram.text.includes( file.url ) );
	assert.equal( telegram.disable_web_page_preview, true );
	const ntfy = webhook( 'https://ntfy.sh/tema', message );
	assert.ok( ntfy.message.includes( file.url ) );
	assert.equal( ntfy.click, file.url );
	const generic = webhook( 'https://ha.example.cz/api/webhook/abc', message );
	assert.equal( generic.files[ 0 ].url, file.url );
	assert.equal( generic.linksUrl, TOOL );
	assert.ok( generic.text.includes( file.url ) );
} );

test( 'oznámení o víc souborech otevře nástroj ve WordPressu; bez odkazů se nic nemění', () => {
	const several = buildMessage( SETTINGS, { count: 2, bytes: 3000, files: [ fileOf( 'a.png' ), fileOf( 'b.png', '' ) ] } );
	assert.equal( several.url, TOOL );
	assert.deepEqual( several.actions, [] );
	assert.equal( buildMessage( { ...SETTINGS, linksUrl: '' }, { count: 2, bytes: 3000, files: [ fileOf( 'a.png' ), fileOf( 'b.png' ) ] } ).url, SETTINGS.filesUrl, 'nástroj ještě nikdo neotevřel' );
	const without = buildMessage( SETTINGS, { count: 1, bytes: 1500, files: [ fileOf( 'a.png', '' ) ] } );
	assert.equal( without.url, SETTINGS.filesUrl );
	assert.ok( !( without.text + without.html ).includes( 'Přijaté soubory' ) );
	assert.equal( JSON.parse( new TextDecoder().decode( pushPayload( SETTINGS, without, T0 ) ) ).actions, undefined );
	assert.equal( webhook( 'https://ha.example.cz/api/webhook/abc', without ).files[ 0 ].url, null );
} );

test( 'služby s omezenou délkou zprávy: méně souborů, nikdy useknutá adresa', () => {
	const files = Array.from( { length: 10 }, ( _, index ) => fileOf( `${ index } ${ 'dlouhý název souboru s diakritikou '.repeat( 5 ) }.png` ) );
	const message = buildMessage( SETTINGS, { count: 12, bytes: 18000, files } );
	for ( const [ text, limit ] of [
		[ webhook( 'https://discord.com/api/webhooks/1/abc', message ).content, 2000 ],
		[ webhook( 'https://api.telegram.org/bot1:x/sendMessage?chat_id=-1001', message ).text, 4096 ],
		[ webhook( 'https://ntfy.sh/tema', message ).message, 4096 ],
	] ) {
		const listed = files.filter( ( file ) => text.includes( file.url ) ).length;
		assert.ok( [ ...text ].length <= limit );
		assert.ok( listed > 0 && listed < 10, String( listed ) );
		assert.equal( ( text.match( /\/R2\//g ) ?? [] ).length, listed, 'každá adresa v textu je celá' );
		assert.ok( text.includes( `… a dalších ${ 12 - listed } soubor` ), text.slice( -400 ) );
	}
	assert.ok( encoder.encode( webhook( 'https://ntfy.sh/tema', message ).message ).length <= 4096, 'limit ntfy je v bajtech' );
	const longest = buildMessage( SETTINGS, { count: 1, bytes: 1, files: [ fileOf( '😀'.repeat( 200 ) ) ] } );
	assert.ok( pushPayload( { ...SETTINGS, iconUrl: 'https://wp.example.cz/' + 'x'.repeat( 900 ) }, longest, T0 ).length > PUSH_MAX_PAYLOAD, 'text notifikace zmizí a zkracování skončí' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Tajná adresa nikam jinam

test( 'tajná adresa se nedostane do statistik a hlášení pro WordPress a soubor není stránka webu', () => {
	const path = `/R2/${ 'a'.repeat( 32 ) }/stranka`;
	assert.equal( normalizePagePath( path ), null );
	assert.equal( normalizePagePath( path + '.html' ), null );
	assert.equal( normalizePagePath( '/clanek/' ), '/clanek/' );
	assert.equal( maskLinkPath( path ), '/R2/…' );
	assert.equal( maskLinkPath( '/clanek/' ), '/clanek/' );
	const report = normalizeReport( { type: 'network-error', url: SITE + path, body: { type: 'tcp.reset' } }, SITE );
	assert.equal( report.document, '/R2/…' );
	assert.equal( isPageRequest( new Request( SITE + path ) ), false, 'middleware by odebralo Range a If-None-Match' );
	assert.equal( isPageRequest( new Request( SITE + path + '.html' ) ), false );
	assert.equal( isPageRequest( new Request( SITE + '/clanek/' ) ), true );
} );
