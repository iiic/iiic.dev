/**
* [2026-12-23] Testy API pro Bing Webmaster Tools ve WordPressu (functions/_lib/bing-webmaster.js, trasa
* /api/dashboard/bing-webmaster): rozbor API klíče (bez kousku hodnoty v popisu), web z tokenu, data "/Date(…)/", prokliky
* po dnech, procházení, žebříčky po týdnech, chyby procházení, chyby API Bingu, web mimo účet a neověřený, akce POST jen
* s tokenem pro akci. API Bingu je podvržené přes fetch.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test bing-webmaster.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ERRORS as DASHBOARD_ERRORS, TOKEN_SCOPE } from '../functions/_lib/dashboard.js';
import {
	ACTION_CLAIM,
	ACTION_TOKEN_SCOPE,
	ACTIONS,
	API_BASE,
	ERRORS,
	KEY_PROBLEMS,
	KEY_SECRET,
	SITE_CLAIM,
	TOP_LIMIT,
	actionOf,
	bingDate,
	buildBingReport,
	crawlDays,
	crawlIssues,
	handleBingWebmasterRequest,
	inspectApiKey,
	isUrlInSite,
	issueNames,
	normalizeSite,
	topLists,
	trafficDays,
} from '../functions/_lib/bing-webmaster.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const ORIGIN = 'https://projekt.pages.dev';
const SITE = 'https://web.cz/';
const KEY = ( '01234567' + '89ABCDEF' ).repeat( 2 ); // [2026-12-26] složené, protože souvislou hodnotu hlásí gitleaks; kousky „0123“ a „ABC“ hledá v hláškách test níže
const CODE = '48E72EEFFB888CE8ACFFCCC9996CD068';
const TIME = Date.UTC( 2026, 11, 23, 12, 0, 0 ) / 1000;
const CLAIMS = { account: '', project: 'projekt', database: '', repository: '', site: SITE };
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;

afterEach( () => {
	globalThis.fetch = originalFetch;
} );

/** @returns {String} datum ve tvaru WCF JSON pro půlnoc dne v pásmu -07:00 (jako v dokumentaci Bingu) */
const wcf = ( date ) => `/Date(${ Date.parse( date + 'T07:00:00Z' ) }-0700)/`;

/** @returns {Response} */
const reply = ( data, status = 200 ) => new Response( data === undefined ? null : JSON.stringify( data ), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } } );

/**
* Podvržené API Bingu: metoda → funkce ( url, init ) => Response. Zapisuje dotazy do calls.
*
* @returns {Array.<Object>} calls [{ method, params, body, httpMethod }]
*/
const mockBing = function ( /** @type {Object} */ handlers )
{
	const calls = [];
	globalThis.fetch = async ( input, init = {} ) => {
		const url = new URL( String( input ) );
		assert.ok( url.href.startsWith( API_BASE ), 'jen API Bingu: ' + url.href );
		const method = url.pathname.split( '/' ).pop();
		const body = init.body === undefined ? undefined : JSON.parse( init.body );
		calls.push( { method, params: Object.fromEntries( url.searchParams ), body, httpMethod: init.method ?? 'GET' } );
		const handler = handlers[ method ];
		return handler ? handler( url, init, body ) : reply( { ErrorCode: 16, Message: 'ERROR!!! Deprecated' }, 400 );
	};
	return calls;
};

