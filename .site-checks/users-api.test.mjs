/**
* [2026-12-02] Testy API pro stránku Uživatelé → Uživatelé z Cloudflare D1 ve WordPressu (functions/_lib/users.js, trasa
* GET /api/users): CORS, metody, token se scope pro účty (token nástěnky ani nastavení zóny neplatí), chybějící vazba DB,
* chyba databáze a výpis účtů s přístupovými klíči a relacemi – dotazy běží nad skutečným schématem z migrations/
* (node:sqlite v paměti místo D1; Node bez node:sqlite tyto testy přeskočí). Odpověď nesmí obsahovat veřejné klíče
* ani hashe relací.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test users-api.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { ERRORS, TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import { TOKEN_SCOPE as ZONE_SCOPE } from '../functions/_lib/zone-settings.js';
import { RESPONSE_VERSION, REVOKE_TOKEN_SCOPE, TOKEN_SCOPE, USERS_LIMIT, buildUsersReport, handleUsersRequest, transportsOf } from '../functions/_lib/users.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const ORIGIN = 'https://projekt.pages.dev';
const encoder = new TextEncoder();

/** node:sqlite (Node 22.5+, bez přepínače od 22.13) – bez něj se testy nad schématem přeskočí */
const sqlite = await import( 'node:sqlite' ).catch( () => null );

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );

const sign = async ( claims ) => {
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( claims );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
};

const claimsOf = ( extra = {} ) => {
	const time = Math.floor( Date.now() / 1000 );
	return { iss: 'https://wp.example.cz', aud: ORIGIN, scope: TOKEN_SCOPE, sub: '1', iat: time, exp: time + 300, account: '', project: 'projekt', database: '', ...extra };
};

const call = async ( method, claims = null, env = {}, body = undefined ) => handleUsersRequest( {
	request: new Request( ORIGIN + '/api/users', { method, body: body === undefined ? undefined : JSON.stringify( body ), headers: { ...claims ? { Authorization: 'Bearer ' + await sign( claims ) } : {}, ...body === undefined ? {} : { 'Content-Type': 'application/json' } } } ),
	env: { WORDPRESS_PUBLIC_KEY: publicKey, ...env },
} );

/**
* Databáze se schématem ze všech migrací (migrations/*.sql) v paměti a obal s rozhraním D1, které funkce používá:
* prepare().bind().all() a batch().
*/
const createDatabase = async () => {
	const database = new sqlite.DatabaseSync( ':memory:' );
	const directory = new URL( '../migrations/', import.meta.url );
	for ( const name of ( await readdir( directory ) ).filter( ( file ) => file.endsWith( '.sql' ) ).sort() ) {
		database.exec( await readFile( new URL( name, directory ), 'utf8' ) );
	}
	const statement = ( sql, values = [] ) => ( {
		bind: ( ...next ) => statement( sql, next ),
		all: async () => ( { success: true, results: database.prepare( sql ).all( ...values ).map( ( row ) => ( { ...row } ) ), meta: {} } ),
		run: async () => ( { success: true, meta: { changes: Number( database.prepare( sql ).run( ...values ).changes ) } } ), // [2026-12-16] odvolání aplikace
	} );
	return {
		database,
		d1: {
			prepare: ( sql ) => statement( sql ),
			batch: async ( statements ) => Promise.all( statements.map( ( item ) => item.all() ) ),
		},
	};
};

const insertUser = ( database, id, name, createdAt ) => database.prepare( 'INSERT INTO users ( id, display_name, created_at ) VALUES ( ?, ?, ? )' ).run( id, name, createdAt );

const insertPasskey = ( database, id, userId, extra = {} ) => {
	const row = { algorithm: -7, transports: '["internal","hybrid"]', backup_eligible: 1, backed_up: 1, created_at: 1_800_000_000, last_used_at: null, ...extra };
	database.prepare( 'INSERT INTO credentials ( id, user_id, public_key, algorithm, sign_count, transports, backup_eligible, backed_up, created_at, last_used_at ) VALUES ( ?, ?, ?, ?, 0, ?, ?, ?, ?, ? )' )
		.run( id, userId, '{"kty":"EC","crv":"P-256","x":"TAJNE-X","y":"TAJNE-Y"}', row.algorithm, row.transports, row.backup_eligible, row.backed_up, row.created_at, row.last_used_at );
};

const insertSession = ( database, hash, userId, expiresAt ) => database.prepare( 'INSERT INTO sessions ( token_hash, user_id, credential_id, created_at, expires_at ) VALUES ( ?, ?, NULL, 0, ? )' ).run( hash, userId, expiresAt );

