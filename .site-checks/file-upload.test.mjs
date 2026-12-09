/**
* [2026-12-04] Testy přijímání souborů do Cloudflare R2 (functions/_lib/upload.js, trasa /api/upload): vypnuté
* přijímání, stav pro modul (GET), metody, hlavička Origin, chybějící bucket, Content-Length, prázdný a příliš velký
* soubor, „jen přihlášení“ s relací a bez ní (relace nad skutečným schématem z migrations/ v node:sqlite – Node bez
* node:sqlite tyto testy přeskočí), uložení do R2 (klíč, typ obsahu, metadata, celé tělo), čištění názvu souboru
* a typu obsahu, chyba R2. Bucket R2 je tu náhrada se stejnou metodou put().
* [2026-12-08] Kvóta (functions/_lib/upload-quota.js) je tu vypnutá (NO_QUOTA) – testuje ji upload-quota.test.mjs; tady jen
* stav pro modul (quota v odpovědi GET) a že s kvótou bez databáze API soubor nepřijme. Databáze: d1-memory.mjs.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test file-upload.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import {
	ACCESS_ANYONE,
	ACCESS_SIGNED_IN,
	ACCESS_VARIABLE,
	BUCKET_BINDING,
	ERRORS,
	FALLBACK_CONTENT_TYPE,
	FALLBACK_NAME,
	KEY_PREFIX,
	MAX_BYTES_LIMIT,
	MAX_BYTES_VARIABLE,
	MAX_NAME_LENGTH,
	RESPONSE_VERSION,
	cleanFileName,
	contentTypeOf,
	handleRequest,
	maxBytesOf,
} from '../functions/_lib/upload.js';
import { SESSION_COOKIE } from '../functions/_lib/session.js';
import { MONTHLY_BYTES_VARIABLE, MONTHLY_OPERATIONS_VARIABLE, STORAGE_VARIABLE } from '../functions/_lib/upload-quota.js';
import { sha256, toBase64Url } from '../functions/_lib/webauthn.js';

const ORIGIN = 'https://web.example.cz';
const ENDPOINT = ORIGIN + '/api/upload';
const NOW = new Date( '2026-12-04T10:20:30.000Z' );
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** @type {Object} [2026-12-08] kvóta vypnutá – všechny limity 0 (výchozí hodnoty = bezplatný objem R2 by potřebovaly D1) */
const NO_QUOTA = Object.freeze( { [ STORAGE_VARIABLE ]: '0', [ MONTHLY_BYTES_VARIABLE ]: '0', [ MONTHLY_OPERATIONS_VARIABLE ]: '0' } );

/** @type {Object} [2026-12-08] proměnné kvóty chybí = výchozí limity */
const DEFAULT_QUOTA = Object.freeze( { [ STORAGE_VARIABLE ]: undefined, [ MONTHLY_BYTES_VARIABLE ]: undefined, [ MONTHLY_OPERATIONS_VARIABLE ]: undefined } );

/** Náhrada bucketu R2: put() přečte celé tělo (jako R2) a zapamatuje si klíč, data a volby */
const createBucket = ( { fail = false } = {} ) => {
	const objects = [];
	return {
		objects,
		put: async ( key, body, options ) => {
			if ( fail ) {
				throw new Error( 'R2 nedostupné' );
			}
			const bytes = new Uint8Array( await new Response( body ).arrayBuffer() );
			objects.push( { key, bytes, options } );
			return { key, size: bytes.length };
		},
	};
};

/** Databáze se schématem ze všech migrací v paměti s rozhraním D1 ([2026-12-08] d1-memory.mjs, dřív vlastní obal jen s first()) */
const createDatabase = () => createD1();