/** @returns {Object} obsluha všech metod GET s ukázkovými daty */
const sampleHandlers = function ( overrides = {} )
{
	return {
		GetUserSites: () => reply( { d: [
			{ __type: 'Site:#Microsoft.Bing.Webmaster.Api', AuthenticationCode: CODE.toLowerCase(), DnsVerificationCode: 'x.web.cz', IsVerified: true, Url: 'https://WEB.cz' },
			{ __type: 'Site:#Microsoft.Bing.Webmaster.Api', AuthenticationCode: CODE, IsVerified: false, Url: 'https://jiny.cz/' },
		] } ),
		GetRankAndTrafficStats: () => reply( { d: [
			{ Clicks: 3, Date: wcf( '2026-12-20' ), Impressions: 40 },
			{ Clicks: 1, Date: wcf( '2026-12-18' ), Impressions: 10 },
			{ Clicks: 2, Date: wcf( '2026-12-20' ), Impressions: 5 }, // stejný den znovu – sečte se
			{ Clicks: 9, Date: 'nesmysl', Impressions: 9 },
		] } ),
		GetCrawlStats: () => reply( { d: [
			{ AllOtherCodes: 0, BlockedByRobotsTxt: 1, Code2xx: 50, Code301: 2, Code302: 0, Code4xx: 3, Code5xx: 1, ContainsMalware: 0, CrawlErrors: 4, CrawledPages: 56, Date: wcf( '2026-12-21' ), InIndex: 120, InLinks: 300 },
			{ AllOtherCodes: 0, BlockedByRobotsTxt: 0, Code2xx: 10, Code301: 0, Code302: 0, Code4xx: 0, Code5xx: 0, ContainsMalware: 0, CrawlErrors: 0, CrawledPages: 10, Date: wcf( '2026-12-20' ), InIndex: 118, InLinks: 290 },
		] } ),
		GetQueryStats: () => reply( { d: [
			{ AvgClickPosition: 3, AvgImpressionPosition: 4, Clicks: 5, Date: wcf( '2026-12-14' ), Impressions: 100, Query: 'dotaz a' },
			{ AvgClickPosition: 1, AvgImpressionPosition: 2, Clicks: 5, Date: wcf( '2026-12-07' ), Impressions: 100, Query: 'dotaz a' },
			{ AvgClickPosition: -1, AvgImpressionPosition: 10, Clicks: 0, Date: wcf( '2026-12-14' ), Impressions: 20, Query: 'dotaz b' },
			{ AvgClickPosition: 2, AvgImpressionPosition: 6, Clicks: 7, Date: wcf( '2026-06-01' ), Impressions: 50, Query: 'starý dotaz' },
		] } ),
		GetPageStats: () => reply( { d: [ { AvgClickPosition: 2, AvgImpressionPosition: 3, Clicks: 4, Date: wcf( '2026-12-14' ), Impressions: 30, Query: 'https://web.cz/clanek/' } ] } ),
		GetFeeds: () => reply( { d: [ { Compressed: false, FileSize: 1024, LastCrawled: wcf( '2026-12-22' ), Status: 'Success', Submitted: wcf( '2026-12-01' ), Type: 'Sitemap', Url: 'https://web.cz/wp-sitemap.xml', UrlCount: 42 } ] } ),
		GetCrawlIssues: () => reply( { d: [
			{ HttpCode: 404, Issues: 4, Url: 'https://web.cz/chybi/', InLinks: 2 },
			{ HttpCode: 200, Issues: 32 | 16, Url: 'https://web.cz/zle/', InLinks: 10 },
		] } ),
		...overrides,
	};
};

test( 'API klíč: chybějící, v pořádku a chybně vložený – popis bez kousku hodnoty', () => {
	assert.deepEqual( inspectApiKey( undefined ), { present: false, key: '', problem: null, message: `Chybí tajná proměnná ${ KEY_SECRET } (API klíč Bing Webmaster Tools).` } );
	assert.deepEqual( inspectApiKey( '  ' + KEY + '\n' ), { present: true, key: KEY, problem: null, message: '' } );
	const cases = [
		[ `"${ KEY }"`, KEY_PROBLEMS.QUOTED ],
		[ `„${ KEY }“`, KEY_PROBLEMS.QUOTED ],
		[ `${ KEY } ${ KEY }`, KEY_PROBLEMS.WHITESPACE ],
		[ `${ KEY }\n${ KEY }`, KEY_PROBLEMS.WHITESPACE ],
		[ 'https://www.bing.com/webmasters/apikey', KEY_PROBLEMS.URL ],
		[ KEY + '=', KEY_PROBLEMS.CHARACTERS ],
		[ 'ABC123', KEY_PROBLEMS.SHORT ],
	];
	for ( const [ value, problem ] of cases ) {
		const result = inspectApiKey( value );
		assert.equal( result.problem, problem, value );
		assert.equal( result.key, '' );
		assert.ok( !result.message.includes( 'ABC' ) && !result.message.includes( '0123' ) && !result.message.includes( 'bing.com/webmasters/apikey' ), 'popis bez hodnoty: ' + result.message );
		assert.match( result.message, new RegExp( `^${ KEY_SECRET } \\(\\d+ znaků\\)` ) );
	}
} );

