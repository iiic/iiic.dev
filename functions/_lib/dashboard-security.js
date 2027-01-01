/**
* [2026-12-18] Provoz zóny podle zdroje a bezpečnostní události pro stránku Analytická data ve WordPressu (šablona
* domdocument-template: admin-pages/analyticka-data.php, js/modules/analytics-data.mjs, js/modules/admin-analytics.mjs) –
* totéž, co Cloudflare ukazuje v Security → Analytics (Source IPs, device types, operating systems, browsers, HTTP methods,
* countries, HTTP versions) a Security → Events. Trasa GET /api/dashboard/security je functions/api/dashboard/security.js,
* logika je tady (kvůli testům v .site-checks/dashboard-security.test.mjs). Token WordPressu, tajný API token
* DASHBOARD_API_TOKEN (oprávnění Zone → Analytics → Read stačí) a CORS má společné s /api/dashboard
* (functions/_lib/dashboard.js), zóny podle vlastních domén projektu s /api/dashboard/traffic.
*
* Údaje platí pro celou zónu (všechny její subdomény, i roboti) jako v administraci Cloudflare. Pole, která tarif zóny
* nedovolí (uzel settings, availableFields), se do dotazu nedávají – odpověď u nich má available: false.
*
* Odpověď (JSON, CORS pro všechny – bez cookies, bez platného tokenu nic nevydá):
*   settings    { apiToken }
*   cloudflare  { zones, window, breakdowns }, nebo { error } (chybí token, účet, projekt, zóna…):
*     window      celé dny podle UTC { since, until, days } – posledních SECURITY_DAYS dní (nebo kolik dovolí tarif,
*                 parametr ?days= 1 až MAX_SECURITY_DAYS), dnešek se ještě doplňuje. WordPress podle něj nahrazuje dny
*                 v uložené historii.
*     breakdowns  HTTP požadavky zóny (httpRequestsAdaptiveGroups) po dnech a hodnotách: { days: [{ date, requests,
*                 deviceTypes: [{ value, count }], operatingSystems, browsers, methods, countries, httpVersions }] (od
*                 nejnovějšího, nejvýš ITEMS_PER_DAY hodnot na den), dimensions: { klíč: { field, available, error? } },
*                 sampled, failedZones } – počty jsou odhad (adaptivní vzorkování). Bez osobních údajů – WordPress je ukládá
*                 do historie po dnech.
*     pages       [2026-12-18] zobrazení stránek podle cesty za celý rozsah window (sloupec Zobrazení ve výpisu příspěvků
*                 a box v editoru WordPressu): { filters: { status, html, eyeball, ownHosts, noVerifiedBots } (které filtry
*                 tarif dovolil – jen odpověď 200, jen HTML, jen návštěvníci, jen vlastní domény, bez ověřených robotů),
*                 items: [{ path, views }] (cesta dekódovaná, se lomítkem na konci, bez souborů; nejvýš PAGES_LIMIT
*                 nejčtenějších), truncated, minViews (u truncated: chybějící cesta má nejvýš tolik), sampled, failedZones },
*                 nebo { error } (bez pole clientRequestPath FIELDS). Cesty vlastních stránek nejsou osobní údaje.
*   personal    osobní údaje – IP adresy, User-Agent, cesty s dotazem. WordPress je NEUKLÁDÁ (databáze jde do gitu):
*               modul analytics-data.mjs je do WordPressu neposílá a \FUNCTIONS\ANALYTICS\storeReport() část personal
*               zahodí, i kdyby přišla. Stránka je jen zobrazí.
*     ips       { days: [{ date, items: [{ ip, count, country, asn, asnName }] }], fields, sampled, failedZones } –
*               nejčastější IP adresy po dnech (nejvýš IPS_PER_DAY na den), nebo { error }
*     events    bezpečnostní události (firewallEventsAdaptive) – nejvýš EVENTS_LIMIT nejnovějších v rozsahu: { since,
*               until, limit, truncated, completeSince, sampled, fields, missingFields, items: [{ datetime, kind, action,
*               source, … pole EVENT_FIELDS, která tarif dovolí }], failedZones }, nebo { error }
* Část, která selže (chybí oprávnění, datovou sadu tarif nemá…), má místo dat { error: { code, message } }.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Údaje pro nástěnku WordPressu“.
*/

import {
	ERRORS,
	SectionError,
	cloudflareApi,
	graphql,
	handleRequest,
	isoTime,
	numberOf,
	reachOf,
	section,
	shortText,
	stringOf,
} from './dashboard.js';
import { actionKind, zoneSummary, zonesFromDomains } from './dashboard-traffic.js';
import { datesOf, dayWindow, hasField, normalizeHost } from './dashboard-referrers.js';
import { isLinkPath } from './upload-links.js'; // [2026-12-31]

/** @type {Number} verze tvaru odpovědi – \VARS\ANALYTICS::SECURITY_RESPONSE_VERSION (jiný tvar WordPress do historie nepřidá) */
export const RESPONSE_VERSION = 1;

/** @type {Number} dní zpět (tarif může dovolit méně – uzel settings; bezplatný tarif dovolí 30denní dotaz a 31 dní historie) */
export const SECURITY_DAYS = 30;

/** @type {Number} nejvíc dní, které jde chtít parametrem ?days= */
export const MAX_SECURITY_DAYS = 31;

/** @type {Number} hodnot jedné vlastnosti na den v odpovědi (nejčastější) */
export const ITEMS_PER_DAY = 30;

/** @type {Number} skupin (den × hodnota) v jednom dotazu na vlastnost */
export const GROUPS_LIMIT = 5000;

/** @type {Number} IP adres na den v odpovědi (nejčastější) */
export const IPS_PER_DAY = 50;

