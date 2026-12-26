/**
* [2026-12-11] Testy příjmu zmínek z jiných webů (functions/_lib/mentions.js): oznámení Webmention (/api/webmention),
* pingback přes XML-RPC (/api/pingback) a výpis pro WordPress (/api/mentions) – adresy, stránka cíle s <link
* rel="webmention"> (podvržená vazba ASSETS), limity, opakovaná oznámení, chyby XML-RPC a kurzor po stránkách. Databáze je
* skutečné schéma z migrations/ v node:sqlite (d1-memory.mjs; Node bez node:sqlite testy nad databází přeskočí).
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test mentions.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import {
	DAILY_LIMIT,
	DEFAULT_LIMIT,
	ERRORS,
	FAULTS,
	HOST_LIMIT,
	KINDS,
	MAX_FORM_BYTES,
	MAX_LIMIT,
	MAX_URL_LENGTH,
	ORIGIN_VARIABLE,
	SETTLE_SECONDS,
	TOKEN_SCOPE,
	configOf,
	cursorOf,
	handleMentionsRequest,
	handlePingbackRequest,
	handleWebmentionRequest,
	hasWebmentionLink,
	parseMethodCall,
	targetOf,
	urlOf,
} from '../functions/_lib/mentions.js';
import { TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const T0 = 1_800_000_000;
const skip = sqlite ? false : 'Node bez node:sqlite';

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

const page = ( head ) => `<!DOCTYPE html><html lang="cs"><head><meta charset="utf-8"><title>Článek</title>${ head }</head><body><p>Text</p></body></html>`;
const ACCEPTING = page( '<link rel="webmention" href="https://web.example.cz/api/webmention"><link rel="pingback" href="https://web.example.cz/api/pingback">' );

/** Statické soubory nasazení (env.ASSETS) jako na Cloudflare Pages: /clanek → 308 /clanek/, chybějící → 404 */
const createAssets = ( files = {} ) => {
	const all = {
		'/clanek/': { type: 'text/html; charset=utf-8', body: ACCEPTING },
		'/druhy/': { type: 'text/html; charset=utf-8', body: ACCEPTING },
		'/zavreny/': { type: 'text/html; charset=utf-8', body: page( '<link rel="alternate" href="/feed/">' ) },
		'/obrazek.png': { type: 'image/png', body: 'PNG' },
		...files,
	};
	const requests = [];
	return {
		requests,
		fetch: async ( request ) => {
			const url = new URL( request.url ?? request );
			requests.push( url.pathname );
			if ( all[ url.pathname ] ) {
				return new Response( all[ url.pathname ].body, { status: 200, headers: { 'Content-Type': all[ url.pathname ].type } } );
			}
			if ( all[ url.pathname + '/' ] ) {
				return new Response( null, { status: 308, headers: { Location: url.pathname + '/' } } );
			}
			return new Response( 'Not found', { status: 404, headers: { 'Content-Type': 'text/html' } } );
		},
	};
};

const baseEnv = ( d1, extra = {} ) => ( { [ ORIGIN_VARIABLE ]: SITE, DB: d1, ASSETS: createAssets(), ...extra } );

/** POST na /api/webmention; vrací stav, hlavičky a JSON */
const webmention = async ( env, fields, { now = T0, host = SITE, contentType = 'application/x-www-form-urlencoded', method = 'POST', body = null } = {} ) => {
	const init = { method, headers: { 'Content-Type': contentType } };
	if ( method === 'POST' ) {
		init.body = body ?? new URLSearchParams( fields ).toString();
	}
	const response = await handleWebmentionRequest( { request: new Request( host + '/api/webmention', init ), env }, { now } );
	return { status: response.status, headers: response.headers, body: response.status === 204 ? null : await response.json() };
};

/** Tělo pingback.ping, jak ho posílá WordPress (IXR) */
const pingbackXml = ( source, target ) => `<?xml version="1.0"?>
<methodCall>
<methodName>pingback.ping</methodName>
<params>
<param><value><string>${ source }</string></value></param>
<param><value><string>${ target }</string></value></param>
</params></methodCall>
`;

