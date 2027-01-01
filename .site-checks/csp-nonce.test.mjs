/**
* [2026-12-04] Testy Content-Security-Policy s nonce (functions/_lib/csp-nonce.js, middleware functions/_middleware.js):
* režim a hashe z proměnných, politika, které požadavky jsou stránky, podmínky požadavku, hlavičky odpovědi a které
* prvky dostanou nonce. HTMLRewriter Cloudflare v Node není – handleRequest() dostane náhradu, která jen zaznamená
* obsluhy prvků; ty se pak zavolají na testovacích prvcích. Skutečné přepsání HTML ověřuje wrangler pages dev (README
* functions/, „Content-Security-Policy s nonce“).
* [2026-12-23] + report-uri a report-to s příjmem hlášení prohlížečů (BROWSER_REPORTS_ORIGIN, functions/_lib/browser-reports.js).
* [2026-12-26] + frame-ancestors z _headers zůstane vedle politiky s nonce.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test csp-nonce.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	HASHES_VARIABLE,
	HEADERS,
	MAX_ATTRIBUTE_HASHES,
	MODE_ENFORCE,
	MODE_REPORT_ONLY,
	MODE_VARIABLE,
	NONCE_BYTES,
	REPORTING_HEADER,
	SKIP_VARIABLE,
	attributeHashesOf,
	createNonce,
	frameAncestorsOf,
	handleRequest,
	headersWithPolicy,
	isHtmlResponse,
	isPageRequest,
	modeOf,
	needsNonce,
	policyFor,
	reportingEndpointsFor,
	unconditionalRequest,
} from '../functions/_lib/csp-nonce.js';
import { ORIGIN_VARIABLE } from '../functions/_lib/browser-reports.js';

const ORIGIN = 'https://web.example.cz';
const HASH_A = 'sha256-cyUO1k+hAQiQKfd/8W24XDAtnBmAP8d8Xt+dJpcnxgI=';
const HASH_B = 'sha256-zy0L9B0j/2jI6Vna1R+2wuNg1FoaWW+mjF+zsPiG0qU=';

/** HTMLRewriter jen pro testy: zaznamená obsluhy podle selektoru a odpověď vrátí beze změny */
class FakeRewriter
{
	static last = null;
	handlers = {};
	constructor () { FakeRewriter.last = this; }
	on ( selector, handler ) { this.handlers[ selector ] = handler; return this; }
	transform ( response ) { this.response = response; return response; }
}

/** prvek pro obsluhu HTMLRewriteru */
const element = ( attributes = {} ) => ( {
	attributes: { ...attributes },
	getAttribute ( name ) { return this.attributes[ name ] ?? null; },
	setAttribute ( name, value ) { this.attributes[ name ] = value; },
} );

const htmlResponse = ( init = {} ) => new Response( '<!doctype html><title>x</title>', {
	status: 200,
	headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"abc"', 'Last-Modified': 'Thu, 01 Jan 2026 00:00:00 GMT', 'Content-Length': '31', 'Cache-Control': 'public, max-age=60' },
	...init,
} );

/** kontext Pages Functions: next() zaznamená požadavek, se kterým byl zavolán */
const contextOf = ( path, { env = { [ MODE_VARIABLE ]: MODE_ENFORCE, [ HASHES_VARIABLE ]: HASH_A }, method = 'GET', headers = {}, response = htmlResponse() } = {} ) => {
	const context = {
		request: new Request( ORIGIN + path, { method, headers } ),
		env,
		nextCalls: [],
		next ( input ) {
			context.nextCalls.push( input );
			return Promise.resolve( typeof response === 'function' ? response() : response );
		},
	};
	return context;
};

test( 'režim z proměnné CSP_NONCE', () => {
	assert.equal( modeOf( { [ MODE_VARIABLE ]: MODE_ENFORCE } ), MODE_ENFORCE );
	assert.equal( modeOf( { [ MODE_VARIABLE ]: ' Report-Only ' } ), MODE_REPORT_ONLY );
	assert.equal( modeOf( { [ MODE_VARIABLE ]: 'off' } ), null );
	assert.equal( modeOf( { [ MODE_VARIABLE ]: 'toString' } ), null ); // vlastnost prototypu není režim
	assert.equal( modeOf( {} ), null );
	assert.equal( modeOf( undefined ), null );
	assert.deepEqual( Object.keys( HEADERS ).sort(), [ MODE_ENFORCE, MODE_REPORT_ONLY ].sort() );
} );

