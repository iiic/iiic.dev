/**
* [2026-12-11] Testy publikování z aplikací: IndieAuth (functions/_lib/indieauth.js – stránka souhlasu, kódy s PKCE,
* tokeny, obnovení, odvolání, ověření adresy pro návrat podle údajů aplikace) a Micropub (functions/_lib/micropub.js –
* q=config, nový příspěvek z formuláře, JSON i multipart, předpověď adresy, limity, obrázky do R2, fronta pro WordPress).
* Databáze je skutečné schéma z migrations/ v node:sqlite (d1-memory.mjs; Node bez node:sqlite testy nad databází přeskočí),
* R2 a statické soubory (env.ASSETS) jsou podvržené.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test micropub.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import {
	ACCESS_TOKEN_TTL,
	AUTHORS_VARIABLE,
	CODE_TTL,
	ORIGIN_VARIABLE,
	clientIdOf,
	configOf,
	handleIndieAuthRequest,
	listGrants,
	linkHeaderUrls,
	redirectUriOf,
	scopesOf,
} from '../functions/_lib/indieauth.js';
import {
	BUCKET_BINDING,
	PERMALINK_VARIABLE,
	TIMEZONE_VARIABLE,
	TOKEN_SCOPE,
	USER_DAILY_POSTS,
	REACTION_PROPERTIES,
	applyOperations,
	handleMediaFileRequest,
	handleMediaUploadRequest,
	handleMicropubRequest,
	handleQueueRequest,
	imageTypeOf,
	localParts,
	pathOf,
	slugOf,
	sourceKeyOf,
	updateOf,
} from '../functions/_lib/micropub.js';
import { SESSION_COOKIE } from '../functions/_lib/session.js';
import { sha256, toBase64Url } from '../functions/_lib/webauthn.js';

const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const APP = 'https://app.example.org';
const T0 = 1_800_000_000; // 15. 1. 2027 8:00 UTC
const skip = sqlite ? false : 'Node bez node:sqlite';
const AUTHOR = 'autor-' + 'a'.repeat( 37 );
const READER = 'ctenar-' + 'b'.repeat( 36 );
const PNG = new Uint8Array( [ 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 73, 72, 68, 82 ] );

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

/** Statické soubory nasazení: /obsazeny/ a /ahoj-svete/ existují, ostatní 404 */
const createAssets = ( paths = [ '/obsazeny/', '/ahoj-svete/' ] ) => ( {
	fetch: async ( request ) => paths.includes( new URL( request.url ?? request ).pathname )
		? new Response( '<!DOCTYPE html>', { status: 200, headers: { 'Content-Type': 'text/html' } } )
		: new Response( 'Not found', { status: 404 } ),
} );

/** R2 v paměti (put / get / list jako vazba Workeru) */
const createBucket = () => {
	const objects = new Map();
	return {
		objects,
		put: async ( key, body, options = {} ) => {
			const bytes = new Uint8Array( await new Response( body ).arrayBuffer() );
			objects.set( key, { bytes, httpMetadata: options.httpMetadata ?? {}, customMetadata: options.customMetadata ?? {} } );
			return { key, size: bytes.length };
		},
		get: async ( key ) => {
			const object = objects.get( key );
			return object ? { body: new Response( object.bytes ).body, size: object.bytes.length, httpMetadata: object.httpMetadata, httpEtag: '"etag"' } : null;
		},
		list: async () => ( { objects: [ ...objects ].map( ( [ key, object ] ) => ( { key, size: object.bytes.length } ) ), truncated: false } ),
	};
};

const baseEnv = ( d1, extra = {} ) => ( {
	[ ORIGIN_VARIABLE ]: SITE,
	[ AUTHORS_VARIABLE ]: AUTHOR,
	[ PERMALINK_VARIABLE ]: '/%postname%/',
	[ TIMEZONE_VARIABLE ]: 'Europe/Prague',
	RP_NAME: 'Testovací web',
	DB: d1,
	ASSETS: createAssets(),
	[ BUCKET_BINDING ]: createBucket(),
	...extra,
} );

/** Účet a přihlášení (cookie relace) přímo v D1 */
const signIn = async ( database, userId, displayName = 'Autor' ) => {
	const token = toBase64Url( crypto.getRandomValues( new Uint8Array( 32 ) ) );
	database.prepare( 'INSERT OR IGNORE INTO users ( id, display_name, created_at ) VALUES ( ?, ?, ? )' ).run( userId, displayName, T0 - 100 );
	database.prepare( 'INSERT INTO sessions ( token_hash, user_id, credential_id, created_at, expires_at ) VALUES ( ?, ?, ?, ?, ? )' ).run( toBase64Url( await sha256( token ) ), userId, 'klic', T0 - 100, T0 + 86400 * 365 * 10 );
	return SESSION_COOKIE + '=' + token;
};

const pkce = async () => {
	const verifier = toBase64Url( crypto.getRandomValues( new Uint8Array( 40 ) ) );
	return { verifier, challenge: toBase64Url( await sha256( verifier ) ) };
};

const authorizationQuery = ( challenge, extra = {} ) => '?' + new URLSearchParams( {
	response_type: 'code',
	client_id: APP + '/',
	redirect_uri: APP + '/callback',
	state: 'stav-123',
	code_challenge: challenge,
	code_challenge_method: 'S256',
	scope: 'create media profile',
	...extra,
} ).toString();

/** @type {String[]} adresy, které by funkce stáhla, kdyby test nepodvrhl fetch (do sítě testy nesmí) */
const offlineFetches = [];

/** Výchozí fetch testů: aplikace údaje nezveřejňuje (404) */
const offlineFetch = async ( url ) => {
	offlineFetches.push( String( url ) );
	return new Response( 'Not found', { status: 404 } );
};

/** Volání /api/indieauth/<route>; vrací stav, hlavičky a JSON */
const indieauth = async ( env, route, { method = 'POST', form = null, json = null, cookie = null, origin = SITE, host = SITE, query = '', bearer = null, now = T0, fetch = offlineFetch } = {} ) => {
	const headers = {};
	let body;
	if ( form ) {
		headers[ 'Content-Type' ] = 'application/x-www-form-urlencoded';
		body = new URLSearchParams( form ).toString();
	}
	if ( json ) {
		headers[ 'Content-Type' ] = 'application/json';
		body = JSON.stringify( json );
	}
	if ( cookie ) {
		headers.Cookie = cookie;
	}
	if ( origin && method !== 'GET' ) {
		headers.Origin = origin;
	}
	if ( bearer ) {
		headers.Authorization = 'Bearer ' + bearer;
	}
	const response = await handleIndieAuthRequest( { request: new Request( host + '/api/indieauth/' + route + query, { method, headers, body, redirect: 'manual' } ), env, params: { route: route.split( '/' ) } }, { now, fetch } );
	const text = await response.text();
	return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse( text ) };
};

/** Celé povolení aplikace: souhlas autora → kód → tokeny */
const authorizeApp = async ( env, database, { scope = 'create media profile', now = T0 } = {} ) => {
	const cookie = await signIn( database, AUTHOR );
	const { verifier, challenge } = await pkce();
	const query = authorizationQuery( challenge, { scope } );
	const approved = await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: scopesOf( scope ).supported }, cookie, now } );
	assert.equal( approved.status, 200, JSON.stringify( approved.body ) );
	const code = new URL( approved.body.redirect ).searchParams.get( 'code' );
	const token = await indieauth( env, 'token', { form: { grant_type: 'authorization_code', code, client_id: APP + '/', redirect_uri: APP + '/callback', code_verifier: verifier }, now } );
	assert.equal( token.status, 200, JSON.stringify( token.body ) );
	return token.body;
};

/** Volání /api/micropub */
const micropub = async ( env, { method = 'POST', form = null, json = null, multipart = null, token = null, query = '', host = SITE, now = T0 } = {} ) => {
	const headers = token ? { Authorization: 'Bearer ' + token } : {};
	let body;
	if ( form ) {
		headers[ 'Content-Type' ] = 'application/x-www-form-urlencoded';
		body = form instanceof URLSearchParams ? form.toString() : new URLSearchParams( form ).toString();
	}
	if ( json ) {
		headers[ 'Content-Type' ] = 'application/json';
		body = JSON.stringify( json );
	}
	let request;
	if ( multipart ) {
		const encoded = new Request( 'http://x/', { method: 'POST', body: multipart } );
		const bytes = new Uint8Array( await encoded.arrayBuffer() );
		request = new Request( host + '/api/micropub' + query, { method, headers: { ...headers, 'Content-Type': encoded.headers.get( 'Content-Type' ), 'Content-Length': String( bytes.length ) }, body: bytes } );
	} else {
		request = new Request( host + '/api/micropub' + query, { method, headers, body } );
	}
	const response = await handleMicropubRequest( { request, env }, { now } );
	const text = await response.text();
	return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse( text ) };
};

