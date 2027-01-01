/**
* [2026-12-23] Hlášení prohlížečů pro statický web (šablona domdocument-template, nástroj Nástroje → Hlášení prohlížečů):
* prohlížeče návštěvníků hlásí, co na stránkách zablokovala Content-Security-Policy, chyby sítě (Network Error Logging),
* zastaralé funkce a zásahy prohlížeče (deprecation, intervention), pády stránky a porušení dalších politik. Do D1 (migrace
* 0015_ddt_browser_reports.sql) se ukládají jen souhrnné počty za den – bez adres IP, bez celého User-Agent (jen rodina
* prohlížeče), bez parametrů a fragmentů adres, bez ukázek kódu (sample) a bez Referer.
*
* 1. Příjem: POST /api/browser-reports (functions/api/browser-reports.js) – bez tokenu, posílají ho prohlížeče:
*    - Reporting API (Content-Type application/reports+json): pole hlášení { type, url, age, user_agent, body } – adresu dává
*      hlavička Reporting-Endpoints (koncový bod ENDPOINT_NAME, prohlížeč na něj posílá i deprecation, intervention a crash)
*      a pro NEL starší Report-To (skupina ENDPOINT_NAME) – obě ze souboru _headers, který píše export,
*    - report-uri z Content-Security-Policy (Content-Type application/csp-report): { "csp-report": { document-uri, … } } –
*      posílá ho Firefox (report-to nezná); politiku s report-to a report-uri skládá functions/_lib/csp-nonce.js.
*    Přijme jen hlášení ze stránek hlavní adresy webu (proměnná ORIGIN_VARIABLE – bez ní odpoví 404), nejvýš MAX_REPORTS
*    v jednom požadavku a MAX_BODY_BYTES. Hlášení z rozšíření prohlížeče (zdroj chrome-extension:// …) se nepočítá. Ochrana
*    D1 proti zahlcení: za den nejvýš DAILY_LIMIT přijatých hlášení (pak už nic nezapisuje) a KEYS_PER_DAY různých druhů
*    (další se jen připočte k existujícím). Starší než RETENTION_DAYS se smaže s prvním hlášením nového dne.
*    Odpověď 204 bez těla (prohlížeč ji nečte), CORS pro všechny (hlášení ze stránek na *.pages.dev jdou na hlavní adresu).
*
* 2. Pro WordPress: GET /api/dashboard/browser-reports (functions/api/dashboard/browser-reports.js) s tokenem podepsaným
*    WordPressem (scope TOKEN_SCOPE, nejvýš TOKEN_MAX_TTL, údaj ACTION_CLAIM):
*    - action overview (days 1–MAX_DAYS): počty po dnech, součty po druzích a nejčastější hlášení – buildOverview(),
*    - action check (since = unixový čas): které druhy hlášení přišly od since – buildCheck() (upozornění na nástěnce).
*
* Limity bezplatného tarifu (Workers Free: 50 dotazů D1 na volání): příjem = 1 čtení + nejvýš MAX_REPORTS + 4 příkazy.
*
* Specifikace (ověřeno 23. 12. 2026): Reporting API (w3c.github.io/reporting), developer.chrome.com/docs/capabilities/web-apis/
* reporting-api, developer.chrome.com/blog/reporting-api-migration (NEL zůstává na Report-To), CSP 3 (report-to, report-uri),
* Network Error Logging (w3c.github.io/network-error-logging).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Konstanty odpovídají \VARS\BROWSER_REPORTS ve functions.php šablony.
* Testy: .site-checks/browser-reports.test.mjs. Popis: functions/README.md, „Hlášení prohlížečů (Reporting API)“.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, json, verifySignedToken, wordpressClaims } from './dashboard.js';
import { limitedText, nowSeconds } from './mentions.js';
import { maskLinkPath } from './upload-links.js'; // [2026-12-31]

/** @type {String} trasa příjmu (\VARS\BROWSER_REPORTS::REPORT_PATH) */
export const REPORT_PATH = 'api/browser-reports';

/** @type {String} trasa pro WordPress, relativně k https://<projekt>.pages.dev/ (\VARS\BROWSER_REPORTS::API_PATH) */
export const API_PATH = 'api/dashboard/browser-reports';