test( 'hashe atributů: jen platné, bez opakování, s uvozovkami i bez, nejvýš MAX_ATTRIBUTE_HASHES', () => {
	assert.deepEqual( attributeHashesOf( { [ HASHES_VARIABLE ]: `${ HASH_A } '${ HASH_B }',${ HASH_A } sha1-xyz= nonce-abc 'unsafe-inline'` } ), [ HASH_A, HASH_B ] );
	assert.deepEqual( attributeHashesOf( {} ), [] );
	const many = Array.from( { length: MAX_ATTRIBUTE_HASHES + 5 }, ( _, i ) => 'sha256-' + btoa( String( i ).padStart( 32, '0' ) ) );
	assert.equal( attributeHashesOf( { [ HASHES_VARIABLE ]: many.join( ' ' ) } ).length, MAX_ATTRIBUTE_HASHES );
} );

test( 'nonce: base64 ze NONCE_BYTES náhodných bajtů, pokaždé jiný', () => {
	const nonces = new Set( Array.from( { length: 50 }, createNonce ) );
	assert.equal( nonces.size, 50 );
	for ( const nonce of nonces ) {
		assert.match( nonce, /^[A-Za-z0-9+/]+={0,2}$/ );
		assert.equal( atob( nonce ).length, NONCE_BYTES );
	}
} );

test( 'politika: nonce + strict-dynamic, hashe jen s unsafe-hashes, styly self + nonce', () => {
	const policy = policyFor( 'N0nce==', [ HASH_A ] );
	const directives = Object.fromEntries( policy.split( '; ' ).map( ( part ) => [ part.split( ' ' )[0], part.split( ' ' ).slice( 1 ) ] ) );
	assert.deepEqual( directives[ 'script-src' ], [ "'nonce-N0nce=='", "'strict-dynamic'", "'unsafe-hashes'", `'${ HASH_A }'`, 'https:', "'unsafe-inline'" ] );
	assert.deepEqual( directives[ 'style-src' ], [ "'self'", "'nonce-N0nce=='" ] );
	assert.deepEqual( directives[ 'style-src-attr' ], [ "'unsafe-inline'" ] );
	assert.deepEqual( directives[ 'object-src' ], [ "'none'" ] );
	assert.deepEqual( directives[ 'base-uri' ], [ "'self'" ] );
	assert.ok( !policyFor( 'N0nce==' ).includes( 'unsafe-hashes' ), 'bez hashů ani unsafe-hashes' );
	assert.ok( !policy.includes( 'report-' ), 'bez příjmu hlášení ani report-uri a report-to' );
} );

test( '[2026-12-23] politika s příjmem hlášení: report-uri (Firefox) i report-to default', () => {
	const policy = policyFor( 'N0nce==', [], ORIGIN + '/api/browser-reports' );
	assert.ok( policy.endsWith( `; report-uri ${ ORIGIN }/api/browser-reports; report-to default` ), policy );
	assert.equal( policyFor( 'N0nce==', [], '' ), policyFor( 'N0nce==' ) );
	assert.equal( reportingEndpointsFor( ORIGIN + '/api/browser-reports' ), `default="${ ORIGIN }/api/browser-reports"` );
} );

test( 'stránky: složka, .html a adresa bez přípony; ne API, soubory ani POST', () => {
	const page = ( path, method = 'GET' ) => isPageRequest( new Request( ORIGIN + path, { method } ) );
	assert.ok( page( '/' ) );
	assert.ok( page( '/o-csp-v-2020/' ) );
	assert.ok( page( '/404.html' ) );
	assert.ok( page( '/style-switch' ) ); // Pages přesměruje na /style-switch/
	assert.ok( page( '/tag/veda/', 'HEAD' ) );
	assert.ok( !page( '/', 'POST' ) );
	assert.ok( !page( '/api/auth/session' ) );
	assert.ok( !page( '/feed/index.xml' ) );
	assert.ok( !page( '/wp-content/themes/domdocument-template/css/main.css' ) );
	assert.ok( !page( '/favicon.ico' ) );
} );

