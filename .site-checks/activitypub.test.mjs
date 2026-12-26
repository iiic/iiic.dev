/**
* [2026-12-10] Testy fediverza (ActivityPub): podpisy HTTP (functions/_lib/http-signature.js – i křížově proti node:crypto),
* schránka /api/activitypub/inbox (functions/_lib/activitypub-inbox.js – ověření, sledování s Accept, odpovědi, oblíbení,
* sdílení, Undo, Delete, výměna klíče), kolekce sledujících, rozesílání /api/activitypub/deliver
* (functions/_lib/activitypub-delivery.js – první běh, Create / Update / Delete, sdílené schránky, dávky, odklady,
* zahození), skript workflow .site-checks/activitypub-deliver.mjs a [2026-12-10] trasy pro WordPress (functions/_lib/activitypub-admin.js
* – odpovědi k moderování a počty pro nástěnku). Databáze je skutečné schéma z migrations/ v node:sqlite
* (d1-memory.mjs; Node bez node:sqlite testy nad databází přeskočí), servery fediverza nahrazuje podvržený fetch.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test activitypub.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createD1, sqlite } from './d1-memory.mjs';
import {
	MAX_AGE_SECONDS,
	VERIFY_ERRORS,
	checkRequest,
	digestOf,
	fromBase64,
	importPrivateKey,
	parseSignature,
	signedHeaders,
	signingString,
	toBase64,
	verifyParsed,
} from '../functions/_lib/http-signature.js';
import { ACTOR_VARIABLE, CONTENT_TYPE, DELIVERY_TOKEN_SECRET, PRIVATE_KEY_SECRET, actorFacts, configOf, handleFollowersRequest, isOwnObject } from '../functions/_lib/activitypub.js';
import { ACTOR_CACHE_SECONDS, ERRORS as INBOX_ERRORS, INTERACTIONS, MAX_BODY_BYTES, VISIBILITY, handleInboxRequest } from '../functions/_lib/activitypub-inbox.js';
import { BATCH_SIZE, ERRORS as DELIVER_ERRORS, MAX_ATTEMPTS, MAX_CHANGES, RETRY_BASE_SECONDS, handleDeliverRequest, isUnsalvageable, retryDelay } from '../functions/_lib/activitypub-delivery.js';
import { COMMENTS_TOKEN_SCOPE, REPLIES_DEFAULT_LIMIT, REPLIES_MAX_LIMIT, SETTLE_SECONDS, STATS_DAYS, cursorOf, handleCommentsRequest, handleStatsRequest } from '../functions/_lib/activitypub-admin.js';
import { TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

// [2026-12-10] Skript workflow dává export jen se zapnutým fediverzem (\VARS\STATIC_EXPORT::ACTIVITYPUB_REPOSITORY_PATHS),
// testy Functions s každým hostingem na Cloudflare. Statický import by bez skriptu shodil celý soubor (kontrola „testy-api“
// před commitem exportu), proto se načte jen, když je – jinak se jeho test přeskočí. Chyba uvnitř skriptu projde dál.
const runDeliverScript = ( await import( './activitypub-deliver.mjs' ).catch( ( error ) => {
	if ( error?.code === 'ERR_MODULE_NOT_FOUND' && String( error?.message ?? '' ).includes( 'activitypub-deliver.mjs' ) ) {
		return null;
	}
	throw error;
} ) )?.run ?? null;

const SITE = 'https://web.example.cz';
const ACTOR = SITE + '/activitypub/actor.json';
const INBOX = SITE + '/api/activitypub/inbox';
const DELIVER = SITE + '/api/activitypub/deliver';
const OBJECT = ( id ) => `${ SITE }/activitypub/objects/${ id }.json`;
const TOKEN = 'tajny-token-rozesilani';
const T0 = 1_800_000_000;
const skip = sqlite ? false : 'Node bez node:sqlite';

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

const pemKeys = () => generateKeyPairSync( 'rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } } );
const site = pemKeys();
const alice = pemKeys();
const bob = pemKeys();
const aliceRotated = pemKeys();

/** Vzdálený účet na serveru fediverza */
const remoteActor = ( origin, name, keys, { sharedInbox = origin + '/inbox' } = {} ) => ( {
	'@context': [ 'https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1' ],
	id: `${ origin }/users/${ name }`,
	type: 'Person',
	preferredUsername: name,
	name: name.toUpperCase(),
	url: `${ origin }/@${ name }`,
	inbox: `${ origin }/users/${ name }/inbox`,
	...( sharedInbox ? { endpoints: { sharedInbox } } : {} ),
	icon: { type: 'Image', url: `${ origin }/avatars/${ name }.png` },
	publicKey: { id: `${ origin }/users/${ name }#main-key`, owner: `${ origin }/users/${ name }`, publicKeyPem: keys.publicKey },
} );

const ALICE = remoteActor( 'https://mastodon.example', 'alice', alice );
const ALICE_KEY = ALICE.publicKey.id;
const BOB = remoteActor( 'https://mastodon.example', 'bob', bob );
const CAROL_KEYS = pemKeys();
const CAROL = remoteActor( 'https://jiny.example', 'carol', CAROL_KEYS, { sharedInbox: '' } );

const baseEnv = ( d1, extra = {} ) => ( {
	[ ACTOR_VARIABLE ]: ACTOR,
	[ PRIVATE_KEY_SECRET ]: site.privateKey,
	[ DELIVERY_TOKEN_SECRET ]: TOKEN,
	DB: d1,
	...extra,
} );

/**
* Podvržený fetch serverů fediverza: GET profilů (ověří podpis GET klíčem webu), POST do schránek (ověří podpis a zapíše).
* respondInbox( url, body ) → stav odpovědi schránky (výchozí 202).
*/
const createNetwork = ( { actors = [ ALICE, BOB, CAROL ], respondInbox = () => 202 } = {} ) => {
	const documents = new Map( actors.map( ( actor ) => [ actor.id, actor ] ) );
	const gets = [];
	const posts = [];
	const fetchImpl = async ( url, init = {} ) => {
		const target = new URL( url );
		const headers = new Headers( init.headers );
		const method = init.method ?? 'GET';
		const check = await checkRequest( { method, url: target, headers, body: init.body ? new TextEncoder().encode( init.body ) : null, now: Math.floor( Date.parse( headers.get( 'date' ) ) / 1000 ) } );
		const signedBySite = check.ok && check.parsed.keyId === ACTOR + '#main-key' && await verifyParsed( check.parsed, { method, url: target, headers }, site.publicKey );
		if ( method === 'GET' ) {
			gets.push( { url: String( url ), signedBySite } );
			const document = documents.get( target.origin + target.pathname );
			return document ? new Response( JSON.stringify( document ), { status: 200, headers: { 'Content-Type': CONTENT_TYPE } } ) : new Response( 'Gone', { status: 410 } );
		}
		const body = JSON.parse( init.body );
		posts.push( { url: String( url ), body, signedBySite, contentType: headers.get( 'content-type' ) } );
		return new Response( '', { status: respondInbox( String( url ), body ) } );
	};
	return { documents, gets, posts, fetch: fetchImpl };
};

/** Podepsaný POST aktivity do schránky webu (jako server fediverza) */
const signedPost = async ( activity, { keys = alice, keyId = ALICE_KEY, url = INBOX, now = T0, tamper = null, contentType = CONTENT_TYPE } = {} ) => {
	const body = JSON.stringify( activity );
	const headers = await signedHeaders( { method: 'POST', url, body, keyId, privateKey: await importPrivateKey( keys.privateKey ), now: new Date( now * 1000 ), contentType } );
	return new Request( url, { method: 'POST', headers, body: tamper ? tamper( body ) : body } );
};