/** @type {String} proměnná [vars]: hlavní adresa webu https://doména (\VARS\BROWSER_REPORTS::ORIGIN_VARIABLE); bez ní příjem vypnutý */
export const ORIGIN_VARIABLE = 'BROWSER_REPORTS_ORIGIN';

/** @type {String} název koncového bodu v Reporting-Endpoints, skupiny v Report-To a v report-to CSP (\VARS\BROWSER_REPORTS::ENDPOINT_NAME) */
export const ENDPOINT_NAME = 'default';

/** @type {Number} verze odpovědí pro WordPress (\VARS\BROWSER_REPORTS::RESPONSE_VERSION) */
export const RESPONSE_VERSION = 1;

/** @type {String} scope tokenu WordPressu (\VARS\BROWSER_REPORTS::TOKEN_SCOPE) */
export const TOKEN_SCOPE = 'ddt-browser-reports';

/** @type {Number} s – nejdelší přijatá platnost tokenu */
export const TOKEN_MAX_TTL = 120;

/** @type {String} údaj tokenu: { action, days?, since? } (\VARS\BROWSER_REPORTS::ACTION_CLAIM) */
export const ACTION_CLAIM = 'browserReports';

/** @type {Object} akce tokenu (\VARS\BROWSER_REPORTS::ACTION_…) */
export const ACTIONS = Object.freeze( { OVERVIEW: 'overview', CHECK: 'check' } );

/** @type {Number} B – největší tělo hlášení */
export const MAX_BODY_BYTES = 65536;

/** @type {Number} hlášení v jednom požadavku nejvýš (další se jen spočítají jako nepoužitá) – drží počet dotazů D1 pod limitem */
export const MAX_REPORTS = 30;

/** @type {Number} přijatých hlášení za den nejvýš – pak Function do D1 nic nezapisuje (\VARS\BROWSER_REPORTS::DAILY_LIMIT) */
export const DAILY_LIMIT = 10000;

/** @type {Number} různých druhů hlášení (řádků br_reports) za den nejvýš (\VARS\BROWSER_REPORTS::KEYS_PER_DAY) */
export const KEYS_PER_DAY = 1000;

/** @type {Number} dní, po které se hlášení drží (\VARS\BROWSER_REPORTS::RETENTION_DAYS) */
export const RETENTION_DAYS = 90;

/** @type {Number} nejdelší období přehledu ve dnech */
export const MAX_DAYS = RETENTION_DAYS;

/** @type {Number} nejčastějších hlášení v přehledu nejvýš */
export const ITEMS_LIMIT = 300;

/** @type {Number} znaků cesty, původu, direktivy… v jednom poli */
export const FIELD_LENGTH = 200;

/** @type {Number} znaků textu prohlížeče (note) */
export const NOTE_LENGTH = 300;

/** @type {Object} typy obsahu hlášení */
export const CONTENT_TYPES = Object.freeze( { REPORTS: 'application/reports+json', CSP: 'application/csp-report', JSON: 'application/json' } );

/** @type {Object} druhy hlášení, které Function zná (ostatní se uloží jen s druhem) */
export const TYPES = Object.freeze( {
	CSP: 'csp-violation',
	NETWORK: 'network-error',
	DEPRECATION: 'deprecation',
	INTERVENTION: 'intervention',
	CRASH: 'crash',
	PERMISSIONS: 'permissions-policy-violation',
	POTENTIAL_PERMISSIONS: 'potential-permissions-policy-violation',
	DOCUMENT_POLICY: 'document-policy-violation',
	COEP: 'coep',
	COOP: 'coop',
	INTEGRITY: 'integrity-violation',
	WAICT: 'waict-violation', // [2026-12-31] neporušenost webu (nástroj WAICT)
} );

/** @type {Object} jak prohlížeč s porušením naložil */
export const DISPOSITIONS = Object.freeze( { ENFORCE: 'enforce', REPORT: 'report' } );

/** @type {Object} rodiny prohlížečů (z User-Agent, bez verze) */
export const BROWSERS = Object.freeze( { CHROME: 'chrome', EDGE: 'edge', FIREFOX: 'firefox', SAFARI: 'safari', OTHER: 'other' } );

/** @type {Object} kódy chyb (stejné klíče má modul nástroje v textech, \FUNCTIONS\BROWSER_REPORTS\getTexts()) */
export const ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured', // chybí ORIGIN_VARIABLE – příjem je vypnutý
	CONTENT_TYPE: 'content-type',
	TOO_LARGE: 'too-large',
	INVALID: 'invalid-reports',
	NO_ACTION: 'no-action',
	NOT_MIGRATED: 'not-migrated', // tabulky v D1 chybí – migrace 0015 ještě neproběhla
	DATABASE: 'database',
} );

