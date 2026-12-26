/**
* [2026-12-22] Testy API pro rychlost webu ve WordPressu (functions/_lib/dashboard-pagespeed.js, trasa
* /api/dashboard/pagespeed): co měřit z tokenu (jen stránky téhož webu), Chrome UX Report (záznam, historie po týdnech,
* málo údajů, chyby klíče zastaví další dotazy, paměť instance) a měření PageSpeed Insights (zkrácený výsledek,
* doporučení, nesplněné audity, chyba Lighthouse, odmítnutý výběr polí, bez klíče). API Googlu je podvržené přes fetch.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test dashboard-pagespeed.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ERRORS, TOKEN_SCOPE } from '../functions/_lib/dashboard.js';
import {
	CACHE_SECONDS,
	CRUX_HISTORY_URL,
	CRUX_RECORD_URL,
	HISTORY_PERIODS,
	KEY_SECRET,
	MAX_URLS,
	PAGESPEED_ERRORS,
	PSI_FIELDS,
	PSI_URL,
	RUN_CLAIM,
	RUN_TOKEN_SCOPE,
	TARGET_CLAIM,
	buildPageSpeedReport,
	clearPageSpeedCaches,
	cruxHistorySummary,
	cruxRecordSummary,
	googleError,
	handlePageSpeedRequest,
	isUrlOfOrigin,
	psiUrl,
	runOf,
	runSummary,
	targetOf,
} from '../functions/_lib/dashboard-pagespeed.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const ORIGIN = 'https://projekt.pages.dev';
const SITE = 'https://web.cz';
const KEY = 'AIza-testovaci-klic';
const TIME = Date.UTC( 2026, 11, 22, 8, 0, 0 ) / 1000;
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;
const json = ( data, status = 200 ) => new Response( data === null ? null : JSON.stringify( data ), { status } );

afterEach( () => {
	globalThis.fetch = originalFetch;
	clearPageSpeedCaches();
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

/** @returns {Object} metrika záznamu CrUX (histogram se 3 pásmy a p75) */
const metric = ( p75, good, ni ) => ( { histogram: [ { start: 0, end: 1, density: good }, { start: 1, end: 2, density: ni }, { start: 2, density: Math.round( ( 1 - good - ni ) * 10000 ) / 10000 } ], percentiles: { p75 } } );

/** @returns {Object} odpověď queryRecord */
const record = ( key, formFactor ) => ( {
	record: {
		key: { ...key, formFactor },
		metrics: {
			largest_contentful_paint: metric( formFactor === 'PHONE' ? 2900 : 1800, 0.7, 0.2 ),
			interaction_to_next_paint: metric( 150, 0.85, 0.1 ),
			cumulative_layout_shift: metric( '0.05', 0.9, 0.06 ),
			first_contentful_paint: metric( 1300, 0.8, 0.15 ),
			experimental_time_to_first_byte: metric( 600, 0.75, 0.2 ),
			round_trip_time: { percentiles: { p75: 120 } },
		},
		collectionPeriod: { firstDate: { year: 2026, month: 11, day: 23 }, lastDate: { year: 2026, month: 12, day: 20 } },
	},
	...( key.url ? { urlNormalizationDetails: { originalUrl: key.url, normalizedUrl: key.url.replace( /\?.*$/, '' ) } } : {} ),
} );

/** @returns {Object} odpověď queryHistoryRecord (3 týdny, v prvním údaje chybí) */
const history = ( key, formFactor, count ) => ( {
	record: {
		key: { ...key, formFactor },
		metrics: {
			largest_contentful_paint: { histogramTimeseries: [ { start: 0, end: 2500, densities: [ 'NaN', 0.7, 0.72 ] }, { start: 2500, end: 4000, densities: [ 'NaN', 0.2, 0.18 ] }, { start: 4000, densities: [ 'NaN', 0.1, 0.1 ] } ], percentilesTimeseries: { p75s: [ null, 2600, 2400 ] } },
			cumulative_layout_shift: { histogramTimeseries: [ { start: '0.00', end: '0.10', densities: [ 'NaN', 0.9, 0.91 ] }, { start: '0.10', end: '0.25', densities: [ 'NaN', 0.06, 0.05 ] }, { start: '0.25', densities: [ 'NaN', 0.04, 0.04 ] } ], percentilesTimeseries: { p75s: [ null, '0.05', '0.04' ] } },
		},
		collectionPeriods: [
			{ firstDate: { year: 2026, month: 11, day: 9 }, lastDate: { year: 2026, month: 12, day: 6 } },
			{ firstDate: { year: 2026, month: 11, day: 16 }, lastDate: { year: 2026, month: 12, day: 13 } },
			{ firstDate: { year: 2026, month: 11, day: 23 }, lastDate: { year: 2026, month: 12, day: 20 } },
		],
		count,
	},
} );