test( 'web, adresy webu a data Bingu', () => {
	assert.equal( normalizeSite( 'https://WEB.cz' ), SITE );
	assert.equal( normalizeSite( 'https://web.cz/blog' ), 'https://web.cz/blog/' );
	assert.equal( normalizeSite( 'http://web.cz:8080/' ), 'http://web.cz:8080/' );
	for ( const invalid of [ '', 'web.cz', 'ftp://web.cz/', 'https://web.cz/?a=1', 'https://user:pass@web.cz/', 'https://web.cz/#x', 42, null ] ) {
		assert.equal( normalizeSite( invalid ), '', String( invalid ) );
	}
	assert.ok( isUrlInSite( 'https://web.cz/clanek/', SITE ) );
	assert.ok( isUrlInSite( 'https://web.cz/', SITE ) );
	assert.ok( !isUrlInSite( 'https://jiny.cz/', SITE ) );
	assert.ok( !isUrlInSite( 'http://web.cz/', SITE ) );
	assert.ok( !isUrlInSite( 'https://web.cz/blog-x/', 'https://web.cz/blog/' ) );
	assert.ok( !isUrlInSite( 'https://user@web.cz/', SITE ) );
	assert.ok( !isUrlInSite( 'javascript:alert(1)', SITE ) );

	assert.deepEqual( bingDate( '/Date(1316156400000-0700)/' ), { time: 1316156400, date: '2011-09-16' } ); // příklad z dokumentace (2011-09-16T00:00:00-07:00)
	assert.equal( bingDate( '/Date(1316213995040-0700)/' ).date, '2011-09-16' );
	assert.equal( bingDate( '/Date(1316156400000)/' ).date, '2011-09-16' ); // bez posunu = UTC (07:00 Z)
	assert.equal( bingDate( '/Date(1316138400000+0200)/' ).date, '2011-09-16' ); // 02:00 Z + 2 h
	assert.equal( bingDate( '2011-09-16T00:00:00-07:00' ).date, '2011-09-16' );
	assert.equal( bingDate( '2026-12-23' ).date, '2026-12-23' );
	assert.equal( bingDate( '/Date(-62135596800000)/' ), null ); // „nikdy“ (rok 1)
	assert.equal( bingDate( 'včera' ), null );
	assert.equal( bingDate( 1316156400000 ), null );

	assert.deepEqual( issueNames( 4 ), [ 'code4xx' ] );
	assert.deepEqual( issueNames( 1 | 32 | 256 ), [ 'code301', 'containsMalware', 'timeOutErrors' ] );
	assert.deepEqual( issueNames( 0 ), [] );
	assert.deepEqual( issueNames( 'x' ), [] );
} );