/** @type {Number} skupin (den × IP adresa) v dotazu */
export const IP_GROUPS_LIMIT = 3000;

/** @type {Number} nejvýš tolik nejnovějších událostí na zónu – při víc jsou úplné jen od nejstarší vrácené (completeSince) */
export const EVENTS_LIMIT = 1000;

/** @type {Number} [2026-12-18] nejvýš tolik nejčtenějších stránek v části pages – \VARS\ANALYTICS::PAGES_LIMIT */
export const PAGES_LIMIT = 300;

/** @type {Number} [2026-12-18] skupin (cest) v dotazu na stránky – i se soubory, které se pak vynechají (bez filtru HTML) */
export const PAGE_GROUPS_LIMIT = 10000;

/**
* [2026-12-18] Pole httpRequestsAdaptiveGroups pro zobrazení stránek. PATH je povinné, ostatní jsou filtry, které se
* použijí, jen když je tarif dovolí (klíč filtru v odpovědi: status, html, eyeball, ownHosts, noVerifiedBots).
*
* @type {Object<String, String>}
*/
export const PAGE_FIELDS = Object.freeze( {
	PATH: 'clientRequestPath',
	STATUS: 'edgeResponseStatus', // jen 200 – ne přesměrování (/clanek → /clanek/) a chyby (404 robotů zkoušejících adresy)
	CONTENT_TYPE: 'edgeResponseContentTypeName', // jen HTML (bez něj vypadnou soubory podle přípony cesty)
	SOURCE: 'requestSource', // jen návštěvníci (eyeball), ne podpožadavky Workers
	HOST: 'clientRequestHTTPHost', // jen vlastní domény projektu (zóna může mít i jiné weby)
	BOT: 'verifiedBotCategory', // bez ověřených robotů (vyhledávače, AI, sledování dostupnosti…) – neověření zůstanou
} );

/** @type {Number} s – jak dlouho si instance funkce pamatuje odpověď (ochrana limitu 300 dotazů GraphQL za 5 minut) */
export const CACHE_SECONDS = 120;

/** @type {Number} s – jak dlouho si instance pamatuje, co tarif zóny u datových sad dovolí */
const SETTINGS_CACHE_SECONDS = 3600;

/** @type {Object<String, String>} datové sady GraphQL Analytics API (zóna) */
export const DATASETS = Object.freeze( {
	HTTP: 'httpRequestsAdaptiveGroups',
	EVENTS: 'firewallEventsAdaptive',
} );

/**
* Vlastnosti požadavků jako v Security → Analytics: klíč v odpovědi (a v historii WordPressu) → pole httpRequestsAdaptiveGroups.
*
* @type {Object<String, String>}
*/
export const DIMENSIONS = Object.freeze( {
	deviceTypes: 'clientDeviceType', // desktop, mobile, tablet…
	operatingSystems: 'userAgentOS',
	browsers: 'userAgentBrowser',
	methods: 'clientRequestHTTPMethodName',
	countries: 'clientCountryName', // dvoupísmenný kód ISO 3166 (T1 = Tor, XX = neznámá)
	httpVersions: 'clientRequestHTTPProtocol', // HTTP/1.1, HTTP/2, HTTP/3…
} );

/** @type {Object<String, String>} pole dotazu na IP adresy (země a síť jen, když je tarif dovolí) */
export const IP_FIELDS = Object.freeze( {
	IP: 'clientIP',
	COUNTRY: 'clientCountryName',
	ASN: 'clientAsn',
	ASN_NAME: 'clientASNDescription',
} );

/** @type {String} den (dimenze) */
const DATE_FIELD = 'date';

/**
* Pole bezpečnostní události (firewallEventsAdaptive) jako v Security → Events. Do dotazu jdou jen ta, která tarif dovolí;
* když dotaz i tak selže, zkusí se znovu jen s EVENT_REQUIRED_FIELDS (ta používá i /api/dashboard/traffic).
*
* @type {String[]}
*/
export const EVENT_FIELDS = Object.freeze( [
	'datetime',
	'action',
	'source',
	'sampleInterval',
	'rayName',
	'ruleId',
	'rulesetId',
	'description',
	'clientIP',
	'clientIPClass',
	'clientCountryName',
	'clientAsn',
	'clientASNDescription',
	'clientRequestScheme',
	'clientRequestHTTPHost',
	'clientRequestHTTPMethodName',
	'clientRequestHTTPProtocol',
	'clientRequestPath',
	'clientRequestQuery',
	'userAgent',
	'edgeResponseStatus',
	'originResponseStatus',
	'edgeColoName',
] );

/** @type {String[]} */
export const EVENT_REQUIRED_FIELDS = Object.freeze( [ 'datetime', 'action', 'source', 'sampleInterval' ] );

/** @type {String[]} číselná pole události (ostatní jsou text) */
const EVENT_NUMBER_FIELDS = [ 'sampleInterval', 'clientAsn', 'edgeResponseStatus', 'originResponseStatus' ];

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

/** @returns {String} řetězec pro dotaz GraphQL */
const quote = function ( /** @type {*} */ value )
{
	return JSON.stringify( String( value ) );
};