/** Volání schránky; vrací odpověď a dokončí práci po odpovědi (waitUntil) */
const inbox = async ( env, request, network, { now = T0 } = {} ) => {
	const pending = [];
	const response = await handleInboxRequest( { request, env }, { now, fetch: network.fetch, waitUntil: ( promise ) => pending.push( promise ) } );
	await Promise.all( pending );
	return response;
};

/** Statické soubory nasazeného webu (env.ASSETS) */
const createAssets = () => {
	const files = new Map();
	return {
		files,
		binding: { fetch: async ( url ) => {
			const path = new URL( url ).pathname;
			return files.has( path ) ? new Response( JSON.stringify( files.get( path ) ), { headers: { 'Content-Type': CONTENT_TYPE } } ) : new Response( 'Not found', { status: 404 } );
		} },
	};
};

const article = ( id, { published = '2026-12-01T10:00:00Z', updated = null } = {} ) => ( {
	'@context': [ 'https://www.w3.org/ns/activitystreams', { sensitive: 'as:sensitive' } ],
	id: OBJECT( id ),
	type: 'Article',
	attributedTo: ACTOR,
	name: `Článek ${ id }`,
	content: `<p>Text ${ id }</p>`,
	url: `${ SITE }/clanek-${ id }/`,
	published,
	...( updated ? { updated } : {} ),
	to: [ 'https://www.w3.org/ns/activitystreams#Public' ],
	cc: [ SITE + '/api/activitypub/followers' ],
} );

/** Nastaví soubory webu jako po exportu: články (id → { updated }) a smazané */
const publish = ( assets, articles, deleted = [], actorVersion = 'v1' ) => {
	for ( const [ id, options ] of Object.entries( articles ) ) {
		assets.files.set( `/activitypub/objects/${ id }.json`, article( id, options ) );
	}
	assets.files.set( '/activitypub/actor.json', { '@context': [ 'https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1' ], id: ACTOR, type: 'Person', preferredUsername: 'web', inbox: INBOX, publicKey: { id: ACTOR + '#main-key', owner: ACTOR, publicKeyPem: site.publicKey }, name: 'Web ' + actorVersion } );
	assets.files.set( '/activitypub/delivery.json', {
		version: 1,
		actor: ACTOR,
		actorVersion,
		objects: Object.entries( articles ).map( ( [ id, options ] ) => ( { id: OBJECT( id ), version: options.updated ?? options.published ?? '2026-12-01T10:00:00Z' } ) ),
		deleted: deleted.map( OBJECT ),
	} );
};

const deliver = async ( env, network, { now = T0, token = TOKEN, url = DELIVER } = {} ) => {
	const response = await handleDeliverRequest( { request: new Request( url, { method: 'POST', headers: token === null ? {} : { Authorization: 'Bearer ' + token }, body: '{}' } ), env }, { now, fetch: network.fetch } );
	return { response, body: await response.json() };
};

const follow = ( actor = ALICE, id = actor.id + '#follows/1' ) => ( { '@context': 'https://www.w3.org/ns/activitystreams', id, type: 'Follow', actor: actor.id, object: ACTOR } );

const rows = ( database, sql, ...values ) => database.prepare( sql ).all( ...values ).map( ( row ) => ( { ...row } ) );

// -----------------------------------------------------------------------------------------------------------------------------
// Podpisy HTTP

test( 'podpis POST: Digest a Signature odpovídají node:crypto', async () => {
	const body = '{"type":"Create"}';
	const url = 'https://mastodon.example/inbox?x=1';
	const headers = await signedHeaders( { method: 'POST', url, body, keyId: ACTOR + '#main-key', privateKey: await importPrivateKey( site.privateKey ), now: new Date( T0 * 1000 ), contentType: CONTENT_TYPE } );
	assert.equal( headers.get( 'Digest' ), 'SHA-256=' + toBase64( new Uint8Array( await crypto.subtle.digest( 'SHA-256', new TextEncoder().encode( body ) ) ) ) );
	assert.equal( headers.get( 'Date' ), new Date( T0 * 1000 ).toUTCString() );
	assert.equal( headers.get( 'Host' ), null, 'Host nastaví fetch' );
	const parsed = parseSignature( headers.get( 'Signature' ) );
	assert.deepEqual( parsed.headers, [ '(request-target)', 'host', 'date', 'digest' ] );
	assert.equal( parsed.algorithm, 'rsa-sha256' );
	const text = `(request-target): post /inbox?x=1\nhost: mastodon.example\ndate: ${ headers.get( 'Date' ) }\ndigest: ${ headers.get( 'Digest' ) }`;
	assert.equal( signingString( parsed.headers, { method: 'POST', url: new URL( url ), headers } ), text );
	assert.ok( nodeVerify( 'sha256', Buffer.from( text ), site.publicKey, Buffer.from( parsed.signature ) ), 'node:crypto podpis ověří' );
} );

test( 'ověření: podpis z node:crypto (hs2019, PKCS#1 klíč), chyby času, Digest a hlaviček', async () => {
	const url = new URL( INBOX );
	const body = new TextEncoder().encode( '{"a":1}' );
	const date = new Date( T0 * 1000 ).toUTCString();
	const digest = await digestOf( body );
	const headers = new Headers( { Date: date, Digest: 'SHA-512=xyz, ' + digest } );
	const text = `(request-target): post /api/activitypub/inbox\nhost: web.example.cz\ndate: ${ date }\ndigest: ${ headers.get( 'Digest' ) }`;
	const signature = nodeSign( 'sha256', Buffer.from( text ), alice.privateKey ).toString( 'base64' );
	headers.set( 'Signature', `keyId="${ ALICE_KEY }",algorithm="hs2019",headers="(request-target) host date digest",signature="${ signature }"` );
	const check = await checkRequest( { method: 'POST', url, headers, body, now: T0 } );
	assert.ok( check.ok, check.message );
	const pkcs1 = createPublicKey( alice.publicKey ).export( { type: 'pkcs1', format: 'pem' } );
	assert.match( pkcs1, /BEGIN RSA PUBLIC KEY/ );
	assert.ok( await verifyParsed( check.parsed, { method: 'POST', url, headers }, pkcs1 ), 'PKCS#1 klíč (starší servery)' );
	assert.ok( await verifyParsed( check.parsed, { method: 'POST', url, headers }, alice.publicKey ) );
	assert.equal( await verifyParsed( check.parsed, { method: 'POST', url, headers }, bob.publicKey ), false, 'cizí klíč' );
	assert.equal( ( await checkRequest( { method: 'POST', url, headers, body, now: T0 + MAX_AGE_SECONDS + 1 } ) ).error, VERIFY_ERRORS.EXPIRED );
	assert.equal( ( await checkRequest( { method: 'POST', url, headers, body, now: T0 - 3601 } ) ).error, VERIFY_ERRORS.EXPIRED, 'z budoucnosti' );
	assert.equal( ( await checkRequest( { method: 'POST', url, headers, body: new TextEncoder().encode( '{"a":2}' ), now: T0 } ) ).error, VERIFY_ERRORS.DIGEST );
	const noDigest = new Headers( headers );
	noDigest.set( 'Signature', `keyId="${ ALICE_KEY }",headers="(request-target) host date",signature="${ signature }"` );
	assert.equal( ( await checkRequest( { method: 'POST', url, headers: noDigest, body, now: T0 } ) ).error, VERIFY_ERRORS.HEADERS, 'tělo bez podepsaného digest' );
	noDigest.set( 'Signature', `keyId="${ ALICE_KEY }",algorithm="ed25519",headers="(request-target) host date digest",signature="${ signature }"` );
	assert.equal( ( await checkRequest( { method: 'POST', url, headers: noDigest, body, now: T0 } ) ).error, VERIFY_ERRORS.ALGORITHM );
	assert.equal( ( await checkRequest( { method: 'POST', url, headers: new Headers( { Date: date } ), body, now: T0 } ) ).error, VERIFY_ERRORS.MISSING );
	assert.equal( parseSignature( 'keyId="x"' ), null, 'bez podpisu' );
	assert.equal( fromBase64( '***' ), null );
} );