/** Přihlášený uživatel: účet, relace s platností do expiresAt a cookie s tokenem */
const signIn = async ( database, { name = 'Jana Nováková', expiresAt = Math.floor( Date.now() / 1000 ) + 3600 } = {} ) => {
	const token = toBase64Url( crypto.getRandomValues( new Uint8Array( 32 ) ) );
	database.prepare( 'INSERT INTO users ( id, display_name, created_at ) VALUES ( ?, ?, 0 )' ).run( 'uzivatel-1', name );
	database.prepare( 'INSERT INTO sessions ( token_hash, user_id, credential_id, created_at, expires_at ) VALUES ( ?, ?, NULL, 0, ? )' )
		.run( toBase64Url( await sha256( token ) ), 'uzivatel-1', expiresAt );
	return SESSION_COOKIE + '=' + token;
};

const call = ( { method = 'POST', name = 'fotka.jpg', body = new Uint8Array( [ 1, 2, 3 ] ), headers = {}, env = {}, origin = ORIGIN, length = undefined } = {} ) => {
	const init = { method, headers: { ...( origin ? { Origin: origin } : {} ), ...headers } };
	if ( body !== null && method !== 'GET' && method !== 'HEAD' ) {
		init.body = body;
		init.headers[ 'Content-Length' ] = String( length ?? body.length );
	}
	const url = ENDPOINT + ( name === null ? '' : '?name=' + encodeURIComponent( name ) );
	return handleRequest( { request: new Request( url, init ), env: { ...NO_QUOTA, ...env } }, { now: () => NOW, randomId: () => ID } );
};

const bodyOf = async ( response ) => JSON.parse( await response.text() );

test( 'vypnuté přijímání a metody', async () => {
	for ( const env of [ {}, { [ ACCESS_VARIABLE ]: '' }, { [ ACCESS_VARIABLE ]: 'kdokoli' } ] ) {
		const response = await call( { method: 'GET', env: { ...env, [ BUCKET_BINDING ]: createBucket() } } );
		assert.equal( response.status, 404 );
		assert.equal( ( await bodyOf( response ) ).error, ERRORS.DISABLED );
	}
	const put = await call( { method: 'PUT', env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: createBucket() } } );
	assert.equal( put.status, 405 );
	assert.equal( put.headers.get( 'Allow' ), 'GET, HEAD, POST' );
	assert.equal( put.headers.get( 'Cache-Control' ), 'no-store' );
	assert.equal( put.headers.get( 'Access-Control-Allow-Origin' ), null ); // žádný CORS – jen stránky téhož webu
} );

test( 'největší soubor z UPLOAD_MAX_BYTES, nejvýš limit Cloudflare', () => {
	assert.equal( maxBytesOf( {} ), MAX_BYTES_LIMIT );
	assert.equal( maxBytesOf( { [ MAX_BYTES_VARIABLE ]: '5000000' } ), 5_000_000 );
	assert.equal( maxBytesOf( { [ MAX_BYTES_VARIABLE ]: String( MAX_BYTES_LIMIT + 1 ) } ), MAX_BYTES_LIMIT );
	assert.equal( maxBytesOf( { [ MAX_BYTES_VARIABLE ]: '0' } ), MAX_BYTES_LIMIT );
	assert.equal( maxBytesOf( { [ MAX_BYTES_VARIABLE ]: '-5' } ), MAX_BYTES_LIMIT );
	assert.equal( maxBytesOf( { [ MAX_BYTES_VARIABLE ]: '1e6' } ), MAX_BYTES_LIMIT );
} );

test( 'stav pro modul s „kdokoli“ – bez dotazu do databáze', async () => {
	const database = sqlite ? await createDatabase() : null;
	const response = await call( { method: 'GET', env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ MAX_BYTES_VARIABLE ]: '2000000', DB: database?.d1 } } );
	assert.equal( response.status, 200 );
	assert.deepEqual( await bodyOf( response ), { version: RESPONSE_VERSION, access: ACCESS_ANYONE, maxBytes: 2_000_000, signedIn: null, user: null, quota: null } );
	if ( database ) {
		assert.equal( database.queries(), 0 ); // [2026-12-08] i bez kvóty (NO_QUOTA) – s ní by se četla počítadla
	}
} );