/** @type {Object} CORS pro všechny, bez cookies (jako odpovědi pro WordPress v dashboard.js) */
const CORS_HEADERS = Object.freeze( { 'Access-Control-Allow-Origin': '*' } );

/** @type {Set<String>} klíčová slova místo adresy (blockedURL / blocked-uri) */
const KEYWORDS = new Set( [ 'inline', 'eval', 'wasm-eval', 'trusted-types-policy', 'trusted-types-sink', 'self', 'data', 'blob', 'filesystem' ] );

/** @type {RegExp} schémata rozšíření prohlížeče – jejich porušení nejsou chybou webu, nepočítají se */
const EXTENSION_SCHEME = /^(?:chrome|moz|safari|safari-web|ms-browser|edge)-extension:|^webkit-masked-url:/i;

/** @type {RegExp} druh hlášení (type) */
const TYPE_PATTERN = /^[a-z][a-z0-9-]{1,49}$/;

/** @type {RegExp} direktiva CSP, id upozornění, funkce Permissions-Policy, druh chyby sítě… */
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/;

/** @returns {String} text bez řídicích znaků, zkrácený */
const clean = ( /** @type {*} */ value, /** @type {Number} */ length = FIELD_LENGTH ) => ( typeof value === 'string' ? value : '' ).replace( /[\u0000-\u001f\u007f]+/g, ' ' ).replace( /\s+/g, ' ' ).trim().slice( 0, length );

/** @returns {String} token (direktiva, id…) nebo '' */
const tokenOf = ( /** @type {*} */ value ) => {
	const text = clean( value, 80 );
	return TOKEN_PATTERN.test( text ) ? text : '';
};

/** @returns {String} den RRRR-MM-DD (UTC) unixového času */
export const dayOf = ( /** @type {Number} */ seconds ) => new Date( seconds * 1000 ).toISOString().slice( 0, 10 );

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení a úprava hlášení

/** @returns {?String} hlavní adresa webu z ORIGIN_VARIABLE (https://doména[:port]), null = příjem vypnutý nebo neplatná hodnota */
export const originOf = function ( /** @type {Object} */ env )
{
	const value = String( env?.[ ORIGIN_VARIABLE ] ?? '' ).trim();
	if ( value === '' ) {
		return null;
	}
	try {
		const url = new URL( value );
		return url.protocol === 'https:' && url.origin === value.replace( /\/$/, '' ) ? url.origin : null;
	} catch {
		return null;
	}
};

/** @returns {String} adresa příjmu hlášení pro hlavičky a politiku ('' = příjem vypnutý) */
export const reportUrlOf = function ( /** @type {Object} */ env )
{
	const origin = originOf( env );
	return origin === null ? '' : origin + '/' + REPORT_PATH;
};

/** @returns {String} rodina prohlížeče z User-Agent (BROWSERS) */
export const browserOf = function ( /** @type {*} */ userAgent )
{
	const text = typeof userAgent === 'string' ? userAgent : '';
	if ( /\bEdg(?:A|iOS|e)?\//.test( text ) ) {
		return BROWSERS.EDGE;
	}
	if ( /\bOPR\/|\bOpera\b|\bSamsungBrowser\//.test( text ) ) {
		return BROWSERS.OTHER;
	}
	if ( /\b(?:Firefox|FxiOS)\//.test( text ) ) {
		return BROWSERS.FIREFOX;
	}
	if ( /\b(?:Chrome|Chromium|CriOS)\//.test( text ) ) {
		return BROWSERS.CHROME;
	}
	if ( /\bSafari\//.test( text ) && /\bVersion\//.test( text ) ) {
		return BROWSERS.SAFARI;
	}
	return BROWSERS.OTHER;
};

/** @returns {?URL} adresa http(s) bez parametrů a fragmentu, null = jiná hodnota */
const httpUrlOf = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' || value.length > 4096 ) {
		return null;
	}
	try {
		const url = new URL( value );
		if ( url.protocol !== 'https:' && url.protocol !== 'http:' ) {
			return null;
		}
		url.search = '';
		url.hash = '';
		url.username = '';
		url.password = '';
		return url;
	} catch {
		return null;
	}
};

