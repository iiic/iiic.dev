/**
* [2026-11-27] Testy API pro nástroj „Nastavení Cloudflare“ ve WordPressu (functions/_lib/zone-settings.js, trasa GET a POST
* /api/zone-settings): CORS, token se scope pro nastavení zóny (token nástěnky neplatí), stav voleb ve zónách vlastních
* domén, změna jen podle údaje change v tokenu a jen povolených voleb a hodnot, zóna mimo projekt, pravidla WAF proti
* pingbackům (založení, zapnutí, vypnutí bez přepsání upraveného výrazu), bot management bez ztráty ostatních polí, vyčištění
* cache a chyby API. REST API Cloudflare je podvržené přes fetch.
* [2026-12-04] + rate limiting API webu (hodnota volby, limity tarifu, založení / úprava / vypnutí pravidla, nahrazení
* cizího pravidla) a přesměrování .pages.dev (Bulk Redirects účtu: seznam, položka, čekání na zápis, pravidlo, cíl jen
* vlastní doména projektu, cesty API pro nástroje WordPressu podle functions/api/).
* [2026-12-08] + bezpečnostní hlavičky: HSTS (volba security_header, hodnota volby = hlavička, nosniff zůstane), pravidla
* Transform Rules pro frame-ancestors (add vedle CSP webu) a Permissions-Policy (hodnoty, založení, úprava, vypnutí,
* pravidlo upravené v Cloudflare, cizí pravidlo se stejnou hlavičkou).
* [2026-12-09] + e-mail na doméně (Email Routing): hodnoty voleb, stav (nastavení, vlastní adresy po stránkách, catch-all,
* cílové adresy účtu, záznamy DNS), zapnutí a vypnutí, subaddressing, catch-all, vlastní adresy (doména zóny, duplicita,
* úpravy, smazání), cílové adresy, chyba neověřené adresy, aktivita přes GraphQL (GET ?activity=).
* [2026-12-18] + bezpečnostní přehled (Security Insights): hodnoty skenu, odkaz „jak opravit“ jen na Cloudflare, tvar
* a řazení skenů a nálezů, GET ?insights= (jen zóna projektu, chyba oprávnění jedné části), spuštění skenu (celá zóna,
* jeden typ, vyčerpaná kvóta).
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test zone-settings.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { ERRORS, TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import {
	ADMIN_API_PATHS,
	API_TOKEN_SECRET,
	EMAIL_ACTIVITY_LIMIT,
	EMAIL_MAX_PAGES,
	EMAIL_PER_PAGE,
	EMAIL_RULE_PREFIX,
	CUSTOM_RULES,
	CUSTOM_RULES_PHASE,
	HEADER_CUSTOM,
	HEADER_RULE_EXPRESSION,
	HEADER_RULES,
	HEADER_VALUE_MAX_LENGTH,
	HEADERS_PHASE,
	HSTS_MAX_AGES,
	HSTS_PRELOAD_MIN_AGE,
	HSTS_SETTING,
	KINDS,
	OFF,
	ON,
	OPERATION_POLL,
	PAGES_REDIRECT,
	RATE_LIMIT_CUSTOM,
	RATE_LIMIT_PHASE,
	RATE_LIMIT_PLANS,
	RATE_LIMIT_RULE,
	REDIRECT_PHASE,
	SECURITY_INSIGHTS_LIMIT,
	SECURITY_ISSUE_TYPES,
	SECURITY_SCAN_FULL,
	SECURITY_SCAN_QUOTA,
	SETTINGS,
	TOKEN_SCOPE,
	ZONE_ERRORS,
	buildZoneSettingsReport,
	catchAllValueOf,
	changeOf,
	emailActivityQuery,
	emailRuleOf,
	handleZoneSettingsRequest,
	headerRule,
	headerStateOf,
	hstsValue,
	hstsValueOf,
	isAllowedChange,
	parseFrameAncestors,
	parseHsts,
	parsePermissionsPolicy,
	parseEmailValue,
	parseRateLimit,
	rateLimitConfigOf,
	rateLimitExpression,
	rateLimitLimits,
	rateLimitRule,
	rateLimitValue,
	redirectExpression,
	redirectItem,
	redirectMissingPaths,
	redirectListName,
	redirectRule,
	resolveLinkOf,
	securityInsightsOf,
	securityScansOf,
	shapeValues,
	siteOf,
} from '../functions/_lib/zone-settings.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const ORIGIN = 'https://projekt.pages.dev';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const PROJECT = 'projekt';
const ZONE = 'a'.repeat( 32 );
const OTHER_ZONE = 'b'.repeat( 32 );
const RULESET = 'c'.repeat( 32 );
const API = 'https://api.cloudflare.com/client/v4';
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;

afterEach( () => {
	globalThis.fetch = originalFetch;
} );

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );

const sign = async ( claims ) => {
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( claims );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
};

const claimsOf = ( extra = {} ) => {
	const time = Math.floor( Date.now() / 1000 );
	return { iss: 'http://localhost', aud: ORIGIN, scope: TOKEN_SCOPE, sub: '1', iat: time, exp: time + 120, account: ACCOUNT, project: PROJECT, database: '', ...extra };
};

const call = async ( method, claims = null, env = {}, query = '' ) => handleZoneSettingsRequest( {
	request: new Request( ORIGIN + '/api/zone-settings' + query, { method, headers: claims ? { Authorization: 'Bearer ' + await sign( claims ) } : {} } ),
	env: { WORDPRESS_PUBLIC_KEY: publicKey, [ API_TOKEN_SECRET ]: 'tajny-token', ...env },
} );

const ok = ( result ) => new Response( JSON.stringify( { success: true, errors: [], result } ), { headers: { 'Content-Type': 'application/json' } } );
const failure = ( status, message, code = 10000 ) => new Response( JSON.stringify( { success: false, errors: [ { code, message } ], result: null } ), { status } );

/**
* Podvržené API Cloudflare: routes = { 'METODA /cesta': ( body, url ) => Response }. Volání se zapisují do calls.
*/
const mockApi = ( routes ) => {
	const calls = [];
	globalThis.fetch = async ( input, init = {} ) => {
		const url = new URL( typeof input === 'string' ? input : input.url );
		assert.ok( url.href.startsWith( API ), 'jen API Cloudflare: ' + url.href );
		assert.equal( new Headers( init.headers ).get( 'Authorization' ), 'Bearer tajny-token' );
		const method = init.method ?? 'GET';
		const key = method + ' ' + url.pathname.slice( '/client/v4'.length );
		const body = init.body ? JSON.parse( init.body ) : null;
		calls.push( { key, body } );
		const route = routes[ key ];
		assert.ok( route, 'nečekané volání API: ' + key );
		return route( body, url );
	};
	return calls;
};

const domains = () => ok( [ { name: 'example.cz', zone_tag: ZONE }, { name: 'web.jinde.cz', zone_tag: '' } ] );
const DOMAINS_ROUTE = `GET /accounts/${ ACCOUNT }/pages/projects/${ PROJECT }/domains`;

// [2026-12-04] rate limiting a přesměrování .pages.dev
const RATE_LIMIT_ENTRYPOINT = `/zones/${ ZONE }/rulesets/phases/${ RATE_LIMIT_PHASE }/entrypoint`;
const LISTS_ROUTE = `/accounts/${ ACCOUNT }/rules/lists`;
const REDIRECT_ENTRYPOINT = `/accounts/${ ACCOUNT }/rulesets/phases/${ REDIRECT_PHASE }/entrypoint`;
const LIST_ID = 'd'.repeat( 32 );
const LIST_NAME = redirectListName( PROJECT );
const ACCOUNT_RULESET = 'e'.repeat( 32 );
const FOREIGN_RULE = 'f'.repeat( 32 );
const notFound = () => failure( 404, 'Could not find entrypoint ruleset' );
const noRedirect = { [ 'GET ' + LISTS_ROUTE ]: () => ok( [] ), [ 'GET ' + REDIRECT_ENTRYPOINT ]: notFound }; // účet bez přesměrování

// [2026-12-08] bezpečnostní hlavičky
const HEADERS_ENTRYPOINT = `/zones/${ ZONE }/rulesets/phases/${ HEADERS_PHASE }/entrypoint`;
const noHeaders = { [ 'GET ' + HEADERS_ENTRYPOINT ]: notFound }; // zóna bez pravidel hlaviček

test( 'trasa: CORS, metody, token se scope pro nastavení zóny', async () => {
	globalThis.fetch = async () => assert.fail( 'bez platného tokenu se API Cloudflare nevolá' );

	const preflight = await call( 'OPTIONS' );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Methods' ), /POST/ );
	assert.equal( ( await call( 'DELETE' ) ).status, 405 );

	const anonymous = await call( 'GET' );
	assert.equal( anonymous.status, 401 );
	assert.equal( ( await anonymous.json() ).error, ERRORS.UNAUTHENTICATED );

	const dashboardToken = await call( 'GET', claimsOf( { scope: DASHBOARD_SCOPE } ) ); // token nástěnky (jen čtení) tu neplatí
	assert.equal( dashboardToken.status, 401 );
	assert.equal( ( await dashboardToken.json() ).error, ERRORS.INVALID_TOKEN );

	const otherAudience = await call( 'GET', claimsOf( { aud: 'https://jiny.pages.dev' } ) );
	assert.equal( otherAudience.status, 401 );

	const withoutSecret = await call( 'GET', claimsOf(), { [ API_TOKEN_SECRET ]: '' } );
	assert.equal( withoutSecret.status, 200 );
	const report = await withoutSecret.json();
	assert.deepEqual( report.settings, { apiToken: false } );
	assert.equal( report.cloudflare.error.code, ZONE_ERRORS.TOKEN_MISSING );

	const changeWithoutSecret = await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'browser_check', value: ON } } ), { [ API_TOKEN_SECRET ]: '' } );
	assert.equal( changeWithoutSecret.status, 500 );
	assert.equal( ( await changeWithoutSecret.json() ).error, ZONE_ERRORS.TOKEN_MISSING );

	const notConfigured = await buildZoneSettingsReport( { [ API_TOKEN_SECRET ]: 'x' }, { account: '', project: PROJECT }, 1_800_000_000 );
	assert.equal( notConfigured.cloudflare.error.code, ERRORS.NOT_CONFIGURED );
} );

test( 'údaj change v tokenu', () => {
	const iat = 1_800_000_000;
	assert.deepEqual( changeOf( { iat, exp: iat + 120, jti: 'abc-123', change: { zone: ZONE, setting: 'security_level', value: 'under_attack' } } ), { zone: ZONE, setting: 'security_level', value: 'under_attack', jti: 'abc-123' } );
	assert.equal( changeOf( { iat, exp: iat + 120, jti: '<script>', change: { zone: ZONE, setting: 'x', value: '' } } ).jti, '' );
	for ( const payload of [
		{ iat, exp: iat + 120 },
		{ iat, exp: iat + 120, change: [] },
		{ iat, exp: iat + 120, change: { zone: 'zona', setting: 'browser_check', value: ON } },
		{ iat, exp: iat + 120, change: { zone: ZONE, setting: '', value: ON } },
		{ iat, exp: iat + 120, change: { zone: ZONE, setting: 'browser_check', value: true } },
	] ) {
		assert.throws( () => changeOf( payload ), ( error ) => error.code === ZONE_ERRORS.NO_CHANGE, JSON.stringify( payload ) );
	}
	assert.throws( () => changeOf( { iat, exp: iat + 600, change: { zone: ZONE, setting: 'browser_check', value: ON } } ), ( error ) => error.code === ERRORS.INVALID_TOKEN ); // token pro změnu nejvýš 5 minut
} );

