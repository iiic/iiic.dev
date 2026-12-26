/**
* [2026-12-23] Testy anket (functions/_lib/polls.js, trasy /api/polls a /api/dashboard/polls): definice podepsaná
* WordPressem (podvržená, poškozená, jiný scope, jiná verze), hlasování s ověřením IP adresou (IPv6 po sítích /64), otiskem
* prohlížeče a přihlášením (relace z D1 i token WordPressu – stejný účet hlasuje jen jednou), jedna a více odpovědí,
* ukládání součtů a jednotlivých hlasů, novější definice (ukončení, přepnutí ukládání a ověření), starší definice nic
* nevrátí, adresa stránky (Origin) a hlavní adresa webu, CORS, výsledky a vynulování pro WordPress, chybějící migrace.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: node --test .site-checks/polls.test.mjs
* Databáze D1 = SQLite v paměti (d1-memory.mjs, Node 22.5+), bez internetu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import {
	ADMIN_SCOPE,
	DEFINITION_SCOPE,
	ERRORS,
	RESET_SCOPE,
	STORAGE,
	VERIFICATION,
	VOTER_SCOPE,
	handleAdminRequest,
	handlePollsRequest,
	ipKeyOf,
	verifyDefinition,
} from '../functions/_lib/polls.js';
import { onRequest as pollsRoute } from '../functions/api/polls.js';
import { onRequest as adminRoute } from '../functions/api/dashboard/polls.js';
import { sha256, toBase64Url } from '../functions/_lib/webauthn.js';

const SITE = 'https://web.example.cz';
const WORDPRESS = 'https://wp.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const POLL = '0b6f6c0e-4c1e-4d4e-9a55-3f1f2b6a7c01';
const OTHER_POLL = '8d2b1d55-7a10-4f0f-8c2e-0d6b9b4f1e22';
const FINGERPRINT = 'a'.repeat( 64 );

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const otherKeys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );

const encode = ( data ) => toBase64Url( new TextEncoder().encode( JSON.stringify( data ) ) );

/** JWT EdDSA jako z WordPressu (\FUNCTIONS\POLLS\sign()) */
const sign = async ( claims, privateKey = keys.privateKey, header = { alg: 'EdDSA', typ: 'JWT' } ) => {
	const input = encode( header ) + '.' + encode( claims );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, privateKey, new TextEncoder().encode( input ) ) );
};

const definitionClaims = ( overrides = {} ) => ( {
	scope: DEFINITION_SCOPE,
	v: 1,
	iss: WORDPRESS,
	poll: POLL,
	rev: 100,
	answers: [ 'a1', 'a2', 'a3' ],
	multiple: false,
	max: 0,
	verification: VERIFICATION.IP,
	storage: STORAGE.TOTALS,
	closed: false,
	...overrides,
} );

const definition = ( overrides = {} ) => sign( definitionClaims( overrides ) );

const now = () => Math.floor( Date.now() / 1000 );

const wordpressToken = ( scope, claims = {}, audience = SITE ) => sign( { iss: WORDPRESS, aud: audience, scope, sub: '1', iat: now(), exp: now() + 300, account: '', project: '', database: '', repository: '', ...claims } );

const environment = async ( extra = {} ) => {
	const { d1, database } = await createD1();
	return { env: { DB: d1, WORDPRESS_PUBLIC_KEY: PUBLIC_KEY, CANONICAL_ORIGINS: SITE, ...extra }, database };
};

const post = async ( env, body, { origin = SITE, host = SITE, ip = '203.0.113.7', cookie = null, contentType = 'application/json' } = {} ) => {
	const headers = { 'Content-Type': contentType };
	if ( origin !== null ) {
		headers.Origin = origin;
	}
	if ( ip !== null ) {
		headers[ 'CF-Connecting-IP' ] = ip;
	}
	if ( cookie !== null ) {
		headers.Cookie = cookie;
	}
	const response = await pollsRoute( { request: new Request( host + '/api/polls', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify( body ) } ), env } );
	return { status: response.status, headers: response.headers, data: await response.json() };
};