test( 'trasa: CORS, metody a token se scope pro účty', async () => {
	const preflight = await call( 'OPTIONS' );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Headers' ), 'Authorization, Content-Type' ); // [2026-12-16] + POST s JSON (odvolání aplikace)
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Methods' ), 'GET, POST' );

	for ( const method of [ 'DELETE', 'PATCH', 'PUT' ] ) {
		const response = await call( method, claimsOf() );
		assert.equal( response.status, 405, method );
		assert.equal( ( await response.json() ).error, ERRORS.METHOD_NOT_ALLOWED );
	}
	const readTokenPost = await call( 'POST', claimsOf(), {}, { action: 'revoke-grant', grant: 'g'.repeat( 22 ), user: 'A'.repeat( 43 ) } );
	assert.equal( readTokenPost.status, 401, 'token pro výpis aplikaci neodvolá' );
	assert.equal( ( await readTokenPost.json() ).error, ERRORS.INVALID_TOKEN );
	assert.equal( ( await call( 'GET', claimsOf( { scope: REVOKE_TOKEN_SCOPE } ) ) ).status, 401, 'token pro odvolání seznam nevydá' );

	const anonymous = await call( 'GET' );
	assert.equal( anonymous.status, 401 );
	assert.equal( ( await anonymous.json() ).error, ERRORS.UNAUTHENTICATED );
	assert.equal( anonymous.headers.get( 'Access-Control-Allow-Origin' ), '*' );

	for ( const scope of [ DASHBOARD_SCOPE, ZONE_SCOPE, 'jiny' ] ) { // token pro nástěnku nebo nastavení zóny seznam účtů nevydá
		const response = await call( 'GET', claimsOf( { scope } ) );
		assert.equal( response.status, 401, scope );
		assert.equal( ( await response.json() ).error, ERRORS.INVALID_TOKEN );
	}

	const otherAudience = await call( 'GET', claimsOf( { aud: 'https://jiny.pages.dev' } ) );
	assert.equal( otherAudience.status, 401 );

	const time = Math.floor( Date.now() / 1000 );
	const expired = await call( 'GET', claimsOf( { iat: time - 1000, exp: time - 700 } ) );
	assert.equal( expired.status, 401 );
	assert.equal( ( await expired.json() ).error, ERRORS.EXPIRED_TOKEN );

	const invalidClaim = await call( 'GET', claimsOf( { project: 'Neplatný projekt' } ) ); // údaje tokenu se ověřují stejně jako u nástěnky
	assert.equal( invalidClaim.status, 401 );

	const withoutKey = await call( 'GET', claimsOf(), { WORDPRESS_PUBLIC_KEY: '' } );
	assert.equal( withoutKey.status, 500 );
	assert.equal( ( await withoutKey.json() ).error, ERRORS.SERVER_MISCONFIGURED );

	const withoutDatabase = await call( 'GET', claimsOf() ); // platný token, ale chybí vazba DB
	assert.equal( withoutDatabase.status, 500 );
	assert.equal( ( await withoutDatabase.json() ).error, ERRORS.SERVER_MISCONFIGURED );

	const failing = await call( 'GET', claimsOf(), { DB: { prepare: () => ( { bind () { return this; } } ), batch: async () => { throw new Error( 'D1_ERROR: no such table: users' ); } } } );
	assert.equal( failing.status, 500 );
	const failure = await failing.json();
	assert.equal( failure.error, ERRORS.DATABASE );
	assert.match( failure.message, /no such table/ );
} );

test( 'přenosy klíče ze sloupce transports', () => {
	assert.deepEqual( transportsOf( '["usb","nfc","usb"]' ), [ 'usb', 'nfc' ] );
	assert.deepEqual( transportsOf( '["smart-card",1,null,"<b>",""]' ), [ 'smart-card' ] );
	assert.deepEqual( transportsOf( 'není JSON' ), [] );
	assert.deepEqual( transportsOf( '{"usb":true}' ), [] );
	assert.deepEqual( transportsOf( null ), [] );
} );

