/**
* [2026-12-22] Rychlost webu pro WordPress (šablona domdocument-template): nástroj Nástroje → Rychlost webu
* (admin-tools/rychlost-webu.php, js/modules/admin-tool-pagespeed.mjs), automatické měření na nástěnce (týž modul)
* a část „Rychlost webu“ na stránce Analytická data (js/modules/admin-analytics.mjs).
* Trasa /api/dashboard/pagespeed je functions/api/dashboard/pagespeed.js, logika je tady (kvůli testům
* v .site-checks/dashboard-pagespeed.test.mjs).
*
*   GET   Core Web Vitals návštěvníků z Chrome UX Report (CrUX API): celý web (origin) – posledních 28 dní a vývoj po
*         týdnech (History API) – a měřené stránky (jen posledních 28 dní). Token WordPressu pro nástěnku (scope
*         TOKEN_SCOPE z functions/_lib/dashboard.js), načítá ho js/modules/analytics-data.mjs jako ostatní zdroje stránky
*         Analytická data (zdroj rychlost-webu).
*   POST  jedno měření PageSpeed Insights (Lighthouse v laboratoři Googlu) jedné stránky na jednom zařízení – token se scope
*         RUN_TOKEN_SCOPE, nejvýš RUN_TOKEN_MAX_TTL. CO změřit, říká jen token (údaj RUN_CLAIM = { url, strategy,
*         categories, locale }); tělo požadavku se nečte (stejně jako akce ve functions/_lib/dashboard-search-console.js).
*
* Proč přes Pages Function: WordPress (PHP) během požadavku nic nestahuje (pravidlo 17) a klíč API Googlu nesmí být ve
* stránce ani v databázi WordPressu (ta jde do gitu). Zná ho jen Cloudflare – tajná proměnná KEY_SECRET (API key z Google
* Cloud → APIs & Services → Credentials, omezený jen na „PageSpeed Insights API“ a „Chrome UX Report API“; omezení na weby
* (HTTP referrer) nebo IP adresy nesmí mít – funkce na Cloudflare žádný referrer neposílá a IP adresu nemá stálou).
* Bez klíče funguje jen PageSpeed Insights (se sdíleným limitem Googlu pro požadavky bez klíče – často „Quota exceeded“),
* CrUX klíč vyžaduje (KEY_MISSING).
*
* Co měřit, posílá WordPress v tokenu (údaj TARGET_CLAIM): { origin: „https://example.cz“, urls: [ celé adresy stránek
* na tomtéž webu ], formFactors: [ PHONE, DESKTOP ] }. Bez něj nic (NO_TARGET).
*
* Odpověď GET (JSON, CORS pro všechny – bez cookies, bez platného tokenu nic nevydá):
*   settings  { key: je KEY_SECRET }
*   target    { origin, urls, formFactors } z tokenu
*   crux      { origin: { current: { PHONE: záznam, DESKTOP: … }, history: { PHONE: řada, … } },
*               urls: [{ url, current: { PHONE: záznam, … } }], cachedAt? } nebo { error }:
*     záznam  { period: { firstDate, lastDate } (RRRR-MM-DD, 28 dní), metrics: { lcp|inp|cls|fcp|ttfb: { p75, good, ni,
*             poor } }, normalizedUrl? } – p75 v ms (cls bez jednotky), good/ni/poor = podíl návštěv v pásmu dobré /
*             zlepšit / špatné (0–1, součet 1), metrika bez údajů chybí. Bez dost údajů { error: { code: NO_DATA } }.
*     řada    { periods: [{ firstDate, lastDate }] od nejstaršího, metrics: { lcp…: { p75s, good, ni, poor } } } – pole
*             stejně dlouhá jako periods, null = v tom týdnu údaje nejsou.
*   Část, která selže, má místo dat { error: { code, message, status? } }. Chyba klíče nebo API zastaví celé crux.
*   Instance si odpověď pamatuje CACHE_SECONDS (CrUX se mění jednou denně).
*
* Odpověď POST: { version, run: { url, strategy, categories }, result: { url, finalUrl, strategy, fetchTime,
*   lighthouseVersion, keyless, scores: { performance…: 0–100 | null }, metrics: { fcp, lcp, tbt, si (ms), cls },
*   opportunities: [{ id, title, display, savingsMs }], failing: { kategorie: { count, items: [{ id, title }] } },
*   warnings: [ text ], field: { page, origin } (overall_category CrUX z odpovědi PSI: FAST / AVERAGE / SLOW / null) } };
*   chyba = { error: kód, message } s HTTP stavem (HttpError).
*
* Kolik dotazů: GET nejvýš 4 za celý web (2 zařízení × záznam a historie) + 2 × MAX_URLS za stránky = 24 podpožadavků
* (bezplatný tarif Workers dovolí 50), nejvýš CONCURRENCY najednou; POST jeden (při odmítnutém výběru polí dva).
* Odpověď PageSpeed Insights má i se zúženým výběrem polí (PSI_FIELDS – bez snímku celé stránky) stovky kB; funkce z ní
* vrátí jen pár kB.
*
* API (ověřeno 22. 12. 2026): developer.chrome.com/docs/crux/api, developer.chrome.com/docs/crux/history-api,
* developers.google.com/speed/docs/insights/v5/reference/pagespeedapi/runpagespeed.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Rychlost webu (PageSpeed Insights a CrUX)“.
*/

