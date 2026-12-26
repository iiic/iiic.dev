/**
* [2026-12-15] Testy odesílání zmínek (functions/_lib/webmention-send.js) a skriptu workflow (.site-checks/webmention-send.mjs):
* hlavička Link a HTML podle discovery testů webmention.rocks (bez sítě – podvržený fetch), adresy v privátních sítích,
* seznam z exportu, synchronizace s D1 (první běh jen zapíše, nový / upravený / smazaný článek, změna cílů bez úpravy,
* otisk zpracovaného seznamu), fronta s odklady a zamčením, limity dotazů a odpovědi trasy.
*
*   node --test .site-checks/webmention-send.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createD1, sqlite } from './d1-memory.mjs';
import {
	BATCH_SIZE,
	MANIFEST_FILE,
	MAX_ATTEMPTS,
	MAX_TARGETS,
	RETRY_BASE_SECONDS,
	discoverEndpoint,
	handleSendRequest,
	isPublicHost,
	manifestOf,
	parseLinkHeader,
	retryDelay,
	webmentionHrefOf,
} from '../functions/_lib/webmention-send.js';
// Skript workflow dává export jen se zapnutým odesíláním zmínek (\VARS\STATIC_EXPORT::WEBMENTION_SEND_REPOSITORY_PATHS), testy
// Functions s každým hostingem na Cloudflare – stejně jako u fediverza (activitypub.test.mjs) se skript načte, jen když je.
const runSendScript = ( await import( './webmention-send.mjs' ).catch( ( error ) => {
	if ( error?.code === 'ERR_MODULE_NOT_FOUND' && String( error?.message ?? '' ).includes( 'webmention-send.mjs' ) ) {
		return null;
	}
	throw error;
} ) )?.run ?? null;

const skip = sqlite ? false : 'Node bez node:sqlite';
const SITE = 'https://web.example.cz';
const T0 = Date.UTC( 2027, 0, 15, 8 ) / 1000;
const USER_AGENT = 'test';

/** Odpověď s adresou po přesměrování (Response.url jinak nejde nastavit) */
const responseOf = ( body, { status = 200, headers = {}, url = '' } = {} ) => {
	const response = new Response( body, { status, headers } );
	if ( url !== '' ) {
		Object.defineProperty( response, 'url', { value: url } );
	}
	return response;
};

/**
* Podvržená síť: pages = Map( adresa → { body, status, headers, redirect (adresa po přesměrování) } ), endpoints =
* Map( adresa pro zmínky → stav odpovědi nebo funkce ( form ) → stav ). Zapisuje požadavky (gets, posts).
*/
const createNetwork = ( pages = new Map(), endpoints = new Map() ) => {
	const gets = [];
	const posts = [];
	const fetchImpl = async ( url, init = {} ) => {
		const method = init.method ?? 'GET';
		if ( method === 'GET' ) {
			gets.push( String( url ) );
			const page = pages.get( String( url ) );
			if ( !page ) {
				return responseOf( 'Not found', { status: 404 } );
			}
			if ( page.throws ) {
				throw new TypeError( 'fetch failed' );
			}
			return responseOf( page.body ?? '', { status: page.status ?? 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ...page.headers }, url: page.redirect ?? String( url ) } );
		}
		const form = Object.fromEntries( new URLSearchParams( init.body ) );
		posts.push( { url: String( url ), form, contentType: new Headers( init.headers ).get( 'content-type' ), redirect: init.redirect } );
		const answer = endpoints.get( String( url ) );
		if ( answer === undefined ) {
			return responseOf( 'No', { status: 404 } );
		}
		if ( answer === 'throw' ) {
			throw new TypeError( 'fetch failed' );
		}
		const status = typeof answer === 'function' ? answer( form ) : answer;
		return responseOf( status === 201 ? '' : 'Accepted', { status, headers: status === 201 ? { Location: 'https://prijemce.example/stav/1' } : status === 302 ? { Location: 'https://jinde.example/' } : {} } );
	};
	return { gets, posts, fetch: fetchImpl };
};