test( 'výpis účtů nad schématem z migrací', { skip: sqlite ? false : 'Node.js bez modulu node:sqlite' }, async () => {
	const { database, d1 } = await createDatabase();
	const time = 1_800_100_000;
	insertUser( database, 'A'.repeat( 43 ), 'Jana <Nováková>', 1_800_000_100 );
	insertUser( database, 'B'.repeat( 43 ), 'Bez klíče', 1_800_000_200 );
	insertUser( database, 'C'.repeat( 43 ), 'Petr', 1_800_000_200 ); // stejná sekunda jako B – novější je ten přidaný později
	insertPasskey( database, 'klic-a1', 'A'.repeat( 43 ), { algorithm: -8, transports: '["usb","nfc"]', backup_eligible: 0, backed_up: 0, created_at: 1_800_000_100, last_used_at: 1_800_050_000 } );
	insertPasskey( database, 'klic-a2', 'A'.repeat( 43 ), { transports: 'rozbité', created_at: 1_800_000_300, last_used_at: 1_800_090_000 } );
	insertPasskey( database, 'klic-c1', 'C'.repeat( 43 ), { algorithm: -257 } );
	insertSession( database, 'hash-1', 'A'.repeat( 43 ), time + 100 );
	insertSession( database, 'hash-2', 'A'.repeat( 43 ), time + 200 );
	insertSession( database, 'hash-3', 'A'.repeat( 43 ), time - 1 ); // vypršela
	insertSession( database, 'hash-4', 'C'.repeat( 43 ), time + 300 );

	const report = await buildUsersReport( { DB: d1 }, time );
	assert.equal( report.version, RESPONSE_VERSION );
	assert.equal( report.generatedAt, new Date( time * 1000 ).toISOString().replace( /\.\d{3}Z$/, 'Z' ) );
	assert.deepEqual( report.totals, { users: 3, passkeys: 3, sessions: 3 } );
	assert.equal( report.limit, USERS_LIMIT );
	assert.equal( report.truncated, false );
	assert.deepEqual( report.users.map( ( user ) => user.id[ 0 ] ), [ 'C', 'B', 'A' ] ); // od nejnovějšího

	const [ petr, bezKlice, jana ] = report.users;
	assert.deepEqual( jana, {
		id: 'A'.repeat( 43 ),
		displayName: 'Jana <Nováková>',
		createdAt: 1_800_000_100,
		lastUsedAt: 1_800_090_000,
		sessions: 2,
		passkeys: [
			{ id: 'klic-a1', algorithm: -8, transports: [ 'usb', 'nfc' ], backupEligible: false, backedUp: false, createdAt: 1_800_000_100, lastUsedAt: 1_800_050_000 },
			{ id: 'klic-a2', algorithm: -7, transports: [], backupEligible: true, backedUp: true, createdAt: 1_800_000_300, lastUsedAt: 1_800_090_000 },
		],
		grants: [], // [2026-12-16] povolené aplikace (test níže)
	} );
	assert.deepEqual( bezKlice, { id: 'B'.repeat( 43 ), displayName: 'Bez klíče', createdAt: 1_800_000_200, lastUsedAt: null, sessions: 0, passkeys: [], grants: [] } );
	assert.equal( report.grantsError, undefined );
	assert.equal( petr.passkeys[ 0 ].algorithm, -257 );
	assert.equal( petr.lastUsedAt, null );
	assert.equal( petr.sessions, 1 );

	const text = JSON.stringify( report ); // veřejné klíče, hashe relací ani výzvy WordPress nedostane
	for ( const secret of [ 'TAJNE-X', 'public_key', 'hash-1', 'token_hash', 'sign_count' ] ) {
		assert.ok( !text.includes( secret ), secret );
	}

	const limited = await buildUsersReport( { DB: d1 }, time, 2 );
	assert.equal( limited.truncated, true );
	assert.equal( limited.limit, 2 );
	assert.deepEqual( limited.users.map( ( user ) => user.id[ 0 ] ), [ 'C', 'B' ] );
	assert.deepEqual( limited.users[ 0 ].passkeys.map( ( passkey ) => passkey.id ), [ 'klic-c1' ] ); // klíče jen vypsaných účtů
	assert.deepEqual( limited.totals, { users: 3, passkeys: 3, sessions: 3 } ); // počty za celou databázi
	database.close();
} );

test( 'celá trasa s databází: odpověď JSON bez cookies', { skip: sqlite ? false : 'Node.js bez modulu node:sqlite' }, async () => {
	const { database, d1 } = await createDatabase();
	insertUser( database, 'D'.repeat( 43 ), 'Účet', Math.floor( Date.now() / 1000 ) );
	const response = await call( 'GET', claimsOf(), { DB: d1 } );
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
	assert.equal( response.headers.get( 'Set-Cookie' ), null );
	const report = await response.json();
	assert.equal( report.users.length, 1 );
	assert.equal( report.users[ 0 ].displayName, 'Účet' );
	database.close();
} );