test( 'stav pro modul s kvótou: kolik zbývá do limitů', { skip: sqlite ? false : 'Node bez node:sqlite' }, async () => { // [2026-12-08]
	const { database, d1 } = await createDatabase();
	database.exec( "UPDATE upload_storage SET bytes = 4000000000, objects = 12, counted_at = 1; INSERT INTO upload_months ( month, bytes, uploads, operations ) VALUES ( '2026-12', 50, 2, 7 )" );
	const body = await bodyOf( await call( { method: 'GET', env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, DB: d1, ...DEFAULT_QUOTA } } ) );
	assert.deepEqual( body.quota, { storage: 6_000_000_000, monthlyBytes: null, monthlyOperations: 999_993, resetsAt: '2027-01-01T00:00:00.000Z' } );
	// bez databáze nebo s chybou D1 = null (odeslání pak rozhodne API)
	assert.equal( ( await bodyOf( await call( { method: 'GET', env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, ...DEFAULT_QUOTA } } ) ) ).quota, null );
	const broken = await createD1( { failWhen: () => true } );
	assert.equal( ( await bodyOf( await call( { method: 'GET', env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, DB: broken.d1, ...DEFAULT_QUOTA } } ) ) ).quota, null );
} );

test( 'POST s kvótou bez databáze: 503 quota-unavailable, nic se neuloží', async () => { // [2026-12-08]
	const bucket = createBucket();
	const response = await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: bucket, ...DEFAULT_QUOTA } } );
	assert.equal( response.status, 503 );
	assert.equal( response.headers.get( 'Retry-After' ), '60' );
	assert.equal( ( await bodyOf( response ) ).error, ERRORS.QUOTA_UNAVAILABLE );
	assert.equal( bucket.objects.length, 0 );
} );

test( 'stav pro modul s „jen přihlášení“', { skip: sqlite ? false : 'Node bez node:sqlite' }, async () => {
	const { database, d1 } = await createDatabase();
	const env = { [ ACCESS_VARIABLE ]: ACCESS_SIGNED_IN, DB: d1 };
	assert.deepEqual( await bodyOf( await call( { method: 'GET', env } ) ), { version: RESPONSE_VERSION, access: ACCESS_SIGNED_IN, maxBytes: MAX_BYTES_LIMIT, signedIn: false, user: null, quota: null } );
	const cookie = await signIn( database );
	const signed = await bodyOf( await call( { method: 'GET', env, headers: { Cookie: 'jina=1; ' + cookie } } ) );
	assert.equal( signed.signedIn, true );
	assert.deepEqual( signed.user, { displayName: 'Jana Nováková' } );
	// podvržený nebo poškozený token = nepřihlášený
	assert.equal( ( await bodyOf( await call( { method: 'GET', env, headers: { Cookie: SESSION_COOKIE + '=' + 'A'.repeat( 43 ) } } ) ) ).signedIn, false );
	assert.equal( ( await bodyOf( await call( { method: 'GET', env, headers: { Cookie: SESSION_COOKIE + '=kratky' } } ) ) ).signedIn, false );
} );