const vote = async ( env, answers, options = {}, overrides = {} ) => post( env, { action: 'vote', definition: await definition( overrides ), answers, ...options.body ?? {} }, options );

const status = async ( env, options = {}, overrides = {} ) => post( env, { action: 'status', definition: await definition( overrides ), ...options.body ?? {} }, options );

const admin = async ( env, method, token, body = null ) => {
	const response = await adminRoute( {
		request: new Request( PAGES_DEV + '/api/dashboard/polls', {
			method,
			headers: { Authorization: 'Bearer ' + token, ...body ? { 'Content-Type': 'application/json' } : {} },
			...body ? { body: JSON.stringify( body ) } : {},
		} ),
		env,
	} );
	return { status: response.status, data: await response.json() };
};

test( 'definice ankety: podpis WordPressu, scope, verze a hodnoty', async () => {
	const valid = await verifyDefinition( await definition( { multiple: true, max: 2 } ), PUBLIC_KEY );
	assert.deepEqual( valid, { poll: POLL, revision: 100, answers: [ 'a1', 'a2', 'a3' ], multiple: true, max: 2, verification: 'ip', storage: 'totals', closed: false, issuer: WORDPRESS } );

	await assert.rejects( verifyDefinition( await sign( definitionClaims(), otherKeys.privateKey ), PUBLIC_KEY ), { code: ERRORS.INVALID_DEFINITION }, 'jiný klíč' );
	const [ header, , signature ] = ( await definition() ).split( '.' );
	await assert.rejects( verifyDefinition( header + '.' + encode( definitionClaims( { closed: true } ) ) + '.' + signature, PUBLIC_KEY ), { code: ERRORS.INVALID_DEFINITION }, 'změněné údaje' );
	await assert.rejects( verifyDefinition( await sign( definitionClaims(), keys.privateKey, { alg: 'none' } ), PUBLIC_KEY ), { code: ERRORS.INVALID_DEFINITION } );
	await assert.rejects( verifyDefinition( 'nesmysl', PUBLIC_KEY ), { code: ERRORS.INVALID_DEFINITION } );
	await assert.rejects( verifyDefinition( await definition(), '' ), { code: ERRORS.SERVER_MISCONFIGURED } );
	for ( const [ what, overrides ] of [
		[ 'scope', { scope: VOTER_SCOPE } ],
		[ 'verze', { v: 2 } ],
		[ 'UUID', { poll: 'anketa-1' } ],
		[ 'revize', { rev: 0 } ],
		[ 'bez odpovědí', { answers: [] } ],
		[ 'stejné odpovědi', { answers: [ 'a1', 'a1' ] } ],
		[ 'ID odpovědi', { answers: [ 'a1', 'x' ] } ],
		[ 'max nad počtem', { max: 4 } ],
		[ 'ověření', { verification: 'email' } ],
		[ 'ukládání', { storage: 'all' } ],
		[ 'closed', { closed: 1 } ],
	] ) {
		await assert.rejects( verifyDefinition( await definition( overrides ), PUBLIC_KEY ), { code: ERRORS.INVALID_DEFINITION }, what );
	}
} );

test( 'IP adresa: IPv4 celá, IPv6 síť /64', () => {
	assert.equal( ipKeyOf( '203.0.113.7' ), '203.0.113.7' );
	assert.equal( ipKeyOf( '::ffff:203.0.113.7' ), '203.0.113.7' );
	assert.equal( ipKeyOf( '2001:db8::1' ), '2001:0db8:0000:0000::/64' );
	assert.equal( ipKeyOf( '2001:DB8:0:0:ffff:1:2:3' ), '2001:0db8:0000:0000::/64' );
	assert.equal( ipKeyOf( '2001:db8:1:2:3:4:5:6' ), '2001:0db8:0001:0002::/64' );
	assert.equal( ipKeyOf( '::1' ), '0000:0000:0000:0000::/64' );
	for ( const invalid of [ '', null, '256.1.1.1', '1.2.3', 'abc', '2001:db8::1::2', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '12345::1' ] ) {
		assert.equal( ipKeyOf( invalid ), '', String( invalid ) );
	}
} );

