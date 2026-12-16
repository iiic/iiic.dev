/**
* [2026-12-16] Testy přihlášení z aplikací pro Mastodon (functions/_lib/mastodon*.js): čištění cizího HTML, registrace
* a přihlášení aplikace (OAuth), sledování s přijetím, domovská osa ze schránky, oblíbení, sdílení, odpovědi, oznámení,
* vlákna, hledání přes WebFinger, adresy poznámek a úklid. Databáze je skutečné schéma z migrations/ v node:sqlite
* (d1-memory.mjs; Node bez node:sqlite testy nad databází přeskočí), ostatní servery nahrazuje podvržený fetch, který ověřuje
* podpisy. Hlídá se i limit 50 dotazů D1 a 50 požadavků ven na jedno volání.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test mastodon-api.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createD1, sqlite } from './d1-memory.mjs';
import { checkRequest, importPrivateKey, signedHeaders, verifyParsed } from '../functions/_lib/http-signature.js';
import { ACTOR_VARIABLE, CONTENT_TYPE, DELIVERY_TOKEN_SECRET, PRIVATE_KEY_SECRET, PUBLIC_AUDIENCE } from '../functions/_lib/activitypub.js';
import { handleInboxRequest } from '../functions/_lib/activitypub-inbox.js';
import { handleDeliverRequest } from '../functions/_lib/activitypub-delivery.js';
import { authenticateAccessToken, handleIndieAuthRequest } from '../functions/_lib/indieauth.js';
import { USERS_VARIABLE, createContext } from '../functions/_lib/mastodon.js';
import { handleApiRequest } from '../functions/_lib/mastodon-api.js';
import { handleFollowingRequest, handleNoteRequest } from '../functions/_lib/mastodon-actions.js';
import { sanitizeHtml, textToHtml, tokensOf } from '../functions/_lib/mastodon-html.js';
import { FLOW_PARAMETER, TOKEN_KIND, TOKEN_TTL, handleOauthRequest } from '../functions/_lib/mastodon-oauth.js';
import { RETENTION_SECONDS } from '../functions/_lib/mastodon-store.js';
import { SESSION_COOKIE } from '../functions/_lib/session.js';

const SITE = 'https://web.example.cz';
const ACTOR = SITE + '/activitypub/actor.json';
const NOTES = SITE + '/api/activitypub/notes/';
const OBJECT = ( id ) => `${ SITE }/activitypub/objects/${ id }.json`;
const T0 = Math.floor( Date.now() / 1000 ) - 10; // relace (session.js) se ověřuje podle skutečného času
const USER = 'ucet-spravce';
const CALLBACK = 'https://klient.example/navrat';
const skip = sqlite ? false : 'Node bez node:sqlite';

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

const pemKeys = () => generateKeyPairSync( 'rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } } );
const site = pemKeys();
const iso = ( seconds ) => new Date( seconds * 1000 ).toISOString();

/** Vzdálený účet i s klíči */
const remoteActor = ( origin, name, extra = {} ) => {
	const keys = pemKeys();
	const id = `${ origin }/users/${ name }`;
	return { keys, document: {
		'@context': [ 'https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1' ],
		id,
		type: 'Person',
		preferredUsername: name,
		name: name[ 0 ].toUpperCase() + name.slice( 1 ),
		summary: '<p>Popis <script>alert(1)</script><a href="javascript:alert(1)">odkaz</a></p>',
		url: `${ origin }/@${ name }`,
		inbox: id + '/inbox',
		outbox: id + '/outbox',
		followers: id + '/followers',
		following: id + '/following',
		endpoints: { sharedInbox: origin + '/inbox' },
		icon: { type: 'Image', url: `${ origin }/avatars/${ name }.png` },
		published: '2024-01-02T00:00:00Z',
		publicKey: { id: id + '#main-key', owner: id, publicKeyPem: keys.publicKey },
		...extra,
	} };
};

const ALICE = remoteActor( 'https://mastodon.example', 'alice' );
const BOB = remoteActor( 'https://jiny.example', 'bob', { endpoints: undefined } );
const CIZINEC = remoteActor( 'https://treti.example', 'cizinec' );

/** Poznámka vzdáleného účtu */
const noteBy = ( { document }, number, { seconds = T0 - 100, replyTo = null, mentions = [], to = [ PUBLIC_AUDIENCE ], cc = [ document.followers ], content = `<p>Zpráva ${ number }</p>`, ...extra } = {} ) => ( {
	id: `${ document.id }/statuses/${ number }`,
	type: 'Note',
	attributedTo: document.id,
	published: iso( seconds ),
	url: `${ document.url }/${ number }`,
	inReplyTo: replyTo,
	to,
	cc: [ ...cc, ...mentions ],
	content,
	contentMap: { cs: content },
	tag: mentions.map( ( href ) => ( { type: 'Mention', href, name: href === ACTOR ? '@web@web.example.cz' : '@' + href.split( '/' ).pop() } ) ),
	...extra,
} );

const create = ( { document }, object ) => ( { '@context': 'https://www.w3.org/ns/activitystreams', id: object.id + '/activity', type: 'Create', actor: document.id, published: object.published, to: object.to, cc: object.cc, object } );

/** Ostatní servery: dokumenty podle adresy, WebFinger, schránky */
const createNetwork = () => {
	const documents = new Map( [ ALICE, BOB, CIZINEC ].map( ( { document } ) => [ document.id, document ] ) );
	const signedOnly = new Set();
	const requests = [];
	const posts = [];
	const fetchImpl = async ( url, init = {} ) => {
		const target = new URL( url );
		const headers = new Headers( init.headers );
		const method = init.method ?? 'GET';
		requests.push( `${ method } ${ url }` );
		const signed = headers.has( 'signature' ) && await ( async () => {
			const check = await checkRequest( { method, url: target, headers, body: init.body ? new TextEncoder().encode( init.body ) : null, now: Math.floor( Date.parse( headers.get( 'date' ) ) / 1000 ) } );
			return check.ok && check.parsed.keyId === ACTOR + '#main-key' && await verifyParsed( check.parsed, { method, url: target, headers }, site.publicKey );
		} )();
		if ( method === 'POST' ) {
			assert.ok( signed, `podpis ${ url }` );
			posts.push( { url: String( url ), body: JSON.parse( init.body ) } );
			return new Response( null, { status: 202 } );
		}
		if ( target.pathname === '/.well-known/webfinger' ) {
			const [ , username, host ] = /^acct:([^@]+)@(.+)$/.exec( target.searchParams.get( 'resource' ) );
			const found = [ ...documents.values() ].find( ( item ) => item.preferredUsername === username && new URL( item.id ).host === target.host );
			return found ? Response.json( { subject: `acct:${ username }@${ host }`, links: [ { rel: 'self', type: CONTENT_TYPE, href: found.id } ] } ) : new Response( '', { status: 404 } );
		}
		if ( signedOnly.has( String( url ) ) && !signed ) {
			return new Response( '', { status: 401 } );
		}
		const document = documents.get( String( url ) ) ?? documents.get( target.origin + target.pathname );
		return document ? new Response( JSON.stringify( document ), { headers: { 'Content-Type': CONTENT_TYPE } } ) : new Response( '', { status: 404 } );
	};
	return { documents, signedOnly, requests, posts, fetch: fetchImpl };
};