test( 'GET: stav voleb zóny', async () => {
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }` ]: () => ok( { name: 'example.cz', status: 'active', paused: false, plan: { name: 'Free Website' } } ),
		[ `GET /zones/${ ZONE }/settings` ]: () => ok( [
			{ id: 'security_level', value: 'under_attack', editable: true, modified_on: '2026-11-27T10:00:00Z' },
			{ id: 'development_mode', value: 'on', editable: true, time_remaining: 3500 },
			{ id: 'challenge_ttl', value: 1800, editable: true },
			{ id: 'ssl', value: 'full', editable: true },
			{ id: 'rocket_loader', value: 'off', editable: false },
		] ),
		[ `GET /zones/${ ZONE }/bot_management` ]: () => ok( { fight_mode: true, enable_js: true, ai_bots_protection: 'block' } ),
		[ `GET /zones/${ ZONE }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint` ]: () => ok( { id: RULESET, rules: [
			{ id: 'r1', ref: CUSTOM_RULES.block_xmlrpc.ref, enabled: false, expression: CUSTOM_RULES.block_xmlrpc.expression, last_updated: '2026-11-26T08:00:00Z' },
			{ id: 'r2', ref: CUSTOM_RULES.block_pingback_verification.ref, enabled: true, expression: '(http.user_agent contains "pingback")' },
			{ id: 'r3', ref: 'cizi-pravidlo', enabled: true, expression: 'true' },
		] } ),
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: notFound,
		...noRedirect,
		...noHeaders,
	} );

	const response = await call( 'GET', claimsOf() );
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
	const report = await response.json();
	assert.deepEqual( report.settings, { apiToken: true } );
	assert.deepEqual( report.cloudflare.zones.external, [ 'web.jinde.cz' ] );
	const zone = report.cloudflare.zones.items[ 0 ];
	assert.equal( zone.id, ZONE );
	assert.equal( zone.name, 'example.cz' );
	assert.equal( zone.plan, 'Free Website' );
	assert.deepEqual( zone.customRules, { total: 3 } );
	assert.deepEqual( zone.values.security_level, { value: 'under_attack', editable: true, modifiedOn: '2026-11-27T10:00:00Z', timeRemaining: null } );
	assert.equal( zone.values.development_mode.timeRemaining, 3500 );
	assert.equal( zone.values.challenge_ttl.value, '1800' ); // číslo jako text (hodnota výběru)
	assert.equal( zone.values.ssl.value, 'full' );
	assert.equal( zone.values.ssl.editable, false ); // jen ke čtení
	assert.equal( zone.values.rocket_loader.editable, false ); // Cloudflare ji nedovolí změnit
	assert.equal( zone.values.browser_check.error.code, ZONE_ERRORS.UNAVAILABLE ); // zóna volbu nevrátila
	assert.equal( zone.values.bot_fight_mode.value, ON );
	assert.equal( zone.values.ai_bots_protection.value, 'block' );
	assert.equal( zone.values.crawler_protection.error.code, ZONE_ERRORS.UNAVAILABLE );
	assert.deepEqual( zone.values.block_xmlrpc, { value: OFF, editable: true, modifiedOn: '2026-11-26T08:00:00Z', timeRemaining: null, exists: true, customized: false } );
	assert.equal( zone.values.block_pingback_verification.value, ON );
	assert.equal( zone.values.block_pingback_verification.customized, true );
	assert.equal( zone.values.purge_cache.editable, true );
	assert.equal( zone.values.api_rate_limit.value, OFF ); // [2026-12-04] zóna pravidlo rate limiting nemá
	assert.equal( zone.values.api_rate_limit.exists, false );
	assert.deepEqual( zone.values.api_rate_limit.limits, { plan: null, rules: null, periods: [ 10, 60, 120, 300, 600, 3600 ], timeouts: [ 10, 60, 120, 300, 600, 3600, 86400 ] } ); // tarif bez legacy_id = neznámý
	assert.equal( zone.values.pages_dev_redirect.value, OFF );
	assert.equal( zone.values.pages_dev_redirect.editable, false, 'bez údaje site v tokenu není kam přesměrovat' );
	assert.equal( zone.values.strict_transport_security.error.code, ZONE_ERRORS.UNAVAILABLE, '[2026-12-08] zóna security_header nevrátila' );
	assert.deepEqual( zone.values.frame_ancestors, { value: OFF, editable: true, modifiedOn: null, timeRemaining: null, exists: false, customized: false, config: null, raw: null, others: [] } );
	assert.equal( zone.values.permissions_policy.value, OFF );
	assert.ok( calls.some( ( item ) => item.key === 'GET ' + HEADERS_ENTRYPOINT ), 'pravidla hlaviček se čtou' );
	assert.equal( calls.filter( ( item ) => !item.key.startsWith( 'GET ' ) ).length, 0, 'GET nic nemění' );
} );

test( 'GET: zóna bez vlastních pravidel (404) a chybějící oprávnění jedné části', async () => {
	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }` ]: () => failure( 403, 'Authentication error' ),
		[ `GET /zones/${ ZONE }/settings` ]: () => ok( [ { id: 'browser_check', value: 'on', editable: true } ] ),
		[ `GET /zones/${ ZONE }/bot_management` ]: () => failure( 403, 'Authentication error' ),
		[ `GET /zones/${ ZONE }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint` ]: () => failure( 404, 'Could not find entrypoint ruleset in the http_request_firewall_custom phase' ),
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => failure( 403, 'Authentication error' ),
		[ 'GET ' + LISTS_ROUTE ]: () => failure( 403, 'Authentication error' ), // token bez oprávnění účtu
		[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => failure( 403, 'Authentication error' ),
		[ 'GET ' + HEADERS_ENTRYPOINT ]: () => failure( 403, 'Authentication error' ), // [2026-12-08] token bez Transform Rules
	} );
	const report = await ( await call( 'GET', claimsOf() ) ).json();
	const zone = report.cloudflare.zones.items[ 0 ];
	assert.equal( zone.name, null );
	assert.equal( zone.detailsError.code, ERRORS.CLOUDFLARE_API );
	assert.equal( zone.values.browser_check.value, ON );
	assert.equal( zone.values.bot_fight_mode.error.message, 'Authentication error' );
	assert.deepEqual( zone.customRules, { total: 0 } );
	assert.equal( zone.values.block_xmlrpc.exists, false );
	assert.equal( zone.values.block_xmlrpc.value, OFF );
	assert.equal( zone.values.api_rate_limit.error.message, 'Authentication error' ); // [2026-12-04]
	assert.equal( zone.values.pages_dev_redirect.error.code, ERRORS.CLOUDFLARE_API );
	assert.equal( zone.values.frame_ancestors.error.message, 'Authentication error' ); // [2026-12-08] token bez Transform Rules → Edit
	assert.equal( zone.values.permissions_policy.error.message, 'Authentication error' );
	assert.equal( zone.values.strict_transport_security.error.code, ZONE_ERRORS.UNAVAILABLE );

	mockApi( { [ DOMAINS_ROUTE ]: () => ok( [ { name: 'web.jinde.cz', zone_tag: '' } ] ) } );
	const noZone = await ( await call( 'GET', claimsOf() ) ).json();
	assert.equal( noZone.cloudflare.error.code, ERRORS.NO_ZONE );
	assert.deepEqual( noZone.cloudflare.error.domains, [ 'web.jinde.cz' ] );
} );

test( 'POST: změní jen volbu z tokenu, jen povolené hodnoty a jen zónu projektu', async () => {
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }/settings/security_level` ]: () => ok( { id: 'security_level', value: 'medium' } ),
		[ `PATCH /zones/${ ZONE }/settings/security_level` ]: ( body ) => ok( { id: 'security_level', value: body.value, modified_on: '2026-11-27T12:00:00Z' } ),
		[ `GET /zones/${ ZONE }/settings/challenge_ttl` ]: () => ok( { id: 'challenge_ttl', value: 1800 } ),
		[ `PATCH /zones/${ ZONE }/settings/challenge_ttl` ]: ( body ) => ok( { id: 'challenge_ttl', value: body.value } ),
	} );

	const response = await call( 'POST', claimsOf( { jti: 'zaznam1', change: { zone: ZONE, setting: 'security_level', value: 'under_attack' } } ) );
	assert.equal( response.status, 200 );
	const data = await response.json();
	assert.deepEqual( data.change, { zone: ZONE, setting: 'security_level', value: 'under_attack', jti: 'zaznam1' } );
	assert.deepEqual( data.result, { before: 'medium', after: 'under_attack', modifiedOn: '2026-11-27T12:00:00Z', timeRemaining: null, created: false } );
	assert.deepEqual( calls.find( ( item ) => item.key.startsWith( 'PATCH' ) ).body, { value: 'under_attack' } );

	const ttl = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'challenge_ttl', value: '3600' } } ) ) ).json();
	assert.deepEqual( calls.at( -1 ).body, { value: 3600 } ); // v API číslo
	assert.equal( ttl.result.after, '3600' );

	const before = calls.length;
	for ( const [ setting, value ] of [ [ 'security_level', 'off' ], [ 'ssl', 'flexible' ], [ 'browser_check', 'maybe' ], [ 'neznama', ON ], [ 'toString', ON ], [ '__proto__', ON ] ] ) {
		const refused = await call( 'POST', claimsOf( { change: { zone: ZONE, setting, value } } ) );
		assert.equal( refused.status, 400, setting );
		assert.equal( ( await refused.json() ).error, ZONE_ERRORS.NOT_ALLOWED, setting );
	}
	assert.equal( calls.length, before, 'nepovolená změna API nevolá' );

	const foreign = await call( 'POST', claimsOf( { change: { zone: OTHER_ZONE, setting: 'browser_check', value: ON } } ) );
	assert.equal( foreign.status, 403 );
	assert.equal( ( await foreign.json() ).error, ZONE_ERRORS.FOREIGN_ZONE );
	assert.ok( !calls.some( ( item ) => item.key.includes( OTHER_ZONE ) ), 'cizí zóny se nedotkne' );

	const withoutChange = await call( 'POST', claimsOf() ); // token pro čtení
	assert.equal( withoutChange.status, 400 );
	assert.equal( ( await withoutChange.json() ).error, ZONE_ERRORS.NO_CHANGE );
} );

test( 'POST: chyba API Cloudflare', async () => {
	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }/settings/browser_check` ]: () => ok( { id: 'browser_check', value: 'off' } ),
		[ `PATCH /zones/${ ZONE }/settings/browser_check` ]: () => failure( 403, 'Authentication error' ),
	} );
	const response = await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'browser_check', value: ON } } ) );
	assert.equal( response.status, 502 );
	assert.deepEqual( await response.json(), { error: ERRORS.CLOUDFLARE_API, message: 'Authentication error' } );
} );

test( 'POST: pravidla WAF proti pingbackům – založení, zapnutí a vypnutí', async () => {
	const entrypoint = `/zones/${ ZONE }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint`;

	// zóna vlastní pravidla nemá → sada vznikne s jediným pravidlem
	let calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + entrypoint ]: () => failure( 404, 'Could not find entrypoint ruleset' ),
		[ 'PUT ' + entrypoint ]: ( body ) => ok( { id: RULESET, rules: body.rules } ),
	} );
	let data = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'block_xmlrpc', value: ON } } ) ) ).json();
	assert.deepEqual( data.result, { before: OFF, after: ON, modifiedOn: null, timeRemaining: null, created: true } );
	assert.deepEqual( calls.at( -1 ).body, { rules: [ { ...CUSTOM_RULES.block_xmlrpc, enabled: true } ] } );

	// sada existuje bez pravidla → přidá se na konec (ostatní pravidla zůstanou)
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + entrypoint ]: () => ok( { id: RULESET, rules: [ { id: 'r9', ref: 'cizi', enabled: true, expression: 'true', action: 'log' } ] } ),
		[ `POST /zones/${ ZONE }/rulesets/${ RULESET }/rules` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'block_pingback_verification', value: ON } } ) ) ).json();
	assert.equal( data.result.created, true );
	assert.deepEqual( calls.at( -1 ).body, { ...CUSTOM_RULES.block_pingback_verification, enabled: true } );
	assert.ok( !calls.some( ( item ) => item.key.startsWith( 'PUT' ) ), 'sadu pravidel nepřepíše' );

	// pravidlo existuje → jen enabled; výraz upravený v administraci Cloudflare zůstane
	const customized = { id: 'r1', ref: CUSTOM_RULES.block_xmlrpc.ref, enabled: true, action: 'managed_challenge', expression: '(http.request.uri.path eq "/xmlrpc.php")', description: 'upraveno', version: '3', last_updated: 'x' };
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + entrypoint ]: () => ok( { id: RULESET, rules: [ customized ] } ),
		[ `PATCH /zones/${ ZONE }/rulesets/${ RULESET }/rules/r1` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'block_xmlrpc', value: OFF } } ) ) ).json();
	assert.deepEqual( data.result, { before: ON, after: OFF, modifiedOn: null, timeRemaining: null, created: false } );
	assert.deepEqual( calls.at( -1 ).body, { enabled: false, action: 'managed_challenge', expression: customized.expression, description: 'upraveno', ref: customized.ref } );

	// už vypnuté / neexistující pravidlo vypnout = nic se nevolá
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + entrypoint ]: () => ok( { id: RULESET, rules: [ { ...customized, enabled: false } ] } ),
	} );
	data = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'block_xmlrpc', value: OFF } } ) ) ).json();
	assert.equal( data.result.after, OFF );
	assert.equal( calls.length, 2 );
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + entrypoint ]: () => failure( 404, 'Could not find entrypoint ruleset' ),
	} );
	data = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'block_pingback_verification', value: OFF } } ) ) ).json();
	assert.equal( data.result.created, false );
	assert.equal( calls.length, 2 );
} );