/**
* Podvržené CrUX API: záznamy a historie; options.noData = adresy bez údajů, options.error = odpověď chyby pro všechno,
* options.historyCount = počet týdnů, který API přijme (jinak HTTP 400).
*
* @returns {Object} { calls, bodies }
*/
const mockCrux = function ( /** @type {Object} */ options = {} )
{
	const calls = [];
	const bodies = [];
	globalThis.fetch = async ( input, init = {} ) => {
		const url = new URL( String( input ) );
		calls.push( url.origin + url.pathname );
		assert.equal( init.method, 'POST' );
		assert.equal( url.searchParams.get( 'key' ), KEY );
		assert.ok( init.signal instanceof AbortSignal );
		const body = JSON.parse( init.body );
		bodies.push( body );
		if ( options.error ) {
			return json( options.error.body, options.error.status );
		}
		const key = body.origin ? { origin: body.origin } : { url: body.url };
		if ( options.noData?.includes( body.origin ?? body.url ) ) {
			return json( { error: { code: 404, message: 'chrome ux report data not found', status: 'NOT_FOUND' } }, 404 );
		}
		if ( url.origin + url.pathname === CRUX_HISTORY_URL ) {
			if ( options.historyCount && body.collectionPeriodCount !== undefined && body.collectionPeriodCount !== options.historyCount ) {
				return json( { error: { code: 400, message: 'Invalid collection period count.', status: 'INVALID_ARGUMENT' } }, 400 );
			}
			return json( history( key, body.formFactor, body.collectionPeriodCount ) );
		}
		assert.equal( url.origin + url.pathname, CRUX_RECORD_URL );
		return json( record( key, body.formFactor ) );
	};
	return { calls, bodies };
};

