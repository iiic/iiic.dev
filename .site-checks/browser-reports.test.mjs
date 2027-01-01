/**
* [2026-12-23] Testy hlášení prohlížečů (functions/_lib/browser-reports.js): hlavní adresa z proměnné, rodina prohlížeče,
* úprava hlášení (jen cesty vlastního webu, původ cizích adres, bez parametrů, IP, User-Agent a ukázek kódu), Reporting API
* i report-uri, trasa /api/browser-reports (CORS, typy obsahu, velikost, D1, denní limity, úklid starých dnů) a trasa pro
* WordPress /api/dashboard/browser-reports (token, přehled, kontrola nových hlášení). Databáze D1 v paměti (d1-memory.mjs).
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test browser-reports.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import test from 'node:test';
import assert from 'node:assert/strict';

import { createD1, sqlite } from './d1-memory.mjs';
import {
	ACTION_CLAIM,
	BROWSERS,
	DAILY_LIMIT,
	KEYS_PER_DAY,
	MAX_BODY_BYTES,
	MAX_REPORTS,
	ORIGIN_VARIABLE,
	RESPONSE_VERSION,
	RETENTION_DAYS,
	TOKEN_SCOPE,
	TYPES,
	browserOf,
	dayOf,
	handleDashboardRequest,
	handleReportRequest,
	normalizeReport,
	originOf,
	reportUrlOf,
	reportsOf,
	sourceOf,
	targetOf,
} from '../functions/_lib/browser-reports.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const skip = sqlite ? false : 'Node bez node:sqlite';
const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const T0 = Date.UTC( 2027, 0, 15, 8 ) / 1000;
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0';
const encoder = new TextEncoder();

/** @returns {Object} hlášení CSP ve tvaru Reporting API */
const cspReport = ( overrides = {}, body = {} ) => ( {
	type: 'csp-violation',
	age: 10,
	url: SITE + '/clanek/?utm_source=x#cast',
	user_agent: CHROME,
	body: { documentURL: SITE + '/clanek/?utm_source=x', blockedURL: 'https://cizi.example.com/skript.js?token=tajne', effectiveDirective: 'script-src-elem', disposition: 'enforce', sourceFile: SITE + '/js/main.js?v1', lineNumber: 12, sample: 'alert(document.cookie)', originalPolicy: 'script-src …', referrer: 'https://odkud.example/', statusCode: 200, ...body },
	...overrides,
} );

/** @returns {Request} požadavek s hlášením */
const reportRequest = ( body, { contentType = 'application/reports+json', userAgent = CHROME, method = 'POST', url = SITE + '/api/browser-reports' } = {} ) => new Request( url, {
	method,
	headers: { 'Content-Type': contentType, 'User-Agent': userAgent },
	...( method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify( body ) } : {} ),
} );

/** @returns {Promise<Object[]>} řádky tabulky */
const rows = async ( d1, sql ) => ( await d1.prepare( sql ).all() ).results;

test( 'hlavní adresa z proměnné a adresa příjmu', () => {
	assert.equal( originOf( { [ ORIGIN_VARIABLE ]: SITE } ), SITE );
	assert.equal( originOf( { [ ORIGIN_VARIABLE ]: SITE + '/' } ), SITE );
	assert.equal( originOf( { [ ORIGIN_VARIABLE ]: 'http://web.example.cz' } ), null, 'jen https' );
	assert.equal( originOf( { [ ORIGIN_VARIABLE ]: SITE + '/podslozka' } ), null, 'jen kořen domény' );
	assert.equal( originOf( {} ), null );
	assert.equal( reportUrlOf( { [ ORIGIN_VARIABLE ]: SITE } ), SITE + '/api/browser-reports' );
	assert.equal( reportUrlOf( {} ), '' );
} );