import { ERRORS, HttpError, SectionError, TOKEN_SCOPE, isoTime, json, numberOf, section, shortText, stringOf, verifySignedToken, wordpressClaims } from './dashboard.js';

/** @type {Number} tvar odpovědi (\VARS\ANALYTICS::PAGESPEED_RESPONSE_VERSION ve WordPressu) */
export const RESPONSE_VERSION = 1;

/** @type {String} tajná proměnná projektu Pages: API key Googlu (\VARS\PAGESPEED::KEY_SECRET) */
export const KEY_SECRET = 'GOOGLE_API_KEY';

/** @type {String} údaj tokenu WordPressu s tím, co měřit (\VARS\PAGESPEED::TARGET_CLAIM) */
export const TARGET_CLAIM = 'pageSpeed';

/** @type {String} údaj tokenu pro jedno měření PageSpeed Insights (\VARS\PAGESPEED::RUN_CLAIM) */
export const RUN_CLAIM = 'run';

/** @type {String} scope tokenu pro měření (\VARS\PAGESPEED::TOKEN_SCOPE) – token nástěnky tu neplatí a naopak */
export const RUN_TOKEN_SCOPE = 'ddt-pagespeed';

/** @type {Number} s – nejdelší přijatá platnost tokenu pro měření */
export const RUN_TOKEN_MAX_TTL = 120;

/** @type {String} */
export const CRUX_RECORD_URL = 'https://chromeuxreport.googleapis.com/v1/records:queryRecord';

/** @type {String} */
export const CRUX_HISTORY_URL = 'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord';

/** @type {String} */
export const PSI_URL = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';

/** @type {String} pole odpovědi PageSpeed Insights (standardní parametr fields API Googlu) – bez fullPageScreenshot, i18n, timing… */
export const PSI_FIELDS = 'id,analysisUTCTimestamp,loadingExperience(overall_category),originLoadingExperience(overall_category),lighthouseResult(requestedUrl,finalUrl,lighthouseVersion,fetchTime,runWarnings,runtimeError,categories,audits)';

/** @type {Array<String>} zařízení CrUX (formFactor) v pořadí odpovědi (\VARS\PAGESPEED::FORM_FACTORS) */
export const FORM_FACTORS = Object.freeze( [ 'PHONE', 'DESKTOP' ] );

/** @type {Array<String>} zařízení PageSpeed Insights (strategy) */
export const STRATEGIES = Object.freeze( [ 'mobile', 'desktop' ] );

/** @type {Array<String>} kategorie Lighthouse (parametr category, \VARS\PAGESPEED::CATEGORIES) */
export const CATEGORIES = Object.freeze( [ 'performance', 'accessibility', 'best-practices', 'seo' ] );

/** @type {Object<String, String>} metrika v odpovědi → název v CrUX API */
export const METRICS = Object.freeze( {
	lcp: 'largest_contentful_paint',
	inp: 'interaction_to_next_paint',
	cls: 'cumulative_layout_shift',
	fcp: 'first_contentful_paint',
	ttfb: 'experimental_time_to_first_byte',
} );

/** @type {Object<String, String>} laboratorní metrika v odpovědi → audit Lighthouse */
export const LAB_AUDITS = Object.freeze( {
	fcp: 'first-contentful-paint',
	lcp: 'largest-contentful-paint',
	tbt: 'total-blocking-time',
	cls: 'cumulative-layout-shift',
	si: 'speed-index',
} );

/** @type {Object<String, String>} kódy chyb (texty ve WordPressu: \FUNCTIONS\ANALYTICS\getApiErrorTexts()) */
export const PAGESPEED_ERRORS = Object.freeze( {
	KEY_MISSING: 'pagespeed-key-missing', // chybí GOOGLE_API_KEY (CrUX bez klíče nejde)
	KEY_INVALID: 'pagespeed-key-invalid', // Google klíč nezná (API_KEY_INVALID)
	KEY_BLOCKED: 'pagespeed-key-blocked', // klíč nesmí volat toto API (omezení klíče na jiná API)
	KEY_RESTRICTED: 'pagespeed-key-restricted', // klíč omezený na weby (HTTP referrer) nebo IP adresy
	API_DISABLED: 'pagespeed-api-disabled', // API není v projektu Google Cloud zapnuté
	QUOTA: 'pagespeed-quota', // vyčerpaný limit požadavků
	NO_DATA: 'crux-no-data', // CrUX nemá pro adresu dost údajů (málo návštěv z Chromu)
	LIGHTHOUSE: 'lighthouse', // Lighthouse stránku nezměřil (nenačetla se, přesměrování, robots…)
	GOOGLE: 'pagespeed-api', // jiná chyba API Googlu
	NO_TARGET: 'pagespeed-no-target', // token bez údaje TARGET_CLAIM
	NO_RUN: 'pagespeed-no-run', // POST s tokenem bez platného údaje RUN_CLAIM
} );