/** Soubory webu: profil a dva články */
const assets = () => {
	const article = ( id, seconds ) => ( {
		id: OBJECT( id ), type: 'Article', attributedTo: ACTOR, name: `Článek ${ id }`, summary: 'Perex', content: `<p>Text</p><p><a href="${ SITE }/clanek-${ id }/">${ SITE }/clanek-${ id }/</a></p>`, url: `${ SITE }/clanek-${ id }/`,
		published: iso( seconds ), to: [ PUBLIC_AUDIENCE ], cc: [ SITE + '/api/activitypub/followers' ], tag: [ { type: 'Hashtag', name: '#šílenství', href: SITE + '/tag/silenstvi/' } ],
	} );
	const files = new Map( [
		[ '/activitypub/actor.json', { id: ACTOR, type: 'Organization', preferredUsername: 'web', name: 'Web', summary: '<p>Popis webu</p>', url: SITE + '/', inbox: SITE + '/api/activitypub/inbox', publicKey: { id: ACTOR + '#main-key', owner: ACTOR, publicKeyPem: site.publicKey } } ],
		[ '/activitypub/objects/5.json', article( 5, T0 - 5000 ) ],
		[ '/activitypub/objects/7.json', article( 7, T0 - 3000 ) ],
		[ '/activitypub/delivery.json', { version: 1, actor: ACTOR, actorVersion: 'v1', objects: [ { id: OBJECT( 5 ), version: 'a' }, { id: OBJECT( 7 ), version: 'a' } ], deleted: [] } ],
	] );
	return { files, fetch: async ( url ) => {
		const { pathname } = new URL( url );
		return files.has( pathname ) ? Response.json( files.get( pathname ) ) : new Response( '', { status: 404 } );
	} };
};

/** Prostředí s přihlášenou relací správce; api() volá /api/… tokenem aplikace */
const createSite = async ( extra = {} ) => {
	const { database, d1, queries } = await createD1();
	const network = createNetwork();
	const files = assets();
	const env = { [ ACTOR_VARIABLE ]: ACTOR, [ PRIVATE_KEY_SECRET ]: site.privateKey, [ DELIVERY_TOKEN_SECRET ]: 'token-rozesilani', [ USERS_VARIABLE ]: USER, RP_NAME: 'Web', DB: d1, ASSETS: files, ...extra };
	const session = 'r'.repeat( 43 );
	for ( const id of [ USER, 'jiny-ucet' ] ) {
		database.prepare( 'INSERT INTO users ( id, display_name, created_at ) VALUES ( ?, ?, ? )' ).run( id, id, T0 );
	}
	const setSession = ( user ) => {
		database.exec( 'DELETE FROM sessions' );
		database.exec( 'PRAGMA foreign_keys = OFF' );
		database.prepare( 'INSERT INTO sessions ( token_hash, user_id, credential_id, created_at, expires_at ) VALUES ( ?, ?, ?, ?, ? )' ).run( createHash( 'sha256' ).update( session ).digest( 'base64url' ), user, 'klic', T0, T0 + 86400 );
	};
	for ( const id of [ 5, 7 ] ) {
		database.prepare( 'INSERT INTO ap_objects ( id, version, deleted, created_at, updated_at ) VALUES ( ?, ?, 0, ?, ? )' ).run( OBJECT( id ), 'a', T0, T0 );
	}
	const state = { env, network, files, database, now: T0, token: '' };

	/** Zavolá obsluhu, dokončí práci po odpovědi a ohlídá limity Cloudflare */
	state.call = async ( handler, request, params ) => {
		const pending = [];
		const before = [ queries(), network.requests.length ];
		const response = await handler( { request, env, params }, { now: state.now, fetch: network.fetch, waitUntil: ( promise ) => pending.push( promise ) } );
		await Promise.all( pending );
		assert.ok( queries() - before[ 0 ] <= 50, `${ request.url }: ${ queries() - before[ 0 ] } dotazů D1` );
		assert.ok( network.requests.length - before[ 1 ] <= 50, `${ request.url }: ${ network.requests.length - before[ 1 ] } požadavků` );
		return response;
	};
	state.setSession = setSession;
	state.cookie = `${ SESSION_COOKIE }=${ session }`;
	state.raw = ( method, path, { body = null, headers = {} } = {} ) => state.call( handleApiRequest, new Request( `${ SITE }/api/${ path }`, { method, headers: { ...state.token ? { Authorization: 'Bearer ' + state.token } : {}, ...headers }, body } ) );
	state.api = async ( method, path, fields = null, status = 200 ) => {
		const response = await state.raw( method, path, fields ? { body: JSON.stringify( fields ), headers: { 'Content-Type': 'application/json' } } : {} );
		const data = await response.json();
		assert.equal( response.status, status, `${ method } ${ path }: ${ JSON.stringify( data ) }` );
		return data;
	};
	state.oauth = ( method, route, { query = '', body = null, headers = {} } = {} ) => state.call( handleOauthRequest, new Request( `${ SITE }/oauth/${ route }${ query }`, { method, body, headers } ), { route: [ route ] } );
	state.consent = async ( action, query, { origin = SITE, cookie = state.cookie } = {} ) => {
		const response = await state.oauth( 'POST', 'consent', { body: JSON.stringify( { action, query } ), headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie } } );
		return { status: response.status, data: await response.json() };
	};

	/** Aktivita vzdáleného účtu do schránky webu */
	state.receive = async ( sender, activity ) => {
		const body = JSON.stringify( activity );
		const url = SITE + '/api/activitypub/inbox';
		const headers = await signedHeaders( { method: 'POST', url, body, keyId: sender.document.publicKey.id, privateKey: await importPrivateKey( sender.keys.privateKey ), now: new Date( state.now * 1000 ), contentType: CONTENT_TYPE } );
		const response = await state.call( handleInboxRequest, new Request( url, { method: 'POST', headers, body } ) );
		assert.equal( response.status, 202, await response.text() );
	};
	state.rows = ( sql, ...values ) => database.prepare( sql ).all( ...values ).map( ( row ) => ( { ...row } ) );

	/** Celé přihlášení aplikace; vrací token a nastaví ho */
	state.login = async ( scopes = 'read write follow push' ) => {
		setSession( USER );
		const app = await state.api( 'POST', 'v1/apps', { client_name: 'Klient', redirect_uris: CALLBACK, scopes, website: 'https://klient.example' } );
		const query = '?' + new URLSearchParams( { response_type: 'code', client_id: app.client_id, redirect_uri: CALLBACK, scope: scopes } );
		const { data } = await state.consent( 'approve', query );
		const response = await state.oauth( 'POST', 'token', { body: new URLSearchParams( { grant_type: 'authorization_code', code: new URL( data.redirect ).searchParams.get( 'code' ), client_id: app.client_id, client_secret: app.client_secret, redirect_uri: CALLBACK } ) } );
		state.token = ( await response.json() ).access_token;
		assert.match( state.token, /^[\w-]{43}$/ );
		return app;
	};

	/** Sledování s přijetím */
	state.follow = async ( remote ) => {
		const { accounts: [ account ] } = await state.api( 'GET', `v2/search?type=accounts&resolve=true&q=${ encodeURIComponent( `@${ remote.document.preferredUsername }@${ new URL( remote.document.id ).host }` ) }` );
		await state.api( 'POST', `v1/accounts/${ account.id }/follow` );
		const activity = network.posts.at( -1 ).body;
		await state.receive( remote, { id: remote.document.id + '#accept', type: 'Accept', actor: remote.document.id, object: { id: activity.id, type: 'Follow', actor: ACTOR, object: remote.document.id } } );
		return account;
	};
	return state;
};

const home = async ( state, query = '' ) => ( await state.api( 'GET', 'v1/timelines/home' + query ) ).filter( ( status ) => status.account.acct !== 'web' || status.reblog || !status.uri.includes( '/objects/' ) );

