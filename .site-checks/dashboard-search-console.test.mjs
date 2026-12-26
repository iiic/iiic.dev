/**
* [2026-12-19] Testy API pro Google Search Console ve WordPressu (functions/_lib/dashboard-search-console.js, trasa
* /api/dashboard/search-console): klíč servisního účtu (JSON i base64), podepsaný JWT a výměna za přístupový token,
* dny podle tichomořského času, části odpovědi, přístup k vlastnosti, paměť instance a akce POST (sitemapy, kontrola
* adresy) jen s tokenem pro akci. API Googlu je podvržené přes fetch, klíč RSA vzniká při testu.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test dashboard-search-console.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { ERRORS, TOKEN_SCOPE } from '../functions/_lib/dashboard.js';
import {
	ACTION_TOKEN_SCOPE,
	ACTIONS,
	API_BASE,
	DIMENSIONS,
	INSPECTION_URL,
	KEY_SECRET,
	SCOPES,
	TOKEN_URL,
	TOP_PERIODS,
	addDays,
	buildSearchConsoleReport,
	clearSearchConsoleCaches,
	dailyRows,
	handleSearchConsoleRequest,
	isUrlInProperty,
	pemBoundary,
	pacificDate,
	parseServiceAccountKey,
	searchWindow,
} from '../functions/_lib/dashboard-search-console.js';
import { fromBase64Url, toBase64Url } from '../functions/_lib/webauthn.js';
import { KEY_PROBLEMS, PEM_LABEL, checkServiceAccountKey, inspectServiceAccountKey } from '../functions/_lib/google-service-account.js'; // [2026-12-22]

const ORIGIN = 'https://projekt.pages.dev';
const PROPERTY = 'sc-domain:web.cz';
const EMAIL = 'ddt-search-console@projekt-123.iam.gserviceaccount.com';
const TIME = Date.UTC( 2026, 11, 19, 5, 0, 0 ) / 1000; // v Kalifornii je ještě 18. 12. (21:00)
const CLAIMS = { account: '', project: 'projekt', database: '', repository: '', property: PROPERTY };
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;
const json = ( data, status = 200 ) => new Response( data === null ? null : JSON.stringify( data ), { status } );

/** @type {Object} klíč servisního účtu (JSON jako z Google Cloud) a jeho veřejná část */
let serviceAccount;
let rsaPublicKey;

before( async () => {
	const keys = await crypto.subtle.generateKey( { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array( [ 1, 0, 1 ] ), hash: 'SHA-256' }, true, [ 'sign', 'verify' ] );
	const pkcs8 = Buffer.from( await crypto.subtle.exportKey( 'pkcs8', keys.privateKey ) ).toString( 'base64' );
	rsaPublicKey = keys.publicKey;
	serviceAccount = {
		type: 'service_account',
		project_id: 'projekt-123',
		private_key_id: 'abc123',
		private_key: pemBoundary( 'BEGIN' ) + '\n' + pkcs8.match( /.{1,64}/g ).join( '\n' ) + '\n' + pemBoundary( 'END' ) + '\n', // [2026-12-19] hranice z pemBoundary() – celé řádky PEM v kódu hlásí gitleaks
		client_email: EMAIL,
		token_uri: TOKEN_URL,
	};
} );

afterEach( () => {
	globalThis.fetch = originalFetch;
	clearSearchConsoleCaches();
} );

/** @returns {Promise<Object>} { publicKey, tokenFor( claims, scope ) } – klíč Ed25519 WordPressu */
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