/** POST na /api/pingback; vrací stav, text a fault (kód) nebo řetězec odpovědi */
const pingback = async ( env, xml, { now = T0, host = SITE, method = 'POST' } = {} ) => {
	const response = await handlePingbackRequest( { request: new Request( host + '/api/pingback', { method, headers: { 'Content-Type': 'text/xml' }, ...( method === 'POST' ? { body: xml } : {} ) } ), env }, { now } );
	const text = await response.text();
	const fault = /<name>faultCode<\/name><value><int>(-?\d+)<\/int>/.exec( text );
	const value = /<params><param><value><string>([\s\S]*?)<\/string>/.exec( text );
	return { status: response.status, text, contentType: response.headers.get( 'content-type' ), fault: fault ? Number( fault[ 1 ] ) : null, value: value ? value[ 1 ] : null };
};

const rows = ( database ) => database.prepare( 'SELECT id, source, target, kind, source_host, received_at, updated_at, count FROM mentions ORDER BY id' ).all().map( ( row ) => ( { ...row } ) );

// -----------------------------------------------------------------------------------------------------------------------------
// Adresy a stránka cíle

test( 'nastavení z MENTIONS_ORIGIN, adresy zdroje a cíle', () => {
	assert.equal( configOf( {} ), null );
	assert.equal( configOf( { [ ORIGIN_VARIABLE ]: '' } ), null );
	for ( const invalid of [ 'http://web.example.cz', 'https://web.example.cz/blog/', 'https://user:x@web.example.cz', 'ftp://web.example.cz', 'nic', 'https://web.example.cz/?x=1' ] ) {
		assert.equal( configOf( { [ ORIGIN_VARIABLE ]: invalid } ), null, invalid );
	}
	assert.deepEqual( configOf( { [ ORIGIN_VARIABLE ]: 'https://Web.Example.cz/' } ), { origin: SITE, host: 'web.example.cz', webmention: SITE + '/api/webmention', pingback: SITE + '/api/pingback' } );
	assert.equal( configOf( { [ ORIGIN_VARIABLE ]: 'http://localhost:8788' } )?.origin, 'http://localhost:8788', 'wrangler pages dev' );

	const config = configOf( { [ ORIGIN_VARIABLE ]: SITE } );
	assert.deepEqual( targetOf( config, 'http://web.example.cz/clanek/#komentare' ), { url: SITE + '/clanek/', path: '/clanek/' }, 'http:// i fragment – stejný cíl s hlavní adresou' );
	assert.deepEqual( targetOf( config, ' https://WEB.example.cz/clanek/?utm_source=x ' ), { url: SITE + '/clanek/?utm_source=x', path: '/clanek/' } );
	for ( const invalid of [ 'https://jiny.example.cz/clanek/', 'https://web.example.cz:8443/clanek/', 'javascript:alert(1)', '/clanek/', 'https://u:p@web.example.cz/', 'https://web.example.cz/a b', 42, null ] ) {
		assert.equal( targetOf( config, invalid ), null, String( invalid ) );
	}
	assert.equal( urlOf( 'https://zdroj.example/' + 'a'.repeat( MAX_URL_LENGTH ) ), null, 'příliš dlouhá adresa' );
	assert.equal( urlOf( 'https://zdroj.example/clanek#x' )?.href, 'https://zdroj.example/clanek' );
	assert.equal( urlOf( 'https://zdroj.example/\u0000' ), null );
} );

test( '<link rel="webmention"> v hlavičce stránky', () => {
	for ( const html of [
		'<link rel="webmention" href="/api/webmention">',
		'<link href="/api/webmention" rel="webmention">',
		'<LINK REL="Webmention" HREF="/x">',
		'<link rel=webmention href=/api/webmention>',
		'<link rel="me webmention" href="/x">',
		"<link title='a > b' rel='webmention' href='/x'>",
	] ) {
		assert.equal( hasWebmentionLink( html ), true, html );
	}
	for ( const html of [
		'<link rel="pingback" href="/api/pingback">',
		'<link rel="webmentions" href="/x">',
		'<link rel="x-webmention" href="/x">',
		'<a rel="webmention" href="/x">',
		'<link title="rel=webmention" href="/x">',
		'<meta name="webmention" content="x">',
	] ) {
		assert.equal( hasWebmentionLink( html ), false, html );
	}
} );

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/webmention