// -----------------------------------------------------------------------------------------------------------------------------
// HTML

test( 'cizí HTML: projdou jen povolené značky a atributy', () => {
	for ( const [ input, expected ] of [
		[ '<p onclick="x()">Ahoj <b>světe</b></p>', '<p>Ahoj <b>světe</b></p>' ],
		[ '<script>alert(1)</script><p>a</p><style>p{}</style>', '<p>a</p>' ],
		[ '<a href="javascript:alert(1)">x</a><a href="&#106;avascript:alert(1)">y</a><a href=" java\nscript:alert(1)">z</a>', 'xyz' ],
		[ '<a href="https://a.example/?b=1&amp;c=2" class="mention evil" onmouseover=x>@a</a>', '<a href="https://a.example/?b=1&amp;c=2" rel="nofollow noopener noreferrer" target="_blank" class="mention">@a</a>' ],
		[ '<a href="https://a.example/&quot; onclick=&quot;x">@a</a>', '<a href="https://a.example/%22%20onclick=%22x" rel="nofollow noopener noreferrer" target="_blank">@a</a>' ],
		[ '<img src=x onerror=alert(1)>text', 'text' ],
		[ '<h2>Nadpis</h2>', '<p><strong>Nadpis</strong></p>' ],
		[ '<p><b>neuzavřené', '<p><b>neuzavřené</b></p>' ],
		[ '</p><p>a</b></p>', '<p>a</p>' ],
		[ 'a < b > c', 'a &lt; b &gt; c' ],
		[ '<svg><a href="https://x.example">x</a></svg>po', 'po' ],
		[ '<p title="<img src=x onerror=alert(1)>">a</p>', '<p>a</p>' ],
		[ '<!-- <p>x</p> -->b<br/>c', 'b<br>c' ],
		[ '<p>konec <a href="https://a.example', '<p>konec </p>' ],
	] ) {
		assert.equal( sanitizeHtml( input ), expected, input );
	}
	assert.equal( sanitizeHtml( null ), '' );
	const started = performance.now();
	sanitizeHtml( '<a href="'.repeat( 8000 ) );
	sanitizeHtml( '<script>'.repeat( 8000 ) );
	sanitizeHtml( '<!--'.repeat( 16000 ) );
	sanitizeHtml( '<b>'.repeat( 20000 ) );
	assert.ok( performance.now() - started < 1000, 'zlý vstup nesmí trvat dlouho' );
} );

test( 'text poznámky → HTML: odstavce, odkazy, zmínky, štítky', () => {
	assert.deepEqual( tokensOf( 'Ahoj @Alice@Mastodon.example a @bob, #Test #test #123 https://a.example/@x#y e-mail a@b.cz' ), { mentions: [ 'alice@mastodon.example', 'bob' ], tags: [ 'Test' ] } );
	const html = textToHtml( 'První <b>\nřádek\n\n@alice@mastodon.example (https://cs.wikipedia.org/wiki/Test_(a)). #Štítek @nikdo@x.example', new Map( [ [ 'alice@mastodon.example', { username: 'alice', url: 'https://mastodon.example/@alice' } ] ] ), ( tag ) => 'https://web.example.cz/#' + encodeURIComponent( tag ) );
	assert.equal( html, '<p>První &lt;b&gt;<br>řádek</p><p><span class="h-card" translate="no"><a href="https://mastodon.example/@alice" class="u-url mention">@<span>alice</span></a></span> '
		+ '(<a href="https://cs.wikipedia.org/wiki/Test_(a)" rel="nofollow noopener noreferrer" target="_blank" translate="no"><span class="invisible">https://</span><span>cs.wikipedia.org/wiki/Test_(a)</span><span class="invisible"></span></a>). '
		+ '<a href="https://web.example.cz/#%C5%A0t%C3%ADtek" class="mention hashtag" rel="tag">#<span>Štítek</span></a> @nikdo@x.example</p>' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Přihlášení aplikace

test( 'vypnuté aplikace: všechny trasy 404 a schránka příspěvky neukládá', { skip }, async () => {
	const state = await createSite( { [ USERS_VARIABLE ]: '' } );
	assert.equal( ( await state.raw( 'GET', 'v2/instance' ) ).status, 404 );
	assert.equal( ( await state.oauth( 'GET', 'authorize' ) ).status, 404 );
	assert.equal( ( await state.call( handleNoteRequest, new Request( NOTES + '1' ), { id: '1' } ) ).status, 404 );
	assert.equal( ( await state.call( handleFollowingRequest, new Request( SITE + '/api/activitypub/following' ) ) ).status, 404 );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1, { mentions: [ ACTOR ] } ) ) );
	assert.equal( state.rows( 'SELECT * FROM ap_posts' ).length, 0 );
} );

test( 'stahování: globální fetch se nevolá jako metoda objektu (workerd by skončil chybou Illegal invocation)', async () => {
	const original = globalThis.fetch;
	try {
		globalThis.fetch = async function ( url ) {
			assert.ok( this === undefined || this === globalThis, 'fetch s cizím this' );
			return new Response( url );
		};
		const context = createContext( { env: { [ ACTOR_VARIABLE ]: ACTOR, [ USERS_VARIABLE ]: USER } } );
		assert.equal( await ( await context.fetch( 'https://mastodon.example/' ) ).text(), 'https://mastodon.example/' );
	} finally {
		globalThis.fetch = original;
	}
} );

test( 'údaje o serveru, CORS a jiná adresa webu', { skip }, async () => {
	const state = await createSite();
	const v2 = await state.api( 'GET', 'v2/instance' );
	assert.equal( v2.domain, 'web.example.cz' );
	assert.deepEqual( v2.configuration.urls, {} );
	const v1 = await state.api( 'GET', 'v1/instance' );
	assert.equal( v1.uri, 'web.example.cz' );
	assert.match( v1.version, /^4\.2\.0/ );
	const preflight = await state.raw( 'OPTIONS', 'v1/statuses' );
	assert.equal( preflight.status, 204 );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Headers' ), /Authorization/ );
	const other = await state.call( handleApiRequest, new Request( 'https://web.pages.dev/api/v2/instance' ) );
	assert.equal( other.status, 403 );
	await state.api( 'GET', 'v1/timelines/home', null, 401 );
	await state.api( 'GET', 'v1/nic', null, 404 );
	const blank = await state.raw( 'GET', 'v1/blank.png' );
	assert.equal( blank.headers.get( 'Content-Type' ), 'image/png' );
} );