/** @returns {Number} [2026-12-18] počet dní z parametru ?days= (1 až MAX_SECURITY_DAYS), jinak SECURITY_DAYS */
export const daysFrom = function ( /** @type {URL|undefined} */ url )
{

	/** @type {Number} */
	const days = Number.parseInt( url?.searchParams?.get( 'days' ) ?? '', 10 );

	return Number.isInteger( days ) ? Math.min( MAX_SECURITY_DAYS, Math.max( 1, days ) ) : SECURITY_DAYS;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Uzel settings (co tarif dovolí)

/** @type {Map<String, Object>} ID zóny → { expires, settings } */
const settingsCache = new Map();

/** @returns {Promise<Object>} datová sada → { enabled, maxDuration, notOlderThan, maxPageSize, availableFields } */
const getZoneSettings = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {Number} */ time )
{

	/** @type {Object|undefined} */
	const cached = settingsCache.get( zone );

	if ( cached && cached.expires > time ) {
		return cached.settings;
	}

	/** @type {Object} */
	let result;

	try {
		result = await graphql( token, `query DdtSecurityZoneSettings {
			viewer { zones(filter: { zoneTag: ${ quote( zone ) } }) { settings {
				${ Object.values( DATASETS ).map( ( /** @type {String} */ name ) => `${ name } { enabled maxDuration notOlderThan maxPageSize availableFields }` ).join( '\n' ) }
			} } }
		}` );
	} catch ( error ) {
		if ( error instanceof SectionError && error.code === ERRORS.GRAPHQL ) { // bez dat = zóna, ke které token nemá přístup
			throw new SectionError( ERRORS.ZONE_ACCESS, error.message );
		}
		throw error;
	}

	/** @type {Object|undefined} */
	const settings = result.data?.viewer?.zones?.[ 0 ]?.settings;

	if ( !settings ) {
		throw new SectionError( ERRORS.ZONE_ACCESS, shortText( result.errors[ 0 ]?.message || 'Token nemá přístup k údajům zóny (oprávnění Zone → Analytics → Read pro tuto zónu).' ) );
	}
	settingsCache.set( zone, { expires: time + SETTINGS_CACHE_SECONDS, settings } );
	return settings;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Dotazy jedné zóny

/**
* Části dotazu na vlastnosti požadavků (aliasy = klíče DIMENSIONS, které tarif dovolí, a totals = všechny požadavky po dnech).
*
* @returns {Object} { parts: { alias: část dotazu }, dimensions: { klíč: Boolean (dovolené) } }
*/
export const breakdownParts = function ( /** @type {Object} */ limits, /** @type {Object} */ window, /** @type {Number} */ time )
{

	/** @type {String} */
	const filter = `datetime_geq: ${ quote( isoTime( window.start ) ) }, datetime_leq: ${ quote( isoTime( time ) ) }`;

	/** @type {Number} */
	const pageSize = Math.max( 1, numberOf( limits?.maxPageSize ) || GROUPS_LIMIT );

	/** @type {Object<String, String>} */
	const parts = {
		totals: `${ DATASETS.HTTP }(limit: ${ window.days + 2 }, filter: { ${ filter } }, orderBy: [${ DATE_FIELD }_ASC]) { count avg { sampleInterval } dimensions { ${ DATE_FIELD } } }`,
	};

	/** @type {Object<String, Boolean>} */
	const dimensions = {};

	for ( const [ key, field ] of Object.entries( DIMENSIONS ) ) {
		dimensions[ key ] = hasField( limits, field );
		if ( dimensions[ key ] ) {
			parts[ key ] = `${ DATASETS.HTTP }(limit: ${ Math.min( GROUPS_LIMIT, pageSize ) }, filter: { ${ filter } }, orderBy: [count_DESC]) { count dimensions { ${ DATE_FIELD } ${ field } } }`;
		}
	}
	return { parts, dimensions };
};

/** @returns {String} celý dotaz GraphQL na zónu ze slovníku alias → část */
const zoneQuery = function ( /** @type {String} */ name, /** @type {String} */ zone, /** @type {Object<String, String>} */ parts )
{
	return `query ${ name } {
		viewer { zones(filter: { zoneTag: ${ quote( zone ) } }) {
			${ Object.entries( parts ).map( ( [ alias, part ] ) => `${ alias }: ${ part }` ).join( '\n' ) }
		} }
	}`;
};

/**
* Dotaz na zónu z částí (alias → část). Když celý dotaz selže (pole, které schéma nezná, se pozná až při ověření dotazu
* a shodí všechny části), zkusí každou část zvlášť – chyba pak zůstane jen u ní (errors s path [alias]).
*
* @returns {Promise<Object>} { data, errors } jako graphql()
*/
export const queryZoneParts = async function ( /** @type {String} */ token, /** @type {String} */ name, /** @type {String} */ zone, /** @type {Object<String, String>} */ parts )
{
	try {
		return await graphql( token, zoneQuery( name, zone, parts ) );
	} catch ( error ) {
		if ( !( error instanceof SectionError ) || error.code !== ERRORS.GRAPHQL || Object.keys( parts ).length < 2 ) {
			throw error;
		}
	}

	/** @type {Object} */
	const node = {};

	/** @type {Object[]} */
	const errors = [];

	await Promise.all( Object.entries( parts ).map( async ( [ alias, part ] ) => {
		try {
			const result = await graphql( token, zoneQuery( name, zone, { [ alias ]: part } ) );
			const rows = result.data?.viewer?.zones?.[ 0 ]?.[ alias ];
			if ( Array.isArray( rows ) ) {
				node[ alias ] = rows;
			}
			errors.push( ...result.errors.map( ( /** @type {Object} */ item ) => ( { ...item, path: Array.isArray( item?.path ) ? item.path : [ alias ] } ) ) );
		} catch ( error ) {
			errors.push( { message: shortText( error?.message ?? error ), path: [ alias ] } );
		}
	} ) );
	return { data: { viewer: { zones: [ node ] } }, errors };
};

/** @returns {String[]} pole dotazu na IP adresy, která tarif dovolí (bez clientIP prázdné) */
export const ipFieldsOf = function ( /** @type {Object} */ limits )
{
	return hasField( limits, IP_FIELDS.IP ) ? Object.values( IP_FIELDS ).filter( ( field ) => hasField( limits, field ) ) : [];
};

/** @returns {String[]} pole události, která tarif dovolí (povinná vždy) */
export const eventFieldsOf = function ( /** @type {Object} */ limits )
{
	return EVENT_FIELDS.filter( ( field ) => EVENT_REQUIRED_FIELDS.includes( field ) || hasField( limits, field ) );
};

/** @returns {Object} rozsah událostí: od začátku dnů (nebo kolik dovolí tarif událostí) do teď */
export const eventsWindow = function ( /** @type {Object} */ limits, /** @type {Object} */ window, /** @type {Number} */ time )
{
	return {
		since: isoTime( Math.max( window.start, time - reachOf( limits, time - window.start ) ) ),
		until: isoTime( time ),
		limit: Math.max( 1, Math.min( EVENTS_LIMIT, numberOf( limits?.maxPageSize ) || EVENTS_LIMIT ) ),
	};
};

/**
* Události jedné zóny. Když dotaz se všemi dovolenými poli selže (pole, které schéma nezná, chyba oprávnění k poli),
* zkusí se jednou jen s povinnými poli – missingFields pak řekne, co chybí.
*
* @returns {Promise<Object>} { window, fields, missingFields, result }
*/
const readEvents = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {Object} */ limits, /** @type {Object} */ window, /** @type {Number} */ time )
{
	if ( limits?.enabled !== true ) {
		throw new SectionError( ERRORS.DISABLED, `Datová sada ${ DATASETS.EVENTS } není v této zóně dostupná.` );
	}

	/** @type {Object} */
	const events = eventsWindow( limits, window, time );

	/** @type {Function} */
	const query = ( /** @type {String[]} */ fields ) => graphql( token, zoneQuery( 'DdtSecurityEvents', zone, {
		events: `${ DATASETS.EVENTS }(limit: ${ events.limit }, filter: { datetime_geq: ${ quote( events.since ) }, datetime_leq: ${ quote( events.until ) } }, orderBy: [datetime_DESC]) { ${ fields.join( ' ' ) } }`,
	} ) );

	/** @type {String[]} */
	let fields = eventFieldsOf( limits );

	/** @type {Object} */
	let result;

	try {
		result = await query( fields );
	} catch ( error ) {
		if ( !( error instanceof SectionError ) || error.code !== ERRORS.GRAPHQL || fields.length === EVENT_REQUIRED_FIELDS.length ) {
			throw error;
		}
		fields = [ ...EVENT_REQUIRED_FIELDS ];
		result = await query( fields );
	}
	return { window: events, fields, missingFields: EVENT_FIELDS.filter( ( field ) => !fields.includes( field ) ), result };
};