test( 'POST: bot management pošle i ostatní pole, vyčištění cache', async () => {
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }/bot_management` ]: () => ok( { fight_mode: false, enable_js: true, ai_bots_protection: 'block', crawler_protection: 'disabled', using_latest_model: true, stale_zone_configuration: { x: 1 } } ),
		[ `PUT /zones/${ ZONE }/bot_management` ]: ( body ) => ok( { ...body, using_latest_model: true } ),
		[ `POST /zones/${ ZONE }/purge_cache` ]: () => ok( { id: ZONE } ),
	} );
	const data = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'bot_fight_mode', value: ON } } ) ) ).json();
	assert.deepEqual( calls.at( -1 ).body, { fight_mode: true, enable_js: true, ai_bots_protection: 'block', crawler_protection: 'disabled' } ); // jen zapisovatelná pole
	assert.equal( data.result.before, OFF );
	assert.equal( data.result.after, ON );

	const purge = await ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'purge_cache', value: 'everything' } } ) ) ).json();
	assert.deepEqual( calls.at( -1 ), { key: `POST /zones/${ ZONE }/purge_cache`, body: { purge_everything: true } } );
	assert.equal( purge.result.after, 'everything' );
} );

test( 'seznam voleb: každá má druh, pravidla WAF mají definici', () => {
	for ( const [ id, definition ] of Object.entries( SETTINGS ) ) {
		assert.ok( Object.values( KINDS ).includes( definition.kind ), id );
		assert.ok( Array.isArray( definition.values ), id );
		if ( definition.kind === KINDS.CUSTOM_RULE ) {
			assert.ok( CUSTOM_RULES[ id ]?.ref.startsWith( 'ddt-' ), id );
			assert.equal( CUSTOM_RULES[ id ].action, 'block', id );
		}
	}
	assert.ok( !SETTINGS.security_level.values.includes( 'off' ), 'off je jen pro Enterprise' );
	assert.deepEqual( SETTINGS.ssl.values, [] );
	const values = shapeValues( { settings: { error: { code: 'x', message: 'y' } }, bots: { config: {} }, rules: { rules: [] } } );
	assert.equal( values.security_level.error.code, 'x' );
	assert.equal( values.api_rate_limit.value, OFF, 'bez části rateLimits = bez pravidla' );
	assert.equal( values.pages_dev_redirect.error.code, ZONE_ERRORS.UNAVAILABLE, 'bez části redirect = nejde zjistit' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-04] Rate limiting API webu

test( 'rate limiting: hodnota volby, výraz, limity tarifu, pravidlo upravené v Cloudflare', () => {
	assert.deepEqual( parseRateLimit( 'upload,auth;30;10;10' ), { paths: [ 'upload', 'auth' ], requests: 30, period: 10, timeout: 10 } );
	assert.deepEqual( parseRateLimit( 'api;100000;3600;86400' ), { paths: [ 'api' ], requests: 100000, period: 3600, timeout: 86400 } );
	for ( const value of [ '', OFF, RATE_LIMIT_CUSTOM, 'auth,upload;30;10;10', 'api,upload;30;10;10', 'jine;30;10;10', 'api;0;10;10', 'api;100001;10;10', 'api;30;15;10', 'api;30;10;5', 'api;30;10', 'api;30;10;10;x', ' api;30;10;10', 'api;030;10;10', 42, null ] ) {
		assert.equal( parseRateLimit( value ), null, JSON.stringify( value ) );
	}
	assert.equal( rateLimitValue( parseRateLimit( 'upload;5;60;600' ) ), 'upload;5;60;600' );
	assert.equal( rateLimitExpression( [ 'upload', 'auth' ] ), '(http.request.uri.path eq "/api/upload") or (starts_with(http.request.uri.path, "/api/auth/"))' );
	assert.deepEqual( rateLimitRule( parseRateLimit( 'api;20;60;3600' ) ), {
		ref: RATE_LIMIT_RULE.ref,
		description: RATE_LIMIT_RULE.description,
		expression: '(starts_with(http.request.uri.path, "/api/"))',
		action: 'block',
		ratelimit: { characteristics: [ 'cf.colo.id', 'ip.src' ], period: 60, requests_per_period: 20, mitigation_timeout: 3600 },
		enabled: true,
	} );

	assert.deepEqual( rateLimitLimits( 'free' ), { plan: 'free', rules: 1, periods: [ 10 ], timeouts: [ 10 ] } );
	assert.deepEqual( rateLimitLimits( 'PRO' ).periods, [ 10, 60 ] );
	assert.equal( rateLimitLimits( 'enterprise' ).rules, null );
	assert.equal( rateLimitLimits( null ).plan, null );
	assert.equal( rateLimitLimits( 'toString' ).rules, null, 'jen vlastní klíče tabulky' );
	for ( const [ plan, limits ] of Object.entries( RATE_LIMIT_PLANS ) ) {
		assert.ok( limits.periods.every( ( period ) => rateLimitLimits( null ).periods.includes( period ) ), plan );
		assert.ok( limits.timeouts.every( ( timeout ) => rateLimitLimits( null ).timeouts.includes( timeout ) ), plan );
	}

	const ours = rateLimitRule( parseRateLimit( 'auth;10;10;10' ) );
	assert.deepEqual( rateLimitConfigOf( ours ), { config: { paths: [ 'auth' ], requests: 10, period: 10, timeout: 10 }, customized: false } );
	assert.equal( rateLimitConfigOf( { ...ours, ratelimit: { ...ours.ratelimit, characteristics: [ 'ip.src', 'cf.colo.id' ] } } ).customized, false, 'pořadí charakteristik nevadí' );
	assert.equal( rateLimitConfigOf( { ...ours, expression: '(http.request.uri.path eq "/login")' } ).customized, true );
	assert.deepEqual( rateLimitConfigOf( { ...ours, expression: 'x' } ).config.paths, [] );
	assert.equal( rateLimitConfigOf( { ...ours, action: 'managed_challenge' } ).customized, true );
	assert.equal( rateLimitConfigOf( { ...ours, ratelimit: { ...ours.ratelimit, mitigation_timeout: 0 } } ).customized, true );
	assert.equal( rateLimitConfigOf( { ...ours, ratelimit: { ...ours.ratelimit, characteristics: [ 'cf.colo.id', 'ip.src.asnum' ] } } ).customized, true );
	assert.deepEqual( rateLimitConfigOf( undefined ), { config: null, customized: false } );

	assert.equal( isAllowedChange( { setting: 'api_rate_limit', value: 'upload;30;10;10' } ), true );
	assert.equal( isAllowedChange( { setting: 'api_rate_limit', value: OFF } ), true );
	assert.equal( isAllowedChange( { setting: 'api_rate_limit', value: RATE_LIMIT_CUSTOM } ), false );
	assert.equal( isAllowedChange( { setting: 'api_rate_limit', value: 'upload;30;10;10', replace: FOREIGN_RULE } ), true );
	assert.equal( isAllowedChange( { setting: 'api_rate_limit', value: OFF, replace: FOREIGN_RULE } ), false, 'nahradit jen při zapnutí' );
	assert.equal( isAllowedChange( { setting: 'browser_check', value: ON, replace: FOREIGN_RULE } ), false );
	assert.equal( changeOf( { iat: 1, exp: 100, change: { zone: ZONE, setting: 'api_rate_limit', value: 'api;5;10;10', replace: FOREIGN_RULE } } ).replace, FOREIGN_RULE );
	assert.throws( () => changeOf( { iat: 1, exp: 100, change: { zone: ZONE, setting: 'api_rate_limit', value: 'api;5;10;10', replace: 'r1' } } ), ( error ) => error.code === ZONE_ERRORS.NO_CHANGE );
} );

test( 'GET: rate limiting – pravidlo nástroje, cizí pravidlo, tarif zóny', async () => {
	const ours = { ...rateLimitRule( parseRateLimit( 'upload,auth;30;10;10' ) ), id: 'r1', last_updated: '2026-12-04T08:00:00Z' };
	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }` ]: () => ok( { name: 'example.cz', status: 'active', paused: false, plan: { name: 'Pro Website', legacy_id: 'pro' } } ),
		[ `GET /zones/${ ZONE }/settings` ]: () => ok( [] ),
		[ `GET /zones/${ ZONE }/bot_management` ]: () => ok( {} ),
		[ `GET /zones/${ ZONE }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint` ]: notFound,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ ours, { id: FOREIGN_RULE, ref: 'x', description: 'Přihlášení', expression: '(http.request.uri.path eq "/login")', enabled: false } ] } ),
		...noRedirect,
		...noHeaders,
	} );
	const zone = ( await ( await call( 'GET', claimsOf() ) ).json() ).cloudflare.zones.items[ 0 ];
	assert.equal( zone.planId, 'pro' );
	assert.deepEqual( zone.values.api_rate_limit, {
		value: 'upload,auth;30;10;10',
		editable: true,
		modifiedOn: '2026-12-04T08:00:00Z',
		timeRemaining: null,
		exists: true,
		customized: false,
		config: { paths: [ 'upload', 'auth' ], requests: 30, period: 10, timeout: 10 },
		limits: { plan: 'pro', rules: 2, periods: [ 10, 60 ], timeouts: [ 10, 60, 120, 300, 600, 3600 ] },
		total: 2,
		others: [ { id: FOREIGN_RULE, description: 'Přihlášení', expression: '(http.request.uri.path eq "/login")', enabled: false } ],
	} );

	const values = shapeValues( { settings: { items: [] }, bots: { config: {} }, rules: { rules: [] }, rateLimits: { id: RULESET, rules: [ { ...ours, enabled: false } ] }, plan: 'free' } );
	assert.equal( values.api_rate_limit.value, OFF, 'vypnuté pravidlo' );
	assert.equal( values.api_rate_limit.config.requests, 30, 'formulář ho předvyplní' );
	assert.equal( shapeValues( { settings: { items: [] }, bots: { config: {} }, rules: { rules: [] }, rateLimits: { id: RULESET, rules: [ { ...ours, action: 'log' } ] } } ).api_rate_limit.value, RATE_LIMIT_CUSTOM );
} );

test( 'POST: rate limiting – založení, úprava, vypnutí, limity tarifu', async () => {
	const zoneDetails = ( plan ) => () => ok( { id: ZONE, name: 'example.cz', plan: { legacy_id: plan } } );
	const change = ( value, extra = {} ) => call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'api_rate_limit', value, ...extra } } ) );

	// zóna pravidla rate limiting nemá → sada vznikne s jediným pravidlem
	let calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: notFound,
		[ `GET /zones/${ ZONE }` ]: zoneDetails( 'free' ),
		[ 'PUT ' + RATE_LIMIT_ENTRYPOINT ]: ( body ) => ok( { id: RULESET, rules: body.rules } ),
	} );
	let data = await ( await change( 'upload,auth;30;10;10' ) ).json();
	assert.deepEqual( data.result, { before: OFF, after: 'upload,auth;30;10;10', modifiedOn: null, timeRemaining: null, created: true, replaced: null } );
	assert.deepEqual( calls.at( -1 ).body, { rules: [ rateLimitRule( parseRateLimit( 'upload,auth;30;10;10' ) ) ] } );

	// tarif Free: období 60 s nedovolí – nic se nezapíše
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: notFound,
		[ `GET /zones/${ ZONE }` ]: zoneDetails( 'free' ),
	} );
	let response = await change( 'api;30;60;10' );
	assert.equal( response.status, 400 );
	assert.equal( ( await response.json() ).error, ZONE_ERRORS.NOT_ALLOWED );
	assert.ok( calls.every( ( item ) => item.key.startsWith( 'GET ' ) ) );

	// tarif neznámý (token nevidí zónu) → nehlídá se, rozhodne Cloudflare; sada existuje → pravidlo na konec
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [] } ),
		[ `GET /zones/${ ZONE }` ]: () => failure( 403, 'Authentication error' ),
		[ `POST /zones/${ ZONE }/rulesets/${ RULESET }/rules` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await change( 'api;30;60;600' ) ).json();
	assert.equal( data.result.created, true );
	assert.equal( calls.at( -1 ).body.ratelimit.period, 60 );

	// pravidlo existuje (i upravené v Cloudflare) → PATCH celého pravidla z nastavení
	const existing = { id: 'r1', ref: RATE_LIMIT_RULE.ref, enabled: true, action: 'managed_challenge', expression: 'x', ratelimit: { characteristics: [ 'cf.colo.id', 'ip.src' ], period: 10, requests_per_period: 5, mitigation_timeout: 0 } };
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ existing ] } ),
		[ `GET /zones/${ ZONE }` ]: zoneDetails( 'business' ),
		[ `PATCH /zones/${ ZONE }/rulesets/${ RULESET }/rules/r1` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await change( 'upload;50;600;86400' ) ).json();
	assert.deepEqual( data.result, { before: RATE_LIMIT_CUSTOM, after: 'upload;50;600;86400', modifiedOn: null, timeRemaining: null, created: false, replaced: null } );
	assert.deepEqual( calls.at( -1 ).body, rateLimitRule( parseRateLimit( 'upload;50;600;86400' ) ) );

	// vypnutí: jen enabled false, ostatní pole pravidla zůstanou; tarif se nečte
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ existing ] } ),
		[ `PATCH /zones/${ ZONE }/rulesets/${ RULESET }/rules/r1` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await change( OFF ) ).json();
	assert.equal( data.result.after, OFF );
	assert.deepEqual( calls.at( -1 ).body, { enabled: false, action: existing.action, expression: existing.expression, ref: existing.ref, ratelimit: existing.ratelimit } );

	// vypnout neexistující = nic se nevolá
	calls = mockApi( { [ DOMAINS_ROUTE ]: domains, [ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: notFound } );
	data = await ( await change( OFF ) ).json();
	assert.equal( data.result.before, OFF );
	assert.equal( calls.length, 2 );

	// nepovolené hodnoty
	for ( const value of [ RATE_LIMIT_CUSTOM, 'api;0;10;10', 'auth,upload;30;10;10' ] ) {
		response = await change( value );
		assert.equal( response.status, 400, value );
		assert.equal( ( await response.json() ).error, ZONE_ERRORS.NOT_ALLOWED, value );
	}
} );

test( 'POST: rate limiting – plný tarif a nahrazení cizího pravidla', async () => {
	const foreign = { id: FOREIGN_RULE, ref: 'moje', description: 'Moje pravidlo', expression: '(http.request.uri.path eq "/login")', enabled: true, action: 'block' };
	const routes = ( extra = {} ) => ( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ foreign ] } ),
		[ `GET /zones/${ ZONE }` ]: () => ok( { plan: { legacy_id: 'free' } } ),
		...extra,
	} );
	const change = ( extra = {} ) => call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'api_rate_limit', value: 'auth;10;10;10', ...extra } } ) );

	let calls = mockApi( routes() );
	let response = await change();
	assert.equal( response.status, 409 );
	assert.equal( ( await response.json() ).error, ZONE_ERRORS.RULE_LIMIT );
	assert.ok( calls.every( ( item ) => item.key.startsWith( 'GET ' ) ), 'plný tarif: nic se nesmaže ani nepřidá' );

	calls = mockApi( routes( {
		[ `DELETE /zones/${ ZONE }/rulesets/${ RULESET }/rules/${ FOREIGN_RULE }` ]: () => ok( { id: RULESET } ),
		[ `POST /zones/${ ZONE }/rulesets/${ RULESET }/rules` ]: () => ok( { id: RULESET } ),
	} ) );
	const data = await ( await change( { replace: FOREIGN_RULE } ) ).json();
	assert.deepEqual( data.result.replaced, { id: FOREIGN_RULE, description: 'Moje pravidlo', expression: foreign.expression, enabled: true } );
	assert.equal( data.result.created, true );
	assert.deepEqual( calls.slice( -2 ).map( ( item ) => item.key ), [ `DELETE /zones/${ ZONE }/rulesets/${ RULESET }/rules/${ FOREIGN_RULE }`, `POST /zones/${ ZONE }/rulesets/${ RULESET }/rules` ] );

	// přidání po smazání selže → chyba řekne, které pravidlo už je smazané
	mockApi( routes( {
		[ `DELETE /zones/${ ZONE }/rulesets/${ RULESET }/rules/${ FOREIGN_RULE }` ]: () => ok( { id: RULESET } ),
		[ `POST /zones/${ ZONE }/rulesets/${ RULESET }/rules` ]: () => failure( 400, 'invalid expression' ),
	} ) );
	response = await change( { replace: FOREIGN_RULE } );
	assert.equal( response.status, 502 );
	assert.match( ( await response.json() ).message, /invalid expression.*Moje pravidlo.*smazané/ );

	// pravidlo k nahrazení už v zóně není
	calls = mockApi( routes( { [ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [] } ) } ) );
	response = await change( { replace: FOREIGN_RULE } );
	assert.equal( response.status, 409 );
	assert.equal( ( await response.json() ).error, ZONE_ERRORS.RULE_GONE );
	assert.ok( calls.every( ( item ) => item.key.startsWith( 'GET ' ) ) );

	// replace jen u zapnutí a jen s platným ID
	response = await change( { value: OFF, replace: FOREIGN_RULE } );
	assert.equal( ( await response.json() ).error, ZONE_ERRORS.NOT_ALLOWED );
	response = await change( { replace: '../rules' } );
	assert.equal( ( await response.json() ).error, ZONE_ERRORS.NO_CHANGE );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-04] Přesměrování .pages.dev