test( 'rodina prohlížeče bez verze', () => {
	assert.equal( browserOf( CHROME ), BROWSERS.CHROME );
	assert.equal( browserOf( CHROME + ' Edg/159.0.0.0' ), BROWSERS.EDGE );
	assert.equal( browserOf( FIREFOX ), BROWSERS.FIREFOX );
	assert.equal( browserOf( 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15' ), BROWSERS.SAFARI );
	assert.equal( browserOf( CHROME + ' OPR/120.0.0.0' ), BROWSERS.OTHER );
	assert.equal( browserOf( '' ), BROWSERS.OTHER );
	assert.equal( browserOf( undefined ), BROWSERS.OTHER );
} );

test( 'zablokovaný zdroj a odkud: klíčová slova, cesta vlastního webu, jen původ cizího', () => {
	assert.equal( targetOf( 'inline', SITE ), 'inline' );
	assert.equal( targetOf( 'EVAL', SITE ), 'eval' );
	assert.equal( targetOf( SITE + '/js/a.js?x=1#y', SITE ), '/js/a.js' );
	assert.equal( targetOf( 'https://cizi.example.com/cesta/s/udaji?email=a@b.cz', SITE ), 'https://cizi.example.com' );
	assert.equal( targetOf( 'data:image/png;base64,AAAA', SITE ), 'data' );
	assert.equal( targetOf( 'wss://chat.example.com/socket', SITE ), 'wss://chat.example.com' );
	assert.equal( targetOf( '', SITE ), '' );
	assert.equal( targetOf( 'nesmysl bez schématu', SITE ), '' );
	assert.equal( sourceOf( SITE + '/js/main.js?v=2', 12, SITE ), '/js/main.js:12' );
	assert.equal( sourceOf( SITE + '/js/main.js', 0, SITE ), '/js/main.js' );
	assert.equal( sourceOf( 'https://cdn.example.net/lib.js', 3, SITE ), 'https://cdn.example.net' );
	assert.equal( sourceOf( 'chrome-extension://abc/x.js', 1, SITE ), '' );
} );

test( 'úprava hlášení: jen vybraná pole, bez parametrů, IP, User-Agent a ukázky kódu', () => {
	const csp = normalizeReport( cspReport(), SITE );
	assert.deepEqual( csp, { type: TYPES.CSP, document: '/clanek/', target: 'https://cizi.example.com', detail: 'script-src-elem', source: '/js/main.js:12', disposition: 'enforce', browser: BROWSERS.CHROME, note: '' } );
	assert.ok( !JSON.stringify( csp ).includes( 'alert' ) && !JSON.stringify( csp ).includes( 'tajne' ) && !JSON.stringify( csp ).includes( 'odkud' ) );
	assert.equal( normalizeReport( cspReport( { url: 'https://jiny.example/' }, { documentURL: 'https://jiny.example/' } ), SITE ), null, 'cizí web' );
	assert.equal( normalizeReport( cspReport( {}, { sourceFile: 'chrome-extension://abcdef/content.js' } ), SITE ), null, 'rozšíření prohlížeče' );
	assert.equal( normalizeReport( cspReport( {}, { blockedURL: 'moz-extension://abc/x.css' } ), SITE ), null );
	const nel = normalizeReport( { type: 'network-error', url: SITE + '/css/main.css?v2', user_agent: CHROME, body: { type: 'http.error', status_code: 503, phase: 'application', server_ip: '203.0.113.7', referrer: SITE + '/', elapsed_time: 120, method: 'GET', protocol: 'h2' } }, SITE );
	assert.deepEqual( nel, { type: TYPES.NETWORK, document: '/css/main.css', target: '', detail: 'http.error 503', source: '', disposition: '', browser: BROWSERS.CHROME, note: '' } );
	assert.ok( !JSON.stringify( nel ).includes( '203.0.113.7' ) );
	assert.equal( normalizeReport( { type: 'network-error', url: SITE + '/', body: { type: 'ok', status_code: 200 } }, SITE ), null, 'úspěšné požadavky se nepočítají' );
	assert.equal( normalizeReport( { type: 'network-error', url: SITE + '/', body: { type: 'dns.name_not_resolved' } }, SITE ).detail, 'dns.name_not_resolved' );
	const deprecation = normalizeReport( { type: 'deprecation', url: SITE + '/', user_agent: CHROME, body: { id: 'UnloadHandler', message: 'Unload event listeners are deprecated.', sourceFile: SITE + '/js/old.js', lineNumber: 4 } }, SITE );
	assert.equal( deprecation.detail, 'UnloadHandler' );
	assert.equal( deprecation.note, 'Unload event listeners are deprecated.' );
	assert.equal( deprecation.source, '/js/old.js:4' );
	assert.equal( normalizeReport( { type: 'crash', url: SITE + '/', body: {} }, SITE ).detail, 'unknown' );
	assert.equal( normalizeReport( { type: 'crash', url: SITE + '/', body: { reason: 'oom' } }, SITE ).detail, 'oom' );
	const integrity = normalizeReport( { type: 'integrity-violation', url: SITE + '/', body: { documentURL: SITE + '/', blockedURL: SITE + '/js/a.js', destination: 'script', reportOnly: true } }, SITE );
	assert.deepEqual( [ integrity.type, integrity.detail, integrity.target, integrity.disposition ], [ TYPES.INTEGRITY, 'script', '/js/a.js', 'report' ] );
	const waict = normalizeReport( { type: 'waict-violation', url: SITE + '/', body: { documentURL: SITE + '/', blockedURL: SITE + '/js/a.js?v2', destination: 'script', reportOnly: false, reason: 'no_manifest_match', disposition: 'enforce', effectiveDirective: 'mode-script' } }, SITE );
	assert.deepEqual( [ waict.type, waict.detail, waict.target, waict.disposition ], [ TYPES.WAICT, 'mode-script no_manifest_match', '/js/a.js', 'enforce' ] );
	const waictWarn = normalizeReport( { type: 'waict-violation', url: SITE + '/', body: { blockedURL: 'inline', reason: 'inline_violation', disposition: 'warn', effectiveDirective: 'mode-inline-js' } }, SITE );
	assert.deepEqual( [ waictWarn.detail, waictWarn.target, waictWarn.disposition ], [ 'mode-inline-js inline_violation', 'inline', 'report' ], 'warn: soubor se načetl' );
	const waictFirefox = normalizeReport( { type: 'integrity-violation', url: SITE + '/', user_agent: FIREFOX, body: { blockedURL: SITE + '/js/a.js', destination: 'script', reportOnly: true, reason: 'missing_from_manifest' } }, SITE );
	assert.deepEqual( [ waictFirefox.type, waictFirefox.detail, waictFirefox.disposition ], [ TYPES.WAICT, 'script missing_from_manifest', 'report' ], 'Firefox hlásí WAICT jako integrity-violation s důvodem' );
	assert.equal( normalizeReport( { type: 'integrity-violation', url: SITE + '/', body: { destination: 'script', reason: null } }, SITE ).type, TYPES.INTEGRITY, 'bez důvodu jde o SRI' );
	assert.equal( normalizeReport( { type: 'permissions-policy-violation', url: SITE + '/', body: { featureId: 'geolocation', disposition: 'enforce' } }, SITE ).detail, 'geolocation' );
	assert.equal( normalizeReport( { type: 'novy-druh', url: SITE + '/x', body: { cokoli: 1 } }, SITE ).type, 'novy-druh', 'neznámý druh se počítá jen podle stránky' );
	assert.equal( normalizeReport( { type: 'Špatný druh', url: SITE + '/' }, SITE ), null );
	assert.equal( normalizeReport( null, SITE ), null );
	assert.equal( normalizeReport( [ 1 ], SITE ), null );
	assert.equal( normalizeReport( cspReport( {}, { effectiveDirective: '<script>' } ), SITE ).detail, '', 'direktiva jen jako token' );
	assert.equal( normalizeReport( cspReport( {}, { disposition: 'cokoli' } ), SITE ).disposition, '' );
} );

test( 'tělo: Reporting API (pole) i report-uri (csp-report)', () => {
	assert.equal( reportsOf( '[{"type":"crash"}]', 'application/reports+json' ).length, 1 );
	assert.equal( reportsOf( 'není json', 'application/reports+json' ), null );
	assert.equal( reportsOf( '[]', 'application/csp-report' ), null, 'report-uri posílá objekt' );
	const legacy = reportsOf( JSON.stringify( { 'csp-report': { 'document-uri': SITE + '/a/', 'blocked-uri': 'inline', 'violated-directive': 'script-src-elem', 'original-policy': 'x', 'source-file': SITE + '/a/', 'line-number': 3, 'script-sample': 'tajné' } } ), 'application/csp-report', FIREFOX );
	assert.equal( legacy.length, 1 );
	const record = normalizeReport( legacy[ 0 ], SITE );
	assert.deepEqual( record, { type: TYPES.CSP, document: '/a/', target: 'inline', detail: 'script-src-elem', source: '/a/:3', disposition: 'enforce', browser: BROWSERS.FIREFOX, note: '' } );
	assert.equal( reportsOf( '{"neco":1}', 'application/json' ), null );
} );

test( 'příjem: vypnutý, CORS, metoda, typ obsahu, velikost, tvar', { skip }, async () => {
	const d1 = ( await createD1() ).d1;
	const env = { [ ORIGIN_VARIABLE ]: SITE, DB: d1 };
	const off = await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env: { DB: d1 } } );
	assert.equal( off.status, 404 );
	assert.equal( ( await off.json() ).error, 'not-configured' );
	const options = await handleReportRequest( { request: new Request( SITE + '/api/browser-reports', { method: 'OPTIONS' } ), env } );
	assert.equal( options.status, 204 );
	assert.equal( options.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( options.headers.get( 'Access-Control-Allow-Headers' ), 'Content-Type' );
	assert.equal( ( await handleReportRequest( { request: reportRequest( null, { method: 'GET' } ), env } ) ).status, 405 );
	assert.equal( ( await handleReportRequest( { request: reportRequest( [ cspReport() ], { contentType: 'text/plain' } ), env } ) ).status, 415 );
	assert.equal( ( await handleReportRequest( { request: reportRequest( 'x'.repeat( MAX_BODY_BYTES + 1 ) ), env } ) ).status, 413 );
	assert.equal( ( await handleReportRequest( { request: reportRequest( '{"x":1}' ), env } ) ).status, 400 );
	assert.equal( ( await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env: { [ ORIGIN_VARIABLE ]: SITE } } ) ).status, 503, 'bez D1' );
	const empty = await handleReportRequest( { request: reportRequest( [] ), env } );
	assert.equal( empty.status, 204 );
	assert.equal( ( await rows( d1, 'SELECT * FROM br_days' ) ).length, 0, 'prázdné pole nic nezapíše' );
	const missing = { prepare: () => { throw new Error( 'D1_ERROR: no such table: br_days' ); }, batch: async () => [] };
	const logError = console.error;
	console.error = () => {};
	const notMigrated = await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env: { [ ORIGIN_VARIABLE ]: SITE, DB: missing } } ).finally( () => { console.error = logError; } );
	assert.equal( notMigrated.status, 503 );
	assert.equal( ( await notMigrated.json() ).error, 'not-migrated' );
} );