/**
* [2026-12-18] Cesta stránky pro součet a porovnání s adresou příspěvku ve WordPressu (\FUNCTIONS\ANALYTICS\pagePath()
* dělá totéž): dekódovaná (%C4%8D → č), index.html na konci pryč, stránka-složka se lomítkem na konci. Soubor (přípona
* jiná než .html) není stránka → null, [2026-12-31] stejně tak tajný odkaz na přijatý soubor (/R2/… – nemá skončit v databázi
* WordPressu, ani když soubor nemá příponu).
*
* @returns {String|null}
*/
export const normalizePagePath = function ( /** @type {*} */ value )
{

	/** @type {String} */
	let path = stringOf( value );

	if ( !path.startsWith( '/' ) || isLinkPath( path ) ) {
		return null;
	}
	try {
		path = decodeURIComponent( path );
	} catch {
		// neplatné kódování – cesta, jak přišla
	}
	if ( path.endsWith( '/index.html' ) ) {
		path = path.slice( 0, -'index.html'.length );
	}

	/** @type {String} poslední část cesty */
	const last = path.slice( path.lastIndexOf( '/' ) + 1 );

	if ( last === '' || /\.html?$/i.test( last ) ) {
		return path;
	}
	return /\.[^.]+$/.test( last ) ? null : path + '/';
};

/**
* [2026-12-18] Filtry dotazu na zobrazení stránek podle toho, co tarif dovolí (availableFields; bez seznamu se zkusí všechny).
*
* @returns {Object} { conditions: části filtru GraphQL, filters: { status, html, eyeball, ownHosts, noVerifiedBots } }
*/
export const pageFilters = function ( /** @type {Object} */ limits, /** @type {String[]} */ domains = [] )
{

	/** @type {String[]} */
	const hosts = [ ...new Set( domains.map( normalizeHost ).filter( Boolean ) ) ];

	/** @type {Object<String, Boolean>} */
	const filters = {
		status: hasField( limits, PAGE_FIELDS.STATUS ),
		html: hasField( limits, PAGE_FIELDS.CONTENT_TYPE ),
		eyeball: hasField( limits, PAGE_FIELDS.SOURCE ),
		ownHosts: hasField( limits, PAGE_FIELDS.HOST ) && hosts.length > 0,
		noVerifiedBots: hasField( limits, PAGE_FIELDS.BOT ),
	};

	/** @type {String[]} */
	const conditions = [];

	if ( filters.status ) {
		conditions.push( `${ PAGE_FIELDS.STATUS }: 200` );
	}
	if ( filters.html ) {
		conditions.push( `${ PAGE_FIELDS.CONTENT_TYPE }: "html"` );
	}
	if ( filters.eyeball ) {
		conditions.push( `${ PAGE_FIELDS.SOURCE }: "eyeball"` );
	}
	if ( filters.ownHosts ) {
		conditions.push( `${ PAGE_FIELDS.HOST }_in: ${ JSON.stringify( hosts ) }` );
	}
	if ( filters.noVerifiedBots ) {
		conditions.push( `${ PAGE_FIELDS.BOT }: ""` ); // ověřený robot má kategorii, návštěvník prázdnou
	}
	return { conditions, filters };
};