test( 'hlasování s ověřením IP adresou: jeden hlas na adresu (IPv6 na síť /64), výsledky, souběžný druhý hlas', { skip: !sqlite }, async () => {
	const { env, database } = await environment();

	let result = await status( env );
	assert.equal( result.status, 200 );
	assert.deepEqual( result.data, { version: 1, poll: POLL, revision: 100, closed: false, ballots: 0, votes: { a1: 0, a2: 0, a3: 0 }, voted: false, loggedIn: null, canVote: true } );

	result = await vote( env, [ 'a2' ] );
	assert.equal( result.status, 200 );
	assert.equal( result.data.voted, true );
	assert.equal( result.data.canVote, false );
	assert.equal( result.data.ballots, 1 );
	assert.deepEqual( result.data.votes, { a1: 0, a2: 1, a3: 0 } );

	result = await vote( env, [ 'a1' ] );
	assert.equal( result.status, 409 );
	assert.equal( result.data.error, ERRORS.ALREADY_VOTED );
	assert.deepEqual( result.data.results.votes, { a1: 0, a2: 1, a3: 0 }, 'odpověď na opakovaný hlas má výsledky' );

	assert.equal( ( await status( env ) ).data.voted, true );
	assert.equal( ( await vote( env, [ 'a1' ], { ip: '198.51.100.2' } ) ).status, 200 );
	assert.equal( ( await vote( env, [ 'a3' ], { ip: '2001:db8:aa:bb::1' } ) ).status, 200 );
	assert.equal( ( await vote( env, [ 'a3' ], { ip: '2001:db8:aa:bb:ffff::99' } ) ).data.error, ERRORS.ALREADY_VOTED, 'stejná síť /64' );
	assert.equal( ( await vote( env, [ 'a3' ], { ip: null } ) ).data.error, ERRORS.NO_IP );

	const totals = ( await status( env, { ip: '192.0.2.1' } ) ).data;
	assert.deepEqual( [ totals.ballots, totals.votes ], [ 3, { a1: 1, a2: 1, a3: 1 } ] );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS c FROM poll_votes' ).get().c, 0, 'ukládání totals: žádné jednotlivé hlasy' );
	const voters = database.prepare( 'SELECT voter FROM poll_voters' ).all();
	assert.equal( voters.length, 3 );
	// [2026-12-26] IP adresa ani její prostý otisk (z něj by šla IPv4 zjistit vyzkoušením všech adres). Dřív se tu hledalo „203“,
	// a to se v náhodném HMAC občas objevilo samo – asi v jednom běhu z 2000 test spadl a zastavil export.
	const guessable = [ '203.0.113.7', '198.51.100.2', '2001:db8:aa:bb::1' ].flatMap( ( ip ) => [ ip, ipKeyOf( ip ), [ VERIFICATION.IP, POLL, ipKeyOf( ip ) ].join( '\n' ) ] );
	const plainHashes = await Promise.all( guessable.map( async ( value ) => toBase64Url( await sha256( value ) ) ) );
	assert.ok( voters.every( ( row ) => /^[A-Za-z0-9_-]{43}$/.test( row.voter ) && !plainHashes.includes( row.voter ) ), 'jen HMAC, žádná IP adresa ani její prostý otisk' );
	assert.equal( database.prepare( "SELECT COUNT(*) AS c FROM poll_state WHERE name = 'voter-secret'" ).get().c, 1 );

	const parallel = await Promise.all( [ vote( env, [ 'a1' ], { ip: '192.0.2.50' } ), vote( env, [ 'a2' ], { ip: '192.0.2.50' } ) ] );
	assert.deepEqual( parallel.map( ( item ) => item.status ).sort(), [ 200, 409 ], 'souběžně jen jeden hlas' );
} );

