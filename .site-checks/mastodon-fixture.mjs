/**
* [2026-12-17] Společné zázemí testů přihlášení z aplikací pro Mastodon (mastodon-api.test.mjs, mastodon-more.test.mjs):
* web s účtem ve fediverzu a přihlášenou relací správce, tři vzdálené účty s klíči a síť, která místo skutečných serverů
* vrací jejich profily a příspěvky, přijímá podepsané aktivity a zprávy pro telefon (push.example). Databáze je skutečné
* schéma z migrations/ v node:sqlite (d1-memory.mjs), bucket R2 je v paměti. call() u každého volání hlídá limit 50 dotazů
* D1 a 50 požadavků ven.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createD1, sqlite } from './d1-memory.mjs';
import { checkRequest, importPrivateKey, signedHeaders, verifyParsed } from '../functions/_lib/http-signature.js';
import { ACTOR_VARIABLE, CONTENT_TYPE, DELIVERY_TOKEN_SECRET, PRIVATE_KEY_SECRET, PUBLIC_AUDIENCE } from '../functions/_lib/activitypub.js';
import { handleInboxRequest } from '../functions/_lib/activitypub-inbox.js';
import { USERS_VARIABLE } from '../functions/_lib/mastodon.js';
import { handleApiRequest } from '../functions/_lib/mastodon-api.js';
import { handleOauthRequest } from '../functions/_lib/mastodon-oauth.js';
import { SESSION_COOKIE } from '../functions/_lib/session.js';

export const SITE = 'https://web.example.cz';
export const ACTOR = SITE + '/activitypub/actor.json';
export const NOTES = SITE + '/api/activitypub/notes/';
export const OBJECT = ( id ) => `${ SITE }/activitypub/objects/${ id }.json`;
export const T0 = Math.floor( Date.now() / 1000 ) - 10; // relace (session.js) se ověřuje podle skutečného času
export const USER = 'ucet-spravce';
export const CALLBACK = 'https://klient.example/navrat';
export const skip = sqlite ? false : 'Node bez node:sqlite';

const pemKeys = () => generateKeyPairSync( 'rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } } );
export const site = pemKeys();
export const iso = ( seconds ) => new Date( seconds * 1000 ).toISOString();

/** Vzdálený účet i s klíči */
export const remoteActor = ( origin, name, extra = {} ) => {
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

export const ALICE = remoteActor( 'https://mastodon.example', 'alice' );
export const BOB = remoteActor( 'https://jiny.example', 'bob', { endpoints: undefined } );
export const CIZINEC = remoteActor( 'https://treti.example', 'cizinec' );

/** Poznámka vzdáleného účtu */
export const noteBy = ( { document }, number, { seconds = T0 - 100, replyTo = null, mentions = [], to = [ PUBLIC_AUDIENCE ], cc = [ document.followers ], content = `<p>Zpráva ${ number }</p>`, ...extra } = {} ) => ( {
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

export const create = ( { document }, object ) => ( { '@context': 'https://www.w3.org/ns/activitystreams', id: object.id + '/activity', type: 'Create', actor: document.id, published: object.published, to: object.to, cc: object.cc, object } );

/** Ostatní servery: dokumenty podle adresy, WebFinger, schránky */
const createNetwork = () => {
	const documents = new Map( [ ALICE, BOB, CIZINEC ].map( ( { document } ) => [ document.id, document ] ) );
	const signedOnly = new Set();
	const requests = [];
	const posts = [];
	const network = { status: 201, pushes: [] }; // [2026-12-17] služba, která doručuje oznámení do telefonů (push.example)
	const fetchImpl = async ( url, init = {} ) => {
		const target = new URL( url );
		const headers = new Headers( init.headers );
		const method = init.method ?? 'GET';
		requests.push( `${ method } ${ url }` );
		if ( /^push\.|\.push\./.test( target.host ) ) {
			network.pushes.push( { url: String( url ), headers, body: new Uint8Array( init.body ) } );
			return new Response( null, { status: network.status } );
		}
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
	return Object.assign( network, { documents, signedOnly, requests, posts, fetch: fetchImpl } );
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

/** [2026-12-17] Bucket R2 v paměti – jen to, co funkce používají */
export const createBucket = () => {
	const objects = new Map();
	const info = ( key, item ) => ( { key, size: item.bytes.length, httpEtag: item.etag, httpMetadata: item.httpMetadata } );
	return {
		objects,
		put: async ( key, value, { httpMetadata = {} } = {} ) => {
			const bytes = new Uint8Array( await new Response( value ).arrayBuffer() );
			objects.set( key, { bytes, httpMetadata, etag: `"${ createHash( 'md5' ).update( bytes ).digest( 'hex' ) }"` } );
			return info( key, objects.get( key ) );
		},
		head: async ( key ) => objects.has( key ) ? info( key, objects.get( key ) ) : null,
		get: async ( key, { range = null } = {} ) => {
			const item = objects.get( key );
			return item ? { ...info( key, item ), body: range ? item.bytes.subarray( range.offset, range.offset + range.length ) : item.bytes } : null;
		},
		delete: async ( keys ) => [ keys ].flat().forEach( ( key ) => objects.delete( key ) ),
		list: async () => ( { objects: [ ...objects ].map( ( [ key, item ] ) => info( key, item ) ), truncated: false } ),
	};
};

/** Prostředí s přihlášenou relací správce; api() volá /api/… tokenem aplikace */
export const createSite = async ( extra = {} ) => {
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
		for ( let done = 0; done < pending.length; done++ ) { // práce na pozadí může přidat další
			await pending[ done ];
		}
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
	/** [2026-12-17] Nahraje soubor jako aplikace; env potřebuje bucket ({ [ BUCKET_BINDING ]: createBucket() }) */
	state.upload = async ( bytes, type, fields = {}, status = 200 ) => {
		const form = new FormData();
		form.append( 'file', new File( [ bytes ], 'foto z dovolené.bin', { type } ) );
		for ( const [ name, value ] of Object.entries( fields ) ) {
			form.append( name, value );
		}
		const { headers, body } = new Request( SITE, { method: 'POST', body: form, duplex: 'half' } );
		const content = new Uint8Array( await new Response( body ).arrayBuffer() );
		const response = await state.raw( 'POST', 'v2/media', { body: content, headers: { 'Content-Type': headers.get( 'Content-Type' ), 'Content-Length': String( content.length ) } } );
		const data = await response.json();
		assert.equal( response.status, status, JSON.stringify( data ) );
		return data;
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

export const home = async ( state, query = '' ) => ( await state.api( 'GET', 'v1/timelines/home' + query ) ).filter( ( status ) => status.account.acct !== 'web' || status.reblog || !status.uri.includes( '/objects/' ) );