/** @returns {Object} odpověď runPagespeed (zkrácená, ale se vším, co funkce čte) */
const pageSpeedResponse = function ( /** @type {Object} */ overrides = {} )
{
	return {
		id: SITE + '/clanek/',
		analysisUTCTimestamp: '2026-12-22T08:00:05.000Z',
		loadingExperience: { overall_category: 'AVERAGE', metrics: {} },
		originLoadingExperience: { overall_category: 'FAST' },
		lighthouseResult: {
			requestedUrl: SITE + '/clanek/',
			finalUrl: SITE + '/clanek/',
			lighthouseVersion: '12.8.2',
			fetchTime: '2026-12-22T08:00:00.000Z',
			runWarnings: [ 'The page loaded too slowly to finish within the time limit. [Learn more](https://example.com/docs).\nDruhý řádek' ],
			categories: {
				performance: { id: 'performance', score: 0.874, auditRefs: [
					{ id: 'first-contentful-paint', weight: 10, group: 'metrics' },
					{ id: 'largest-contentful-paint', weight: 25, group: 'metrics' },
					{ id: 'render-blocking-insight', weight: 0, group: 'insights' },
					{ id: 'image-delivery-insight', weight: 0, group: 'insights' },
					{ id: 'unused-javascript', weight: 0, group: 'hidden' },
					{ id: 'font-display-insight', weight: 0, group: 'insights' }, // splněné
					{ id: 'third-parties-insight', weight: 0, group: 'insights' }, // informativní
				] },
				accessibility: { id: 'accessibility', score: 0.95, auditRefs: [
					{ id: 'color-contrast', weight: 7, group: 'a11y-color-contrast' },
					{ id: 'image-alt', weight: 10, group: 'a11y-names-labels' },
					{ id: 'aria-allowed-attr', weight: 10, group: 'a11y-aria' }, // nepoužitelný
					{ id: 'tabindex', weight: 0, group: 'a11y-navigation' }, // váha 0
				] },
				seo: { id: 'seo', score: null, auditRefs: [] },
			},
			audits: {
				'first-contentful-paint': { id: 'first-contentful-paint', title: 'First Contentful Paint', score: 0.95, scoreDisplayMode: 'numeric', numericValue: 1234.56, displayValue: '1.2 s' },
				'largest-contentful-paint': { id: 'largest-contentful-paint', title: 'Largest Contentful Paint', score: 0.6, scoreDisplayMode: 'numeric', numericValue: 3012.4, displayValue: '3.0 s' },
				'total-blocking-time': { id: 'total-blocking-time', score: 1, scoreDisplayMode: 'numeric', numericValue: 40 },
				'cumulative-layout-shift': { id: 'cumulative-layout-shift', score: 1, scoreDisplayMode: 'numeric', numericValue: 0.04567 },
				'speed-index': { id: 'speed-index', score: 0.9, scoreDisplayMode: 'numeric', numericValue: 2500.2 },
				'render-blocking-insight': { id: 'render-blocking-insight', title: 'Render blocking requests', score: 0, scoreDisplayMode: 'metricSavings', displayValue: 'Est savings of 300 ms', metricSavings: { FCP: 300, LCP: 300 } },
				'image-delivery-insight': { id: 'image-delivery-insight', title: 'Improve image delivery with `<picture>`', score: 0.5, scoreDisplayMode: 'metricSavings', displayValue: 'Est savings of 120 KiB', metricSavings: { LCP: 150 } },
				'unused-javascript': { id: 'unused-javascript', title: 'Reduce unused JavaScript', score: 0, scoreDisplayMode: 'metricSavings', metricSavings: { LCP: 900 } },
				'font-display-insight': { id: 'font-display-insight', title: 'Font display', score: 1, scoreDisplayMode: 'metricSavings' },
				'third-parties-insight': { id: 'third-parties-insight', title: '3rd parties', score: null, scoreDisplayMode: 'informative' },
				'color-contrast': { id: 'color-contrast', title: 'Background and foreground colors do not have a sufficient contrast ratio.', score: 0, scoreDisplayMode: 'binary' },
				'image-alt': { id: 'image-alt', title: 'Image elements have `[alt]` attributes', score: 1, scoreDisplayMode: 'binary' },
				'aria-allowed-attr': { id: 'aria-allowed-attr', title: 'ARIA', score: null, scoreDisplayMode: 'notApplicable' },
				tabindex: { id: 'tabindex', title: 'tabindex', score: 0, scoreDisplayMode: 'binary' },
			},
			...overrides.lighthouseResult,
		},
		...overrides.top,
	};
};

test( 'co měřit: jen https stránky téhož webu, bez opakování, nejvýš MAX_URLS, zařízení podle tokenu', () => {
	assert.ok( isUrlOfOrigin( SITE + '/', SITE ) );
	assert.ok( isUrlOfOrigin( SITE + '/clanek/?a=1', SITE ) );
	for ( const invalid of [ SITE, SITE + '/#kotva', 'http://web.cz/', 'https://jiny.cz/', 'https://web.cz.utocnik.cz/', 'https://user:heslo@web.cz/', 'https://web.cz:8443/', SITE + '/' + 'a'.repeat( 2100 ), 42 ] ) {
		assert.ok( !isUrlOfOrigin( invalid, SITE ), String( invalid ).slice( 0, 60 ) );
	}
	const urls = [ SITE + '/', SITE + '/', 'https://jiny.cz/', ...Array.from( { length: 12 }, ( _, index ) => `${ SITE }/${ index }/` ) ];
	const target = targetOf( { [ TARGET_CLAIM ]: { origin: SITE + '/', urls, formFactors: [ 'DESKTOP', 'TABLET', 'x' ] } } );
	assert.equal( target.origin, SITE );
	assert.equal( target.urls.length, MAX_URLS );
	assert.equal( target.urls[ 0 ], SITE + '/' );
	assert.equal( target.urls[ 1 ], SITE + '/0/' );
	assert.deepEqual( target.formFactors, [ 'DESKTOP' ] );
	assert.deepEqual( targetOf( { [ TARGET_CLAIM ]: { origin: SITE } } ), { origin: SITE, urls: [], formFactors: [ 'PHONE', 'DESKTOP' ] } );
	for ( const invalid of [ {}, { [ TARGET_CLAIM ]: 'x' }, { [ TARGET_CLAIM ]: [] }, { [ TARGET_CLAIM ]: { origin: 'http://web.cz' } }, { [ TARGET_CLAIM ]: { origin: SITE + '/cesta' } } ] ) {
		assert.equal( targetOf( invalid ), null );
	}
} );