/** @returns {Boolean} adresa nebo cesta patří rozšíření prohlížeče */
export const isExtension = ( /** @type {*} */ value ) => typeof value === 'string' && EXTENSION_SCHEME.test( value.trim() );

/** @returns {String} cesta na webu (bez parametrů), zkrácená; [2026-12-31] tajný odkaz na přijatý soubor jen jako /R2/… */
const pathOf = ( /** @type {URL} */ url ) => maskLinkPath( url.pathname ).slice( 0, FIELD_LENGTH );

/**
* Co prohlížeč zablokoval (blockedURL / blocked-uri, u COEP a integrity i adresa zdroje): klíčové slovo, schéma (data, blob…),
* cesta na vlastním webu, nebo jen původ cizího webu (cesta a parametry mohou nést osobní údaje).
* @returns {String}
*/
export const targetOf = function ( /** @type {*} */ value, /** @type {String} */ origin )
{
	const text = clean( value, 4096 );
	if ( text === '' ) {
		return '';
	}
	if ( KEYWORDS.has( text.toLowerCase() ) ) {
		return text.toLowerCase();
	}
	const url = httpUrlOf( text );
	if ( url ) {
		return url.origin === origin ? pathOf( url ) : url.origin;
	}
	const scheme = /^([a-z][a-z0-9+.-]{0,30}):/i.exec( text );
	if ( scheme ) {
		try {
			const other = new URL( text );
			return other.origin !== 'null' ? other.origin.slice( 0, FIELD_LENGTH ) : scheme[ 1 ].toLowerCase();
		} catch {
			return scheme[ 1 ].toLowerCase();
		}
	}
	return '';
};

/** @returns {String} odkud porušení přišlo (sourceFile): cesta na webu s řádkem, nebo původ cizího skriptu */
export const sourceOf = function ( /** @type {*} */ file, /** @type {*} */ line, /** @type {String} */ origin )
{
	const url = httpUrlOf( file );
	if ( !url ) {
		return '';
	}
	if ( url.origin !== origin ) {
		return url.origin;
	}
	const lineNumber = Number.isInteger( line ) && line > 0 ? line : 0;
	return ( pathOf( url ) + ( lineNumber ? ':' + lineNumber : '' ) ).slice( 0, FIELD_LENGTH );
};

/** @returns {String} DISPOSITIONS.ENFORCE / REPORT / '' */
const dispositionOf = ( /** @type {*} */ value ) => value === DISPOSITIONS.ENFORCE || value === DISPOSITIONS.REPORT ? value : '';

/**
* Hlášení z report-uri (application/csp-report) → tvar Reporting API: { type: csp-violation, url, user_agent, body }.
* @returns {?Object}
*/
export const fromLegacy = function ( /** @type {*} */ data, /** @type {String} */ userAgent )
{
	const report = data?.[ 'csp-report' ];
	if ( !report || typeof report !== 'object' ) {
		return null;
	}
	return {
		type: TYPES.CSP,
		url: report[ 'document-uri' ],
		user_agent: userAgent,
		body: {
			documentURL: report[ 'document-uri' ],
			blockedURL: report[ 'blocked-uri' ],
			effectiveDirective: report[ 'effective-directive' ] ?? String( report[ 'violated-directive' ] ?? '' ).split( ' ' )[ 0 ],
			disposition: report.disposition ?? DISPOSITIONS.ENFORCE,
			sourceFile: report[ 'source-file' ],
			lineNumber: report[ 'line-number' ],
		},
	};
};