test( 'stránka se načte bez podmínek (304 ani část by k novému nonce nepasovaly)', () => {
	const request = unconditionalRequest( new Request( ORIGIN + '/', { headers: { 'If-None-Match': '"abc"', 'If-Modified-Since': 'x', Range: 'bytes=0-10', 'If-Range': '"abc"', Accept: 'text/html' } } ) );
	for ( const name of [ 'If-None-Match', 'If-Modified-Since', 'Range', 'If-Range' ] ) {
		assert.equal( request.headers.get( name ), null, name );
	}
	assert.equal( request.headers.get( 'Accept' ), 'text/html' );
	assert.equal( request.url, ORIGIN + '/' );
} );

test( 'HTML podle Content-Type', () => {
	assert.ok( isHtmlResponse( htmlResponse() ) );
	assert.ok( !isHtmlResponse( new Response( '{}', { headers: { 'Content-Type': 'application/json' } } ) ) );
	assert.ok( !isHtmlResponse( new Response( null, { status: 308, headers: { Location: '/x/' } } ) ) );
} );

test( 'nonce u <link>: styl, přednačtení, modul – ne ikona, RSS ani preconnect', () => {
	for ( const rel of [ 'stylesheet', 'alternate stylesheet', 'Preload', 'modulepreload' ] ) {
		assert.ok( needsNonce( rel ), rel );
	}
	for ( const rel of [ 'icon', 'alternate', 'preconnect', 'manifest', '', null ] ) {
		assert.ok( !needsNonce( rel ), String( rel ) );
	}
} );

test( 'hlavičky stránky: politika podle režimu, bez validátorů a délky, ostatní zůstanou', () => {
	const original = new Headers( htmlResponse().headers );
	original.set( HEADERS[ MODE_ENFORCE ], "script-src 'none'" );
	const enforce = headersWithPolicy( original, MODE_ENFORCE, 'P' );
	assert.equal( enforce.get( 'Content-Security-Policy' ), 'P' );
	assert.equal( enforce.get( 'Content-Security-Policy-Report-Only' ), null );
	assert.equal( enforce.get( 'ETag' ), null );
	assert.equal( enforce.get( 'Last-Modified' ), null );
	assert.equal( enforce.get( 'Content-Length' ), null );
	assert.equal( enforce.get( 'Cache-Control' ), 'public, max-age=60' );
	const report = headersWithPolicy( original, MODE_REPORT_ONLY, 'P' );
	assert.equal( report.get( 'Content-Security-Policy-Report-Only' ), 'P' );
	assert.equal( report.get( 'Content-Security-Policy' ), null, 'jen jedna politika' );
} );

test( '[2026-12-26] frame-ancestors z politiky v _headers: víc politik, velikost písmen, první výskyt, bez opakování', () => {
	const directives = ( value ) => frameAncestorsOf( new Headers( value === null ? {} : { 'Content-Security-Policy': value } ) );
	assert.deepEqual( directives( null ), [] );
	assert.deepEqual( directives( '' ), [] );
	assert.deepEqual( directives( "script-src 'none'; report-uri /frame-ancestors" ), [] );
	assert.deepEqual( directives( "frame-ancestors 'none'" ), [ "frame-ancestors 'none'" ] );
	assert.deepEqual( directives( "default-src 'self' ;  Frame-Ancestors  'self'   https://a.example;frame-ancestors *" ), [ "frame-ancestors 'self' https://a.example" ] );
	assert.deepEqual( directives( "frame-ancestors 'self', script-src x, frame-ancestors 'none', frame-ancestors 'self'" ), [ "frame-ancestors 'self'", "frame-ancestors 'none'" ] );
	assert.deepEqual( directives( 'frame-ancestors' ), [ 'frame-ancestors' ], 'bez zdrojů = nikdo' );
	assert.deepEqual( frameAncestorsOf( new Headers( { 'Content-Security-Policy-Report-Only': "frame-ancestors 'none'" } ) ), [], 'jen hlášená politika nic nezakazuje' );
} );

