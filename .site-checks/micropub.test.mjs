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
	handleMediaFileRequest,
	handleMediaUploadRequest,
	handleMicropubRequest,
	handleQueueRequest,
	imageTypeOf,
	localParts,
	pathOf,
	slugOf,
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
	assert.deepEqual( scopesOf( 'post media update  profile media' ), { requested: [ 'create', 'media', 'update', 'profile' ], supported: [ 'create', 'media', 'profile' ], unsupported: [ 'update' ] } );
	assert.deepEqual( linkHeaderUrls( '<https://app.example.org/cb>; rel="redirect_uri", </jiny>; rel=redirect_uri, <x>; rel="me"', 'redirect_uri', APP + '/' ), [ APP + '/cb', APP + '/jiny' ] );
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
	assert.deepEqual( offlineFetches, [], 'povolení s adresou pro návrat na webu aplikace nic nestahuje' );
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
		[ { h: 'entry', 'in-reply-to': 'https://jiny.example/clanek/', content: 'x' }, /odpovědi/ ],
		[ { h: 'entry', 'like-of': 'https://jiny.example/clanek/' }, /líbí se/ ],
		[ { h: 'event', name: 'Akce' }, /h-entry/ ],
		[ { action: 'delete', url: SITE + '/json/' }, /zatím neumí/ ],
		[ { h: 'entry' }, /název, obsah ani fotku/ ],
		[ { h: 'entry', content: 'x', visibility: 'unlisted' }, /unlisted/ ],
		[ { h: 'entry', content: 'x', published: 'včera' }, /published/ ],
		[ { h: 'entry', content: 'x', photo: 'javascript:alert(1)' }, /photo/ ],
	] ) {
		const response = await micropub( env, { form: body, token } );
		assert.equal( response.status, 400, JSON.stringify( body ) );
		assert.match( response.body.error_description, pattern );
	}
	assert.equal( ( await micropub( env, { json: { type: [ 'h-entry' ], properties: { content: 'bez pole' } }, token } ) ).status, 400 );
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
	invalid.append( 'like-of', 'https://jiny.example/' );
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