test( 'jedna a více odpovědí: počet, neznámé a opakované odpovědi', { skip: !sqlite }, async () => {
	const { env } = await environment();
	let ip = 10;
	const next = () => ( { ip: '192.0.2.' + ( ip++ ) } );

	assert.equal( ( await vote( env, [ 'a1', 'a2' ], next() ) ).data.error, ERRORS.TOO_MANY_ANSWERS );
	assert.equal( ( await vote( env, [], next() ) ).data.error, ERRORS.INVALID_ANSWERS );
	assert.equal( ( await vote( env, [ 'a9' ], next() ) ).data.error, ERRORS.INVALID_ANSWERS );
	assert.equal( ( await vote( env, 'a1', next() ) ).data.error, ERRORS.INVALID_ANSWERS );
	assert.equal( ( await vote( env, [ 'a1', 'a1' ], next(), { multiple: true } ) ).data.error, ERRORS.INVALID_ANSWERS );

	const multiple = { rev: 101, multiple: true, max: 2 };
	assert.equal( ( await vote( env, [ 'a1', 'a2', 'a3' ], next(), multiple ) ).data.error, ERRORS.TOO_MANY_ANSWERS );
	let result = await vote( env, [ 'a3', 'a1' ], next(), multiple );
	assert.equal( result.status, 200 );
	assert.deepEqual( [ result.data.ballots, result.data.votes ], [ 1, { a1: 1, a2: 0, a3: 1 } ], 'jeden hlasující, dva hlasy' );

	result = await vote( env, [ 'a1', 'a2', 'a3' ], next(), { rev: 102, multiple: true, max: 0 } );
	assert.equal( result.status, 200, 'max 0 = všechny' );
	assert.deepEqual( [ result.data.ballots, result.data.votes ], [ 2, { a1: 2, a2: 1, a3: 2 } ] );

	result = await vote( env, [ 'a1', 'a2' ], next(), { rev: 90 } );
	assert.equal( result.status, 200, 'starší definice ze staré stránky: platí uložená (více odpovědí)' );
	assert.equal( result.data.revision, 102 );
} );

test( 'otisk prohlížeče: povinný při hlasování, stav bez něj neví', { skip: !sqlite }, async () => {
	const { env } = await environment();
	const overrides = { verification: VERIFICATION.FINGERPRINT };

	assert.equal( ( await vote( env, [ 'a1' ], {}, overrides ) ).data.error, ERRORS.FINGERPRINT_REQUIRED );
	assert.equal( ( await vote( env, [ 'a1' ], { body: { fingerprint: 'abc' } }, overrides ) ).data.error, ERRORS.FINGERPRINT_REQUIRED );
	assert.equal( ( await vote( env, [ 'a1' ], { body: { fingerprint: FINGERPRINT } }, overrides ) ).status, 200 );
	assert.equal( ( await vote( env, [ 'a2' ], { body: { fingerprint: FINGERPRINT }, ip: '192.0.2.99' }, overrides ) ).data.error, ERRORS.ALREADY_VOTED, 'jiná IP, stejný otisk' );
	assert.equal( ( await vote( env, [ 'a2' ], { body: { fingerprint: 'b'.repeat( 64 ) } }, overrides ) ).status, 200, 'stejná IP, jiný otisk' );
	assert.equal( ( await status( env, {}, overrides ) ).data.voted, null );
	assert.equal( ( await status( env, { body: { fingerprint: FINGERPRINT } }, overrides ) ).data.voted, true );
} );