test( 'Webmention: vypnuto, metoda, adresa, typ a velikost těla', { skip }, async () => {
	const { d1 } = await createD1();
	const env = baseEnv( d1 );
	const fields = { source: 'https://zdroj.example/clanek', target: SITE + '/clanek/' };
	assert.deepEqual( ( await webmention( { DB: d1 }, fields ) ).body.error, ERRORS.NOT_CONFIGURED );
	assert.equal( ( await webmention( { DB: d1 }, fields ) ).status, 404 );
	const preflight = await webmention( env, fields, { method: 'OPTIONS' } );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'access-control-allow-origin' ), '*' );
	const get = await webmention( env, fields, { method: 'GET' } );
	assert.deepEqual( [ get.status, get.body.error, get.headers.get( 'allow' ) ], [ 405, ERRORS.METHOD, 'POST' ] );
	const pagesDev = await webmention( env, fields, { host: PAGES_DEV } );
	assert.deepEqual( [ pagesDev.status, pagesDev.body.error ], [ 403, ERRORS.WRONG_HOST ], 'na .pages.dev neplatí pravidla zóny – tam se nepřijímá' );
	assert.equal( ( await webmention( env, fields, { host: 'http://localhost:8788' } ) ).status, 202, 'wrangler pages dev' );
	const json = await webmention( env, fields, { contentType: 'application/json', body: JSON.stringify( fields ) } );
	assert.deepEqual( [ json.status, json.body.error ], [ 415, ERRORS.CONTENT_TYPE ] );
	const large = await webmention( env, null, { body: 'source=' + 'a'.repeat( MAX_FORM_BYTES ) } );
	assert.deepEqual( [ large.status, large.body.error ], [ 413, ERRORS.TOO_LARGE ] );
	assert.equal( ( await webmention( env, fields, { contentType: 'application/x-www-form-urlencoded; charset=utf-8' } ) ).status, 202, 'parametr charset nevadí' );
} );

test( 'Webmention: kontrola zdroje a cíle, stránka cíle z ASSETS', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const cases = [
		[ { target: SITE + '/clanek/' }, ERRORS.INVALID_SOURCE ],
		[ { source: 'https://zdroj.example/a' }, ERRORS.INVALID_TARGET ],
		[ { source: 'ftp://zdroj.example/a', target: SITE + '/clanek/' }, ERRORS.INVALID_SOURCE ],
		[ { source: 'https://zdroj.example/a', target: 'https://jiny.example/clanek/' }, ERRORS.INVALID_TARGET ],
		[ { source: SITE + '/druhy/', target: SITE + '/clanek/' }, ERRORS.INVALID_SOURCE ],
		[ { source: SITE + '/clanek/', target: SITE + '/clanek/' }, ERRORS.SAME_URL ],
		[ { source: 'https://zdroj.example/a', target: SITE + '/neni/' }, ERRORS.TARGET_NOT_FOUND ],
		[ { source: 'https://zdroj.example/a', target: SITE + '/zavreny/' }, ERRORS.TARGET_NOT_SUPPORTED ],
		[ { source: 'https://zdroj.example/a', target: SITE + '/obrazek.png' }, ERRORS.TARGET_NOT_SUPPORTED ],
	];
	for ( const [ fields, error ] of cases ) {
		const result = await webmention( env, fields );
		assert.deepEqual( [ result.status, result.body.error ], [ 400, error ], JSON.stringify( fields ) );
	}
	assert.deepEqual( rows( database ), [], 'nic neplatného se neuložilo' );

	const redirected = await webmention( env, { source: 'https://zdroj.example/a#odstavec', target: 'http://web.example.cz/clanek' } );
	assert.equal( redirected.status, 202, '/clanek → 308 /clanek/' );
	assert.equal( redirected.body.status, 'accepted' );
	assert.deepEqual( env.ASSETS.requests.slice( -2 ), [ '/clanek', '/clanek/' ] );
	assert.deepEqual( rows( database ), [ { id: 1, source: 'https://zdroj.example/a', target: SITE + '/clanek', kind: KINDS.WEBMENTION, source_host: 'zdroj.example', received_at: T0, updated_at: T0, count: 1 } ] );

	const external = await webmention( { ...env, ASSETS: createAssets( { '/stary/': null, '/stary': null } ) }, { source: 'https://zdroj.example/b', target: SITE + '/presun' } );
	assert.equal( external.status, 400 );
	const outside = { fetch: async () => new Response( null, { status: 301, headers: { Location: 'https://jiny.example/clanek/' } } ) };
	assert.equal( ( await webmention( { ...env, ASSETS: outside }, { source: 'https://zdroj.example/c', target: SITE + '/presunuty/' } ) ).body.error, ERRORS.TARGET_NOT_FOUND, 'přesměrování mimo web' );

	const noDb = await webmention( { ...env, DB: undefined }, { source: 'https://zdroj.example/d', target: SITE + '/clanek/' } );
	assert.deepEqual( [ noDb.status, noDb.body.error ], [ 503, ERRORS.SERVER_MISCONFIGURED ] );
	const noAssets = await webmention( { ...env, ASSETS: undefined }, { source: 'https://zdroj.example/d', target: SITE + '/clanek/' } );
	assert.deepEqual( [ noAssets.status, noAssets.body.error ], [ 503, ERRORS.SERVER_MISCONFIGURED ] );
	const failing = { prepare: () => ( { bind() { return this; } } ), batch: async () => { throw new Error( 'D1_ERROR: no such table: mentions' ); } };
	const unmigrated = await webmention( { ...env, DB: failing }, { source: 'https://zdroj.example/d', target: SITE + '/clanek/' } );
	assert.deepEqual( [ unmigrated.status, unmigrated.body.error ], [ 503, ERRORS.DATABASE ] );
	assert.match( unmigrated.body.message, /0005_ddt_mentions/ );
} );