/**
* Podvržené API Googlu: výměna tokenu (ověří podpis JWT veřejným klíčem), vlastnosti, Search Analytics, sitemapy, kontrola.
*
* @returns {Object} { calls, assertions }
*/
const mockGoogle = function ( /** @type {Object} */ options = {} )
{
	const calls = [];
	const assertions = [];
	const sites = options.sites ?? [ { siteUrl: PROPERTY, permissionLevel: 'siteFullUser' }, { siteUrl: 'https://jiny.cz/', permissionLevel: 'siteRestrictedUser' } ];
	globalThis.fetch = async ( input, init = {} ) => {
		const url = String( input );
		const method = init.method ?? 'GET';
		calls.push( method + ' ' + url );
		if ( url === TOKEN_URL ) {
			const body = new URLSearchParams( init.body );
			assert.equal( body.get( 'grant_type' ), 'urn:ietf:params:oauth:grant-type:jwt-bearer' );
			const [ header, claims, signature ] = body.get( 'assertion' ).split( '.' );
			assert.ok( await crypto.subtle.verify( { name: 'RSASSA-PKCS1-v1_5' }, rsaPublicKey, fromBase64Url( signature ), encoder.encode( header + '.' + claims ) ), 'JWT je podepsaný klíčem servisního účtu' );
			const decoded = { header: JSON.parse( new TextDecoder().decode( fromBase64Url( header ) ) ), claims: JSON.parse( new TextDecoder().decode( fromBase64Url( claims ) ) ) };
			assertions.push( decoded );
			return options.tokenError ? json( { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400 ) : json( { access_token: 'google-' + decoded.claims.scope.split( '/' ).at( -1 ), expires_in: 3599, token_type: 'Bearer' } );
		}
		const headers = new Headers( init.headers );
		assert.match( headers.get( 'Authorization' ), /^Bearer google-webmasters(?:\.readonly)?$/ );
		if ( options.disabled ) {
			return json( { error: { code: 403, message: 'Google Search Console API has not been used in project 123 before or it is disabled.', status: 'PERMISSION_DENIED', details: [ { reason: 'SERVICE_DISABLED' } ] } }, 403 );
		}
		if ( url === API_BASE + '/sites' ) {
			return json( { siteEntry: sites } );
		}
		const base = API_BASE + '/sites/' + encodeURIComponent( PROPERTY );
		if ( url === base + '/searchAnalytics/query' ) {
			const body = JSON.parse( init.body );
			assert.equal( body.type, 'web' );
			assert.equal( body.dataState, 'all' );
			const dimension = body.dimensions[ 0 ];
			if ( dimension === 'date' ) {
				return json( { rows: [
					{ keys: [ body.endDate ], clicks: 1, impressions: 10, ctr: 0.1, position: 4.5 }, // jen dnešek (bez 2 dní před ním)
					{ keys: [ addDays( body.endDate, -3 ) ], clicks: 3, impressions: 40, ctr: 0.075, position: 7.25 },
				], responseAggregationType: 'byProperty', metadata: { first_incomplete_date: addDays( body.endDate, -1 ) } } );
			}
			if ( options.failPages && dimension === 'page' ) {
				return json( { error: { code: 400, message: 'Bad request' } }, 400 );
			}
			const rows = { query: [ { keys: [ 'domdocument' ], clicks: 5, impressions: 50, ctr: 0.1, position: 2 } ], page: [ { keys: [ 'https://web.cz/clanek/' ], clicks: 4, impressions: 20, ctr: 0.2, position: 3 } ], country: [ { keys: [ 'cze' ], clicks: 6, impressions: 60, ctr: 0.1, position: 3 }, { keys: [ 'zzz' ], clicks: 0, impressions: 1, ctr: 0, position: 9 } ], device: [ { keys: [ 'MOBILE' ], clicks: 2, impressions: 30, ctr: 0.066, position: 5 } ], searchAppearance: [] }[ dimension ];
			return json( { rows, responseAggregationType: dimension === 'page' ? 'byPage' : 'byProperty' } );
		}
		if ( url === base + '/sitemaps' ) {
			return json( { sitemap: [ { path: 'https://web.cz/wp-sitemap.xml', lastSubmitted: '2026-12-01T10:00:00.000Z', isPending: false, isSitemapsIndex: true, lastDownloaded: '2026-12-18T03:00:00.000Z', warnings: '0', errors: '1', contents: [ { type: 'web', submitted: '42' } ] } ] } );
		}
		if ( url.startsWith( base + '/sitemaps/' ) ) {
			return json( null, 204 );
		}
		if ( url === INSPECTION_URL ) {
			const body = JSON.parse( init.body );
			assert.deepEqual( body, { inspectionUrl: 'https://web.cz/clanek/', siteUrl: PROPERTY, languageCode: 'cs' } );
			return json( { inspectionResult: { inspectionResultLink: 'https://search.google.com/search-console/inspect?resource_id=x', indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', robotsTxtState: 'ALLOWED', indexingState: 'INDEXING_ALLOWED', pageFetchState: 'SUCCESSFUL', lastCrawlTime: '2026-12-17T08:00:00Z', crawledAs: 'MOBILE', googleCanonical: 'https://web.cz/clanek/', userCanonical: 'https://web.cz/clanek/', sitemap: [ 'https://web.cz/wp-sitemap.xml' ] }, richResultsResult: { verdict: 'PASS', detectedItems: [ { richResultType: 'Breadcrumbs', items: [ { name: 'x', issues: [] } ] } ] } } } );
		}
		return json( { error: { code: 404, message: 'Not found: ' + url } }, 404 );
	};
	return { calls, assertions };
};

test( 'klíč servisního účtu: JSON i base64, cizí typ a token_uri odmítne', () => {
	const parsed = parseServiceAccountKey( JSON.stringify( serviceAccount ) );
	assert.equal( parsed.email, EMAIL );
	assert.equal( parsed.keyId, 'abc123' );
	assert.equal( parsed.projectId, 'projekt-123' );
	assert.deepEqual( parseServiceAccountKey( Buffer.from( JSON.stringify( serviceAccount ) ).toString( 'base64' ) ), parsed );
	assert.equal( parseServiceAccountKey( '  ' ), null );
	assert.equal( parseServiceAccountKey( undefined ), null );
	for ( const invalid of [ 'nesmysl', JSON.stringify( { ...serviceAccount, type: 'authorized_user' } ), JSON.stringify( { ...serviceAccount, private_key: 'x' } ), JSON.stringify( { ...serviceAccount, token_uri: 'https://utocnik.example/token' } ) ] ) {
		assert.throws( () => parseServiceAccountKey( invalid ), ( error ) => error.code === ERRORS.GOOGLE_KEY_INVALID );
	}
} );

test( '[2026-12-22] klíč servisního účtu: soubor od Googlu ve všech podobách vložení projde', () => {
	const pretty = JSON.stringify( serviceAccount, null, 2 ) + '\n'; // tak ho stáhne Google Cloud
	for ( const value of [
		pretty,
		pretty.replaceAll( '\n', '\r\n' ), // Windows
		'\uFEFF' + pretty, // BOM
		pretty.replaceAll( '\n', ' ' ), // pole input ve Firefoxu (řádky → mezery)
		pretty.replaceAll( '\n', '' ), // pole input v Chrome (řádky pryč)
		Buffer.from( pretty ).toString( 'base64' ),
		Buffer.from( pretty ).toString( 'base64' ).match( /.{1,76}/g ).join( '\n' ), // base64 po řádcích
	] ) {
		const result = inspectServiceAccountKey( value );
		assert.equal( result.problem, null );
		assert.equal( result.key.email, EMAIL );
	}
	assert.deepEqual( inspectServiceAccountKey( '' ), { present: false, key: null, problem: null, message: null } );
} );

test( '[2026-12-22] klíč servisního účtu: co je vložené místo souboru, bez kousku hodnoty v popisu', () => {
	const pretty = JSON.stringify( serviceAccount, null, 2 ) + '\n';
	const pemBody = serviceAccount.private_key.split( '\n' )[ 1 ].slice( 0, 24 );
	const keyId = '0123456789abcdef0123456789abcdef01234567';
	const typographic = pretty.replace( '"type"', '“type”' );
	const cases = [
		// [ hodnota, problem, co popis říká (regulární výraz), co v popisu být nesmí ]
		[ '{', KEY_PROBLEMS.FIRST_LINE, /jen „\{“ – první řádek/ ],
		[ pretty.split( '\n' )[ 0 ] + '\r\n', KEY_PROBLEMS.FIRST_LINE, /wrangler pages secret put/ ],
		[ keyId, KEY_PROBLEMS.KEY_ID, /ID klíče/, [ keyId, keyId.slice( 0, 12 ) ] ],
		[ '112233445566778899001', KEY_PROBLEMS.ACCOUNT_ID, /21 číslic/, [ '112233445566' ] ],
		[ EMAIL, KEY_PROBLEMS.EMAIL_ONLY, /jen e-mail servisního účtu/, [ EMAIL, 'ddt-search-console@' ] ],
		[ 'AIza' + 'Q'.repeat( 35 ), KEY_PROBLEMS.API_KEY, /klíč API Google/, [ 'QQQQQQ' ] ],
		[ 'GOCSPX-' + 'W'.repeat( 28 ), KEY_PROBLEMS.OAUTH_CLIENT, /klienta OAuth/, [ 'WWWWWW' ] ],
		[ JSON.stringify( { installed: { client_id: 'klient.apps.googleusercontent.com', client_secret: 'GOCSPX-' + 'W'.repeat( 28 ) } } ), KEY_PROBLEMS.OAUTH_CLIENT, /client_secret_….json/, [ 'WWWWWW', 'klient.apps' ] ],
		[ serviceAccount.private_key, KEY_PROBLEMS.PRIVATE_KEY_ONLY, /jen soukromý klíč/, [ pemBody ] ],
		[ 'C:\\Users\\nekdo\\Downloads\\projekt-123-abc123.json', KEY_PROBLEMS.FILE_NAME, /název nebo cesta k souboru/, [ 'nekdo', 'abc123' ] ],
		[ '\'' + pretty + '\'', KEY_PROBLEMS.QUOTED, /v uvozovkách/, [ pemBody ] ],
		[ JSON.stringify( JSON.stringify( serviceAccount ) ), KEY_PROBLEMS.QUOTED, /v uvozovkách/, [ pemBody ] ], // JSON zakódovaný jako text
		[ typographic, KEY_PROBLEMS.TYPOGRAPHIC_QUOTES, /typografické uvozovky/, [ pemBody ] ],
		[ pretty.slice( 0, 900 ), KEY_PROBLEMS.TRUNCATED, /useknutý.*hodnota má 900 znaků na \d+ řádcích/, [ pemBody ] ],
		[ pretty + pretty, KEY_PROBLEMS.INVALID_JSON, /není platný JSON \(chyba na 9\. řádku, 1\. znaku\)/, [ pemBody ] ], // vložený dvakrát (testovací soubor má 8 řádků, druhá kopie začíná na 9.)
		[ 'nesmysl-hodnota-123', KEY_PROBLEMS.NOT_JSON, /hodnota má 19 znaků/, [ 'nesmysl' ] ],
		[ Buffer.from( 'ahoj světe, tajný text' ).toString( 'base64' ), KEY_PROBLEMS.BASE64_NOT_JSON, /po dekódování to není soubor JSON/, [ 'ahoj', 'tajný' ] ],
		[ Buffer.from( '{"type": "service_account", "x' ).toString( 'base64' ), KEY_PROBLEMS.TRUNCATED, /po dekódování z base64 hodnota má 30 znaků/ ],
		[ JSON.stringify( { client_email: EMAIL } ), KEY_PROBLEMS.NO_TYPE, /bez údaje "type"/, [ EMAIL ] ],
		[ JSON.stringify( { ...serviceAccount, type: 'authorized_user' } ), KEY_PROBLEMS.WRONG_TYPE, /"type": "authorized_user" – přihlašovací údaje uživatele/, [ pemBody, EMAIL ] ],
		[ JSON.stringify( { ...serviceAccount, type: 'Tajné heslo 123' } ), KEY_PROBLEMS.WRONG_TYPE, /neznámý "type"/, [ 'Tajné heslo' ] ], // libovolný text do popisu nejde
		[ JSON.stringify( { ...serviceAccount, client_email: 'bez-zavinace' } ), KEY_PROBLEMS.NO_EMAIL, /client_email/, [ 'bez-zavinace' ] ],
		[ JSON.stringify( { ...serviceAccount, private_key: undefined } ), KEY_PROBLEMS.NO_PRIVATE_KEY, /nemá private_key/ ],
		[ JSON.stringify( { ...serviceAccount, private_key: 'neni-to-pem' } ), KEY_PROBLEMS.NO_PRIVATE_KEY, /není soukromý klíč PEM/, [ 'neni-to-pem' ] ],
		[ JSON.stringify( { ...serviceAccount, private_key: serviceAccount.private_key.replaceAll( PEM_LABEL, 'RSA ' + PEM_LABEL ) } ), KEY_PROBLEMS.PKCS1, /PKCS #1/, [ pemBody ] ],
		[ JSON.stringify( { ...serviceAccount, token_uri: 'https://utocnik.example/token' } ), KEY_PROBLEMS.TOKEN_URI, /token_uri/, [ 'utocnik' ] ],
	];
	for ( const [ value, problem, says, hidden = [] ] of cases ) {
		const result = inspectServiceAccountKey( value );
		assert.equal( result.problem, problem, `${ problem }: ${ result.message }` );
		assert.equal( result.present, true );
		assert.equal( result.key, null );
		assert.match( result.message, says );
		assert.ok( result.message.startsWith( KEY_SECRET ) || result.message.startsWith( 'private_key v ' + KEY_SECRET ), result.message );
		for ( const part of [ ...hidden, pemBody ] ) {
			assert.ok( !result.message.includes( part ), `${ problem }: popis obsahuje „${ part }“` );
		}
		assert.throws( () => parseServiceAccountKey( value ), ( error ) => error.code === ERRORS.GOOGLE_KEY_INVALID && error.details.problem === problem && error.message === result.message );
	}
	assert.deepEqual( Object.values( KEY_PROBLEMS ).filter( ( problem ) => problem !== KEY_PROBLEMS.UNREADABLE_KEY && !cases.some( ( item ) => item[ 1 ] === problem ) ), [] ); // každý problém má případ
} );

test( '[2026-12-22] klíč servisního účtu: kontrola pro widget načte i soukromý klíč a nic tajného nevrátí', async () => {
	assert.equal( await checkServiceAccountKey( undefined ), null );
	assert.equal( await checkServiceAccountKey( ' ' ), null );
	const valid = await checkServiceAccountKey( JSON.stringify( serviceAccount ) );
	assert.deepEqual( valid, { valid: true, serviceAccount: EMAIL, projectId: 'projekt-123' } );
	assert.deepEqual( await checkServiceAccountKey( 'abc' ), { valid: false, problem: KEY_PROBLEMS.NOT_JSON, message: inspectServiceAccountKey( 'abc' ).message } );
	const broken = { ...serviceAccount, private_key: pemBoundary( 'BEGIN' ) + '\nQUJDREVGR0hJSktMTU5PUA==\n' + pemBoundary( 'END' ) + '\n' }; // tvar sedí, obsah ne
	const unreadable = await checkServiceAccountKey( JSON.stringify( broken ) );
	assert.equal( unreadable.valid, false );
	assert.equal( unreadable.problem, KEY_PROBLEMS.UNREADABLE_KEY );
	assert.match( unreadable.message, /nejde načíst \(DataError\)/ );
	assert.ok( !unreadable.message.includes( 'QUJDREVG' ) );
} );

test( 'dny: tichomořský čas, dny bez řádku do posledního dne s údaji = 0', () => {
	assert.equal( pacificDate( TIME ), '2026-12-18' );
	assert.equal( pacificDate( Date.UTC( 2026, 6, 1, 12 ) / 1000 ), '2026-07-01' );
	const window = searchWindow( TIME, 7 );
	assert.deepEqual( window, { since: '2026-12-12', until: '2026-12-18', days: 7, timeZone: 'America/Los_Angeles' } );
	const daily = dailyRows( { rows: [ { keys: [ '2026-12-13' ], clicks: 2, impressions: 9, ctr: 0.2, position: 3 }, { keys: [ '2026-12-16' ], clicks: 1, impressions: 3, ctr: 0.3, position: 1 }, { keys: [ '2026-11-01' ], clicks: 9, impressions: 9 } ], metadata: { firstIncompleteDate: '2026-12-17' } }, window );
	assert.equal( daily.lastDate, '2026-12-16' );
	assert.equal( daily.firstIncompleteDate, '2026-12-17' );
	assert.deepEqual( daily.items.map( ( item ) => item.date ), [ '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16' ] );
	assert.deepEqual( daily.items[ 0 ], { date: '2026-12-12', clicks: 0, impressions: 0, ctr: 0, position: 0 } );
	assert.deepEqual( daily.items[ 1 ], { date: '2026-12-13', clicks: 2, impressions: 9, ctr: 0.2, position: 3 } );
	assert.deepEqual( dailyRows( {}, window ), { lastDate: null, firstIncompleteDate: null, items: [] } );
} );

test( 'adresa ve vlastnosti: doménová i s předponou', () => {
	assert.ok( isUrlInProperty( 'https://web.cz/a/', 'sc-domain:web.cz' ) );
	assert.ok( isUrlInProperty( 'http://www.web.cz/', 'sc-domain:web.cz' ) );
	assert.ok( !isUrlInProperty( 'https://neweb.cz/', 'sc-domain:web.cz' ) );
	assert.ok( !isUrlInProperty( 'https://web.cz.utocnik.example/', 'sc-domain:web.cz' ) );
	assert.ok( !isUrlInProperty( 'ftp://web.cz/', 'sc-domain:web.cz' ) );
	assert.ok( isUrlInProperty( 'https://web.cz/blog/clanek/', 'https://web.cz/blog/' ) );
	assert.ok( !isUrlInProperty( 'https://web.cz/', 'https://web.cz/blog/' ) );
	assert.ok( !isUrlInProperty( 'https://user:heslo@web.cz/', 'sc-domain:web.cz' ) );
} );

test( 'bez klíče a bez vlastnosti: chyba části, Google se nevolá', async () => {
	globalThis.fetch = async () => assert.fail( 'bez klíče se Google nevolá' );
	const missing = await buildSearchConsoleReport( {}, CLAIMS, TIME );
	assert.deepEqual( missing.settings, { key: false, serviceAccount: null, projectId: null } );
	assert.equal( missing.searchConsole.error.code, ERRORS.GOOGLE_KEY_MISSING );
	const invalid = await buildSearchConsoleReport( { [ KEY_SECRET ]: '{"type":"x"}' }, CLAIMS, TIME );
	assert.equal( invalid.settings.key, true );
	assert.equal( invalid.settings.keyError.code, ERRORS.GOOGLE_KEY_INVALID );
	assert.equal( invalid.settings.keyError.problem, KEY_PROBLEMS.WRONG_TYPE ); // [2026-12-22]
	assert.equal( invalid.searchConsole.error.code, ERRORS.GOOGLE_KEY_INVALID );
	const keyId = await buildSearchConsoleReport( { [ KEY_SECRET ]: 'ab'.repeat( 20 ) }, CLAIMS, TIME ); // [2026-12-22] ID klíče místo souboru
	assert.equal( keyId.settings.keyError.problem, KEY_PROBLEMS.KEY_ID );
	assert.ok( !JSON.stringify( keyId ).includes( 'abababab' ) );
	const broken = await buildSearchConsoleReport( { [ KEY_SECRET ]: JSON.stringify( { ...serviceAccount, private_key: pemBoundary( 'BEGIN' ) + '\nQUJDREVGR0hJSktMTU5PUA==\n' + pemBoundary( 'END' ) } ) }, CLAIMS, TIME ); // [2026-12-22] soukromý klíč nejde načíst → řádek klíče, ne vlastnosti
	assert.equal( broken.settings.serviceAccount, EMAIL );
	assert.equal( broken.settings.keyError.problem, KEY_PROBLEMS.UNREADABLE_KEY );
	assert.equal( broken.searchConsole.error.code, ERRORS.GOOGLE_KEY_INVALID );
	const noProperty = await buildSearchConsoleReport( { [ KEY_SECRET ]: JSON.stringify( serviceAccount ) }, { ...CLAIMS, property: '' }, TIME );
	assert.equal( noProperty.settings.serviceAccount, EMAIL );
	assert.equal( noProperty.searchConsole.error.code, ERRORS.NO_PROPERTY );
} );

test( 's klíčem: token, části odpovědi, země alpha-2, počet dotazů a paměť instance', async () => {
	const { calls, assertions } = mockGoogle();
	const env = { [ KEY_SECRET ]: JSON.stringify( serviceAccount ) };
	const report = await buildSearchConsoleReport( env, CLAIMS, TIME, new URL( ORIGIN + '/api/dashboard/search-console?days=30' ) );
	assert.equal( assertions.length, 1 );
	assert.equal( assertions[ 0 ].header.alg, 'RS256' );
	assert.equal( assertions[ 0 ].header.kid, 'abc123' );
	assert.deepEqual( { ...assertions[ 0 ].claims, iat: 0, exp: 0 }, { iss: EMAIL, scope: SCOPES.READ, aud: TOKEN_URL, iat: 0, exp: 0 } );
	assert.ok( calls.length <= 25, 'nejvýš 25 podpožadavků (bezplatný tarif Workers jich dovolí 50): ' + calls.length );
	assert.equal( calls.length, 1 + 1 + 1 + 1 + TOP_PERIODS.length * Object.keys( DIMENSIONS ).length );

	const sc = report.searchConsole;
	assert.equal( report.settings.serviceAccount, EMAIL );
	assert.deepEqual( sc.property, { siteUrl: PROPERTY, permissionLevel: 'siteFullUser' } );
	assert.deepEqual( sc.sites.items.map( ( item ) => item.siteUrl ), [ 'https://jiny.cz/', PROPERTY ] );
	assert.deepEqual( sc.window, { since: '2026-11-19', until: '2026-12-18', days: 30, timeZone: 'America/Los_Angeles', lastDate: '2026-12-18', firstIncompleteDate: '2026-12-17' } );
	assert.equal( sc.days.items.length, 30 );
	assert.deepEqual( sc.days.items.at( -1 ), { date: '2026-12-18', clicks: 1, impressions: 10, ctr: 0.1, position: 4.5 } );
	assert.deepEqual( sc.days.items.at( -2 ), { date: '2026-12-17', clicks: 0, impressions: 0, ctr: 0, position: 0 } );
	assert.deepEqual( Object.keys( sc.top ), TOP_PERIODS.map( String ) );
	assert.equal( sc.top[ '7' ].since, '2026-12-12' );
	assert.deepEqual( sc.top[ '30' ].queries.items, [ { key: 'domdocument', clicks: 5, impressions: 50, ctr: 0.1, position: 2 } ] );
	assert.deepEqual( sc.top[ '30' ].countries.items.map( ( item ) => [ item.key, item.country ] ), [ [ 'cze', 'CZ' ], [ 'zzz', null ] ] );
	assert.deepEqual( sc.top[ '365' ].appearance, { items: [] } );
	assert.equal( sc.sitemaps.items[ 0 ].errors, 1 );
	assert.equal( sc.sitemaps.items[ 0 ].contents[ 0 ].submitted, 42 );

	calls.length = 0; // podruhé: token i analytické části z paměti instance, vlastnosti a sitemapy znovu
	const again = await buildSearchConsoleReport( env, CLAIMS, TIME + 60, new URL( ORIGIN + '/api/dashboard/search-console?days=30' ) );
	assert.deepEqual( calls, [ 'GET ' + API_BASE + '/sites', 'GET ' + API_BASE + '/sites/' + encodeURIComponent( PROPERTY ) + '/sitemaps' ] );
	assert.equal( again.searchConsole.cachedAt, '2026-12-19T05:00:00Z' );
	assert.deepEqual( again.searchConsole.days, sc.days );
} );

test( 'chyby: bez přístupu k vlastnosti, vypnuté API, odmítnutý klíč, chyba jednoho žebříčku', async () => {
	const env = { [ KEY_SECRET ]: JSON.stringify( serviceAccount ) };
	mockGoogle( { sites: [ { siteUrl: 'https://jiny.cz/', permissionLevel: 'siteOwner' } ] } );
	const noAccess = await buildSearchConsoleReport( env, CLAIMS, TIME );
	assert.equal( noAccess.searchConsole.error.code, ERRORS.PROPERTY_ACCESS );
	assert.match( noAccess.searchConsole.error.message, /ddt-search-console@/ );
	assert.equal( noAccess.searchConsole.sites.items.length, 1 );
	clearSearchConsoleCaches();

	mockGoogle( { disabled: true } );
	assert.equal( ( await buildSearchConsoleReport( env, CLAIMS, TIME ) ).searchConsole.error.code, ERRORS.GOOGLE_API_DISABLED );
	clearSearchConsoleCaches();

	mockGoogle( { tokenError: true } );
	const rejected = await buildSearchConsoleReport( env, CLAIMS, TIME );
	assert.equal( rejected.searchConsole.error.code, ERRORS.GOOGLE_AUTH );
	assert.match( rejected.searchConsole.error.message, /invalid_grant/ );
	clearSearchConsoleCaches();

	const { calls } = mockGoogle( { failPages: true } );
	const partial = await buildSearchConsoleReport( env, CLAIMS, TIME );
	assert.equal( partial.searchConsole.top[ '30' ].pages.error.code, ERRORS.GOOGLE_API );
	assert.equal( partial.searchConsole.top[ '30' ].queries.items.length, 1 );
	calls.length = 0;
	await buildSearchConsoleReport( env, CLAIMS, TIME + 10 );
	assert.equal( calls.length, 2 + 1 + TOP_PERIODS.length * Object.keys( DIMENSIONS ).length, 'odpověď s chybou části se do paměti instance neuloží (token ano)' );
} );

test( 'trasa: GET s tokenem pro nástěnku, POST jen s tokenem pro akci a adresou ve vlastnosti', async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const env = { WORDPRESS_PUBLIC_KEY: publicKey, [ KEY_SECRET ]: JSON.stringify( serviceAccount ) };
	const call = async ( method, token ) => handleSearchConsoleRequest( { request: new Request( ORIGIN + '/api/dashboard/search-console', { method, headers: { Authorization: 'Bearer ' + token } } ), env } );
	const { calls } = mockGoogle();

	const preflight = await handleSearchConsoleRequest( { request: new Request( ORIGIN + '/api/dashboard/search-console', { method: 'OPTIONS' } ), env } );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Methods' ), 'GET, POST' );

	const get = await call( 'GET', await tokenFor( { searchConsole: PROPERTY } ) );
	assert.equal( get.status, 200 );
	assert.equal( ( await get.json() ).target.property, PROPERTY );

	const invalidProperty = await call( 'GET', await tokenFor( { searchConsole: 'web.cz' } ) );
	assert.equal( invalidProperty.status, 401 );
	assert.equal( ( await invalidProperty.json() ).error, ERRORS.INVALID_TOKEN );

	const dashboardTokenPost = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.INSPECT, url: 'https://web.cz/' } } ) );
	assert.equal( dashboardTokenPost.status, 401, 'token pro nástěnku akci neprovede' );

	const actionTokenGet = await call( 'GET', await tokenFor( { searchConsole: PROPERTY }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( actionTokenGet.status, 401, 'token pro akci přehled nevydá' );

	const longToken = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.INSPECT, url: 'https://web.cz/' } }, ACTION_TOKEN_SCOPE, 300 ) );
	assert.equal( longToken.status, 401 );

	const foreign = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.SUBMIT_SITEMAP, url: 'https://utocnik.example/sitemap.xml' } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( foreign.status, 400 );
	assert.equal( ( await foreign.json() ).error, ERRORS.NO_ACTION );

	const unknownKind = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: 'delete-property', url: 'https://web.cz/' } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( unknownKind.status, 400 );

	calls.length = 0;
	const sitemapUrl = 'https://web.cz/wp-sitemap.xml';
	const submit = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.SUBMIT_SITEMAP, url: sitemapUrl } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( submit.status, 200 );
	const submitted = await submit.json();
	assert.deepEqual( submitted.action, { kind: ACTIONS.SUBMIT_SITEMAP, url: sitemapUrl } );
	assert.equal( submitted.sitemaps.items[ 0 ].path, sitemapUrl );
	assert.ok( calls.includes( 'PUT ' + API_BASE + '/sites/' + encodeURIComponent( PROPERTY ) + '/sitemaps/' + encodeURIComponent( sitemapUrl ) ) );
	assert.ok( calls.includes( 'POST ' + TOKEN_URL ), 'zápis chce token s rozsahem webmasters (ne readonly)' );

	const removed = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.DELETE_SITEMAP, url: sitemapUrl } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( removed.status, 200 );
	assert.ok( calls.includes( 'DELETE ' + API_BASE + '/sites/' + encodeURIComponent( PROPERTY ) + '/sitemaps/' + encodeURIComponent( sitemapUrl ) ) );

	const inspect = await call( 'POST', await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.INSPECT, url: 'https://web.cz/clanek/' } }, ACTION_TOKEN_SCOPE, 120 ) );
	assert.equal( inspect.status, 200 );
	const inspection = ( await inspect.json() ).inspection;
	assert.equal( inspection.index.verdict, 'PASS' );
	assert.equal( inspection.index.crawledAs, 'MOBILE' );
	assert.deepEqual( inspection.richResults, { verdict: 'PASS', items: [ { type: 'Breadcrumbs', items: 1, issues: [] } ] } );

	const noKey = await handleSearchConsoleRequest( { request: new Request( ORIGIN + '/api/dashboard/search-console', { method: 'POST', headers: { Authorization: 'Bearer ' + await tokenFor( { searchConsole: PROPERTY, action: { kind: ACTIONS.INSPECT, url: 'https://web.cz/' } }, ACTION_TOKEN_SCOPE, 120 ) } } ), env: { WORDPRESS_PUBLIC_KEY: publicKey } } );
	assert.equal( noKey.status, 500 );
	assert.equal( ( await noKey.json() ).error, ERRORS.GOOGLE_KEY_MISSING );
} );