test( 'přihlášení aplikace: registrace, stránka povolení, token, odvolání', { skip }, async () => {
	const state = await createSite();
	const form = await state.raw( 'POST', 'v1/apps', { body: new URLSearchParams( { client_name: 'Klient', redirect_uris: CALLBACK + '\nurn:ietf:wg:oauth:2.0:oob', scopes: 'read write follow push' } ) } );
	const app = await form.json();
	assert.equal( app.redirect_uri, CALLBACK );
	const again = await state.api( 'POST', 'v1/apps', { client_name: 'Klient', redirect_uris: [ CALLBACK ], scopes: 'read write follow push' } );
	assert.notEqual( again.client_secret, app.client_secret, 'stejná aplikace podruhé má jiné údaje' );
	await state.api( 'POST', 'v1/apps', { client_name: 'X', redirect_uris: 'javascript:alert(1)' }, 422 );
	await state.api( 'POST', 'v1/apps', { client_name: 'X', redirect_uris: 'urn:ietf:wg:oauth:2.0:oob' }, 422 );

	const request = { response_type: 'code', client_id: app.client_id, redirect_uri: CALLBACK, scope: 'read write follow push', state: 's1' };
	const query = '?' + new URLSearchParams( request );
	const authorize = await state.oauth( 'GET', 'authorize', { query } );
	assert.equal( authorize.status, 302 );
	const page = new URL( authorize.headers.get( 'Location' ) );
	assert.equal( page.pathname, '/povoleni-aplikace/' );
	assert.equal( page.searchParams.get( FLOW_PARAMETER ), 'mastodon' );

	// stránka povolení
	assert.equal( ( await state.consent( 'check', query, { origin: 'https://utok.example' } ) ).status, 403 );
	assert.deepEqual( ( await state.consent( 'check', query ) ).data.user, null );
	assert.equal( ( await state.consent( 'approve', query ) ).status, 401 );
	state.setSession( 'jiny-ucet' );
	assert.equal( ( await state.consent( 'check', query ) ).data.author, false );
	assert.equal( ( await state.consent( 'approve', query ) ).status, 403 );
	state.setSession( USER );
	const check = ( await state.consent( 'check', page.search ) ).data;
	assert.deepEqual( [ check.author, check.client.name, check.request.redirectHost, check.request.scopes.grantable, check.request.scopes.unsupported ], [ true, 'Klient', 'klient.example', [ 'read', 'write', 'follow' ], [ 'push' ] ] );
	for ( const change of [ { client_id: app.client_id.slice( 0, -1 ) + ( app.client_id.endsWith( 'A' ) ? 'B' : 'A' ) }, { redirect_uri: 'https://utok.example/' }, { response_type: 'token' }, { scope: 'read admin:write' }, { code_challenge: 'x', code_challenge_method: 'plain' } ] ) {
		assert.notEqual( ( await state.consent( 'approve', '?' + new URLSearchParams( { ...request, ...change } ) ) ).status, 200, JSON.stringify( change ) );
	}
	const denied = new URL( ( await state.consent( 'deny', query ) ).data.redirect );
	assert.deepEqual( [ denied.searchParams.get( 'error' ), denied.searchParams.get( 'state' ) ], [ 'access_denied', 's1' ] );

	// výměna kódu
	const code = async ( extra = {} ) => new URL( ( await state.consent( 'approve', '?' + new URLSearchParams( { ...request, ...extra } ) ) ).data.redirect ).searchParams.get( 'code' );
	const exchange = async ( fields ) => {
		const response = await state.oauth( 'POST', 'token', { body: JSON.stringify( { grant_type: 'authorization_code', client_id: app.client_id, redirect_uri: CALLBACK, ...fields } ), headers: { 'Content-Type': 'application/json' } } );
		return { status: response.status, data: await response.json() };
	};
	assert.equal( ( await exchange( { code: await code(), client_secret: again.client_secret } ) ).data.error, 'invalid_client' );
	assert.equal( ( await exchange( { code: await code() } ) ).data.error, 'invalid_client', 'bez client_secret i PKCE' );
	assert.equal( ( await exchange( { code: await code(), client_id: again.client_id, client_secret: again.client_secret } ) ).data.error, 'invalid_grant', 'kód jiné aplikace' );
	assert.equal( ( await exchange( { code: await code(), client_secret: app.client_secret, redirect_uri: 'https://utok.example/' } ) ).data.error, 'invalid_grant', 'jiná adresa pro návrat' );
	const verifier = 'v'.repeat( 50 );
	const pkce = { code_challenge: createHash( 'sha256' ).update( verifier ).digest( 'base64url' ), code_challenge_method: 'S256' };
	assert.equal( ( await exchange( { code: await code( pkce ), client_secret: app.client_secret } ) ).data.error, 'invalid_grant', 'PKCE bez code_verifier' );
	assert.equal( ( await exchange( { code: await code( pkce ), code_verifier: verifier } ) ).status, 200 );
	const used = await code();
	const token = ( await exchange( { code: used, client_secret: app.client_secret } ) ).data;
	assert.deepEqual( [ token.token_type, token.scope ], [ 'Bearer', 'read write follow' ] );
	assert.equal( ( await exchange( { code: used, client_secret: app.client_secret } ) ).data.error, 'invalid_grant', 'kód podruhé' );

	// token
	state.token = token.access_token;
	const own = await state.api( 'GET', 'v1/accounts/verify_credentials' );
	assert.deepEqual( [ own.acct, own.username, own.display_name, own.source.privacy ], [ 'web', 'web', 'Web', 'public' ] );
	assert.equal( ( await state.api( 'GET', 'v1/apps/verify_credentials' ) ).name, 'Klient' );
	assert.equal( await authenticateAccessToken( state.env.DB, { authors: new Set( [ USER ] ) }, token.access_token, T0 ), null, 'k Micropubu token neplatí' );
	assert.equal( state.rows( 'SELECT expires_at FROM indieauth_tokens WHERE kind = ?', TOKEN_KIND )[ 0 ].expires_at, T0 + TOKEN_TTL );

	// přehled povolených aplikací funguje i bez Micropubu
	const grants = ( body ) => state.call( handleIndieAuthRequest, new Request( SITE + '/api/indieauth/grants', { method: 'POST', body: JSON.stringify( body ), headers: { 'Content-Type': 'application/json', Origin: SITE, Cookie: state.cookie } } ), { route: [ 'grants' ] } );
	const list = await ( await grants( { action: 'list' } ) ).json();
	assert.equal( list.author, true );
	assert.deepEqual( list.grants.map( ( grant ) => [ grant.clientName, grant.scopes ] ), [ [ 'Klient', [ 'read', 'write', 'follow' ] ], [ 'Klient', [ 'read', 'write', 'follow' ] ] ] );
	assert.equal( ( await state.oauth( 'POST', 'revoke', { body: new URLSearchParams( { token: token.access_token } ) } ) ).status, 200 );
	assert.deepEqual( await state.api( 'GET', 'v1/accounts/verify_credentials', null, 401 ), { error: 'The access token is invalid' } );
} );