test( 'příjem: sečtení po dnech, cizí a rozšíření jen jako nepoužitá, report-uri z Firefoxu', { skip }, async () => {
	const d1 = ( await createD1() ).d1;
	const env = { [ ORIGIN_VARIABLE ]: SITE, DB: d1 };
	const batch = [ cspReport(), cspReport( { age: 50 } ), cspReport( { url: 'https://cizi.example/' }, { documentURL: 'https://cizi.example/' } ), cspReport( {}, { sourceFile: 'chrome-extension://x/y.js' } ), { type: 'deprecation', url: SITE + '/', user_agent: CHROME, body: { id: 'UnloadHandler', message: 'Unload…' } } ];
	const response = await handleReportRequest( { request: reportRequest( batch ), env }, { now: T0 } );
	assert.equal( response.status, 204 );
	assert.equal( response.body, null );
	const legacy = { 'csp-report': { 'document-uri': SITE + '/clanek/', 'blocked-uri': 'https://cizi.example.com/jiny.js', 'violated-directive': 'script-src-elem', disposition: 'enforce', 'source-file': SITE + '/js/main.js', 'line-number': 12 } };
	assert.equal( ( await handleReportRequest( { request: reportRequest( legacy, { contentType: 'application/csp-report', userAgent: FIREFOX } ), env }, { now: T0 + 60 } ) ).status, 204 );
	const stored = await rows( d1, 'SELECT day, type, document, target, detail, source, disposition, browser, note, count, first_at, last_at FROM br_reports ORDER BY type, browser' );
	assert.deepEqual( stored, [
		{ day: dayOf( T0 ), type: 'csp-violation', document: '/clanek/', target: 'https://cizi.example.com', detail: 'script-src-elem', source: '/js/main.js:12', disposition: 'enforce', browser: 'chrome', note: '', count: 2, first_at: T0, last_at: T0 },
		{ day: dayOf( T0 ), type: 'csp-violation', document: '/clanek/', target: 'https://cizi.example.com', detail: 'script-src-elem', source: '/js/main.js:12', disposition: 'enforce', browser: 'firefox', note: '', count: 1, first_at: T0 + 60, last_at: T0 + 60 },
		{ day: dayOf( T0 ), type: 'deprecation', document: '/', target: '', detail: 'UnloadHandler', source: '', disposition: '', browser: 'chrome', note: 'Unload…', count: 1, first_at: T0, last_at: T0 },
	] );
	assert.deepEqual( await rows( d1, 'SELECT * FROM br_days' ), [ { day: dayOf( T0 ), received: 6, stored: 4, ignored: 2, keys: 3 } ] );
	assert.ok( !JSON.stringify( await rows( d1, 'SELECT * FROM br_reports' ) ).match( /alert|tajne|odkud|utm_source|Mozilla\/5\.0/ ), 'nic osobního ani z ukázky kódu' );

	// víc než MAX_REPORTS v jednom požadavku: zbytek jen jako nepoužitá
	const many = Array.from( { length: MAX_REPORTS + 5 }, ( _, index ) => cspReport( { url: `${ SITE }/stranka-${ index }/` } ) );
	await handleReportRequest( { request: reportRequest( many ), env }, { now: T0 + 120 } );
	const day = ( await rows( d1, 'SELECT * FROM br_days' ) )[ 0 ];
	assert.deepEqual( [ day.received, day.stored, day.ignored, day.keys ], [ 6 + MAX_REPORTS + 5, 4 + MAX_REPORTS, 2 + 5, 3 + MAX_REPORTS ] );
} );