test( 'části odpovědi: dny, procházení, žebříčky po týdnech, chyby procházení', () => {
	assert.deepEqual( trafficDays( [ { Clicks: 1, Impressions: 2, Date: wcf( '2026-12-02' ) }, { Clicks: 3, Impressions: 4, Date: wcf( '2026-12-01' ) }, { Clicks: 5, Impressions: 6, Date: wcf( '2026-12-02' ) } ] ),
		{ items: [ { date: '2026-12-01', clicks: 3, impressions: 4 }, { date: '2026-12-02', clicks: 6, impressions: 8 } ] } );
	assert.deepEqual( trafficDays( null ), { items: [] } );
	const crawl = crawlDays( [ { CrawledPages: 5, CrawlErrors: 1, InIndex: 10, Code4xx: 1, Date: wcf( '2026-12-02' ) }, { CrawledPages: '7', Date: wcf( '2026-12-01' ) } ] );
	assert.deepEqual( crawl.items.map( ( day ) => [ day.date, day.crawled, day.errors, day.inIndex, day.code4xx, day.malware ] ), [ [ '2026-12-01', 7, 0, 0, 0, 0 ], [ '2026-12-02', 5, 1, 10, 1, 0 ] ] );

	const top = topLists( [
		{ AvgClickPosition: 3, AvgImpressionPosition: 4, Clicks: 5, Date: wcf( '2026-12-14' ), Impressions: 100, Query: 'a' },
		{ AvgClickPosition: 1, AvgImpressionPosition: 2, Clicks: 5, Date: wcf( '2026-12-07' ), Impressions: 300, Query: 'a' },
		{ AvgClickPosition: 0, AvgImpressionPosition: -1, Clicks: 0, Date: wcf( '2026-12-14' ), Impressions: 20, Query: 'b' },
		{ Clicks: 7, Date: wcf( '2026-06-01' ), Impressions: 50, Query: 'starý' },
		{ Clicks: 1, Date: 'x', Impressions: 1, Query: 'bez data' },
		{ Clicks: 1, Date: wcf( '2026-12-14' ), Impressions: 1, Query: '' },
	] );
	assert.deepEqual( Object.keys( top ), [ '7', '30', '90', '365' ] );
	assert.deepEqual( top[ '7' ], { since: '2026-12-08', until: '2026-12-14', items: [ { key: 'a', clicks: 5, impressions: 100, position: 4, clickPosition: 3 }, { key: 'b', clicks: 0, impressions: 20, position: null, clickPosition: null } ] } );
	assert.deepEqual( top[ '30' ].items[ 0 ], { key: 'a', clicks: 10, impressions: 400, position: 2.5, clickPosition: 2 } ); // (4·100 + 2·300) / 400; (3·5 + 1·5) / 10
	assert.deepEqual( top[ '365' ].items.map( ( item ) => item.key ), [ 'a', 'starý', 'b' ] );
	assert.deepEqual( topLists( [] )[ '7' ], { since: null, until: null, items: [] } );
	const many = topLists( Array.from( { length: TOP_LIMIT + 5 }, ( _, index ) => ( { Clicks: index, Impressions: 10, Date: wcf( '2026-12-14' ), Query: 'q' + index } ) ) );
	assert.equal( many[ '7' ].items.length, TOP_LIMIT );
	assert.equal( many[ '7' ].items[ 0 ].key, 'q' + ( TOP_LIMIT + 4 ) );

	assert.deepEqual( crawlIssues( [ { HttpCode: 404, Issues: 4, Url: 'https://web.cz/a', InLinks: 1 }, { HttpCode: 200, Issues: 48, Url: 'https://web.cz/b', InLinks: 9 }, { Url: '' } ] ),
		{ items: [ { url: 'https://web.cz/b', httpCode: 200, issues: [ 'blockedByRobotsTxt', 'containsMalware' ], inLinks: 9 }, { url: 'https://web.cz/a', httpCode: 404, issues: [ 'code4xx' ], inLinks: 1 } ], total: 2 } );
} );

test( 'přehled: celý web, klíč jen v parametru apikey, web jen z tokenu', async () => {
	const calls = mockBing( sampleHandlers() );
	const report = await buildBingReport( { [ KEY_SECRET ]: KEY }, CLAIMS, TIME );
	assert.equal( report.version, 1 );
	assert.deepEqual( report.settings, { key: true } );
	assert.deepEqual( report.target, { site: SITE } );
	const bing = report.bing;
	assert.deepEqual( bing.site, { url: SITE, verified: true, code: CODE } );
	assert.deepEqual( bing.sites.items.map( ( site ) => site.url ), [ 'https://jiny.cz/', SITE ] );
	assert.deepEqual( bing.window, { since: '2026-12-18', lastDate: '2026-12-20' } );
	assert.deepEqual( bing.days.items, [ { date: '2026-12-18', clicks: 1, impressions: 10 }, { date: '2026-12-20', clicks: 5, impressions: 45 } ] );
	assert.deepEqual( bing.crawl.items.map( ( day ) => [ day.date, day.inIndex, day.errors ] ), [ [ '2026-12-20', 118, 0 ], [ '2026-12-21', 120, 4 ] ] );
	assert.deepEqual( bing.top[ '7' ].queries.items.map( ( item ) => item.key ), [ 'dotaz a', 'dotaz b' ] );
	assert.deepEqual( bing.top[ '7' ].pages.items, [ { key: 'https://web.cz/clanek/', clicks: 4, impressions: 30, position: 3, clickPosition: 2 } ] );
	assert.equal( bing.top[ '7' ].until, '2026-12-14' );
	assert.deepEqual( bing.feeds.items, [ { url: 'https://web.cz/wp-sitemap.xml', type: 'Sitemap', status: 'Success', submitted: '2026-12-01T07:00:00Z', lastCrawled: '2026-12-22T07:00:00Z', urlCount: 42, size: 1024, compressed: false } ] );
	assert.deepEqual( bing.issues.items.map( ( item ) => item.url ), [ 'https://web.cz/zle/', 'https://web.cz/chybi/' ] );
	assert.equal( calls.length, 7 );
	assert.deepEqual( calls.map( ( call ) => call.method ).sort(), [ 'GetCrawlIssues', 'GetCrawlStats', 'GetFeeds', 'GetPageStats', 'GetQueryStats', 'GetRankAndTrafficStats', 'GetUserSites' ] );
	for ( const call of calls ) {
		assert.equal( call.httpMethod, 'GET' );
		assert.equal( call.params.apikey, KEY );
		assert.equal( call.params.siteUrl ?? SITE, SITE );
	}
} );