test( 'oprávnění tokenu a odebraný účet', { skip }, async () => {
	const state = await createSite();
	await state.login( 'read:accounts read:statuses' );
	await state.api( 'GET', 'v1/accounts/verify_credentials' );
	await state.api( 'GET', 'v1/timelines/home' );
	await state.api( 'GET', 'v1/notifications', null, 403 );
	await state.api( 'POST', 'v1/statuses', { status: 'x' }, 403 );
	state.env[ USERS_VARIABLE ] = 'jiny-ucet';
	await state.api( 'GET', 'v1/accounts/verify_credentials', null, 401 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Sledování a časová osa

test( 'sledování: hledání účtu, Follow, přijetí, poslední příspěvky a nové ze schránky', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const { network } = state;
	network.documents.set( ALICE.document.outbox, { id: ALICE.document.outbox, type: 'OrderedCollection', totalItems: 321, first: ALICE.document.outbox + '?page=true' } );
	network.documents.set( ALICE.document.outbox + '?page=true', { id: ALICE.document.outbox + '?page=true', type: 'OrderedCollectionPage', orderedItems: [
		create( ALICE, noteBy( ALICE, 10, { seconds: T0 - 900 } ) ),
		create( ALICE, noteBy( ALICE, 11, { seconds: T0 - 800, replyTo: 'https://treti.example/users/x/statuses/1', mentions: [ 'https://treti.example/users/x' ] } ) ),
		create( BOB, noteBy( BOB, 12 ) ), // cizí autor v outboxu se nebere
		{ type: 'Announce', id: ALICE.document.id + '/a', actor: ALICE.document.id, object: 'https://jiny.example/1' },
	] } );
	network.documents.set( ALICE.document.followers, { id: ALICE.document.followers, type: 'OrderedCollection', totalItems: 55 } );
	network.signedOnly.add( ALICE.document.outbox + '?page=true' );

	const { accounts: [ found ] } = await state.api( 'GET', 'v2/search?q=@alice@mastodon.example&resolve=true' );
	assert.deepEqual( [ found.acct, found.display_name, found.note ], [ 'alice@mastodon.example', 'Alice', '<p>Popis odkaz</p>' ] );
	const relationship = await state.api( 'POST', `v1/accounts/${ found.id }/follow`, { reblogs: true } );
	assert.deepEqual( [ relationship.following, relationship.requested ], [ false, true ] );
	const { url, body: activity } = network.posts[ 0 ];
	assert.equal( url, ALICE.document.inbox );
	assert.deepEqual( [ activity.type, activity.actor, activity.object ], [ 'Follow', ACTOR, ALICE.document.id ] );

	// přijetí od někoho jiného neplatí
	await state.receive( BOB, { id: BOB.document.id + '#a', type: 'Accept', actor: BOB.document.id, object: activity } );
	assert.equal( state.rows( 'SELECT state FROM ap_following' )[ 0 ].state, 'requested' );
	await state.receive( ALICE, { id: ALICE.document.id + '#a', type: 'Accept', actor: ALICE.document.id, object: activity.id } );
	assert.equal( ( await state.api( 'GET', `v1/accounts/relationships?id[]=${ found.id }` ) )[ 0 ].following, true );
	assert.deepEqual( ( await home( state ) ).map( ( status ) => status.content ), [ '<p>Zpráva 10</p>' ], 'odpověď cizímu do domovské osy nepatří' );
	const following = await ( await state.call( handleFollowingRequest, new Request( SITE + '/api/activitypub/following' ) ) ).json();
	assert.equal( following.totalItems, 1 );

	// profil s počty
	const profile = await state.api( 'GET', `v1/accounts/${ found.id }` );
	assert.deepEqual( [ profile.followers_count, profile.statuses_count, profile.created_at ], [ 55, 321, '2024-01-02T00:00:00.000Z' ] );
	assert.deepEqual( ( await state.api( 'GET', `v1/accounts/${ found.id }/statuses` ) ).map( ( status ) => status.url.split( '/' ).pop() ), [ '11', '10' ] );
	assert.equal( ( await state.api( 'GET', `v1/accounts/${ found.id }/statuses?exclude_replies=true` ) ).length, 1 );

	// nové příspěvky ze schránky
	state.now = T0 + 100;
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 20, { seconds: T0 + 50, content: '<p>Nová<img src=x onerror=alert(1)></p>', attachment: [ { type: 'Document', mediaType: 'image/jpeg', url: 'https://mastodon.example/o.jpg', name: 'Popis', width: 800, height: 600, blurhash: 'UBL_:rOpGG-oBUNG,qRj2so|=eE1w^n4S5NH' } ], summary: 'Varování', sensitive: true } ) ) );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 21, { seconds: T0 + 60, replyTo: ALICE.document.id + '/statuses/20' } ) ) ); // vlákno
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 22, { seconds: T0 + 61, replyTo: 'https://treti.example/1', mentions: [ 'https://treti.example/users/x' ] } ) ) );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 23, { seconds: T0 + 62, to: [ ALICE.document.followers ], cc: [] } ) ) ); // jen pro sledující
	await state.receive( CIZINEC, create( CIZINEC, noteBy( CIZINEC, 1 ) ) ); // nesledovaný
	await state.receive( CIZINEC, create( CIZINEC, { ...noteBy( ALICE, 99 ), id: 'https://treti.example/x' } ) ); // cizí autor
	const timeline = await home( state );
	assert.deepEqual( timeline.map( ( status ) => status.url.split( '/' ).pop() ), [ '23', '21', '20', '10' ] );
	assert.deepEqual( timeline.map( ( status ) => status.visibility ), [ 'private', 'public', 'public', 'public' ] );
	const [ , thread, photo ] = timeline;
	assert.equal( thread.in_reply_to_id, photo.id );
	assert.equal( thread.in_reply_to_account_id, found.id );
	assert.deepEqual( [ photo.content, photo.spoiler_text, photo.sensitive, photo.replies_count ], [ '<p>Nová</p>', 'Varování', true, 1 ] );
	assert.deepEqual( [ photo.media_attachments[ 0 ].type, photo.media_attachments[ 0 ].description, photo.media_attachments[ 0 ].meta.original.width ], [ 'image', 'Popis', 800 ] );

	// stránkování
	const first = await state.raw( 'GET', 'v1/timelines/home?limit=2' );
	assert.deepEqual( ( await first.json() ).map( ( status ) => status.id ), timeline.slice( 0, 2 ).map( ( status ) => status.id ) );
	const next = /<([^>]+)>; rel="next"/.exec( first.headers.get( 'Link' ) )[ 1 ];
	assert.deepEqual( ( await home( state, new URL( next ).search ) ).map( ( status ) => status.id ), [ timeline[ 2 ].id, timeline[ 3 ].id ] );
	assert.deepEqual( ( await home( state, `?limit=1&min_id=${ timeline[ 2 ].id }` ) ).map( ( status ) => status.id ), [ timeline[ 1 ].id ] );
	assert.deepEqual( ( await home( state, `?since_id=${ timeline[ 1 ].id }` ) ).map( ( status ) => status.id ), [ timeline[ 0 ].id ] );

	// úprava a smazání
	await state.receive( ALICE, { id: ALICE.document.id + '#u', type: 'Update', actor: ALICE.document.id, object: { ...noteBy( ALICE, 23, { seconds: T0 + 62 } ), content: '<p>Opravená</p>', updated: iso( T0 + 90 ) } } );
	const [ edited ] = await home( state );
	assert.deepEqual( [ edited.content, edited.edited_at ], [ '<p>Opravená</p>', iso( T0 + 90 ) ] );
	await state.receive( BOB, { id: BOB.document.id + '#d', type: 'Delete', actor: BOB.document.id, object: edited.uri } );
	assert.equal( ( await home( state ) ).length, 4, 'cizí účet příspěvek smazat nemůže' );
	await state.receive( ALICE, { id: ALICE.document.id + '#d', type: 'Delete', actor: ALICE.document.id, object: { id: edited.uri, type: 'Tombstone' } } );
	assert.equal( ( await home( state ) ).length, 3 );

	// konec sledování
	await state.api( 'POST', `v1/accounts/${ found.id }/unfollow` );
	const undo = network.posts.at( -1 ).body;
	assert.deepEqual( [ undo.type, undo.object.type, undo.object.id ], [ 'Undo', 'Follow', activity.id ] );
	assert.deepEqual( await home( state ), [] );
} );