test( 'měření z tokenu: adresa webu, zařízení, kategorie, jazyk a krátká platnost', () => {
	const target = targetOf( { [ TARGET_CLAIM ]: { origin: SITE } } );
	const payload = ( run, ttl = 120 ) => ( { iat: TIME, exp: TIME + ttl, [ RUN_CLAIM ]: run } );
	assert.deepEqual( runOf( payload( { url: SITE + '/', strategy: 'mobile', categories: [ 'seo', 'performance', 'pwa' ], locale: 'en-US' } ), target ), { url: SITE + '/', strategy: 'mobile', categories: [ 'performance', 'seo' ], locale: 'en-US' } );
	assert.deepEqual( runOf( payload( { url: SITE + '/', strategy: 'desktop', locale: '<script>' } ), target ), { url: SITE + '/', strategy: 'desktop', categories: [ 'performance' ], locale: 'cs' } );
	const code = ( callback ) => {
		try {
			callback();
		} catch ( error ) {
			return error.status + ' ' + error.code;
		}
		return 'bez chyby';
	};
	assert.equal( code( () => runOf( payload( undefined ), target ) ), '400 ' + PAGESPEED_ERRORS.NO_RUN );
	assert.equal( code( () => runOf( payload( { url: SITE + '/', strategy: 'tablet' } ), target ) ), '400 ' + PAGESPEED_ERRORS.NO_RUN );
	assert.equal( code( () => runOf( payload( { url: 'https://jiny.cz/', strategy: 'mobile' } ), target ) ), '400 ' + PAGESPEED_ERRORS.NO_RUN );
	assert.equal( code( () => runOf( payload( { url: SITE + '/', strategy: 'mobile' } ), null ) ), '400 ' + PAGESPEED_ERRORS.NO_TARGET );
	assert.equal( code( () => runOf( payload( { url: SITE + '/', strategy: 'mobile' }, 300 ), target ) ), '401 ' + ERRORS.INVALID_TOKEN );
} );