const mediaUpload = async ( env, form, { token = null, now = T0 } = {} ) => {
	const encoded = new Request( 'http://x/', { method: 'POST', body: form } );
	const bytes = new Uint8Array( await encoded.arrayBuffer() );
	const headers = { 'Content-Type': encoded.headers.get( 'Content-Type' ), 'Content-Length': String( bytes.length ), ...token ? { Authorization: 'Bearer ' + token } : {} };
	const response = await handleMediaUploadRequest( { request: new Request( SITE + '/api/micropub/media', { method: 'POST', headers, body: bytes } ), env }, { now } );
	return { status: response.status, headers: response.headers, body: await response.json() };
};

const wordpressKeys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const WORDPRESS_PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', wordpressKeys.publicKey ) );

/** Token podepsaný „WordPressem“ (JWT EdDSA jako \FUNCTIONS\ANALYTICS\createToken()) */
const wordpressToken = async ( scope, { now = T0, aud = PAGES_DEV } = {} ) => {
	const encode = ( object ) => toBase64Url( new TextEncoder().encode( JSON.stringify( object ) ) );
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'https://wp.example.cz', aud, scope, sub: '0', iat: now, exp: now + 300, account: '', project: 'projekt', database: '', repository: '' } );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, wordpressKeys.privateKey, new TextEncoder().encode( input ) ) );
};

const queue = async ( env, query = '', { scope = TOKEN_SCOPE, now = T0 } = {} ) => {
	const response = await handleQueueRequest( { request: new Request( PAGES_DEV + '/api/micropub/queue' + query, { headers: { Authorization: 'Bearer ' + await wordpressToken( scope, { now } ) } } ), env: { WORDPRESS_PUBLIC_KEY, ...env } }, { now } );
	return { status: response.status, body: await response.json() };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Bez databáze

test( 'nastavení z MICROPUB_ORIGIN a MICROPUB_AUTHORS', () => {
	assert.equal( configOf( {} ), null );
	for ( const origin of [ 'http://web.example.cz', 'https://web.example.cz/blog/', 'https://a:b@web.example.cz', 'https://web.example.cz/?x', 'nesmysl' ] ) {
		assert.equal( configOf( { [ ORIGIN_VARIABLE ]: origin } ), null, origin );
	}
	const config = configOf( { [ ORIGIN_VARIABLE ]: SITE + '/', [ AUTHORS_VARIABLE ]: `${ AUTHOR } ${ READER },  x/y`, RP_NAME: 'Web' } );
	assert.equal( config.me, SITE + '/' );
	assert.equal( config.issuer, SITE + '/' );
	assert.deepEqual( [ ...config.authors ], [ AUTHOR, READER ] );
	assert.equal( config.endpoints.TOKEN, SITE + '/api/indieauth/token' );
	assert.equal( config.consentPage, SITE + '/povoleni-aplikace/' );
	assert.equal( configOf( { [ ORIGIN_VARIABLE ]: 'http://localhost:8788' } ).me, 'http://localhost:8788/' );
} );

test( 'client_id, redirect_uri a scope podle specifikace IndieAuth', () => {
	assert.equal( clientIdOf( 'https://app.example.org' ).href, 'https://app.example.org/' ); // bez cesty = „/“
	assert.equal( clientIdOf( 'https://app.example.org/a/?x=1' ).href, 'https://app.example.org/a/?x=1' );
	assert.equal( clientIdOf( 'http://127.0.0.1:3000/' ).href, 'http://127.0.0.1:3000/' );
	for ( const bad of [ 'ftp://app.example.org/', 'https://app.example.org/#x', 'https://u:p@app.example.org/', 'https://app.example.org/a/../b', 'https://app.example.org/./', 'https://10.0.0.1/', 'https://[2001:db8::1]/', '', 42 ] ) {
		assert.equal( clientIdOf( bad ), null, String( bad ) );
	}
	assert.equal( redirectUriOf( 'https://app.example.org/cb' ).href, 'https://app.example.org/cb' );
	assert.equal( redirectUriOf( 'http://localhost:8000/cb' ).href, 'http://localhost:8000/cb' );
	assert.equal( redirectUriOf( 'com.example.app:/callback' ).protocol, 'com.example.app:' ); // nativní aplikace
	for ( const bad of [ 'http://app.example.org/cb', 'javascript:alert(1)', 'data:text/html,x', 'https://app.example.org/cb#x', 'file:///etc/passwd' ] ) {
		assert.equal( redirectUriOf( bad ), null, bad );
	}
	assert.deepEqual( scopesOf( 'post media update  profile media read' ), { requested: [ 'create', 'media', 'update', 'profile', 'read' ], supported: [ 'create', 'media', 'update', 'profile' ], unsupported: [ 'read' ] } ); // [2026-12-15] update je podporované
	assert.deepEqual( linkHeaderUrls( '<https://app.example.org/cb>; rel="redirect_uri", </jiny>; rel=redirect_uri, <x>; rel="me"', 'redirect_uri', APP + '/' ), [ APP + '/cb', APP + '/jiny' ] );
	const start = performance.now();
	assert.deepEqual( linkHeaderUrls( '<'.repeat( 100000 ), 'redirect_uri', APP + '/' ), [], 'úmyslně připravená hlavička' );
	assert.ok( performance.now() - start < 500, `${ Math.round( performance.now() - start ) } ms` );
} );

test( 'slug jako WordPress, adresa podle struktury odkazů a časového pásma, typ obrázku podle bajtů', () => {
	assert.equal( slugOf( 'Příliš žluťoučký kůň úpěl ďábelské ódy!' ), 'prilis-zlutoucky-kun-upel-dabelske-ody' );
	assert.equal( slugOf( 'Straße & „uvozovky“ – <b>tučně</b>' ), 'strasse-uvozovky-tucne' );
	assert.equal( slugOf( 'Привет' ), '' );
	assert.equal( slugOf( 'a'.repeat( 100 ) ).length, 80 );
	assert.deepEqual( localParts( T0, 'Europe/Prague' ), { year: '2027', monthnum: '01', day: '15', hour: '09', minute: '00', second: '00' } );
	assert.deepEqual( localParts( T0, '+05:30' ), { year: '2027', monthnum: '01', day: '15', hour: '13', minute: '30', second: '00' } );
	assert.deepEqual( localParts( T0, 'Neznámé/Pásmo' ), { year: '2027', monthnum: '01', day: '15', hour: '08', minute: '00', second: '00' } );
	assert.equal( pathOf( '/%postname%/', 'ahoj', T0, 'Europe/Prague' ), '/ahoj/' );
	assert.equal( pathOf( '/%year%/%monthnum%/%day%/%postname%/', 'ahoj', T0 + 16 * 3600, 'Europe/Prague' ), '/2027/01/16/ahoj/' ); // 0:00 v Praze, 23:00 UTC
	assert.equal( pathOf( '/%post_id%/%postname%/', 'ahoj', T0, '' ), null );
	assert.equal( pathOf( '/%post_id%/', 'ahoj', T0, '' ), null );
	assert.equal( pathOf( '', 'ahoj', T0, '' ), null );
	assert.equal( imageTypeOf( PNG ), 'image/png' );
	assert.equal( imageTypeOf( new Uint8Array( [ 0xFF, 0xD8, 0xFF, 0xE0 ] ) ), 'image/jpeg' );
	assert.equal( imageTypeOf( new TextEncoder().encode( 'GIF89a…' ) ), 'image/gif' );
	assert.equal( imageTypeOf( new TextEncoder().encode( 'RIFF\0\0\0\0WEBPVP8 ' ) ), 'image/webp' );
	assert.equal( imageTypeOf( new TextEncoder().encode( '\0\0\0\x1cftypavif' ) ), 'image/avif' );
	assert.equal( imageTypeOf( new TextEncoder().encode( '\0\0\0\x18ftypheic' ) ), null );
	assert.equal( imageTypeOf( new TextEncoder().encode( '<svg xmlns="http://www.w3.org/2000/svg">' ) ), null );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// IndieAuth

test( 'IndieAuth: vypnuto, jiná adresa, metadata, žádost aplikace → stránka souhlasu', { skip }, async () => {
	const { d1 } = await createD1();
	assert.equal( ( await indieauth( { DB: d1 }, 'metadata', { method: 'GET' } ) ).status, 404 );
	const env = baseEnv( d1 );
	const wrongHost = await indieauth( env, 'metadata', { method: 'GET', host: PAGES_DEV } );
	assert.equal( wrongHost.status, 403 );
	assert.equal( wrongHost.body.error, 'wrong-host' );
	const metadata = await indieauth( env, 'metadata', { method: 'GET' } );
	assert.equal( metadata.status, 200 );
	assert.equal( metadata.body.issuer, SITE + '/' );
	assert.equal( metadata.body.authorization_endpoint, SITE + '/api/indieauth/authorize' );
	assert.deepEqual( metadata.body.code_challenge_methods_supported, [ 'S256' ] );
	assert.ok( ( SITE + '/api/indieauth/metadata' ).startsWith( metadata.body.issuer ), 'issuer je předpona adresy metadat' );
	assert.equal( metadata.headers.get( 'access-control-allow-origin' ), '*' );
	const query = authorizationQuery( 'x'.repeat( 43 ) );
	const redirect = await indieauth( env, 'authorize', { method: 'GET', query } );
	assert.equal( redirect.status, 302 );
	assert.equal( redirect.headers.get( 'location' ), SITE + '/povoleni-aplikace/' + query );
	assert.equal( ( await indieauth( env, 'neco', { method: 'GET' } ) ).status, 404 );
	assert.equal( ( await indieauth( env, 'token', { method: 'GET' } ) ).headers.get( 'allow' ), 'POST' );
} );

test( 'IndieAuth: stránka souhlasu – nepřihlášený, čtenář, autor; cizí Origin; chybějící PKCE', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { challenge } = await pkce();
	const query = authorizationQuery( challenge );
	const anonymous = await indieauth( env, 'consent', { json: { action: 'check', query } } );
	assert.equal( anonymous.status, 200 );
	assert.equal( anonymous.body.user, null );
	assert.equal( anonymous.body.request.clientHost, 'app.example.org' );
	assert.deepEqual( anonymous.body.request.scopes.grantable, [ 'create', 'media', 'profile' ] );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'create' ] } } ) ).status, 401 );
	const reader = await indieauth( env, 'consent', { json: { action: 'check', query }, cookie: await signIn( database, READER, 'Čtenář' ) } );
	assert.equal( reader.body.user.displayName, 'Čtenář' );
	assert.equal( reader.body.author, false );
	const readerCookie = await signIn( database, READER );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'create' ] }, cookie: readerCookie } ) ).body.error, 'not-author' );
	const cookie = await signIn( database, AUTHOR );
	const author = await indieauth( env, 'consent', { json: { action: 'check', query }, cookie } );
	assert.equal( author.body.author, true );
	assert.equal( author.body.client.id, APP + '/' );
	assert.equal( author.body.me, SITE + '/' );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'check', query }, cookie, origin: 'https://zly.example' } ) ).status, 403 );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'check', query }, cookie, origin: null } ) ).body.error, 'forbidden-origin' );
	const noPkce = await indieauth( env, 'consent', { json: { action: 'check', query: authorizationQuery( challenge, { code_challenge_method: 'plain' } ) }, cookie } );
	assert.equal( noPkce.status, 400 );
	assert.match( noPkce.body.error_description, /PKCE/ );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'update' ] }, cookie } ) ).status, 400, 'nepodporované oprávnění' );
	offlineFetches.length = 0;
	await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'create' ] }, cookie } );
	assert.deepEqual( offlineFetches, [ APP + '/' ], '[2026-12-16] povolení stáhne jen údaje aplikace (název do přehledu povolených aplikací)' );
	offlineFetches.length = 0;
	await indieauth( env, 'consent', { json: { action: 'deny', query }, cookie } );
	assert.deepEqual( offlineFetches, [], 'odmítnutí s adresou pro návrat na webu aplikace nic nestahuje' );
	const denied = await indieauth( env, 'consent', { json: { action: 'deny', query }, cookie } );
	const deniedUrl = new URL( denied.body.redirect );
	assert.equal( deniedUrl.origin + deniedUrl.pathname, APP + '/callback' );
	assert.equal( deniedUrl.searchParams.get( 'error' ), 'access_denied' );
	assert.equal( deniedUrl.searchParams.get( 'state' ), 'stav-123' );
	assert.equal( deniedUrl.searchParams.get( 'iss' ), SITE + '/' );
} );

