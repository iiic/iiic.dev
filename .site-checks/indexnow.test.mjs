/**
* [2026-12-22] Testy API pro tlačítko IndexNow ve WordPressu (functions/_lib/indexnow.js, trasa /api/indexnow): token
* (podpis, scope, příjemce, platnost), údaj s adresou z tokenu, požadavek na API IndexNow (parametry, bez sledování
* přesměrování), stavový kód a podrobnost z odpovědi, další API jen po chybě sítě, vypršení času, přesměrování nebo 5xx,
* CORS. API IndexNow je podvržené přes fetch – skutečné se nevolá.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test indexnow.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import {
	ATTEMPT_ERRORS,
	CLAIM,
	ENDPOINTS,
	ERRORS,
	MAX_ATTEMPTS,
	RESPONSE_VERSION,
	TOKEN_SCOPE,
	detailOf,
	handleIndexNowRequest,
	isRetryable,
	requestUrlOf,
	shuffled,
	submissionOf,
} from '../functions/_lib/indexnow.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const API = 'https://projekt.pages.dev';
const T0 = Date.UTC( 2026, 11, 22, 12, 0, 0 ) / 1000;
const KEY = 'c0ffee42'.repeat( 8 ); // [2026-12-26] 64 šestnáctkových znaků jako skutečný klíč; složené, protože souvislou hodnotu hlásí gitleaks
const SUBMISSION = { url: 'https://web.cz/ahoj-vsichni/', key: KEY, keyLocation: 'https://web.cz/' + KEY + '.txt' };
const encoder = new TextEncoder();

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );
const sign = async ( claims ) => {
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( claims );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
};
const claimsOf = ( extra = {} ) => ( { iss: 'https://wp.example.cz', aud: API, scope: TOKEN_SCOPE, sub: '1', iat: T0, exp: T0 + 120, account: '', project: 'projekt', [ CLAIM ]: SUBMISSION, ...extra } );

/** Podvržený fetch: zapisuje požadavky, odpovědi podle seznamu (Response, nebo Error = chyba sítě) */
const createFetch = ( ...responses ) => {
	const calls = [];
	const fetchImpl = async ( url, init = {} ) => {
		calls.push( { url: String( url ), init } );
		const next = responses.length > 1 ? responses.shift() : responses[ 0 ];
		if ( next instanceof Error ) {
			throw next;
		}
		return typeof next === 'function' ? next( String( url ), init ) : next.clone();
	};
	return { calls, fetch: fetchImpl };
};

/** random() pro shuffled(): vždy 0.999… = pořadí beze změny */
const keepOrder = () => 0.999999;

/** /api/indexnow */
const call = async ( { method = 'POST', claims = claimsOf(), token = null, env = {}, fetchImpl = createFetch( new Response( null, { status: 200 } ) ).fetch, now = T0 } = {} ) => {
	const headers = {};
	if ( token !== null ) {
		headers.Authorization = 'Bearer ' + token;
	} else if ( claims ) {
		headers.Authorization = 'Bearer ' + await sign( claims );
	}
	return handleIndexNowRequest( {
		request: new Request( API + '/api/indexnow', { method, headers } ),
		env: { WORDPRESS_PUBLIC_KEY: publicKey, ...env },
	}, { now: () => now, fetch: fetchImpl, random: keepOrder } );
};

const jsonResponse = ( data, status ) => new Response( JSON.stringify( data ), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } } );

// -----------------------------------------------------------------------------------------------------------------------------
// Pomocné funkce

test( 'adresy API jsou stejné jako \\POSSIBILITIES\\INDEXNOW_ENDPOINTS ve WordPressu', () => {
	assert.deepEqual( [ ...ENDPOINTS ], [
		'https://api.indexnow.org/indexnow',
		'https://www.bing.com/indexnow',
		'https://searchadvisor.naver.com/indexnow',
		'https://search.seznam.cz/indexnow',
		'https://yandex.com/indexnow',
	] );
} );