test( 'chyby Googlu: klíč, omezení klíče, vypnuté API, limit, málo údajů, Lighthouse', () => {
	const cases = [
		[ 400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [ { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' } ] } }, 'crux', PAGESPEED_ERRORS.KEY_INVALID ],
		[ 403, { error: { code: 403, message: 'Requests to this API chromeuxreport.googleapis.com method google.chrome.uxreport.v1.ChromeUXReportService.QueryRecord are blocked.', status: 'PERMISSION_DENIED' } }, 'crux', PAGESPEED_ERRORS.KEY_BLOCKED ],
		[ 403, { error: { code: 403, message: 'Requests from referer <empty> are blocked.', status: 'PERMISSION_DENIED', details: [ { reason: 'API_KEY_HTTP_REFERRER_BLOCKED' } ] } }, 'pagespeed', PAGESPEED_ERRORS.KEY_RESTRICTED ],
		[ 403, { error: { code: 403, message: 'Requests from referer <empty> are blocked.' } }, 'pagespeed', PAGESPEED_ERRORS.KEY_RESTRICTED ],
		[ 403, { error: { code: 403, message: 'Chrome UX Report API has not been used in project 123 before or it is disabled.', details: [ { reason: 'SERVICE_DISABLED' } ] } }, 'crux', PAGESPEED_ERRORS.API_DISABLED ],
		[ 429, { error: { code: 429, message: 'Quota exceeded for quota metric \'Queries\'', status: 'RESOURCE_EXHAUSTED' } }, 'pagespeed', PAGESPEED_ERRORS.QUOTA ],
		[ 404, { error: { code: 404, message: 'chrome ux report data not found' } }, 'crux', PAGESPEED_ERRORS.NO_DATA ],
		[ 404, null, 'pagespeed', PAGESPEED_ERRORS.GOOGLE ],
		[ 500, { error: { code: 500, message: 'Lighthouse returned error: FAILED_DOCUMENT_REQUEST. Lighthouse was unable to reliably load the page you requested.' } }, 'pagespeed', PAGESPEED_ERRORS.LIGHTHOUSE ],
	];
	for ( const [ status, data, api, code ] of cases ) {
		const error = googleError( status, data, api );
		assert.equal( error.code, code, `${ status } ${ data?.error?.message }` );
		assert.equal( error.details.status, status );
		assert.equal( error.details.api, api );
	}
	assert.match( googleError( 500, cases.at( -1 )[ 1 ], 'pagespeed' ).message, /^FAILED_DOCUMENT_REQUEST/ );
	assert.equal( googleError( 502, null, 'crux' ).message, 'HTTP 502' );
} );

test( 'CrUX: záznam a historie zkrácené na p75 a podíly pásem, CLS jako číslo, chybějící týdny null', () => {
	const summary = cruxRecordSummary( record( { url: SITE + '/?utm=x' }, 'PHONE' ) );
	assert.deepEqual( summary.period, { firstDate: '2026-11-23', lastDate: '2026-12-20' } );
	assert.deepEqual( Object.keys( summary.metrics ), [ 'lcp', 'inp', 'cls', 'fcp', 'ttfb' ] );
	assert.deepEqual( summary.metrics.lcp, { p75: 2900, good: 0.7, ni: 0.2, poor: 0.1 } );
	assert.equal( summary.metrics.cls.p75, 0.05 );
	assert.equal( summary.normalizedUrl, SITE + '/' );
	const partial = cruxRecordSummary( { record: { metrics: { largest_contentful_paint: { percentiles: { p75: 1000 } }, time_to_first_byte: metric( 500, 0.8, 0.1 ) } } } );
	assert.deepEqual( partial, { period: { firstDate: null, lastDate: null }, metrics: { lcp: { p75: 1000, good: null, ni: null, poor: null }, ttfb: { p75: 500, good: 0.8, ni: 0.1, poor: 0.1 } } } );
	const series = cruxHistorySummary( history( { origin: SITE }, 'PHONE' ) );
	assert.deepEqual( series.periods.map( ( period ) => period.lastDate ), [ '2026-12-06', '2026-12-13', '2026-12-20' ] );
	assert.deepEqual( series.metrics.lcp, { p75s: [ null, 2600, 2400 ], good: [ null, 0.7, 0.72 ], ni: [ null, 0.2, 0.18 ], poor: [ null, 0.1, 0.1 ] } );
	assert.deepEqual( series.metrics.cls.p75s, [ null, 0.05, 0.04 ] );
	assert.equal( series.metrics.inp, undefined );
	assert.deepEqual( cruxHistorySummary( {} ), { periods: [], metrics: {} } );
} );

test( 'GET: celý web na obou zařízeních s historií, stránky, málo údajů jen u části, paměť instance', async () => {
	const { calls, bodies } = mockCrux( { noData: [ SITE + '/novy/' ] } );
	const target = targetOf( { [ TARGET_CLAIM ]: { origin: SITE, urls: [ SITE + '/', SITE + '/novy/' ] } } );
	const report = await buildPageSpeedReport( { [ KEY_SECRET ]: ` ${ KEY } ` }, target, TIME );
	assert.equal( report.version, 1 );
	assert.equal( report.generatedAt, '2026-12-22T08:00:00Z' );
	assert.deepEqual( report.settings, { key: true } );
	assert.equal( calls.length, 8 );
	assert.deepEqual( bodies[ 0 ], { origin: SITE, formFactor: 'PHONE' } ); // první záznam celého webu (chyba klíče by zastavila ostatní)
	assert.ok( bodies.some( ( body ) => body.collectionPeriodCount === HISTORY_PERIODS && body.formFactor === 'DESKTOP' ) );
	assert.equal( report.crux.origin.current.PHONE.metrics.lcp.p75, 2900 );
	assert.equal( report.crux.origin.current.DESKTOP.metrics.lcp.p75, 1800 );
	assert.deepEqual( report.crux.origin.history.PHONE.metrics.lcp.p75s, [ null, 2600, 2400 ] );
	assert.deepEqual( report.crux.urls.map( ( item ) => item.url ), [ SITE + '/', SITE + '/novy/' ] );
	assert.equal( report.crux.urls[ 0 ].current.DESKTOP.metrics.inp.p75, 150 );
	assert.equal( report.crux.urls[ 1 ].current.PHONE.error.code, PAGESPEED_ERRORS.NO_DATA );
	assert.equal( report.crux.cachedAt, undefined );
	const cached = await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, target, TIME + 60 );
	assert.equal( calls.length, 8, 'druhý dotaz z paměti (málo údajů paměť nezastaví)' );
	assert.equal( cached.crux.cachedAt, '2026-12-22T08:00:00Z' );
	assert.equal( cached.generatedAt, '2026-12-22T08:01:00Z' );
	await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, target, TIME + CACHE_SECONDS + 1 );
	assert.equal( calls.length, 16, 'po CACHE_SECONDS znovu' );
} );

test( 'GET: historie s jiným počtem týdnů, bez klíče, bez cíle, chyba klíče zastaví další dotazy', async () => {
	const retry = mockCrux( { historyCount: 25 } );
	const target = targetOf( { [ TARGET_CLAIM ]: { origin: SITE, formFactors: [ 'PHONE' ] } } );
	const report = await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, target, TIME );
	assert.equal( report.crux.origin.history.PHONE.metrics.lcp.p75s.length, 3 );
	assert.deepEqual( retry.bodies.filter( ( body ) => 'collectionPeriodCount' in body ).map( ( body ) => body.collectionPeriodCount ), [ HISTORY_PERIODS ] ); // druhý pokus bez počtu (výchozí)
	assert.equal( retry.calls.length, 3 );
	clearPageSpeedCaches();

	globalThis.fetch = async () => assert.fail( 'bez klíče a bez cíle se nic nestahuje' );
	const noKey = await buildPageSpeedReport( {}, target, TIME );
	assert.deepEqual( noKey.settings, { key: false } );
	assert.equal( noKey.crux.error.code, PAGESPEED_ERRORS.KEY_MISSING );
	assert.match( noKey.crux.error.message, new RegExp( KEY_SECRET ) );
	assert.equal( ( await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, null, TIME ) ).crux.error.code, PAGESPEED_ERRORS.NO_TARGET );

	const invalid = mockCrux( { error: { status: 400, body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', details: [ { reason: 'API_KEY_INVALID' } ] } } } } );
	const many = targetOf( { [ TARGET_CLAIM ]: { origin: SITE, urls: [ SITE + '/', SITE + '/a/' ] } } );
	const failed = await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, many, TIME );
	assert.equal( invalid.calls.length, 1 );
	assert.deepEqual( Object.keys( failed.crux ), [ 'error' ] );
	assert.equal( failed.crux.error.code, PAGESPEED_ERRORS.KEY_INVALID );
	assert.equal( failed.crux.error.status, 400 );
	await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, many, TIME + 1 );
	assert.equal( invalid.calls.length, 2, 'chyba se nepamatuje' );
} );