test( 'jen přihlášení: relace z D1, token WordPressu, stejný účet jen jednou, jednotlivé hlasy se jménem', { skip: !sqlite }, async () => {
	const { env, database } = await environment();
	const overrides = { verification: VERIFICATION.LOGIN, storage: STORAGE.RECORDS };
	const time = now();
	database.prepare( 'INSERT INTO users ( id, display_name, created_at ) VALUES ( ?, ?, ? )' ).run( 'uzivatel1', 'Jana', time );
	const token = 'x'.repeat( 43 );
	database.prepare( 'INSERT INTO sessions ( token_hash, user_id, created_at, expires_at ) VALUES ( ?, ?, ?, ? )' ).run( toBase64Url( await sha256( token ) ), 'uzivatel1', time, time + 3600 );
	const cookie = '__Host-ddt-session=' + token;

	let result = await status( env, {}, overrides );
	assert.deepEqual( [ result.data.loggedIn, result.data.canVote, result.data.voted ], [ false, false, null ] );
	assert.equal( ( await vote( env, [ 'a1' ], {}, overrides ) ).data.error, ERRORS.LOGIN_REQUIRED );

	result = await status( env, { cookie }, overrides );
	assert.deepEqual( [ result.data.loggedIn, result.data.canVote, result.data.voted, result.data.user ], [ true, true, false, 'Jana' ] );
	assert.equal( ( await vote( env, [ 'a3' ], { cookie }, overrides ) ).status, 200 );

	// web WordPressu: token od WordPressu (aud = adresa API), uživatel propojený s účtem z D1 = stejný hlasující
	const linked = await wordpressToken( VOTER_SCOPE, { poll: POLL, voter: 'd1:uzivatel1', name: 'Jana (WordPress)' } );
	result = await vote( env, [ 'a1' ], { origin: WORDPRESS, body: { voter: linked } }, overrides );
	assert.equal( result.data.error, ERRORS.ALREADY_VOTED, 'účet z D1 hlasoval na statickém webu' );

	const wordpressUser = await wordpressToken( VOTER_SCOPE, { poll: POLL, voter: 'wp:5', name: 'Petr' } );
	result = await vote( env, [ 'a1' ], { origin: WORDPRESS, body: { voter: wordpressUser } }, overrides );
	assert.equal( result.status, 200 );
	assert.equal( result.headers.get( 'Access-Control-Allow-Origin' ), WORDPRESS );
	assert.equal( result.headers.get( 'Access-Control-Allow-Credentials' ), null, 'WordPress posílá token, cookies ne' );

	for ( const [ what, claims, audience ] of [
		[ 'jiná anketa', { poll: OTHER_POLL, voter: 'wp:6', name: 'X' }, SITE ],
		[ 'bez účtu', { poll: POLL, voter: 'admin', name: 'X' }, SITE ],
		[ 'jiný příjemce', { poll: POLL, voter: 'wp:6', name: 'X' }, PAGES_DEV ],
	] ) {
		assert.equal( ( await vote( env, [ 'a1' ], { origin: WORDPRESS, body: { voter: await wordpressToken( VOTER_SCOPE, claims, audience ) } }, overrides ) ).status, 401, what );
	}
	assert.equal( ( await vote( env, [ 'a1' ], { origin: WORDPRESS, body: { voter: await wordpressToken( ADMIN_SCOPE, { poll: POLL, voter: 'wp:6' } ) } }, overrides ) ).status, 401, 'jiný scope' );

	const records = database.prepare( 'SELECT answers, verification, user_ref, user_name FROM poll_votes ORDER BY id' ).all().map( ( row ) => ( { ...row } ) );
	assert.deepEqual( records, [
		{ answers: '["a3"]', verification: 'login', user_ref: 'd1:uzivatel1', user_name: 'Jana' },
		{ answers: '["a1"]', verification: 'login', user_ref: 'wp:5', user_name: 'Petr' },
	] );
} );

test( 'novější definice: ukončení, přepnutí ukládání a ověření; starší nic nevrátí', { skip: !sqlite }, async () => {
	const { env, database } = await environment();

	assert.equal( ( await vote( env, [ 'a1' ], {}, { storage: STORAGE.RECORDS } ) ).status, 200 );
	assert.equal( ( await vote( env, [ 'a2' ], { ip: '192.0.2.2' }, { storage: STORAGE.RECORDS } ) ).status, 200 );
	const record = database.prepare( 'SELECT answers, verification, user_ref, user_name FROM poll_votes ORDER BY id LIMIT 1' ).get();
	assert.deepEqual( { ...record }, { answers: '["a1"]', verification: 'ip', user_ref: '', user_name: '' }, 'IP adresa ani jméno se neukládají' );

	let result = await vote( env, [ 'a3' ], { ip: '192.0.2.3' }, { rev: 101, closed: true } );
	assert.equal( result.data.error, ERRORS.CLOSED );
	assert.deepEqual( result.data.results.votes, { a1: 1, a2: 1, a3: 0 } );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS c FROM poll_votes' ).get().c, 0, 'records → totals smaže jednotlivé hlasy' );
	assert.equal( ( await status( env, {}, { rev: 101, closed: true } ) ).data.canVote, false );

	result = await vote( env, [ 'a3' ], { ip: '192.0.2.3' }, { rev: 100, closed: false, storage: STORAGE.RECORDS } );
	assert.equal( result.data.error, ERRORS.CLOSED, 'stará stránka anketu znovu neotevře' );

	assert.equal( ( await vote( env, [ 'a3' ], {}, { rev: 102 } ) ).data.error, ERRORS.ALREADY_VOTED, 'znovu otevřená, stejné ověření' );
	assert.equal( ( await vote( env, [ 'a3' ], { body: { fingerprint: FINGERPRINT } }, { rev: 103, verification: VERIFICATION.FINGERPRINT } ) ).status, 200, 'jiné ověření = nové záznamy hlasujících' );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS c FROM poll_voters' ).get().c, 1 );
	assert.equal( ( await status( env, {}, { rev: 103, verification: VERIFICATION.FINGERPRINT } ) ).data.ballots, 3, 'součty zůstaly' );
} );

