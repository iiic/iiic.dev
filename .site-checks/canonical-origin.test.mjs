/**
* [2026-12-04] Testy pojistky „zápisy do API jen na hlavní adrese webu“ (functions/_lib/canonical-origin.js): proměnná
* CANONICAL_ORIGINS, přijímání souborů (functions/_lib/upload.js) a API přihlašování (functions/api/auth/[[route]].js) na
* adrese *.pages.dev a adrese nasazení odmítnou zápis (403 wrong-host), na hlavní adrese a lokálně (wrangler pages dev)
* projdou dál, bez proměnné se nic nemění. Čtení (GET) API přihlašování pojistka neomezuje.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test canonical-origin.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	CANONICAL_ORIGINS_VARIABLE,
	WRONG_HOST,
	canonicalOriginsOf,
	isCanonicalRequest,
	wrongHostMessage,
} from '../functions/_lib/canonical-origin.js';
import { ACCESS_ANYONE, ACCESS_VARIABLE, BUCKET_BINDING, ERRORS as UPLOAD_ERRORS, handleRequest } from '../functions/_lib/upload.js';
import { MONTHLY_BYTES_VARIABLE, MONTHLY_OPERATIONS_VARIABLE, STORAGE_VARIABLE } from '../functions/_lib/upload-quota.js';
import { onRequest as authRequest } from '../functions/api/auth/[[route]].js';

const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const DEPLOYMENT = 'https://1ffbe12e.projekt.pages.dev';
const ENV = { [ CANONICAL_ORIGINS_VARIABLE ]: SITE + ' https://auth.example.cz' };

const request = ( url, method = 'GET', headers = {} ) => new Request( url, { method, headers } );

test( 'proměnná CANONICAL_ORIGINS a rozhodnutí podle adresy požadavku', () => {
	assert.deepEqual( canonicalOriginsOf( {} ), [] );
	assert.deepEqual( canonicalOriginsOf( { [ CANONICAL_ORIGINS_VARIABLE ]: ' https://web.example.cz/cesta, https://web.example.cz  ftp://x.cz nesmysl https://auth.example.cz:8443/ ' } ), [ SITE, 'https://auth.example.cz:8443' ] );

	assert.equal( isCanonicalRequest( request( PAGES_DEV + '/api/upload' ), {} ), true, 'bez proměnné pojistka nic neomezuje' );
	assert.equal( isCanonicalRequest( request( PAGES_DEV + '/api/upload' ), { [ CANONICAL_ORIGINS_VARIABLE ]: '' } ), true );
	assert.equal( isCanonicalRequest( request( SITE + '/api/upload' ), ENV ), true );
	assert.equal( isCanonicalRequest( request( 'https://auth.example.cz/api/auth/login' ), ENV ), true );
	assert.equal( isCanonicalRequest( request( PAGES_DEV + '/api/upload' ), ENV ), false );
	assert.equal( isCanonicalRequest( request( DEPLOYMENT + '/api/upload' ), ENV ), false );
	assert.equal( isCanonicalRequest( request( 'http://web.example.cz/api/upload' ), ENV ), false, 'jiné schéma = jiný origin' );
	assert.equal( isCanonicalRequest( request( 'https://www.web.example.cz/api/upload' ), ENV ), false );
	for ( const local of [ 'http://localhost:8788', 'http://127.0.0.1:8790', 'http://[::1]:8788' ] ) {
		assert.equal( isCanonicalRequest( request( local + '/api/upload' ), ENV ), true, 'lokální vývoj: ' + local );
	}
	assert.match( wrongHostMessage( ENV ), /https:\/\/web\.example\.cz, https:\/\/auth\.example\.cz/ );
} );

test( 'přijímání souborů: na *.pages.dev 403 wrong-host (i GET), na hlavní adrese a lokálně dál', async () => {
	const objects = [];
	const env = {
		...ENV, [ ACCESS_VARIABLE ]: ACCESS_ANYONE, [ BUCKET_BINDING ]: { put: async ( key ) => { objects.push( key ); return { key }; } },
		[ STORAGE_VARIABLE ]: '0', [ MONTHLY_BYTES_VARIABLE ]: '0', [ MONTHLY_OPERATIONS_VARIABLE ]: '0', // [2026-12-08] kvóta vypnutá – bez D1 (testuje ji upload-quota.test.mjs)
	};
	const upload = ( origin, method = 'POST' ) => handleRequest( {
		request: new Request( origin + '/api/upload?name=a.txt', method === 'POST'
			? { method, headers: { Origin: origin, 'Content-Length': '3' }, body: new Uint8Array( [ 1, 2, 3 ] ) }
			: { method } ),
		env,
	} );

	assert.equal( UPLOAD_ERRORS.WRONG_HOST, WRONG_HOST );
	for ( const origin of [ PAGES_DEV, DEPLOYMENT ] ) {
		for ( const method of [ 'POST', 'GET' ] ) {
			const response = await upload( origin, method );
			assert.equal( response.status, 403, origin + ' ' + method );
			const body = await response.json();
			assert.equal( body.error, WRONG_HOST );
			assert.match( body.message, /web\.example\.cz/ );
		}
	}
	assert.deepEqual( objects, [], 'na *.pages.dev se nic neuložilo' );

	assert.equal( ( await upload( SITE ) ).status, 201 );
	assert.equal( ( await upload( 'http://localhost:8788' ) ).status, 201 );
	assert.equal( ( await upload( SITE, 'GET' ) ).status, 200 );
	assert.equal( objects.length, 2 );

	const withoutVariable = await handleRequest( {
		request: new Request( PAGES_DEV + '/api/upload?name=a.txt', { method: 'POST', headers: { Origin: PAGES_DEV, 'Content-Length': '3' }, body: new Uint8Array( [ 1, 2, 3 ] ) } ),
		env: { ...env, [ CANONICAL_ORIGINS_VARIABLE ]: undefined },
	} );
	assert.equal( withoutVariable.status, 201, 'bez proměnné jako dřív' );
} );

test( 'API přihlašování: zápis na *.pages.dev 403 wrong-host, čtení a hlavní adresa pojistkou projdou', async () => {
	const auth = ( origin, method, route, headers = {} ) => authRequest( {
		request: new Request( origin + '/api/auth/' + route.join( '/' ), { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, ...( method === 'GET' ? {} : { body: '{}' } ) } ),
		env: ENV, // bez vazby DB: požadavek, který pojistkou projde, skončí až na chybějící databázi (500 server-misconfigured)
		params: { route },
	} );

	for ( const origin of [ PAGES_DEV, DEPLOYMENT ] ) {
		for ( const [ method, route ] of [ [ 'POST', [ 'login', 'options' ] ], [ 'POST', [ 'register' ] ], [ 'POST', [ 'sso', 'token' ] ], [ 'PATCH', [ 'me' ] ], [ 'DELETE', [ 'me' ] ] ] ) {
			const response = await auth( origin, method, route );
			assert.equal( response.status, 403, origin + ' ' + method + ' ' + route.join( '/' ) );
			assert.equal( ( await response.json() ).error, WRONG_HOST );
		}
	}

	const read = await auth( PAGES_DEV, 'GET', [ 'me' ] );
	assert.notEqual( ( await read.json() ).error, WRONG_HOST, 'čtení pojistka neomezuje' );

	for ( const origin of [ SITE, 'http://localhost:8788' ] ) {
		const response = await auth( origin, 'POST', [ 'login', 'options' ] );
		const body = await response.json();
		assert.notEqual( body.error, WRONG_HOST, origin );
		assert.equal( body.error, 'server-misconfigured', origin + ': dál až k databázi' );
	}
} );