/**
* [2026-12-18] Zobrazení stránek jedné zóny za celý rozsah (bez dnů – jeden součet na cestu). Když dotaz s filtry selže
* (filtr, který schéma nezná nebo nedovolí), zkusí se jednou bez nich – filters pak řekne, že žádný neplatil.
*
* @returns {Promise<Object>} { filters, limit, result }
*/
const readPages = async function ( /** @type {String} */ token, /** @type {Object} */ zone, /** @type {Object} */ limits, /** @type {Object} */ window, /** @type {Number} */ time )
{
	if ( !hasField( limits, PAGE_FIELDS.PATH ) ) {
		throw new SectionError( ERRORS.FIELDS, `Tarif zóny nedovolí pole ${ PAGE_FIELDS.PATH } (cesta stránky) v datové sadě ${ DATASETS.HTTP }.` );
	}

	/** @type {Number} */
	const limit = Math.max( 1, Math.min( PAGE_GROUPS_LIMIT, numberOf( limits?.maxPageSize ) || PAGE_GROUPS_LIMIT ) );

	/** @type {String} */
	const range = `datetime_geq: ${ quote( isoTime( window.start ) ) }, datetime_leq: ${ quote( isoTime( time ) ) }`;

	/** @type {Function} */
	const query = ( /** @type {String[]} */ conditions ) => graphql( token, zoneQuery( 'DdtSecurityPages', zone.id, {
		pages: `${ DATASETS.HTTP }(limit: ${ limit }, filter: { ${ [ range, ...conditions ].join( ', ' ) } }, orderBy: [count_DESC]) { count avg { sampleInterval } dimensions { ${ PAGE_FIELDS.PATH } } }`,
	} ) );

	let { conditions, filters } = pageFilters( limits, Array.isArray( zone.domains ) ? zone.domains : [] );

	/** @type {Object} */
	let result;

	try {
		result = await query( conditions );
	} catch ( error ) {
		if ( !( error instanceof SectionError ) || error.code !== ERRORS.GRAPHQL || !conditions.length ) {
			throw error;
		}
		conditions = [];
		filters = Object.fromEntries( Object.keys( filters ).map( ( key ) => [ key, false ] ) );
		result = await query( conditions );
	}
	return { filters, limit, result };
};