test( 'IndieAuth: adresa pro návrat na jiném webu jen ze zveřejněných údajů aplikace', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const cookie = await signIn( database, AUTHOR );
	const { challenge } = await pkce();
	const query = authorizationQuery( challenge, { redirect_uri: 'com.example.app:/callback' } );
	const fetched = [];
	const fetchJson = async ( url ) => {
		fetched.push( url );
		return new Response( JSON.stringify( { client_id: APP, client_name: 'Aplikace‮ zlá', client_uri: APP + '/', redirect_uris: [ 'com.example.app:/callback' ] } ), { headers: { 'Content-Type': 'application/json' } } );
	};
	const ok = await indieauth( env, 'consent', { json: { action: 'check', query }, cookie, fetch: fetchJson } );
	assert.equal( ok.status, 200, JSON.stringify( ok.body ) );
	assert.equal( ok.body.verified, true );
	assert.equal( ok.body.client.name, 'Aplikace zlá', 'přepínač směru textu pryč' );
	assert.deepEqual( fetched, [ APP + '/' ] );
	const otherClient = async () => new Response( JSON.stringify( { client_id: 'https://jina.example/', redirect_uris: [ 'com.example.app:/callback' ] } ), { headers: { 'Content-Type': 'application/json' } } );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'check', query }, cookie, fetch: otherClient } ) ).body.error, 'invalid-redirect', 'metadata jiné aplikace neplatí' );
	const viaLink = async () => new Response( '<!DOCTYPE html>', { headers: { 'Content-Type': 'text/html', Link: '<com.example.app:/callback>; rel="redirect_uri"' } } );
	assert.equal( ( await indieauth( env, 'consent', { json: { action: 'check', query }, cookie, fetch: viaLink } ) ).body.verified, true );
	const offline = async () => {
		throw new Error( 'síť' );
	};
	const failed = await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'create' ] }, cookie, fetch: offline } );
	assert.equal( failed.body.error, 'invalid-redirect' );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM indieauth_codes' ).get().count, 0, 'bez ověřené adresy žádný kód' );
	const anonymous = await indieauth( env, 'consent', { json: { action: 'check', query }, fetch: fetchJson } );
	assert.equal( anonymous.status, 200 );
	assert.equal( fetched.length, 1, 'pro nepřihlášeného se nic nestahuje' );
} );