test( 'POST: Origin, bucket, Content-Length, prázdný a příliš velký soubor', async () => {
	const bucket = createBucket();
	const env = { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ MAX_BYTES_VARIABLE ]: '10', [ BUCKET_BINDING ]: bucket };
	for ( const origin of [ null, 'https://cizi.example.cz', 'http://web.example.cz' ] ) {
		const response = await call( { env, origin } );
		assert.equal( response.status, 403, String( origin ) );
		assert.equal( ( await bodyOf( response ) ).error, ERRORS.FORBIDDEN_ORIGIN );
	}
	const noBucket = await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE } } );
	assert.equal( noBucket.status, 500 );
	assert.equal( ( await bodyOf( noBucket ) ).error, ERRORS.SERVER_MISCONFIGURED );
	const noLength = await handleRequest( { request: new Request( ENDPOINT, { method: 'POST', headers: { Origin: ORIGIN }, body: new ReadableStream( { start: ( controller ) => { controller.enqueue( new Uint8Array( 3 ) ); controller.close(); } } ), duplex: 'half' } ), env } );
	assert.equal( noLength.status, 411 );
	assert.equal( ( await bodyOf( noLength ) ).error, ERRORS.LENGTH_REQUIRED );
	const empty = await call( { env, body: new Uint8Array( 0 ) } );
	assert.equal( empty.status, 400 );
	assert.equal( ( await bodyOf( empty ) ).error, ERRORS.EMPTY_FILE );
	const large = await call( { env, body: new Uint8Array( 11 ) } );
	assert.equal( large.status, 413 );
	assert.deepEqual( await bodyOf( large ), { error: ERRORS.FILE_TOO_LARGE, message: 'Soubor je větší než 10 bajtů.', maxBytes: 10 } );
	assert.equal( bucket.objects.length, 0 ); // nic z toho se neuložilo
	assert.equal( ( await call( { env, body: new Uint8Array( 10 ) } ) ).status, 201 ); // přesně na limitu projde
} );

test( 'POST „kdokoli“: soubor v R2 s klíčem, typem obsahu a metadaty', async () => {
	const bucket = createBucket();
	const data = crypto.getRandomValues( new Uint8Array( 60_000 ) );
	const response = await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: bucket }, name: 'Dovolená 2026.jpg', body: data, headers: { 'Content-Type': 'image/JPEG; charset=binary' } } );
	assert.equal( response.status, 201 );
	assert.deepEqual( await bodyOf( response ), {
		version: RESPONSE_VERSION,
		file: { name: 'Dovolená 2026.jpg', size: 60_000, contentType: 'image/jpeg', uploaded: NOW.toISOString() },
	} );
	assert.equal( bucket.objects.length, 1 );
	const [ object ] = bucket.objects;
	assert.equal( object.key, KEY_PREFIX + '2026-12-04/' + ID + '/Dovolená 2026.jpg' );
	assert.deepEqual( object.bytes, data );
	assert.deepEqual( object.options, {
		httpMetadata: { contentType: 'image/jpeg' },
		customMetadata: { originalName: 'Dovolená 2026.jpg', uploadedAt: NOW.toISOString(), userId: '', userName: '' },
	} );
	// bez názvu a typu
	const unnamed = await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: bucket }, name: null } );
	assert.equal( unnamed.status, 201 );
	assert.equal( bucket.objects[ 1 ].key, KEY_PREFIX + '2026-12-04/' + ID + '/' + FALLBACK_NAME );
	assert.equal( bucket.objects[ 1 ].options.httpMetadata.contentType, FALLBACK_CONTENT_TYPE );
} );

test( 'POST „jen přihlášení“: bez relace 401, s relací účet v metadatech', { skip: sqlite ? false : 'Node bez node:sqlite' }, async () => {
	const { database, d1 } = await createDatabase();
	const bucket = createBucket();
	const env = { [ ACCESS_VARIABLE ]: ACCESS_SIGNED_IN, [ BUCKET_BINDING ]: bucket, DB: d1 };
	const anonymous = await call( { env } );
	assert.equal( anonymous.status, 401 );
	assert.equal( ( await bodyOf( anonymous ) ).error, ERRORS.UNAUTHENTICATED );
	const expired = await signIn( database, { expiresAt: Math.floor( Date.now() / 1000 ) - 1 } );
	assert.equal( ( await call( { env, headers: { Cookie: expired } } ) ).status, 401 );
	assert.equal( bucket.objects.length, 0 );
	database.exec( 'DELETE FROM sessions; DELETE FROM users;' );
	const cookie = await signIn( database );
	const response = await call( { env, headers: { Cookie: cookie } } );
	assert.equal( response.status, 201 );
	assert.equal( bucket.objects.length, 1 );
	assert.equal( bucket.objects[ 0 ].options.customMetadata.userId, 'uzivatel-1' );
	assert.equal( bucket.objects[ 0 ].options.customMetadata.userName, 'Jana Nováková' );
	// „jen přihlášení“ bez databáze = chyba nastavení, ne „nepřihlášený“
	const noDatabase = await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_SIGNED_IN, [ BUCKET_BINDING ]: bucket } } );
	assert.equal( noDatabase.status, 500 );
	assert.equal( ( await bodyOf( noDatabase ) ).error, ERRORS.SERVER_MISCONFIGURED );
} );