/**
* Vlastnosti požadavků, IP adresy, události a [2026-12-18] zobrazení stránek jedné zóny – samostatné dotazy (chyba jednoho
* nezastaví ostatní, každý zůstane pod limitem polí na dotaz).
*
* @returns {Promise<Object>} { window, breakdowns: { dimensions, result } | { error }, ips: { fields, result } | { error }, events: … | { error }, pages: { filters, limit, result } | { error } }
*/
export const readZoneSecurity = async function ( /** @type {String} */ token, /** @type {Object} */ zone, /** @type {Number} */ time = now(), /** @type {Number} */ days = SECURITY_DAYS )
{

	/** @type {Object} */
	const settings = await getZoneSettings( token, zone.id, time );

	/** @type {Object|undefined} */
	const http = settings[ DATASETS.HTTP ];

	/** @type {Object} */
	const window = dayWindow( http?.enabled === true ? http : settings[ DATASETS.EVENTS ], time, days );

	/** @type {Function} */
	const httpPart = async ( /** @type {Function} */ read ) => {
		if ( http?.enabled !== true ) {
			throw new SectionError( ERRORS.DISABLED, `Datová sada ${ DATASETS.HTTP } není v této zóně dostupná.` );
		}
		if ( !hasField( http, DATE_FIELD ) ) {
			throw new SectionError( ERRORS.FIELDS, `Tarif zóny nedovolí pole ${ DATE_FIELD } v datové sadě ${ DATASETS.HTTP }.` );
		}
		return read();
	};

	const [ breakdowns, ips, events, pages ] = await Promise.all( [
		section( () => httpPart( async () => {
			const { parts, dimensions } = breakdownParts( http, window, time );
			return { dimensions, result: await queryZoneParts( token, 'DdtSecurityBreakdowns', zone.id, parts ) };
		} ) ),
		section( () => httpPart( async () => {
			let fields = ipFieldsOf( http );
			if ( !fields.length ) {
				throw new SectionError( ERRORS.FIELDS, `Tarif zóny nedovolí pole ${ IP_FIELDS.IP } v datové sadě ${ DATASETS.HTTP }.` );
			}
			const pageSize = Math.max( 1, numberOf( http.maxPageSize ) || IP_GROUPS_LIMIT );
			const filter = `datetime_geq: ${ quote( isoTime( window.start ) ) }, datetime_leq: ${ quote( isoTime( time ) ) }`;
			const query = () => graphql( token, zoneQuery( 'DdtSecurityIps', zone.id, {
				ips: `${ DATASETS.HTTP }(limit: ${ Math.min( IP_GROUPS_LIMIT, pageSize ) }, filter: { ${ filter } }, orderBy: [count_DESC]) { count dimensions { ${ DATE_FIELD } ${ fields.join( ' ' ) } } }`,
			} ) );
			let result;
			try {
				result = await query();
			} catch ( error ) { // země a síť jsou navíc – bez nich zkusit jen IP adresy
				if ( !( error instanceof SectionError ) || error.code !== ERRORS.GRAPHQL || fields.length === 1 ) {
					throw error;
				}
				fields = [ IP_FIELDS.IP ];
				result = await query();
			}
			return { fields, result };
		} ) ),
		section( () => readEvents( token, zone.id, settings[ DATASETS.EVENTS ], window, time ) ),
		section( () => httpPart( () => readPages( token, zone, http, window, time ) ) ), // [2026-12-18]
	] );

	return { window, breakdowns, ips, events, pages };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odpovědi zón → části odpovědi (součet zón; vyčleněné kvůli testům)

/** @returns {Object[]|Object} řádky aliasu, nebo { error } (chyba jen této části dotazu) */
export const aliasRows = function ( /** @type {Object} */ result, /** @type {String} */ alias )
{

	/** @type {Object|null} */
	const data = result?.data?.viewer?.zones?.[ 0 ] ?? null;

	/** @type {Object[]} */
	const errors = Array.isArray( result?.errors ) ? result.errors : [];

	/** @type {Object|null} */
	const error = errors.find( ( /** @type {Object} */ item ) => Array.isArray( item?.path ) && item.path.includes( alias ) ) ?? ( !data && errors.length ? errors[ 0 ] : null );

	if ( error || !Array.isArray( data?.[ alias ] ) ) {
		return { error: { code: ERRORS.GRAPHQL, message: shortText( error?.message || 'GraphQL API nevrátilo data.' ) } };
	}
	return data[ alias ];
};

/** @returns {Object[]} nejčastější položky mapy hodnota → položka, seřazené podle count (při shodě podle hodnoty) */
const topOf = function ( /** @type {Map<String, Object>} */ map, /** @type {Number} */ limit, /** @type {String} */ key = 'value' )
{
	return [ ...map.values() ].sort( ( a, b ) => b.count - a.count || String( a[ key ] ).localeCompare( String( b[ key ] ) ) ).slice( 0, limit );
};

/** @returns {Object} { parts: části zón bez chyby, failed, error } – error jen když se nepovedla žádná zóna */
const okParts = function ( /** @type {Object[]} */ zones, /** @type {String} */ part )
{

	/** @type {Object[]} */
	const items = zones.map( ( zone ) => zone.report?.error ? zone.report : zone.report?.[ part ] ?? { error: { code: ERRORS.SERVER_ERROR, message: 'Chybí část odpovědi.' } } );

	/** @type {Object[]} */
	const ok = items.filter( ( item ) => !item.error );

	return ok.length ? { parts: ok, failed: items.length - ok.length } : { error: items[ 0 ]?.error ?? { code: ERRORS.NO_ZONE, message: 'Žádná zóna.' } };
};

/**
* Vlastnosti požadavků po dnech (součet zón). Den bez požadavků má nuly a prázdné seznamy. Vlastnost, kterou tarif
* nedovolí nebo jejíž část dotazu selhala ve všech zónách, ve dnech chybí a v dimensions má available: false / error.
*
* @returns {Object} { days, dimensions, sampled, failedZones } nebo { error }
*/
export const shapeBreakdowns = function ( /** @type {Object[]} */ zones, /** @type {Object} */ window )
{
	const { parts, failed, error } = okParts( zones, 'breakdowns' );

	if ( error ) {
		return { error };
	}

	/** @type {Object<String, Object>} */
	const dimensions = {};

	/** @type {Map<String, Object>} den → { date, requests, klíč: Map } */
	const days = new Map( datesOf( window ).map( ( date ) => [ date, { date, requests: 0, values: {} } ] ) );

	/** @type {Boolean} */
	let sampled = false;

	/** @type {Object[]|Object} */
	const totals = parts.map( ( part ) => aliasRows( part.result, 'totals' ) );

	/** @type {Boolean} */
	const totalsOk = totals.some( ( rows ) => !rows.error );

	for ( const rows of totals ) {
		for ( const row of rows.error ? [] : rows ) {
			const day = days.get( stringOf( row?.dimensions?.[ DATE_FIELD ] ) );
			if ( day ) {
				day.requests += numberOf( row?.count );
				sampled ||= numberOf( row?.avg?.sampleInterval ) > 1;
			}
		}
	}
	for ( const [ key, field ] of Object.entries( DIMENSIONS ) ) {
		if ( !parts.some( ( part ) => part.dimensions?.[ key ] ) ) {
			dimensions[ key ] = { field, available: false };
			continue;
		}

		/** @type {Object|null} */
		let firstError = null;

		/** @type {Boolean} */
		let anyOk = false;

		for ( const part of parts.filter( ( item ) => item.dimensions?.[ key ] ) ) {
			const rows = aliasRows( part.result, key );
			if ( rows.error ) {
				firstError ??= rows.error;
				continue;
			}
			anyOk = true;
			for ( const row of rows ) {
				const day = days.get( stringOf( row?.dimensions?.[ DATE_FIELD ] ) );
				if ( !day ) {
					continue;
				}
				const value = shortText( row?.dimensions?.[ field ] ) || '?';
				day.values[ key ] ??= new Map();
				const item = day.values[ key ].get( value ) ?? { value, count: 0 };
				item.count += numberOf( row?.count );
				day.values[ key ].set( value, item );
			}
		}
		dimensions[ key ] = anyOk ? { field, available: true } : { field, available: true, error: firstError };
	}
	if ( !totalsOk && !Object.values( dimensions ).some( ( item ) => item.available && !item.error ) ) {
		return { error: totals.find( ( rows ) => rows.error )?.error ?? { code: ERRORS.GRAPHQL, message: 'GraphQL API nevrátilo data.' } };
	}
	return {
		days: [ ...days.values() ].reverse().map( ( day ) => {
			const item = { date: day.date };
			if ( totalsOk ) {
				item.requests = day.requests;
			}
			for ( const [ key, info ] of Object.entries( dimensions ) ) {
				if ( info.available && !info.error ) {
					item[ key ] = topOf( day.values[ key ] ?? new Map(), ITEMS_PER_DAY );
				}
			}
			return item;
		} ),
		dimensions,
		requestsError: totalsOk ? null : totals.find( ( rows ) => rows.error )?.error ?? null,
		sampled,
		failedZones: failed,
	};
};

/**
* Nejčastější IP adresy po dnech (součet zón) – osobní údaje, WordPress je neukládá.
*
* @returns {Object} { days: [{ date, items }], fields, failedZones } nebo { error }
*/
export const shapeIps = function ( /** @type {Object[]} */ zones, /** @type {Object} */ window )
{
	const { parts, failed, error } = okParts( zones, 'ips' );

	if ( error ) {
		return { error };
	}

	/** @type {Map<String, Map<String, Object>>} */
	const days = new Map( datesOf( window ).map( ( date ) => [ date, new Map() ] ) );

	/** @type {Object|null} */
	let firstError = null;

	/** @type {Boolean} */
	let anyOk = false;

	for ( const part of parts ) {
		const rows = aliasRows( part.result, 'ips' );
		if ( rows.error ) {
			firstError ??= rows.error;
			continue;
		}
		anyOk = true;
		for ( const row of rows ) {
			const day = days.get( stringOf( row?.dimensions?.[ DATE_FIELD ] ) );
			const ip = shortText( row?.dimensions?.[ IP_FIELDS.IP ] );
			if ( !day || ip === '' ) {
				continue;
			}
			const item = day.get( ip ) ?? {
				ip,
				count: 0,
				country: shortText( row?.dimensions?.[ IP_FIELDS.COUNTRY ] ) || null,
				asn: numberOf( row?.dimensions?.[ IP_FIELDS.ASN ] ) || null,
				asnName: shortText( row?.dimensions?.[ IP_FIELDS.ASN_NAME ] ) || null,
			};
			item.count += numberOf( row?.count );
			day.set( ip, item );
		}
	}
	if ( !anyOk ) {
		return { error: firstError };
	}
	return {
		days: [ ...days.entries() ].reverse().map( ( [ date, items ] ) => ( { date, items: topOf( items, IPS_PER_DAY, 'ip' ) } ) ),
		fields: parts[ 0 ].fields,
		failedZones: failed,
	};
};

/** @returns {Object} událost z řádku firewallEventsAdaptive: jen vyplněná pole, text zkrácený, kind podle akce */
export const eventOf = function ( /** @type {Object} */ row, /** @type {String[]} */ fields )
{

	/** @type {Object} */
	const event = { kind: actionKind( row?.action ) };

	for ( const field of fields ) {
		const value = row?.[ field ];
		if ( value === null || value === undefined || value === '' ) {
			continue;
		}
		event[ field ] = EVENT_NUMBER_FIELDS.includes( field ) ? numberOf( value ) : shortText( value );
	}
	return event;
};

/**
* Bezpečnostní události (všech zón, od nejnovější) – osobní údaje, WordPress je neukládá.
*
* @returns {Object} { since, until, limit, truncated, completeSince, sampled, fields, missingFields, items, failedZones } nebo { error }
*/
export const shapeEvents = function ( /** @type {Object[]} */ zones )
{
	const { parts, failed, error } = okParts( zones, 'events' );

	if ( error ) {
		return { error };
	}

	/** @type {String} nejpozdější začátek rozsahu (zóny s různým tarifem) */
	const since = parts.map( ( part ) => part.window.since ).sort().at( -1 );

	/** @type {String} */
	let completeSince = since;

	/** @type {Boolean} */
	let truncated = false;

	/** @type {Object[]} */
	const items = [];

	/** @type {Object|null} */
	let firstError = null;

	for ( const part of parts ) {
		const rows = aliasRows( part.result, 'events' );
		if ( rows.error ) {
			firstError ??= rows.error;
			continue;
		}
		if ( rows.length >= part.window.limit ) {
			truncated = true;
			const oldest = rows.map( ( row ) => stringOf( row?.datetime ) ).filter( Boolean ).sort()[ 0 ] ?? since;
			completeSince = oldest > completeSince ? oldest : completeSince;
		}
		items.push( ...rows.filter( ( row ) => stringOf( row?.datetime ) >= since ).map( ( row ) => eventOf( row, part.fields ) ) );
	}
	if ( firstError && !items.length && parts.every( ( part ) => aliasRows( part.result, 'events' ).error ) ) {
		return { error: firstError };
	}
	items.sort( ( a, b ) => String( b.datetime ?? '' ).localeCompare( String( a.datetime ?? '' ) ) );

	/** @type {String[]} pole, která vrátily všechny zóny */
	const fields = EVENT_FIELDS.filter( ( field ) => parts.every( ( part ) => part.fields.includes( field ) ) );

	return {
		since,
		until: parts[ 0 ].window.until,
		limit: Math.min( ...parts.map( ( part ) => part.window.limit ) ),
		truncated,
		completeSince,
		sampled: items.some( ( item ) => numberOf( item.sampleInterval ) > 1 ),
		fields,
		missingFields: EVENT_FIELDS.filter( ( field ) => !fields.includes( field ) ),
		items: items.slice( 0, EVENTS_LIMIT ),
		failedZones: failed,
	};
};

/**
* [2026-12-18] Zobrazení stránek podle cesty (součet zón) – nejčtenějších PAGES_LIMIT, soubory vynechané. Filtr platí, jen
* když platil ve všech zónách. truncated: některá cesta chybí (víc stránek, nebo dotaz narazil na limit skupin) – chybějící
* má nejvýš minViews zobrazení.
*
* @returns {Object} { filters, items, truncated, minViews, sampled, failedZones } nebo { error }
*/
export const shapePages = function ( /** @type {Object[]} */ zones )
{
	const { parts, failed, error } = okParts( zones, 'pages' );

	if ( error ) {
		return { error };
	}

	/** @type {Map<String, Object>} cesta → { path, views } */
	const pages = new Map();

	/** @type {Object|null} */
	let firstError = null;

	/** @type {Object[]} části, jejichž dotaz vrátil data */
	const answered = [];

	/** @type {Boolean} */
	let truncated = false;

	/** @type {Boolean} */
	let sampled = false;

	for ( const part of parts ) {
		const rows = aliasRows( part.result, 'pages' );
		if ( rows.error ) {
			firstError ??= rows.error;
			continue;
		}
		answered.push( part );
		truncated ||= rows.length >= part.limit;
		for ( const row of rows ) {
			const path = normalizePagePath( row?.dimensions?.[ PAGE_FIELDS.PATH ] );
			if ( path === null ) {
				continue;
			}
			const item = pages.get( path ) ?? { path, views: 0 };
			item.views += numberOf( row?.count );
			sampled ||= numberOf( row?.avg?.sampleInterval ) > 1;
			pages.set( path, item );
		}
	}
	if ( !answered.length ) {
		return { error: firstError };
	}

	/** @type {Object[]} */
	const sorted = [ ...pages.values() ].sort( ( a, b ) => b.views - a.views || a.path.localeCompare( b.path ) );

	/** @type {Object[]} */
	const items = sorted.slice( 0, PAGES_LIMIT );

	truncated ||= sorted.length > items.length;
	return {
		filters: Object.fromEntries( Object.keys( answered[ 0 ].filters ).map( ( key ) => [ key, answered.every( ( part ) => part.filters[ key ] === true ) ] ) ),
		items,
		truncated,
		minViews: truncated ? items.at( -1 )?.views ?? 0 : null,
		sampled,
		failedZones: failed + parts.length - answered.length,
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odpověď

/** @type {Map<String, Object>} účet, projekt a dny → { expires, cachedAt, cloudflare, personal } */
const reportCache = new Map();

/**
* Celá odpověď pro stránku Analytická data (části „Provoz podle zdroje“ a „Bezpečnostní události“).
*
* @returns {Promise<Object>}
*/
export const buildSecurityReport = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time = now(), /** @type {URL|undefined} */ url = undefined )
{

	/** @type {Number} */
	const days = daysFrom( url );

	/** @type {String} */
	const token = String( env.DASHBOARD_API_TOKEN ?? '' ).trim();

	/** @type {Object} */
	const report = {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		target: { account: claims.account, project: claims.project },
		settings: { apiToken: token !== '' },
	};

	if ( token === '' ) {
		report.cloudflare = { error: { code: ERRORS.TOKEN_MISSING, message: 'Chybí tajná proměnná DASHBOARD_API_TOKEN (API token jen pro čtení).' } };
		return report;
	}
	if ( claims.account === '' || claims.project === '' ) {
		report.cloudflare = { error: { code: ERRORS.NOT_CONFIGURED, message: 'WordPress nemá vyplněné ID účtu Cloudflare nebo název projektu Pages – zónu API hledá podle vlastních domén projektu.' } };
		return report;
	}

	/** @type {String} */
	const cacheKey = claims.account + '\n' + claims.project + '\n' + days;

	/** @type {Object|undefined} */
	const cached = reportCache.get( cacheKey );

	if ( cached && cached.expires > time ) {
		report.cloudflare = { ...cached.cloudflare, cachedAt: cached.cachedAt };
		report.personal = cached.personal;
		return report;
	}

	/** @type {Object} */
	const found = await section( async () => zonesFromDomains( await cloudflareApi( token, `/accounts/${ claims.account }/pages/projects/${ claims.project }/domains` ) ) );

	if ( found.error ) {
		report.cloudflare = { error: found.error };
		return report;
	}
	if ( !found.zones.length ) {
		report.cloudflare = { error: { code: ERRORS.NO_ZONE, message: 'Projekt nemá vlastní doménu v zóně Cloudflare.', domains: found.external } };
		return report;
	}

	/** @type {Object[]} */
	const zones = await Promise.all( found.zones.map( async ( zone ) => {
		const [ details, zoneReport ] = await Promise.all( [
			section( async () => zoneSummary( await cloudflareApi( token, `/zones/${ zone.id }` ) ) ),
			section( () => readZoneSecurity( token, zone, time, days ) ),
		] );
		return { ...zone, details, report: zoneReport };
	} ) );

	/** @type {Object} rozsah první zóny, která odpověděla (zóny jednoho účtu mívají stejný tarif) */
	const window = zones.find( ( zone ) => !zone.report.error )?.report.window ?? dayWindow( undefined, time, days );

	/** @type {Object} */
	const cloudflare = {
		zones: {
			items: zones.map( ( zone ) => ( {
				id: zone.id,
				domains: zone.domains,
				...( zone.details.error ? { name: null, status: null, paused: false, plan: null, detailsError: zone.details.error } : zone.details ),
				error: zone.report.error ?? null,
			} ) ),
			external: found.external,
			skipped: found.skipped,
		},
		window: { since: window.since, until: window.until, days: window.days },
		breakdowns: shapeBreakdowns( zones, window ),
		pages: shapePages( zones ), // [2026-12-18]
	};

	/** @type {Object} */
	const personal = {
		ips: shapeIps( zones, window ),
		events: shapeEvents( zones ),
	};

	reportCache.set( cacheKey, { expires: time + CACHE_SECONDS, cachedAt: isoTime( time ), cloudflare, personal } );
	report.cloudflare = cloudflare;
	report.personal = personal;
	return report;
};

/** Vyprázdní paměť instance (testy). */
export const clearSecurityCaches = function ()
{
	reportCache.clear();
	settingsCache.clear();
};

/**
* Pages Function pro /api/dashboard/security (functions/api/dashboard/security.js).
*/
export const handleSecurityRequest = function ( /** @type {EventContext} */ context )
{
	return handleRequest( context, buildSecurityReport );
};
