/**
* [2026-12-16] Testy odběru novinek zpřátelených webů (functions/_lib/websub.js) a skriptu workflow (.site-checks/
* websub-renew.mjs): přihlášení u hubu a ověření (hub.challenge), obnovení v polovině platnosti, odmítnutí, opakování po
* chybě, odhlášení, doručení s podpisem, limity místa, vyzvednutí WordPressem s potvrzením. Hub je podvržený fetch – podle
* potřeby ověřuje odběr hned během žádosti, jako to smí skutečný hub. Databáze je skutečné schéma z migrations/ v node:sqlite
* (d1-memory.mjs; Node bez node:sqlite testy nad databází přeskočí).
*
*   node --test .site-checks/websub.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createD1, sqlite } from './d1-memory.mjs';
import { TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';
import {
	BATCH_BYTES,
	BATCH_ITEMS,
	DENIED_DELAY,
	ERRORS,
	LEASE_SECONDS,
	MAX_BODY_BYTES,
	MAX_PENDING,
	MAX_REQUESTS,
	MAX_STORED_BYTES,
	MAX_SUBSCRIPTIONS,
	MAX_UNSUBSCRIBE_ATTEMPTS,
	ORIGIN_VARIABLE,
	RETRY_DELAYS,
	STALE_SECONDS,
	SUBSCRIPTION_STATES,
	TOKEN_SCOPE,
	configOf,
	handleCallbackRequest,
	handleQueueRequest,
	handleRenewRequest,
	isSigned,
	retryDelay,
	toBase64,
	wantedOf,
} from '../functions/_lib/websub.js';
// Skript workflow dává export jen se zapnutým odběrem (\VARS\STATIC_EXPORT::WEBSUB_REPOSITORY_PATHS), testy Functions s každým
// hostingem na Cloudflare – skript se načte, jen když je.
const runRenewScript = ( await import( './websub-renew.mjs' ).catch( ( error ) => {
	if ( error?.code === 'ERR_MODULE_NOT_FOUND' && String( error?.message ?? '' ).includes( 'websub-renew.mjs' ) ) {
		return null;
	}
	throw error;
} ) )?.run ?? null;

const skip = sqlite ? false : 'Node bez node:sqlite';
const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const HUB = 'https://hub.example/subscribe';
const TOPIC = 'https://www.example.com/xml/feeds/videos.xml?channel_id=UC_x1';
const TOPIC2 = 'https://blog.example/feed/';
const T0 = Date.UTC( 2027, 0, 15, 8 ) / 1000;
const DAY = 86400;

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

const wordpressKeys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const WORDPRESS_PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', wordpressKeys.publicKey ) );

/** Token podepsaný „WordPressem“ (JWT EdDSA jako \FUNCTIONS\ANALYTICS\createToken()) */
const wordpressToken = async ( { scope = TOKEN_SCOPE, now = T0, aud = PAGES_DEV } = {} ) => {
	const encode = ( object ) => toBase64Url( new TextEncoder().encode( JSON.stringify( object ) ) );
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'https://wp.example.cz', aud, scope, sub: '1', iat: now, exp: now + 300 } );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, wordpressKeys.privateKey, new TextEncoder().encode( input ) ) );
};

const baseEnv = ( d1, extra = {} ) => ( { [ ORIGIN_VARIABLE ]: SITE, WORDPRESS_PUBLIC_KEY, DB: d1, ...extra } );

/** Volání WordPressu na /api/websub/queue */
const queue = async ( env, data, { now = T0, hub = null, method = 'POST', scope = TOKEN_SCOPE, body = undefined } = {} ) => {
	const headers = { 'Content-Type': 'application/json', ...scope ? { Authorization: 'Bearer ' + await wordpressToken( { scope, now } ) } : {} };
	const response = await handleQueueRequest(
		{ request: new Request( PAGES_DEV + '/api/websub/queue', { method, headers, ...method === 'POST' ? { body: body ?? JSON.stringify( data ) } : {} } ), env },
		{ now, fetch: hub?.fetch ?? ( async () => { throw new Error( 'hub se neměl volat' ); } ) }
	);
	return { status: response.status, body: await response.json() };
};

/** Stav a kód chyby volání queue */
const failureOf = async ( call ) => {
	const { status, body } = await call;
	return [ status, body.error ];
};