/** @type {Array<String>} chyby, se kterými nemá smysl zkoušet další dotazy (stejně by skončily) */
const STOPPING_ERRORS = Object.freeze( [ PAGESPEED_ERRORS.KEY_INVALID, PAGESPEED_ERRORS.KEY_BLOCKED, PAGESPEED_ERRORS.KEY_RESTRICTED, PAGESPEED_ERRORS.API_DISABLED, PAGESPEED_ERRORS.QUOTA ] );

/** @type {Number} kolik týdnů historie chtít (History API dovolí 1–40, výchozí 25) */
export const HISTORY_PERIODS = 40;

/** @type {Number} nejvýš měřených stránek (kromě celého webu) */
export const MAX_URLS = 10;

/** @type {Number} s – jak dlouho si instance pamatuje odpověď GET */
export const CACHE_SECONDS = 3600;

/** @type {Number} dotazů na CrUX najednou */
const CONCURRENCY = 6;

/** @type {Number} ms – CrUX */
const REQUEST_TIMEOUT = 15000;

/** @type {Number} ms – PageSpeed Insights měří desítky sekund */
const RUN_TIMEOUT = 90000;

/** @type {Number} doporučení výkonu a nesplněných auditů kategorie v odpovědi */
const OPPORTUNITIES_LIMIT = 6;
const FAILING_LIMIT = 8;
const WARNINGS_LIMIT = 3;

/** @type {Number} znaků adresy */
const URL_MAX_LENGTH = 2048;

/** @type {RegExp} jazyk výsledku (názvy auditů) */
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

/** @type {Array<String>} skupiny auditů výkonu, které nejsou doporučení (metriky, starší audity skryté vedle nových „insights“) */
const NOT_OPPORTUNITY_GROUPS = Object.freeze( [ 'metrics', 'hidden', 'budgets' ] );

/** @type {Array<String>} režimy skóre auditu, které se do doporučení ani nesplněných auditů nepočítají */
const UNSCORED_MODES = Object.freeze( [ 'notApplicable', 'informative', 'manual', 'error' ] );

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Co měřit (údaje tokenu)

/** @returns {String|null} origin adresy https:// (bez cesty), null = neplatná */
const originOf = function ( /** @type {*} */ value )
{
	try {

		/** @type {URL} */
		const url = new URL( stringOf( value ) );

		return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.origin : null;
	} catch {
		return null;
	}
};

/** @returns {Boolean} adresa je stránka webu origin (https, bez přihlašovacích údajů a #) */
export const isUrlOfOrigin = function ( /** @type {String} */ address, /** @type {String} */ origin )
{
	if ( typeof address !== 'string' || address.length > URL_MAX_LENGTH || address.includes( '#' ) ) {
		return false;
	}
	return originOf( address ) === origin && address.startsWith( origin + '/' );
};

/**
* Údaj TARGET_CLAIM tokenu: { origin, urls, formFactors } – adresy jen z téhož webu, bez opakování, nejvýš MAX_URLS.
*
* @returns {Object|null} null = token údaj nemá, nebo není platný
*/
export const targetOf = function ( /** @type {Object} */ payload )
{

	/** @type {*} */
	const target = payload?.[ TARGET_CLAIM ];

	if ( !target || typeof target !== 'object' || Array.isArray( target ) ) {
		return null;
	}

	/** @type {String|null} */
	const origin = originOf( target.origin );

	if ( origin === null || stringOf( target.origin ).replace( /\/$/, '' ) !== origin ) {
		return null;
	}

	/** @type {Array<String>} */
	const urls = [ ...new Set( ( Array.isArray( target.urls ) ? target.urls : [] ).filter( ( address ) => isUrlOfOrigin( address, origin ) ) ) ].slice( 0, MAX_URLS );

	/** @type {Array<String>} */
	const formFactors = FORM_FACTORS.filter( ( formFactor ) => Array.isArray( target.formFactors ) && target.formFactors.includes( formFactor ) );

	return { origin, urls, formFactors: formFactors.length ? formFactors : [ ...FORM_FACTORS ] };
};