/**
* Jedno hlášení → záznam ke sčítání { type, document, target, detail, source, disposition, browser, note }, nebo null
* (cizí web, rozšíření prohlížeče, neznámý tvar). Nic dalšího z hlášení se neuloží.
* @returns {?Object}
*/
export const normalizeReport = function ( /** @type {*} */ report, /** @type {String} */ origin, /** @type {String} */ fallbackUserAgent = '' )
{
	if ( !report || typeof report !== 'object' || Array.isArray( report ) || !TYPE_PATTERN.test( String( report.type ?? '' ) ) ) {
		return null;
	}
	const type = report.type;
	const body = report.body && typeof report.body === 'object' && !Array.isArray( report.body ) ? report.body : {};
	const url = httpUrlOf( report.url ?? body.documentURL );
	if ( !url || url.origin !== origin ) {
		return null; // jen stránky (a u NEL požadavky) hlavní adresy webu
	}
	if ( isExtension( body.sourceFile ) || isExtension( body.blockedURL ) ) {
		return null;
	}
	const record = {
		type,
		document: pathOf( url ),
		target: '',
		detail: '',
		source: '',
		disposition: '',
		browser: browserOf( typeof report.user_agent === 'string' ? report.user_agent : fallbackUserAgent ),
		note: '',
	};
	switch ( type ) {
		case TYPES.CSP:
			record.detail = tokenOf( body.effectiveDirective );
			record.target = targetOf( body.blockedURL, origin );
			record.source = sourceOf( body.sourceFile, body.lineNumber, origin );
			record.disposition = dispositionOf( body.disposition );
			break;
		case TYPES.NETWORK: {
			const kind = tokenOf( body.type );
			if ( kind === '' || kind === 'ok' ) {
				return null; // úspěšné požadavky (success_fraction 0) se nepočítají
			}
			const status = Number.isInteger( body.status_code ) && body.status_code > 0 && body.status_code < 600 ? body.status_code : 0;
			record.detail = kind + ( status ? ' ' + status : '' );
			break;
		}
		case TYPES.DEPRECATION:
		case TYPES.INTERVENTION:
			record.detail = tokenOf( body.id );
			record.source = sourceOf( body.sourceFile, body.lineNumber, origin );
			record.note = clean( body.message, NOTE_LENGTH );
			break;
		case TYPES.CRASH:
			record.detail = tokenOf( body.reason ) || 'unknown';
			break;
		case TYPES.PERMISSIONS:
		case TYPES.POTENTIAL_PERMISSIONS:
		case TYPES.DOCUMENT_POLICY:
			record.detail = tokenOf( body.featureId );
			record.source = sourceOf( body.sourceFile, body.lineNumber, origin );
			record.disposition = dispositionOf( body.disposition );
			break;
		case TYPES.COEP:
			record.detail = tokenOf( body.type );
			record.target = targetOf( body.blockedURL, origin );
			record.disposition = dispositionOf( body.disposition );
			break;
		case TYPES.COOP:
			record.detail = tokenOf( body.type );
			record.disposition = dispositionOf( body.disposition );
			break;
		case TYPES.INTEGRITY:
			record.detail = tokenOf( body.destination );
			record.target = targetOf( body.blockedURL, origin );
			record.disposition = body.reportOnly === true ? DISPOSITIONS.REPORT : DISPOSITIONS.ENFORCE;
			if ( tokenOf( body.reason ) !== '' ) { // [2026-12-31] Firefox Nightly hlásí porušení WAICT pod tímhle druhem a přidává důvod
				record.type = TYPES.WAICT;
				record.detail = ( record.detail + ' ' + tokenOf( body.reason ) ).trim();
			}
			break;
		case TYPES.WAICT: // [2026-12-31] effectiveDirective = kategorie (mode-script), reason = důvod (no_manifest_match)
			record.detail = ( ( tokenOf( body.effectiveDirective ) || tokenOf( body.destination ) ) + ' ' + tokenOf( body.reason ) ).trim();
			record.target = targetOf( body.blockedURL, origin );
			record.disposition = body.disposition === DISPOSITIONS.ENFORCE ? DISPOSITIONS.ENFORCE : DISPOSITIONS.REPORT; // s „warn“ prohlížeč soubor taky načte
			break;
		default:
			break; // jiný druh: jen počet podle stránky
	}
	return record;
};

/** @returns {String} klíč záznamu (sloupce primárního klíče kromě dne) */
const keyOf = ( /** @type {Object} */ record ) => JSON.stringify( [ record.type, record.document, record.target, record.detail, record.source, record.disposition, record.browser ] );

/**
* Tělo požadavku → hlášení. Reporting API posílá pole, report-uri jeden objekt { "csp-report": … }.
* @returns {?Array} hlášení ve tvaru Reporting API; null = tělo není JSON ve známém tvaru
*/
export const reportsOf = function ( /** @type {String} */ text, /** @type {String} */ contentType, /** @type {String} */ userAgent = '' )
{
	let data;
	try {
		data = JSON.parse( text );
	} catch {
		return null;
	}
	if ( Array.isArray( data ) ) {
		return contentType === CONTENT_TYPES.CSP ? null : data;
	}
	const legacy = fromLegacy( data, userAgent );
	return legacy ? [ legacy ] : null;
};