/** Požadavek hubu na adresu odběru */
const callback = async ( env, id, { query = {}, method = 'GET', body = undefined, headers = {}, now = T0, host = SITE } = {} ) => {
	const url = new URL( `${ host }/api/websub/${ id }` );
	url.search = new URLSearchParams( query ).toString();
	const response = await handleCallbackRequest( { request: new Request( url, { method, headers, ...method === 'POST' ? { body } : {} } ), env, params: { id } }, { now } );
	return { status: response.status, text: await response.text(), headers: response.headers };
};

/** Podvržený hub: zapisuje žádosti; verify = ověří odběr během žádosti (lease s), status = odpověď */
const createHub = ( env, { verify = 0, status = 202, now = T0, text = '' } = {} ) => {
	const hub = {
		requests: [],
		verify,
		now,
		fetch: async ( url, init ) => {
			const form = Object.fromEntries( new URLSearchParams( init.body ) );
			hub.requests.push( { url, form } );
			if ( hub.verify > 0 ) {
				const result = await callback( env, form[ 'hub.callback' ].split( '/' ).pop(), {
					query: { 'hub.mode': form[ 'hub.mode' ], 'hub.topic': form[ 'hub.topic' ], 'hub.challenge': 'vyzva-1', 'hub.lease_seconds': String( hub.verify ) },
					now: hub.now,
				} );
				assert.deepEqual( [ result.status, result.text ], [ 200, 'vyzva-1' ] );
			}
			return new Response( status === 204 || status === 202 ? null : text, { status } );
		},
	};
	return hub;
};

const sign = ( body, secret, algorithm = 'sha1' ) => `${ algorithm }=${ createHmac( algorithm, secret ).update( body ).digest( 'hex' ) }`;

/** Doručení novinky s platným podpisem (nebo s vlastními hlavičkami) */
const deliver = ( env, row, body, { now = T0, headers = null, algorithm = 'sha1' } = {} ) => callback( env, row.id, {
	method: 'POST',
	body,
	now,
	headers: headers ?? { 'Content-Type': 'application/atom+xml', 'X-Hub-Signature': sign( body, row.secret, algorithm ) },
} );

const rowOf = ( database, topic = TOPIC ) => ( { ...database.prepare( 'SELECT * FROM websub_subscriptions WHERE topic = ?' ).get( topic ) } );
const countOf = ( database, table ) => database.prepare( `SELECT COUNT(*) AS n FROM ${ table }` ).get().n;
const decode = ( text ) => Buffer.from( text, 'base64' ).toString( 'utf8' );

/** Databáze s jedním ověřeným odběrem TOPIC */
const subscribed = async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const hub = createHub( env, { verify: LEASE_SECONDS } );
	const first = await queue( env, { subscriptions: [ { topic: TOPIC, hub: HUB } ] }, { hub } );
	assert.equal( first.status, 200, JSON.stringify( first.body ) );
	return { env, hub, database, first, row: rowOf( database ) };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení, adresy, podpis

test( 'nastavení z WEBSUB_ORIGIN a kontrola adres feedu a hubu', () => {
	assert.equal( configOf( {} ), null );
	for ( const invalid of [ '', 'http://web.example.cz', 'https://web.example.cz/blog/', 'https://web.example.cz/?x', 'nic' ] ) {
		assert.equal( configOf( { [ ORIGIN_VARIABLE ]: invalid } ), null, invalid );
	}
	const config = configOf( { [ ORIGIN_VARIABLE ]: 'https://Web.Example.cz/' } );
	assert.deepEqual( config, { origin: SITE, host: 'web.example.cz', local: false } );
	assert.deepEqual( wantedOf( { topic: ` ${ TOPIC } `, hub: HUB }, config ), { topic: TOPIC, hub: HUB, error: '' } );
	for ( const [ topic, hub ] of [
		[ SITE + '/feed/', HUB ], [ 'https://192.168.1.4/feed/', HUB ], [ 'http://localhost/feed/', HUB ], [ 'ftp://blog.example/feed/', HUB ], [ '', HUB ], [ null, HUB ],
		[ TOPIC, 'http://hub.example/' ], [ TOPIC, SITE + '/api/websub/queue' ], [ TOPIC, 'https://10.0.0.1/' ], [ TOPIC, '' ], [ TOPIC, undefined ],
	] ) {
		assert.notEqual( wantedOf( { topic, hub }, config ).error, '', `${ topic } ${ hub }` );
	}
	assert.equal( wantedOf( { topic: 'http://localhost:9000/feed', hub: 'http://localhost:9000/hub' }, configOf( { [ ORIGIN_VARIABLE ]: 'http://localhost:8788' } ) ).error, '', 'lokální vývoj' );
	assert.deepEqual( [ 0, 1, 2, 3, 4, 9 ].map( retryDelay ), [ RETRY_DELAYS[ 0 ], RETRY_DELAYS[ 0 ], RETRY_DELAYS[ 1 ], RETRY_DELAYS[ 2 ], RETRY_DELAYS[ 3 ], RETRY_DELAYS[ 3 ] ] );
} );