test( 'IndieAuth: kód s PKCE jen jednou, tokeny, obnovení, odvolání, introspekce, identita bez tokenu', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const cookie = await signIn( database, AUTHOR );
	const { verifier, challenge } = await pkce();
	const query = authorizationQuery( challenge );
	const approved = await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'create', 'media', 'profile' ] }, cookie } );
	const redirect = new URL( approved.body.redirect );
	assert.equal( redirect.searchParams.get( 'state' ), 'stav-123' );
	assert.equal( redirect.searchParams.get( 'iss' ), SITE + '/' );
	const code = redirect.searchParams.get( 'code' );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM indieauth_codes WHERE code_hash = ?' ).get( code ).count, 0, 'kód je v D1 jen jako hash' );
	const exchange = ( fields, now = T0 + 10 ) => indieauth( env, 'token', { form: { grant_type: 'authorization_code', code, client_id: APP, redirect_uri: APP + '/callback', code_verifier: verifier, ...fields }, now } );
	assert.equal( ( await exchange( { code_verifier: verifier.slice( 0, -1 ) + ( verifier.endsWith( 'A' ) ? 'B' : 'A' ) } ) ).body.error, 'invalid_grant', 'špatný verifier' );
	const second = await pkce(); // kód se spotřeboval i neúspěšným pokusem – nový
	const approvedAgain = await indieauth( env, 'consent', { json: { action: 'approve', query: authorizationQuery( second.challenge ), scopes: [ 'create', 'media', 'profile' ] }, cookie } );
	const code2 = new URL( approvedAgain.body.redirect ).searchParams.get( 'code' );
	const exchange2 = ( fields = {}, now = T0 + 10 ) => indieauth( env, 'token', { form: { grant_type: 'authorization_code', code: code2, client_id: APP, redirect_uri: APP + '/callback', code_verifier: second.verifier, ...fields }, now } );
	assert.equal( ( await exchange2( {}, T0 + CODE_TTL + 1 ) ).body.error, 'invalid_grant', 'vypršelý kód' );
	const third = await pkce();
	const code3 = new URL( ( await indieauth( env, 'consent', { json: { action: 'approve', query: authorizationQuery( third.challenge ), scopes: [ 'create', 'media', 'profile' ] }, cookie } ) ).body.redirect ).searchParams.get( 'code' );
	const tokenForm = { grant_type: 'authorization_code', code: code3, client_id: APP, redirect_uri: APP + '/callback', code_verifier: third.verifier };
	assert.equal( ( await indieauth( env, 'token', { form: { ...tokenForm, client_id: 'https://jina.example/' } } ) ).body.error, 'invalid_grant', 'jiná aplikace' );
	const fourth = await pkce();
	const code4 = new URL( ( await indieauth( env, 'consent', { json: { action: 'approve', query: authorizationQuery( fourth.challenge ), scopes: [ 'create', 'media', 'profile' ] }, cookie } ) ).body.redirect ).searchParams.get( 'code' );
	const tokens = await indieauth( env, 'token', { form: { ...tokenForm, code: code4, code_verifier: fourth.verifier } } );
	assert.equal( tokens.status, 200, JSON.stringify( tokens.body ) );
	assert.equal( tokens.body.token_type, 'Bearer' );
	assert.equal( tokens.body.me, SITE + '/' );
	assert.equal( tokens.body.scope, 'create media profile' );
	assert.equal( tokens.body.expires_in, ACCESS_TOKEN_TTL );
	assert.deepEqual( tokens.body.profile, { name: 'Testovací web', url: SITE + '/' } );
	assert.equal( tokens.headers.get( 'cache-control' ), 'no-store' );
	assert.equal( ( await indieauth( env, 'token', { form: { ...tokenForm, code: code4, code_verifier: fourth.verifier } } ) ).body.error, 'invalid_grant', 'kód jen jednou' );

	const introspect = await indieauth( env, 'introspect', { form: { token: tokens.body.access_token }, bearer: tokens.body.access_token } );
	assert.deepEqual( { active: introspect.body.active, me: introspect.body.me, client_id: introspect.body.client_id }, { active: true, me: SITE + '/', client_id: APP + '/' } );
	assert.equal( ( await indieauth( env, 'introspect', { form: { token: tokens.body.access_token } } ) ).status, 401, 'introspekce jen s tokenem v hlavičce' );

	const refreshed = await indieauth( env, 'token', { form: { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: APP + '/', scope: 'create' }, now: T0 + 100 } );
	assert.equal( refreshed.status, 200, JSON.stringify( refreshed.body ) );
	assert.equal( refreshed.body.scope, 'create' );
	assert.notEqual( refreshed.body.access_token, tokens.body.access_token );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=config', token: tokens.body.access_token, now: T0 + 100 } ) ).status, 401, 'starý přístupový token po obnovení neplatí' );
	assert.equal( ( await indieauth( env, 'token', { form: { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: APP + '/' }, now: T0 + 100 } ) ).body.error, 'invalid_grant', 'starý obnovovací token neplatí' );
	assert.equal( ( await indieauth( env, 'token', { form: { grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: APP + '/', scope: 'create media' }, now: T0 + 100 } ) ).status, 400, 'víc oprávnění, než bylo' );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=config', token: refreshed.body.access_token, now: T0 + 100 } ) ).status, 200 );
	assert.equal( ( await indieauth( env, 'revoke', { form: { token: refreshed.body.refresh_token } } ) ).status, 200 );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=config', token: refreshed.body.access_token, now: T0 + 100 } ) ).status, 401, 'odvolání obnovovacího tokenu odvolá i přístupový' );
	assert.equal( ( await indieauth( env, 'revoke', { form: { token: 'neznamy' } } ) ).status, 200 );

	const fifth = await pkce();
	const profileCode = new URL( ( await indieauth( env, 'consent', { json: { action: 'approve', query: authorizationQuery( fifth.challenge, { scope: 'profile' } ), scopes: [ 'profile' ] }, cookie } ) ).body.redirect ).searchParams.get( 'code' );
	const identity = await indieauth( env, 'authorize', { form: { grant_type: 'authorization_code', code: profileCode, client_id: APP + '/', redirect_uri: APP + '/callback', code_verifier: fifth.verifier } } );
	assert.deepEqual( identity.body, { me: SITE + '/', profile: { name: 'Testovací web', url: SITE + '/' } } );
	const sixth = await pkce();
	const noScopeCode = new URL( ( await indieauth( env, 'consent', { json: { action: 'approve', query: authorizationQuery( sixth.challenge, { scope: '' } ), scopes: [] }, cookie } ) ).body.redirect ).searchParams.get( 'code' );
	assert.equal( ( await indieauth( env, 'token', { form: { grant_type: 'authorization_code', code: noScopeCode, client_id: APP + '/', redirect_uri: APP + '/callback', code_verifier: sixth.verifier } } ) ).body.error, 'invalid_grant', 'bez scope žádný token' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Micropub

test( 'Micropub: token, q=config, vytvoření z formuláře s předpovězenou adresou, obsazené adresy', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=config' } ) ).body.error, 'unauthorized' );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=config', token: 'x'.repeat( 43 ) } ) ).body.error, 'invalid_token' );
	const { access_token: token } = await authorizeApp( env, database );
	const config = await micropub( env, { method: 'GET', query: '?q=config', token } );
	assert.equal( config.body[ 'media-endpoint' ], SITE + '/api/micropub/media' );
	assert.deepEqual( config.body[ 'syndicate-to' ], [] );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=config&access_token=' + token } ) ).status, 200, 'token v dotazu' );
	assert.equal( ( await micropub( env, { method: 'GET', query: '?q=source&url=' + SITE + '/x/', token } ) ).body.error, 'invalid_request' );
	assert.equal( ( await micropub( { ...env, [ BUCKET_BINDING ]: undefined }, { method: 'GET', query: '?q=config', token } ) ).body[ 'media-endpoint' ], undefined, 'bez R2 bez media endpointu' );

	const form = new URLSearchParams( [ [ 'h', 'entry' ], [ 'name', 'Ahoj světe' ], [ 'content', 'První odstavec.\n\nDruhý.' ], [ 'category[]', 'IndieWeb' ], [ 'category[]', 'Fotky' ], [ 'category[]', 'https://osoba.example/' ], [ 'access_token', token ] ] );
	const created = await micropub( env, { form } );
	assert.equal( created.status, 202, JSON.stringify( created.body ) );
	assert.equal( created.headers.get( 'location' ), SITE + '/ahoj-svete-2/', '/ahoj-svete/ už na webu je' );
	assert.equal( created.headers.get( 'access-control-expose-headers' ), 'Location' );
	const row = database.prepare( 'SELECT * FROM micropub_posts' ).get();
	assert.equal( row.user_id, AUTHOR );
	assert.equal( row.client_id, APP + '/' );
	assert.equal( row.status, 'publish' );
	assert.deepEqual( JSON.parse( row.properties ), { name: [ 'Ahoj světe' ], content: [ 'První odstavec.\n\nDruhý.' ], category: [ 'IndieWeb', 'Fotky' ], published: [ '2027-01-15T08:00:00Z' ], 'post-status': [ 'published' ], visibility: [ 'public' ] } );

	const again = await micropub( env, { form: { h: 'entry', name: 'Ahoj světe' }, token } );
	assert.equal( again.headers.get( 'location' ), SITE + '/ahoj-svete-3/', 'adresa přijatého příspěvku je obsazená' );
	const note = await micropub( env, { form: { h: 'entry', content: 'Krátká poznámka bez názvu, která má víc slov než šest.' }, token } );
	assert.equal( note.headers.get( 'location' ), SITE + '/kratka-poznamka-bez-nazvu-ktera-ma/' );
	const slugged = await micropub( env, { form: { h: 'entry', content: 'x', 'mp-slug': 'Vlastní Slug' }, token } );
	assert.equal( slugged.headers.get( 'location' ), SITE + '/vlastni-slug/' );
	const reserved = await micropub( env, { form: { h: 'entry', name: 'API' }, token } );
	assert.equal( reserved.headers.get( 'location' ), SITE + '/api-1/', 'rezervované slovo' );
	const numeric = await micropub( env, { form: { h: 'entry', name: '2026' }, token } );
	assert.equal( numeric.headers.get( 'location' ), SITE + '/2026-1/', 'jen číslice' );
	const cyrillic = await micropub( env, { form: { h: 'entry', content: 'Привет мир' }, token } );
	assert.equal( cyrillic.headers.get( 'location' ), SITE + '/prispevek-2027-01-15-0900/' );
	const dated = await micropub( { ...env, [ PERMALINK_VARIABLE ]: '/%year%/%monthnum%/%postname%/' }, { form: { h: 'entry', name: 'Starší', published: '2026-03-01T12:00:00+01:00' }, token } );
	assert.equal( dated.headers.get( 'location' ), SITE + '/2026/03/starsi/' );
	const unknown = await micropub( { ...env, [ PERMALINK_VARIABLE ]: '/%post_id%/' }, { form: { h: 'entry', name: 'Neznámá' }, token } );
	assert.equal( unknown.headers.get( 'location' ), SITE + '/', 'adresu nejde předpovědět – úvodní stránka' );
	assert.equal( ( await micropub( env, { form: { h: 'entry', name: 'Z pages.dev' }, token, host: PAGES_DEV } ) ).status, 403 );
} );