/** Statické soubory nasazení s webmention/outbox.json */
const createAssets = ( manifest ) => {
	const assets = { manifest, requests: [] };
	assets.binding = {
		fetch: async ( url ) => {
			assets.requests.push( new URL( url ).pathname );
			if ( new URL( url ).pathname === '/' + MANIFEST_FILE && assets.manifest !== null ) {
				return new Response( typeof assets.manifest === 'string' ? assets.manifest : JSON.stringify( assets.manifest ), { headers: { 'Content-Type': 'application/json' } } );
			}
			return new Response( 'Not found', { status: 404 } );
		},
	};
	return assets;
};

const manifestWith = ( sources, mode = 'replies' ) => ( { version: 1, origin: SITE, mode, sources } );

/** Volání trasy */
const send = async ( env, network, { now = T0, url = SITE + '/api/webmention-send', method = 'POST' } = {} ) => {
	const response = await handleSendRequest( { request: new Request( url, { method } ), env }, { now, fetch: network.fetch } );
	return { status: response.status, body: await response.json() };
};

/** Stránka cíle s <link rel="webmention"> */
const pageWithEndpoint = ( endpoint ) => ( { body: `<!doctype html><html><head><link rel="webmention" href="${ endpoint }"></head><body>Článek</body></html>` } );

test( 'hlavička Link: víc odkazů, uvozovky, víc hodnot rel, čárka v parametru, první rel platí', () => {
	assert.deepEqual( parseLinkHeader( '<https://a.example/wm>; rel="webmention"' ), [ { url: 'https://a.example/wm', rel: 'webmention' } ] );
	assert.deepEqual( parseLinkHeader( '<https://a.example/x>; rel="other", </wm?x=1>; rel=webmention' ).map( ( link ) => link.url ), [ 'https://a.example/x', '/wm?x=1' ] );
	assert.deepEqual( parseLinkHeader( '<a>; title="a, b; c"; rel="webmention somethingelse", <b>; rel=x; rel=webmention' ), [ { url: 'a', rel: 'webmention somethingelse' }, { url: 'b', rel: 'x' } ] );
	assert.deepEqual( parseLinkHeader( 'nesmysl, <c>; REL="WebMention"' ), [ { url: 'c', rel: 'WebMention' } ] );
	assert.deepEqual( parseLinkHeader( '' ), [] );
	assert.deepEqual( parseLinkHeader( null ), [] );
} );

test( 'HTML: první <link> nebo <a> s rel webmention a href v pořadí dokumentu, bez komentářů a skriptů', () => {
	assert.equal( webmentionHrefOf( '<link rel="webmention" href="/a">' ), '/a' );
	assert.equal( webmentionHrefOf( '<a rel=webmention href=/b>x</a><link rel="webmention" href="/c">' ), '/b', 'a před link' );
	assert.equal( webmentionHrefOf( '<link rel="stylesheet" href="/s.css"><link href="/d" rel="somethingelse webmention">' ), '/d', 'víc hodnot rel, href před rel' );
	assert.equal( webmentionHrefOf( '<!-- <link rel="webmention" href="/zakomentovano"> --><link rel="webmention" href="/e">' ), '/e' );
	assert.equal( webmentionHrefOf( '<script>document.write(\'<link rel="webmention" href="/skript">\')</script><link rel="webmention" href="/f">' ), '/f' );
	assert.equal( webmentionHrefOf( '<link rel="webmention"><link rel="webmention" href="/g">' ), '/g', 'bez href se přeskočí' );
	assert.equal( webmentionHrefOf( '<link rel="webmention" href="">' ), '', 'prázdný href = stránka sama' );
	assert.equal( webmentionHrefOf( '<link rel="webmention" href="/h?a=1&amp;b=2">' ), '/h?a=1&b=2' );
	assert.equal( webmentionHrefOf( '<LINK REL=\'WebMention\' HREF=\'/i\'>' ), '/i' );
	assert.equal( webmentionHrefOf( '<link title="a > b" rel="webmention" href="/j">' ), '/j', '> v uvozovkách' );
	assert.equal( webmentionHrefOf( '<abbr rel="webmention" href="/ne"></abbr><linkx rel="webmention" href="/ne">' ), null );
	assert.equal( webmentionHrefOf( '<link rel="webmentions" href="/ne"><link rel="not-webmention" href="/ne">' ), null );
	assert.equal( webmentionHrefOf( '<link rel="webmention" href="/k" href="/ne">' ), '/k', 'první atribut platí' );
	assert.equal( webmentionHrefOf( '<a href="/nedokonceny" rel="webmention"' ), null, 'neuzavřená značka' );
	assert.equal( webmentionHrefOf( '<p>don\'t</p><a title=it\'s><link rel="webmention" href="/l">' ), '/l', 'značka s neuzavřeným apostrofem se přeskočí' );
} );