test( 'shuffled() vrátí kopii se stejnými adresami, random() určuje pořadí', () => {
	assert.deepEqual( shuffled( ENDPOINTS, keepOrder ), [ ...ENDPOINTS ] );
	assert.deepEqual( shuffled( [ 'a', 'b', 'c' ], () => 0 ), [ 'b', 'c', 'a' ] );
	assert.deepEqual( [ ...shuffled( ENDPOINTS ) ].sort(), [ ...ENDPOINTS ].sort() );
} );

test( 'isRetryable(): další API po přesměrování a 5xx, ne po 2xx a 4xx', () => {
	for ( const status of [ 301, 302, 307, 500, 502, 503 ] ) {
		assert.equal( isRetryable( status ), true, String( status ) );
	}
	for ( const status of [ 200, 202, 400, 403, 422, 429 ] ) {
		assert.equal( isRetryable( status ), false, String( status ) );
	}
} );

test( 'requestUrlOf(): parametry url, key a keyLocation kódované, bez keyLocation když je prázdný', () => {
	const href = requestUrlOf( ENDPOINTS[ 0 ], { ...SUBMISSION, url: 'https://web.cz/a?b=1&c=ř' } );
	const url = new URL( href );
	assert.equal( url.origin + url.pathname, ENDPOINTS[ 0 ] );
	assert.equal( url.searchParams.get( 'url' ), 'https://web.cz/a?b=1&c=ř' );
	assert.equal( url.searchParams.get( 'key' ), KEY );
	assert.equal( url.searchParams.get( 'keyLocation' ), SUBMISSION.keyLocation );
	assert.equal( new URL( requestUrlOf( ENDPOINTS[ 0 ], { ...SUBMISSION, keyLocation: '' } ) ).searchParams.has( 'keyLocation' ), false );
} );

test( 'submissionOf() přijme platný údaj a odmítne neplatný', () => {
	assert.deepEqual( submissionOf( claimsOf() ), SUBMISSION );
	assert.deepEqual( submissionOf( claimsOf( { [ CLAIM ]: { url: SUBMISSION.url, key: KEY } } ) ), { url: SUBMISSION.url, key: KEY, keyLocation: '' } );
	const bad = [
		{ [ CLAIM ]: undefined },
		{ [ CLAIM ]: [ SUBMISSION ] },
		{ [ CLAIM ]: { ...SUBMISSION, url: 'ftp://web.cz/' } },
		{ [ CLAIM ]: { ...SUBMISSION, url: 'https://jmeno:heslo@web.cz/' } },
		{ [ CLAIM ]: { ...SUBMISSION, url: 'https://web.cz/' + 'a'.repeat( 2100 ) } },
		{ [ CLAIM ]: { ...SUBMISSION, key: 'kratky' } },
		{ [ CLAIM ]: { ...SUBMISSION, key: 'klíč-s-diakritikou' } },
		{ [ CLAIM ]: { ...SUBMISSION, keyLocation: 'https://jiny.cz/' + KEY + '.txt' } },
		{ [ CLAIM ]: { ...SUBMISSION, keyLocation: 'neni-adresa' } },
	];
	for ( const extra of bad ) {
		assert.throws( () => submissionOf( claimsOf( extra ) ), ( error ) => error.status === 400 && error.code === ERRORS.NO_SUBMISSION, JSON.stringify( extra ) );
	}
	assert.throws( () => submissionOf( claimsOf( { exp: T0 + 300 } ) ), ( error ) => error.status === 401 && error.code === ERRORS.INVALID_TOKEN );
} );