test( 'sdílení sledovaného účtu: sdílený příspěvek se stáhne z jeho serveru', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const original = noteBy( BOB, 5, { seconds: T0 - 5000, likes: { totalItems: 7 }, shares: { totalItems: 3 } } );
	state.network.documents.set( original.id, original );
	const announce = ( id, object, extra = {} ) => ( { id: `${ ALICE.document.id }/${ id }`, type: 'Announce', actor: ALICE.document.id, published: iso( T0 - 10 ), to: [ PUBLIC_AUDIENCE ], object, ...extra } );
	await state.receive( ALICE, announce( 1, original.id ) );
	await state.receive( ALICE, announce( 2, { type: 'Create', object: { ...original, content: 'podvržený obsah' } } ) ); // Lemmy
	await state.receive( ALICE, announce( 3, { id: 'https://jiny.example/like/1', type: 'Like', object: original.id } ) );
	await state.receive( ALICE, announce( 4, 'https://jiny.example/neexistuje' ) );
	await state.receive( CIZINEC, { ...announce( 1, original.id ), id: CIZINEC.document.id + '/1', actor: CIZINEC.document.id } );
	const timeline = await home( state );
	assert.equal( timeline.length, 1, 'stejný příspěvek jen jednou, nedostupný vůbec' );
	assert.deepEqual( [ timeline[ 0 ].account.acct, timeline[ 0 ].reblog.account.acct, timeline[ 0 ].reblog.account.display_name, timeline[ 0 ].reblog.content ], [ 'alice@mastodon.example', 'bob@jiny.example', 'Bob', '<p>Zpráva 5</p>' ] );
	assert.deepEqual( [ timeline[ 0 ].reblog.favourites_count, timeline[ 0 ].reblog.reblogs_count ], [ 7, 3 ] );

	// nedostupný se zkouší nejvýš třikrát
	await home( state );
	await home( state );
	const before = state.network.requests.length;
	await home( state );
	assert.equal( state.network.requests.length, before );

	await state.receive( ALICE, { id: ALICE.document.id + '#undo', type: 'Undo', actor: ALICE.document.id, object: announce( 2, original.id ) } );
	assert.deepEqual( await home( state ), [], 'zrušené sdílení zmizí' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Vlastní akce

test( 'oblíbení, sdílení a záložka cizího příspěvku', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const note = noteBy( ALICE, 1 );
	await state.receive( ALICE, create( ALICE, note ) );
	state.database.prepare( 'INSERT INTO ap_followers ( actor, inbox, shared_inbox, follow_id, handle, created_at ) VALUES ( ?, ?, ?, ?, ?, ? )' ).run( CIZINEC.document.id, CIZINEC.document.inbox, CIZINEC.document.endpoints.sharedInbox, 'f', '@cizinec@treti.example', T0 );
	const [ status ] = await home( state );
	state.network.posts.length = 0;

	const liked = await state.api( 'POST', `v1/statuses/${ status.id }/favourite` );
	assert.deepEqual( [ liked.favourited, liked.favourites_count ], [ true, 1 ] );
	await state.api( 'POST', `v1/statuses/${ status.id }/favourite` );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.type, post.body.object ] ), [ [ ALICE.document.inbox, 'Like', note.id ] ], 'podruhé se nic neposílá' );
	assert.deepEqual( ( await state.api( 'GET', 'v1/favourites' ) ).map( ( item ) => item.id ), [ status.id ] );
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ status.id }/unfavourite` ) ).favourites_count, 0 );
	assert.deepEqual( [ state.network.posts[ 1 ].body.type, state.network.posts[ 1 ].body.object.id ], [ 'Undo', state.network.posts[ 0 ].body.id ] );

	state.network.posts.length = 0;
	const boosted = await state.api( 'POST', `v1/statuses/${ status.id }/reblog` );
	assert.deepEqual( [ boosted.reblog.id, boosted.reblog.reblogged, boosted.reblog.reblogs_count, boosted.account.acct ], [ status.id, true, 1, 'web' ] );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.type ] ).sort(), [ [ ALICE.document.inbox, 'Announce' ], [ CIZINEC.document.endpoints.sharedInbox, 'Announce' ] ] );
	const announce = state.network.posts[ 0 ].body;
	assert.ok( announce.id.startsWith( NOTES ) );
	const published = await state.call( handleNoteRequest, new Request( announce.id, { headers: { Accept: CONTENT_TYPE } } ), { id: announce.id.split( '/' ).pop() } );
	assert.deepEqual( await published.json(), announce, 'na adrese sdílení je stejná aktivita' );
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ boosted.id }/unreblog` ) ).reblogs_count, 0 );
	assert.equal( state.network.posts.at( -1 ).body.type, 'Undo' );

	assert.equal( ( await state.api( 'POST', `v1/statuses/${ status.id }/bookmark` ) ).bookmarked, true );
	assert.equal( ( await state.api( 'GET', 'v1/bookmarks' ) ).length, 1 );
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ status.id }/unbookmark` ) ).bookmarked, false );

	const hidden = noteBy( ALICE, 2, { to: [ ALICE.document.followers ], cc: [] } );
	await state.receive( ALICE, create( ALICE, hidden ) );
	const secret = ( await home( state ) ).find( ( item ) => item.uri === hidden.id );
	await state.api( 'POST', `v1/statuses/${ secret.id }/reblog`, null, 422 );
} );

test( 'poznámka, odpověď a soukromá zpráva: adresáti, obsah, adresa poznámky, smazání', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	await state.receive( CIZINEC, { id: CIZINEC.document.id + '#f', type: 'Follow', actor: CIZINEC.document.id, object: ACTOR } );
	const note = noteBy( ALICE, 1 );
	await state.receive( ALICE, create( ALICE, note ) );
	const [ status ] = await home( state );
	state.network.posts.length = 0;

	const key = { 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': 'k1' };
	const send = async () => ( await state.raw( 'POST', 'v1/statuses', { headers: key, body: new URLSearchParams( { status: '@alice@mastodon.example díky & #Test\nhttps://web.example.cz/', in_reply_to_id: status.id, language: 'cs', visibility: 'unlisted' } ) } ) ).json();
	const reply = await send();
	assert.equal( ( await send() ).id, reply.id, 'stejný Idempotency-Key = jeden příspěvek' );
	assert.deepEqual( [ reply.in_reply_to_id, reply.visibility, reply.mentions[ 0 ].acct, reply.tags[ 0 ].name, reply.account.acct ], [ status.id, 'unlisted', 'alice@mastodon.example', 'Test', 'web' ] );
	assert.deepEqual( state.network.posts.map( ( post ) => post.url ).sort(), [ ALICE.document.endpoints.sharedInbox, CIZINEC.document.endpoints.sharedInbox ] );
	const activity = state.network.posts[ 0 ].body;
	assert.deepEqual( [ activity.type, activity.object.type, activity.object.inReplyTo, activity.object.to, activity.object.cc, activity.object.contentMap.cs ], [ 'Create', 'Note', note.id, [ SITE + '/api/activitypub/followers' ], [ PUBLIC_AUDIENCE, ALICE.document.id ], activity.object.content ] );
	assert.deepEqual( activity.object.tag[ 0 ], { type: 'Mention', href: ALICE.document.id, name: '@alice@mastodon.example' } );
	assert.match( activity.object.content, /^<p><span class="h-card"[^]*díky &amp; <a/ );

	// adresa poznámky
	const read = ( accept, id = reply.id ) => state.call( handleNoteRequest, new Request( NOTES + id, { headers: { Accept: accept } } ), { id } );
	const document = await ( await read( 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' ) ).json();
	const { '@context': context, ...object } = document;
	assert.deepEqual( object, activity.object );
	const page = await read( 'text/html' );
	assert.match( page.headers.get( 'Content-Security-Policy' ), /default-src 'none'/ );
	assert.match( await page.text(), /<title>Web: @alice díky &amp; #Test/ );

	// vlákno a vlastní příspěvek v domovské ose
	const thread = await state.api( 'GET', `v1/statuses/${ status.id }/context` );
	assert.deepEqual( thread.descendants.map( ( item ) => item.id ), [ reply.id ] );
	assert.ok( ( await home( state ) ).some( ( item ) => item.id === reply.id ) );
	assert.equal( ( await state.api( 'GET', `v1/statuses/${ reply.id }/source` ) ).text, '@alice@mastodon.example díky & #Test\nhttps://web.example.cz/' );

	// soukromá zpráva
	state.network.posts.length = 0;
	await state.api( 'POST', 'v1/statuses', { status: 'bez příjemce', visibility: 'direct' }, 422 );
	const direct = await state.api( 'POST', 'v1/statuses', { status: 'Ahoj @bob@jiny.example', visibility: 'direct' } );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.object.to, post.body.object.cc ] ), [ [ BOB.document.inbox, [ BOB.document.id ], [] ] ] );
	assert.equal( ( await read( CONTENT_TYPE, direct.id ) ).status, 404, 'soukromá zpráva na adrese není' );
	assert.ok( !( await home( state ) ).some( ( item ) => item.id === direct.id ) );

	// chyby
	await state.api( 'POST', 'v1/statuses', { status: '  ' }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'a'.repeat( 5001 ) }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'a', media_ids: [ '1' ] }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'a', poll: { options: [ 'a', 'b' ], expires_in: 300 } }, 422 );
	await state.api( 'POST', 'v2/media', null, 422 );
	await state.api( 'PUT', `v1/statuses/${ reply.id }`, { status: 'b' }, 422 );
	await state.api( 'DELETE', `v1/statuses/${ status.id }`, null, 422 );

	// smazání
	state.network.posts.length = 0;
	assert.match( ( await state.api( 'DELETE', `v1/statuses/${ reply.id }` ) ).text, /^@alice/ );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.type, post.body.object.type ] ).sort(), [ [ ALICE.document.endpoints.sharedInbox, 'Delete', 'Tombstone' ], [ CIZINEC.document.endpoints.sharedInbox, 'Delete', 'Tombstone' ] ] );
	const gone = await read( CONTENT_TYPE );
	assert.equal( gone.status, 410 );
	assert.equal( ( await gone.json() ).type, 'Tombstone' );
	await state.api( 'GET', `v1/statuses/${ reply.id }`, null, 404 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení a články webu

test( 'oznámení: zmínka, oblíbení, sdílení, sledující', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const own = await state.api( 'POST', 'v1/statuses', { status: 'Ahoj světe' } );
	await state.receive( ALICE, { id: ALICE.document.id + '#f', type: 'Follow', actor: ALICE.document.id, object: ACTOR } );
	const like = { id: ALICE.document.id + '#likes/1', type: 'Like', actor: ALICE.document.id, object: own.uri };
	await state.receive( ALICE, like );
	await state.receive( ALICE, like );
	await state.receive( BOB, { id: BOB.document.id + '/a1', type: 'Announce', actor: BOB.document.id, to: [ PUBLIC_AUDIENCE ], object: own.uri } );
	await state.receive( CIZINEC, create( CIZINEC, noteBy( CIZINEC, 1, { replyTo: own.uri, mentions: [ ACTOR ] } ) ) );
	await state.receive( CIZINEC, create( CIZINEC, noteBy( CIZINEC, 2, { to: [ ACTOR ], cc: [], mentions: [ ACTOR ] } ) ) );

	const list = await state.api( 'GET', 'v1/notifications' );
	assert.deepEqual( list.map( ( item ) => [ item.type, item.account.acct, item.status?.visibility ] ), [
		[ 'mention', 'cizinec@treti.example', 'direct' ],
		[ 'mention', 'cizinec@treti.example', 'public' ],
		[ 'reblog', 'bob@jiny.example', 'public' ],
		[ 'favourite', 'alice@mastodon.example', 'public' ],
		[ 'follow', 'alice@mastodon.example', undefined ],
	] );
	assert.equal( list[ 4 ].account.display_name, 'Alice' );
	assert.deepEqual( ( await state.api( 'GET', 'v1/notifications?types[]=favourite&types[]=follow' ) ).length, 2 );
	assert.deepEqual( ( await state.api( 'GET', 'v1/notifications?exclude_types[]=mention' ) ).length, 3 );
	const status = await state.api( 'GET', `v1/statuses/${ own.id }` );
	assert.deepEqual( [ status.favourites_count, status.reblogs_count, status.replies_count ], [ 1, 1, 1 ] );
	assert.deepEqual( ( await state.api( 'GET', `v1/statuses/${ own.id }/favourited_by` ) ).map( ( account ) => account.acct ), [ 'alice@mastodon.example' ] );
	assert.deepEqual( await home( state ).then( ( items ) => items.map( ( item ) => item.id ) ), [ own.id ], 'cizí zmínky do domovské osy nepatří' );

	// přečtené a smazané
	assert.equal( ( await state.api( 'GET', 'v1/notifications/unread_count' ) ).count, 5 );
	await state.raw( 'POST', 'v1/markers', { body: new URLSearchParams( { 'notifications[last_read_id]': list[ 1 ].id } ) } );
	assert.equal( ( await state.api( 'GET', 'v1/markers?timeline[]=notifications&timeline[]=home' ) ).notifications.last_read_id, list[ 1 ].id );
	assert.equal( ( await state.api( 'GET', 'v1/notifications/unread_count' ) ).count, 1 );
	await state.api( 'POST', `v1/notifications/${ list[ 0 ].id }/dismiss` );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).length, 4 );
	await state.api( 'POST', 'v1/notifications/clear' );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).length, 0 );
	assert.equal( ( await state.api( 'GET', `v1/statuses/${ own.id }` ) ).favourites_count, 1, 'počty smazáním oznámení nezmizí' );

	await state.receive( ALICE, { id: ALICE.document.id + '#undo', type: 'Undo', actor: ALICE.document.id, object: { type: 'Like', actor: ALICE.document.id, object: own.uri } } );
	assert.equal( ( await state.api( 'GET', `v1/statuses/${ own.id }` ) ).favourites_count, 0 );
	assert.deepEqual( ( await state.api( 'GET', `v1/accounts/${ own.account.id }/followers` ) ).map( ( account ) => account.acct ), [ 'alice@mastodon.example' ] );
} );

test( 'články webu v aplikaci a vlastní odpověď pod článkem mezi reakcemi pro WordPress', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const { id } = await state.api( 'GET', 'v1/accounts/verify_credentials' );
	await state.receive( ALICE, { id: ALICE.document.id + '#likes/5', type: 'Like', actor: ALICE.document.id, object: OBJECT( 7 ) } );
	const articles = await state.api( 'GET', `v1/accounts/${ id }/statuses` );
	assert.deepEqual( articles.map( ( status ) => status.uri ), [ OBJECT( 7 ), OBJECT( 5 ) ] );
	assert.equal( articles[ 0 ].content, `<p><strong>Článek 7</strong></p><p>Text</p><p><a href="${ SITE }/clanek-7/" rel="nofollow noopener noreferrer" target="_blank">${ SITE }/clanek-7/</a></p>` );
	assert.deepEqual( [ articles[ 0 ].spoiler_text, articles[ 0 ].favourites_count, articles[ 0 ].tags[ 0 ].name, articles[ 0 ].url ], [ '', 1, 'šílenství', SITE + '/clanek-7/' ] );
	assert.deepEqual( ( await state.api( 'GET', `v1/timelines/tag/${ encodeURIComponent( 'šílenství' ) }` ) ).length, 2 );

	// komentář z fediverza, odpověď z aplikace
	const comment = noteBy( ALICE, 1, { replyTo: OBJECT( 7 ), mentions: [ ACTOR ] } );
	await state.receive( ALICE, create( ALICE, comment ) );
	const [ mention ] = await state.api( 'GET', 'v1/notifications?types[]=mention' );
	assert.equal( mention.status.in_reply_to_id, articles[ 0 ].id );
	const answer = await state.api( 'POST', 'v1/statuses', { status: 'Díky za komentář', in_reply_to_id: mention.status.id } );
	const stored = state.rows( 'SELECT id, type, object, in_reply_to, actor, visibility FROM ap_interactions WHERE actor = ?', ACTOR );
	assert.deepEqual( stored, [ { id: answer.uri, type: 'reply', object: OBJECT( 7 ), in_reply_to: comment.id, actor: ACTOR, visibility: 'public' } ] );
	assert.equal( state.rows( 'SELECT handle FROM ap_actors WHERE id = ?', ACTOR )[ 0 ].handle, '@web@web.example.cz' );
	assert.deepEqual( state.network.posts.at( -1 ).body.object.cc, [ SITE + '/api/activitypub/followers', ALICE.document.id ], 'autor, kterému se odpovídá, odpověď dostane i bez zmínky' );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 2, { replyTo: answer.uri, mentions: [ ACTOR ] } ) ) );
	assert.equal( state.rows( "SELECT COUNT(*) AS total FROM ap_interactions WHERE type = 'reply'" )[ 0 ].total, 3, 'odpověď na odpověď z aplikace patří pod článek' );

	// nová verze a smazaný článek
	state.files.files.get( '/activitypub/objects/7.json' ).name = 'Nový název';
	state.database.prepare( "UPDATE ap_objects SET version = 'b' WHERE id = ?" ).run( OBJECT( 7 ) );
	state.database.prepare( 'UPDATE ap_objects SET deleted = 1 WHERE id = ?' ).run( OBJECT( 5 ) );
	const after = ( await state.api( 'GET', `v1/accounts/${ id }/statuses?exclude_replies=true` ) );
	assert.deepEqual( after.map( ( status ) => status.uri ), [ OBJECT( 7 ) ] );
	assert.match( after[ 0 ].content, /Nový název/ );
	await state.api( 'DELETE', `v1/statuses/${ after[ 0 ].id }`, null, 422 );
} );

test( 'vlákno a hledání podle adresy stahují chybějící příspěvky', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const { documents } = state.network;
	const root = noteBy( BOB, 1, { seconds: T0 - 5000 } );
	const middle = noteBy( ALICE, 2, { seconds: T0 - 4000, replyTo: root.id } );
	const target = noteBy( BOB, 3, { seconds: T0 - 3000, replyTo: middle.id, replies: { id: 'https://jiny.example/users/bob/statuses/3/replies', type: 'Collection' } } );
	const answer = noteBy( CIZINEC, 4, { seconds: T0 - 2000, replyTo: target.id } );
	for ( const note of [ root, middle, target, answer ] ) {
		documents.set( note.id, note );
	}
	documents.set( target.url, target ); // stránka příspěvku vrací stejný dokument
	documents.set( target.replies.id, { id: target.replies.id, type: 'Collection', first: { type: 'CollectionPage', next: target.replies.id + '?page=2', items: [] } } );
	documents.set( target.replies.id + '?page=2', { id: target.replies.id + '?page=2', type: 'CollectionPage', items: [ answer.id ] } );
	const { statuses: [ found ] } = await state.api( 'GET', `v2/search?resolve=true&q=${ encodeURIComponent( target.url ) }` );
	assert.equal( found.uri, target.id );
	const thread = await state.api( 'GET', `v1/statuses/${ found.id }/context` );
	assert.deepEqual( [ thread.ancestors.map( ( status ) => status.uri ), thread.descendants.map( ( status ) => status.uri ) ], [ [ root.id, middle.id ], [ answer.id ] ] );
	assert.equal( thread.descendants[ 0 ].account.display_name, 'Cizinec' );
	const before = state.network.requests.length;
	await state.api( 'GET', `v1/statuses/${ found.id }/context` );
	assert.equal( state.network.requests.length, before, 'podruhé hned se nic nestahuje' );

	const { accounts } = await state.api( 'GET', `v2/search?resolve=true&q=${ encodeURIComponent( ALICE.document.id ) }` );
	assert.equal( accounts[ 0 ].acct, 'alice@mastodon.example' );
	assert.equal( ( await state.api( 'GET', 'v1/accounts/lookup?acct=bob@jiny.example' ) ).acct, 'bob@jiny.example' );
	await state.api( 'GET', 'v1/accounts/lookup?acct=nikdo@jiny.example', null, 404 );
	assert.equal( ( await state.api( 'GET', 'v1/accounts/lookup?acct=web' ) ).acct, 'web' );

	assert.deepEqual( ( await state.api( 'GET', 'v1/accounts/search?q=ALI' ) ).map( ( account ) => account.acct ), [ 'alice@mastodon.example' ], 'mezi známými účty podle jména' );

	// dokument z jiné domény se za příspěvek vydávat nesmí
	documents.set( 'https://treti.example/podvrh', noteBy( ALICE, 77 ) );
	assert.deepEqual( ( await state.api( 'GET', `v2/search?resolve=true&q=${ encodeURIComponent( 'https://treti.example/podvrh' ) }` ) ).statuses, [] );
} );

test( 'úklid: staré cizí příspěvky zmizí, co k něčemu patří, zůstane', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	for ( const number of [ 1, 2, 3, 4 ] ) {
		await state.receive( ALICE, create( ALICE, noteBy( ALICE, number, { seconds: T0 - 100 * number } ) ) );
	}
	const statuses = await home( state );
	await state.api( 'POST', `v1/statuses/${ statuses[ 0 ].id }/favourite` );
	await state.api( 'POST', `v1/statuses/${ statuses[ 1 ].id }/reblog` );
	await state.api( 'POST', 'v1/statuses', { status: 'odpověď', in_reply_to_id: statuses[ 2 ].id } );
	state.now = T0 + RETENTION_SECONDS + 10;
	const response = await handleDeliverRequest( { request: new Request( SITE + '/api/activitypub/deliver', { method: 'POST', headers: { Authorization: 'Bearer token-rozesilani' }, body: '{}' } ), env: state.env }, { now: state.now, fetch: state.network.fetch } );
	assert.equal( response.status, 200 );
	assert.deepEqual( state.rows( "SELECT uri FROM ap_posts WHERE actor = ? ORDER BY id DESC", ALICE.document.id ).map( ( row ) => row.uri ), statuses.slice( 0, 3 ).map( ( status ) => status.uri ) );
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_accounts WHERE actor = ?', ALICE.document.id )[ 0 ].total, 1, 'sledovaný účet zůstává' );
} );

test( 'smazaný účet a odmítnuté sledování', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const account = await state.follow( ALICE );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1 ) ) );
	const follow = state.rows( 'SELECT follow_id FROM ap_following' )[ 0 ].follow_id;
	await state.receive( ALICE, { id: ALICE.document.id + '#r', type: 'Reject', actor: ALICE.document.id, object: { id: follow, type: 'Follow', actor: ACTOR, object: ALICE.document.id } } );
	assert.equal( ( await state.api( 'GET', `v1/accounts/relationships?id[]=${ account.id }` ) )[ 0 ].following, false );
	assert.deepEqual( await home( state ), [] );
	await state.receive( ALICE, { id: ALICE.document.id + '#delete', type: 'Delete', actor: ALICE.document.id, object: ALICE.document.id } );
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_posts WHERE actor = ?', ALICE.document.id )[ 0 ].total, 0 );
	await state.api( 'GET', `v1/accounts/${ account.id }`, null, 404 );
} );