test( 'HTML: rozbor úmyslně připravené stránky trvá úměrně její délce', () => {
	for ( const text of [ '<a ', '<a "', '<a x="', '<link ', '<script ', '<script x=\'', '<script></script ', '<!--', '<a a=a a' ] ) {
		const start = performance.now();
		assert.equal( webmentionHrefOf( text.repeat( 128 * 1024 / text.length ) ), null );
		assert.ok( performance.now() - start < 1000, `„${ text }“ dokola: ${ Math.round( performance.now() - start ) } ms` );
	}
} );

test( 'adresy v privátních sítích a bez tečky se odmítají', () => {
	for ( const host of [ 'localhost', 'a.localhost', 'tiskarna.local', 'x.internal', 'router', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[::1]', '[fd00::1]', '[fe80::1]', '[::ffff:7f00:1]', '224.0.0.1' ] ) {
		assert.equal( isPublicHost( host ), false, host );
	}
	for ( const host of [ 'example.com', 'www.example.cz', '8.8.8.8', '172.32.0.1', '[2001:db8::1]' ] ) {
		assert.equal( isPublicHost( host ), true, host );
	}
	assert.equal( new URL( 'http://0x7f.1/' ).hostname, '127.0.0.1', 'parser URL převede zkrácený zápis' );
} );

test( 'seznam z exportu: verze, adresa webu, články jen z webu, cíle bez vlastního webu a privátních sítí', () => {
	const manifest = manifestOf( JSON.stringify( manifestWith( [
		{ url: SITE + '/a/', version: 'v1', targets: [ 'https://b.example/2', 'https://b.example/1#fragment', 'https://b.example/2', SITE + '/vlastni/', 'http://192.168.0.1/', 'javascript:alert(1)', 42 ] },
		{ url: 'https://jiny.example/a/', version: 'v1', targets: [] },
		{ url: SITE + '/bez-verze/', targets: [] },
		{ url: SITE + '/mnoho/', version: 'v1', targets: Array.from( { length: MAX_TARGETS + 5 }, ( _, index ) => `https://c.example/${ String( index ).padStart( 3, '0' ) }` ) },
	], 'links' ) ) );
	assert.equal( manifest.origin, SITE );
	assert.equal( manifest.mode, 'links' );
	assert.deepEqual( [ ...manifest.sources.keys() ], [ SITE + '/a/', SITE + '/mnoho/' ] );
	assert.deepEqual( manifest.sources.get( SITE + '/a/' ).targets, [ 'https://b.example/1', 'https://b.example/2' ] );
	assert.equal( manifest.sources.get( SITE + '/mnoho/' ).targets.length, MAX_TARGETS );
	for ( const text of [ 'nesmysl', JSON.stringify( { ...manifestWith( [] ), version: 2 } ), JSON.stringify( { ...manifestWith( [] ), mode: 'vse' } ), JSON.stringify( { ...manifestWith( [] ), origin: SITE + '/podadresar' } ) ] ) {
		assert.throws( () => manifestOf( text ), /verzi nebo tvar/ );
	}
} );

test( 'hledání adresy pro zmínky jako webmention.rocks: hlavička před HTML, relativní adresy po přesměrování, dotaz zůstane', async () => {
	const target = 'https://cil.example/clanek/1';
	const cases = [
		[ { headers: { Link: '</wm/header>; rel="webmention"' }, body: '<link rel="webmention" href="/wm/html">' }, 'https://cil.example/wm/header' ],
		[ { headers: { Link: '<https://jinde.example/wm>; rel=webmention' } }, 'https://jinde.example/wm' ],
		[ { headers: { Link: '<https://cil.example/a>; rel="other", <https://cil.example/b>; rel="webmention"' } }, 'https://cil.example/b' ],
		[ { body: '<link rel="webmention" href="wm/relativni">' }, 'https://cil.example/clanek/wm/relativni' ],
		[ { body: '<a href="/wm?x=1&amp;y=2" rel="webmention">x</a>' }, 'https://cil.example/wm?x=1&y=2' ],
		[ { body: '<link rel="webmention" href="">' }, target ],
		[ { body: '<link rel="webmention" href="wm">', redirect: 'https://cil.example/jinam/novy' }, 'https://cil.example/jinam/wm' ],
		[ { headers: { Link: '<wm#fragment>; rel="webmention"' }, redirect: 'https://jinam.example/x/' }, 'https://jinam.example/x/wm' ],
		[ { body: '<p>Bez zmínek</p>' }, '' ],
		[ { headers: { 'Content-Type': 'application/pdf' }, body: '<link rel="webmention" href="/wm">' }, '' ],
	];
	for ( const [ page, expected ] of cases ) {
		const network = createNetwork( new Map( [ [ target, page ] ] ) );
		const found = await discoverEndpoint( target, { fetch: network.fetch, userAgent: USER_AGENT } );
		assert.equal( found.endpoint, expected, JSON.stringify( page ) );
		assert.equal( found.error, '' );
	}
	const local = await discoverEndpoint( target, { fetch: createNetwork( new Map( [ [ target, { headers: { Link: '<http://127.0.0.1:8787/wm>; rel=webmention' } } ] ] ) ).fetch, userAgent: USER_AGENT } );
	assert.deepEqual( [ local.endpoint, local.retryable ], [ '', false ] );
	assert.match( local.error, /neplatná/ );
	assert.deepEqual( await discoverEndpoint( 'https://nic.example/', { fetch: createNetwork().fetch, userAgent: USER_AGENT } ), { endpoint: '', status: 404, error: 'cíl odpověděl HTTP 404', retryable: false } );
	const down = await discoverEndpoint( target, { fetch: createNetwork( new Map( [ [ target, { status: 503 } ] ] ) ).fetch, userAgent: USER_AGENT } );
	assert.equal( down.retryable, true );
} );

test( 'trasa: vypnuto, metoda, adresa webu, neplatný seznam, chybějící migrace', { skip }, async () => {
	const { d1 } = await createD1();
	const network = createNetwork();
	const assets = createAssets( null );
	const env = { DB: d1, ASSETS: assets.binding };
	assert.equal( ( await send( env, network ) ).status, 404 );
	assets.manifest = manifestWith( [] );
	assert.equal( ( await send( env, network, { method: 'GET' } ) ).status, 405 );
	assert.equal( ( await send( env, network, { url: 'https://projekt.pages.dev/api/webmention-send' } ) ).status, 403 );
	assert.equal( ( await send( env, network, { url: 'http://localhost:8788/api/webmention-send' } ) ).status, 200, 'wrangler pages dev' );
	assets.manifest = '{"version":1';
	assert.equal( ( await send( env, network ) ).body.error, 'manifest' );
	assert.equal( ( await send( { ASSETS: assets.binding }, network ) ).status, 503 );
	const empty = { prepare: () => ( { bind() { return this; }, all: async () => { throw new Error( 'D1_ERROR: no such table: wm_state' ); }, first: async () => null } ), batch: async () => [] };
	assets.manifest = manifestWith( [] );
	const missing = await send( { DB: empty, ASSETS: assets.binding }, network );
	assert.equal( missing.status, 503 );
	assert.match( missing.body.message, /0008_ddt_webmention_send/ );
} );

test( 'synchronizace a odeslání: první běh jen zapíše, pak nový, upravený, smazaný článek a změna cílů bez úpravy', { skip }, async () => {
	const { d1, database, queries } = await createD1();
	const pages = new Map( [
		[ 'https://a.example/clanek', pageWithEndpoint( 'https://a.example/wm' ) ],
		[ 'https://b.example/clanek', pageWithEndpoint( '/wm' ) ],
		[ 'https://c.example/bez', { body: '<p>nic</p>' } ],
		[ 'https://d.example/stary', pageWithEndpoint( 'https://d.example/wm' ) ],
	] );
	const network = createNetwork( pages, new Map( [ [ 'https://a.example/wm', 202 ], [ 'https://b.example/wm', 201 ], [ 'https://d.example/wm', 200 ] ] ) );
	const assets = createAssets( manifestWith( [ { url: SITE + '/stary/', version: '2026-12-01T10:00:00Z', targets: [ 'https://d.example/stary' ] } ] ) );
	const env = { DB: d1, ASSETS: assets.binding };

	const first = await send( env, network );
	assert.equal( first.status, 200, JSON.stringify( first.body ) );
	assert.deepEqual( first.body.sync, { added: 0, changed: 0, removed: 0, retargeted: 0, queued: 0, recorded: 1, initialized: true, pending: 0, unchanged: false } );
	assert.equal( network.posts.length, 0, 'první běh nic neposílá' );
	assert.equal( ( await send( env, network, { now: T0 + 1 } ) ).body.sync.unchanged, true, 'stejný seznam se znovu neporovnává' );

	// nový článek s odpovědí a odkazy, starý upravený (odkaz na d.example odebrán, přidán c.example)
	assets.manifest = manifestWith( [
		{ url: SITE + '/odpoved/', version: '2027-01-15T08:00:00Z', targets: [ 'https://a.example/clanek', 'https://b.example/clanek' ] },
		{ url: SITE + '/stary/', version: '2027-01-15T08:00:00Z', targets: [ 'https://c.example/bez' ] },
	], 'links' );
	const second = await send( env, network, { now: T0 + 60 } );
	assert.deepEqual( { ...second.body.sync }, { added: 1, changed: 1, removed: 0, retargeted: 0, queued: 4, recorded: 0, initialized: false, pending: 0, unchanged: false } );
	assert.deepEqual( [ second.body.sent, second.body.noEndpoint, second.body.retry, second.body.failed, second.body.remaining ], [ 3, 1, 0, 0, 0 ] );
	assert.deepEqual( network.posts.map( ( post ) => [ post.url, post.form.source, post.form.target, post.contentType, post.redirect ] ).sort(), [
		[ 'https://a.example/wm', SITE + '/odpoved/', 'https://a.example/clanek', 'application/x-www-form-urlencoded', 'manual' ],
		[ 'https://b.example/wm', SITE + '/odpoved/', 'https://b.example/clanek', 'application/x-www-form-urlencoded', 'manual' ],
		[ 'https://d.example/wm', SITE + '/stary/', 'https://d.example/stary', 'application/x-www-form-urlencoded', 'manual' ],
	], 'odebraný odkaz dostane zmínku taky' );
	assert.deepEqual( database.prepare( 'SELECT target, result, status, detail FROM wm_log ORDER BY target' ).all().map( ( row ) => ( { ...row } ) ), [
		{ target: 'https://a.example/clanek', result: 'sent', status: 202, detail: 'Accepted' },
		{ target: 'https://b.example/clanek', result: 'sent', status: 201, detail: 'stav: https://prijemce.example/stav/1' },
		{ target: 'https://c.example/bez', result: 'no-endpoint', status: 200, detail: 'cíl zmínky nepřijímá (nemá adresu pro Webmention)' },
		{ target: 'https://d.example/stary', result: 'sent', status: 200, detail: 'Accepted' },
	] );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM wm_outbox' ).get().count, 0 );

	// stejná verze, jiné cíle (přepnutí na „jen odpovědi“) → jen zapsat
	network.posts.length = 0;
	assets.manifest = manifestWith( [
		{ url: SITE + '/odpoved/', version: '2027-01-15T08:00:00Z', targets: [ 'https://a.example/clanek' ] },
		{ url: SITE + '/stary/', version: '2027-01-15T08:00:00Z', targets: [] },
	] );
	const third = await send( env, network, { now: T0 + 120 } );
	assert.deepEqual( [ third.body.sync.retargeted, third.body.sync.queued, network.posts.length, third.body.mode ], [ 2, 0, 0, 'replies' ] );

	// smazaný článek → zmínka starým cílům (příjemce dostane 404)
	assets.manifest = manifestWith( [ { url: SITE + '/stary/', version: '2027-01-15T08:00:00Z', targets: [] } ] );
	const fourth = await send( env, network, { now: T0 + 180 } );
	assert.deepEqual( [ fourth.body.sync.removed, fourth.body.sent ], [ 1, 1 ] );
	assert.deepEqual( network.posts.map( ( post ) => post.form ), [ { source: SITE + '/odpoved/', target: 'https://a.example/clanek' } ] );
	assert.deepEqual( database.prepare( 'SELECT source FROM wm_sources' ).all().map( ( row ) => row.source ), [ SITE + '/stary/' ] );
	assert.ok( queries() < 60 );
} );

test( 'fronta: odklad po 5xx a výpadku, konec po MAX_ATTEMPTS, 4xx a přesměrování hned, dávky a zamčení', { skip }, async () => {
	const { d1, database } = await createD1();
	const pages = new Map( [
		[ 'https://pada.example/a', pageWithEndpoint( 'https://pada.example/wm' ) ],
		[ 'https://odmita.example/a', pageWithEndpoint( 'https://odmita.example/wm' ) ],
		[ 'https://presmerovava.example/a', pageWithEndpoint( 'https://presmerovava.example/wm' ) ],
		[ 'https://nedostupny.example/a', { throws: true } ],
	] );
	let failing = true;
	const network = createNetwork( pages, new Map( [ [ 'https://pada.example/wm', () => failing ? 503 : 202 ], [ 'https://odmita.example/wm', 400 ], [ 'https://presmerovava.example/wm', 302 ] ] ) );
	const assets = createAssets( manifestWith( [] ) );
	const env = { DB: d1, ASSETS: assets.binding };
	await send( env, network ); // první běh
	assets.manifest = manifestWith( [ { url: SITE + '/a/', version: 'v1', targets: [ 'https://pada.example/a', 'https://odmita.example/a', 'https://presmerovava.example/a', 'https://nedostupny.example/a' ] } ] );

	const first = await send( env, network, { now: T0 + 10 } );
	assert.deepEqual( [ first.body.sent, first.body.retry, first.body.failed, first.body.remaining, first.body.scheduled ], [ 0, 2, 2, 0, 2 ] );
	assert.deepEqual( Object.fromEntries( first.body.results.map( ( item ) => [ new URL( item.target ).host, item.result ] ) ), { 'pada.example': 'retry', 'odmita.example': 'failed', 'presmerovava.example': 'failed', 'nedostupny.example': 'retry' } );
	assert.match( first.body.results.find( ( item ) => item.target.includes( 'presmerovava' ) ).detail, /přesměrovává/ );
	assert.equal( database.prepare( "SELECT next_at FROM wm_outbox WHERE target = 'https://pada.example/a'" ).get().next_at, T0 + 10 + RETRY_BASE_SECONDS );

	assert.equal( ( await send( env, network, { now: T0 + 20 } ) ).body.retry, 0, 'odložené ještě nejsou na řadě' );
	let now = T0 + 10;
	for ( let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++ ) {
		now += retryDelay( attempt - 1 );
		const next = await send( env, network, { now } );
		assert.equal( next.body[ attempt < MAX_ATTEMPTS ? 'retry' : 'failed' ], 2, 'pokus ' + attempt );
	}
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM wm_outbox' ).get().count, 0, 'po posledním pokusu konec' );
	assert.equal( database.prepare( "SELECT COUNT(*) AS count FROM wm_log WHERE result = 'failed'" ).get().count, 4 );

	// víc zmínek než BATCH_SIZE → remaining; souběžné volání stejné zmínky nepošle
	failing = false;
	network.posts.length = 0;
	assets.manifest = manifestWith( [ { url: SITE + '/a/', version: 'v2', targets: Array.from( { length: BATCH_SIZE + 2 }, () => 'https://pada.example/a' ).map( ( url, index ) => url + '?' + index ) } ] );
	for ( let index = 0; index < BATCH_SIZE + 2; index++ ) {
		pages.set( 'https://pada.example/a?' + index, pageWithEndpoint( 'https://pada.example/wm' ) );
	}
	const [ left, right ] = await Promise.all( [ send( env, network, { now: now + 10 } ), send( env, network, { now: now + 10 } ) ] );
	assert.equal( left.body.sent + right.body.sent, BATCH_SIZE + 2 + 1, 'v2 = nové cíle a starý pada.example/a' );
	assert.equal( new Set( network.posts.map( ( post ) => post.form.target ) ).size, network.posts.length, 'každá zmínka jednou' );
} );

test( 'skript workflow: vypnuto bez seznamu, volání do remaining 0, souhrn, chyba nasazení', { skip: runSendScript ? false : 'skript workflow v repozitáři není (odesílání zmínek vypnuté)' }, async () => {
	const run = runSendScript;
	const root = await mkdtemp( join( tmpdir(), 'ddt-webmention-send-' ) );
	try {
		const lines = [];
		const output = { log: ( text ) => lines.push( text ), warn: ( text ) => lines.push( 'W: ' + text ), error: ( text ) => lines.push( 'E: ' + text ), sleep: async () => {} };
		assert.equal( await run( { root, env: {}, argv: [ '--no-wait' ], fetch: async () => { throw new Error( 'nevolat' ); }, ...output } ), 0 );
		assert.match( lines.pop(), /vypnuté/ );

		await mkdir( join( root, 'webmention' ) );
		await writeFile( join( root, MANIFEST_FILE ), JSON.stringify( manifestWith( [] ) ) );
		const answers = [
			{ version: 1, mode: 'replies', sync: { added: 1, queued: 7 }, sent: 5, noEndpoint: 0, retry: 0, failed: 0, results: [ { source: SITE + '/a/', target: 'https://b.example/', result: 'sent', detail: 'Accepted' } ], remaining: 2, scheduled: 0 },
			{ version: 1, mode: 'replies', sync: { unchanged: true }, sent: 1, noEndpoint: 1, retry: 0, failed: 0, results: [], remaining: 0, scheduled: 0 },
		];
		const calls = [];
		const summaryFile = join( root, 'summary.md' );
		assert.equal( await run( { root, env: { GITHUB_STEP_SUMMARY: summaryFile }, argv: [], fetch: async ( url, init = {} ) => {
			calls.push( [ init.method ?? 'GET', url ] );
			if ( ( init.method ?? 'GET' ) === 'GET' ) {
				return new Response( JSON.stringify( manifestWith( [] ) ) );
			}
			return Response.json( answers.shift() );
		}, ...output } ), 0 );
		assert.deepEqual( calls, [ [ 'GET', SITE + '/' + MANIFEST_FILE ], [ 'POST', SITE + '/api/webmention-send' ], [ 'POST', SITE + '/api/webmention-send' ] ] );
		const summary = await readFile( summaryFile, 'utf8' );
		assert.match( summary, /odesláno 6, cíl nepřijímá 1/ );
		assert.match( summary, /1 nových, 0 upravených, 0 smazaných; do fronty 7 zmínek/ );
		assert.match( summary, /\/a\/ → https:\/\/b\.example\/: odesláno \(Accepted\)/ );

		assert.equal( await run( { root, env: {}, argv: [ '--no-wait' ], fetch: async () => Response.json( { error: 'not-configured', message: 'Odesílání zmínek je vypnuté' }, { status: 404 } ), ...output } ), 1 );
		assert.match( lines.at( -1 ), /^E: .*404.*Function není nasazená/ );
	} finally {
		await rm( root, { recursive: true, force: true } );
	}
} );
