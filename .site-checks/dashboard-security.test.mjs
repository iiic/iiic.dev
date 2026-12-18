/**
* [2026-12-18] Testy API pro stránku Analytická data ve WordPressu – provoz zóny podle zdroje a bezpečnostní události
* (functions/_lib/dashboard-security.js, trasa GET /api/dashboard/security): pole podle availableFields, součty zón po
* dnech, IP adresy a události v části personal, opakování dotazu bez nedovolených polí, paměť instance. REST a GraphQL
* API Cloudflare jsou podvržené přes fetch.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test dashboard-security.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ERRORS, isoTime, utcDayStart } from '../functions/_lib/dashboard.js';
import {
	DIMENSIONS,
	EVENT_FIELDS,
	EVENT_REQUIRED_FIELDS,
	ITEMS_PER_DAY,
	PAGES_LIMIT,
	SECURITY_DAYS,
	breakdownParts,
	buildSecurityReport,
	clearSecurityCaches,
	daysFrom,
	eventFieldsOf,
	eventOf,
	eventsWindow,
	ipFieldsOf,
	normalizePagePath,
	pageFilters,
	shapeBreakdowns,
	shapeEvents,
	shapeIps,
	shapePages,
} from '../functions/_lib/dashboard-security.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const PROJECT = 'projekt';
const ZONE = 'a'.repeat( 32 );
const TIME = utcDayStart( 1_800_000_000 ) + 10 * 3600; // 10:00 UTC
const DAY = 86400;
const originalFetch = globalThis.fetch;
const date = ( daysBack ) => isoTime( utcDayStart( TIME ) - daysBack * DAY ).slice( 0, 10 );
const CLAIMS = { account: ACCOUNT, project: PROJECT, database: '', repository: '' };
const FREE_HTTP = { enabled: true, maxDuration: 30 * DAY, notOlderThan: 31 * DAY, maxPageSize: 10000, availableFields: [ 'date', 'clientIP', 'clientCountryName', 'clientDeviceType', 'userAgentOS', 'userAgentBrowser', 'clientRequestHTTPMethodName', 'clientRequestHTTPProtocol', 'clientRequestPath', 'edgeResponseStatus', 'clientRequestHTTPHost', 'verifiedBotCategory' ] };
const FREE_EVENTS = { enabled: true, maxDuration: 7 * DAY, notOlderThan: 31 * DAY, maxPageSize: 10000, availableFields: [ 'action', 'source', 'datetime', 'sampleInterval', 'clientIP', 'clientCountryName', 'clientRequestPath', 'clientRequestQuery', 'userAgent', 'rayName', 'ruleId' ] };

afterEach( () => {
	globalThis.fetch = originalFetch;
	clearSecurityCaches();
} );

const ok = ( result ) => new Response( JSON.stringify( { success: true, errors: [], result } ) );
const graphqlResponse = ( data, errors = null ) => new Response( JSON.stringify( { data, errors } ) );
const zoneData = ( parts ) => ( { data: { viewer: { zones: [ parts ] } }, errors: [] } );

test( 'pole podle tarifu, rozsah událostí a parametr days', () => {
	const window = { since: date( 2 ), until: date( 0 ), days: 3, start: utcDayStart( TIME ) - 2 * DAY };
	const { parts, dimensions } = breakdownParts( { availableFields: [ 'date', 'userAgentBrowser', 'dimensions.clientCountryName' ], maxPageSize: 100 }, window, TIME );
	assert.deepEqual( Object.keys( parts ).sort(), [ 'browsers', 'countries', 'totals' ] );
	assert.equal( dimensions.deviceTypes, false );
	assert.equal( dimensions.countries, true );
	assert.match( parts.browsers, /limit: 100,/ ); // maxPageSize tarifu
	assert.match( parts.totals, /limit: 5,/ );
	assert.equal( Object.keys( breakdownParts( { availableFields: [] }, window, TIME ).parts ).length, Object.keys( DIMENSIONS ).length + 1 ); // nevíme → zkusit vše

	assert.deepEqual( ipFieldsOf( FREE_HTTP ), [ 'clientIP', 'clientCountryName' ] );
	assert.deepEqual( ipFieldsOf( { availableFields: [ 'clientCountryName' ] } ), [] );
	assert.deepEqual( eventFieldsOf( { availableFields: [ 'clientIP' ] } ), [ 'datetime', 'action', 'source', 'sampleInterval', 'clientIP' ] );
	assert.deepEqual( eventFieldsOf( { availableFields: [] } ), [ ...EVENT_FIELDS ] );

	const events = eventsWindow( { maxDuration: 7 * DAY, notOlderThan: 31 * DAY, maxPageSize: 500 }, window, TIME );
	assert.deepEqual( events, { since: isoTime( window.start ), until: isoTime( TIME ), limit: 500 } ); // 3 dny se do 7 vejdou
	const wide = { ...window, start: utcDayStart( TIME ) - 29 * DAY };
	assert.equal( eventsWindow( { maxDuration: 7 * DAY, notOlderThan: 31 * DAY }, wide, TIME ).since, isoTime( TIME - 7 * DAY ) ); // tarif událostí dovolí míň

	assert.equal( daysFrom( new URL( 'https://x.pages.dev/api/dashboard/security?days=7' ) ), 7 );
	assert.equal( daysFrom( new URL( 'https://x.pages.dev/api/dashboard/security?days=999' ) ), 31 );
	assert.equal( daysFrom( new URL( 'https://x.pages.dev/api/dashboard/security' ) ), SECURITY_DAYS );
} );

test( 'vlastnosti po dnech: součet zón, nuly, nejčastější hodnoty, chyba části', () => {
	const window = { since: date( 2 ), until: date( 0 ), days: 3 };
	const zones = [
		{ id: ZONE, report: { window, breakdowns: { dimensions: { browsers: true, countries: true, deviceTypes: false }, result: { ...zoneData( {
			totals: [ { count: 100, avg: { sampleInterval: 1 }, dimensions: { date: date( 0 ) } }, { count: 10, avg: { sampleInterval: 1 }, dimensions: { date: date( 2 ) } } ],
			browsers: [
				{ count: 60, dimensions: { date: date( 0 ), userAgentBrowser: 'Chrome' } },
				{ count: 30, dimensions: { date: date( 0 ), userAgentBrowser: 'Firefox' } },
				{ count: 10, dimensions: { date: date( 2 ), userAgentBrowser: 'Chrome' } },
				{ count: 5, dimensions: { date: date( 9 ), userAgentBrowser: 'Mimo' } }, // mimo rozsah
			],
		} ), errors: [ { message: 'limit exceeded', path: [ 'viewer', 'zones', 0, 'countries' ] } ] } } } },
		{ id: 'b'.repeat( 32 ), report: { window, breakdowns: { dimensions: { browsers: true }, result: zoneData( {
			totals: [ { count: 50, avg: { sampleInterval: 10 }, dimensions: { date: date( 0 ) } } ],
			browsers: [ { count: 50, dimensions: { date: date( 0 ), userAgentBrowser: 'Firefox' } } ],
		} ) } } },
		{ id: 'c'.repeat( 32 ), report: { error: { code: ERRORS.ZONE_ACCESS, message: 'x' } } },
	];
	const shaped = shapeBreakdowns( zones, window );
	assert.equal( shaped.failedZones, 1 );
	assert.equal( shaped.sampled, true );
	assert.deepEqual( shaped.days.map( ( day ) => [ day.date, day.requests ] ), [ [ date( 0 ), 150 ], [ date( 1 ), 0 ], [ date( 2 ), 10 ] ] );
	assert.deepEqual( shaped.days[ 0 ].browsers, [ { value: 'Firefox', count: 80 }, { value: 'Chrome', count: 60 } ] );
	assert.deepEqual( shaped.days[ 1 ].browsers, [] );
	assert.equal( shaped.dimensions.deviceTypes.available, false );
	assert.equal( shaped.dimensions.countries.error.code, ERRORS.GRAPHQL );
	assert.equal( 'countries' in shaped.days[ 0 ], false ); // chyba → den hodnoty nemá (WordPress historii nepřepíše)
	assert.equal( 'deviceTypes' in shaped.days[ 0 ], false );

	const many = [ { id: ZONE, report: { window, breakdowns: { dimensions: { countries: true }, result: zoneData( {
		totals: [],
		countries: Array.from( { length: ITEMS_PER_DAY + 7 }, ( _, index ) => ( { count: index + 1, dimensions: { date: date( 0 ), clientCountryName: 'C' + index } } ) ),
	} ) } } } ];
	assert.equal( shapeBreakdowns( many, window ).days[ 0 ].countries.length, ITEMS_PER_DAY );
	assert.equal( shapeBreakdowns( [ zones[ 2 ] ], window ).error.code, ERRORS.ZONE_ACCESS );
} );

test( 'IP adresy a události: součet, řazení, zkrácení a neúplný rozsah', () => {
	const window = { since: date( 1 ), until: date( 0 ), days: 2 };
	const ips = shapeIps( [ { id: ZONE, report: { window, ips: { fields: [ 'clientIP', 'clientCountryName' ], result: zoneData( { ips: [
		{ count: 7, dimensions: { date: date( 0 ), clientIP: '192.0.2.1', clientCountryName: 'CZ' } },
		{ count: 9, dimensions: { date: date( 0 ), clientIP: '2001:db8::1', clientCountryName: 'DE' } },
		{ count: 2, dimensions: { date: date( 1 ), clientIP: '192.0.2.1', clientCountryName: 'CZ' } },
	] } ) } } } ], window );
	assert.deepEqual( ips.days.map( ( day ) => day.date ), [ date( 0 ), date( 1 ) ] );
	assert.deepEqual( ips.days[ 0 ].items[ 0 ], { ip: '2001:db8::1', count: 9, country: 'DE', asn: null, asnName: null } );
	assert.deepEqual( ips.fields, [ 'clientIP', 'clientCountryName' ] );

	const eventWindow = { since: isoTime( TIME - 2 * DAY ), until: isoTime( TIME ), limit: 2 };
	const rows = [
		{ datetime: isoTime( TIME - 100 ), action: 'block', source: 'firewallManaged', sampleInterval: 1, clientIP: '192.0.2.1', clientRequestPath: '/wp-login.php', userAgent: 'x'.repeat( 400 ), ruleId: '' },
		{ datetime: isoTime( TIME - 3600 ), action: 'managed_challenge', source: 'bic', sampleInterval: 1, clientIP: '192.0.2.2' },
	];
	const events = shapeEvents( [ { id: ZONE, report: { window, events: { window: eventWindow, fields: [ ...EVENT_REQUIRED_FIELDS, 'clientIP', 'clientRequestPath', 'userAgent', 'ruleId' ], result: zoneData( { events: rows } ) } } } ] );
	assert.equal( events.items.length, 2 );
	assert.equal( events.truncated, true ); // tolik, kolik je limit → starší mohou chybět
	assert.equal( events.completeSince, rows[ 1 ].datetime );
	assert.deepEqual( [ events.items[ 0 ].kind, events.items[ 1 ].kind ], [ 'blocked', 'challenged' ] );
	assert.equal( events.items[ 0 ].userAgent.length, 300 ); // zkrácený text
	assert.equal( 'ruleId' in events.items[ 0 ], false ); // prázdná pole se vynechají
	assert.ok( events.missingFields.includes( 'rayName' ) );
	assert.deepEqual( eventOf( { action: 'log', edgeResponseStatus: '403' }, [ 'action', 'edgeResponseStatus' ] ), { kind: 'other', action: 'log', edgeResponseStatus: 403 } );
} );

test( '[2026-12-18] zobrazení stránek: cesta, filtry podle tarifu, součet zón, soubory pryč, zkrácení', () => {
	assert.equal( normalizePagePath( '/%C4%8Dl%C3%A1nek' ), '/článek/' );
	assert.equal( normalizePagePath( '/clanek/index.html' ), '/clanek/' );
	assert.equal( normalizePagePath( '/index.html' ), '/' );
	assert.equal( normalizePagePath( '/' ), '/' );
	assert.equal( normalizePagePath( '/404.html' ), '/404.html' );
	assert.equal( normalizePagePath( '/wp-content/uploads/obrazek.webp' ), null );
	assert.equal( normalizePagePath( '/%E0%A4%A' ), '/%E0%A4%A/' ); // neplatné kódování zůstane
	assert.equal( normalizePagePath( 'bez-lomitka' ), null );

	const free = pageFilters( FREE_HTTP, [ 'Example.cz.', 'example.cz' ] );
	assert.deepEqual( free.filters, { status: true, html: false, eyeball: false, ownHosts: true, noVerifiedBots: true } );
	assert.deepEqual( free.conditions, [ 'edgeResponseStatus: 200', 'clientRequestHTTPHost_in: ["example.cz"]', 'verifiedBotCategory: ""' ] );
	assert.equal( pageFilters( { availableFields: [] }, [] ).filters.ownHosts, false ); // bez domén filtr hostitele nemá smysl
	assert.equal( pageFilters( { availableFields: [] }, [ 'a.cz' ] ).conditions.length, 5 ); // nevíme → zkusit vše

	const filters = { status: true, html: false, eyeball: false, ownHosts: true, noVerifiedBots: true };
	const rows = ( items ) => zoneData( { pages: items.map( ( [ path, count, sampleInterval = 1 ] ) => ( { count, avg: { sampleInterval }, dimensions: { clientRequestPath: path } } ) ) } );
	const shaped = shapePages( [
		{ id: ZONE, report: { pages: { filters, limit: 100, result: rows( [ [ '/', 40 ], [ '/style.css', 90 ], [ '/%C4%8Dl%C3%A1nek/', 12 ] ] ) } } },
		{ id: 'b'.repeat( 32 ), report: { pages: { filters: { ...filters, noVerifiedBots: false }, limit: 100, result: rows( [ [ '/článek/', 3, 10 ], [ '/clanek/index.html', 2 ] ] ) } } },
	] );
	assert.deepEqual( shaped.items, [ { path: '/', views: 40 }, { path: '/článek/', views: 15 }, { path: '/clanek/', views: 2 } ] );
	assert.equal( shaped.filters.noVerifiedBots, false ); // filtr platí, jen když platil ve všech zónách
	assert.equal( shaped.filters.status, true );
	assert.equal( shaped.sampled, true );
	assert.equal( shaped.truncated, false );
	assert.equal( shaped.minViews, null );
	assert.equal( shaped.failedZones, 0 );

	const many = shapePages( [ { id: ZONE, report: { pages: { filters, limit: 10000, result: rows( Array.from( { length: PAGES_LIMIT + 5 }, ( _, index ) => [ '/s' + index + '/', 1000 - index ] ) ) } } } ] );
	assert.equal( many.items.length, PAGES_LIMIT );
	assert.equal( many.truncated, true );
	assert.equal( many.minViews, 1000 - PAGES_LIMIT + 1 );
	assert.equal( shapePages( [ { id: ZONE, report: { pages: { filters, limit: 2, result: rows( [ [ '/', 5 ], [ '/a/', 1 ] ] ) } } } ] ).truncated, true ); // dotaz narazil na limit skupin

	const failedOne = shapePages( [
		{ id: ZONE, report: { pages: { filters, limit: 100, result: rows( [ [ '/', 1 ] ] ) } } },
		{ id: 'b'.repeat( 32 ), report: { pages: { filters, limit: 100, result: { data: null, errors: [ { message: 'x' } ] } } } },
	] );
	assert.equal( failedOne.failedZones, 1 ); // WordPress pak historii nepřepíše
	assert.equal( shapePages( [ { id: ZONE, report: { pages: { error: { code: ERRORS.FIELDS, message: 'x' } } } } ] ).error.code, ERRORS.FIELDS );
} );

test( 's API tokenem: čtyři dotazy, osobní údaje v personal, opakování bez polí a paměť instance', async () => {
	const calls = [];
	const queries = [];
	const pageQueries = [];
	globalThis.fetch = async ( input, init = {} ) => {
		const url = String( input );
		calls.push( url );
		assert.equal( new Headers( init.headers ).get( 'Authorization' ), 'Bearer token' );
		if ( url.endsWith( `/accounts/${ ACCOUNT }/pages/projects/${ PROJECT }/domains` ) ) {
			return ok( [ { name: 'example.cz', zone_tag: ZONE } ] );
		}
		if ( url.endsWith( `/zones/${ ZONE }` ) ) {
			return ok( { name: 'example.cz', status: 'active', paused: false, plan: { name: 'Free Website' } } );
		}
		const query = JSON.parse( init.body ).query;
		queries.push( query );
		if ( query.includes( 'DdtSecurityZoneSettings' ) ) {
			return graphqlResponse( { viewer: { zones: [ { settings: { httpRequestsAdaptiveGroups: FREE_HTTP, firewallEventsAdaptive: FREE_EVENTS } } ] } } );
		}
		if ( query.includes( 'DdtSecurityBreakdowns' ) ) {
			if ( query.includes( 'clientDeviceType' ) && query.includes( 'userAgentOS' ) ) { // celý dotaz „neprojde ověřením“ → části zvlášť
				return graphqlResponse( null, [ { message: 'unknown field' } ] );
			}
			if ( query.includes( 'clientDeviceType' ) ) {
				return graphqlResponse( null, [ { message: 'unknown field clientDeviceType' } ] );
			}
			return graphqlResponse( { viewer: { zones: [ {
				totals: [ { count: 40, avg: { sampleInterval: 1 }, dimensions: { date: date( 0 ) } } ],
				operatingSystems: [ { count: 40, dimensions: { date: date( 0 ), userAgentOS: 'Windows' } } ],
				browsers: [ { count: 40, dimensions: { date: date( 0 ), userAgentBrowser: 'Chrome' } } ],
				methods: [ { count: 40, dimensions: { date: date( 0 ), clientRequestHTTPMethodName: 'GET' } } ],
				countries: [ { count: 40, dimensions: { date: date( 0 ), clientCountryName: 'CZ' } } ],
				httpVersions: [ { count: 40, dimensions: { date: date( 0 ), clientRequestHTTPProtocol: 'HTTP/2' } } ],
			} ] } } );
		}
		if ( query.includes( 'DdtSecurityIps' ) ) {
			assert.match( query, /clientIP clientCountryName/ );
			return graphqlResponse( { viewer: { zones: [ { ips: [ { count: 40, dimensions: { date: date( 0 ), clientIP: '192.0.2.1', clientCountryName: 'CZ' } } ] } ] } } );
		}
		if ( query.includes( 'DdtSecurityEvents' ) ) {
			if ( query.includes( 'clientRequestQuery' ) ) { // pole ze seznamu tarifu, které schéma přesto odmítne → znovu jen povinná
				return graphqlResponse( null, [ { message: 'unknown field clientRequestQuery' } ] );
			}
			assert.match( query, /orderBy: \[datetime_DESC\]/ );
			return graphqlResponse( { viewer: { zones: [ { events: [ { datetime: isoTime( TIME - 60 ), action: 'block', source: 'firewallManaged', sampleInterval: 1 } ] } ] } } );
		}
		if ( query.includes( 'DdtSecurityPages' ) ) { // [2026-12-18]
			pageQueries.push( query );
			if ( query.includes( 'verifiedBotCategory' ) ) { // filtr, který schéma přesto odmítne → znovu bez filtrů
				return graphqlResponse( null, [ { message: 'unknown field verifiedBotCategory' } ] );
			}
			return graphqlResponse( { viewer: { zones: [ { pages: [
				{ count: 30, avg: { sampleInterval: 1 }, dimensions: { clientRequestPath: '/' } },
				{ count: 50, avg: { sampleInterval: 1 }, dimensions: { clientRequestPath: '/style.css' } },
				{ count: 12, avg: { sampleInterval: 1 }, dimensions: { clientRequestPath: '/%C4%8Dl%C3%A1nek/' } },
			] } ] } } );
		}
		assert.fail( 'nečekaný požadavek ' + url );
	};

	const report = await buildSecurityReport( { DASHBOARD_API_TOKEN: 'token' }, CLAIMS, TIME );
	assert.equal( report.version, 1 );
	const { cloudflare, personal } = report;
	assert.deepEqual( cloudflare.window, { since: date( SECURITY_DAYS - 1 ), until: date( 0 ), days: SECURITY_DAYS } );
	assert.equal( cloudflare.zones.items[ 0 ].plan, 'Free Website' );
	assert.equal( cloudflare.breakdowns.days.length, SECURITY_DAYS );
	assert.deepEqual( cloudflare.breakdowns.days[ 0 ].browsers, [ { value: 'Chrome', count: 40 } ] );
	assert.equal( cloudflare.breakdowns.days[ 0 ].requests, 40 );
	assert.equal( cloudflare.breakdowns.dimensions.deviceTypes.error.code, ERRORS.GRAPHQL ); // jen ta jedna část
	assert.equal( cloudflare.breakdowns.dimensions.countries.error, undefined );
	assert.equal( JSON.stringify( cloudflare ).includes( '192.0.2.1' ), false ); // IP adresy jen v personal
	assert.equal( personal.ips.days[ 0 ].items[ 0 ].ip, '192.0.2.1' );
	assert.deepEqual( personal.events.fields, [ ...EVENT_REQUIRED_FIELDS ] );
	assert.ok( personal.events.missingFields.includes( 'clientIP' ) );
	assert.equal( personal.events.items[ 0 ].kind, 'blocked' );
	assert.equal( personal.events.since, isoTime( TIME - 7 * DAY ) ); // tarif událostí dovolí 7 dní
	assert.equal( pageQueries.length, 2 );
	assert.match( pageQueries[ 0 ], /edgeResponseStatus: 200, clientRequestHTTPHost_in: \["example\.cz"\], verifiedBotCategory: ""/ );
	assert.doesNotMatch( pageQueries[ 1 ], /edgeResponseStatus|clientRequestHTTPHost_in/ );
	assert.deepEqual( cloudflare.pages.items, [ { path: '/', views: 30 }, { path: '/článek/', views: 12 } ] );
	assert.deepEqual( Object.values( cloudflare.pages.filters ), [ false, false, false, false, false ] ); // druhý dotaz už bez filtrů
	assert.equal( JSON.stringify( cloudflare.pages ).includes( '192.0.2.1' ), false );

	const count = calls.length;
	const again = await buildSecurityReport( { DASHBOARD_API_TOKEN: 'token' }, CLAIMS, TIME + 10 );
	assert.equal( calls.length, count ); // paměť instance
	assert.ok( again.cloudflare.cachedAt );
	assert.equal( again.personal.ips.days[ 0 ].items[ 0 ].ip, '192.0.2.1' );
} );

test( 'bez tokenu, bez účtu, bez zóny a bez přístupu k zóně', async () => {
	globalThis.fetch = async () => assert.fail( 'bez tokenu se API nevolá' );
	assert.equal( ( await buildSecurityReport( {}, CLAIMS, TIME ) ).cloudflare.error.code, ERRORS.TOKEN_MISSING );
	assert.equal( ( await buildSecurityReport( { DASHBOARD_API_TOKEN: 'x' }, { ...CLAIMS, project: '' }, TIME ) ).cloudflare.error.code, ERRORS.NOT_CONFIGURED );
	globalThis.fetch = async () => ok( [ { name: 'web.pages.dev', zone_tag: '' } ] );
	assert.equal( ( await buildSecurityReport( { DASHBOARD_API_TOKEN: 'x' }, CLAIMS, TIME ) ).cloudflare.error.code, ERRORS.NO_ZONE );
	clearSecurityCaches();
	globalThis.fetch = async ( input ) => {
		const url = String( input );
		if ( url.endsWith( '/domains' ) ) {
			return ok( [ { name: 'example.cz', zone_tag: ZONE } ] );
		}
		if ( url.endsWith( `/zones/${ ZONE }` ) ) {
			return ok( { name: 'example.cz' } );
		}
		return graphqlResponse( null, [ { message: 'not authorized for that account' } ] );
	};
	const report = await buildSecurityReport( { DASHBOARD_API_TOKEN: 'x' }, CLAIMS, TIME );
	assert.equal( report.cloudflare.zones.items[ 0 ].error.code, ERRORS.ZONE_ACCESS );
	assert.equal( report.cloudflare.breakdowns.error.code, ERRORS.ZONE_ACCESS );
	assert.equal( report.personal.events.error.code, ERRORS.ZONE_ACCESS );
} );