/**
* Sečte záznamy podle klíče. @returns {Array} [ { record, count } ]
*/
export const groupRecords = function ( /** @type {Array} */ records )
{
	const groups = new Map();
	for ( const record of records ) {
		const key = keyOf( record );
		const group = groups.get( key );
		if ( group ) {
			group.count++;
			if ( record.note ) {
				group.record.note = record.note;
			}
		} else {
			groups.set( key, { record, count: 1 } );
		}
	}
	return [ ...groups.values() ];
};

/**
* Zápis do D1: denní řádek (s úklidem starých dnů při prvním hlášení dne), sečtení druhů (nové jen do KEYS_PER_DAY) a počty dne.
* @returns {Promise<Object>} { stored, ignored, newKeys, limited (denní limit – nic se nezapsalo) }
*/
export const storeReports = async function ( /** @type {Object} */ db, /** @type {Array} */ groups, /** @type {Number} */ received, /** @type {Number} */ now )
{
	const day = dayOf( now );
	const row = await db.prepare( 'SELECT received, keys FROM br_days WHERE day = ?1' ).bind( day ).first();
	if ( row && Number( row.received ) >= DAILY_LIMIT ) {
		return { stored: 0, ignored: received, newKeys: 0, limited: true };
	}
	const statements = [];
	if ( !row ) {
		const cutoff = dayOf( now - ( RETENTION_DAYS - 1 ) * 86400 );
		statements.push(
			db.prepare( 'INSERT OR IGNORE INTO br_days ( day ) VALUES ( ?1 )' ).bind( day ),
			db.prepare( 'DELETE FROM br_reports WHERE day < ?1' ).bind( cutoff ),
			db.prepare( 'DELETE FROM br_days WHERE day < ?1' ).bind( cutoff ),
		);
	}
	const first = statements.length;
	const open = Number( row?.keys ?? 0 ) < KEYS_PER_DAY; // nové druhy jen do limitu, pak jen připočíst k existujícím
	for ( const { record, count } of groups ) {
		const values = [ day, record.type, record.document, record.target, record.detail, record.source, record.disposition, record.browser ];
		statements.push( open
			? db.prepare( `INSERT INTO br_reports ( day, type, document, target, detail, source, disposition, browser, note, count, first_at, last_at )
				VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11 )
				ON CONFLICT ( day, type, document, target, detail, source, disposition, browser )
				DO UPDATE SET count = count + excluded.count, last_at = excluded.last_at, note = CASE WHEN excluded.note <> '' THEN excluded.note ELSE note END
				RETURNING count` ).bind( ...values, record.note, count, now )
			: db.prepare( `UPDATE br_reports SET count = count + ?9, last_at = ?10, note = CASE WHEN ?11 <> '' THEN ?11 ELSE note END
				WHERE day = ?1 AND type = ?2 AND document = ?3 AND target = ?4 AND detail = ?5 AND source = ?6 AND disposition = ?7 AND browser = ?8
				RETURNING count` ).bind( ...values, count, now, record.note ) );
	}
	const results = statements.length ? await db.batch( statements ) : [];
	let stored = 0;
	let newKeys = 0;
	groups.forEach( ( { count }, index ) => {
		const total = Number( results[ first + index ]?.results?.[ 0 ]?.count ?? 0 );
		if ( total > 0 ) {
			stored += count;
			if ( total === count ) {
				newKeys++; // řádek vznikl teď (u existujícího by byl součet větší)
			}
		}
	} );
	await db.prepare( 'UPDATE br_days SET received = received + ?2, stored = stored + ?3, ignored = ignored + ?4, keys = keys + ?5 WHERE day = ?1' )
		.bind( day, received, stored, received - stored, newKeys ).run();
	return { stored, ignored: received - stored, newKeys, limited: false };
};

/** @returns {Boolean} chyba D1 = chybějící tabulka (migrace neproběhla) */
const isMissingTable = ( /** @type {*} */ error ) => /no such table/i.test( String( error?.message ?? error ) );