test( 'přesměrování .pages.dev: seznam, položka, výraz, adresa webu z tokenu, cesty API pro WordPress', () => {
	assert.equal( redirectListName( 'iiic-dev' ), 'ddt_pages_iiic_dev' );
	assert.ok( redirectListName( 'a'.repeat( 58 ) ).length <= 50 );
	assert.deepEqual( redirectItem( PROJECT, 'example.cz' ), { redirect: { source_url: 'projekt.pages.dev/', target_url: 'https://example.cz/', status_code: 301, include_subdomains: true, subpath_matching: true, preserve_path_suffix: true, preserve_query_string: true } } );
	assert.equal( redirectExpression( 'ddt_pages_x' ), '(http.request.full_uri in $ddt_pages_x) and not (http.request.uri.path in {"/api/activitypub-comments" "/api/dashboard" "/api/dashboard/activitypub" "/api/dashboard/bing-webmaster" "/api/dashboard/browser-reports" "/api/dashboard/github" "/api/dashboard/internet-archive" "/api/dashboard/orders" "/api/dashboard/pagespeed" "/api/dashboard/polls" "/api/dashboard/referrers" "/api/dashboard/safe-browsing" "/api/dashboard/search-console" "/api/dashboard/security" "/api/dashboard/traffic" "/api/dashboard/uploads" "/api/indexnow" "/api/mentions" "/api/micropub/queue" "/api/upload-notify" "/api/users" "/api/websub/queue" "/api/zone-settings"})' ); // [2026-12-10] + cesty fediverza pro WordPress; [2026-12-11] + /api/mentions, /api/micropub/queue; [2026-12-16] + /api/websub/queue; [2026-12-19] + /api/dashboard/search-console; [2026-12-23] + /api/dashboard/bing-webmaster, /api/dashboard/orders; [2026-12-31] + /api/dashboard/uploads
	assert.deepEqual( redirectRule( 'ddt_pages_x' ).action_parameters, { from_list: { name: 'ddt_pages_x', key: 'http.request.full_uri' } } );
	assert.equal( siteOf( { site: 'Example.CZ' } ), 'example.cz' );
	for ( const site of [ undefined, '', 'localhost', 'projekt.pages.dev', 'https://example.cz', 'example.cz/x', 'exa mple.cz', '-x.cz', 42 ] ) {
		assert.equal( siteOf( { site } ), '', String( site ) );
	}

	// cesty pro nástroje WordPressu = všechny trasy ve functions/api/ kromě přijímání souborů a přihlašování; [2026-12-10] a kromě
	// fediverza (functions/api/activitypub/ – odpovídá jen na adrese účtu, přesměrování .pages.dev na vlastní doménu mu nevadí);
	// [2026-12-11] a kromě příjmu zmínek (/api/webmention, /api/pingback – stejně tak jen na vlastní doméně); [2026-12-15] a kromě
	// odesílání zmínek (/api/webmention-send – volá ho workflow na vlastní doméně, na .pages.dev odpoví 403); [2026-12-23] a kromě
	// archivace (/api/internet-archive – stejně tak) a Safe Browsing vlastního webu (/api/safe-browsing – volá ho tls-check); [2026-12-23] a kromě příjmu hlášení
	// prohlížečů (/api/browser-reports – posílají ho prohlížeče na vlastní doméně); [2026-12-23] a kromě hlasování v anketách (/api/polls –
	// hlasuje se jen na vlastní doméně, CANONICAL_ORIGINS) a kromě objednávek e-shopu (/api/orders – stejně tak); [2026-12-24] a kromě
	// synchronizace se skladovou službou (/api/shop-fulfilment – volá ji workflow na vlastní doméně, na .pages.dev odpoví 403)
	const routes = [];
	const walk = ( directory, prefix ) => {
		for ( const entry of readdirSync( new URL( directory, import.meta.url ), { withFileTypes: true } ) ) {
			if ( entry.isDirectory() ) {
				walk( directory + entry.name + '/', prefix + entry.name + '/' );
			} else if ( entry.name.endsWith( '.js' ) ) {
				routes.push( '/api/' + prefix + entry.name.slice( 0, -3 ) );
			}
		}
	};
	walk( '../functions/api/', '' );
	const admin = routes.filter( ( route ) => route !== '/api/upload' && !route.startsWith( '/api/auth/' ) && !route.startsWith( '/api/activitypub/' ) && ![ '/api/webmention', '/api/pingback', '/api/webmention-send', '/api/internet-archive', '/api/safe-browsing', '/api/browser-reports', '/api/polls', '/api/orders', '/api/shop-fulfilment' ].includes( route )
		&& !route.startsWith( '/api/indieauth/' ) && ![ '/api/micropub/index', '/api/micropub/media/index', '/api/micropub/media/[file]' ].includes( route )
		&& ![ '/api/websub/[id]', '/api/websub/renew' ].includes( route )
		&& ![ '/api/v1/[[route]]', '/api/v2/[[route]]' ].includes( route ) ).sort(); // [2026-12-16] API pro aplikace Mastodonu jen na vlastní doméně; [2026-12-16] WebSub: hub a workflow volají vlastní doménu; [2026-12-11] příjem zmínek je jen na vlastní doméně; [2026-12-11] Micropub a IndieAuth pro aplikace taky (jen fronta /api/micropub/queue je pro WordPress)
	assert.deepEqual( admin, [ ...ADMIN_API_PATHS ].sort(), 'nová trasa API pro WordPress patří do ADMIN_API_PATHS (jinak ji přesměrování .pages.dev odřízne)' );
} );