test( 'přehled: chybějící a chybný klíč, odmítnutý klíč, web mimo účet a neověřený, chyba jedné části', async () => {
	globalThis.fetch = () => assert.fail( 'bez klíče se Bing nevolá' );
	const missing = await buildBingReport( {}, CLAIMS, TIME );
	assert.equal( missing.bing.error.code, ERRORS.KEY_MISSING );
	assert.equal( missing.settings.key, false );
	const quoted = await buildBingReport( { [ KEY_SECRET ]: `"${ KEY }"` }, CLAIMS, TIME );
	assert.equal( quoted.bing.error.code, ERRORS.KEY_INVALID );
	assert.equal( quoted.settings.keyError.problem, KEY_PROBLEMS.QUOTED );

	mockBing( { GetUserSites: () => reply( { ErrorCode: 3, Message: 'ERROR!!! InvalidApiKey' }, 400 ) } ); // skutečná odpověď Bingu s neplatným klíčem (23. 12. 2026)
	const rejected = await buildBingReport( { [ KEY_SECRET ]: KEY }, CLAIMS, TIME );
	assert.deepEqual( rejected.bing.error, { code: ERRORS.KEY_INVALID, message: 'InvalidApiKey', status: 400, bingCode: 3 } );
	assert.equal( rejected.settings.keyError.code, ERRORS.KEY_INVALID );
	assert.ok( !JSON.stringify( rejected ).includes( KEY ), 'klíč v odpovědi není' );

	mockBing( { GetUserSites: () => reply( { ErrorCode: 4, Message: 'ThrottleUser' }, 400 ) } );
	assert.equal( ( await buildBingReport( { [ KEY_SECRET ]: KEY }, CLAIMS, TIME ) ).bing.error.code, ERRORS.THROTTLED );
	mockBing( { GetUserSites: () => new Response( '<html>', { status: 503 } ) } );
	assert.deepEqual( ( await buildBingReport( { [ KEY_SECRET ]: KEY }, CLAIMS, TIME ) ).bing.error, { code: ERRORS.API, message: 'HTTP 503', status: 503 } );

	mockBing( sampleHandlers() );
	const noSite = await buildBingReport( { [ KEY_SECRET ]: KEY }, { ...CLAIMS, site: '' }, TIME );
	assert.equal( noSite.bing.error.code, ERRORS.NO_SITE );
	assert.equal( noSite.bing.sites.items.length, 2 );
	const other = await buildBingReport( { [ KEY_SECRET ]: KEY }, { ...CLAIMS, site: 'https://treti.cz/' }, TIME );
	assert.equal( other.bing.error.code, ERRORS.SITE_MISSING );
	assert.equal( other.bing.site, null );
	const unverified = await buildBingReport( { [ KEY_SECRET ]: KEY }, { ...CLAIMS, site: 'https://jiny.cz/' }, TIME );
	assert.equal( unverified.bing.error.code, ERRORS.SITE_UNVERIFIED );
	assert.deepEqual( unverified.bing.site, { url: 'https://jiny.cz/', verified: false, code: CODE } );

	mockBing( sampleHandlers( { GetCrawlIssues: () => reply( { ErrorCode: 16, Message: 'ERROR!!! Deprecated' }, 400 ), GetQueryStats: () => reply( { ErrorCode: 1, Message: 'InternalError' }, 400 ) } ) );
	const partial = await buildBingReport( { [ KEY_SECRET ]: KEY }, CLAIMS, TIME );
	assert.equal( partial.bing.issues.error.code, ERRORS.DEPRECATED );
	assert.equal( partial.bing.top[ '30' ].queries.error.code, ERRORS.API );
	assert.equal( partial.bing.top[ '30' ].pages.items.length, 1 );
	assert.equal( partial.bing.top[ '30' ].until, '2026-12-14' ); // období podle stránek
	assert.equal( partial.bing.days.items.length, 2 );
} );