test( 'Webmention: opakované oznámení posune čas změny, limity jen pro nové zmínky', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const fields = { source: 'https://zdroj.example/clanek', target: SITE + '/clanek/' };
	assert.equal( ( await webmention( env, fields, { now: T0 } ) ).status, 202 );
	const again = await webmention( env, fields, { now: T0 + 50 } );
	assert.equal( again.status, 202 );
	assert.match( again.body.message, /znovu/ );
	assert.deepEqual( rows( database ).map( ( row ) => [ row.received_at, row.updated_at, row.count ] ), [ [ T0, T0 + 50, 2 ] ] );

	for ( let index = 1; index < HOST_LIMIT; index++ ) {
		assert.equal( ( await webmention( env, { source: `https://zdroj.example/${ index }`, target: SITE + '/clanek/' }, { now: T0 + 60 } ) ).status, 202 );
	}
	const tooMany = await webmention( env, { source: 'https://zdroj.example/navic', target: SITE + '/clanek/' }, { now: T0 + 60 } );
	assert.deepEqual( [ tooMany.status, tooMany.body.error, tooMany.headers.get( 'retry-after' ) ], [ 429, ERRORS.TOO_MANY, '3600' ] );
	assert.equal( ( await webmention( env, fields, { now: T0 + 70 } ) ).status, 202, 'známá zmínka limit nepočítá' );
	assert.equal( ( await webmention( env, { source: 'https://www.ZDROJ.example/navic', target: SITE + '/clanek/' }, { now: T0 + 70 } ) ).status, 202, 'www. je jiná doména' );
	assert.equal( ( await webmention( env, { source: 'https://zdroj.example/navic', target: SITE + '/clanek/' }, { now: T0 + 3700 } ) ).status, 202, 'po hodině zase' );

	const { d1: full, database: fullDatabase } = await createD1();
	const insert = fullDatabase.prepare( 'INSERT INTO mentions ( source, target, kind, source_host, received_at, updated_at ) VALUES ( ?, ?, ?, ?, ?, ? )' );
	for ( let index = 0; index < DAILY_LIMIT; index++ ) {
		insert.run( `https://web${ index }.example/`, SITE + '/clanek/', KINDS.WEBMENTION, `web${ index }.example`, T0, T0 );
	}
	const busy = await webmention( baseEnv( full ), { source: 'https://dalsi.example/', target: SITE + '/clanek/' }, { now: T0 + 10 } );
	assert.deepEqual( [ busy.status, busy.body.error ], [ 503, ERRORS.BUSY ] );
	assert.ok( busy.headers.get( 'retry-after' ) );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/pingback

test( 'pingback: XML-RPC jako WordPress, opakování = fault 48, chyby jako fault', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = baseEnv( d1 );
	const ok = await pingback( env, pingbackXml( 'https://wordpress.example/?p=5&amp;x=1', SITE + '/clanek/' ) );
	assert.equal( ok.status, 200 );
	assert.match( ok.contentType, /^text\/xml/ );
	assert.equal( ok.fault, null );
	assert.match( ok.value, /Pingback přijat/ );
	assert.deepEqual( rows( database ).map( ( row ) => [ row.source, row.target, row.kind ] ), [ [ 'https://wordpress.example/?p=5&x=1', SITE + '/clanek/', KINDS.PINGBACK ] ], 'entity XML dekódované' );
	assert.equal( ( await pingback( env, pingbackXml( 'https://wordpress.example/?p=5&amp;x=1', SITE + '/clanek/' ), { now: T0 + 5 } ) ).fault, FAULTS.ALREADY_REGISTERED );
	assert.equal( rows( database )[ 0 ].updated_at, T0 + 5, 'i opakovaný pingback posune čas – WordPress zdroj ověří znovu' );

	// stejná dvojice dřív jako Webmention: jedna zmínka, druh podle posledního oznámení
	assert.equal( ( await webmention( env, { source: 'https://oba.example/a', target: SITE + '/druhy/' } ) ).status, 202 );
	const both = await pingback( env, pingbackXml( 'https://oba.example/a', SITE + '/druhy/' ) );
	assert.equal( both.fault, null, 'pingback po Webmention není „už přijatý“' );
	assert.deepEqual( rows( database ).filter( ( row ) => row.source === 'https://oba.example/a' ).map( ( row ) => [ row.kind, row.count ] ), [ [ KINDS.PINGBACK, 2 ] ] );

	const cases = [
		[ pingbackXml( 'https://zdroj.example/a', SITE + '/neni/' ), FAULTS.TARGET_NOT_FOUND ],
		[ pingbackXml( 'https://zdroj.example/a', 'https://jiny.example/' ), FAULTS.TARGET_NOT_FOUND ],
		[ pingbackXml( 'https://zdroj.example/a', SITE + '/zavreny/' ), FAULTS.TARGET_NOT_SUPPORTED ],
		[ pingbackXml( SITE + '/druhy/', SITE + '/clanek/' ), FAULTS.SOURCE_NOT_FOUND ],
		[ pingbackXml( 'nesmysl', SITE + '/clanek/' ), FAULTS.SOURCE_NOT_FOUND ],
		[ pingbackXml( SITE + '/clanek/', SITE + '/clanek/' ), FAULTS.TARGET_NOT_SUPPORTED ],
		[ '<?xml version="1.0"?><methodCall><methodName>system.listMethods</methodName><params></params></methodCall>', FAULTS.METHOD_NOT_FOUND ],
		[ '<?xml version="1.0"?><methodCall><methodName>pingback.ping</methodName><params><param><value><string>https://a.example/</string></value></param></params></methodCall>', FAULTS.INVALID_PARAMS ],
		[ '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><methodCall><methodName>pingback.ping</methodName></methodCall>', FAULTS.PARSE_ERROR ],
		[ 'nic', FAULTS.PARSE_ERROR ],
		[ '<methodCall><params></params></methodCall>', FAULTS.INVALID_REQUEST ],
	];
	for ( const [ xml, fault ] of cases ) {
		const result = await pingback( env, xml );
		assert.deepEqual( [ result.status, result.fault ], [ 200, fault ], xml );
	}
	assert.match( ( await pingback( env, pingbackXml( 'https://a.example/<script>', SITE + '/neni/' ) ) ).text, /<string>Stránka cíle/, 'text chyby je escapovaný' );

	const get = await pingback( env, '', { method: 'GET' } );
	assert.deepEqual( [ get.status, get.fault ], [ 405, null ] );
	assert.equal( ( await pingback( { DB: d1 }, pingbackXml( 'https://a.example/', SITE + '/clanek/' ) ) ).status, 404 );
	assert.equal( ( await pingback( env, pingbackXml( 'https://a.example/', SITE + '/clanek/' ), { host: PAGES_DEV } ) ).status, 403 );
	const failing = { prepare: () => ( { bind() { return this; } } ), batch: async () => { throw new Error( 'D1_ERROR: timeout' ); } };
	assert.equal( ( await pingback( { ...env, DB: failing }, pingbackXml( 'https://a.example/', SITE + '/clanek/' ) ) ).fault, FAULTS.UPSTREAM );
} );