test( 'podpis X-Hub-Signature: všechny algoritmy specifikace, chybný a chybějící', async () => {
	const body = new TextEncoder().encode( '<feed>žluťoučký</feed>' );
	for ( const algorithm of [ 'sha1', 'sha256', 'sha384', 'sha512' ] ) {
		assert.equal( await isSigned( body, sign( body, 'tajne', algorithm ), 'tajne' ), true, algorithm );
		assert.equal( await isSigned( body, sign( body, 'jine', algorithm ), 'tajne' ), false, algorithm );
	}
	assert.equal( await isSigned( body, sign( body, 'tajne' ).toUpperCase(), 'tajne' ), true, 'velká písmena' );
	for ( const header of [ null, '', 'sha1', 'sha1=', 'sha1=xyz', 'md5=' + 'a'.repeat( 32 ), 'sha1=abc' ] ) {
		assert.equal( await isSigned( body, header, 'tajne' ), false, String( header ) );
	}
	const large = new Uint8Array( 100000 ).map( ( value, index ) => index % 251 );
	assert.equal( toBase64( large ), Buffer.from( large ).toString( 'base64' ) );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// WordPress: přístup

test( 'queue: token, metoda, zapnuto, tvar požadavku, migrace', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	assert.deepEqual( await failureOf( queue( env, {}, { scope: null } ) ), [ 401, 'unauthenticated' ] );
	assert.deepEqual( await failureOf( queue( env, {}, { scope: DASHBOARD_SCOPE } ) ), [ 401, 'invalid-token' ], 'token nástěnky tu neplatí' );
	assert.equal( ( await queue( env, {}, { method: 'DELETE' } ) ).status, 405 );
	assert.deepEqual( await failureOf( queue( { WORDPRESS_PUBLIC_KEY, DB: d1 }, {} ) ), [ 404, ERRORS.NOT_CONFIGURED ] );
	for ( const body of [ 'nic', '[]', 'null', '{"subscriptions":{}}', '{"acknowledge":["1"]}', '{"acknowledge":[1.5]}', JSON.stringify( { acknowledge: Array( 501 ).fill( 1 ) } ), '"' + 'x'.repeat( 300000 ) + '"' ] ) {
		assert.deepEqual( await failureOf( queue( env, null, { body } ) ), [ 400, ERRORS.INVALID_REQUEST ], body.slice( 0, 60 ) );
	}
	const empty = await queue( env, null, { method: 'GET' } );
	assert.deepEqual( [ empty.status, empty.body.subscriptions, empty.body.items, empty.body.more, empty.body.origin ], [ 200, [], [], false, SITE ] );
	database.exec( 'DROP TABLE websub_subscriptions' );
	assert.deepEqual( await failureOf( queue( env, { subscriptions: [] } ) ), [ 503, ERRORS.NOT_MIGRATED ] );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Odběry

test( 'nový odběr: žádost hubu, ověření později, první záznam „načti celý feed“', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const hub = createHub( env );
	const { body } = await queue( env, { subscriptions: [ { topic: TOPIC, hub: HUB }, { topic: 'neplatná', hub: HUB } ] }, { hub } );
	assert.equal( hub.requests.length, 1 );
	const { url, form } = hub.requests[ 0 ];
	const row = rowOf( database );
	assert.equal( url, HUB );
	assert.deepEqual( form, {
		'hub.mode': 'subscribe', 'hub.topic': TOPIC, 'hub.callback': `${ SITE }/api/websub/${ row.id }`, 'hub.verify': 'async',
		'hub.lease_seconds': String( LEASE_SECONDS ), 'hub.secret': row.secret,
	} );
	assert.match( row.id, /^[A-Za-z0-9_-]{43}$/ );
	assert.notEqual( row.id, row.secret );
	assert.deepEqual( body.subscriptions.map( ( item ) => [ item.topic, item.state ] ), [ [ TOPIC, SUBSCRIPTION_STATES.PENDING ], [ 'neplatná', SUBSCRIPTION_STATES.REJECTED ] ] );
	assert.ok( !JSON.stringify( body ).includes( row.id ) && !JSON.stringify( body ).includes( row.secret ), 'adresa a klíč odběru v odpovědi nejsou' );

	// hub ověřuje s jinou adresou feedu, bez výzvy, na jiné adrese webu → ne
	const query = { 'hub.mode': 'subscribe', 'hub.topic': TOPIC, 'hub.challenge': 'abc', 'hub.lease_seconds': '432000' };
	assert.equal( ( await callback( env, row.id, { query: { ...query, 'hub.topic': TOPIC2 } } ) ).status, 404 );
	assert.equal( ( await callback( env, row.id, { query: { ...query, 'hub.challenge': '' } } ) ).status, 404 );
	assert.equal( ( await callback( env, row.id, { query: { ...query, 'hub.mode': 'jiny' } } ) ).status, 404 );
	assert.equal( ( await callback( env, row.id, { query, host: PAGES_DEV } ) ).status, 404 );
	assert.equal( ( await callback( env, 'A'.repeat( 43 ), { query } ) ).status, 404 );
	assert.equal( ( await callback( env, 'queue', { query } ) ).status, 404 );
	assert.equal( ( await callback( env, row.id, { method: 'PUT' } ) ).status, 405 );
	assert.equal( rowOf( database ).expires_at, 0 );

	const verified = await callback( env, row.id, { query, now: T0 + 30 } );
	assert.deepEqual( [ verified.status, verified.text, verified.headers.get( 'content-type' ), verified.headers.get( 'x-content-type-options' ) ], [ 200, 'abc', 'text/plain; charset=utf-8', 'nosniff' ] );
	const after = rowOf( database );
	assert.deepEqual( [ after.verified_at, after.expires_at, after.next_at, after.attempts ], [ T0 + 30, T0 + 30 + 432000, T0 + 30 + 216000, 0 ], 'platí, jak dlouho určil hub, obnovuje se v polovině' );

	const next = await queue( env, { subscriptions: [ { topic: TOPIC, hub: HUB } ] }, { now: T0 + 60 } ); // hub se už nevolá
	assert.equal( next.body.subscriptions[ 0 ].state, SUBSCRIPTION_STATES.ACTIVE );
	assert.deepEqual( next.body.items.map( ( item ) => [ item.topic, item.body ] ), [ [ TOPIC, null ] ] );
} );

test( 'hub ověří odběr ještě během žádosti (i s odpovědí 204)', { skip }, async () => {
	for ( const status of [ 202, 204 ] ) {
		const { d1, database } = await createD1();
		const env = baseEnv( d1 );
		const { body } = await queue( env, { subscriptions: [ { topic: TOPIC, hub: HUB } ] }, { hub: createHub( env, { verify: 864000, status } ) } );
		assert.equal( body.subscriptions[ 0 ].state, SUBSCRIPTION_STATES.ACTIVE );
		assert.equal( rowOf( database ).next_at, T0 + 432000, 'ověření nepřepíše odklad žádosti' );
	}
} );

test( 'obnovení v polovině platnosti bez WordPressu (renew), klíč zůstává, plynulý odběr feed znovu nenačítá', { skip }, async () => {
	const { env, hub, database, row } = await subscribed();
	const renew = async ( now, method = 'POST', host = SITE ) => {
		const response = await handleRenewRequest( { request: new Request( host + '/api/websub/renew', { method } ), env }, { now, fetch: hub.fetch } );
		return { status: response.status, body: await response.json() };
	};
	database.exec( 'DELETE FROM websub_deliveries' );
	assert.equal( ( await renew( T0, 'GET' ) ).status, 405 );
	assert.deepEqual( await failureOf( renew( T0, 'POST', PAGES_DEV ) ), [ 403, ERRORS.WRONG_HOST ] );
	assert.deepEqual( ( await renew( T0 + 4 * DAY ) ).body, { version: 1, stale: false, lastSyncAt: '2027-01-15T08:00:00Z', subscriptions: 1, active: 1, requested: 0, failed: 0, removed: 0, remaining: 0, pending: 0 } );
	assert.equal( hub.requests.length, 1, 'brzy se neobnovuje' );
	hub.now = T0 + 5 * DAY;
	assert.equal( ( await renew( T0 + 5 * DAY ) ).body.requested, 1 );
	assert.deepEqual( [ hub.requests[ 1 ].form[ 'hub.secret' ], hub.requests[ 1 ].form[ 'hub.callback' ] ], [ row.secret, `${ SITE }/api/websub/${ row.id }` ] );
	assert.equal( rowOf( database ).expires_at, T0 + 15 * DAY );
	assert.equal( ( await renew( T0 + 5 * DAY ) ).body.requested, 0, 'opakované volání nic neposílá' );
	assert.equal( countOf( database, 'websub_deliveries' ), 0 );

	// odběr vypršel a obnovil se až potom → WordPress má načíst celý feed
	hub.now = T0 + 30 * DAY;
	await renew( T0 + 30 * DAY );
	assert.equal( countOf( database, 'websub_deliveries' ), 1 );

	// WordPress se neozval půl roku → odběry se neobnovují
	const stale = await renew( T0 + STALE_SECONDS + 1 );
	assert.deepEqual( [ stale.body.stale, stale.body.requested, stale.body.active ], [ true, 0, 0 ] );
	assert.equal( ( await handleRenewRequest( { request: new Request( SITE + '/api/websub/renew', { method: 'POST' } ), env: { DB: env.DB } } ) ).status, 404, 'vypnuto' );
} );

test( 'chyba hubu: popis pro WordPress a opakování s odstupem; nedostupný hub; odmítnutí', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const wanted = { subscriptions: [ { topic: TOPIC, hub: HUB } ] };
	const hub = createHub( env, { status: 400, text: '<html><b>Bad topic</b>\n x</html>' } );
	let { body } = await queue( env, wanted, { hub } );
	assert.deepEqual( [ body.subscriptions[ 0 ].state, body.subscriptions[ 0 ].error ], [ SUBSCRIPTION_STATES.FAILED, 'Hub odpověděl 400 místo 202: Bad topic x' ] );
	await queue( env, wanted, { hub, now: T0 + RETRY_DELAYS[ 0 ] - 1 } );
	assert.equal( hub.requests.length, 1, 'před odstupem se hub nevolá' );
	hub.fetch = async () => { throw new TypeError( 'fetch failed' ); };
	( { body } = await queue( env, wanted, { hub, now: T0 + RETRY_DELAYS[ 0 ] } ) );
	assert.equal( body.subscriptions[ 0 ].error, 'Hub neodpověděl: fetch failed' );
	assert.equal( rowOf( database ).next_at, T0 + RETRY_DELAYS[ 0 ] + RETRY_DELAYS[ 1 ] );

	const row = rowOf( database );
	assert.equal( ( await callback( env, row.id, { query: { 'hub.mode': 'denied', 'hub.topic': TOPIC2 } } ) ).status, 200 );
	assert.equal( rowOf( database ).denied_at, 0, 'odmítnutí jiného feedu' );
	assert.equal( ( await callback( env, row.id, { query: { 'hub.mode': 'denied', 'hub.topic': TOPIC, 'hub.reason': 'not allowed' } } ) ).status, 200 );
	( { body } = await queue( env, wanted, { now: T0 + 10 } ) );
	assert.deepEqual( [ body.subscriptions[ 0 ].state, body.subscriptions[ 0 ].error ], [ SUBSCRIPTION_STATES.DENIED, 'Hub odběr odmítl: not allowed' ] );
	assert.equal( rowOf( database ).next_at, T0 + DENIED_DELAY );
	( { body } = await queue( env, wanted, { now: T0 + DENIED_DELAY, hub: createHub( env, { verify: 3600, now: T0 + DENIED_DELAY } ) } ) );
	assert.equal( body.subscriptions[ 0 ].state, SUBSCRIPTION_STATES.ACTIVE, 'další žádost hub přijal' );
} );

test( 'odhlášení feedu, který WordPress v seznamu nemá, jiný hub a návrat feedu', { skip }, async () => {
	const { env, hub, database, row } = await subscribed();
	await deliver( env, row, '<feed/>' );

	// bez klíče subscriptions se seznam nemění
	assert.equal( ( await queue( env, { acknowledge: [] }, { hub } ) ).body.subscriptions.length, 1 );

	// hub odhlášení nepotvrdí – po MAX_UNSUBSCRIBE_ATTEMPTS žádostech odběr zmizí
	hub.verify = 0;
	const { body } = await queue( env, { subscriptions: [] }, { hub, now: T0 + 1 } );
	assert.deepEqual( [ body.subscriptions, body.items ], [ [], [] ], 'nevyzvednuté novinky zmizely' );
	assert.deepEqual( [ hub.requests.at( -1 ).form[ 'hub.mode' ], 'hub.secret' in hub.requests.at( -1 ).form ], [ 'unsubscribe', false ] );
	assert.equal( ( await deliver( env, row, '<feed/>' ) ).status, 410, 'hub má přestat doručovat' );
	for ( let attempt = 2, now = T0 + 1; attempt <= MAX_UNSUBSCRIBE_ATTEMPTS + 1; attempt++ ) {
		now += retryDelay( attempt - 1 );
		await queue( env, { subscriptions: [] }, { hub, now } );
	}
	assert.equal( hub.requests.filter( ( { form } ) => form[ 'hub.mode' ] === 'unsubscribe' ).length, MAX_UNSUBSCRIBE_ATTEMPTS );
	assert.equal( countOf( database, 'websub_subscriptions' ), 0 );

	// potvrzené odhlášení smaže odběr hned; nevyžádané odhlášení trvajícího odběru se nepotvrdí
	hub.verify = LEASE_SECONDS;
	await queue( env, { subscriptions: [ { topic: TOPIC, hub: HUB } ] }, { hub } );
	const second = rowOf( database );
	assert.notEqual( second.id, row.id );
	const unsubscribe = { 'hub.mode': 'unsubscribe', 'hub.topic': TOPIC, 'hub.challenge': 'x' };
	assert.equal( ( await callback( env, second.id, { query: unsubscribe } ) ).status, 404 );
	await queue( env, { subscriptions: [] }, { hub, now: T0 + 5 } );
	assert.equal( countOf( database, 'websub_subscriptions' ), 0 );
	assert.equal( ( await callback( env, second.id, { query: unsubscribe } ) ).text, 'x', 'odběr, který Function nezná, ať hub zahodí' );
	assert.equal( ( await callback( env, second.id, { query: { ...unsubscribe, 'hub.mode': 'subscribe' } } ) ).status, 404 );

	// jiný hub → nová žádost se stejnou adresou
	await queue( env, { subscriptions: [ { topic: TOPIC, hub: HUB } ] }, { hub } );
	const third = rowOf( database );
	await queue( env, { subscriptions: [ { topic: TOPIC, hub: 'https://druhy.example/' } ] }, { hub, now: T0 + 5 } );
	assert.deepEqual( [ hub.requests.at( -1 ).url, hub.requests.at( -1 ).form[ 'hub.callback' ] ], [ 'https://druhy.example/', `${ SITE }/api/websub/${ third.id }` ] );
} );

test( 'limit odběrů a žádostí na jedno volání', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const hub = createHub( env );
	const subscriptions = Array.from( { length: MAX_SUBSCRIPTIONS + 2 }, ( value, index ) => ( { topic: `https://blog${ index }.example/feed/`, hub: HUB } ) );
	const { body } = await queue( env, { subscriptions }, { hub } );
	assert.equal( hub.requests.length, MAX_REQUESTS );
	assert.equal( body.subscriptions.filter( ( item ) => item.state === SUBSCRIPTION_STATES.REJECTED ).length, 2 );
	assert.equal( countOf( database, 'websub_subscriptions' ), MAX_SUBSCRIPTIONS );
	const response = await handleRenewRequest( { request: new Request( SITE + '/api/websub/renew', { method: 'POST' } ), env }, { now: T0 + 1, fetch: hub.fetch } );
	const { requested, remaining } = await response.json();
	assert.deepEqual( [ requested, remaining ], [ MAX_REQUESTS, MAX_SUBSCRIPTIONS - 2 * MAX_REQUESTS ] );
	assert.equal( new Set( hub.requests.map( ( { form } ) => form[ 'hub.topic' ] ) ).size, 2 * MAX_REQUESTS, 'každý feed jednou' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Doručení a vyzvednutí

test( 'doručení: podpis, opakované doručení, vyzvednutí s potvrzením', { skip }, async () => {
	const { env, hub, database, row, first } = await subscribed();
	const xml = '<?xml version="1.0"?><feed><entry><title>Žluťoučký kůň</title></entry></feed>';
	assert.equal( ( await deliver( env, row, xml, { now: T0 + 10 } ) ).status, 204 );
	assert.equal( ( await deliver( env, row, xml, { now: T0 + 20, algorithm: 'sha256' } ) ).status, 204, 'hub po výpadku doručuje znovu' );
	assert.equal( ( await deliver( env, row, '<podvrh/>', { headers: {} } ) ).status, 204, 'bez podpisu: 2xx, ale zahodit' );
	assert.match( rowOf( database ).last_error, /podpis/ );
	assert.equal( ( await deliver( env, row, '<podvrh/>', { headers: { 'X-Hub-Signature': sign( '<podvrh/>', 'jiny klic' ) } } ) ).status, 204 );
	assert.equal( ( await deliver( env, row, '<feed>2</feed>', { now: T0 + 30 } ) ).status, 204 );

	const wanted = { subscriptions: [ { topic: TOPIC, hub: HUB } ] };
	const { body } = await queue( env, { ...wanted, acknowledge: first.body.items.map( ( item ) => item.id ) }, { hub, now: T0 + 40 } );
	assert.deepEqual( body.items.map( ( item ) => [ item.topic, item.receivedAt, item.contentType, decode( item.body ) ] ), [
		[ TOPIC, '2027-01-15T08:00:10Z', 'application/atom+xml', xml ],
		[ TOPIC, '2027-01-15T08:00:30Z', 'application/atom+xml', '<feed>2</feed>' ],
	] );
	assert.equal( body.more, false );
	const [ { state, deliveries, dropped, error, lastDeliveryAt } ] = body.subscriptions;
	assert.deepEqual( [ state, deliveries, dropped, error, lastDeliveryAt ], [ SUBSCRIPTION_STATES.ACTIVE, 3, 0, '', '2027-01-15T08:00:30Z' ] );

	// bez potvrzení se novinky vrátí znovu, po potvrzení ne
	assert.equal( ( await queue( env, {}, { now: T0 + 50 } ) ).body.items.length, 2 );
	assert.deepEqual( ( await queue( env, { acknowledge: [ body.items[ 0 ].id, 999999 ] }, { now: T0 + 50 } ) ).body.items.map( ( item ) => item.id ), [ body.items[ 1 ].id ] );
	assert.deepEqual( ( await queue( env, { acknowledge: [ body.items[ 1 ].id ] }, { now: T0 + 50 } ) ).body.items, [] );
} );

test( 'doručení: velké tělo jen jako „načti celý feed“, příliš velké 413, výpadek D1 503', { skip }, async () => {
	const { env, database, row } = await subscribed();
	database.exec( 'DELETE FROM websub_deliveries' );
	assert.equal( ( await deliver( env, row, 'x'.repeat( MAX_STORED_BYTES ) ) ).status, 204 );
	assert.equal( ( await deliver( env, row, 'x'.repeat( MAX_STORED_BYTES + 1 ) ) ).status, 204 );
	assert.deepEqual( database.prepare( 'SELECT stored, body IS NULL AS empty FROM websub_deliveries ORDER BY id' ).all().map( ( item ) => [ item.stored > 1300000, item.empty ] ), [ [ true, 0 ], [ false, 1 ] ] );
	assert.equal( ( await deliver( env, row, 'x'.repeat( MAX_BODY_BYTES + 1 ) ) ).status, 413 );
	const broken = await callback( { ...env, DB: undefined }, row.id, { method: 'POST', body: 'x' } );
	assert.deepEqual( [ broken.status, broken.headers.get( 'retry-after' ) ], [ 503, '600' ] );
} );

test( 'limity nevyzvednutých novinek: počet, místo, dávka pro WordPress', { skip }, async () => {
	const { env, database, row } = await subscribed();
	for ( let index = 0; index < MAX_PENDING + 5; index++ ) { // + první záznam „načti celý feed“
		await deliver( env, row, `<feed>${ index }</feed>` );
	}
	assert.equal( countOf( database, 'websub_deliveries' ), MAX_PENDING );
	assert.equal( rowOf( database ).dropped, 6 );
	let acknowledge = [];
	const seen = [];
	for ( let round = 0; round < 10; round++ ) {
		const { body } = await queue( env, { acknowledge } );
		assert.ok( body.items.length <= BATCH_ITEMS );
		seen.push( ...body.items.map( ( item ) => decode( item.body ) ) );
		acknowledge = body.items.map( ( item ) => item.id );
		if ( !body.more ) {
			break;
		}
	}
	assert.deepEqual( [ seen.length, seen[ 0 ], seen.at( -1 ) ], [ MAX_PENDING, '<feed>5</feed>', `<feed>${ MAX_PENDING + 4 }</feed>` ], 'nejstarší ustoupily, pořadí zůstalo' );
	await queue( env, { acknowledge } );

	// 5 těl po 1 MB = 6,7 MB base64 → vejdou se 4; dávka pro WordPress má nejvýš BATCH_BYTES
	for ( let index = 0; index < 5; index++ ) {
		await deliver( env, row, String( index ).repeat( MAX_STORED_BYTES ) );
	}
	assert.equal( countOf( database, 'websub_deliveries' ), 4 );
	const { body } = await queue( env, {} );
	assert.ok( body.items.reduce( ( sum, item ) => sum + item.body.length, 0 ) <= BATCH_BYTES );
	assert.deepEqual( [ body.items.length, body.more ], [ 2, true ] );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Skript workflow

test( 'websub-renew.mjs: vypnuto, souhrn, opakování, chyby', { skip: runRenewScript ? false : 'skript v repozitáři není (odběr vypnutý)' }, async () => {
	const root = await mkdtemp( join( tmpdir(), 'websub-' ) );
	try {
		const messages = [];
		const output = { log: ( text ) => messages.push( text ), warn: ( text ) => messages.push( 'VAROVÁNÍ ' + text ), error: ( text ) => messages.push( 'CHYBA ' + text ), sleep: async () => {} };
		const run = ( options ) => {
			messages.length = 0;
			return runRenewScript( { root, env: {}, ...output, ...options } );
		};
		const never = async () => { throw new Error( 'nevolat' ); };
		assert.equal( await run( { fetch: never } ), 0, 'bez wrangler.toml' );
		await writeFile( join( root, 'wrangler.toml' ), '[vars]\nRP_NAME = "x" # WEBSUB_ORIGIN = "https://ne.example"\n' );
		assert.equal( await run( { fetch: never } ), 0, 'proměnná jen v komentáři' );
		await writeFile( join( root, 'wrangler.toml' ), '[vars]\nWEBSUB_ORIGIN = "http://web.example.cz"\n' );
		assert.equal( await run( { fetch: never } ), 1 );
		await writeFile( join( root, 'wrangler.toml' ), `[vars]\nWEBSUB_ORIGIN = "${ SITE }" # hlavní adresa webu\n` );

		const summaryFile = join( root, 'souhrn.md' );
		const calls = [];
		assert.equal( await run( { env: { GITHUB_STEP_SUMMARY: summaryFile }, fetch: async ( url, init ) => {
			calls.push( [ init.method, url ] );
			return Response.json( { version: 1, stale: false, lastSyncAt: '2027-01-15T08:00:00Z', subscriptions: 30, active: 28, requested: calls.length === 1 ? 20 : 10, failed: calls.length === 1 ? 1 : 0, removed: 0, remaining: calls.length === 1 ? 10 : 0, pending: 4 } );
		} } ), 0 );
		assert.deepEqual( calls, [ [ 'POST', SITE + '/api/websub/renew' ], [ 'POST', SITE + '/api/websub/renew' ] ] );
		assert.match( await readFile( summaryFile, 'utf8' ), /odběrů 30, z toho platných 28; novinek čekajících na WordPress 4\n- žádostí hubům 30, nepřijatých 1/ );
		assert.ok( messages.some( ( text ) => text.startsWith( 'VAROVÁNÍ' ) ) );

		assert.equal( await run( { fetch: async () => Response.json( { error: 'not-migrated', message: 'Tabulky chybí' }, { status: 503 } ) } ), 1 );
		assert.match( messages[ 0 ], /^CHYBA .*503: Tabulky chybí/ );
		assert.equal( await run( { fetch: async () => new Response( '<html>', { status: 200 } ) } ), 1, 'stránka místo JSON' );
		assert.equal( await run( { fetch: async () => { throw new Error( 'síť' ); } } ), 1 );
	} finally {
		await rm( root, { recursive: true, force: true } );
	}
} );