test( 'akce: údaj z tokenu, adresa jen z webu, krátká platnost', () => {
	const time = 1000;
	const payload = ( action, ttl = 120 ) => ( { iat: time, exp: time + ttl, [ ACTION_CLAIM ]: action } );
	assert.deepEqual( actionOf( payload( { kind: ACTIONS.SUBMIT_FEED, url: 'https://web.cz/wp-sitemap.xml' } ), SITE ), { kind: ACTIONS.SUBMIT_FEED, url: 'https://web.cz/wp-sitemap.xml' } );
	assert.deepEqual( actionOf( payload( { kind: ACTIONS.ADD_SITE, url: 'https://WEB.cz' } ), SITE ), { kind: ACTIONS.ADD_SITE, url: SITE } );
	assert.throws( () => actionOf( payload( { kind: ACTIONS.ADD_SITE, url: 'https://web.cz/clanek/' } ), SITE ), { code: ERRORS.NO_ACTION } );
	assert.throws( () => actionOf( payload( { kind: ACTIONS.URL_INFO, url: 'https://jiny.cz/' } ), SITE ), { code: ERRORS.NO_ACTION } );
	assert.throws( () => actionOf( payload( { kind: 'remove-site', url: SITE } ), SITE ), { code: ERRORS.NO_ACTION } );
	assert.throws( () => actionOf( payload( { kind: ACTIONS.URL_INFO, url: SITE } ), '' ), { code: ERRORS.NO_SITE } );
	assert.throws( () => actionOf( payload( { kind: ACTIONS.URL_INFO, url: SITE }, 600 ), SITE ), { code: DASHBOARD_ERRORS.INVALID_TOKEN } );
	assert.throws( () => actionOf( {}, SITE ), { code: ERRORS.NO_ACTION } );
} );

/** @returns {Promise<Object>} { publicKey, tokenFor( claims, scope, ttl ) } – klíč Ed25519 WordPressu */
const wordpressKeys = async function ()
{
	const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
	const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
	const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );
	const tokenFor = async ( extra, scope = TOKEN_SCOPE, ttl = 300 ) => {
		const time = Math.floor( Date.now() / 1000 );
		const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'http://localhost', aud: ORIGIN, scope, sub: '1', iat: time, exp: time + ttl, account: '', project: 'projekt', database: '', repository: '', ...extra } );
		return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
	};
	return { publicKey, tokenFor };
};