test( 'POST „kdokoli“ s přihlášeným: účet v metadatech', { skip: sqlite ? false : 'Node bez node:sqlite' }, async () => {
	const { database, d1 } = await createDatabase();
	const bucket = createBucket();
	const cookie = await signIn( database, { name: 'Petr' } );
	assert.equal( ( await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: bucket, DB: d1 }, headers: { Cookie: cookie } } ) ).status, 201 );
	assert.equal( bucket.objects[ 0 ].options.customMetadata.userName, 'Petr' );
} );

test( 'chyba R2 = 502 storage-failed', async () => {
	const response = await call( { env: { [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: createBucket( { fail: true } ) } } );
	assert.equal( response.status, 502 );
	assert.equal( ( await bodyOf( response ) ).error, ERRORS.STORAGE_FAILED );
} );

test( 'čištění názvu souboru', () => {
	assert.equal( cleanFileName( 'fotka.jpg' ), 'fotka.jpg' );
	assert.equal( cleanFileName( '../../etc/passwd' ), 'passwd' );
	assert.equal( cleanFileName( 'C:\\Users\\jana\\Plocha\\smlouva.pdf' ), 'smlouva.pdf' );
	assert.equal( cleanFileName( 'faktura\u202Egpj.exe' ), 'fakturagpj.exe' ); // přepínač směru textu pryč
	assert.equal( cleanFileName( 'a\u0000b\nc\u200Bd.txt' ), 'ab cd.txt' ); // konec řádku = mezera, nulový znak a nulová mezera pryč
	assert.equal( cleanFileName( 'a \u0007 b.txt' ), 'a b.txt' ); // po odebrání řídicího znaku nezůstanou dvě mezery
	assert.equal( cleanFileName( '  .htaccess ' ), 'htaccess' );
	assert.equal( cleanFileName( '...' ), FALLBACK_NAME );
	assert.equal( cleanFileName( '' ), FALLBACK_NAME );
	assert.equal( cleanFileName( null ), FALLBACK_NAME );
	assert.equal( cleanFileName( 'more   mezer\tv  názvu.txt' ), 'more mezer v názvu.txt' );
	assert.equal( cleanFileName( 'Cafe\u0301.txt' ), 'Café.txt' ); // NFC
	const long = cleanFileName( 'ř'.repeat( 300 ) + '.docx' );
	assert.equal( [ ...long ].length, MAX_NAME_LENGTH );
	assert.ok( long.endsWith( '.docx' ) );
	assert.ok( new TextEncoder().encode( KEY_PREFIX + '2026-12-04/' + ID + '/' + cleanFileName( '😀'.repeat( 400 ) ) ).length <= 1024 ); // limit klíče R2
} );

test( 'typ obsahu', () => {
	assert.equal( contentTypeOf( 'application/pdf' ), 'application/pdf' );
	assert.equal( contentTypeOf( 'Text/Plain; charset=UTF-8' ), 'text/plain' );
	assert.equal( contentTypeOf( 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' );
	assert.equal( contentTypeOf( '' ), FALLBACK_CONTENT_TYPE );
	assert.equal( contentTypeOf( null ), FALLBACK_CONTENT_TYPE );
	assert.equal( contentTypeOf( 'nesmysl' ), FALLBACK_CONTENT_TYPE );
	assert.equal( contentTypeOf( 'text/html\r\nX-Evil: 1' ), FALLBACK_CONTENT_TYPE );
} );