test( 'příjem: denní limit, limit druhů a úklid starých dnů', { skip }, async () => {
	const { d1, database } = await createD1();
	const env = { [ ORIGIN_VARIABLE ]: SITE, DB: d1 };
	await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env }, { now: T0 } );

	// limit druhů: nový druh se nepřidá, existující se připočte
	database.exec( `UPDATE br_days SET keys = ${ KEYS_PER_DAY }` );
	await handleReportRequest( { request: reportRequest( [ cspReport(), cspReport( { url: SITE + '/novy/' } ) ] ), env }, { now: T0 + 10 } );
	assert.deepEqual( ( await rows( d1, 'SELECT document, count FROM br_reports' ) ), [ { document: '/clanek/', count: 2 } ] );
	assert.deepEqual( ( await rows( d1, 'SELECT received, stored, ignored, keys FROM br_days' ) )[ 0 ], { received: 3, stored: 2, ignored: 1, keys: KEYS_PER_DAY } );

	// denní limit: už nic nezapíše
	database.exec( `UPDATE br_days SET received = ${ DAILY_LIMIT }` );
	assert.equal( ( await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env }, { now: T0 + 20 } ) ).status, 204 );
	assert.equal( ( await rows( d1, 'SELECT count FROM br_reports' ) )[ 0 ].count, 2 );
	assert.equal( ( await rows( d1, 'SELECT received FROM br_days' ) )[ 0 ].received, DAILY_LIMIT );

	// nový den po RETENTION_DAYS: staré dny pryč
	const later = T0 + RETENTION_DAYS * 86400;
	await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env }, { now: later } );
	assert.deepEqual( ( await rows( d1, 'SELECT day FROM br_days' ) ).map( ( row ) => row.day ), [ dayOf( later ) ] );
	assert.deepEqual( ( await rows( d1, 'SELECT day, count FROM br_reports' ) ), [ { day: dayOf( later ), count: 1 } ] );

	// den, který ještě v době uchování je, zůstane
	await handleReportRequest( { request: reportRequest( [ cspReport() ] ), env }, { now: later + ( RETENTION_DAYS - 1 ) * 86400 } );
	assert.equal( ( await rows( d1, 'SELECT day FROM br_days' ) ).length, 2 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// /api/dashboard/browser-reports

/** @returns {Promise<Object>} { publicKey, tokenFor( claim, scope, ttl ) } – klíč Ed25519 WordPressu */
const wordpressKeys = async function ()
{
	const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
	const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
	const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );
	const tokenFor = async ( claim, scope = TOKEN_SCOPE, ttl = 120 ) => {
		const time = Math.floor( Date.now() / 1000 );
		const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'http://localhost', aud: PAGES_DEV, scope, sub: '1', iat: time, exp: time + ttl, account: '', project: 'projekt', database: '', repository: '', [ ACTION_CLAIM ]: claim } );
		return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
	};
	return { publicKey, tokenFor };
};