test( 'trasa: CORS, token pro nástěnku jen na GET, token pro akci jen na POST, akce', async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const env = { WORDPRESS_PUBLIC_KEY: publicKey, [ KEY_SECRET ]: KEY };
	const call = async ( method, token ) => {
		const response = await handleBingWebmasterRequest( { request: new Request( ORIGIN + '/api/dashboard/bing-webmaster', { method, headers: token ? { Authorization: 'Bearer ' + token } : {} } ), env } );
		return { status: response.status, data: response.status === 204 ? null : await response.json(), headers: response.headers };
	};
	const options = await call( 'OPTIONS' );
	assert.equal( options.status, 204 );
	assert.equal( options.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( ( await call( 'DELETE' ) ).status, 405 );
	assert.equal( ( await call( 'GET' ) ).data.error, DASHBOARD_ERRORS.UNAUTHENTICATED );

	let calls = mockBing( sampleHandlers() );
	const get = await call( 'GET', await tokenFor( { [ SITE_CLAIM ]: SITE } ) );
	assert.equal( get.status, 200 );
	assert.equal( get.data.bing.site.url, SITE );
	assert.equal( get.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( calls.length, 7 );

	const action = { [ SITE_CLAIM ]: SITE, [ ACTION_CLAIM ]: { kind: ACTIONS.SUBMIT_FEED, url: 'https://web.cz/wp-sitemap.xml' } };
	assert.equal( ( await call( 'POST', await tokenFor( action ) ) ).status, 401 ); // token nástěnky akci neprovede
	assert.equal( ( await call( 'GET', await tokenFor( action, ACTION_TOKEN_SCOPE, 120 ) ) ).status, 401 ); // token akce přehled nevydá
	assert.equal( ( await call( 'POST', await tokenFor( action, ACTION_TOKEN_SCOPE, 300 ) ) ).status, 401 );

	calls = mockBing( sampleHandlers( { SubmitFeed: () => reply( { d: null } ) } ) );
	const submit = await call( 'POST', await tokenFor( action, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( submit.status, 200 );
	assert.deepEqual( submit.data.action, { kind: ACTIONS.SUBMIT_FEED, url: 'https://web.cz/wp-sitemap.xml' } );
	assert.equal( submit.data.feeds.items.length, 1 );
	assert.deepEqual( calls.map( ( item ) => [ item.method, item.httpMethod ] ), [ [ 'SubmitFeed', 'POST' ], [ 'GetFeeds', 'GET' ] ] );
	assert.deepEqual( calls[ 0 ].body, { siteUrl: SITE, feedUrl: 'https://web.cz/wp-sitemap.xml' } );
	assert.equal( calls[ 0 ].params.apikey, KEY );

	calls = mockBing( sampleHandlers( { RemoveFeed: () => reply( { d: null } ) } ) );
	const remove = await call( 'POST', await tokenFor( { ...action, [ ACTION_CLAIM ]: { kind: ACTIONS.REMOVE_FEED, url: 'https://web.cz/wp-sitemap.xml' } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( remove.status, 200 );
	assert.equal( calls[ 0 ].method, 'RemoveFeed' );

	calls = mockBing( sampleHandlers( { AddSite: () => reply( { d: null } ) } ) );
	const add = await call( 'POST', await tokenFor( { [ SITE_CLAIM ]: SITE, [ ACTION_CLAIM ]: { kind: ACTIONS.ADD_SITE, url: SITE } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( add.status, 200 );
	assert.deepEqual( calls[ 0 ].body, { siteUrl: SITE } );
	assert.equal( add.data.sites.items.length, 2 );

	mockBing( sampleHandlers( { VerifySite: () => reply( { d: false } ) } ) );
	const verify = await call( 'POST', await tokenFor( { [ SITE_CLAIM ]: SITE, [ ACTION_CLAIM ]: { kind: ACTIONS.VERIFY_SITE, url: SITE } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( verify.data.verified, false );

	calls = mockBing( { GetUrlInfo: () => reply( { d: { AnchorCount: 5, DiscoveryDate: wcf( '2026-11-01' ), DocumentSize: 2048, HttpStatus: 200, IsPage: true, LastCrawledDate: wcf( '2026-12-20' ), TotalChildUrlCount: 0, Url: 'https://web.cz/clanek/' } } ) } );
	const info = await call( 'POST', await tokenFor( { [ SITE_CLAIM ]: SITE, [ ACTION_CLAIM ]: { kind: ACTIONS.URL_INFO, url: 'https://web.cz/clanek/' } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.deepEqual( info.data.urlInfo, { url: 'https://web.cz/clanek/', found: true, httpStatus: 200, discovered: '2026-11-01T07:00:00Z', lastCrawled: '2026-12-20T07:00:00Z', documentSize: 2048, anchorCount: 5, isPage: true, childUrls: 0 } );
	assert.deepEqual( calls[ 0 ].params, { siteUrl: SITE, url: 'https://web.cz/clanek/', apikey: KEY } );

	mockBing( { GetUrlInfo: () => reply( { ErrorCode: 11, Message: 'NotFound' }, 400 ) } );
	const unknown = await call( 'POST', await tokenFor( { [ SITE_CLAIM ]: SITE, [ ACTION_CLAIM ]: { kind: ACTIONS.URL_INFO, url: 'https://web.cz/novy/' } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.deepEqual( unknown.data.urlInfo, { url: 'https://web.cz/novy/', found: false } );

	mockBing( { SubmitFeed: () => reply( { ErrorCode: 14, Message: 'NotAuthorized' }, 400 ) } );
	const denied = await call( 'POST', await tokenFor( action, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( denied.status, 502 );
	assert.deepEqual( denied.data, { error: ERRORS.SITE_ACCESS, message: 'NotAuthorized' } );

	globalThis.fetch = () => assert.fail( 'bez klíče se Bing nevolá' );
	const noKey = await handleBingWebmasterRequest( { request: new Request( ORIGIN + '/api/dashboard/bing-webmaster', { method: 'POST', headers: { Authorization: 'Bearer ' + await tokenFor( action, ACTION_TOKEN_SCOPE, 120 ) } } ), env: { WORDPRESS_PUBLIC_KEY: publicKey } } );
	assert.equal( noKey.status, 500 );
	assert.equal( ( await noKey.json() ).error, ERRORS.KEY_MISSING );
} );