test( 'GET: přesměrování .pages.dev – stav účtu a cíl jinam', async () => {
	const zoneRoutes = {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }` ]: () => ok( { name: 'example.cz', plan: { legacy_id: 'free' } } ),
		[ `GET /zones/${ ZONE }/settings` ]: () => ok( [] ),
		[ `GET /zones/${ ZONE }/bot_management` ]: () => ok( {} ),
		[ `GET /zones/${ ZONE }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint` ]: notFound,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: notFound,
		...noHeaders,
	};
	const rule = { ...redirectRule( LIST_NAME ), id: 'r7', last_updated: '2026-12-04T09:00:00Z' };
	mockApi( {
		...zoneRoutes,
		[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: 'jiny', name: 'jiny_seznam', kind: 'redirect' }, { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
		[ `GET ${ LISTS_ROUTE }/${ LIST_ID }/items` ]: () => ok( [ { id: 'i1', redirect: { ...redirectItem( PROJECT, 'stara.example.cz' ).redirect, source_url: 'projekt.pages.dev/' } } ] ),
		[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ rule ] } ),
	} );
	let value = ( await ( await call( 'GET', claimsOf( { site: 'example.cz' } ) ) ).json() ).cloudflare.zones.items[ 0 ].values.pages_dev_redirect;
	assert.deepEqual( value, {
		value: ON,
		editable: true,
		modifiedOn: '2026-12-04T09:00:00Z',
		timeRemaining: null,
		exists: true,
		customized: false,
		missingPaths: [],
		source: 'projekt.pages.dev',
		target: 'https://stara.example.cz/',
		expectedTarget: 'https://example.cz/',
		outdated: true,
	} );

	// adresa webu, která není doménou projektu → nejde zapnout; položka se schématem a bez lomítka
	mockApi( {
		...zoneRoutes,
		[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
		[ `GET ${ LISTS_ROUTE }/${ LIST_ID }/items` ]: () => ok( [ { redirect: { ...redirectItem( PROJECT, 'example.cz' ).redirect, source_url: 'https://projekt.pages.dev' } } ] ),
		[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ { ...rule, enabled: false, expression: 'upraveno' } ] } ),
	} );
	value = ( await ( await call( 'GET', claimsOf( { site: 'cizi-web.cz' } ) ) ).json() ).cloudflare.zones.items[ 0 ].values.pages_dev_redirect;
	assert.equal( value.value, OFF );
	assert.equal( value.editable, false );
	assert.equal( value.customized, true );
	assert.deepEqual( value.missingPaths, [ ...ADMIN_API_PATHS ], 'výraz upravený v Cloudflare nevynechává žádné API pro WordPress' );
	assert.equal( value.target, 'https://example.cz/' );
	assert.equal( value.outdated, false );

	// [2026-12-09] pravidlo z doby před /api/upload-notify: výraz se liší a chybí v něm jen ta cesta
	const OLD_EXPRESSION = redirectExpression( LIST_NAME ).replace( ' "/api/upload-notify"', '' );
	mockApi( {
		...zoneRoutes,
		[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
		[ `GET ${ LISTS_ROUTE }/${ LIST_ID }/items` ]: () => ok( [ redirectItem( PROJECT, 'example.cz' ) ] ),
		[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ { ...rule, expression: OLD_EXPRESSION } ] } ),
	} );
	value = ( await ( await call( 'GET', claimsOf( { site: 'example.cz' } ) ) ).json() ).cloudflare.zones.items[ 0 ].values.pages_dev_redirect;
	assert.equal( value.value, ON );
	assert.equal( value.customized, true );
	assert.deepEqual( value.missingPaths, [ '/api/upload-notify' ] );
	assert.equal( value.outdated, false );
} );

test( 'redirectMissingPaths: cesty API pro WordPress, které výraz pravidla nevynechává', () => {
	assert.deepEqual( redirectMissingPaths( null ), [] );
	assert.deepEqual( redirectMissingPaths( redirectRule( LIST_NAME ) ), [] );
	assert.deepEqual( redirectMissingPaths( { expression: '(http.request.full_uri in $x) and not (http.request.uri.path in {"/api/dashboard" "/api/zone-settings"})' } ), ADMIN_API_PATHS.filter( ( path ) => ![ '/api/dashboard', '/api/zone-settings' ].includes( path ) ) );
	assert.deepEqual( redirectMissingPaths( { expression: 'upraveno "/api/dashboard/traffic"' } ).includes( '/api/dashboard' ), true, 'shoda celé cesty v uvozovkách, ne předpony' );
	assert.deepEqual( redirectMissingPaths( {} ), [ ...ADMIN_API_PATHS ] );
} );

test( 'POST: přesměrování .pages.dev – zapnutí, oprava cíle, vypnutí, cíl jen vlastní doména', async () => {
	const original = { ...OPERATION_POLL };
	OPERATION_POLL.delay = 0;
	try {
		const change = ( value, claims = { site: 'example.cz' } ) => call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'pages_dev_redirect', value }, ...claims } ) );
		const itemsRoute = `${ LISTS_ROUTE }/${ LIST_ID }/items`;
		const operationRoute = `GET ${ LISTS_ROUTE }/bulk_operations/op1`;

		// nic není → seznam, položka (čeká na operaci), sada pravidel účtu s pravidlem
		let polls = 0;
		let calls = mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: notFound,
			[ 'POST ' + LISTS_ROUTE ]: ( body ) => ok( { id: LIST_ID, ...body } ),
			[ 'PUT ' + itemsRoute ]: () => ok( { operation_id: 'op1' } ),
			[ operationRoute ]: () => ok( { id: 'op1', status: ++polls < 2 ? 'running' : 'completed' } ),
			[ 'PUT ' + REDIRECT_ENTRYPOINT ]: ( body ) => ok( { id: ACCOUNT_RULESET, rules: body.rules } ),
		} );
		let response = await change( ON );
		assert.equal( response.status, 200 );
		let data = await response.json();
		assert.deepEqual( data.result, { before: OFF, after: ON, modifiedOn: null, timeRemaining: null, created: true, pending: false, target: 'https://example.cz/', expressionUpdated: false } );
		assert.deepEqual( calls.find( ( item ) => item.key === 'POST ' + LISTS_ROUTE ).body, { name: LIST_NAME, kind: 'redirect', description: PAGES_REDIRECT.listDescription } );
		assert.deepEqual( calls.find( ( item ) => item.key === 'PUT ' + itemsRoute ).body, [ redirectItem( PROJECT, 'example.cz' ) ] );
		assert.equal( polls, 2 );
		assert.deepEqual( calls.at( -1 ).body, { rules: [ redirectRule( LIST_NAME ) ] } );

		// seznam se stejnou položkou a vypnuté pravidlo → jen zapnout pravidlo (výraz upravený v Cloudflare zůstane, když vynechává všechna API pro WordPress)
		const CUSTOM_EXPRESSION = redirectExpression( LIST_NAME ) + ' and not ip.src in {192.0.2.1}';
		const disabled = { ...redirectRule( LIST_NAME ), id: 'r7', enabled: false, expression: CUSTOM_EXPRESSION, version: '2' };
		calls = mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
			[ 'GET ' + itemsRoute ]: () => ok( [ { redirect: { ...redirectItem( PROJECT, 'example.cz' ).redirect, target_url: 'https://example.cz' } } ] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ disabled ] } ),
			[ `PATCH /accounts/${ ACCOUNT }/rulesets/${ ACCOUNT_RULESET }/rules/r7` ]: () => ok( { id: ACCOUNT_RULESET } ),
		} );
		data = await ( await change( ON ) ).json();
		assert.equal( data.result.created, false );
		assert.equal( data.result.expressionUpdated, false );
		assert.deepEqual( calls.filter( ( item ) => !item.key.startsWith( 'GET ' ) ).map( ( item ) => item.key ), [ `PATCH /accounts/${ ACCOUNT }/rulesets/${ ACCOUNT_RULESET }/rules/r7` ] );
		assert.deepEqual( calls.at( -1 ).body, { enabled: true, action: 'redirect', expression: CUSTOM_EXPRESSION, description: disabled.description, ref: disabled.ref, action_parameters: disabled.action_parameters } );

		// [2026-12-09] zapnuté pravidlo se starším výrazem (bez /api/upload-notify) → Opravit přesměrování výraz přepíše, seznam zůstane
		const stale = { ...disabled, enabled: true, expression: redirectExpression( LIST_NAME ).replace( ' "/api/upload-notify"', '' ) };
		calls = mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
			[ 'GET ' + itemsRoute ]: () => ok( [ redirectItem( PROJECT, 'example.cz' ) ] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ stale ] } ),
			[ `PATCH /accounts/${ ACCOUNT }/rulesets/${ ACCOUNT_RULESET }/rules/r7` ]: () => ok( { id: ACCOUNT_RULESET } ),
		} );
		data = await ( await change( ON ) ).json();
		assert.deepEqual( [ data.result.before, data.result.after, data.result.created, data.result.expressionUpdated ], [ ON, ON, false, true ] );
		assert.deepEqual( calls.filter( ( item ) => !item.key.startsWith( 'GET ' ) ).map( ( item ) => item.key ), [ `PATCH /accounts/${ ACCOUNT }/rulesets/${ ACCOUNT_RULESET }/rules/r7` ] );
		assert.deepEqual( calls.at( -1 ).body, { enabled: true, expression: redirectExpression( LIST_NAME ), action: 'redirect', description: stale.description, ref: stale.ref, action_parameters: stale.action_parameters } );

		// zapnuté pravidlo, položka míří jinam → přepíše se jen seznam; operace nedoběhne → pending
		OPERATION_POLL.attempts = 2;
		calls = mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
			[ 'GET ' + itemsRoute ]: () => ok( [ redirectItem( PROJECT, 'stara.example.cz' ) ] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ { ...disabled, enabled: true } ] } ),
			[ 'PUT ' + itemsRoute ]: () => ok( { operation_id: 'op1' } ),
			[ operationRoute ]: () => ok( { status: 'pending' } ),
		} );
		data = await ( await change( ON ) ).json();
		assert.deepEqual( [ data.result.before, data.result.after, data.result.pending ], [ ON, ON, true ] );
		assert.deepEqual( calls.filter( ( item ) => !item.key.startsWith( 'GET ' ) ).map( ( item ) => item.key ), [ 'PUT ' + itemsRoute ] );

		// zápis do seznamu selže
		mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
			[ 'GET ' + itemsRoute ]: () => ok( [] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: notFound,
			[ 'PUT ' + itemsRoute ]: () => ok( { operation_id: 'op1' } ),
			[ operationRoute ]: () => ok( { status: 'failed', error: 'invalid source_url' } ),
		} );
		response = await change( ON );
		assert.equal( response.status, 502 );
		assert.deepEqual( await response.json(), { error: ZONE_ERRORS.OPERATION_FAILED, message: 'Cloudflare zápis do seznamu přesměrování nedokončil: invalid source_url.' } );

		// vypnutí: jen enabled false (seznam zůstane); jde i bez adresy webu v tokenu
		calls = mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [ { id: LIST_ID, name: LIST_NAME, kind: 'redirect' } ] ),
			[ 'GET ' + itemsRoute ]: () => ok( [ redirectItem( PROJECT, 'example.cz' ) ] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET, rules: [ { ...disabled, enabled: true } ] } ),
			[ `PATCH /accounts/${ ACCOUNT }/rulesets/${ ACCOUNT_RULESET }/rules/r7` ]: () => ok( { id: ACCOUNT_RULESET } ),
		} );
		data = await ( await change( OFF, {} ) ).json();
		assert.deepEqual( [ data.result.before, data.result.after ], [ ON, OFF ] );
		assert.equal( calls.at( -1 ).body.enabled, false );

		// zapnout jen s adresou webu, která je vlastní doménou projektu (i mimo zóny účtu)
		calls = mockApi( { [ DOMAINS_ROUTE ]: domains } );
		for ( const claims of [ {}, { site: 'cizi-web.cz' }, { site: 'projekt.pages.dev' } ] ) {
			response = await change( ON, claims );
			assert.equal( response.status, 400, JSON.stringify( claims ) );
			assert.equal( ( await response.json() ).error, ZONE_ERRORS.NO_SITE );
		}
		assert.ok( calls.every( ( item ) => item.key === DOMAINS_ROUTE ) );
		mockApi( {
			[ DOMAINS_ROUTE ]: domains,
			[ 'GET ' + LISTS_ROUTE ]: () => ok( [] ),
			[ 'GET ' + REDIRECT_ENTRYPOINT ]: notFound,
			[ 'POST ' + LISTS_ROUTE ]: () => ok( { id: LIST_ID } ),
			[ 'PUT ' + itemsRoute ]: () => ok( {} ),
			[ 'PUT ' + REDIRECT_ENTRYPOINT ]: () => ok( { id: ACCOUNT_RULESET } ),
		} );
		data = await ( await change( ON, { site: 'web.jinde.cz' } ) ).json();
		assert.equal( data.result.target, 'https://web.jinde.cz/' );
	} finally {
		Object.assign( OPERATION_POLL, original );
	}
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-08] Bezpečnostní hlavičky: HSTS, frame-ancestors, Permissions-Policy

test( 'hlavičky: hodnoty HSTS, frame-ancestors a Permissions-Policy, pravidla', () => {
	assert.deepEqual( parseHsts( 'max-age=15552000' ), { maxAge: 15552000, includeSubdomains: false, preload: false } );
	assert.deepEqual( parseHsts( 'max-age=31536000; includeSubDomains; preload' ), { maxAge: 31536000, includeSubdomains: true, preload: true } );
	assert.deepEqual( parseHsts( 'max-age=0' ), { maxAge: 0, includeSubdomains: false, preload: false } );
	for ( const value of [ '', OFF, 'max-age=86400', 'max-age=15552000; preload', 'max-age=15552000; includeSubDomains; preload', 'max-age=31536000; preload', 'max-age=31536000;includeSubDomains', 'max-age=31536000; includesubdomains', 'max-age=31536000; preload; includeSubDomains', 'max-age=031536000', ' max-age=0', 'max-age=0\n', 42, null ] ) {
		assert.equal( parseHsts( value ), null, JSON.stringify( value ) );
	}
	for ( const maxAge of HSTS_MAX_AGES ) {
		assert.equal( hstsValue( parseHsts( 'max-age=' + maxAge ) ), 'max-age=' + maxAge );
	}
	assert.ok( HSTS_MAX_AGES.includes( HSTS_PRELOAD_MIN_AGE ) );
	assert.equal( hstsValueOf( { enabled: true, max_age: 63072000, include_subdomains: true, preload: false, nosniff: true } ), 'max-age=63072000; includeSubDomains', 'doba nastavená jinde se ukáže, jak je' );
	assert.equal( hstsValueOf( { enabled: false, max_age: 31536000 } ), OFF );
	assert.equal( hstsValueOf( undefined ), OFF );

	for ( const value of [ '\'none\'', '\'self\'', '\'self\' https://example.com', 'https:', '*.example.com https://*.example.cz:443 http://localhost:8080', 'https://example.com/cesta/ *' ] ) {
		assert.equal( parseFrameAncestors( value ), value, value );
	}
	for ( const value of [ '', '\'none\' \'self\'', 'self', 'none', OFF, HEADER_CUSTOM, '\'self\'  https://example.com', ' \'self\'', '\'self\';script-src *', 'https://a.cz,https://b.cz', '\'unsafe-inline\'', '\'self\' \'self\'', 'https://example.com https://EXAMPLE.com', 'https://exa mple.com', '"https://example.com"', 'x'.repeat( HEADER_VALUE_MAX_LENGTH ) + '.cz' ] ) {
		assert.equal( parseFrameAncestors( value ), null, JSON.stringify( value ) );
	}

	for ( const value of [ 'camera=()', 'camera=(), microphone=(), geolocation=(self "https://mapy.cz"), fullscreen=*', 'web-share=(self "https://*.example.com:8443")' ] ) {
		assert.equal( parsePermissionsPolicy( value ), value, value );
	}
	for ( const value of [ '', OFF, HEADER_CUSTOM, 'camera', 'camera=none', 'camera=(), camera=(self)', 'camera=(),microphone=()', 'camera=( )', 'camera=(self  "https://a.cz")', 'camera=(https://a.cz)', 'camera=("http://a.cz/cesta")', 'camera=(*)', 'Camera=()', 'camera=();report-to=x', 'camera=(), ', 'interest-cohort=()\r\nSet-Cookie: x=1' ] ) {
		assert.equal( parsePermissionsPolicy( value ), null, JSON.stringify( value ) );
	}

	const frame = headerRule( 'frame_ancestors', '\'self\'' );
	assert.deepEqual( frame, {
		ref: HEADER_RULES.frame_ancestors.ref,
		description: HEADER_RULES.frame_ancestors.description,
		expression: HEADER_RULE_EXPRESSION,
		action: 'rewrite',
		action_parameters: { headers: { 'Content-Security-Policy': { operation: 'add', value: 'frame-ancestors \'self\'' } } }, // add: politika webu (nonce) zůstane
		enabled: true,
	} );
	assert.deepEqual( headerRule( 'permissions_policy', 'camera=()' ).action_parameters, { headers: { 'Permissions-Policy': { operation: 'set', value: 'camera=()' } } } );
	assert.deepEqual( headerStateOf( 'frame_ancestors', frame ), { value: '\'self\'', config: '\'self\'', raw: 'frame-ancestors \'self\'', customized: false } );
	assert.equal( headerStateOf( 'frame_ancestors', { ...frame, enabled: false } ).value, OFF );
	assert.equal( headerStateOf( 'frame_ancestors', { ...frame, enabled: false } ).config, '\'self\'', 'vypnuté pravidlo předvyplní formulář' );
	assert.deepEqual( headerStateOf( 'frame_ancestors', undefined ), { value: OFF, config: null, raw: null, customized: false } );
	for ( const changed of [
		{ ...frame, expression: '(http.host eq "example.cz")' },
		{ ...frame, action_parameters: { headers: { 'content-security-policy': { operation: 'set', value: 'frame-ancestors \'self\'' } } } },
		{ ...frame, action_parameters: { headers: { 'Content-Security-Policy': { operation: 'add', value: 'frame-ancestors \'self\'; upgrade-insecure-requests' } } } },
		{ ...frame, action_parameters: { headers: { 'Content-Security-Policy': { operation: 'add', value: 'frame-ancestors \'self\'' }, 'X-Frame-Options': { operation: 'set', value: 'SAMEORIGIN' } } } },
		{ ...frame, action_parameters: { headers: { 'Content-Security-Policy': { operation: 'add', expression: 'to_string(1)' } } } },
	] ) {
		assert.equal( headerStateOf( 'frame_ancestors', changed ).value, HEADER_CUSTOM, JSON.stringify( changed ) );
	}
	assert.equal( headerStateOf( 'frame_ancestors', { ...frame, action_parameters: { headers: { 'content-security-policy': { operation: 'add', value: 'frame-ancestors https://a.cz' } } } } ).value, 'https://a.cz', 'název hlavičky bez ohledu na velikost písmen' );

	assert.equal( isAllowedChange( { setting: 'strict_transport_security', value: 'max-age=2592000; includeSubDomains' } ), true );
	assert.equal( isAllowedChange( { setting: 'strict_transport_security', value: OFF } ), true );
	assert.equal( isAllowedChange( { setting: 'strict_transport_security', value: 'max-age=86400' } ), false );
	assert.equal( isAllowedChange( { setting: 'frame_ancestors', value: '\'self\' https://example.com' } ), true );
	assert.equal( isAllowedChange( { setting: 'frame_ancestors', value: HEADER_CUSTOM } ), false );
	assert.equal( isAllowedChange( { setting: 'permissions_policy', value: 'camera=(), microphone=()' } ), true );
	assert.equal( isAllowedChange( { setting: 'permissions_policy', value: '\'self\'' } ), false, 'hodnota jiné hlavičky' );
	assert.equal( isAllowedChange( { setting: 'frame_ancestors', value: 'camera=()' } ), false );
	assert.equal( isAllowedChange( { setting: 'frame_ancestors', value: '\'self\'', replace: FOREIGN_RULE } ), false, 'nahradit jde jen u rate limiting' );
	assert.equal( SETTINGS.strict_transport_security.kind, KINDS.HSTS );
	assert.deepEqual( Object.keys( HEADER_RULES ).sort(), Object.entries( SETTINGS ).filter( ( [ , definition ] ) => definition.kind === KINDS.RESPONSE_HEADER ).map( ( [ id ] ) => id ).sort() );
} );

test( 'GET: hlavičky – HSTS, pravidlo nástroje, upravené pravidlo, cizí pravidlo se stejnou hlavičkou', async () => {
	const permissions = { ...headerRule( 'permissions_policy', 'camera=(), microphone=()' ), id: 'h1', last_updated: '2026-12-08T09:00:00Z' };
	const frame = { ...headerRule( 'frame_ancestors', '\'none\'' ), id: 'h2', expression: '(http.host eq "example.cz")' };
	const foreign = { id: 'h3', description: 'Vlastní CSP', expression: 'true', action: 'rewrite', action_parameters: { headers: { 'content-security-policy': { operation: 'set', value: 'default-src \'self\'' } } }, enabled: false };
	const unrelated = { id: 'h4', description: 'Server', expression: 'true', action: 'rewrite', action_parameters: { headers: { 'X-Powered-By': { operation: 'remove' } } } };
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET /zones/${ ZONE }` ]: () => ok( { name: 'example.cz', plan: { legacy_id: 'free' } } ),
		[ `GET /zones/${ ZONE }/settings` ]: () => ok( [ { id: HSTS_SETTING, value: { strict_transport_security: { enabled: true, max_age: 15552000, include_subdomains: true, preload: false, nosniff: true } }, editable: true, modified_on: '2026-12-08T08:00:00Z' } ] ),
		[ `GET /zones/${ ZONE }/bot_management` ]: () => ok( {} ),
		[ `GET /zones/${ ZONE }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint` ]: notFound,
		[ 'GET ' + RATE_LIMIT_ENTRYPOINT ]: notFound,
		...noRedirect,
		[ 'GET ' + HEADERS_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ unrelated, permissions, frame, foreign ] } ),
	} );
	const values = ( await ( await call( 'GET', claimsOf() ) ).json() ).cloudflare.zones.items[ 0 ].values;
	assert.deepEqual( values.strict_transport_security, {
		value: 'max-age=15552000; includeSubDomains',
		editable: true,
		modifiedOn: '2026-12-08T08:00:00Z',
		timeRemaining: null,
		config: { maxAge: 15552000, includeSubdomains: true, preload: false },
		nosniff: true,
	} );
	assert.deepEqual( values.permissions_policy, {
		value: 'camera=(), microphone=()',
		editable: true,
		modifiedOn: '2026-12-08T09:00:00Z',
		timeRemaining: null,
		exists: true,
		customized: false,
		config: 'camera=(), microphone=()',
		raw: null,
		others: [],
	} );
	assert.equal( values.frame_ancestors.value, HEADER_CUSTOM, 'výraz upravený v administraci Cloudflare' );
	assert.equal( values.frame_ancestors.raw, 'frame-ancestors \'none\'' );
	assert.equal( values.frame_ancestors.config, '\'none\'' );
	assert.deepEqual( values.frame_ancestors.others, [ { id: 'h3', description: 'Vlastní CSP', operation: 'set', enabled: false } ] );
	assert.equal( calls.filter( ( item ) => !item.key.startsWith( 'GET ' ) ).length, 0, 'GET nic nemění' );

	const disabled = shapeValues( { settings: { items: [ { id: HSTS_SETTING, value: { strict_transport_security: { enabled: false, max_age: 2592000, include_subdomains: true } } } ] }, bots: { config: {} }, rules: { rules: [] } } );
	assert.equal( disabled.strict_transport_security.value, OFF );
	assert.deepEqual( disabled.strict_transport_security.config, { maxAge: 2592000, includeSubdomains: true, preload: false }, 'formulář předvyplní poslední nastavení' );
	assert.equal( disabled.frame_ancestors.value, OFF, 'bez části headers = bez pravidla' );
} );