test( '[2026-12-26] hlavičky stránky se zákazem rámů: zůstane vynucovaný v obou režimech, ostatní direktivy z _headers ne', () => {
	const original = new Headers( htmlResponse().headers );
	original.set( 'Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; script-src 'none'" );
	original.set( 'X-Frame-Options', 'DENY' );
	const enforce = headersWithPolicy( original, MODE_ENFORCE, 'P' );
	assert.equal( enforce.get( 'Content-Security-Policy' ), "P, frame-ancestors 'none'" );
	assert.equal( enforce.get( 'X-Frame-Options' ), 'DENY' );
	const report = headersWithPolicy( original, MODE_REPORT_ONLY, 'P' );
	assert.equal( report.get( 'Content-Security-Policy-Report-Only' ), 'P' );
	assert.equal( report.get( 'Content-Security-Policy' ), "frame-ancestors 'none'", 'zákaz rámů se nejen hlásí' );
	assert.equal( headersWithPolicy( enforce, MODE_ENFORCE, 'Q' ).get( 'Content-Security-Policy' ), "Q, frame-ancestors 'none'", 'opakované použití nic nepřidá' );
} );

test( 'middleware: stránka dostane nonce v hlavičce i v prvcích', async () => {
	const context = contextOf( '/o-csp-v-2020/', { headers: { 'If-None-Match': '"abc"' } } );
	const response = await handleRequest( context, FakeRewriter );
	assert.equal( context.nextCalls.length, 1 );
	assert.equal( context.nextCalls[0].headers.get( 'If-None-Match' ), null, 'next() bez podmínky' );
	const policy = response.headers.get( 'Content-Security-Policy' );
	const nonce = policy.match( /'nonce-([^']+)'/ )[1];
	assert.ok( policy.includes( `'${ HASH_A }'` ) );
	assert.equal( response.headers.get( 'ETag' ), null );
	assert.equal( response.status, 200 );
	const handlers = FakeRewriter.last.handlers;
	assert.deepEqual( Object.keys( handlers ).sort(), [ 'link', 'script', 'style' ] );
	const script = element( { src: '/a.mjs', nonce: 'stary' } );
	handlers.script.element( script );
	assert.equal( script.attributes.nonce, nonce, 'starý nonce přepsán' );
	const style = element();
	handlers.style.element( style );
	assert.equal( style.attributes.nonce, nonce );
	const sheet = element( { rel: 'alternate stylesheet' } );
	const icon = element( { rel: 'icon' } );
	handlers.link.element( sheet );
	handlers.link.element( icon );
	assert.equal( sheet.attributes.nonce, nonce );
	assert.equal( icon.attributes.nonce, undefined );
} );