test( 'trasa pro WordPress: CORS, token, přehled a kontrola nových hlášení', { skip }, async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const d1 = ( await createD1() ).d1;
	const now = Math.floor( Date.now() / 1000 ); // čas tokenu je skutečný
	const recent = dayOf( now - 60 ) === dayOf( now ) ? now - 60 : now; // dnešní hlášení i těsně po půlnoci UTC
	const env = { [ ORIGIN_VARIABLE ]: SITE, DB: d1, WORDPRESS_PUBLIC_KEY: publicKey };
	await handleReportRequest( { request: reportRequest( [ cspReport(), cspReport(), { type: 'network-error', url: SITE + '/', user_agent: CHROME, body: { type: 'tcp.timed_out' } } ] ), env }, { now: now - 86400 } );
	await handleReportRequest( { request: reportRequest( [ cspReport( {}, { disposition: 'report' } ) ] ), env }, { now: recent } );
	const call = async ( token, init = {} ) => handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/browser-reports`, { ...init, headers: token ? { Authorization: `Bearer ${ token }` } : {} } ), env } );

	assert.equal( ( await call( '', { method: 'OPTIONS' } ) ).status, 204 );
	assert.equal( ( await call( '' ) ).status, 401 );
	assert.match( ( await ( await call( await tokenFor( { action: 'overview', days: 7 }, 'ddt-dashboard' ) ) ).json() ).message, /není pro toto API/ );
	assert.match( ( await ( await call( await tokenFor( { action: 'overview', days: 7 }, TOKEN_SCOPE, 600 ) ) ).json() ).message, /příliš dlouhou platnost/ );
	assert.equal( ( await call( await tokenFor( { action: 'overview', days: 0 } ) ) ).status, 400 );
	assert.equal( ( await call( await tokenFor( { action: 'overview', days: 91 } ) ) ).status, 400 );
	assert.equal( ( await call( await tokenFor( { action: 'smazat' } ) ) ).status, 400 );
	assert.equal( ( await call( await tokenFor( { action: 'overview', days: 7 } ), { method: 'POST' } ) ).status, 405 );

	const overview = await ( await call( await tokenFor( { action: 'overview', days: 7 } ) ) ).json();
	assert.equal( overview.version, RESPONSE_VERSION );
	assert.equal( overview.origin, SITE );
	assert.equal( overview.since, dayOf( now - 6 * 86400 ) );
	assert.deepEqual( overview.limits, { daily: DAILY_LIMIT, keys: KEYS_PER_DAY, retention: RETENTION_DAYS } );
	assert.equal( overview.perDay.reduce( ( sum, day ) => sum + day.received, 0 ), 4 );
	assert.deepEqual( overview.totals.map( ( total ) => [ total.type, total.disposition, total.count ] ), [ [ 'csp-violation', 'enforce', 2 ], [ 'csp-violation', 'report', 1 ], [ 'network-error', '', 1 ] ] );
	assert.equal( overview.items[ 0 ].count, 2 );
	assert.equal( overview.items[ 0 ].target, 'https://cizi.example.com' );
	assert.equal( overview.truncated, false );

	const today = await ( await call( await tokenFor( { action: 'overview', days: 1 } ) ) ).json();
	assert.deepEqual( today.totals.map( ( total ) => [ total.type, total.disposition ] ), [ [ 'csp-violation', 'report' ] ] );

	const check = await ( await call( await tokenFor( { action: 'check', since: now - 3600 } ) ) ).json();
	assert.deepEqual( check.groups.map( ( group ) => [ group.type, group.disposition, group.kinds, group.count ] ), [ [ 'csp-violation', 'report', 1, 1 ] ] );
	assert.equal( check.newest, recent );
	assert.equal( ( await call( await tokenFor( { action: 'check', since: now + 999 } ) ) ).status, 400, 'since v budoucnosti' );
	const none = await ( await call( await tokenFor( { action: 'check', since: now } ) ) ).json();
	assert.deepEqual( [ none.groups, none.newest ], [ [], 0 ] );

	const missing = { ...env, DB: { prepare: () => ( { bind: () => ( {} ), all: async () => { throw new Error( 'no such table: br_reports' ); } } ), batch: async () => { throw new Error( 'D1_ERROR: no such table: br_days' ); } } };
	const notMigrated = await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/browser-reports`, { headers: { Authorization: `Bearer ${ await tokenFor( { action: 'overview', days: 7 } ) }` } } ), env: missing } );
	assert.equal( notMigrated.status, 503 );
	assert.equal( ( await notMigrated.json() ).error, 'not-migrated' );
} );