test( '[2026-12-16] povolené aplikace účtů: výpis a odvolání tokenem pro jedno povolení', { skip: sqlite ? false : 'Node.js bez modulu node:sqlite' }, async () => {
	const { database, d1 } = await createDatabase();
	const time = Math.floor( Date.now() / 1000 );
	const [ jana, petr ] = [ 'A'.repeat( 43 ), 'C'.repeat( 43 ) ];
	insertUser( database, jana, 'Jana', time - 1000 );
	insertUser( database, petr, 'Petr', time - 900 );
	const insertToken = ( hash, kind, grant, userId, extra = {} ) => {
		const row = { client_id: 'https://quill.p3k.io/', client_name: 'Quill', scope: 'create update', created_at: time - 500, expires_at: time + 1000, granted_at: time - 800, last_used_at: null, ...extra };
		database.prepare( 'INSERT INTO indieauth_tokens ( token_hash, kind, grant_id, user_id, client_id, scope, created_at, expires_at, last_used_at, client_name, granted_at ) VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? )' )
			.run( hash, kind, grant, userId, row.client_id, row.scope, row.created_at, row.expires_at, row.last_used_at, row.client_name, row.granted_at );
	};
	const [ quill, old, expired ] = [ 'q'.repeat( 22 ), 'o'.repeat( 22 ), 'e'.repeat( 22 ) ];
	insertToken( 'h1', 'access', quill, jana, { last_used_at: time - 10 } );
	insertToken( 'h2', 'refresh', quill, jana, { expires_at: time + 9000 } );
	insertToken( 'h3', 'refresh', old, jana, { client_id: 'https://stara.example/', client_name: '', granted_at: null, created_at: time - 5000 } ); // před migrací 0009
	insertToken( 'h4', 'refresh', expired, petr, { expires_at: time - 1 } );

	const report = await buildUsersReport( { DB: d1 }, time );
	const byId = Object.fromEntries( report.users.map( ( user ) => [ user.id, user ] ) );
	assert.deepEqual( byId[ jana ].grants, [
		{ id: quill, clientId: 'https://quill.p3k.io/', clientName: 'Quill', clientHost: 'quill.p3k.io', scopes: [ 'create', 'update' ], grantedAt: time - 800, refreshedAt: time - 500, lastUsedAt: time - 10, expiresAt: time + 9000 },
		{ id: old, clientId: 'https://stara.example/', clientName: '', clientHost: 'stara.example', scopes: [ 'create', 'update' ], grantedAt: time - 5000, refreshedAt: time - 5000, lastUsedAt: null, expiresAt: time + 1000 },
	], 'od nejnověji povolené, bez názvu a času povolení = čas vydání tokenu' );
	assert.deepEqual( byId[ petr ].grants, [], 'vypršelé povolení se nevypíše' );
	assert.ok( !JSON.stringify( report ).includes( 'h1' ), 'hashe tokenů odpověď nemá' );

	const body = { action: 'revoke-grant', grant: quill, user: jana };
	const revokeClaims = ( extra = {} ) => claimsOf( { scope: REVOKE_TOKEN_SCOPE, grant: quill, grantUser: jana, ...extra } );
	assert.equal( ( await call( 'POST', revokeClaims( { grant: old } ), { DB: d1 }, body ) ).status, 403, 'token pro jiné povolení' );
	assert.equal( ( await call( 'POST', revokeClaims( { grantUser: petr } ), { DB: d1 }, { ...body, user: petr } ) ).status, 404, 'povolení jiného účtu' );
	assert.equal( ( await call( 'POST', revokeClaims(), { DB: d1 }, { ...body, action: 'smazat' } ) ).status, 400 );
	const revoked = await call( 'POST', revokeClaims(), { DB: d1 }, body );
	assert.equal( revoked.status, 200 );
	assert.deepEqual( await revoked.json(), { version: RESPONSE_VERSION, revoked: true } );
	assert.deepEqual( database.prepare( 'SELECT token_hash FROM indieauth_tokens ORDER BY token_hash' ).all().map( ( row ) => row.token_hash ), [ 'h3', 'h4' ] );
	assert.equal( ( await call( 'POST', revokeClaims(), { DB: d1 }, body ) ).status, 404, 'podruhé už není co odvolat' );

	const broken = await buildUsersReport( { DB: { ...d1, prepare: ( sql ) => sql.includes( 'indieauth_tokens' ) ? { bind: () => ( { all: async () => { throw new Error( 'D1_ERROR: no such column: client_name' ); } } ) } : d1.prepare( sql ) } }, time );
	assert.equal( broken.users.length, 2, 'bez migrace 0009 účty zůstanou' );
	assert.match( broken.grantsError, /0009/ );
	database.close();
} );