test( 'GET: limit vyčerpaný až v dalších dotazech → celé crux jako chyba, bez paměti', async () => {
	let count = 0;
	const ok = mockCrux();
	const mocked = globalThis.fetch;
	globalThis.fetch = async ( input, init ) => ++count === 1 ? mocked( input, init ) : json( { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } }, 429 );
	const target = targetOf( { [ TARGET_CLAIM ]: { origin: SITE, urls: [ SITE + '/' ] } } );
	const report = await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, target, TIME );
	assert.equal( report.crux.error.code, PAGESPEED_ERRORS.QUOTA );
	assert.equal( ok.calls.length, 1 );
	count = 0;
	globalThis.fetch = mocked;
	assert.equal( ( await buildPageSpeedReport( { [ KEY_SECRET ]: KEY }, target, TIME + 1 ) ).crux.error, undefined );
} );

test( 'PageSpeed Insights: adresa dotazu, zkrácený výsledek, doporučení podle úspory, nesplněné audity', () => {
	const run = { url: SITE + '/clanek/', strategy: 'mobile', categories: [ 'performance', 'accessibility', 'seo' ], locale: 'cs' };
	const url = new URL( psiUrl( run, KEY ) );
	assert.equal( url.origin + url.pathname, PSI_URL );
	assert.deepEqual( url.searchParams.getAll( 'category' ), [ 'performance', 'accessibility', 'seo' ] );
	assert.equal( url.searchParams.get( 'url' ), run.url );
	assert.equal( url.searchParams.get( 'strategy' ), 'mobile' );
	assert.equal( url.searchParams.get( 'locale' ), 'cs' );
	assert.equal( url.searchParams.get( 'fields' ), PSI_FIELDS );
	assert.equal( url.searchParams.get( 'key' ), KEY );
	assert.ok( !new URL( psiUrl( run, '', false ) ).searchParams.has( 'key' ) );
	assert.ok( !new URL( psiUrl( run, '', false ) ).searchParams.has( 'fields' ) );

	const summary = runSummary( pageSpeedResponse(), run, false );
	assert.equal( summary.finalUrl, SITE + '/clanek/' );
	assert.equal( summary.fetchTime, '2026-12-22T08:00:00.000Z' );
	assert.equal( summary.lighthouseVersion, '12.8.2' );
	assert.equal( summary.keyless, false );
	assert.deepEqual( summary.scores, { performance: 87, accessibility: 95, seo: null } );
	assert.deepEqual( summary.metrics, { fcp: 1235, lcp: 3012, tbt: 40, cls: 0.046, si: 2500 } );
	assert.deepEqual( summary.opportunities, [
		{ id: 'render-blocking-insight', title: 'Render blocking requests', display: 'Est savings of 300 ms', savingsMs: 600 },
		{ id: 'image-delivery-insight', title: 'Improve image delivery with <picture>', display: 'Est savings of 120 KiB', savingsMs: 150 },
	] ); // ne metriky, ne skryté starší audity, ne splněné ani informativní
	assert.deepEqual( summary.failing, {
		accessibility: { count: 1, items: [ { id: 'color-contrast', title: 'Background and foreground colors do not have a sufficient contrast ratio.' } ] },
		seo: { count: 0, items: [] },
	} );
	assert.deepEqual( summary.warnings, [ 'The page loaded too slowly to finish within the time limit. Learn more.' ] );
	assert.deepEqual( summary.field, { page: 'AVERAGE', origin: 'FAST' } );
	const empty = runSummary( {}, { ...run, categories: [ 'performance' ] }, true );
	assert.deepEqual( empty, { url: run.url, finalUrl: run.url, strategy: 'mobile', fetchTime: '', lighthouseVersion: '', keyless: true, scores: { performance: null }, metrics: {}, opportunities: [], failing: {}, warnings: [], field: { page: null, origin: null } } );
} );