test( 'Micropub: JSON s HTML, koncept, oprávnění draft, odmítnuté vlastnosti a akce, limity', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { access_token: token } = await authorizeApp( env, database );
	const created = await micropub( env, { json: { type: [ 'h-entry' ], properties: { content: [ { html: '<p>Ahoj <b>světe</b></p>' } ], photo: [ { value: 'https://obrazky.example/a.jpg', alt: 'Popis' }, 'https://obrazky.example/b.jpg' ], 'post-status': [ 'draft' ], 'mp-slug': [ 'json' ] } }, token } );
	assert.equal( created.status, 202, JSON.stringify( created.body ) );
	assert.equal( created.headers.get( 'location' ), SITE + '/json/' );
	const row = database.prepare( 'SELECT status, properties FROM micropub_posts' ).get();
	assert.equal( row.status, 'draft' );
	assert.deepEqual( JSON.parse( row.properties ).photo, [ { value: 'https://obrazky.example/a.jpg', alt: 'Popis' }, 'https://obrazky.example/b.jpg' ] );
	assert.deepEqual( JSON.parse( row.properties ).content, [ { html: '<p>Ahoj <b>světe</b></p>' } ] );
	assert.equal( JSON.parse( row.properties )[ 'mp-slug' ], undefined, 'příkazy mp-* se neukládají' );

	for ( const [ body, pattern ] of [
		[ { h: 'entry', 'in-reply-to': 'javascript:alert(1)', content: 'x' }, /in-reply-to/ ], // [2026-12-15] odpovědi web přijímá, jen na adresu http(s)
		[ { h: 'entry', 'quotation-of': 'https://jiny.example/clanek/' }, /citace/ ], // [2026-12-16] lajky, sdílení a záložky web přijímá
		[ { h: 'entry', rsvp: 'yes' }, /RSVP/ ],
		[ { h: 'event', name: 'Akce' }, /h-entry/ ],
		[ { action: 'update', url: SITE + '/json/' }, /JSON/ ], // [2026-12-15] úpravy jen v JSON
		[ { action: 'zrus', url: SITE + '/json/' }, /Neznámá akce/ ],
		[ { h: 'entry' }, /název, obsah ani fotku/ ],
		[ { h: 'entry', content: 'x', visibility: 'tajne' }, /visibility/ ],
		[ { h: 'entry', content: 'x', published: 'včera' }, /published/ ],
		[ { h: 'entry', content: 'x', photo: 'javascript:alert(1)' }, /photo/ ],
	] ) {
		const response = await micropub( env, { form: body, token } );
		assert.equal( response.status, 400, JSON.stringify( body ) );
		assert.match( response.body.error_description, pattern );
	}
	assert.equal( ( await micropub( env, { json: { type: [ 'h-entry' ], properties: { content: 'bez pole' } }, token } ) ).status, 400 );
	assert.equal( ( await micropub( env, { form: { h: 'entry', content: 'x', visibility: 'unlisted' }, token } ) ).status, 202 ); // [2027-01-02] neveřejný článek
	assert.deepEqual( JSON.parse( database.prepare( 'SELECT properties FROM micropub_posts ORDER BY id DESC' ).get().properties ).visibility, [ 'unlisted' ] );
	assert.equal( ( await micropub( env, { form: { h: 'entry', content: 'x' }, token: token, method: 'PUT' } ) ).status, 405 );

	const draftOnly = await authorizeApp( env, database, { scope: 'draft' } );
	const forced = await micropub( env, { form: { h: 'entry', content: 'Jen koncept' }, token: draftOnly.access_token } );
	assert.equal( forced.status, 202 );
	assert.equal( database.prepare( 'SELECT status FROM micropub_posts ORDER BY id DESC' ).get().status, 'draft', 'oprávnění draft = vždy koncept' );
	const mediaOnly = await authorizeApp( env, database, { scope: 'media' } );
	assert.equal( ( await micropub( env, { form: { h: 'entry', content: 'x' }, token: mediaOnly.access_token } ) ).body.error, 'insufficient_scope' );

	const insert = database.prepare( 'INSERT INTO micropub_posts ( uid, user_id, client_id, path, slug, status, published, properties, created_at ) VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, ? )' );
	for ( let index = 0; index < USER_DAILY_POSTS; index++ ) {
		insert.run( 'uid-' + index, AUTHOR, APP + '/', '/limit-' + index + '/', 'limit-' + index, 'publish', T0, '{}', T0 - 10 );
	}
	const limited = await micropub( env, { form: { h: 'entry', content: 'x' }, token } );
	assert.equal( limited.status, 429 );
	assert.equal( ( await micropub( env, { form: { h: 'entry', content: 'x' }, token, now: T0 + 86400 } ) ).status, 202, 'za 24 h zase jde' );

	assert.equal( ( await micropub( { ...env, [ AUTHORS_VARIABLE ]: '' }, { form: { h: 'entry', content: 'x' }, token } ) ).body.error, 'invalid_token', 'odebraný autor ztratí tokeny' );
} );

test( 'Micropub: obrázek přes media endpoint a v multipart, jen obrázky, R2 a čtení', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { access_token: token } = await authorizeApp( env, database );
	const form = new FormData();
	form.append( 'file', new File( [ PNG ], 'fotka.png', { type: 'image/png' } ) );
	const uploaded = await mediaUpload( env, form, { token } );
	assert.equal( uploaded.status, 201, JSON.stringify( uploaded.body ) );
	const location = uploaded.headers.get( 'location' );
	assert.match( location, /^https:\/\/web\.example\.cz\/api\/micropub\/media\/[0-9a-f-]{36}\.png$/ );
	const key = 'micropub/' + location.split( '/' ).at( -1 );
	assert.ok( env[ BUCKET_BINDING ].objects.has( key ) );
	assert.equal( database.prepare( 'SELECT content_type FROM micropub_media WHERE key = ?' ).get( key ).content_type, 'image/png' );
	assert.equal( database.prepare( 'SELECT objects FROM upload_storage' ).get().objects, 1, 'obrázek se započítal do kvóty' );

	const file = await handleMediaFileRequest( { request: new Request( location ), env, params: { file: location.split( '/' ).at( -1 ) } } );
	assert.equal( file.status, 200 );
	assert.equal( file.headers.get( 'content-type' ), 'image/png' );
	assert.equal( file.headers.get( 'x-content-type-options' ), 'nosniff' );
	assert.deepEqual( new Uint8Array( await file.arrayBuffer() ), PNG );
	assert.equal( ( await handleMediaFileRequest( { request: new Request( SITE + '/api/micropub/media/../x' ), env, params: { file: '..' } } ) ).status, 404 );

	const svg = new FormData();
	svg.append( 'file', new File( [ '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' ], 'x.png', { type: 'image/png' } ) );
	assert.equal( ( await mediaUpload( env, svg, { token } ) ).status, 415, 'SVG v přestrojení' );
	const noToken = new FormData();
	noToken.append( 'file', new File( [ PNG ], 'a.png' ) );
	assert.equal( ( await mediaUpload( env, noToken ) ).status, 401 );
	const withFormToken = new FormData();
	withFormToken.append( 'access_token', token );
	withFormToken.append( 'file', new File( [ PNG ], 'a.png' ) );
	assert.equal( ( await mediaUpload( env, withFormToken ) ).status, 201, 'token v poli access_token' );

	const multipart = new FormData();
	multipart.append( 'h', 'entry' );
	multipart.append( 'content', 'Fotka z výletu' );
	multipart.append( 'photo', new File( [ PNG ], 'vylet.png', { type: 'image/png' } ) );
	const created = await micropub( env, { multipart, token } );
	assert.equal( created.status, 202, JSON.stringify( created.body ) );
	const photo = JSON.parse( database.prepare( 'SELECT properties FROM micropub_posts' ).get().properties ).photo[ 0 ];
	assert.match( photo, /^https:\/\/web\.example\.cz\/api\/micropub\/media\/[0-9a-f-]{36}\.png$/ );

	const objectsBefore = env[ BUCKET_BINDING ].objects.size;
	const invalid = new FormData();
	invalid.append( 'h', 'entry' );
	invalid.append( 'rsvp', 'yes' ); // [2026-12-16] like-of už web přijímá
	invalid.append( 'photo', new File( [ PNG ], 'x.png' ) );
	assert.equal( ( await micropub( env, { multipart: invalid, token } ) ).status, 400 );
	assert.equal( env[ BUCKET_BINDING ].objects.size, objectsBefore, 'neplatný příspěvek obrázek neuloží' );
} );

test( '/api/micropub/queue: token WordPressu, příspěvky od kurzoru po stránkách', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { access_token: token } = await authorizeApp( env, database );
	for ( const name of [ 'První', 'Druhý', 'Třetí' ] ) {
		await micropub( env, { form: { h: 'entry', name }, token } );
	}
	assert.equal( ( await queue( env, '', { scope: 'ddt-dashboard' } ) ).status, 401, 'token jiného nástroje' );
	assert.equal( ( await queue( { ...env, [ ORIGIN_VARIABLE ]: '' } ) ).status, 404 );
	const first = await queue( env, '?limit=2' );
	assert.equal( first.status, 200, JSON.stringify( first.body ) );
	assert.equal( first.body.version, 1 );
	assert.equal( first.body.origin, SITE );
	assert.deepEqual( first.body.items.map( ( item ) => item.slug ), [ 'prvni', 'druhy' ] );
	assert.equal( first.body.items[ 0 ].url, SITE + '/prvni/' );
	assert.equal( first.body.items[ 0 ].userId, AUTHOR );
	assert.equal( first.body.items[ 0 ].status, 'publish' );
	assert.deepEqual( first.body.items[ 0 ].properties.name, [ 'První' ] );
	assert.equal( first.body.more, true );
	const second = await queue( env, '?limit=2&after=' + first.body.next.after );
	assert.deepEqual( second.body.items.map( ( item ) => item.slug ), [ 'treti' ] );
	assert.equal( second.body.more, false );
	assert.deepEqual( ( await queue( env, '?after=' + second.body.next.after ) ).body.items, [] );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-15] Fáze 2: úpravy, mazání, obnovení, q=source, odpovědi a stav příspěvků z WordPressu