test( 'POST: HSTS – zapnutí se zachováním nosniff, změna, vypnutí', async () => {
	const path = `/zones/${ ZONE }/settings/${ HSTS_SETTING }`;
	let current = { enabled: false, max_age: 0, include_subdomains: false, preload: false, nosniff: true };
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + path ]: () => ok( { id: HSTS_SETTING, value: { strict_transport_security: current } } ),
		[ 'PATCH ' + path ]: ( body ) => {
			current = { ...body.value.strict_transport_security };
			return ok( { id: HSTS_SETTING, value: { strict_transport_security: current }, modified_on: '2026-12-08T10:00:00Z' } );
		},
	} );
	const change = ( value ) => call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'strict_transport_security', value } } ) );

	let data = await ( await change( 'max-age=2592000' ) ).json();
	assert.deepEqual( data.result, { before: OFF, after: 'max-age=2592000', modifiedOn: '2026-12-08T10:00:00Z', timeRemaining: null, created: false } );
	assert.deepEqual( calls.at( -1 ).body, { value: { strict_transport_security: { enabled: true, max_age: 2592000, include_subdomains: false, preload: false, nosniff: true } } } );

	data = await ( await change( 'max-age=31536000; includeSubDomains; preload' ) ).json();
	assert.equal( data.result.before, 'max-age=2592000' );
	assert.equal( data.result.after, 'max-age=31536000; includeSubDomains; preload' );

	data = await ( await change( OFF ) ).json();
	assert.equal( data.result.after, OFF );
	assert.deepEqual( calls.at( -1 ).body.value.strict_transport_security, { enabled: false, max_age: 31536000, include_subdomains: true, preload: true, nosniff: true }, 'vypnutí nechá dobu i příznaky' );

	const before = calls.length;
	for ( const value of [ 'max-age=86400', 'max-age=2592000; preload', HEADER_CUSTOM ] ) {
		const refused = await change( value );
		assert.equal( refused.status, 400, value );
		assert.equal( ( await refused.json() ).error, ZONE_ERRORS.NOT_ALLOWED, value );
	}
	assert.equal( calls.length, before, 'nepovolená hodnota API nevolá' );
} );

test( 'POST: hlavičky – založení sady, přidání pravidla, úprava, vypnutí', async () => {
	const change = ( setting, value ) => call( 'POST', claimsOf( { change: { zone: ZONE, setting, value } } ) );

	// zóna pravidla hlaviček nemá → sada vznikne s jediným pravidlem
	let calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + HEADERS_ENTRYPOINT ]: notFound,
		[ 'PUT ' + HEADERS_ENTRYPOINT ]: ( body ) => ok( { id: RULESET, rules: body.rules } ),
	} );
	let data = await ( await change( 'frame_ancestors', '\'self\'' ) ).json();
	assert.deepEqual( data.result, { before: OFF, after: '\'self\'', modifiedOn: null, timeRemaining: null, created: true } );
	assert.deepEqual( calls.at( -1 ).body, { rules: [ headerRule( 'frame_ancestors', '\'self\'' ) ] } );

	// sada je (cizí pravidlo) → pravidlo se přidá na konec
	const foreign = { id: 'h9', ref: 'cizi', expression: 'true', action: 'rewrite', action_parameters: { headers: { 'X-Robots-Tag': { operation: 'set', value: 'noai' } } } };
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + HEADERS_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ foreign ] } ),
		[ `POST /zones/${ ZONE }/rulesets/${ RULESET }/rules` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await change( 'permissions_policy', 'camera=(), geolocation=()' ) ).json();
	assert.equal( data.result.created, true );
	assert.deepEqual( calls.at( -1 ).body, headerRule( 'permissions_policy', 'camera=(), geolocation=()' ) );
	assert.ok( !calls.some( ( item ) => item.key.startsWith( 'PUT' ) ), 'cizí pravidla zůstanou' );

	// pravidlo je (upravené v Cloudflare, vypnuté) → změna přepíše celé pravidlo; vypnutí jen vypne
	const ours = { ...headerRule( 'permissions_policy', 'camera=()' ), id: 'h1', expression: '(http.host eq "example.cz")', enabled: false };
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + HEADERS_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ foreign, ours ] } ),
		[ `PATCH /zones/${ ZONE }/rulesets/${ RULESET }/rules/h1` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await change( 'permissions_policy', 'camera=(), microphone=()' ) ).json();
	assert.deepEqual( data.result, { before: OFF, after: 'camera=(), microphone=()', modifiedOn: null, timeRemaining: null, created: false } );
	assert.deepEqual( calls.at( -1 ).body, headerRule( 'permissions_policy', 'camera=(), microphone=()' ) );

	const enabled = { ...headerRule( 'permissions_policy', 'camera=()' ), id: 'h1', last_updated: 'x' };
	calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + HEADERS_ENTRYPOINT ]: () => ok( { id: RULESET, rules: [ enabled ] } ),
		[ `PATCH /zones/${ ZONE }/rulesets/${ RULESET }/rules/h1` ]: () => ok( { id: RULESET } ),
	} );
	data = await ( await change( 'permissions_policy', OFF ) ).json();
	assert.deepEqual( data.result, { before: 'camera=()', after: OFF, modifiedOn: null, timeRemaining: null, created: false } );
	const { id, last_updated, ...kept } = enabled; // eslint-disable-line no-unused-vars
	assert.deepEqual( calls.at( -1 ).body, { ...kept, enabled: false }, 'výraz a hlavička zůstanou' );

	// vypnout pravidlo, které není → nic
	calls = mockApi( { [ DOMAINS_ROUTE ]: domains, [ 'GET ' + HEADERS_ENTRYPOINT ]: notFound } );
	data = await ( await change( 'frame_ancestors', OFF ) ).json();
	assert.equal( data.result.after, OFF );
	assert.equal( calls.length, 2 );

	// chybí oprávnění Transform Rules → 502 s textem API
	mockApi( { [ DOMAINS_ROUTE ]: domains, [ 'GET ' + HEADERS_ENTRYPOINT ]: () => failure( 403, 'Authentication error' ) } );
	const refused = await change( 'frame_ancestors', '\'self\'' );
	assert.equal( refused.status, 502 );
	assert.equal( ( await refused.json() ).message, 'Authentication error' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-09] E-mail na doméně (Email Routing)

const EMAIL_BASE = `/zones/${ ZONE }/email/routing`;
const ADDRESSES = `/accounts/${ ACCOUNT }/email/routing/addresses`;
const RULE_ID = '1'.repeat( 32 );
const DESTINATION_ID = '2'.repeat( 32 );
const routingSettings = ( extra = {} ) => ( { id: 'x', name: 'example.cz', enabled: true, status: 'ready', support_subaddress: false, modified: '2026-12-01T10:00:00Z', ...extra } );
const forwardRule = ( address, destination, extra = {} ) => ( { id: RULE_ID, name: 'Pravidlo', enabled: true, priority: 0, matchers: [ { type: 'literal', field: 'to', value: address } ], actions: [ { type: 'forward', value: [ destination ] } ], ...extra } );
const catchAllRule = ( extra = {} ) => ( { id: 'c'.repeat( 32 ), name: 'Catch-All', enabled: false, matchers: [ { type: 'all' } ], actions: [ { type: 'drop' } ], ...extra } );

test( 'e-mail: hodnoty voleb, údaj target v tokenu, povolené změny', () => {
	const LONG_EMAIL = 'a'.repeat( 64 ) + '@' + [ 'b', 'c', 'd', 'e' ].map( ( letter ) => letter.repeat( 60 ) ).join( '.' ) + '.cz';
	assert.ok( LONG_EMAIL.length > 254 );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_CATCH_ALL, OFF ), { action: OFF } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_CATCH_ALL, 'drop' ), { action: 'drop' } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_CATCH_ALL, 'forward ja@gmail.com' ), { action: 'forward', destination: 'ja@gmail.com' } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_RULE, 'forward info@example.cz ja+web@gmail.com' ), { action: 'forward', address: 'info@example.cz', destination: 'ja+web@gmail.com' } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_RULE, 'drop spam@example.cz' ), { action: 'drop', address: 'spam@example.cz' } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_RULE, OFF, RULE_ID ), { action: OFF } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_RULE, 'forward ja@gmail.com', RULE_ID ), { action: 'forward', destination: 'ja@gmail.com' } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_DESTINATION, 'add ja@gmail.com' ), { action: 'add', destination: 'ja@gmail.com' } );
	assert.deepEqual( parseEmailValue( KINDS.EMAIL_DESTINATION, 'delete', DESTINATION_ID ), { action: 'delete' } );
	for ( const [ kind, value, target ] of [
		[ KINDS.EMAIL_CATCH_ALL, 'forward', '' ],
		[ KINDS.EMAIL_CATCH_ALL, 'forward a@b.cz c@d.cz', '' ], // catch-all jen na jednu adresu
		[ KINDS.EMAIL_CATCH_ALL, 'drop', RULE_ID ],
		[ KINDS.EMAIL_CATCH_ALL, 'forward Ja@Gmail.com', '' ], // velká písmena převede WordPress
		[ KINDS.EMAIL_RULE, 'forward info+x@example.cz ja@gmail.com', '' ], // + odděluje subaddressing
		[ KINDS.EMAIL_RULE, 'forward .info@example.cz ja@gmail.com', '' ],
		[ KINDS.EMAIL_RULE, 'on', '' ],
		[ KINDS.EMAIL_RULE, 'delete', '' ],
		[ KINDS.EMAIL_RULE, 'forward info@example.cz ja@gmail.com', RULE_ID ],
		[ KINDS.EMAIL_RULE, 'forward  ja@gmail.com', RULE_ID ],
		[ KINDS.EMAIL_DESTINATION, 'add ja@gmail', '' ],
		[ KINDS.EMAIL_DESTINATION, 'delete', '' ],
		[ KINDS.EMAIL_DESTINATION, 'add ja@gmail.com', DESTINATION_ID ],
		[ KINDS.EMAIL_DESTINATION, 'add ' + LONG_EMAIL, '' ], // přes 254 znaků
		[ KINDS.EMAIL_DNS, 'on', '' ],
	] ) {
		assert.equal( parseEmailValue( kind, value, target ), null, `${ kind } ${ value } ${ target }` );
	}

	const iat = 1_800_000_000;
	assert.equal( changeOf( { iat, exp: iat + 120, change: { zone: ZONE, setting: 'email_rules', value: OFF, target: RULE_ID } } ).target, RULE_ID );
	assert.throws( () => changeOf( { iat, exp: iat + 120, change: { zone: ZONE, setting: 'email_rules', value: OFF, target: '../x' } } ), ( error ) => error.code === ZONE_ERRORS.NO_CHANGE );

	assert.ok( isAllowedChange( { setting: 'email_routing', value: ON } ) );
	assert.ok( isAllowedChange( { setting: 'email_rules', value: 'delete', target: RULE_ID } ) );
	assert.ok( isAllowedChange( { setting: 'email_destinations', value: 'add ja@gmail.com' } ) );
	assert.ok( !isAllowedChange( { setting: 'email_routing', value: ON, target: RULE_ID } ), 'target jen u seznamů' );
	assert.ok( !isAllowedChange( { setting: 'email_catch_all', value: 'drop', target: RULE_ID } ) );
	assert.ok( !isAllowedChange( { setting: 'email_dns', value: '' } ), 'jen ke čtení' );
	assert.ok( !isAllowedChange( { setting: 'email_activity', value: '' } ) );
	assert.ok( !isAllowedChange( { setting: 'email_rules', value: 'drop spam@example.cz', replace: FOREIGN_RULE } ) );

	assert.equal( catchAllValueOf( catchAllRule() ), OFF );
	assert.equal( catchAllValueOf( catchAllRule( { enabled: true } ) ), 'drop' );
	assert.equal( catchAllValueOf( catchAllRule( { enabled: true, actions: [ { type: 'forward', value: [ 'Ja@Gmail.com' ] } ] } ) ), 'forward ja@gmail.com' );
	assert.equal( catchAllValueOf( catchAllRule( { enabled: true, actions: [ { type: 'worker', value: [ 'muj-worker' ] } ] } ) ), 'custom' );
	assert.equal( catchAllValueOf( catchAllRule( { enabled: true, actions: [ { type: 'forward', value: [ 'a@b.cz', 'c@d.cz' ] } ] } ) ), 'custom' );
	assert.deepEqual( emailRuleOf( { tag: RULE_ID, matchers: [ { type: 'literal', field: 'to', value: 'Info@Example.cz' } ], actions: [ { type: 'drop' } ], enabled: false } ), { id: RULE_ID, address: 'info@example.cz', action: 'drop', destinations: [], enabled: false, name: '' } );
	assert.equal( emailRuleOf( { id: RULE_ID, matchers: [ { type: 'literal', field: 'from', value: 'x@y.cz' } ], actions: [] } ).address, null, 'jiná podmínka než adresa příjemce' );
} );