test( 'soukromý klíč: PKCS#8 s \\n na jednom řádku projde, PKCS#1 se odmítne s radou', async () => {
	await importPrivateKey( site.privateKey.trim().replace( /\n/g, '\\n' ) );
	const pkcs1 = generateKeyPairSync( 'rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } } ).privateKey;
	await assert.rejects( importPrivateKey( pkcs1 ), /PKCS#1/ );
} );

test( 'údaje účtu: klíč musí patřit účtu, adresy jen https', () => {
	const facts = actorFacts( ALICE, ALICE_KEY );
	assert.equal( facts.handle, '@alice@mastodon.example' );
	assert.equal( facts.sharedInbox, 'https://mastodon.example/inbox' );
	assert.equal( facts.icon, 'https://mastodon.example/avatars/alice.png' );
	assert.equal( actorFacts( ALICE, 'https://mastodon.example/users/alice#jiny-klic' ), null );
	assert.equal( actorFacts( { ...ALICE, publicKey: { ...ALICE.publicKey, owner: BOB.id } }, ALICE_KEY ), null, 'klíč cizího vlastníka' );
	assert.equal( actorFacts( { ...ALICE, inbox: 'http://mastodon.example/inbox' }, ALICE_KEY ), null );
	assert.equal( actorFacts( { ...ALICE, publicKey: { ...ALICE.publicKey, publicKeyPem: alice.publicKey + ' '.repeat( 8192 ) } }, ALICE_KEY ), null, 'nesmyslně dlouhý klíč' );
	const config = configOf( { [ ACTOR_VARIABLE ]: ACTOR } );
	assert.ok( isOwnObject( config, OBJECT( 12 ) ) );
	assert.equal( isOwnObject( config, `${ SITE }/activitypub/objects/../actor.json` ), false );
	assert.equal( isOwnObject( config, 'https://jiny.example/activitypub/objects/12.json' ), false );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Schránka

test( 'bez ACTIVITYPUB_ACTOR odpoví všechny Functions 404', async () => {
	const env = {};
	assert.equal( ( await handleInboxRequest( { request: new Request( INBOX, { method: 'POST' } ), env } ) ).status, 404 );
	assert.equal( ( await handleFollowersRequest( { request: new Request( SITE + '/api/activitypub/followers' ), env } ) ).status, 404 );
	assert.equal( ( await handleDeliverRequest( { request: new Request( DELIVER, { method: 'POST' } ), env } ) ).status, 404 );
} );

test( 'schránka odmítne GET, cizí adresu, typ obsahu, velké tělo, nepodepsané a pozměněné', { skip }, async () => {
	const { d1 } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork();
	assert.equal( ( await inbox( env, new Request( INBOX ), network ) ).status, 405 );
	assert.equal( ( await inbox( env, await signedPost( follow(), { url: 'https://projekt.pages.dev/api/activitypub/inbox' } ), network ) ).status, 403 );
	assert.equal( ( await inbox( env, await signedPost( follow(), { contentType: 'text/plain' } ), network ) ).status, 415 );
	const large = new Request( INBOX, { method: 'POST', headers: { 'Content-Type': CONTENT_TYPE }, body: 'x'.repeat( MAX_BODY_BYTES + 1 ) } );
	assert.equal( ( await inbox( env, large, network ) ).status, 413 );
	const unsigned = new Request( INBOX, { method: 'POST', headers: { 'Content-Type': CONTENT_TYPE }, body: JSON.stringify( follow() ) } );
	assert.equal( ( await inbox( env, unsigned, network ) ).status, 401 );
	const tampered = await inbox( env, await signedPost( follow(), { tamper: ( body ) => body.replace( 'Follow', 'Folloo' ) } ), network );
	assert.equal( tampered.status, 401 );
	assert.equal( ( await tampered.json() ).error, VERIFY_ERRORS.DIGEST );
	assert.equal( network.gets.length, 0, 'nic se nestahovalo' );
} );

test( 'Follow: sledující uložen, profil stažený podepsaným GET, Accept hned doručen podepsaný', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork();
	const response = await inbox( env, await signedPost( follow() ), network );
	assert.equal( response.status, 202 );
	assert.deepEqual( network.gets, [ { url: ALICE.id, signedBySite: true } ] );
	const [ follower ] = rows( database, 'SELECT * FROM ap_followers' );
	assert.equal( follower.actor, ALICE.id );
	assert.equal( follower.shared_inbox, 'https://mastodon.example/inbox' );
	assert.equal( follower.handle, '@alice@mastodon.example' );
	assert.equal( rows( database, 'SELECT key_id FROM ap_actors' )[ 0 ].key_id, ALICE_KEY );
	assert.equal( network.posts.length, 1 );
	const [ post ] = network.posts;
	assert.equal( post.url, ALICE.inbox, 'Accept do osobní schránky' );
	assert.ok( post.signedBySite );
	assert.equal( post.contentType, CONTENT_TYPE );
	assert.equal( post.body.type, 'Accept' );
	assert.equal( post.body.actor, ACTOR );
	assert.deepEqual( post.body.object, { id: follow().id, type: 'Follow', actor: ALICE.id, object: ACTOR } );
	assert.ok( post.body.id.startsWith( ACTOR + '#accepts/follows/' ) );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_deliveries' )[ 0 ].n, 0, 'fronta prázdná' );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_activities' )[ 0 ].n, 0 );
	// kolekce sledujících
	const collection = await handleFollowersRequest( { request: new Request( SITE + '/api/activitypub/followers' ), env } );
	assert.equal( collection.headers.get( 'Content-Type' ), CONTENT_TYPE );
	assert.deepEqual( await collection.json(), { '@context': 'https://www.w3.org/ns/activitystreams', id: SITE + '/api/activitypub/followers', type: 'OrderedCollection', totalItems: 1 } );
	// druhý požadavek stejného účtu: klíč z D1, nic se nestahuje
	assert.equal( ( await inbox( env, await signedPost( follow( ALICE, ALICE.id + '#follows/2' ) ), network ) ).status, 202 );
	assert.equal( network.gets.length, 1 );
	assert.equal( rows( database, 'SELECT follow_id FROM ap_followers' )[ 0 ].follow_id, ALICE.id + '#follows/2' );
} );

test( 'Follow: nepovedený Accept zůstane ve frontě s odkladem, jiný účet v actor = 401, cizí Follow se ignoruje', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork( { respondInbox: () => 503 } );
	assert.equal( ( await inbox( env, await signedPost( follow() ), network ) ).status, 202 );
	const [ queued ] = rows( database, 'SELECT * FROM ap_deliveries' );
	assert.equal( queued.attempts, 1 );
	assert.equal( queued.next_at, T0 + RETRY_BASE_SECONDS );
	assert.match( queued.last_error, /HTTP 503/ );
	const mismatch = await inbox( env, await signedPost( follow( BOB ) ), network ); // podepsala Alice, actor = Bob
	assert.equal( mismatch.status, 401 );
	assert.equal( ( await mismatch.json() ).error, INBOX_ERRORS.ACTOR_MISMATCH );
	const other = { ...follow(), object: 'https://jiny.example/users/someone' };
	assert.equal( ( await inbox( env, await signedPost( other ), network ) ).status, 202 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_followers' )[ 0 ].n, 1 );
} );

test( 'výměna klíče: starý uložený klíč nesedí → profil se stáhne znovu; neznámý klíč = 401', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork();
	await inbox( env, await signedPost( follow() ), network );
	network.documents.set( ALICE.id, remoteActor( 'https://mastodon.example', 'alice', aliceRotated ) );
	const later = T0 + 3600;
	const response = await inbox( env, await signedPost( follow( ALICE, ALICE.id + '#follows/3' ), { keys: aliceRotated, now: later } ), network, { now: later } );
	assert.equal( response.status, 202 );
	assert.equal( network.gets.length, 2 );
	assert.equal( rows( database, 'SELECT public_key FROM ap_actors' )[ 0 ].public_key, aliceRotated.publicKey );
	// hned znovu se špatným klíčem: uložený profil je čerstvý → nestahuje se, 401
	const wrong = await inbox( env, await signedPost( follow(), { keys: bob, now: later } ), network, { now: later } );
	assert.equal( wrong.status, 401 );
	assert.equal( network.gets.length, 2 );
	// účet, jehož profil nejde stáhnout
	const ghost = await inbox( env, await signedPost( { ...follow(), actor: 'https://nikde.example/users/x' }, { keyId: 'https://nikde.example/users/x#main-key' } ), network );
	assert.equal( ghost.status, 401 );
	assert.equal( ( await ghost.json() ).error, INBOX_ERRORS.KEY );
	// uložený profil starší než ACTOR_CACHE_SECONDS se obnoví
	const old = later + ACTOR_CACHE_SECONDS + 10;
	await inbox( env, await signedPost( follow( ALICE, ALICE.id + '#follows/4' ), { keys: aliceRotated, now: old } ), network, { now: old } );
	assert.equal( network.gets.length, 4 );
} );