test( 'pingback: parametry bez typu, CDATA a číselné entity', () => {
	assert.deepEqual( parseMethodCall( '<methodCall><methodName> pingback.ping </methodName><params><param><value>https://a.example/?x=1&amp;y=&#50;</value></param><param><value><string><![CDATA[https://b.example/<&>]]></string></value></param></params></methodCall>' ), {
		method: 'pingback.ping',
		params: [ 'https://a.example/?x=1&y=2', 'https://b.example/<&>' ],
	} );
	assert.deepEqual( parseMethodCall( '\n<?xml version="1.0"?>\n\t<methodCall>\n<methodName>\n\tpingback.ping\n</methodName>\n<params>\n<param>\n\t<value>\n<string>a</string>\n</value>\n</param>\n<param><value></value></param>\n</params>\n</methodCall>\n' ), {
		method: 'pingback.ping',
		params: [ 'a', '' ],
	}, 'mezery a zalomení mezi značkami' );
	for ( const name of [ '', ' ', 'x'.repeat( 101 ) ] ) {
		assert.throws( () => parseMethodCall( `<methodCall><methodName>${ name }</methodName></methodCall>` ), { code: FAULTS.INVALID_REQUEST }, `methodName „${ name.slice( 0, 5 ) }“` );
	}
} );