test( 'GET: e-mail – Email Routing, vlastní adresy po stránkách, catch-all, cílové adresy, záznamy DNS', async () => {
	const pages = [];
	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET ${ EMAIL_BASE }` ]: () => ok( routingSettings( { support_subaddress: true } ) ),
		[ `GET ${ EMAIL_BASE }/dns` ]: () => ok( [ { type: 'MX', name: 'example.cz', content: 'route1.mx.cloudflare.net', priority: 13, ttl: 1 }, { type: 'TXT', name: 'example.cz', content: 'v=spf1 include:_spf.mx.cloudflare.net ~all', ttl: 1 } ] ),
		[ `GET ${ EMAIL_BASE }/rules` ]: ( body, url ) => {
			pages.push( url.searchParams.get( 'page' ) + '/' + url.searchParams.get( 'per_page' ) );
			const page = Number( url.searchParams.get( 'page' ) );
			const count = page === 1 ? EMAIL_PER_PAGE : 2; // první stránka plná → nástroj si řekne o další
			return ok( Array.from( { length: count }, ( _, index ) => forwardRule( `a${ page }-${ index }@example.cz`, 'ja@gmail.com', { id: String( page * 100 + index ).padStart( 32, '0' ) } ) ).concat( page === 2 ? [ catchAllRule() ] : [] ) );
		},
		[ `GET ${ EMAIL_BASE }/rules/catch_all` ]: () => ok( catchAllRule( { enabled: true, actions: [ { type: 'forward', value: [ 'ja@gmail.com' ] } ] } ) ),
		[ `GET ${ ADDRESSES }` ]: () => ok( [ { id: DESTINATION_ID, email: 'Ja@Gmail.com', verified: '2026-12-01T09:00:00Z', created: '2026-12-01T08:00:00Z' }, { id: '3'.repeat( 32 ), email: 'novy@seznam.cz', verified: null } ] ),
	} );
	const zone = ( await ( await call( 'GET', claimsOf() ) ).json() ).cloudflare.zones.items[ 0 ];
	assert.deepEqual( pages, [ `1/${ EMAIL_PER_PAGE }`, `2/${ EMAIL_PER_PAGE }` ] );
	assert.deepEqual( zone.values.email_routing, { value: ON, editable: true, modifiedOn: '2026-12-01T10:00:00Z', timeRemaining: null, status: 'ready', domain: 'example.cz' } );
	assert.equal( zone.values.email_subaddressing.value, ON );
	assert.equal( zone.values.email_catch_all.value, 'forward ja@gmail.com' );
	assert.equal( zone.values.email_catch_all.enabled, true );
	assert.equal( zone.values.email_rules.items.length, EMAIL_PER_PAGE + 2, 'catch-all v seznamu vlastních adres není' );
	assert.equal( zone.values.email_rules.truncated, false );
	assert.equal( zone.values.email_rules.domain, 'example.cz' );
	assert.deepEqual( zone.values.email_rules.items[ 0 ], { id: '100'.padStart( 32, '0' ), address: 'a1-0@example.cz', action: 'forward', destinations: [ 'ja@gmail.com' ], enabled: true, name: 'Pravidlo' } );
	assert.deepEqual( zone.values.email_destinations.items, [
		{ id: DESTINATION_ID, email: 'ja@gmail.com', verified: '2026-12-01T09:00:00Z', created: '2026-12-01T08:00:00Z' },
		{ id: '3'.repeat( 32 ), email: 'novy@seznam.cz', verified: null, created: null },
	] );
	assert.deepEqual( zone.values.email_dns.records[ 0 ], { type: 'MX', name: 'example.cz', content: 'route1.mx.cloudflare.net', priority: 13, ttl: 1 } );
	assert.equal( zone.values.email_dns.editable, false );
	assert.equal( zone.values.email_activity.editable, false );

	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET ${ EMAIL_BASE }` ]: () => ok( routingSettings( { enabled: false, status: 'unconfigured' } ) ),
		[ `GET ${ EMAIL_BASE }/dns` ]: () => ok( [] ),
		[ `GET ${ EMAIL_BASE }/rules` ]: () => ok( Array.from( { length: EMAIL_PER_PAGE }, ( _, index ) => forwardRule( `b${ index }@example.cz`, 'ja@gmail.com' ) ) ), // pořád plné stránky
		[ `GET ${ EMAIL_BASE }/rules/catch_all` ]: () => failure( 403, 'Authentication error' ), // token bez Email Routing Rules
		[ `GET ${ ADDRESSES }` ]: () => failure( 403, 'Authentication error' ), // token bez Email Routing Addresses
	} );
	const limited = ( await ( await call( 'GET', claimsOf() ) ).json() ).cloudflare.zones.items[ 0 ];
	assert.equal( limited.values.email_routing.value, OFF );
	assert.equal( limited.values.email_routing.status, 'unconfigured' );
	assert.equal( limited.values.email_rules.items.length, EMAIL_PER_PAGE * EMAIL_MAX_PAGES );
	assert.equal( limited.values.email_rules.truncated, true );
	assert.equal( limited.values.email_catch_all.error.message, 'Authentication error' );
	assert.equal( limited.values.email_destinations.error.message, 'Authentication error' );

	const values = shapeValues( { settings: { items: [] }, bots: { config: {} }, rules: { rules: [] } } );
	assert.equal( values.email_routing.error.code, ZONE_ERRORS.UNAVAILABLE, 'bez části email = nejde zjistit' );
} );