test( 'požadavky: CORS, metoda, token nástěnky jen pro GET, token měření jen pro POST', async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const env = { WORDPRESS_PUBLIC_KEY: publicKey, [ KEY_SECRET ]: KEY };
	const target = { [ TARGET_CLAIM ]: { origin: SITE, urls: [ SITE + '/' ], formFactors: [ 'PHONE' ] } };
	const run = { [ RUN_CLAIM ]: { url: SITE + '/', strategy: 'desktop', categories: [ 'performance' ] } };
	const call = async ( method, token ) => handlePageSpeedRequest( { request: new Request( ORIGIN + '/api/dashboard/pagespeed', { method, headers: token ? { Authorization: 'Bearer ' + token } : {} } ), env } );

	const preflight = await handlePageSpeedRequest( { request: new Request( ORIGIN + '/api/dashboard/pagespeed', { method: 'OPTIONS' } ), env } );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Methods' ), /POST/ );
	const put = await call( 'PUT', await tokenFor( target ) );
	assert.equal( put.status, 405 );
	assert.equal( put.headers.get( 'Allow' ), 'GET, POST, OPTIONS' );
	assert.equal( ( await ( await call( 'GET' ) ).json() ).error, ERRORS.UNAUTHENTICATED );

	globalThis.fetch = async () => assert.fail( 'se špatným tokenem se nic nestahuje' );
	const wrongScope = await call( 'POST', await tokenFor( { ...target, ...run } ) ); // token nástěnky pro měření
	assert.equal( wrongScope.status, 401 );
	assert.equal( ( await wrongScope.json() ).error, ERRORS.INVALID_TOKEN );
	assert.equal( ( await call( 'GET', await tokenFor( target, RUN_TOKEN_SCOPE, 120 ) ) ).status, 401 ); // token měření pro nástěnku
	const longRun = await call( 'POST', await tokenFor( { ...target, ...run }, RUN_TOKEN_SCOPE, 300 ) );
	assert.equal( longRun.status, 401 );
	const noRun = await call( 'POST', await tokenFor( target, RUN_TOKEN_SCOPE, 120 ) );
	assert.equal( noRun.status, 400 );
	assert.equal( ( await noRun.json() ).error, PAGESPEED_ERRORS.NO_RUN );
	const badClaim = await call( 'GET', await tokenFor( { ...target, project: 'Ne platný!' } ) );
	assert.equal( badClaim.status, 401 );

	mockCrux();
	const report = await call( 'GET', await tokenFor( target ) );
	assert.equal( report.status, 200 );
	assert.equal( report.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( report.headers.get( 'Cache-Control' ), 'no-store' );
	const data = await report.json();
	assert.deepEqual( data.target, { origin: SITE, urls: [ SITE + '/' ], formFactors: [ 'PHONE' ] } );
	assert.equal( data.crux.urls[ 0 ].current.PHONE.metrics.lcp.p75, 2900 );
	assert.ok( !JSON.stringify( data ).includes( KEY ), 'klíč v odpovědi není' );
} );