test( 'pingback: rozbor úmyslně připravené zprávy trvá úměrně její délce', () => { // [2026-12-26] výrazy s „\s*“ rostly s druhou mocninou délky (našel CodeQL)
	const messages = {
		'samé tabulátory': '\t'.repeat( 200000 ),
		'tabulátory za hlavičkou XML': '<?xml version="1.0"?>' + '\t'.repeat( 200000 ),
		'tabulátory v názvu metody': '<methodCall><methodName>;' + '\t'.repeat( 200000 ) + '</methodCall>',
		'neukončené parametry': '<methodCall><methodName>a</methodName>' + '<param><value>a'.repeat( 60000 ) + '</methodCall>',
		'neukončené hodnoty': '<methodCall><methodName>a</methodName><param><value>' + '</value>\t'.repeat( 60000 ) + '</methodCall>',
		'neukončené typy': '<methodCall><methodName>a</methodName><param><value><string>' + '</string>\t'.repeat( 60000 ) + '</value></param></methodCall>',
	};
	for ( const [ label, message ] of Object.entries( messages ) ) {
		const start = performance.now();
		try {
			parseMethodCall( message );
		} catch ( error ) {
			assert.ok( [ FAULTS.PARSE_ERROR, FAULTS.INVALID_REQUEST ].includes( error.code ), label );
		}
		assert.ok( performance.now() - start < 1000, `${ label }: ${ Math.round( performance.now() - start ) } ms` );
	}
} );

// -----------------------------------------------------------------------------------------------------------------------------
// GET /api/mentions – pro WordPress

const wordpressKeys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const WORDPRESS_PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', wordpressKeys.publicKey ) );

/** Token podepsaný „WordPressem“ (JWT EdDSA jako \FUNCTIONS\ANALYTICS\createToken()) */
const wordpressToken = async ( scope, { now = T0, aud = PAGES_DEV } = {} ) => {
	const encode = ( object ) => toBase64Url( new TextEncoder().encode( JSON.stringify( object ) ) );
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'https://wp.example.cz', aud, scope, sub: '1', iat: now, exp: now + 300, account: '', project: 'projekt', database: '', repository: '' } );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, wordpressKeys.privateKey, new TextEncoder().encode( input ) ) );
};

const adminCall = async ( query, { env, scope = TOKEN_SCOPE, now = T0, method = 'GET' } ) => {
	const headers = scope ? { Authorization: 'Bearer ' + await wordpressToken( scope, { now } ) } : {};
	const response = await handleMentionsRequest( { request: new Request( PAGES_DEV + '/api/mentions' + query, { method, headers } ), env: { WORDPRESS_PUBLIC_KEY, ...env } }, { now } );
	return { status: response.status, headers: response.headers, body: response.status === 204 ? null : await response.json() };
};