test( 'adresa stránky a hlavní adresa webu, CORS, tělo požadavku', { skip: !sqlite }, async () => {
	const { env } = await environment( { ALLOWED_ORIGINS: 'https://github.example.io' } );

	assert.equal( ( await vote( env, [ 'a1' ], { origin: null } ) ).data.error, ERRORS.FORBIDDEN_ORIGIN );
	let result = await vote( env, [ 'a1' ], { origin: 'https://cizi.example.org' } );
	assert.equal( result.data.error, ERRORS.FORBIDDEN_ORIGIN );
	assert.equal( result.headers.get( 'Access-Control-Allow-Credentials' ), null );
	result = await status( env, { origin: 'https://cizi.example.org' } );
	assert.equal( result.status, 200, 'výsledky si přečte kdokoli' );

	result = await vote( env, [ 'a1' ], { origin: 'https://github.example.io' } );
	assert.equal( result.status, 200, 'ALLOWED_ORIGINS (web na GitHub Pages, API na Cloudflare)' );
	assert.equal( result.headers.get( 'Access-Control-Allow-Credentials' ), 'true' );
	assert.equal( result.headers.get( 'Vary' ), 'Origin' );

	assert.equal( ( await vote( env, [ 'a1' ], { origin: PAGES_DEV, host: PAGES_DEV, ip: '192.0.2.8' } ) ).data.error, ERRORS.WRONG_HOST );
	assert.equal( ( await status( env, { origin: PAGES_DEV, host: PAGES_DEV } ) ).status, 200, 'stav i na .pages.dev' );
	assert.equal( ( await vote( env, [ 'a1' ], { origin: 'http://localhost:8788', host: 'http://localhost:8788', ip: '192.0.2.9' } ) ).status, 200, 'wrangler pages dev' );

	const preflight = await pollsRoute( { request: new Request( SITE + '/api/polls', { method: 'OPTIONS', headers: { Origin: WORDPRESS } } ), env } );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Origin' ), WORDPRESS );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Headers' ), 'Content-Type' );

	assert.equal( ( await post( env, { action: 'vote' }, { contentType: 'text/plain' } ) ).data.error, ERRORS.UNSUPPORTED_MEDIA_TYPE );
	assert.equal( ( await post( env, '{nesmysl' ) ).data.error, ERRORS.INVALID_REQUEST );
	assert.equal( ( await post( env, { action: 'delete', definition: await definition() } ) ).data.error, ERRORS.INVALID_REQUEST );
	assert.equal( ( await post( env, { action: 'vote' } ) ).data.error, ERRORS.INVALID_DEFINITION );
	assert.equal( ( await post( env, { action: 'vote', definition: 'x'.repeat( 9000 ) } ) ).data.error, ERRORS.PAYLOAD_TOO_LARGE );
	const get = await pollsRoute( { request: new Request( SITE + '/api/polls' ), env } );
	assert.equal( get.status, 405 );
} );