test( 'nesmyslně dlouhý klíč z cizího serveru se odmítne hned a neuloží', { skip }, async () => {
	const { d1, database } = await createD1();
	const network = createNetwork( { actors: [ { ...ALICE, publicKey: { ...ALICE.publicKey, publicKeyPem: '-----BEGIN A-----'.repeat( 12000 ) } } ] } ); // 204 kB
	const request = await signedPost( follow() );
	const start = performance.now();
	const response = await inbox( baseEnv( d1 ), request, network );
	assert.ok( performance.now() - start < 500, `${ Math.round( performance.now() - start ) } ms` );
	assert.equal( response.status, 401 );
	assert.equal( ( await response.json() ).error, INBOX_ERRORS.KEY );
	assert.equal( rows( database, 'SELECT public_key FROM ap_actors' ).length, 0 );
} );

test( 'odpovědi, oblíbení, sdílení a jejich Update / Delete / Undo', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork();
	const note = ( id, inReplyTo, extra = {} ) => ( {
		id: `https://mastodon.example/users/alice/statuses/${ id }`,
		type: 'Note',
		attributedTo: ALICE.id,
		inReplyTo,
		content: `<p>Odpověď ${ id } <script>x</script></p>`,
		url: `https://mastodon.example/@alice/${ id }`,
		published: '2026-12-10T08:00:00Z',
		to: [ 'https://www.w3.org/ns/activitystreams#Public' ],
		cc: [ ALICE.id + '/followers' ],
		contentMap: { cs: '<p>…</p>' },
		...extra,
	} );
	const create = ( object ) => ( { id: object.id + '/activity', type: 'Create', actor: ALICE.id, object } );
	const post = async ( activity, options ) => ( await inbox( env, await signedPost( activity, options ), network ) ).status;
	assert.equal( await post( create( note( 1, OBJECT( 5 ) ) ) ), 202 );
	assert.equal( await post( create( note( 2, note( 1 ).id ) ) ), 202, 'odpověď na odpověď' );
	assert.equal( await post( create( note( 3, 'https://jinde.example/notes/1' ) ) ), 202, 'cizí vlákno' );
	assert.equal( await post( create( note( 4, OBJECT( 5 ), { to: [ ALICE.id + '/followers' ], cc: [] } ) ) ), 202, 'jen sledujícím' );
	assert.equal( await post( create( { ...note( 6, OBJECT( 5 ) ), id: 'https://jiny.example/notes/6' } ) ), 202, 'objekt z cizí domény' );
	assert.equal( await post( create( { ...note( 7, OBJECT( 5 ) ), attributedTo: BOB.id } ) ), 202, 'cizí autor' );
	let replies = rows( database, "SELECT id, object, in_reply_to, visibility, language, content FROM ap_interactions WHERE type = 'reply' ORDER BY id" );
	assert.deepEqual( replies.map( ( row ) => [ row.id.split( '/' ).pop(), row.object, row.visibility ] ), [
		[ '1', OBJECT( 5 ), VISIBILITY.PUBLIC ],
		[ '2', OBJECT( 5 ), VISIBILITY.PUBLIC ],
		[ '4', OBJECT( 5 ), VISIBILITY.PRIVATE ],
	] );
	assert.equal( replies[ 0 ].language, 'cs' );
	assert.match( replies[ 0 ].content, /<script>/, 'obsah se ukládá tak, jak přišel' );
	// Update a Delete odpovědi
	assert.equal( await post( { id: note( 1 ).id + '#updates/1', type: 'Update', actor: ALICE.id, object: note( 1, OBJECT( 5 ), { content: '<p>Opraveno</p>' } ) } ), 202 );
	assert.equal( rows( database, 'SELECT content FROM ap_interactions WHERE id = ?', note( 1 ).id )[ 0 ].content, '<p>Opraveno</p>' );
	assert.equal( await post( { id: note( 2 ).id + '#delete', type: 'Delete', actor: ALICE.id, object: { id: note( 2 ).id, type: 'Tombstone' } } ), 202 );
	const [ deleted ] = rows( database, 'SELECT content, raw, deleted_at FROM ap_interactions WHERE id = ?', note( 2 ).id );
	assert.deepEqual( deleted, { content: '', raw: '', deleted_at: T0 } );
	assert.equal( await post( create( note( 2, note( 1 ).id ) ) ), 202, 'smazaná odpověď se znovu neuloží' );
	assert.equal( rows( database, 'SELECT deleted_at FROM ap_interactions WHERE id = ?', note( 2 ).id )[ 0 ].deleted_at, T0 );
	// Like, Announce, Undo
	assert.equal( await post( { id: 'https://mastodon.example/users/alice#likes/1', type: 'Like', actor: ALICE.id, object: OBJECT( 5 ) } ), 202 );
	assert.equal( await post( { id: 'https://mastodon.example/users/alice/statuses/9/activity', type: 'Announce', actor: ALICE.id, object: OBJECT( 5 ), to: [ 'https://www.w3.org/ns/activitystreams#Public' ] } ), 202 );
	assert.equal( await post( { id: 'https://mastodon.example/users/alice#likes/2', type: 'Like', actor: ALICE.id, object: 'https://jinde.example/notes/1' } ), 202 );
	assert.deepEqual( rows( database, "SELECT type FROM ap_interactions WHERE type != 'reply' ORDER BY type" ).map( ( row ) => row.type ), [ INTERACTIONS.ANNOUNCE, INTERACTIONS.LIKE ] );
	assert.equal( await post( { id: 'https://mastodon.example/users/alice#likes/1/undo', type: 'Undo', actor: ALICE.id, object: { id: 'https://mastodon.example/users/alice#likes/1', type: 'Like', actor: ALICE.id, object: OBJECT( 5 ) } } ), 202 );
	assert.equal( rows( database, "SELECT deleted_at FROM ap_interactions WHERE type = 'like'" )[ 0 ].deleted_at, T0 );
	// Bob nesmí zrušit Alicino sdílení
	assert.equal( await post( { id: 'https://mastodon.example/users/bob#undo', type: 'Undo', actor: BOB.id, object: 'https://mastodon.example/users/alice/statuses/9/activity' }, { keys: bob, keyId: BOB.publicKey.id } ), 202 );
	assert.equal( rows( database, "SELECT deleted_at FROM ap_interactions WHERE type = 'announce'" )[ 0 ].deleted_at, 0 );
	// Undo Follow
	await post( follow() );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_followers' )[ 0 ].n, 1 );
	assert.equal( await post( { id: ALICE.id + '#follows/1/undo', type: 'Undo', actor: ALICE.id, object: follow() } ), 202 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_followers' )[ 0 ].n, 0 );
	// smazání účtu: reakce a profil pryč
	await post( follow() );
	assert.equal( await post( { id: ALICE.id + '#delete', type: 'Delete', actor: ALICE.id, object: ALICE.id } ), 202 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_followers' )[ 0 ].n, 0 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_actors WHERE id = ?', ALICE.id )[ 0 ].n, 0 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_interactions WHERE deleted_at = 0' )[ 0 ].n, 0 );
	replies = rows( database, "SELECT content FROM ap_interactions WHERE type = 'reply' AND content != ''" );
	assert.equal( replies.length, 0 );
} );