/** Zápis stavu příspěvků „z WordPressu“ (POST /api/micropub/queue) */
const pushSources = async ( env, data, { scope = TOKEN_SCOPE, now = T0 } = {} ) => {
	const response = await handleQueueRequest( { request: new Request( PAGES_DEV + '/api/micropub/queue', { method: 'POST', headers: { Authorization: 'Bearer ' + await wordpressToken( scope, { now } ), 'Content-Type': 'application/json' }, body: JSON.stringify( data ) } ), env: { WORDPRESS_PUBLIC_KEY, ...env } }, { now } );
	return { status: response.status, body: await response.json() };
};

/** q=source */
const source = async ( env, token, postUrl, extra = '' ) => micropub( env, { method: 'GET', token, query: '?q=source&url=' + encodeURIComponent( postUrl ) + extra } );

test( 'úprava: replace, add a delete podle specifikace, kontrola výsledku, h-cite v odpovědi', () => {
	const current = { name: [ 'Titulek' ], content: [ 'Text' ], category: [ 'a', 'b' ], photo: [ 'https://f.example/1.jpg', { value: 'https://f.example/2.jpg', alt: 'Dva' } ], summary: [ 'Shrnutí' ] };
	const { operations, properties } = updateOf( {
		replace: { content: [ { html: '<p>Nový</p>' } ], 'in-reply-to': [ { type: [ 'h-cite' ], properties: { url: [ 'https://jiny.example/a' ], name: [ 'Článek' ] } } ] },
		add: { category: [ 'c', 'a' ] },
		delete: { photo: [ { value: 'https://f.example/2.jpg' } ], category: [ 'b' ] },
	}, current );
	assert.deepEqual( operations.replace, { content: [ { html: '<p>Nový</p>' } ], 'in-reply-to': [ 'https://jiny.example/a' ] } );
	assert.deepEqual( operations.add, { category: [ 'c', 'a' ] } );
	assert.deepEqual( properties.category, [ 'a', 'c' ], 'add bez opakování, delete jen hodnotu' );
	assert.deepEqual( properties.photo, [ 'https://f.example/1.jpg' ], 'fotka podle adresy, i s alt' );
	assert.deepEqual( current.category, [ 'a', 'b' ], 'původní vlastnosti se nemění' );
	assert.deepEqual( updateOf( { delete: [ 'summary', 'category' ] }, current ).properties.summary, undefined );
	assert.deepEqual( applyOperations( { name: [ 'x' ] }, { replace: { name: [] } } ), {}, 'replace prázdným polem = smazat' );

	for ( const [ update, pattern ] of [
		[ {}, /replace, add nebo delete/ ],
		[ { replace: { published: [ '2027-01-01' ] } }, /published/ ],
		[ { replace: { 'mp-slug': [ 'jinak' ] } }, /Adresu/ ],
		[ { replace: { location: [ 'geo:1,2' ] } }, /location/ ],
		[ { replace: { name: 'bez pole' } }, /pole/ ],
		[ { add: { name: [ 'Druhý' ] } }, /replace/ ],
		[ { add: { category: [] } }, /neprázdné/ ],
		[ { delete: [ 'name', 'content', 'photo' ] }, /název, obsah ani fotku/ ],
		[ { delete: 'name' }, /delete musí být/ ],
		[ { add: { category: Array.from( { length: 20 }, ( _, index ) => 'n' + index ) } }, /víc než 20/ ],
		[ { add: { 'in-reply-to': [ 'https://a.example/', 'https://b.example/' ] } }, /jen na 1/ ],
		[ { replace: { 'post-status': [ 'deleted' ] } }, /post-status/ ],
		[ { add: { photo: [ 'javascript:alert(1)' ] } }, /photo/ ],
		[ { add: { category: [ ' ' ] } }, /nic nemění/ ],
	] ) {
		assert.throws( () => updateOf( update, current ), ( error ) => pattern.test( error.message ), JSON.stringify( update ) );
	}
	assert.equal( sourceKeyOf( 'https://web.example.cz/a%c4%8d/#x', { origin: SITE } ), SITE + '/a%C4%8D/', 'bez fragmentu, %xx velkými' );
	assert.equal( sourceKeyOf( 'https://jiny.example/a/', { origin: SITE } ), '' );
} );

test( 'Micropub: odpověď, q=source, úprava, smazání a obnovení příspěvku z aplikace; akce ve frontě', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { access_token: token } = await authorizeApp( env, database, { scope: 'create update delete media' } );
	const created = await micropub( env, { form: { h: 'entry', content: 'Souhlasím s tebou', 'in-reply-to': 'https://jiny.example/clanek/', 'mp-slug': 'odpoved', 'category[]': 'diskuze' }, token } );
	assert.equal( created.status, 202, JSON.stringify( created.body ) );
	const url = SITE + '/odpoved/';
	assert.deepEqual( JSON.parse( database.prepare( 'SELECT properties FROM micropub_posts' ).get().properties )[ 'in-reply-to' ], [ 'https://jiny.example/clanek/' ] );

	const full = await source( env, token, url );
	assert.equal( full.status, 200, JSON.stringify( full.body ) );
	assert.deepEqual( full.body.type, [ 'h-entry' ] );
	assert.deepEqual( full.body.properties[ 'in-reply-to' ], [ 'https://jiny.example/clanek/' ] );
	assert.deepEqual( full.body.properties.url, [ url ] );
	assert.deepEqual( ( await source( env, token, SITE + '/odpoved', '&properties[]=content&properties[]=neni' ) ).body, { properties: { content: [ 'Souhlasím s tebou' ] } }, 'bez lomítka na konci, jen vyžádané vlastnosti' );
	assert.match( ( await source( env, token, SITE + '/neexistuje/' ) ).body.error_description, /nezná/ );
	assert.match( ( await source( env, token, 'https://jiny.example/odpoved/' ) ).body.error_description, /není adresa příspěvku/ );
	assert.deepEqual( ( await micropub( env, { method: 'GET', token, query: '?q=config' } ) ).body.q, [ 'config', 'syndicate-to', 'source' ] );

	const updated = await micropub( env, { json: { action: 'update', url, replace: { content: [ 'Souhlasím, jen trochu.' ] }, add: { category: [ 'názor' ] }, delete: [ 'in-reply-to' ] }, token, now: T0 + 60 } );
	assert.equal( updated.status, 200, JSON.stringify( updated.body ) );
	const after = ( await source( env, token, url ) ).body.properties;
	assert.deepEqual( after.content, [ 'Souhlasím, jen trochu.' ] );
	assert.deepEqual( after.category, [ 'diskuze', 'názor' ] );
	assert.equal( after[ 'in-reply-to' ], undefined );
	assert.deepEqual( after.updated, [ '2027-01-15T08:01:00Z' ] );

	assert.equal( ( await micropub( env, { form: { action: 'delete', url }, token } ) ).status, 200 );
	assert.match( ( await source( env, token, url ) ).body.error_description, /smazaný/ );
	assert.match( ( await micropub( env, { json: { action: 'update', url, replace: { name: [ 'X' ] } }, token } ) ).body.error_description, /smazaný/ );
	assert.equal( ( await micropub( env, { form: { action: 'delete', url }, token } ) ).body.status, 'unchanged', 'smazat smazaný = nic' );
	assert.equal( ( await micropub( env, { json: { action: 'undelete', url }, token } ) ).status, 200 );
	assert.equal( ( await source( env, token, url ) ).status, 200 );

	const actions = await queue( env, '?kind=actions' );
	assert.equal( actions.status, 200, JSON.stringify( actions.body ) );
	assert.equal( actions.body.kind, 'actions' );
	assert.equal( actions.body.sourcesRevision, '' );
	assert.deepEqual( actions.body.items.map( ( item ) => item.action ), [ 'update', 'delete', 'undelete' ] );
	assert.deepEqual( actions.body.items[ 0 ].operations, { replace: { content: [ 'Souhlasím, jen trochu.' ] }, add: { category: [ 'názor' ] }, delete: { 'in-reply-to': true } } );
	assert.equal( actions.body.items[ 0 ].uid, database.prepare( 'SELECT uid FROM micropub_posts' ).get().uid );
	assert.equal( actions.body.items[ 0 ].userId, AUTHOR );
	assert.deepEqual( ( await queue( env, '?kind=actions&after=' + actions.body.items[ 1 ].id ) ).body.items.map( ( item ) => item.action ), [ 'undelete' ] );
	assert.equal( ( await queue( env, '?kind=nic' ) ).status, 400 );

	// oprávnění: bez update / delete, jiný autor, zveřejnění konceptu bez create
	const createOnly = await authorizeApp( env, database, { scope: 'create' } );
	assert.equal( ( await micropub( env, { json: { action: 'update', url, replace: { name: [ 'X' ] } }, token: createOnly.access_token } ) ).body.error, 'insufficient_scope' );
	assert.equal( ( await micropub( env, { form: { action: 'delete', url }, token: createOnly.access_token } ) ).body.error, 'insufficient_scope' );
	const undeleteOnly = await authorizeApp( env, database, { scope: 'undelete' } );
	assert.equal( ( await micropub( env, { form: { action: 'delete', url }, token: undeleteOnly.access_token } ) ).body.error, 'insufficient_scope' );
	assert.equal( ( await micropub( env, { form: { action: 'undelete', url }, token: undeleteOnly.access_token } ) ).body.status, 'unchanged' );

	const OTHER = 'jiny-autor-' + 'c'.repeat( 30 );
	const otherEnv = { ...env, [ AUTHORS_VARIABLE ]: AUTHOR + ' ' + OTHER };
	const otherCookie = await signIn( database, OTHER, 'Jiný autor' );
	const { verifier, challenge } = await pkce();
	const approved = await indieauth( otherEnv, 'consent', { json: { action: 'approve', query: authorizationQuery( challenge, { scope: 'update delete' } ), scopes: [ 'update', 'delete' ] }, cookie: otherCookie } );
	const otherToken = ( await indieauth( otherEnv, 'token', { form: { grant_type: 'authorization_code', code: new URL( approved.body.redirect ).searchParams.get( 'code' ), client_id: APP + '/', redirect_uri: APP + '/callback', code_verifier: verifier } } ) ).body.access_token;
	assert.equal( ( await micropub( otherEnv, { json: { action: 'update', url, replace: { name: [ 'Cizí' ] } }, token: otherToken } ) ).status, 403, 'cizí příspěvek' );
	assert.equal( ( await source( otherEnv, otherToken, url ) ).body.error, 'forbidden' );

	const draft = await micropub( env, { form: { h: 'entry', content: 'Koncept', 'post-status': 'draft', 'mp-slug': 'koncept' }, token } );
	assert.equal( draft.status, 202 );
	const updateOnly = await authorizeApp( env, database, { scope: 'update' } );
	assert.equal( ( await micropub( env, { json: { action: 'update', url: SITE + '/koncept/', replace: { 'post-status': [ 'published' ] } }, token: updateOnly.access_token } ) ).body.error, 'insufficient_scope', 'zveřejnit koncept jen s create' );
	assert.equal( ( await micropub( env, { json: { action: 'update', url: SITE + '/koncept/', replace: { 'post-status': [ 'published' ] } }, token } ) ).status, 200 );
} );