test( '/api/mentions: CORS, metoda, token se správným scope, zapnuto, vazba a migrace', { skip }, async () => {
	const { d1 } = await createD1();
	const env = baseEnv( d1 );
	const preflight = await adminCall( '', { env, method: 'OPTIONS', scope: null } );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'access-control-allow-headers' ), 'Authorization' );
	assert.equal( ( await adminCall( '', { env, method: 'POST' } ) ).status, 405 );
	const anonymous = await adminCall( '', { env, scope: null } );
	assert.deepEqual( [ anonymous.status, anonymous.body.error ], [ 401, 'unauthenticated' ] );
	assert.equal( anonymous.headers.get( 'access-control-allow-origin' ), '*', 'chybu přečte i modul ve WordPressu' );
	const foreign = await adminCall( '', { env, scope: DASHBOARD_SCOPE } );
	assert.deepEqual( [ foreign.status, foreign.body.error ], [ 401, 'invalid-token' ], 'token nástěnky tu neplatí' );
	const disabled = await adminCall( '', { env: { DB: d1 } } );
	assert.deepEqual( [ disabled.status, disabled.body.error ], [ 404, ERRORS.NOT_CONFIGURED ] );
	const unbound = await adminCall( '', { env: { ...env, DB: undefined } } );
	assert.deepEqual( [ unbound.status, unbound.body.error ], [ 500, 'server-misconfigured' ] );
	const failing = { prepare: () => ( { bind() { return this; }, all: async () => { throw new Error( 'D1_ERROR: no such table: mentions' ); } } ) };
	const unmigrated = await adminCall( '', { env: { ...env, DB: failing } } );
	assert.deepEqual( [ unmigrated.status, unmigrated.body.error ], [ 500, 'database' ] );
	assert.match( unmigrated.body.message, /0005_ddt_mentions/ );
	const empty = await adminCall( '', { env } );
	assert.equal( empty.status, 200 );
	assert.deepEqual( { ...empty.body, generatedAt: undefined }, { version: 1, generatedAt: undefined, origin: SITE, items: [], next: { since: 0, after: 0 }, more: false } );
	assert.deepEqual( cursorOf( new URLSearchParams( 'since=-5&after=x&limit=999' ) ), { since: 0, after: 0, limit: MAX_LIMIT } );
	assert.deepEqual( cursorOf( new URLSearchParams( 'since=10&after=3&limit=0' ) ), { since: 10, after: 3, limit: DEFAULT_LIMIT } );
} );

test( '/api/mentions: od nejstarší změny po stránkách, čerstvé až příště, opakované oznámení znovu', { skip }, async () => {
	const { d1 } = await createD1();
	const env = baseEnv( d1 );
	assert.equal( ( await webmention( env, { source: 'https://a.example/1', target: SITE + '/clanek/' }, { now: T0 } ) ).status, 202 );
	assert.equal( ( await pingback( env, pingbackXml( 'https://b.example/2', SITE + '/clanek/' ), { now: T0 } ) ).fault, null );
	assert.equal( ( await webmention( env, { source: 'https://c.example/3', target: SITE + '/druhy/' }, { now: T0 + 10 } ) ).status, 202 );

	const first = await adminCall( '?limit=2', { env, now: T0 + 20 } );
	assert.equal( first.status, 200 );
	assert.equal( first.body.more, true );
	assert.deepEqual( first.body.items, [
		{ id: 1, kind: KINDS.WEBMENTION, source: 'https://a.example/1', target: SITE + '/clanek/', receivedAt: T0, updatedAt: T0, count: 1 },
		{ id: 2, kind: KINDS.PINGBACK, source: 'https://b.example/2', target: SITE + '/clanek/', receivedAt: T0, updatedAt: T0, count: 1 },
	] );
	assert.deepEqual( first.body.next, { since: T0, after: 2 } );
	const second = await adminCall( `?limit=2&since=${ first.body.next.since }&after=${ first.body.next.after }`, { env, now: T0 + 20 } );
	assert.deepEqual( [ second.body.items.map( ( item ) => item.id ), second.body.more ], [ [ 3 ], false ] );

	assert.equal( ( await webmention( env, { source: 'https://a.example/1', target: SITE + '/clanek/' }, { now: T0 + 30 } ) ).status, 202 );
	const fresh = await adminCall( `?since=${ second.body.next.since }&after=${ second.body.next.after }`, { env, now: T0 + 30 + SETTLE_SECONDS - 1 } );
	assert.deepEqual( fresh.body.items, [], 'změna z poslední chvíle počká' );
	const settled = await adminCall( `?since=${ second.body.next.since }&after=${ second.body.next.after }`, { env, now: T0 + 30 + SETTLE_SECONDS } );
	assert.deepEqual( settled.body.items.map( ( item ) => [ item.id, item.updatedAt, item.count ] ), [ [ 1, T0 + 30, 2 ] ], 'opakované oznámení přijde znovu' );
} );