test( '[2026-12-26] middleware: stránka povolení aplikace má politiku s nonce i zákaz rámů z _headers', async () => {
	const page = () => {
		const response = htmlResponse();
		response.headers.set( 'Content-Security-Policy', "frame-ancestors 'none'" ); // \VARS\MICROPUB::CONSENT_HEADERS
		return response;
	};
	const policies = ( await handleRequest( contextOf( '/povoleni-aplikace/', { response: page } ), FakeRewriter ) ).headers.get( 'Content-Security-Policy' ).split( ', ' );
	assert.equal( policies.length, 2 );
	assert.match( policies[0], /^script-src 'nonce-/ );
	assert.equal( policies[1], "frame-ancestors 'none'" );
	const report = await handleRequest( contextOf( '/povoleni-aplikace/', { env: { [ MODE_VARIABLE ]: MODE_REPORT_ONLY }, response: page } ), FakeRewriter );
	assert.equal( report.headers.get( 'Content-Security-Policy' ), "frame-ancestors 'none'" );
	assert.match( report.headers.get( 'Content-Security-Policy-Report-Only' ), /^script-src 'nonce-/ );
} );

test( 'middleware: režim jen hlásit, 404 i HEAD', async () => {
	const report = await handleRequest( contextOf( '/', { env: { [ MODE_VARIABLE ]: MODE_REPORT_ONLY } } ), FakeRewriter );
	assert.ok( report.headers.get( 'Content-Security-Policy-Report-Only' ).startsWith( "script-src 'nonce-" ) );
	assert.equal( report.headers.get( 'Content-Security-Policy' ), null );
	const notFound = await handleRequest( contextOf( '/neni/', { response: htmlResponse( { status: 404 } ) } ), FakeRewriter );
	assert.equal( notFound.status, 404 );
	assert.ok( notFound.headers.get( 'Content-Security-Policy' ) );
	const head = await handleRequest( contextOf( '/', { method: 'HEAD', response: htmlResponse( { status: 200, body: null } ) } ), FakeRewriter );
	assert.ok( head.headers.get( 'Content-Security-Policy' ) );
	assert.equal( head.headers.get( REPORTING_HEADER ), null, 'bez příjmu hlášení ani Reporting-Endpoints' );
} );

test( '[2026-12-23] middleware s příjmem hlášení: Reporting-Endpoints jednou, politika hlásí na hlavní adresu', async () => {
	const original = htmlResponse();
	original.headers.set( REPORTING_HEADER, `default="${ ORIGIN }/api/browser-reports"` ); // stejná hodnota z _headers
	const response = await handleRequest( contextOf( '/', { env: { [ MODE_VARIABLE ]: MODE_REPORT_ONLY, [ ORIGIN_VARIABLE ]: ORIGIN }, response: original } ), FakeRewriter );
	assert.equal( response.headers.get( REPORTING_HEADER ), `default="${ ORIGIN }/api/browser-reports"` );
	assert.ok( response.headers.get( 'Content-Security-Policy-Report-Only' ).endsWith( `report-uri ${ ORIGIN }/api/browser-reports; report-to default` ) );
	const invalid = await handleRequest( contextOf( '/', { env: { [ MODE_VARIABLE ]: MODE_ENFORCE, [ ORIGIN_VARIABLE ]: 'http://web.example.cz' } } ), FakeRewriter );
	assert.ok( !invalid.headers.get( 'Content-Security-Policy' ).includes( 'report-' ), 'jen https' );
	assert.equal( invalid.headers.get( REPORTING_HEADER ), null );
} );

test( '[2026-12-31] middleware: stránky z CSP_NONCE_SKIP odejdou beze změny, ostatní dostanou nonce', async () => {
	const env = { [ MODE_VARIABLE ]: MODE_ENFORCE, [ SKIP_VARIABLE ]: '/slip39/ /%C4%8Dl%C3%A1nek/' };
	for ( const path of [ '/slip39/', '/slip39/?utm_source=web', '/článek/' ] ) {
		const context = contextOf( path, { env, headers: { 'If-None-Match': '"abc"' } } );
		const response = await handleRequest( context, FakeRewriter );
		assert.deepEqual( context.nextCalls, [ undefined ], 'next() s původním požadavkem: ' + path );
		assert.equal( response.headers.get( 'Content-Security-Policy' ), null, path );
		assert.equal( response.headers.get( 'ETag' ), '"abc"', path );
	}
	for ( const [ path, skipped ] of [ [ '/', env ], [ '/slip39', env ], [ '/slip39/dalsi/', env ], [ '/slip39/', { ...env, [ SKIP_VARIABLE ]: '' } ] ] ) {
		const response = await handleRequest( contextOf( path, { env: skipped } ), FakeRewriter );
		assert.match( response.headers.get( 'Content-Security-Policy' ), /'nonce-/, path );
	}
} );

test( 'middleware: API, soubory, přesměrování a vypnutý režim projdou beze změny', async () => {
	const json = new Response( '{}', { headers: { 'Content-Type': 'application/json' } } );
	for ( const [ path, options ] of [
		[ '/api/auth/session', { response: json } ],
		[ '/wp-content/x.css', { response: new Response( 'a{}', { headers: { 'Content-Type': 'text/css', ETag: '"e"' } } ) } ],
		[ '/', { env: {} } ],
		[ '/', { env: { [ MODE_VARIABLE ]: 'off' } } ],
		[ '/', { method: 'POST' } ],
	] ) {
		const context = contextOf( path, options );
		const expected = options.response ?? htmlResponse();
		context.next = ( input ) => { context.nextCalls.push( input ); return Promise.resolve( expected ); };
		const response = await handleRequest( context, FakeRewriter );
		assert.equal( response, expected, path );
		assert.equal( context.nextCalls[0], undefined, 'next() s původním požadavkem: ' + path );
	}
	const redirect = new Response( null, { status: 308, headers: { Location: '/x/' } } );
	const context = contextOf( '/x', { response: redirect } );
	assert.equal( await handleRequest( context, FakeRewriter ), redirect );
	const noRewriter = contextOf( '/' );
	await handleRequest( noRewriter, undefined );
	assert.equal( noRewriter.nextCalls[0], undefined, 'bez HTMLRewriteru (mimo Cloudflare) nic' );
} );