test( '/api/micropub/queue POST: stav příspěvků z WordPressu, neprovedené akce, přejmenovaná adresa, reset', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { access_token: token } = await authorizeApp( env, database, { scope: 'create update delete' } );
	await micropub( env, { form: { h: 'entry', name: 'Z aplikace', content: 'Text', 'mp-slug': 'z-aplikace' }, token } );
	const uid = database.prepare( 'SELECT uid FROM micropub_posts' ).get().uid;
	const predicted = SITE + '/z-aplikace/';

	// aplikace upraví příspěvek dřív, než ho export převezme
	assert.equal( ( await micropub( env, { json: { action: 'update', url: predicted, replace: { name: [ 'Upravený název' ] } }, token, now: T0 + 10 } ) ).status, 200 );
	// WordPress převzal příspěvek pod jinou adresou (slug obsazený) a akci ještě neprovedl (appliedAction 0)
	const wordpressPost = { url: SITE + '/z-aplikace-2/', uid, postId: 41, editors: [ AUTHOR ], properties: { name: [ 'Z aplikace' ], content: [ 'Text' ] }, deleted: false };
	const article = { url: SITE + '/clanek-z-wordpressu/', uid: '', postId: 7, editors: [ AUTHOR ], properties: { name: [ 'Článek' ], content: [ { html: '<p>HTML</p>' } ] }, deleted: false };
	const pushed = await pushSources( env, { version: 1, revision: 'revize-1234', appliedAction: 0, reset: true, sources: [ wordpressPost, article ], removed: [] } );
	assert.equal( pushed.status, 200, JSON.stringify( pushed.body ) );
	assert.deepEqual( pushed.body, { version: 1, stored: 2, removed: 0, replayed: 1 } );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM micropub_sources WHERE uid = ?' ).get( uid ).count, 1, 'předpovězená adresa se smazala' );
	assert.deepEqual( ( await source( env, token, SITE + '/z-aplikace-2/' ) ).body.properties.name, [ 'Upravený název' ], 'neprovedená úprava se promítla znovu' );
	assert.deepEqual( ( await source( env, token, predicted ) ).body.properties.url, [ SITE + '/z-aplikace-2/' ], 'předpovězená adresa najde převzatý příspěvek' );
	assert.deepEqual( ( await source( env, token, SITE + '/clanek-z-wordpressu/' ) ).body.properties.content, [ { html: '<p>HTML</p>' } ] );
	assert.equal( ( await queue( env, '?kind=actions' ) ).body.sourcesRevision, 'revize-1234' );

	// WordPress akci provedl (appliedAction 1), článek smazal ve WordPressu (removed), smazaný příspěvek je v koši (deleted)
	const second = await pushSources( env, { version: 1, revision: 'revize-1234', appliedAction: 1, sources: [ { ...wordpressPost, properties: { name: [ 'Upravený název' ] }, deleted: true } ], removed: [ SITE + '/clanek-z-wordpressu/' ] } );
	assert.deepEqual( second.body, { version: 1, stored: 1, removed: 1, replayed: 0 } );
	assert.match( ( await source( env, token, SITE + '/clanek-z-wordpressu/' ) ).body.error_description, /nezná/ );
	assert.equal( ( await micropub( env, { form: { action: 'undelete', url: SITE + '/z-aplikace-2/' }, token } ) ).status, 200, 'příspěvek z koše jde obnovit' );

	// nový příspěvek se nesmí trefit do adresy, kterou má příspěvek z WordPressu (ještě nenasazený)
	await pushSources( env, { version: 1, revision: 'revize-1234', appliedAction: 2, sources: [ { ...article, url: SITE + '/obsazeno-wordpressem/', postId: 8 } ], removed: [] } );
	const collision = await micropub( env, { form: { h: 'entry', content: 'x', 'mp-slug': 'obsazeno-wordpressem' }, token } );
	assert.equal( collision.headers.get( 'location' ), SITE + '/obsazeno-wordpressem-2/' );

	// reset smaže příspěvky z WordPressu, nové příspěvky z aplikací (post_id 0) zůstanou
	await pushSources( env, { version: 1, revision: 'revize-5678', appliedAction: 3, reset: true, sources: [], removed: [] } );
	assert.deepEqual( database.prepare( 'SELECT url FROM micropub_sources ORDER BY url' ).all().map( ( row ) => row.url ), [ SITE + '/obsazeno-wordpressem-2/' ] );

	for ( const [ data, pattern ] of [
		[ { version: 2, revision: 'revize-1234', appliedAction: 0, sources: [], removed: [] }, /version/ ],
		[ { version: 1, revision: 'x', appliedAction: 0, sources: [], removed: [] }, /revision/ ],
		[ { version: 1, revision: 'revize-1234', appliedAction: 0, sources: [ { ...article, url: 'https://jiny.example/a/' } ], removed: [] }, /není na/ ],
		[ { version: 1, revision: 'revize-1234', appliedAction: 0, sources: [ { ...article, postId: 0 } ], removed: [] }, /postId/ ],
		[ { version: 1, revision: 'revize-1234', appliedAction: 0, sources: [ { ...article, editors: [ 'a b' ] } ], removed: [] }, /editors/ ],
		[ { version: 1, revision: 'revize-1234', appliedAction: 0, sources: [ { ...article, properties: { content: [ 'x'.repeat( 1000 * 1000 ) ] } } ], removed: [] }, /bajtů/ ],
	] ) {
		const response = await pushSources( env, data );
		assert.equal( response.status, 400, JSON.stringify( data ).slice( 0, 200 ) );
		assert.match( response.body.message, pattern );
	}
	assert.equal( ( await pushSources( env, { version: 1, revision: 'revize-1234', appliedAction: 0, sources: [], removed: [] }, { scope: 'ddt-mentions' } ) ).status, 401, 'token jiného nástroje' );
} );