test( 'Delete neznámého účtu se přijme bez stahování profilu, Update profilu změní schránky sledujícího', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork();
	const gone = { id: 'https://zruseny.example/users/x#delete', type: 'Delete', actor: 'https://zruseny.example/users/x', object: 'https://zruseny.example/users/x' };
	assert.equal( ( await inbox( env, await signedPost( gone, { keyId: 'https://zruseny.example/users/x#main-key' } ), network ) ).status, 202 );
	assert.equal( network.gets.length, 0 );
	await inbox( env, await signedPost( follow() ), network );
	const moved = { ...ALICE, endpoints: { sharedInbox: 'https://mastodon.example/novy-inbox' }, name: 'Alice Nová' };
	assert.equal( ( await inbox( env, await signedPost( { id: ALICE.id + '#updates/1', type: 'Update', actor: ALICE.id, object: moved } ), network ) ).status, 202 );
	assert.equal( rows( database, 'SELECT shared_inbox FROM ap_followers' )[ 0 ].shared_inbox, 'https://mastodon.example/novy-inbox' );
	assert.equal( rows( database, 'SELECT name FROM ap_actors' )[ 0 ].name, 'Alice Nová' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Rozesílání

test( 'rozesílání: token, klíč a adresa', { skip }, async () => {
	const { d1 } = await createD1();
	const assets = createAssets();
	publish( assets, { 1: {} } );
	const network = createNetwork();
	assert.equal( ( await deliver( baseEnv( d1, { ASSETS: assets.binding } ), network, { token: null } ) ).response.status, 401 );
	assert.equal( ( await deliver( baseEnv( d1, { ASSETS: assets.binding } ), network, { token: 'spatny' } ) ).response.status, 401 );
	assert.equal( ( await deliver( baseEnv( d1, { ASSETS: assets.binding, [ DELIVERY_TOKEN_SECRET ]: '' } ), network, { token: '' } ) ).response.status, 401, 'prázdný token neprojde nikdy' );
	assert.equal( ( await deliver( baseEnv( d1, { ASSETS: assets.binding } ), network, { url: 'https://projekt.pages.dev/api/activitypub/deliver' } ) ).response.status, 403 );
	const noKey = await deliver( baseEnv( d1, { ASSETS: assets.binding, [ PRIVATE_KEY_SECRET ]: '' } ), network );
	assert.equal( noKey.response.status, 503 );
	assert.equal( noKey.body.error, DELIVER_ERRORS.NO_KEY );
	const get = await handleDeliverRequest( { request: new Request( DELIVER ), env: baseEnv( d1 ) } );
	assert.equal( get.status, 405 );
} );

test( 'rozesílání: první běh jen zapíše stav, pak Create / Update / Delete do sdílených schránek, chybějící článek se nemaže', { skip }, async () => {
	const { d1, database } = await createD1();
	const assets = createAssets();
	const env = baseEnv( d1, { ASSETS: assets.binding } );
	const network = createNetwork();
	publish( assets, { 1: {}, 2: {}, 3: {} } );
	// sledující: Alice a Bob na stejném serveru (sdílená schránka), Carol bez sdílené schránky
	for ( const [ actor, keys ] of [ [ ALICE, alice ], [ BOB, bob ], [ CAROL, CAROL_KEYS ] ] ) {
		assert.equal( ( await inbox( env, await signedPost( follow( actor ), { keys, keyId: actor.publicKey.id } ), network ) ).status, 202 );
	}
	network.posts.length = 0;
	let { body } = await deliver( env, network );
	assert.equal( body.sync.initialized, true );
	assert.deepEqual( [ body.sync.created, body.sync.recorded ], [ 0, 3 ], 'první běh nic nepočítá jako poslané' );
	assert.equal( body.delivered, 0, 'stávající články se neposílají' );
	assert.equal( body.followers, 3 );
	assert.equal( network.posts.length, 0 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_objects' )[ 0 ].n, 3 );
	assert.equal( rows( database, "SELECT value FROM ap_state WHERE key = 'initialized'" )[ 0 ].value, String( T0 ), 'stav jako text bez „.0“' );
	// nový článek 4, upravený 2, smazaný 3, článek 1 v seznamu chybí (pokažený export) – nesmaže se
	publish( assets, { 2: { updated: '2026-12-09T12:00:00Z' }, 4: { published: '2026-12-10T09:00:00Z' } }, [ 3 ] );
	( { body } = await deliver( env, network, { now: T0 + 60 } ) );
	assert.deepEqual( { created: body.sync.created, updated: body.sync.updated, deleted: body.sync.deleted, initialized: body.sync.initialized }, { created: 1, updated: 1, deleted: 1, initialized: false } );
	assert.equal( body.delivered, 5, '3 aktivity do 2 schránek = 6, dávka 5' );
	assert.equal( body.remaining, 1 );
	( { body } = await deliver( env, network, { now: T0 + 61 } ) );
	assert.equal( body.delivered, 1 );
	assert.equal( body.remaining, 0 );
	assert.ok( network.posts.every( ( post ) => post.signedBySite && post.contentType === CONTENT_TYPE ) );
	assert.deepEqual( [ ...new Set( network.posts.map( ( post ) => post.url ) ) ].sort(), [ CAROL.inbox, 'https://mastodon.example/inbox' ] );
	const byType = ( type ) => network.posts.filter( ( post ) => post.body.type === type ).map( ( post ) => post.body );
	const [ create ] = byType( 'Create' );
	assert.equal( create.id, OBJECT( 4 ) + '#create' );
	assert.equal( create.actor, ACTOR );
	assert.equal( create.published, '2026-12-10T09:00:00Z' );
	assert.equal( create.object.id, OBJECT( 4 ) );
	assert.equal( create.object[ '@context' ], undefined, 'objekt v aktivitě bez @context' );
	assert.deepEqual( create[ '@context' ], article( 4 )[ '@context' ] );
	assert.equal( byType( 'Update' )[ 0 ].id, OBJECT( 2 ) + '#update-2026-12-09T12:00:00Z' );
	assert.deepEqual( byType( 'Delete' )[ 0 ].object, { id: OBJECT( 3 ), type: 'Tombstone' } );
	assert.equal( byType( 'Delete' ).length, 2 );
	assert.equal( rows( database, 'SELECT deleted FROM ap_objects WHERE id = ?', OBJECT( 1 ) )[ 0 ].deleted, 0, 'článek 1 zůstal' );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_activities' )[ 0 ].n, 0, 'doručené aktivity smazané' );
	// nic nového = nic se neposílá
	network.posts.length = 0;
	( { body } = await deliver( env, network, { now: T0 + 120 } ) );
	assert.equal( network.posts.length, 0 );
	assert.deepEqual( [ body.sync.created, body.sync.updated, body.sync.deleted ], [ 0, 0, 0 ] );
	// upravený profil
	publish( assets, { 2: { updated: '2026-12-09T12:00:00Z' }, 4: { published: '2026-12-10T09:00:00Z' } }, [ 3 ], 'v2' );
	( { body } = await deliver( env, network, { now: T0 + 180 } ) );
	assert.equal( body.sync.actor, true );
	assert.equal( byType( 'Update' ).filter( ( item ) => item.object.id === ACTOR ).length, 2 );
	assert.equal( byType( 'Update' )[ 0 ].object.name, 'Web v2' );
} );

test( 'rozesílání: dávky změn, odklad po chybě, zahození po 4xx a po MAX_ATTEMPTS, cizí manifest', { skip }, async () => {
	const { d1, database } = await createD1();
	const assets = createAssets();
	const env = baseEnv( d1, { ASSETS: assets.binding } );
	let status = 202;
	const network = createNetwork( { respondInbox: () => status } );
	publish( assets, {} );
	await inbox( env, await signedPost( follow() ), network );
	await deliver( env, network ); // první běh
	const many = Object.fromEntries( Array.from( { length: MAX_CHANGES + 3 }, ( _, index ) => [ index + 1, {} ] ) );
	publish( assets, many );
	let { body } = await deliver( env, network, { now: T0 + 10 } );
	assert.equal( body.sync.created, MAX_CHANGES );
	assert.equal( body.sync.pending, 3 );
	assert.equal( body.remaining, 3 + MAX_CHANGES - BATCH_SIZE );
	// chyba serveru: odklad, 401 se opakuje, 4xx = zahodit
	status = 500;
	( { body } = await deliver( env, network, { now: T0 + 20 } ) );
	assert.deepEqual( [ body.sync.created, body.sync.pending, body.failed, body.scheduled, body.remaining ], [ 3, 0, 3, 3, 0 ] );
	assert.ok( rows( database, 'SELECT attempts, next_at FROM ap_deliveries' ).every( ( row ) => row.attempts === 1 && row.next_at === T0 + 20 + RETRY_BASE_SECONDS ) );
	( { body } = await deliver( env, network, { now: T0 + 30 } ) );
	assert.equal( body.failed, 0, 'odložené ještě nejsou na řadě' );
	status = 401; // 401 se opakuje (Mastodon totéž – cíl třeba ještě nemá klíč webu)
	( { body } = await deliver( env, network, { now: T0 + 20 + RETRY_BASE_SECONDS } ) );
	assert.equal( body.failed, 3 );
	assert.ok( rows( database, 'SELECT attempts, next_at FROM ap_deliveries' ).every( ( row ) => row.attempts === 2 && row.next_at === T0 + 20 + RETRY_BASE_SECONDS + retryDelay( 2 ) ) );
	status = 403;
	( { body } = await deliver( env, network, { now: T0 + 20 + RETRY_BASE_SECONDS + retryDelay( 2 ) } ) );
	assert.equal( body.dropped, 3 );
	assert.equal( body.errors[ 0 ].inbox, 'https://mastodon.example/inbox' );
	assert.match( body.errors[ 0 ].error, /HTTP 403/ );
	// poslední pokus
	publish( assets, { ...many, 99: { published: '2026-12-10T11:00:00Z' } } );
	status = 500;
	( { body } = await deliver( env, network, { now: T0 + 40 } ) );
	assert.equal( body.failed, 1 );
	database.prepare( 'UPDATE ap_deliveries SET attempts = ?, next_at = 0' ).run( MAX_ATTEMPTS - 1 );
	( { body } = await deliver( env, network, { now: T0 + 50 } ) );
	assert.equal( body.dropped, 1 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_deliveries' )[ 0 ].n, 0 );
	assert.equal( rows( database, 'SELECT COUNT(*) AS n FROM ap_activities' )[ 0 ].n, 0 );
	// manifest jiného účtu: chyba synchronizace, fronta se doručuje dál
	assets.files.set( '/activitypub/delivery.json', { version: 1, actor: 'https://jiny.example/activitypub/actor.json', objects: [], deleted: [] } );
	( { body } = await deliver( env, network, { now: T0 + 60 } ) );
	assert.equal( body.sync, null );
	assert.match( body.syncError, /nepatří účtu/ );
	assert.equal( ( await deliver( env, network, { now: T0 + 60 } ) ).response.status, 200 );
} );

test( 'odklady a zahození podle stavu', () => {
	assert.deepEqual( [ 1, 2, 3, 8, 20 ].map( retryDelay ), [ 300, 600, 1200, 38400, 86400 ] );
	assert.deepEqual( [ 400, 401, 403, 404, 408, 410, 429, 500 ].map( isUnsalvageable ), [ true, false, true, true, false, true, false, false ] );
} );

test( 'bez migrace 0004 odpoví schránka i rozesílání 503 (server zkusí znovu)', async () => {
	const failing = { prepare: () => ( { bind() { return this; }, first: async () => { throw new Error( 'D1_ERROR: no such table: ap_actors' ); }, all: async () => { throw new Error( 'no such table: ap_state' ); }, run: async () => { throw new Error( 'no such table' ); } } ), batch: async () => { throw new Error( 'D1_ERROR: no such table: ap_state' ); } };
	const env = baseEnv( failing, { ASSETS: createAssets().binding } );
	const response = await inbox( env, await signedPost( follow() ), createNetwork() );
	assert.equal( response.status, 503 );
	const assets = createAssets();
	publish( assets, {} );
	const delivered = await deliver( baseEnv( failing, { ASSETS: assets.binding } ), createNetwork() );
	assert.equal( delivered.response.status, 503 );
	assert.match( delivered.body.message, /0004_ddt_activitypub/ );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Skript workflow

test( 'skript rozesílání: bez souboru a bez tokenu kód 0, volá do remaining 0, 401 = kód 1', { skip: runDeliverScript ? false : 'skript activitypub-deliver.mjs v repozitáři není – export ho dává jen se zapnutým „Účtem webu ve fediverzu“' }, async () => {
	const root = await mkdtemp( join( tmpdir(), 'ddt-ap-' ) );
	try {
		const output = [];
		const quiet = { log: ( text ) => output.push( text ), warn: ( text ) => output.push( 'W ' + text ), error: ( text ) => output.push( 'E ' + text ), sleep: async () => {} };
		assert.equal( await runDeliverScript( { root, env: {}, argv: [], fetch: async () => assert.fail( 'nic se nevolá' ), ...quiet } ), 0 );
		await mkdir( join( root, 'activitypub' ) );
		const manifest = { version: 1, actor: ACTOR, actorVersion: 'v1', objects: [], deleted: [] };
		await writeFile( join( root, 'activitypub', 'delivery.json' ), JSON.stringify( manifest, null, '\t' ) );
		assert.equal( await runDeliverScript( { root, env: {}, argv: [], fetch: async () => assert.fail( 'bez tokenu se nevolá' ), ...quiet } ), 0 );
		assert.match( output.join( '\n' ), /W Chybí tajemství repozitáře ACTIVITYPUB_DELIVERY_TOKEN/ );
		const calls = [];
		let remaining = 2;
		const fetchImpl = async ( url, init = {} ) => {
			calls.push( { url, method: init.method ?? 'GET', auth: new Headers( init.headers ).get( 'Authorization' ) } );
			if ( ( init.method ?? 'GET' ) === 'GET' ) {
				return new Response( calls.length < 2 ? '{}' : JSON.stringify( manifest ) ); // napoprvé stará verze webu
			}
			return Response.json( { version: 1, sync: { created: 1, updated: 0, deleted: 0, actor: false, pending: 0 }, delivered: 2, failed: 0, dropped: 0, errors: [], remaining: remaining--, scheduled: 0, followers: 4 } );
		};
		assert.equal( await runDeliverScript( { root, env: { ACTIVITYPUB_DELIVERY_TOKEN: TOKEN }, argv: [], fetch: fetchImpl, ...quiet } ), 0 );
		assert.deepEqual( calls.map( ( call ) => call.method ), [ 'GET', 'GET', 'POST', 'POST', 'POST' ] );
		assert.equal( calls[ 2 ].url, DELIVER );
		assert.equal( calls[ 2 ].auth, 'Bearer ' + TOKEN );
		assert.match( output.join( '\n' ), /doručeno 6/ );
		const unauthorized = async ( url, init = {} ) => ( init.method === 'POST' ? Response.json( { error: 'unauthorized', message: 'Chybí nebo nesedí token' }, { status: 401 } ) : new Response( JSON.stringify( manifest ) ) );
		assert.equal( await runDeliverScript( { root, env: { ACTIVITYPUB_DELIVERY_TOKEN: 'x' }, argv: [ '--no-wait' ], fetch: unauthorized, ...quiet } ), 1 );
		assert.match( output.join( '\n' ), /E Rozesílání odpovědělo 401/ );
	} finally {
		await rm( root, { recursive: true, force: true } );
	}
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-10] Trasy pro WordPress: odpovědi k moderování (/api/activitypub-comments) a počty (/api/dashboard/activitypub)

const PAGES_DEV = 'https://projekt.pages.dev';
const wordpressKeys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const WORDPRESS_PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', wordpressKeys.publicKey ) );

/** Token podepsaný „WordPressem“ (JWT EdDSA jako \FUNCTIONS\ANALYTICS\createToken()) */
const wordpressToken = async ( scope, { now = T0, aud = PAGES_DEV } = {} ) => {
	const encode = ( object ) => toBase64Url( new TextEncoder().encode( JSON.stringify( object ) ) );
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'https://wp.example.cz', aud, scope, sub: '1', iat: now, exp: now + 300, account: '', project: 'projekt', database: '', repository: '' } );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, wordpressKeys.privateKey, new TextEncoder().encode( input ) ) );
};

/** Volání trasy pro WordPress; vrací stav, hlavičky a JSON */
const adminCall = async ( handler, path, { env, scope = null, now = T0, method = 'GET' } ) => {
	const headers = scope ? { Authorization: 'Bearer ' + await wordpressToken( scope, { now } ) } : {};
	const response = await handler( { request: new Request( PAGES_DEV + path, { method, headers } ), env: { WORDPRESS_PUBLIC_KEY, ...env } }, { now } );
	return { status: response.status, headers: response.headers, body: response.status === 204 ? null : await response.json() };
};

test( 'trasy pro WordPress: CORS, metoda, token se správným scope, fediverzum zapnuté, vazba a migrace', { skip }, async () => {
	const { d1 } = await createD1();
	const env = baseEnv( d1 );
	for ( const [ handler, path, scope, otherScope ] of [
		[ handleCommentsRequest, '/api/activitypub-comments', COMMENTS_TOKEN_SCOPE, DASHBOARD_SCOPE ],
		[ handleStatsRequest, '/api/dashboard/activitypub', DASHBOARD_SCOPE, COMMENTS_TOKEN_SCOPE ],
	] ) {
		const preflight = await adminCall( handler, path, { env, method: 'OPTIONS' } );
		assert.equal( preflight.status, 204 );
		assert.equal( preflight.headers.get( 'access-control-allow-headers' ), 'Authorization' );
		assert.equal( ( await adminCall( handler, path, { env, method: 'POST', scope } ) ).status, 405 );
		const anonymous = await adminCall( handler, path, { env } );
		assert.deepEqual( [ anonymous.status, anonymous.body.error ], [ 401, 'unauthenticated' ] );
		assert.equal( anonymous.headers.get( 'access-control-allow-origin' ), '*', 'chybu přečte i modul ve WordPressu' );
		const foreign = await adminCall( handler, path, { env, scope: otherScope } );
		assert.deepEqual( [ foreign.status, foreign.body.error ], [ 401, 'invalid-token' ], `token jiného nástroje na ${ path } neplatí` );
		const disabled = await adminCall( handler, path, { env: { DB: d1 }, scope } );
		assert.deepEqual( [ disabled.status, disabled.body.error ], [ 404, 'not-configured' ] );
		const unbound = await adminCall( handler, path, { env: { ...env, DB: undefined }, scope } );
		assert.deepEqual( [ unbound.status, unbound.body.error ], [ 500, 'server-misconfigured' ] );
		const failing = { prepare: () => ( { bind() { return this; }, all: async () => { throw new Error( 'D1_ERROR: no such table: ap_interactions' ); } } ), batch: async () => { throw new Error( 'D1_ERROR: no such table: ap_followers' ); } };
		const unmigrated = await adminCall( handler, path, { env: { ...env, DB: failing }, scope } );
		assert.deepEqual( [ unmigrated.status, unmigrated.body.error ], [ 500, 'database' ] );
		assert.match( unmigrated.body.message, /0004_ddt_activitypub/ );
		assert.equal( ( await adminCall( handler, path, { env, scope } ) ).status, 200 );
	}
	assert.deepEqual( cursorOf( new URLSearchParams( 'since=-5&limit=999&after=x' ) ), { since: 0, after: 'x', limit: REPLIES_MAX_LIMIT } );
	assert.deepEqual( cursorOf( new URLSearchParams( 'since=abc&limit=0' ) ), { since: 0, after: '', limit: REPLIES_DEFAULT_LIMIT } );
} );

test( 'odpovědi pro WordPress: obsah a profil jen u veřejných, soukromé a smazané jen ID, kurzor po stránkách', { skip }, async () => {
	const { d1 } = await createD1();
	const env = baseEnv( d1 );
	const network = createNetwork();
	const note = ( id, inReplyTo, extra = {} ) => ( {
		id: `https://mastodon.example/users/alice/statuses/${ id }`,
		type: 'Note',
		attributedTo: ALICE.id,
		inReplyTo,
		content: `<p>Odpověď ${ id }</p>`,
		summary: id === 1 ? 'Spoiler' : null,
		sensitive: id === 1,
		url: `https://mastodon.example/@alice/${ id }`,
		published: '2026-12-10T08:00:00Z',
		to: [ 'https://www.w3.org/ns/activitystreams#Public' ],
		cc: [],
		contentMap: { de: `<p>Odpověď ${ id }</p>` },
		...extra,
	} );
	const post = async ( activity, now ) => ( await inbox( env, await signedPost( activity, { now } ), network, { now } ) ).status;
	assert.equal( await post( { id: note( 4 ).id + '/activity', type: 'Create', actor: ALICE.id, object: note( 4, OBJECT( 5 ), { to: [ ALICE.id + '/followers' ] } ) }, T0 ), 202 );
	assert.equal( await post( { id: note( 1 ).id + '/activity', type: 'Create', actor: ALICE.id, object: note( 1, OBJECT( 5 ) ) }, T0 ), 202 );
	assert.equal( await post( { id: note( 2 ).id + '/activity', type: 'Create', actor: ALICE.id, object: note( 2, note( 1 ).id, { to: [], cc: [ 'https://www.w3.org/ns/activitystreams#Public' ] } ) }, T0 ), 202 );
	assert.equal( await post( { id: note( 1 ).id + '#updates/1', type: 'Update', actor: ALICE.id, object: note( 1, OBJECT( 5 ), { content: '<p>Opraveno</p>' } ) }, T0 + 10 ), 202 );
	assert.equal( await post( { id: note( 2 ).id + '#delete', type: 'Delete', actor: ALICE.id, object: { id: note( 2 ).id, type: 'Tombstone' } }, T0 + 20 ), 202 );
	const page = ( query, now = T0 + 100 ) => adminCall( handleCommentsRequest, '/api/activitypub-comments' + query, { env, scope: COMMENTS_TOKEN_SCOPE, now } );

	const first = await page( '?limit=2' );
	assert.equal( first.status, 200 );
	assert.equal( first.body.actor, ACTOR );
	assert.equal( first.body.more, true );
	assert.deepEqual( first.body.items.map( ( item ) => [ item.id.split( '/' ).pop(), item.visibility, item.deleted, item.changed ] ), [
		[ '4', VISIBILITY.PRIVATE, false, T0 ],
		[ '1', VISIBILITY.PUBLIC, false, T0 + 10 ],
	], 'od nejstarší změny; Update posune odpověď dozadu' );
	const [ hidden, reply ] = first.body.items;
	assert.deepEqual( [ hidden.content, hidden.url, hidden.actor ], [ '', '', { id: ALICE.id } ], 'soukromá odpověď bez obsahu a profilu' );
	assert.deepEqual( {
		object: reply.object, inReplyTo: reply.inReplyTo, content: reply.content, summary: reply.summary, sensitive: reply.sensitive, language: reply.language, url: reply.url, published: reply.published,
		name: reply.actor.name, url2: reply.actor.url, icon: reply.actor.icon,
	}, {
		object: OBJECT( 5 ), inReplyTo: OBJECT( 5 ), content: '<p>Opraveno</p>', summary: 'Spoiler', sensitive: true, language: 'de', url: 'https://mastodon.example/@alice/1', published: '2026-12-10T08:00:00Z',
		name: 'ALICE', url2: ALICE.url, icon: ALICE.icon.url,
	} );
	assert.match( reply.actor.handle, /alice@mastodon\.example/ );
	assert.deepEqual( first.body.next, { since: T0 + 10, after: note( 1 ).id } );
	assert.ok( !JSON.stringify( first.body ).includes( 'publicKey' ) && !JSON.stringify( first.body ).includes( 'raw' ), 'bez klíčů a celého objektu' );

	const second = await page( `?limit=2&since=${ first.body.next.since }&after=${ encodeURIComponent( first.body.next.after ) }` );
	assert.equal( second.body.more, false );
	assert.deepEqual( second.body.items.map( ( item ) => [ item.id.split( '/' ).pop(), item.deleted, item.content, item.inReplyTo ] ), [ [ '2', true, '', note( 1 ).id ] ], 'smazaná: jen ID a vlákno' );
	const third = await page( `?since=${ second.body.next.since }&after=${ encodeURIComponent( second.body.next.after ) }` );
	assert.deepEqual( [ third.body.items, third.body.next ], [ [], second.body.next ], 'nic nového: kurzor zůstane' );

	const settling = await page( '', T0 + 20 + SETTLE_SECONDS - 1 );
	assert.deepEqual( settling.body.items.map( ( item ) => item.id.split( '/' ).pop() ), [ '4', '1' ], `změna z posledních ${ SETTLE_SECONDS } s počká na příště` );
} );

test( 'počty pro nástěnku: sledující po serverech, reakce celkem, u článků a po dnech, fronta – bez jmen a schránek lidí', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const day = 86400;
	const insert = ( sql, ...values ) => database.prepare( sql ).run( ...values );
	insert( 'INSERT INTO ap_followers ( actor, inbox, created_at ) VALUES ( ?, ?, ? )', ALICE.id, ALICE.inbox, T0 - 2 * day );
	insert( 'INSERT INTO ap_followers ( actor, inbox, created_at ) VALUES ( ?, ?, ? )', BOB.id, BOB.inbox, T0 - 40 * day );
	insert( 'INSERT INTO ap_followers ( actor, inbox, created_at ) VALUES ( ?, ?, ? )', CAROL.id, CAROL.inbox, T0 - 3600 );
	const interaction = ( id, type, object, { visibility = VISIBILITY.PUBLIC, received = T0 - 100, deleted = 0 } = {} ) => insert(
		'INSERT INTO ap_interactions ( id, type, object, actor, visibility, received_at, deleted_at ) VALUES ( ?, ?, ?, ?, ?, ?, ? )', id, type, object, ALICE.id, visibility, received, deleted
	);
	interaction( 'l1', INTERACTIONS.LIKE, OBJECT( 5 ) );
	interaction( 'a1', INTERACTIONS.ANNOUNCE, OBJECT( 5 ), { received: T0 - 3 * day } );
	interaction( 'r1', INTERACTIONS.REPLY, OBJECT( 7 ) );
	interaction( 'r2', INTERACTIONS.REPLY, OBJECT( 7 ), { visibility: VISIBILITY.PRIVATE } );
	interaction( 'r3', INTERACTIONS.REPLY, OBJECT( 9 ), { visibility: VISIBILITY.PRIVATE } );
	interaction( 'l2', INTERACTIONS.LIKE, OBJECT( 7 ), { deleted: T0 - 50 } );
	interaction( 'l3', INTERACTIONS.LIKE, OBJECT( 8 ), { received: T0 - 60 * day } );
	insert( "INSERT INTO ap_activities ( id, body, created_at ) VALUES ( 'x', '{}', ? )", T0 );
	insert( "INSERT INTO ap_deliveries ( activity, inbox, attempts, next_at, created_at ) VALUES ( 'x', 'https://mastodon.example/inbox', 0, ?, ? )", T0 - 10, T0 );
	insert( "INSERT INTO ap_deliveries ( activity, inbox, attempts, next_at, last_error, created_at ) VALUES ( 'x', ?, 3, ?, ?, ? )", CAROL.inbox, T0 + 600, `HTTP 500: ${ CAROL.inbox } neodpovídá`, T0 );
	insert( "INSERT INTO ap_state ( key, value, updated_at ) VALUES ( 'initialized', ?, ? ), ( 'last_delivery_at', ?, ? )", String( T0 - 1000 ), T0, String( T0 - 50 ), T0 );
	insert( "INSERT INTO ap_objects ( id, version, deleted, created_at, updated_at ) VALUES ( ?, 'v', 0, ?, ? ), ( ?, 'v', 1, ?, ? )", OBJECT( 5 ), T0, T0, OBJECT( 6 ), T0, T0 );

	const { status, body } = await adminCall( handleStatsRequest, '/api/dashboard/activitypub', { env, scope: DASHBOARD_SCOPE } );
	assert.equal( status, 200 );
	assert.equal( body.actor, ACTOR );
	const stats = body.activitypub;
	assert.deepEqual( stats.followers, { total: 3, servers: 2, last7Days: 2, last30Days: 2, topServers: [ { host: 'mastodon.example', count: 2 }, { host: 'jiny.example', count: 1 } ] } );
	assert.deepEqual( stats.reactions, { likes: 2, announces: 1, replies: 1, privateReplies: 2 }, 'zrušené oblíbení se nepočítá' );
	assert.deepEqual( stats.objects, [
		{ id: OBJECT( 5 ), likes: 1, announces: 1, replies: 0 },
		{ id: OBJECT( 7 ), likes: 0, announces: 0, replies: 1 },
		{ id: OBJECT( 8 ), likes: 1, announces: 0, replies: 0 },
	], 'článek jen se soukromou odpovědí (9) chybí' );
	assert.equal( stats.days.length, STATS_DAYS );
	const today = new Date( T0 * 1000 ).toISOString().slice( 0, 10 );
	assert.deepEqual( stats.window, { since: stats.days[ 0 ].date, until: today } );
	assert.deepEqual( stats.days.at( -1 ), { date: today, follows: 1, likes: 1, announces: 0, replies: 1 } );
	assert.equal( stats.days.reduce( ( sum, item ) => sum + item.announces, 0 ), 1 );
	assert.equal( stats.days.reduce( ( sum, item ) => sum + item.likes, 0 ), 1, 'oblíbení starší než 30 dní ve dnech není' );
	assert.deepEqual( stats.delivery, {
		queued: 2, due: 1, retrying: 1, nextAt: T0 - 10,
		errors: [ { host: 'jiny.example', attempts: 3, error: 'HTTP 500: https://jiny.example/… neodpovídá' } ], // [2026-12-10] adresa bez cesty (účtu)
		initializedAt: T0 - 1000, lastSyncAt: null, lastDeliveryAt: T0 - 50, objects: 2, deletedObjects: 1,
	} );
	assert.ok( !JSON.stringify( body ).includes( '/users/' ), 'žádné adresy účtů ani osobních schránek' );
} );