test( 'POST: e-mail – Email Routing zapnout a vypnout, subaddressing, catch-all', async () => {
	let settings = routingSettings( { enabled: false } );
	let catchAll = catchAllRule( { actions: [ { type: 'worker', value: [ 'muj-worker' ] } ] } );
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET ${ EMAIL_BASE }` ]: () => ok( settings ),
		[ `POST ${ EMAIL_BASE }/dns` ]: () => ok( settings = { ...settings, enabled: true } ),
		[ `DELETE ${ EMAIL_BASE }/dns` ]: () => ok( settings = { ...settings, enabled: false } ),
		[ `PATCH ${ EMAIL_BASE }` ]: ( body ) => ok( settings = { ...settings, ...body } ),
		[ `GET ${ EMAIL_BASE }/rules/catch_all` ]: () => ok( catchAll ),
		[ `PUT ${ EMAIL_BASE }/rules/catch_all` ]: ( body ) => ok( catchAll = { ...catchAll, ...body } ),
	} );
	const post = async ( setting, value ) => ( await call( 'POST', claimsOf( { change: { zone: ZONE, setting, value } } ) ) ).json();

	assert.deepEqual( ( await post( 'email_routing', ON ) ).result, { before: OFF, after: ON, modifiedOn: null, timeRemaining: null, created: false } );
	assert.equal( calls.at( -1 ).key, `POST ${ EMAIL_BASE }/dns` );
	assert.deepEqual( ( await post( 'email_routing', ON ) ).result.after, ON );
	assert.equal( calls.filter( ( item ) => item.key === `POST ${ EMAIL_BASE }/dns` ).length, 1, 'zapnuté se znovu nezapíná' );
	assert.deepEqual( ( await post( 'email_routing', OFF ) ).result.after, OFF );
	assert.equal( calls.at( -1 ).key, `DELETE ${ EMAIL_BASE }/dns` );

	assert.deepEqual( ( await post( 'email_subaddressing', ON ) ).result, { before: OFF, after: ON, modifiedOn: null, timeRemaining: null, created: false } );
	assert.deepEqual( calls.at( -1 ), { key: `PATCH ${ EMAIL_BASE }`, body: { support_subaddress: true } } );

	const forward = await post( 'email_catch_all', 'forward ja@gmail.com' );
	assert.deepEqual( [ forward.result.before, forward.result.after ], [ OFF, 'forward ja@gmail.com' ] );
	assert.deepEqual( calls.at( -1 ).body, { actions: [ { type: 'forward', value: [ 'ja@gmail.com' ] } ], matchers: [ { type: 'all' } ], enabled: true, name: 'Catch-All' } );
	await post( 'email_catch_all', OFF );
	assert.deepEqual( calls.at( -1 ).body.actions, [ { type: 'forward', value: [ 'ja@gmail.com' ] } ], 'vypnutí nechá akci' );
	assert.equal( calls.at( -1 ).body.enabled, false );
	assert.equal( ( await post( 'email_catch_all', 'drop' ) ).result.after, 'drop' );

	const invalid = await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'email_catch_all', value: 'forward neplatna' } } ) );
	assert.equal( invalid.status, 400 );
	assert.equal( ( await invalid.json() ).error, ZONE_ERRORS.NOT_ALLOWED );
} );

test( 'POST: e-mail – vlastní adresy a cílové adresy, neověřená adresa', async () => {
	let rules = [ forwardRule( 'info@example.cz', 'ja@gmail.com' ), catchAllRule() ];
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ `GET ${ EMAIL_BASE }` ]: () => ok( routingSettings() ),
		[ `GET ${ EMAIL_BASE }/rules` ]: () => ok( rules ),
		[ `POST ${ EMAIL_BASE }/rules` ]: ( body ) => body.actions[ 0 ].value?.[ 0 ] === 'neovereny@seznam.cz'
			? failure( 400, 'Destination address not verified', 2054 )
			: ok( { id: '4'.repeat( 32 ), ...body } ),
		[ `GET ${ EMAIL_BASE }/rules/${ RULE_ID }` ]: () => ok( rules[ 0 ] ),
		[ `PUT ${ EMAIL_BASE }/rules/${ RULE_ID }` ]: ( body ) => ok( rules[ 0 ] = { ...rules[ 0 ], ...body } ),
		[ `DELETE ${ EMAIL_BASE }/rules/${ RULE_ID }` ]: () => ok( { id: RULE_ID } ),
		[ `GET ${ EMAIL_BASE }/rules/${ 'c'.repeat( 32 ) }` ]: () => ok( catchAllRule() ),
		[ `POST ${ ADDRESSES }` ]: ( body ) => ok( { id: '5'.repeat( 32 ), email: body.email, verified: null } ),
		[ `GET ${ ADDRESSES }/${ DESTINATION_ID }` ]: () => ok( { id: DESTINATION_ID, email: 'Stary@Gmail.com' } ),
		[ `DELETE ${ ADDRESSES }/${ DESTINATION_ID }` ]: () => ok( { id: DESTINATION_ID } ),
	} );
	const post = async ( setting, value, target ) => call( 'POST', claimsOf( { change: { zone: ZONE, setting, value, ...( target ? { target } : {} ) } } ) );

	const created = await ( await post( 'email_rules', 'forward obchod@example.cz ja@gmail.com' ) ).json();
	assert.deepEqual( created.result, { before: '', after: 'forward obchod@example.cz ja@gmail.com', modifiedOn: null, timeRemaining: null, created: true } );
	assert.deepEqual( calls.at( -1 ), { key: `POST ${ EMAIL_BASE }/rules`, body: { actions: [ { type: 'forward', value: [ 'ja@gmail.com' ] } ], matchers: [ { type: 'literal', field: 'to', value: 'obchod@example.cz' } ], enabled: true, name: EMAIL_RULE_PREFIX + 'obchod@example.cz' } } );

	const otherDomain = await post( 'email_rules', 'drop info@jinde.cz' );
	assert.equal( otherDomain.status, 400 );
	assert.equal( ( await otherDomain.json() ).error, ZONE_ERRORS.EMAIL_DOMAIN );
	const duplicate = await post( 'email_rules', 'drop info@example.cz' );
	assert.equal( ( await duplicate.json() ).error, ZONE_ERRORS.EMAIL_EXISTS );
	const unverified = await post( 'email_rules', 'forward novy@example.cz neovereny@seznam.cz' );
	assert.equal( unverified.status, 400 );
	assert.equal( ( await unverified.json() ).error, ZONE_ERRORS.EMAIL_NOT_VERIFIED );

	const disabled = await ( await post( 'email_rules', OFF, RULE_ID ) ).json();
	assert.deepEqual( [ disabled.result.before, disabled.result.after ], [ ON, OFF ] );
	assert.deepEqual( calls.at( -1 ).body, { actions: [ { type: 'forward', value: [ 'ja@gmail.com' ] } ], matchers: [ { type: 'literal', field: 'to', value: 'info@example.cz' } ], enabled: false, name: 'Pravidlo', priority: 0 }, 'PUT s celým pravidlem' );
	const dropped = await ( await post( 'email_rules', 'drop', RULE_ID ) ).json();
	assert.deepEqual( [ dropped.result.before, dropped.result.after ], [ 'forward ja@gmail.com', 'drop' ] );
	assert.equal( calls.at( -1 ).body.enabled, false, 'změna akce nechá vypnuté pravidlo vypnuté' );
	const deleted = await ( await post( 'email_rules', 'delete', RULE_ID ) ).json();
	assert.deepEqual( [ deleted.result.before, deleted.result.after ], [ 'drop', 'delete' ] );
	assert.equal( calls.at( -1 ).key, `DELETE ${ EMAIL_BASE }/rules/${ RULE_ID }` );
	const catchAll = await post( 'email_rules', OFF, 'c'.repeat( 32 ) );
	assert.equal( catchAll.status, 400, 'catch-all se jako vlastní adresa nemění' );

	const added = await ( await post( 'email_destinations', 'add novy@seznam.cz' ) ).json();
	assert.deepEqual( [ added.result.before, added.result.after, added.result.created ], [ '', 'add novy@seznam.cz', true ] );
	assert.deepEqual( calls.at( -1 ), { key: `POST ${ ADDRESSES }`, body: { email: 'novy@seznam.cz' } } );
	const removed = await ( await post( 'email_destinations', 'delete', DESTINATION_ID ) ).json();
	assert.deepEqual( [ removed.result.before, removed.result.after ], [ 'add stary@gmail.com', 'delete' ] );
	assert.equal( calls.at( -1 ).key, `DELETE ${ ADDRESSES }/${ DESTINATION_ID }` );
} );

test( 'GET ?activity: poslední zprávy Email Routing, jen zóna projektu', async () => {
	let query = '';
	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'POST /graphql' ]: ( body ) => {
			query = body.query;
			return new Response( JSON.stringify( { data: { viewer: { zones: [ { emailRoutingAdaptive: [
				{ datetime: '2026-12-09T08:00:00Z', from: 'odesilatel@firma.cz', to: 'info@example.cz', subject: 'Dotaz\nna objednávku', status: 'delivered', action: 'forward', ruleMatched: RULE_ID, errorDetail: '', spf: 'pass', dkim: 'pass', dmarc: 'pass', isSpam: false },
			] } ] } }, errors: null } ) );
		},
	} );
	const time = Math.floor( Date.now() / 1000 );
	const response = await call( 'GET', claimsOf(), {}, '?activity=' + ZONE );
	assert.equal( response.status, 200 );
	const data = await response.json();
	assert.equal( data.activity.items.length, 1 );
	assert.equal( data.activity.items[ 0 ].subject, 'Dotaz', 'jen první řádek' );
	assert.equal( data.activity.items[ 0 ].status, 'delivered' );
	assert.equal( data.activity.limit, EMAIL_ACTIVITY_LIMIT );
	assert.equal( data.cloudflare, undefined, 'místo stavu voleb' );
	assert.match( query, new RegExp( `zoneTag:"${ ZONE }"` ) );
	assert.match( query, /emailRoutingAdaptive\(filter:\{datetime_geq:"[^"]+",datetime_leq:"[^"]+"\}/ );
	assert.ok( Math.abs( Date.parse( data.activity.from ) / 1000 - ( time - 7 * 86400 ) ) < 5 );
	assert.equal( emailActivityQuery( ZONE, 'a', 'b' ).includes( 'limit:' + EMAIL_ACTIVITY_LIMIT ), true );

	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'POST /graphql' ]: () => new Response( JSON.stringify( { data: { viewer: { zones: [] } }, errors: [ { message: 'not authorized for that account' } ] } ) ),
	} );
	const denied = await ( await call( 'GET', claimsOf(), {}, '?activity=' + ZONE ) ).json();
	assert.equal( denied.activity.error.code, ERRORS.GRAPHQL );
	assert.equal( denied.activity.error.message, 'not authorized for that account' );

	mockApi( { [ DOMAINS_ROUTE ]: domains } );
	const foreign = await call( 'GET', claimsOf(), {}, '?activity=' + OTHER_ZONE );
	assert.equal( foreign.status, 403 );
	assert.equal( ( await foreign.json() ).error, ZONE_ERRORS.FOREIGN_ZONE );
	const bad = await call( 'GET', claimsOf(), {}, '?activity=x' );
	assert.equal( ( await bad.json() ).error, ZONE_ERRORS.BAD_ZONE );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-18] Bezpečnostní přehled (Security Insights)

const SCANS_ROUTE = `/zones/${ ZONE }/security-center/insights/scans`;
const INSIGHTS_ROUTE = `/zones/${ ZONE }/security-center/insights`;

test( 'Security Insights: hodnoty skenu, povolené změny, odkaz „jak opravit“', () => {
	assert.deepEqual( SETTINGS.security_scan.values, [ SECURITY_SCAN_FULL, ...SECURITY_ISSUE_TYPES ] );
	assert.deepEqual( SETTINGS.security_insights.values, [] );
	assert.ok( isAllowedChange( { setting: 'security_scan', value: SECURITY_SCAN_FULL } ) );
	assert.ok( isAllowedChange( { setting: 'security_scan', value: 'insecure_configuration' } ) );
	assert.ok( !isAllowedChange( { setting: 'security_scan', value: 'a_record_dangling' } ), 'třída nálezu není typ' );
	assert.ok( !isAllowedChange( { setting: 'security_scan', value: '' } ) );
	assert.ok( !isAllowedChange( { setting: 'security_scan', value: SECURITY_SCAN_FULL, target: 'abc' } ) );
	assert.ok( !isAllowedChange( { setting: 'security_insights', value: SECURITY_SCAN_FULL } ), 'nálezy jsou jen ke čtení' );
	const values = shapeValues( { settings: { items: [] }, bots: { config: {} }, rules: { rules: [] } } );
	assert.deepEqual( values.security_scan, { value: '', editable: true, modifiedOn: null, timeRemaining: null } );
	assert.equal( values.security_insights.editable, false );

	assert.equal( resolveLinkOf( 'https://dash.cloudflare.com/?to=/:account/:zone/ssl-tls/edge-certificates' ), 'https://dash.cloudflare.com/?to=/:account/:zone/ssl-tls/edge-certificates' );
	assert.equal( resolveLinkOf( '/abc/example.cz/dns/records' ), 'https://dash.cloudflare.com/abc/example.cz/dns/records', 'cesta = administrace Cloudflare' );
	assert.equal( resolveLinkOf( 'https://developers.cloudflare.com/dns/' ), 'https://developers.cloudflare.com/dns/' );
	for ( const link of [ '', null, 42, 'javascript:alert(1)', 'http://dash.cloudflare.com/x', 'https://evil.example/x', '//evil.example/x', 'https://dash.cloudflare.com.evil.example/', 'https://user:pass@dash.cloudflare.com/', 'https://dash.cloudflare.com:8443/' ] ) {
		assert.equal( resolveLinkOf( link ), null, String( link ) );
	}
} );

test( 'Security Insights: tvar skenů a nálezů, řazení, počty', () => {
	assert.deepEqual( securityScansOf( { quota: { available: 3, used: 2 }, scans: [
		{ scan_id: 'old', started_at: '2026-12-17T08:00:00Z', status: 'completed' },
		{ scan_id: 'new', started_at: '2026-12-18T09:00:00Z', status: 'in_progress' },
	] } ), { quota: { available: 3, used: 2 }, items: [
		{ id: 'new', startedAt: '2026-12-18T09:00:00Z', status: 'in_progress' },
		{ id: 'old', startedAt: '2026-12-17T08:00:00Z', status: 'completed' },
	] } );
	assert.deepEqual( securityScansOf( null ), { quota: { available: null, used: null }, items: [] } );
	assert.deepEqual( securityScansOf( { quota: { available: -1, used: '2' } } ).quota, { available: null, used: null } );

	const shaped = securityInsightsOf( { count: 5, page: 1, per_page: 200, issues: [
		{ id: 'low', issue_class: 'x_low', issue_type: 'configuration_suggestion', severity: 'Low', status: 'active', since: '2026-12-01T00:00:00Z' },
		{ id: 'resolved', issue_class: 'x_res', severity: 'Critical', status: 'resolved' },
		{ id: 'crit', issue_class: 'always_use_https_not_enabled', issue_type: 'compliance_violation', severity: 'Critical', status: 'active', subject: 'example.cz\nnavíc', resolve_text: 'Enable Always Use HTTPS', resolve_link: 'javascript:alert(1)', payload: { detection_method: 'zone settings', zone_tag: ZONE }, user_classification: 'accept_risk', has_extended_context: true, since: '2026-12-10T00:00:00Z', timestamp: '2026-12-18T00:00:00Z' },
		{ id: 'mod', issue_class: 'x_mod', severity: 'Moderate', since: '2026-12-02T00:00:00Z' },
		'nesmysl',
	] } );
	assert.deepEqual( shaped.items.map( ( item ) => item.id ), [ 'crit', 'mod', 'low', 'resolved' ], 'aktivní od nejzávažnějšího, vyřešené na konci' );
	assert.deepEqual( shaped.items[ 0 ], {
		id: 'crit', issueClass: 'always_use_https_not_enabled', issueType: 'compliance_violation', severity: 'Critical', status: 'active', subject: 'example.cz',
		resolveText: 'Enable Always Use HTTPS', resolveLink: null, since: '2026-12-10T00:00:00Z', timestamp: '2026-12-18T00:00:00Z', detectionMethod: 'zone settings', userClassification: 'accept_risk', extendedContext: true,
	} );
	assert.equal( shaped.active, 3, 'nález bez status je aktivní' );
	assert.deepEqual( shaped.bySeverity, { Critical: 1, Moderate: 1, Low: 1 } );
	assert.equal( shaped.total, 5 );
	assert.equal( shaped.truncated, true, 'count je větší než vrácené nálezy' );
	assert.equal( securityInsightsOf( { count: 1, issues: [] } ).truncated, true );
	assert.deepEqual( securityInsightsOf( [] ), { items: [], total: 0, truncated: false, active: 0, bySeverity: { Critical: 0, Moderate: 0, Low: 0 } } );
} );

test( 'GET ?insights: skeny a nálezy jen zóny projektu, chyba oprávnění jedné části', async () => {
	let insightsUrl = null;
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + SCANS_ROUTE ]: () => ok( { quota: { available: 4, used: 1 }, scans: [ { scan_id: 's1', started_at: '2026-12-18T09:00:00Z', status: 'in_progress' } ] } ),
		[ 'GET ' + INSIGHTS_ROUTE ]: ( body, url ) => {
			insightsUrl = url;
			return ok( { count: 1, page: 1, per_page: SECURITY_INSIGHTS_LIMIT, issues: [ { id: 'i1', issue_class: 'a_record_dangling', issue_type: 'exposed_infrastructure', severity: 'Moderate', status: 'active', subject: 'stary.example.cz', resolve_link: 'https://dash.cloudflare.com/?to=/:account/:zone/dns/records' } ] } );
		},
	} );
	const response = await call( 'GET', claimsOf(), {}, '?insights=' + ZONE );
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
	const data = await response.json();
	assert.equal( data.cloudflare, undefined, 'místo stavu voleb' );
	assert.deepEqual( data.security.scans, { quota: { available: 4, used: 1 }, items: [ { id: 's1', startedAt: '2026-12-18T09:00:00Z', status: 'in_progress' } ] } );
	assert.equal( data.security.insights.items[ 0 ].subject, 'stary.example.cz' );
	assert.equal( data.security.insights.items[ 0 ].resolveLink, 'https://dash.cloudflare.com/?to=/:account/:zone/dns/records' );
	assert.equal( data.security.quota, SECURITY_SCAN_QUOTA );
	assert.equal( data.security.limit, SECURITY_INSIGHTS_LIMIT );
	assert.equal( insightsUrl.searchParams.get( 'dismissed' ), 'false', 'archivované nálezy ne' );
	assert.equal( insightsUrl.searchParams.get( 'per_page' ), String( SECURITY_INSIGHTS_LIMIT ) );
	assert.equal( calls.filter( ( item ) => !item.key.startsWith( 'GET ' ) ).length, 0, 'GET nic nemění (žádný sken)' );

	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'GET ' + SCANS_ROUTE ]: () => failure( 403, 'Authentication error' ),
		[ 'GET ' + INSIGHTS_ROUTE ]: () => failure( 403, 'Authentication error' ),
	} );
	const denied = await ( await call( 'GET', claimsOf(), {}, '?insights=' + ZONE ) ).json();
	assert.equal( denied.security.scans.error.code, ERRORS.CLOUDFLARE_API );
	assert.equal( denied.security.insights.error.message, 'Authentication error' );

	mockApi( { [ DOMAINS_ROUTE ]: domains } );
	const foreign = await call( 'GET', claimsOf(), {}, '?insights=' + OTHER_ZONE );
	assert.equal( foreign.status, 403 );
	assert.equal( ( await foreign.json() ).error, ZONE_ERRORS.FOREIGN_ZONE );
	const bad = await ( await call( 'GET', claimsOf(), {}, '?insights=' ) ).json();
	assert.equal( bad.error, ZONE_ERRORS.BAD_ZONE );
	assert.match( bad.message, /parametr insights/ );
	const missing = await call( 'GET', claimsOf(), { [ API_TOKEN_SECRET ]: '' }, '?insights=' + ZONE );
	assert.equal( ( await missing.json() ).error, ZONE_ERRORS.TOKEN_MISSING );
} );

test( 'POST: sken Security Insights – celá zóna, jeden typ, vyčerpaná kvóta, nepovolená hodnota', async () => {
	const calls = mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'POST ' + SCANS_ROUTE ]: () => ok( { scan_id: 'd5e94e48-504f-4a7f-a8c4-e0dc2e05e5f2' } ),
	} );
	const post = async ( value ) => call( 'POST', claimsOf( { jti: 'zaznam1', change: { zone: ZONE, setting: 'security_scan', value } } ) );
	const full = await ( await post( SECURITY_SCAN_FULL ) ).json();
	assert.deepEqual( calls.at( -1 ), { key: 'POST ' + SCANS_ROUTE, body: {} } );
	assert.equal( full.result.scanId, 'd5e94e48-504f-4a7f-a8c4-e0dc2e05e5f2' );
	assert.equal( full.result.after, SECURITY_SCAN_FULL );
	assert.equal( full.change.jti, 'zaznam1' );
	await post( 'email_security' );
	assert.deepEqual( calls.at( -1 ), { key: 'POST ' + SCANS_ROUTE, body: { issue_type: 'email_security' } } );

	const before = calls.length;
	const refused = await post( 'always_use_https_not_enabled' );
	assert.equal( refused.status, 400 );
	assert.equal( ( await refused.json() ).error, ZONE_ERRORS.NOT_ALLOWED );
	assert.equal( calls.length, before, 'nepovolená hodnota se k Cloudflare nedostane' );
	const insights = await call( 'POST', claimsOf( { change: { zone: ZONE, setting: 'security_insights', value: SECURITY_SCAN_FULL } } ) );
	assert.equal( ( await insights.json() ).error, ZONE_ERRORS.NOT_ALLOWED );

	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'POST ' + SCANS_ROUTE ]: () => failure( 429, 'Scan quota exceeded', 10429 ),
	} );
	const quota = await post( SECURITY_SCAN_FULL );
	assert.equal( quota.status, 429 );
	const quotaData = await quota.json();
	assert.equal( quotaData.error, ZONE_ERRORS.SCAN_QUOTA );
	assert.match( quotaData.message, /Scan quota exceeded/ );

	mockApi( {
		[ DOMAINS_ROUTE ]: domains,
		[ 'POST ' + SCANS_ROUTE ]: () => failure( 403, 'Authentication error' ),
	} );
	const denied = await post( SECURITY_SCAN_FULL );
	assert.equal( denied.status, 502 );
	assert.equal( ( await denied.json() ).error, ERRORS.CLOUDFLARE_API );
} );