test( 'POST: měření s klíčem i bez něj, odmítnutý výběr polí, chyba Lighthouse, limit a časový limit', async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const claims = { [ TARGET_CLAIM ]: { origin: SITE }, [ RUN_CLAIM ]: { url: SITE + '/clanek/', strategy: 'mobile', categories: [ 'performance', 'accessibility' ], locale: 'cs' } };
	const call = async ( env ) => handlePageSpeedRequest( { request: new Request( ORIGIN + '/api/dashboard/pagespeed', { method: 'POST', headers: { Authorization: 'Bearer ' + await tokenFor( claims, RUN_TOKEN_SCOPE, 120 ) } } ), env: { WORDPRESS_PUBLIC_KEY: publicKey, ...env } } );
	const urls = [];
	let respond = () => json( pageSpeedResponse() );
	globalThis.fetch = async ( input, init = {} ) => {
		urls.push( new URL( String( input ) ) );
		assert.equal( init.method, 'GET' );
		return respond( urls.at( -1 ) );
	};

	const response = await call( { [ KEY_SECRET ]: KEY } );
	assert.equal( response.status, 200 );
	const data = await response.json();
	assert.deepEqual( data.run, { url: SITE + '/clanek/', strategy: 'mobile', categories: [ 'performance', 'accessibility' ] } );
	assert.equal( data.result.scores.performance, 87 );
	assert.equal( data.result.keyless, false );
	assert.equal( urls[ 0 ].searchParams.get( 'key' ), KEY );
	assert.ok( !JSON.stringify( data ).includes( KEY ) );

	urls.length = 0;
	respond = ( url ) => url.searchParams.has( 'fields' ) ? json( { error: { code: 400, message: 'Invalid field selection lighthouseResult', status: 'INVALID_ARGUMENT' } }, 400 ) : json( pageSpeedResponse() );
	const keyless = await ( await call( {} ) ).json();
	assert.equal( urls.length, 2, 'po odmítnutém výběru polí podruhé bez něj' );
	assert.ok( !urls[ 1 ].searchParams.has( 'key' ) );
	assert.equal( keyless.result.keyless, true );

	respond = () => json( pageSpeedResponse( { lighthouseResult: { runtimeError: { code: 'NO_FCP', message: 'The page did not paint any content.' } } } ) );
	const lighthouse = await call( { [ KEY_SECRET ]: KEY } );
	assert.equal( lighthouse.status, 422 );
	assert.deepEqual( await lighthouse.json(), { error: PAGESPEED_ERRORS.LIGHTHOUSE, message: 'NO_FCP: The page did not paint any content.' } );

	respond = () => json( pageSpeedResponse( { lighthouseResult: { runtimeError: { code: 'NO_ERROR', message: '' } } } ) );
	assert.equal( ( await call( { [ KEY_SECRET ]: KEY } ) ).status, 200 );

	respond = () => json( { error: { code: 429, message: 'Quota exceeded for quota metric \'Queries\' and limit \'Queries per day\'', status: 'RESOURCE_EXHAUSTED' } }, 429 );
	const quota = await call( {} );
	assert.equal( quota.status, 502 );
	assert.equal( ( await quota.json() ).error, PAGESPEED_ERRORS.QUOTA );

	urls.length = 0;
	respond = () => {
		throw Object.assign( new Error( 'The operation was aborted due to timeout' ), { name: 'TimeoutError' } );
	};
	const timeout = await call( { [ KEY_SECRET ]: KEY } );
	assert.equal( timeout.status, 504 );
	assert.equal( ( await timeout.json() ).error, ERRORS.TIMEOUT );
	assert.equal( urls.length, 1, 'po vypršení se znovu nezkouší' );
} );