/**
* Údaj RUN_CLAIM tokenu pro měření: { url, strategy, categories, locale } – adresa musí patřit webu z TARGET_CLAIM.
*
* @returns {Object}
*/
export const runOf = function ( /** @type {Object} */ payload, /** @type {Object|null} */ target )
{

	/** @type {*} */
	const run = payload?.[ RUN_CLAIM ];

	if ( !run || typeof run !== 'object' || Array.isArray( run ) || !STRATEGIES.includes( run.strategy ) || typeof run.url !== 'string' ) {
		throw new HttpError( 400, PAGESPEED_ERRORS.NO_RUN, 'Token WordPressu neříká, co změřit (údaj run).' );
	}
	if ( target === null ) {
		throw new HttpError( 400, PAGESPEED_ERRORS.NO_TARGET, 'Token WordPressu neříká, který web se měří (údaj pageSpeed).' );
	}
	if ( !isUrlOfOrigin( run.url, target.origin ) ) {
		throw new HttpError( 400, PAGESPEED_ERRORS.NO_RUN, `Adresa ${ shortText( run.url ) } není stránka webu ${ target.origin }.` );
	}
	if ( !Number.isInteger( payload.iat ) || !Number.isInteger( payload.exp ) || payload.exp - payload.iat > RUN_TOKEN_MAX_TTL ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu pro měření má příliš dlouhou platnost.' );
	}

	/** @type {Array<String>} */
	const categories = CATEGORIES.filter( ( category ) => Array.isArray( run.categories ) && run.categories.includes( category ) );

	return {
		url: run.url,
		strategy: run.strategy,
		categories: categories.length ? categories : [ CATEGORIES[ 0 ] ],
		locale: LOCALE_PATTERN.test( stringOf( run.locale ) ) ? run.locale : 'cs',
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Požadavky na API Googlu

/** @returns {Promise<*>} tělo odpovědi jako JSON, null = prázdné nebo jiné */
const responseJson = async function ( /** @type {Response} */ response )
{
	try {

		/** @type {String} */
		const body = await response.text();

		return body.trim() === '' ? null : JSON.parse( body );
	} catch {
		return null;
	}
};

/**
* Chyba odpovědi API Googlu → SectionError s kódem z PAGESPEED_ERRORS (důvod z error.details[].reason, jinak podle textu).
*
* @returns {SectionError}
*/
export const googleError = function ( /** @type {Number} */ status, /** @type {*} */ data, /** @type {String} */ api )
{

	/** @type {String} */
	const message = shortText( data?.error?.message || `HTTP ${ status }` );

	/** @type {Array<String>} */
	const reasons = ( Array.isArray( data?.error?.details ) ? data.error.details : [] ).map( ( detail ) => stringOf( detail?.reason ) ).filter( Boolean );

	/** @type {Function} */
	const has = ( /** @type {...String} */ ...names ) => names.some( ( name ) => reasons.includes( name ) );

	/** @type {Object} */
	const details = { status, api };

	if ( has( 'API_KEY_INVALID' ) || /API key not valid/i.test( message ) ) {
		return new SectionError( PAGESPEED_ERRORS.KEY_INVALID, message, details );
	}
	if ( has( 'API_KEY_SERVICE_BLOCKED' ) || /^Requests to this API .* are blocked/i.test( message ) ) { // klíč omezený na jiná API
		return new SectionError( PAGESPEED_ERRORS.KEY_BLOCKED, message, details );
	}
	if ( has( 'API_KEY_HTTP_REFERRER_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED', 'API_KEY_ANDROID_APP_BLOCKED', 'API_KEY_IOS_APP_BLOCKED' ) || /^Requests from referr?er .* are blocked|IP address restriction/i.test( message ) ) {
		return new SectionError( PAGESPEED_ERRORS.KEY_RESTRICTED, message, details );
	}
	if ( has( 'SERVICE_DISABLED', 'ACCESS_NOT_CONFIGURED' ) || /has not been used in project|it is disabled/i.test( message ) ) {
		return new SectionError( PAGESPEED_ERRORS.API_DISABLED, message, details );
	}
	if ( status === 429 || has( 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED' ) || data?.error?.status === 'RESOURCE_EXHAUSTED' || /quota/i.test( message ) ) {
		return new SectionError( PAGESPEED_ERRORS.QUOTA, message, details );
	}
	if ( status === 404 && api === 'crux' ) {
		return new SectionError( PAGESPEED_ERRORS.NO_DATA, 'Chrome UX Report pro tuto adresu nemá dost údajů (za posledních 28 dní málo návštěv z Chromu).', details );
	}
	if ( /Lighthouse returned error/i.test( message ) ) {
		return new SectionError( PAGESPEED_ERRORS.LIGHTHOUSE, message.replace( /^Lighthouse returned error:\s*/i, '' ), details );
	}
	return new SectionError( PAGESPEED_ERRORS.GOOGLE, message, details );
};

/** @returns {Promise<*>} odpověď API Googlu (JSON); chyba = SectionError */
const googleRequest = async function ( /** @type {String} */ url, /** @type {Object} */ options, /** @type {String} */ api, /** @type {Number} */ timeout )
{

	/** @type {Response} */
	let response;

	try {
		response = await fetch( url, { ...options, signal: AbortSignal.timeout( timeout ) } );
	} catch ( error ) {
		if ( error?.name === 'TimeoutError' ) {
			throw new SectionError( ERRORS.TIMEOUT, `Google neodpověděl do ${ timeout / 1000 } s.`, { api } );
		}
		throw new SectionError( PAGESPEED_ERRORS.GOOGLE, shortText( error?.message ?? error ), { api } );
	}

	/** @type {*} */
	const data = await responseJson( response );

	if ( !response.ok ) {
		throw googleError( response.status, data, api );
	}
	if ( !data || typeof data !== 'object' ) {
		throw new SectionError( PAGESPEED_ERRORS.GOOGLE, `Google vrátil nečekaná data (HTTP ${ response.status }).`, { api } );
	}
	return data;
};

/** @returns {Promise<Array>} výsledky callback( položka ) ve stejném pořadí, nejvýš limit najednou */
const mapLimit = async function ( /** @type {Array} */ items, /** @type {Number} */ limit, /** @type {Function} */ callback )
{

	/** @type {Array} */
	const results = new Array( items.length );

	/** @type {Number} */
	let next = 0;

	/** @type {Function} */
	const worker = async () => {
		while ( next < items.length ) {

			/** @type {Number} */
			const index = next++;

			results[ index ] = await callback( items[ index ], index );
		}
	};

	await Promise.all( Array.from( { length: Math.min( limit, items.length ) }, worker ) );
	return results;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Chrome UX Report

/** @returns {String|null} RRRR-MM-DD z { year, month, day } */
export const cruxDate = function ( /** @type {*} */ value )
{
	if ( !value || typeof value !== 'object' || !Number.isInteger( value.year ) || !Number.isInteger( value.month ) || !Number.isInteger( value.day ) ) {
		return null;
	}
	return `${ String( value.year ).padStart( 4, '0' ) }-${ String( value.month ).padStart( 2, '0' ) }-${ String( value.day ).padStart( 2, '0' ) }`;
};

/** @returns {Number|null} číslo z CrUX (CLS jako text, chybějící hodnota „NaN“ nebo null) */
const cruxNumber = function ( /** @type {*} */ value )
{
	if ( value === null || value === undefined || value === '' ) {
		return null;
	}

	/** @type {Number} */
	const number = Number( value );

	return Number.isFinite( number ) ? number : null;
};

/** @returns {Number|null} podíl zaokrouhlený na 4 místa */
const share = function ( /** @type {Number|null} */ value )
{
	return value === null ? null : Math.round( value * 10000 ) / 10000;
};

/** @returns {Object} { period, metrics, normalizedUrl? } jednoho záznamu queryRecord */
export const cruxRecordSummary = function ( /** @type {*} */ data )
{

	/** @type {*} */
	const record = data?.record ?? {};

	/** @type {Object} */
	const metrics = {};

	for ( const [ key, name ] of Object.entries( METRICS ) ) {

		/** @type {*} */
		const metric = record.metrics?.[ name ] ?? ( key === 'ttfb' ? record.metrics?.time_to_first_byte : undefined ); // TTFB může jednou přestat být „experimental_“

		/** @type {Number|null} */
		const p75 = cruxNumber( metric?.percentiles?.p75 );

		if ( p75 === null ) {
			continue;
		}

		/** @type {Array} */
		const bins = Array.isArray( metric.histogram ) ? metric.histogram : [];

		metrics[ key ] = { p75, good: share( cruxNumber( bins[ 0 ]?.density ) ), ni: share( cruxNumber( bins[ 1 ]?.density ) ), poor: share( cruxNumber( bins[ 2 ]?.density ) ) };
	}

	/** @type {Object} */
	const summary = { period: { firstDate: cruxDate( record.collectionPeriod?.firstDate ), lastDate: cruxDate( record.collectionPeriod?.lastDate ) }, metrics };

	/** @type {String} */
	const normalizedUrl = stringOf( data?.urlNormalizationDetails?.normalizedUrl );

	if ( normalizedUrl !== '' ) {
		summary.normalizedUrl = normalizedUrl;
	}
	return summary;
};

/** @returns {Object} { periods, metrics } jedné odpovědi queryHistoryRecord */
export const cruxHistorySummary = function ( /** @type {*} */ data )
{

	/** @type {*} */
	const record = data?.record ?? {};

	/** @type {Array<Object>} */
	const periods = ( Array.isArray( record.collectionPeriods ) ? record.collectionPeriods : [] ).map( ( period ) => ( { firstDate: cruxDate( period?.firstDate ), lastDate: cruxDate( period?.lastDate ) } ) );

	/** @type {Object} */
	const metrics = {};

	for ( const [ key, name ] of Object.entries( METRICS ) ) {

		/** @type {*} */
		const metric = record.metrics?.[ name ] ?? ( key === 'ttfb' ? record.metrics?.time_to_first_byte : undefined );

		if ( !metric ) {
			continue;
		}

		/** @type {Array} */
		const bins = Array.isArray( metric.histogramTimeseries ) ? metric.histogramTimeseries : [];

		/** @type {Function} */
		const series = ( /** @type {*} */ values ) => periods.map( ( period, index ) => Array.isArray( values ) ? cruxNumber( values[ index ] ) : null );

		metrics[ key ] = {
			p75s: series( metric.percentilesTimeseries?.p75s ),
			good: series( bins[ 0 ]?.densities ).map( share ),
			ni: series( bins[ 1 ]?.densities ).map( share ),
			poor: series( bins[ 2 ]?.densities ).map( share ),
		};
	}
	return { periods, metrics };
};

/** @returns {Promise<*>} odpověď CrUX API (POST JSON s klíčem v adrese) */
const cruxRequest = function ( /** @type {String} */ endpoint, /** @type {String} */ key, /** @type {Object} */ body )
{
	return googleRequest( `${ endpoint }?key=${ encodeURIComponent( key ) }`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify( body ),
	}, 'crux', REQUEST_TIMEOUT );
};

/**
* Historie po týdnech: HISTORY_PERIODS týdnů, a když ten počet API odmítne (HTTP 400 – jiný rozsah), výchozí počet.
*
* @returns {Promise<Object>}
*/
const readHistory = async function ( /** @type {String} */ key, /** @type {Object} */ body )
{
	try {
		return cruxHistorySummary( await cruxRequest( CRUX_HISTORY_URL, key, { ...body, collectionPeriodCount: HISTORY_PERIODS } ) );
	} catch ( error ) {
		if ( error instanceof SectionError && error.details?.status === 400 && error.code === PAGESPEED_ERRORS.GOOGLE ) {
			return cruxHistorySummary( await cruxRequest( CRUX_HISTORY_URL, key, body ) );
		}
		throw error;
	}
};

/** @type {Map<String, Object>} odpovědi GET podle webu, stránek a zařízení: { expires, cachedAt, crux } */
const reportCache = new Map();

/**
* Celá odpověď GET pro stránku Analytická data a nástroj Rychlost webu.
*
* @returns {Promise<Object>}
*/
export const buildPageSpeedReport = async function ( /** @type {Object} */ env, /** @type {Object|null} */ target, /** @type {Number} */ time = now() )
{

	/** @type {String} */
	const key = String( env?.[ KEY_SECRET ] ?? '' ).trim();

	/** @type {Object} */
	const report = {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		settings: { key: key !== '' },
		target,
	};

	if ( target === null ) {
		report.crux = { error: { code: PAGESPEED_ERRORS.NO_TARGET, message: 'WordPress neposlal, který web se měří (adresa statického webu v nastavení exportu).' } };
		return report;
	}
	if ( key === '' ) {
		report.crux = { error: { code: PAGESPEED_ERRORS.KEY_MISSING, message: `Chybí tajná proměnná ${ KEY_SECRET } (API key Googlu pro Chrome UX Report API a PageSpeed Insights API).` } };
		return report;
	}

	/** @type {String} */
	const cacheKey = JSON.stringify( [ target.origin, target.urls, target.formFactors, key.length ] );

	/** @type {Object|undefined} */
	const cached = reportCache.get( cacheKey );

	if ( cached && cached.expires > time ) {
		report.crux = { ...cached.crux, cachedAt: cached.cachedAt };
		return report;
	}

	/** @type {Array<Object>} dotazy: { part, formFactor, url?, history? } – první je záznam celého webu (chyba klíče zastaví ostatní) */
	const jobs = [];

	for ( const formFactor of target.formFactors ) {
		jobs.push( { part: 'origin', formFactor, history: false }, { part: 'origin', formFactor, history: true } );
	}
	for ( const url of target.urls ) {
		for ( const formFactor of target.formFactors ) {
			jobs.push( { part: 'url', formFactor, url } );
		}
	}

	/** @type {Function} */
	const run = ( /** @type {Object} */ job ) => section( () => {

		/** @type {Object} */
		const body = { ...( job.part === 'origin' ? { origin: target.origin } : { url: job.url } ), formFactor: job.formFactor };

		return job.history ? readHistory( key, body ) : cruxRequest( CRUX_RECORD_URL, key, body ).then( cruxRecordSummary );
	} );

	/** @type {Object} */
	const first = await run( jobs[ 0 ] );

	if ( STOPPING_ERRORS.includes( first.error?.code ) ) {
		report.crux = { error: first.error };
		return report;
	}

	/** @type {Array<Object>} */
	const results = [ first, ...await mapLimit( jobs.slice( 1 ), CONCURRENCY, run ) ];

	/** @type {Object} */
	const crux = { origin: { current: {}, history: {} }, urls: target.urls.map( ( url ) => ( { url, current: {} } ) ) };

	jobs.forEach( ( job, index ) => {
		if ( job.part === 'origin' ) {
			crux.origin[ job.history ? 'history' : 'current' ][ job.formFactor ] = results[ index ];
		} else {
			crux.urls[ target.urls.indexOf( job.url ) ].current[ job.formFactor ] = results[ index ];
		}
	} );

	/** @type {Object|undefined} chyba klíče nebo API v dalších dotazech (např. limit) – celé crux jako chyba */
	const stopping = results.find( ( result ) => STOPPING_ERRORS.includes( result.error?.code ) );

	if ( stopping ) {
		report.crux = { error: stopping.error };
		return report;
	}
	if ( !results.some( ( result ) => result.error && result.error.code !== PAGESPEED_ERRORS.NO_DATA ) ) { // s jinou chybou ne – příště znovu
		reportCache.set( cacheKey, { expires: time + CACHE_SECONDS, cachedAt: isoTime( time ), crux } );
	}
	report.crux = crux;
	return report;
};

// -----------------------------------------------------------------------------------------------------------------------------
// PageSpeed Insights

/** @returns {String} název auditu bez značek Markdownu (odkazy [text](adresa), `kód`) */
const plainTitle = function ( /** @type {*} */ value )
{
	return shortText( stringOf( value ).replace( /\[([^[\]]*)\]\([^()]*\)/g, '$1' ).replace( /`/g, '' ) );
};

/** @returns {Number} odhadovaná úspora auditu v ms (Lighthouse 10+ metricSavings, starší details.overallSavingsMs) */
const savingsOf = function ( /** @type {*} */ audit )
{

	/** @type {*} */
	const savings = audit?.metricSavings;

	/** @type {Number} */
	const metricMs = savings && typeof savings === 'object' ? [ 'LCP', 'FCP', 'TBT', 'INP' ].reduce( ( sum, name ) => sum + numberOf( savings[ name ] ), 0 ) : 0;

	return Math.round( Math.max( metricMs, numberOf( audit?.details?.overallSavingsMs ) ) );
};

/** @returns {Boolean} audit s hodnocením, které se počítá (ne nepoužitelný, informativní, ruční ani chybný) */
const isScored = function ( /** @type {*} */ audit )
{
	return audit && typeof audit === 'object' && audit.score !== null && audit.score !== undefined && !UNSCORED_MODES.includes( audit.scoreDisplayMode );
};

/**
* Výsledek PageSpeed Insights zkrácený na to, co WordPress ukládá a ukazuje.
*
* @returns {Object}
*/
export const runSummary = function ( /** @type {*} */ data, /** @type {Object} */ run, /** @type {Boolean} */ keyless )
{

	/** @type {*} */
	const lighthouse = data?.lighthouseResult ?? {};

	/** @type {*} */
	const audits = lighthouse.audits && typeof lighthouse.audits === 'object' ? lighthouse.audits : {};

	/** @type {*} */
	const categories = lighthouse.categories && typeof lighthouse.categories === 'object' ? lighthouse.categories : {};

	/** @type {Object} */
	const scores = {};

	for ( const category of run.categories ) {

		/** @type {*} */
		const score = categories[ category ]?.score;

		scores[ category ] = typeof score === 'number' && Number.isFinite( score ) ? Math.round( score * 100 ) : null;
	}

	/** @type {Object} */
	const metrics = {};

	for ( const [ key, id ] of Object.entries( LAB_AUDITS ) ) {

		/** @type {*} */
		const value = audits[ id ]?.numericValue;

		if ( typeof value === 'number' && Number.isFinite( value ) ) {
			metrics[ key ] = key === 'cls' ? Math.round( value * 1000 ) / 1000 : Math.round( value );
		}
	}

	/** @type {Function} */
	const refsOf = ( /** @type {String} */ category ) => Array.isArray( categories[ category ]?.auditRefs ) ? categories[ category ].auditRefs : [];

	/** @type {Array<Object>} */
	const opportunities = refsOf( 'performance' )
		.filter( ( ref ) => !NOT_OPPORTUNITY_GROUPS.includes( stringOf( ref?.group ) ) && isScored( audits[ ref?.id ] ) && audits[ ref.id ].score < 0.9 )
		.map( ( ref ) => ( { id: stringOf( ref.id ), title: plainTitle( audits[ ref.id ].title ), display: shortText( audits[ ref.id ].displayValue ), savingsMs: savingsOf( audits[ ref.id ] ), weight: numberOf( ref.weight ), score: numberOf( audits[ ref.id ].score ) } ) )
		.sort( ( a, b ) => b.savingsMs - a.savingsMs || b.weight - a.weight || a.score - b.score )
		.slice( 0, OPPORTUNITIES_LIMIT )
		.map( ( { id, title, display, savingsMs } ) => ( { id, title, display, savingsMs } ) );

	/** @type {Object} */
	const failing = {};

	for ( const category of run.categories.filter( ( name ) => name !== 'performance' ) ) {

		/** @type {Array<Object>} */
		const items = refsOf( category )
			.filter( ( ref ) => numberOf( ref?.weight ) > 0 && isScored( audits[ ref?.id ] ) && audits[ ref.id ].score < 1 )
			.sort( ( a, b ) => numberOf( b.weight ) - numberOf( a.weight ) );

		failing[ category ] = { count: items.length, items: items.slice( 0, FAILING_LIMIT ).map( ( ref ) => ( { id: stringOf( ref.id ), title: plainTitle( audits[ ref.id ].title ) } ) ) };
	}

	/** @type {Function} */
	const fieldCategory = ( /** @type {*} */ experience ) => [ 'FAST', 'AVERAGE', 'SLOW' ].includes( experience?.overall_category ) ? experience.overall_category : null;

	return {
		url: run.url,
		finalUrl: stringOf( lighthouse.finalUrl ) || stringOf( data?.id ) || run.url,
		strategy: run.strategy,
		fetchTime: stringOf( lighthouse.fetchTime ) || stringOf( data?.analysisUTCTimestamp ),
		lighthouseVersion: stringOf( lighthouse.lighthouseVersion ),
		keyless,
		scores,
		metrics,
		opportunities,
		failing,
		warnings: ( Array.isArray( lighthouse.runWarnings ) ? lighthouse.runWarnings : [] ).slice( 0, WARNINGS_LIMIT ).map( plainTitle ).filter( Boolean ),
		field: { page: fieldCategory( data?.loadingExperience ), origin: fieldCategory( data?.originLoadingExperience ) },
	};
};

/** @returns {String} adresa runPagespeed (kategorie opakovaně, klíč jen když je) */
export const psiUrl = function ( /** @type {Object} */ run, /** @type {String} */ key, /** @type {Boolean} */ withFields = true )
{

	/** @type {URLSearchParams} */
	const query = new URLSearchParams( { url: run.url, strategy: run.strategy, locale: run.locale } );

	for ( const category of run.categories ) {
		query.append( 'category', category );
	}
	if ( withFields ) {
		query.set( 'fields', PSI_FIELDS );
	}
	query.set( 'prettyPrint', 'false' );
	if ( key !== '' ) {
		query.set( 'key', key );
	}
	return `${ PSI_URL }?${ query }`;
};

/**
* Jedno měření PageSpeed Insights. Když Google výběr polí odmítne (HTTP 400 „Invalid field selection“), zkusí to bez něj.
*
* @returns {Promise<Object>} odpověď POST
*/
export const runPageSpeed = async function ( /** @type {Object} */ env, /** @type {Object} */ run )
{

	/** @type {String} */
	const key = String( env?.[ KEY_SECRET ] ?? '' ).trim();

	/** @type {Object} */
	const options = { method: 'GET', headers: { Accept: 'application/json' } };

	try {

		/** @type {*} */
		let data;

		try {
			data = await googleRequest( psiUrl( run, key ), options, 'pagespeed', RUN_TIMEOUT );
		} catch ( error ) {
			if ( !( error instanceof SectionError ) || error.details?.status !== 400 || !/field/i.test( error.message ) || error.code !== PAGESPEED_ERRORS.GOOGLE ) {
				throw error;
			}
			data = await googleRequest( psiUrl( run, key, false ), options, 'pagespeed', RUN_TIMEOUT );
		}

		/** @type {*} */
		const runtimeError = data?.lighthouseResult?.runtimeError;

		if ( runtimeError && typeof runtimeError === 'object' && stringOf( runtimeError.code ) !== '' && runtimeError.code !== 'NO_ERROR' ) {
			throw new SectionError( PAGESPEED_ERRORS.LIGHTHOUSE, shortText( `${ runtimeError.code }: ${ stringOf( runtimeError.message ) }` ) );
		}
		return { version: RESPONSE_VERSION, run: { url: run.url, strategy: run.strategy, categories: run.categories }, result: runSummary( data, run, key === '' ) };
	} catch ( error ) {
		if ( error instanceof SectionError ) {

			/** @type {Number} */
			const status = error.code === ERRORS.TIMEOUT ? 504 : ( error.code === PAGESPEED_ERRORS.LIGHTHOUSE ? 422 : 502 );

			throw new HttpError( status, error.code, error.message );
		}
		throw error;
	}
};

/** Vyprázdní paměť instance (testy). */
export const clearPageSpeedCaches = function ()
{
	reportCache.clear();
};

/**
* Pages Function pro /api/dashboard/pagespeed (functions/api/dashboard/pagespeed.js): předběžný dotaz CORS, GET (Core Web
* Vitals z CrUX, token pro nástěnku) a POST (měření PageSpeed Insights, token RUN_TOKEN_SCOPE). CORS pro všechny – bez cookies.
*
* @returns {Promise<Response>}
*/
export const handlePageSpeedRequest = async function ( /** @type {EventContext} */ context )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'GET, POST',
					'Access-Control-Allow-Headers': 'Authorization',
					'Access-Control-Max-Age': '600',
				},
			} );
		}
		if ( request.method !== 'GET' && request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = now();

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, request.method === 'GET' ? TOKEN_SCOPE : RUN_TOKEN_SCOPE );

		wordpressClaims( payload ); // ověří ostatní údaje tokenu (účet, projekt…), i když je funkce nepotřebuje

		/** @type {Object|null} */
		const target = targetOf( payload );

		if ( request.method === 'GET' ) {
			return json( await buildPageSpeedReport( context.env, target, time ) );
		}
		return json( await runPageSpeed( context.env, runOf( payload, target ) ) );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