test( '[2026-12-16] reakce: líbí se, sdílení a záložka bez textu, adresa podle druhu, jen jedna reakce, úpravy', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const { access_token: token } = await authorizeApp( env, database, { scope: 'create update media profile' } );

	assert.deepEqual( Object.keys( REACTION_PROPERTIES ), [ 'in-reply-to', 'like-of', 'repost-of', 'bookmark-of' ] );
	const config = await micropub( env, { method: 'GET', token, query: '?q=config' } );
	assert.deepEqual( config.body[ 'post-types' ].map( ( type ) => type.type ), [ 'note', 'article', 'photo', 'reply', 'like', 'repost', 'bookmark' ] );

	const like = await micropub( env, { form: { h: 'entry', 'like-of': 'https://jiny.example/clanek/#komentare' }, token } );
	assert.equal( like.status, 202, JSON.stringify( like.body ) );
	assert.equal( like.headers.get( 'location' ), SITE + '/libi-se-2027-01-15-0900/', 'lajk bez názvu a textu: adresa podle druhu' );
	const repost = await micropub( env, { json: { type: [ 'h-entry' ], properties: { 'repost-of': [ { type: [ 'h-cite' ], properties: { url: [ 'https://jiny.example/sdileny/' ], name: [ 'Sdílený článek' ] } } ] } }, token } );
	assert.equal( repost.status, 202, JSON.stringify( repost.body ) );
	assert.equal( repost.headers.get( 'location' ), SITE + '/sdileni-2027-01-15-0900/' );
	const bookmark = await micropub( env, { form: { h: 'entry', 'bookmark-of': 'https://jiny.example/navod/', name: 'Dobrý návod' }, token } );
	assert.equal( bookmark.headers.get( 'location' ), SITE + '/dobry-navod/', 'záložka s názvem: slug z názvu' );
	const rows = database.prepare( 'SELECT slug, properties FROM micropub_posts ORDER BY id' ).all().map( ( row ) => [ row.slug, JSON.parse( row.properties ) ] );
	assert.deepEqual( rows[ 0 ][ 1 ][ 'like-of' ], [ 'https://jiny.example/clanek/#komentare' ] );
	assert.deepEqual( rows[ 1 ][ 1 ][ 'repost-of' ], [ 'https://jiny.example/sdileny/' ], 'z citace h-cite jen adresa' );
	assert.deepEqual( rows[ 2 ][ 1 ][ 'bookmark-of' ], [ 'https://jiny.example/navod/' ] );
	assert.deepEqual( ( await source( env, token, SITE + '/libi-se-2027-01-15-0900/' ) ).body.properties[ 'like-of' ], [ 'https://jiny.example/clanek/#komentare' ], 'q=source ukáže reakci hned' );

	for ( const [ body, pattern ] of [
		[ { h: 'entry', 'like-of': 'https://a.example/', 'repost-of': 'https://b.example/' }, /jedním způsobem/ ],
		[ { h: 'entry', 'in-reply-to': 'https://a.example/', 'bookmark-of': 'https://b.example/', content: 'x' }, /jedním způsobem/ ],
		[ { h: 'entry', 'in-reply-to': 'https://a.example/' }, /Odpověď nemá text/ ], // odpověď bez textu nedává smysl, lajk ano
		[ { h: 'entry', 'like-of': 'ftp://a.example/' }, /like-of/ ],
		[ { h: 'entry', 'bookmark-of': 'javascript:alert(1)' }, /bookmark-of/ ],
	] ) {
		const response = await micropub( env, { form: body, token } );
		assert.equal( response.status, 400, JSON.stringify( body ) );
		assert.match( response.body.error_description, pattern );
	}
	const twoLikes = new URLSearchParams( [ [ 'h', 'entry' ], [ 'like-of[]', 'https://a.example/' ], [ 'like-of[]', 'https://b.example/' ] ] );
	assert.match( ( await micropub( env, { form: twoLikes, token } ) ).body.error_description, /jen 1 adresu/ );

	// úpravy: jiná adresa lajku, přidaná druhá reakce = 400, lajk bez obsahu po úpravě zůstane platný
	const url = SITE + '/libi-se-2027-01-15-0900/';
	const replaced = await micropub( env, { json: { action: 'update', url, replace: { 'like-of': [ 'https://jiny.example/jiny/' ] } }, token } );
	assert.equal( replaced.status, 200, JSON.stringify( replaced.body ) );
	assert.deepEqual( ( await source( env, token, url ) ).body.properties[ 'like-of' ], [ 'https://jiny.example/jiny/' ] );
	const second = await micropub( env, { json: { action: 'update', url, add: { 'bookmark-of': [ 'https://jiny.example/' ] } }, token } );
	assert.equal( second.status, 400 );
	assert.match( second.body.error_description, /jedním způsobem/ );
	const swapped = await micropub( env, { json: { action: 'update', url, delete: [ 'like-of' ], add: { 'repost-of': [ 'https://jiny.example/sdileny/' ] } }, token } );
	assert.equal( swapped.status, 200, 'lajk → sdílení jednou úpravou' );
	const emptied = await micropub( env, { json: { action: 'update', url, delete: [ 'repost-of' ] }, token } );
	assert.match( emptied.body.error_description, /název, obsah ani fotku/, 'bez reakce i textu by příspěvek byl prázdný' );
	const action = database.prepare( 'SELECT operations FROM micropub_actions WHERE url = ? ORDER BY id DESC' ).get( url );
	assert.deepEqual( JSON.parse( action.operations ), { add: { 'repost-of': [ 'https://jiny.example/sdileny/' ] }, delete: { 'like-of': true } } );
} );

test( '[2026-12-16] povolené aplikace: název aplikace, přehled ve widgetu, odvolání, obnovení tokenu', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const appFetch = async ( url ) => { // aplikace zveřejňuje název
		offlineFetches.push( String( url ) );
		return Response.json( { client_id: APP + '/', client_name: '  Moje\n aplikace ', redirect_uris: [ APP + '/callback' ] } ); // JSON metadata (HTMLRewriter pro h-app v Node není)
	};
	const cookie = await signIn( database, AUTHOR );
	const { verifier, challenge } = await pkce();
	const query = authorizationQuery( challenge, { scope: 'create update' } );
	const approved = await indieauth( env, 'consent', { json: { action: 'approve', query, scopes: [ 'create', 'update' ] }, cookie, fetch: appFetch } );
	assert.equal( approved.status, 200, JSON.stringify( approved.body ) );
	const code = new URL( approved.body.redirect ).searchParams.get( 'code' );
	const tokens = await indieauth( env, 'token', { form: { grant_type: 'authorization_code', code, client_id: APP + '/', redirect_uri: APP + '/callback', code_verifier: verifier } } );
	assert.equal( tokens.status, 200, JSON.stringify( tokens.body ) );

	const listed = await indieauth( env, 'grants', { json: { action: 'list' }, cookie } );
	assert.equal( listed.status, 200, JSON.stringify( listed.body ) );
	assert.equal( listed.body.author, true );
	assert.equal( listed.body.grants.length, 1 );
	const [ grant ] = listed.body.grants;
	assert.deepEqual( { ...grant, id: 'x' }, { id: 'x', clientId: APP + '/', clientName: 'Moje aplikace', clientHost: 'app.example.org', scopes: [ 'create', 'update' ], grantedAt: T0, refreshedAt: T0, lastUsedAt: null, expiresAt: T0 + 365 * 86400 } );
	assert.equal( listed.headers.get( 'access-control-allow-origin' ), null, 'přehled jen pro web (bez CORS)' );
	assert.ok( !JSON.stringify( listed.body ).includes( 'token' ), 'tokeny ani jejich hashe přehled nemá' );

	// obnovení tokenu: název a čas povolení zůstanou, čas vydání se posune
	const refreshed = await indieauth( env, 'token', { form: { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: APP + '/' }, now: T0 + 1000 } );
	assert.equal( refreshed.status, 200 );
	const [ after ] = await listGrants( d1, AUTHOR, T0 + 1000 );
	assert.deepEqual( [ after.id, after.clientName, after.grantedAt, after.refreshedAt ], [ grant.id, 'Moje aplikace', T0, T0 + 1000 ] );
	assert.equal( ( await listGrants( d1, null, T0 ) ).length, 1, 'všechny účty (stránka ve WordPressu)' );

	// cizí účet, neplatné požadavky
	const readerCookie = await signIn( database, READER, 'Čtenář' );
	const reader = await indieauth( env, 'grants', { json: { action: 'list' }, cookie: readerCookie } );
	assert.deepEqual( reader.body, { author: false, grants: [] } );
	assert.equal( ( await indieauth( env, 'grants', { json: { action: 'revoke', grant: grant.id }, cookie: readerCookie } ) ).status, 404, 'cizí povolení neodvolá' );
	assert.equal( ( await indieauth( env, 'grants', { json: { action: 'list' } } ) ).status, 401 );
	assert.equal( ( await indieauth( env, 'grants', { json: { action: 'list' }, cookie, origin: 'https://zly.example' } ) ).status, 403 );
	assert.equal( ( await indieauth( env, 'grants', { json: { action: 'revoke', grant: 'x' }, cookie } ) ).status, 400 );
	assert.equal( ( await indieauth( env, 'grants', { method: 'GET', cookie } ) ).status, 405 );

	// odvolání: tokeny přestanou platit
	const revoked = await indieauth( env, 'grants', { json: { action: 'revoke', grant: grant.id }, cookie, now: T0 + 1000 } );
	assert.equal( revoked.status, 200 );
	assert.deepEqual( revoked.body.grants, [] );
	assert.equal( ( await micropub( env, { method: 'GET', token: refreshed.body.access_token, query: '?q=config', now: T0 + 1000 } ) ).status, 401, 'odvolaná aplikace' );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM indieauth_tokens' ).get().count, 0 );
} );