/** @returns {Response} odpověď příjmu (prohlížeč tělo nečte) */
const reportResponse = ( /** @type {Number} */ status, /** @type {Object} */ headers = {} ) => new Response( null, { status, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store', ...headers } } );

/**
* POST /api/browser-reports – příjem hlášení z prohlížečů.
* @param {Object} context kontext Pages Function ({ request, env })
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>} 204; 404 bez ORIGIN_VARIABLE; 405, 413, 415, 400; 503 bez D1
*/
export const handleReportRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method === 'OPTIONS' ) { // hlášení ze stránek na jiné adrese (*.pages.dev) – předběžný dotaz CORS
		return reportResponse( 204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } );
	}
	const origin = originOf( env );
	if ( origin === null ) {
		return json( { error: ERRORS.NOT_CONFIGURED, message: 'Příjem hlášení prohlížečů je vypnutý (WordPress: Nástroje → Hlášení prohlížečů).' }, 404 );
	}
	if ( request.method !== 'POST' ) {
		return json( { error: DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, message: 'Hlášení se posílají požadavkem POST.' }, 405, { Allow: 'POST, OPTIONS' } );
	}
	if ( typeof env.DB?.batch !== 'function' ) {
		return json( { error: DASHBOARD_ERRORS.SERVER_MISCONFIGURED, message: 'Chybí vazba databáze D1 (DB) ve wrangler.toml.' }, 503 );
	}
	const contentType = ( request.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();
	if ( !Object.values( CONTENT_TYPES ).includes( contentType ) ) {
		await request.body?.cancel().catch( () => {} );
		return json( { error: ERRORS.CONTENT_TYPE, message: 'Hlášení musí mít typ ' + Object.values( CONTENT_TYPES ).join( ', ' ) + '.' }, 415 );
	}
	const text = await limitedText( request, MAX_BODY_BYTES );
	if ( text === null ) {
		return json( { error: ERRORS.TOO_LARGE, message: `Hlášení je větší než ${ MAX_BODY_BYTES } bajtů.` }, 413 );
	}
	const reports = reportsOf( text, contentType, request.headers.get( 'User-Agent' ) ?? '' );
	if ( reports === null ) {
		return json( { error: ERRORS.INVALID, message: 'Tělo není hlášení ve tvaru Reporting API ani report-uri.' }, 400 );
	}
	if ( !reports.length ) {
		return reportResponse( 204 );
	}
	const records = reports.slice( 0, MAX_REPORTS ).map( ( report ) => normalizeReport( report, origin, request.headers.get( 'User-Agent' ) ?? '' ) ).filter( Boolean );
	try {
		await storeReports( env.DB, groupRecords( records ), reports.length, options.now ?? nowSeconds() );
	} catch ( error ) {
		console.error( error );
		return json( isMissingTable( error )
			? { error: ERRORS.NOT_MIGRATED, message: 'Tabulky hlášení v D1 chybí – migrace 0015_ddt_browser_reports.sql ještě neproběhla.' }
			: { error: ERRORS.DATABASE, message: 'Databáze D1 neodpověděla.' }, 503 );
	}
	return reportResponse( 204 );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Pro WordPress

/** @returns {Object} řádek br_reports pro odpověď (čísla jako čísla) */
const itemOf = ( /** @type {Object} */ row ) => ( {
	type: String( row.type ),
	document: String( row.document ),
	target: String( row.target ),
	detail: String( row.detail ),
	source: String( row.source ),
	disposition: String( row.disposition ),
	browser: String( row.browser ),
	note: String( row.note ?? '' ),
	count: Number( row.count ),
	firstAt: Number( row.first_at ),
	lastAt: Number( row.last_at ),
} );

/**
* Přehled za posledních days dní (včetně dneška, UTC).
* @returns {Promise<Object>} { version, action, origin, days, since, limits, perDay, totals, items, truncated }
*/
export const buildOverview = async function ( /** @type {Object} */ db, { days, now, origin } )
{
	const since = dayOf( now - ( days - 1 ) * 86400 );
	const [ perDay, totals, items ] = await db.batch( [
		db.prepare( 'SELECT day, received, stored, ignored, keys FROM br_days WHERE day >= ?1 ORDER BY day' ).bind( since ),
		db.prepare( 'SELECT type, disposition, SUM( count ) AS count, COUNT(*) AS kinds, MAX( last_at ) AS last_at FROM br_reports WHERE day >= ?1 GROUP BY type, disposition ORDER BY count DESC, type, disposition' ).bind( since ),
		db.prepare( `SELECT type, document, target, detail, source, disposition, browser, MAX( note ) AS note, SUM( count ) AS count, MIN( first_at ) AS first_at, MAX( last_at ) AS last_at
			FROM br_reports WHERE day >= ?1 GROUP BY type, document, target, detail, source, disposition, browser ORDER BY count DESC, last_at DESC, type, document, target, detail, source, disposition, browser LIMIT ?2` ).bind( since, ITEMS_LIMIT + 1 ),
	] );
	return {
		version: RESPONSE_VERSION,
		action: ACTIONS.OVERVIEW,
		origin,
		days,
		since,
		limits: { daily: DAILY_LIMIT, keys: KEYS_PER_DAY, retention: RETENTION_DAYS },
		perDay: perDay.results.map( ( row ) => ( { day: String( row.day ), received: Number( row.received ), stored: Number( row.stored ), ignored: Number( row.ignored ), keys: Number( row.keys ) } ) ),
		totals: totals.results.map( ( row ) => ( { type: String( row.type ), disposition: String( row.disposition ), count: Number( row.count ), kinds: Number( row.kinds ), lastAt: Number( row.last_at ) } ) ),
		items: items.results.slice( 0, ITEMS_LIMIT ).map( itemOf ),
		truncated: items.results.length > ITEMS_LIMIT,
	};
};

/**
* Které druhy hlášení přišly od since (upozornění na nástěnce). Počet je součet dnů, ve kterých druh od since přišel.
* @returns {Promise<Object>} { version, action, origin, since, groups: [ { type, disposition, kinds, count, lastAt } ], newest }
*/
export const buildCheck = async function ( /** @type {Object} */ db, { since, origin } )
{
	const rows = ( await db.prepare( 'SELECT type, disposition, COUNT(*) AS kinds, SUM( count ) AS count, MAX( last_at ) AS last_at FROM br_reports WHERE last_at > ?1 GROUP BY type, disposition ORDER BY count DESC, type, disposition' ).bind( since ).all() ).results;
	const groups = rows.map( ( row ) => ( { type: String( row.type ), disposition: String( row.disposition ), kinds: Number( row.kinds ), count: Number( row.count ), lastAt: Number( row.last_at ) } ) );
	return { version: RESPONSE_VERSION, action: ACTIONS.CHECK, origin, since, groups, newest: groups.reduce( ( newest, group ) => Math.max( newest, group.lastAt ), 0 ) };
};

/**
* Pages Function pro /api/dashboard/browser-reports: předběžný dotaz CORS a GET s tokenem (akce overview / check). CORS pro
* všechny – bez cookies.
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleDashboardRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{
	const request = context.request;
	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Max-Age': '600' },
			} );
		}
		if ( request.method !== 'GET' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, OPTIONS' } );
		}
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );
		if ( !match ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}
		const now = options.now ?? nowSeconds();
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, now, TOKEN_SCOPE );
		wordpressClaims( payload );
		if ( payload.exp - payload.iat > TOKEN_MAX_TTL ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.INVALID_TOKEN, 'Token WordPressu pro hlášení prohlížečů má příliš dlouhou platnost.' );
		}
		if ( typeof context.env.DB?.batch !== 'function' ) {
			throw new HttpError( 503, DASHBOARD_ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba databáze D1 (DB) ve wrangler.toml.' );
		}
		const claim = payload[ ACTION_CLAIM ];
		const origin = originOf( context.env ) ?? '';
		try {
			if ( claim?.action === ACTIONS.OVERVIEW && Number.isInteger( claim.days ) && claim.days >= 1 && claim.days <= MAX_DAYS ) {
				return json( await buildOverview( context.env.DB, { days: claim.days, now, origin } ) );
			}
			if ( claim?.action === ACTIONS.CHECK && Number.isInteger( claim.since ) && claim.since >= 0 && claim.since <= now ) {
				return json( await buildCheck( context.env.DB, { since: claim.since, origin } ) );
			}
		} catch ( error ) {
			if ( isMissingTable( error ) ) {
				throw new HttpError( 503, ERRORS.NOT_MIGRATED, 'Tabulky hlášení v D1 chybí – migrace 0015_ddt_browser_reports.sql proběhne při nasazení (workflow).' );
			}
			throw error;
		}
		throw new HttpError( 400, ERRORS.NO_ACTION, 'Token WordPressu není pro přehled ani kontrolu hlášení.' );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