test( 'detailOf(): message a details z JSON, prostý text, HTML ne', async () => {
	assert.equal( await detailOf( jsonResponse( { errorCode: 'InvalidRequestParameters', message: 'Invalid request', details: [ { target: 'url', message: 'The url field is required.' } ] }, 400 ) ), 'Invalid request The url field is required.' );
	assert.equal( await detailOf( new Response( 'Forbidden\n  key', { status: 403, headers: { 'Content-Type': 'text/plain' } } ) ), 'Forbidden key' );
	assert.equal( await detailOf( new Response( '<html><body>nápověda</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } } ) ), '' );
	assert.equal( await detailOf( new Response( null, { status: 200 } ) ), '' );
	assert.equal( ( await detailOf( new Response( 'x'.repeat( 1000 ), { headers: { 'Content-Type': 'text/plain' } } ) ) ).length, 300 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// /api/indexnow

test( 'předběžný dotaz CORS: POST s hlavičkou Authorization', async () => {
	const response = await call( { method: 'OPTIONS', claims: null } );
	assert.equal( response.status, 204 );
	assert.equal( response.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( response.headers.get( 'Access-Control-Allow-Methods' ), 'POST' );
	assert.equal( response.headers.get( 'Access-Control-Allow-Headers' ), 'Authorization' );
} );

test( 'jen POST s tokenem WordPressu pro IndexNow – jinak IndexNow nevolá', async () => {
	const cases = [
		[ { method: 'GET' }, 405, ERRORS.METHOD_NOT_ALLOWED ],
		[ { claims: null }, 401, ERRORS.UNAUTHENTICATED ],
		[ { token: 'neni.platny.token' }, 401, ERRORS.INVALID_TOKEN ],
		[ { claims: claimsOf( { scope: DASHBOARD_SCOPE } ) }, 401, ERRORS.INVALID_TOKEN ],
		[ { claims: claimsOf( { aud: 'https://jiny.pages.dev' } ) }, 401, ERRORS.INVALID_TOKEN ],
		[ { claims: claimsOf(), now: T0 + 1000 }, 401, ERRORS.EXPIRED_TOKEN ],
		[ { claims: claimsOf( { [ CLAIM ]: { url: 'https://web.cz/' } } ) }, 400, ERRORS.NO_SUBMISSION ],
		[ { env: { WORDPRESS_PUBLIC_KEY: '' } }, 500, ERRORS.SERVER_MISCONFIGURED ],
	];
	for ( const [ options, status, code ] of cases ) {
		const fake = createFetch( new Response( null, { status: 200 } ) );
		const response = await call( { ...options, fetchImpl: fake.fetch } );
		const body = await response.json();
		assert.equal( response.status, status, JSON.stringify( options ) );
		assert.equal( body.error, code, JSON.stringify( options ) );
		assert.equal( typeof body.message, 'string' );
		assert.equal( response.headers.get( 'Access-Control-Allow-Origin' ), '*' );
		assert.equal( fake.calls.length, 0, 'IndexNow se nesmí volat: ' + JSON.stringify( options ) );
	}
} );

test( '202 Accepted: úspěch, jeden požadavek GET bez sledování přesměrování', async () => {
	const fake = createFetch( new Response( null, { status: 202, statusText: 'Accepted' } ) );
	const response = await call( { fetchImpl: fake.fetch } );
	const body = await response.json();
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
	assert.deepEqual( body, {
		version: RESPONSE_VERSION,
		ok: true,
		status: 202,
		statusText: 'Accepted',
		endpoint: 'https://api.indexnow.org',
		location: '',
		detail: '',
		url: SUBMISSION.url,
		attempts: [ { endpoint: 'https://api.indexnow.org', status: 202, statusText: 'Accepted', location: '', detail: '' } ],
	} );
	assert.equal( fake.calls.length, 1 );
	assert.equal( fake.calls[ 0 ].url, requestUrlOf( ENDPOINTS[ 0 ], SUBMISSION ) );
	assert.equal( fake.calls[ 0 ].init.method, 'GET' );
	assert.equal( fake.calls[ 0 ].init.redirect, 'manual' );
	assert.ok( fake.calls[ 0 ].init.signal instanceof AbortSignal );
	assert.equal( fake.calls[ 0 ].init.headers[ 'User-Agent' ], 'ddt-indexnow (domdocument-template)' );
} );

test( '4xx je konečná odpověď: neúspěch s podrobností, další API se nezkouší', async () => {
	for ( const status of [ 400, 403, 422, 429 ] ) {
		const fake = createFetch( jsonResponse( { message: 'Chyba ' + status }, status ) );
		const body = await ( await call( { fetchImpl: fake.fetch } ) ).json();
		assert.equal( body.ok, false );
		assert.equal( body.status, status );
		assert.equal( body.detail, 'Chyba ' + status );
		assert.equal( body.attempts.length, 1 );
		assert.equal( fake.calls.length, 1, String( status ) );
	}
} );

test( 'chyba sítě, vypršení času, přesměrování a 5xx → další API, nejvýš MAX_ATTEMPTS', async () => {
	const timeout = new Error( 'The operation was aborted due to timeout' );
	timeout.name = 'TimeoutError';
	const fake = createFetch(
		new TypeError( 'fetch failed' ),
		timeout,
		new Response( null, { status: 200 } ),
	);
	const body = await ( await call( { fetchImpl: fake.fetch } ) ).json();
	assert.equal( body.ok, true );
	assert.equal( body.status, 200 );
	assert.equal( body.endpoint, 'https://searchadvisor.naver.com' );
	assert.deepEqual( body.attempts.map( ( attempt ) => [ attempt.endpoint, attempt.status, attempt.error ?? '' ] ), [
		[ 'https://api.indexnow.org', 0, ATTEMPT_ERRORS.NETWORK ],
		[ 'https://www.bing.com', 0, ATTEMPT_ERRORS.TIMEOUT ],
		[ 'https://searchadvisor.naver.com', 200, '' ],
	] );
	assert.equal( body.attempts[ 0 ].message, 'fetch failed' );

	const redirects = createFetch(
		new Response( null, { status: 301, headers: { Location: 'https://www.indexnow.org' } } ),
		new Response( 'Service Unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } } ),
		new Response( null, { status: 502 } ),
		new Response( null, { status: 200 } ), // na čtvrté API už nedojde
	);
	const failed = await ( await call( { fetchImpl: redirects.fetch } ) ).json();
	assert.equal( redirects.calls.length, MAX_ATTEMPTS );
	assert.equal( failed.ok, false );
	assert.equal( failed.status, 502 );
	assert.equal( failed.endpoint, 'https://searchadvisor.naver.com' );
	assert.equal( failed.attempts[ 0 ].location, 'https://www.indexnow.org' );
	assert.equal( failed.attempts[ 1 ].detail, 'Service Unavailable' );
} );

test( 'žádné API neodpovědělo: status 0, ok false, pokusy s důvodem', async () => {
	const fake = createFetch( new TypeError( 'fetch failed' ) );
	const body = await ( await call( { fetchImpl: fake.fetch } ) ).json();
	assert.equal( body.ok, false );
	assert.equal( body.status, 0 );
	assert.equal( body.endpoint, '' );
	assert.equal( body.url, SUBMISSION.url );
	assert.equal( body.attempts.length, MAX_ATTEMPTS );
	assert.ok( body.attempts.every( ( attempt ) => attempt.error === ATTEMPT_ERRORS.NETWORK ) );
} );

test( 'fetch vyhodí něco jiného než Error → chyba sítě u toho API, funkce nespadne', async () => {
	const response = await call( { fetchImpl: () => { throw 'ne-Error'; } } ); // řetězec bez name
	const body = await response.json();
	assert.equal( response.status, 200 );
	assert.equal( body.attempts[ 0 ].error, ATTEMPT_ERRORS.NETWORK );
	assert.equal( body.attempts[ 0 ].message, 'ne-Error' );
} );