test( 'pro WordPress: výsledky s jednotlivými hlasy, souhrn, vynulování jen s tokenem pro tutéž anketu', { skip: !sqlite }, async () => {
	const { env } = await environment();
	await vote( env, [ 'a1' ], {}, { storage: STORAGE.RECORDS } );
	await vote( env, [ 'a2' ], { ip: '192.0.2.2' }, { storage: STORAGE.RECORDS } );
	await vote( env, [ 'a1' ], {}, { poll: OTHER_POLL } );

	assert.equal( ( await admin( env, 'GET', 'nesmysl' ) ).status, 401 );
	assert.equal( ( await admin( env, 'GET', await wordpressToken( ADMIN_SCOPE, { poll: POLL }, SITE ) ) ).status, 401, 'aud = .pages.dev' );
	assert.equal( ( await admin( env, 'GET', await wordpressToken( RESET_SCOPE, { poll: POLL }, PAGES_DEV ) ) ).status, 401, 'scope pro vynulování' );

	let result = await admin( env, 'GET', await wordpressToken( ADMIN_SCOPE, { poll: '' }, PAGES_DEV ) );
	assert.equal( result.status, 200 );
	assert.equal( result.data.polls.length, 2 );
	assert.ok( result.data.polls.every( ( poll ) => !( 'records' in poll ) ), 'souhrn bez jednotlivých hlasů' );

	result = await admin( env, 'GET', await wordpressToken( ADMIN_SCOPE, { poll: POLL }, PAGES_DEV ) );
	const [ poll ] = result.data.polls;
	assert.deepEqual( [ poll.poll, poll.ballots, poll.votes, poll.storage, poll.recordsTotal ], [ POLL, 2, { a1: 1, a2: 1, a3: 0 }, 'records', 2 ] );
	assert.deepEqual( poll.records.map( ( item ) => item.answers ), [ [ 'a2' ], [ 'a1' ] ], 'nejnovější první' );

	assert.equal( ( await admin( env, 'POST', await wordpressToken( RESET_SCOPE, { poll: OTHER_POLL }, PAGES_DEV ), { action: 'reset', poll: POLL } ) ).status, 403 );
	assert.equal( ( await admin( env, 'POST', await wordpressToken( ADMIN_SCOPE, { poll: POLL }, PAGES_DEV ), { action: 'reset', poll: POLL } ) ).status, 401 );
	result = await admin( env, 'POST', await wordpressToken( RESET_SCOPE, { poll: POLL }, PAGES_DEV ), { action: 'reset', poll: POLL } );
	assert.deepEqual( result.data, { version: 1, reset: true, poll: POLL, found: true } );

	const after = await status( env );
	assert.deepEqual( [ after.data.ballots, after.data.votes, after.data.voted ], [ 0, { a1: 0, a2: 0, a3: 0 }, false ] );
	assert.equal( ( await status( env, {}, { poll: OTHER_POLL } ) ).data.ballots, 1, 'jiná anketa zůstala' );
	assert.equal( ( await vote( env, [ 'a3' ] ) ).status, 200, 'po vynulování jde hlasovat znovu' );
} );

test( 'bez migrace 0016 a bez vazby DB srozumitelná chyba', async () => {
	const failing = { prepare: () => { throw new Error( 'D1_ERROR: no such table: poll_definitions: SQLITE_ERROR' ); }, batch: async () => { throw new Error( 'no such table' ); } };
	let result = await post( { DB: failing, WORDPRESS_PUBLIC_KEY: PUBLIC_KEY }, { action: 'status', definition: await definition() } );
	assert.deepEqual( [ result.status, result.data.error ], [ 500, ERRORS.NOT_MIGRATED ] );
	result = await post( { WORDPRESS_PUBLIC_KEY: PUBLIC_KEY }, { action: 'status', definition: await definition() } );
	assert.equal( result.data.error, ERRORS.SERVER_MISCONFIGURED );
	const response = await handleAdminRequest( { request: new Request( PAGES_DEV + '/api/dashboard/polls', { method: 'OPTIONS' } ), env: {} } );
	assert.equal( response.status, 204 );
	assert.equal( typeof handlePollsRequest, 'function' );
} );
