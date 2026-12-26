/**
* [2026-11-27] Testy API pro nástěnku WordPressu (functions/_lib/dashboard.js, trasa GET /api/dashboard): ověření tokenu
* WordPressu, CORS, odpověď bez API tokenu (jen nastavení a databáze) a s API tokenem (REST a GraphQL API Cloudflare
* podvržené přes fetch) včetně chyb jednotlivých částí. Stejný token podepisuje WordPress
* (\FUNCTIONS\ANALYTICS\createToken(), do 27. 11. 2026 \FUNCTIONS\DASHBOARD\createCloudflareToken()).
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test dashboard-api.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
	DATASETS,
	ERRORS,
	HttpError,
	KEY_STATES,
	R2_CLASSES,
	R2_DATASETS,
	RECENT_DAYS,
	TOKEN_SCOPE,
	VARIABLES,
	VARIABLE_KINDS,
	VARIABLE_SYNC,
	buildReport,
	checkGithubToken,
	clearCaches,
	fingerprintOf,
	githubExpiration,
	handleDashboardRequest,
	isoTime,
	r2ClassOf,
	readBucket,
	readUploadQuota,
	secretFacts,
	shapeAnalytics,
	shapeR2,
	utcDayStart,
	utcMonthStart,
	verifyCloudflareToken,
	verifyWordpressToken,
} from '../functions/_lib/dashboard.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';
import { KEY_PROBLEMS as GOOGLE_KEY_PROBLEMS, KEY_SECRET as GOOGLE_KEY_SECRET, pemBoundary as googlePemBoundary } from '../functions/_lib/google-service-account.js'; // [2026-12-22]
import { STORAGE_VARIABLE, MONTHLY_OPERATIONS_VARIABLE } from '../functions/_lib/upload-quota.js';
import { createD1, sqlite } from './d1-memory.mjs';

const ORIGIN = 'https://projekt.pages.dev';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const PROJECT = 'projekt';
const DATABASE = '01234567-89ab-cdef-0123-456789abcdef';
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;

afterEach( () => {
	globalThis.fetch = originalFetch;
	clearCaches();
} );

const keyPair = async () => {
	const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
	return { privateKey: keys.privateKey, publicKey: toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) ) };
};

const sign = async ( privateKey, claims, header = { alg: 'EdDSA', typ: 'JWT' } ) => {
	const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );
	const input = encode( header ) + '.' + encode( claims );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, privateKey, encoder.encode( input ) ) );
};

const claimsAt = ( time, extra = {} ) => ( { iss: 'http://localhost', aud: ORIGIN, scope: TOKEN_SCOPE, sub: '1', iat: time, exp: time + 300, account: ACCOUNT, project: PROJECT, database: DATABASE, ...extra } );

const fakeDatabase = ( { failing = false } = {} ) => {
	const statement = ( sql ) => ( {
		sql,
		bind () {
			return this;
		},
		async first () {
			if ( sql.includes( 'd1_migrations' ) ) {
				return { name: '0001_ddt_auth.sql', applied_at: '2026-11-25 10:11:12' };
			}
			return null;
		},
	} );
	return {
		prepare: statement,
		async batch ( statements ) {
			if ( failing ) {
				throw new Error( 'D1_ERROR: no such table: users' );
			}
			return statements.map( ( item, index ) => ( { results: [ { count: [ 3, 5, 2 ][ index ] } ], meta: { size_after: 61440 } } ) );
		},
	};
};

// [2026-12-08] vazba UPLOADS na bucket R2: list() po stránkách (cursor = index dalšího objektu), pageSize = menší stránky pro test „nejméně“
const fakeBucket = ( objects, { failing = false, pageSize = 1000 } = {} ) => {
	const calls = [];
	return {
		calls,
		async list ( options = {} ) {
			calls.push( options );
			if ( failing ) {
				throw new Error( 'list: We encountered an internal error. Please try again.' );
			}
			const start = options.cursor ? Number( options.cursor ) : 0;
			const page = objects.slice( start, start + Math.min( options.limit ?? 1000, pageSize ) );
			const next = start + page.length;
			return next < objects.length ? { objects: page, truncated: true, cursor: String( next ), delimitedPrefixes: [] } : { objects: page, truncated: false, delimitedPrefixes: [] };
		},
		async head () {},
		async get () {},
		async put () {},
		async delete () {},
		createMultipartUpload () {},
	};
};

test( 'token WordPressu: platný, podvržený, cizí klíč, jiný příjemce, účel, platnost a hodnoty', async () => {
	const { privateKey, publicKey } = await keyPair();
	const other = await keyPair();
	const time = 1_800_000_000;
	const token = await sign( privateKey, claimsAt( time ) );
	assert.deepEqual( await verifyWordpressToken( token, publicKey, ORIGIN, time ), { account: ACCOUNT, project: PROJECT, database: DATABASE, repository: '', subject: '1', issuer: 'http://localhost' } ); // [2026-11-27] repository: starší token ho nemá
	const rejects = async ( promise, code, status = 401 ) => assert.rejects( promise, ( error ) => error instanceof HttpError && error.code === code && error.status === status );
	const [ header, payload, signature ] = token.split( '.' );
	await rejects( verifyWordpressToken( header + '.' + toBase64Url( encoder.encode( JSON.stringify( claimsAt( time, { account: 'f'.repeat( 32 ) } ) ) ) ) + '.' + signature, publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( token, other.publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( token, publicKey, 'https://jiny.pages.dev', time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( await sign( privateKey, claimsAt( time, { scope: 'jiny' } ) ), publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( await sign( privateKey, claimsAt( time, { alg: 'none' } ), { alg: 'none' } ), publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( token, publicKey, ORIGIN, time + 300 + 61 ), ERRORS.EXPIRED_TOKEN );
	await verifyWordpressToken( token, publicKey, ORIGIN, time + 300 + 59 ); // rezerva na hodiny
	await rejects( verifyWordpressToken( token, publicKey, ORIGIN, time - 61 ), ERRORS.INVALID_TOKEN ); // vydaný v budoucnosti
	await rejects( verifyWordpressToken( await sign( privateKey, claimsAt( time, { exp: time + 3600 } ) ), publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN ); // příliš dlouhá platnost
	await rejects( verifyWordpressToken( await sign( privateKey, claimsAt( time, { project: 'Neplatný projekt' } ) ), publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( 'a.b', publicKey, ORIGIN, time ), ERRORS.INVALID_TOKEN );
	await rejects( verifyWordpressToken( token, '', ORIGIN, time ), ERRORS.SERVER_MISCONFIGURED, 500 );
	await rejects( verifyWordpressToken( token, 'neplatny-klic', ORIGIN, time ), ERRORS.SERVER_MISCONFIGURED, 500 );
	assert.equal( ( await verifyWordpressToken( await sign( privateKey, claimsAt( time, { account: '', database: '' } ) ), publicKey, ORIGIN, time ) ).account, '' ); // bez účtu: jen nastavení a databáze
	assert.equal( payload.length > 0, true );
} );

test( 'trasa: CORS, metody, chybějící a neplatný token, odpověď bez API tokenu', async () => {
	const { privateKey, publicKey } = await keyPair();
	const env = { WORDPRESS_PUBLIC_KEY: publicKey, DB: fakeDatabase(), ALLOWED_ORIGINS: 'http://localhost, https://example.cz', RP_ID: 'example.cz' };
	const call = ( method, headers = {} ) => handleDashboardRequest( { request: new Request( ORIGIN + '/api/dashboard', { method, headers } ), env } );

	const preflight = await call( 'OPTIONS', { Origin: 'http://localhost', 'Access-Control-Request-Headers': 'authorization' } );
	assert.equal( preflight.status, 204 );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Headers' ), /Authorization/ );

	const post = await call( 'POST' );
	assert.equal( post.status, 405 );
	assert.equal( ( await post.json() ).error, ERRORS.METHOD_NOT_ALLOWED );

	const anonymous = await call( 'GET' );
	assert.equal( anonymous.status, 401 );
	assert.equal( anonymous.headers.get( 'Access-Control-Allow-Origin' ), '*' ); // chybu přečte i modul nástěnky
	assert.equal( ( await anonymous.json() ).error, ERRORS.UNAUTHENTICATED );

	const forged = await call( 'GET', { Authorization: 'Bearer ' + await sign( ( await keyPair() ).privateKey, claimsAt( Math.floor( Date.now() / 1000 ) ) ) } );
	assert.equal( forged.status, 401 );
	assert.equal( ( await forged.json() ).error, ERRORS.INVALID_TOKEN );

	globalThis.fetch = async () => assert.fail( 'bez DASHBOARD_API_TOKEN se API Cloudflare nevolá' );
	const response = await call( 'GET', { Authorization: 'Bearer ' + await sign( privateKey, claimsAt( Math.floor( Date.now() / 1000 ) ) ) } );
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( response.headers.get( 'Cache-Control' ), 'no-store' );
	const report = await response.json();
	assert.deepEqual( report.settings, { database: true, ssoPrivateKey: KEY_STATES.MISSING, ssoMessage: report.settings.ssoMessage, ssoPublicKey: null, allowedOrigins: [ 'http://localhost', 'https://example.cz' ], rpId: 'example.cz', rpName: null, apiToken: false } );
	assert.match( report.settings.ssoMessage, /SSO_PRIVATE_KEY/ );
	assert.deepEqual( report.database, { sizeBytes: 61440, users: 3, credentials: 5, sessions: 2, lastMigration: { name: '0001_ddt_auth.sql', appliedAt: '2026-11-25 10:11:12' } } );
	assert.equal( report.cloudflare.error.code, ERRORS.TOKEN_MISSING );
	assert.deepEqual( report.target, { account: ACCOUNT, project: PROJECT, database: DATABASE } );
	// [2026-12-02] přehled proměnných bez API tokenu: jen běžící nasazení (nastavení projektu nejde přečíst)
	assert.deepEqual( report.variables.config, { available: false, error: null } );
	const byName = Object.fromEntries( report.variables.items.map( ( item ) => [ item.name, item ] ) );
	assert.deepEqual( report.variables.items.slice( 0, VARIABLES.length ).map( ( item ) => item.name ), VARIABLES.map( ( item ) => item.name ) );
	assert.deepEqual( byName.DB.runtime, { present: true, binding: 'd1' } );
	assert.equal( byName.DB.check.works, true );
	assert.equal( byName.WORDPRESS_PUBLIC_KEY.runtime.value, publicKey ); // veřejný klíč není tajný – ukáže se celý
	assert.deepEqual( byName.ALLOWED_ORIGINS.check, { origins: [ 'http://localhost', 'https://example.cz' ], invalid: [] } );
	assert.equal( byName.RP_ID.check.valid, true );
	assert.equal( byName.DASHBOARD_API_TOKEN.sync, VARIABLE_SYNC.MISSING );
	assert.equal( byName.DASHBOARD_API_TOKEN.configured, null );
	assert.equal( byName.SSO_PRIVATE_KEY.check.state, KEY_STATES.MISSING );

	const missingKey = await handleDashboardRequest( { request: new Request( ORIGIN + '/api/dashboard', { headers: { Authorization: 'Bearer a.b.c' } } ), env: {} } );
	assert.equal( missingKey.status, 500 );
	assert.equal( ( await missingKey.json() ).error, ERRORS.SERVER_MISCONFIGURED );
} );

test( 'databáze: chybějící vazba a chyba dotazu', async () => {
	const report = await buildReport( {}, { account: '', project: '', database: '' } );
	assert.equal( report.database.error.code, ERRORS.NOT_CONFIGURED );
	assert.equal( report.settings.database, false );
	const failing = await buildReport( { DB: fakeDatabase( { failing: true } ) }, { account: '', project: '', database: '' } );
	assert.equal( failing.database.error.code, ERRORS.DATABASE );
	assert.match( failing.database.error.message, /no such table/ );
} );

const SETTINGS = Object.fromEntries( Object.values( DATASETS ).map( ( name ) => [ name, { enabled: true, maxDuration: 2_678_400, notOlderThan: 2_678_400 } ] ) );

const deployment = ( id, status, commit, environment = 'production', created = '2026-11-27T10:00:00Z' ) => ( {
	id, short_id: id.slice( 0, 8 ), url: `https://${ id.slice( 0, 8 ) }.projekt.pages.dev`, environment, created_on: created, is_skipped: false,
	latest_stage: { name: 'deploy', status, ended_on: created },
	deployment_trigger: { type: 'ad_hoc', metadata: { branch: 'main', commit_hash: commit, commit_message: 'Export webu\n\nPodrobnosti', commit_dirty: false } },
} );

const graphqlData = {
	pagesToday: [ { sum: { requests: 1200, errors: 3 }, dimensions: { scriptName: 'pages-worker--1' } } ],
	workersToday: [ { sum: { requests: 300, errors: 0 }, dimensions: { scriptName: 'jiny-worker' } } ],
	d1Today: [
		{ sum: { rowsRead: 5000, rowsWritten: 40, readQueries: 900, writeQueries: 20 }, dimensions: { databaseId: DATABASE } },
		{ sum: { rowsRead: 100, rowsWritten: 1, readQueries: 10, writeQueries: 1 }, dimensions: { databaseId: 'ffffffff-89ab-cdef-0123-456789abcdef' } },
	],
	d1Storage: [ { max: { databaseSizeBytes: 61440 }, dimensions: { databaseId: DATABASE } }, { max: { databaseSizeBytes: 4096 }, dimensions: { databaseId: 'ffffffff-89ab-cdef-0123-456789abcdef' } } ],
	pagesErrorCounts: [
		{ sum: { requests: 2 }, dimensions: { status: 'scriptThrewException', scriptName: 'pages-worker--1' } },
		{ sum: { requests: 1 }, dimensions: { status: 'exceededResources', scriptName: 'pages-worker--1' } },
	],
	pagesErrorLast: [
		{ sum: { requests: 1 }, dimensions: { status: 'exceededResources', scriptName: 'pages-worker--1', datetimeMinute: '2026-11-27T09:30:00Z' } },
		{ sum: { requests: 1 }, dimensions: { status: 'scriptThrewException', scriptName: 'pages-worker--1', datetimeMinute: '2026-11-27T08:15:00Z' } },
		{ sum: { requests: 1 }, dimensions: { status: 'scriptThrewException', scriptName: 'pages-worker--1', datetimeMinute: '2026-11-26T08:15:00Z' } },
	],
	d1ErrorCounts: [ { count: 4, dimensions: { error: 'D1_ERROR: no such table: foo' } } ],
	d1ErrorLast: [ { count: 1, dimensions: { error: 'D1_ERROR: no such table: foo', datetimeMinute: '2026-11-25T12:00:00Z' } } ],
};

// [2026-12-08] odpověď vlastního dotazu GraphQL pro R2 (readR2Analytics())
const R2_SETTINGS = Object.fromEntries( Object.values( R2_DATASETS ).map( ( name ) => [ name, { enabled: true, maxDuration: 2_678_400, notOlderThan: 2_678_400 } ] ) );
const r2GraphqlData = {
	r2Storage: [
		{ max: { objectCount: 1, payloadSize: 100, metadataSize: 0 }, dimensions: { bucketName: 'jiny' } },
		{ max: { objectCount: 12, payloadSize: 3_400_000, metadataSize: 2_000 }, dimensions: { bucketName: 'ddt-uploads' } },
	],
	r2Operations: [
		{ sum: { requests: 40 }, dimensions: { actionType: 'PutObject', bucketName: 'ddt-uploads' } },
		{ sum: { requests: 9 }, dimensions: { actionType: 'ListObjects', bucketName: 'ddt-uploads' } },
		{ sum: { requests: 5 }, dimensions: { actionType: 'GetObject', bucketName: 'jiny' } },
		{ sum: { requests: 2 }, dimensions: { actionType: 'DeleteObject', bucketName: 'ddt-uploads' } },
		{ sum: { requests: 1 }, dimensions: { actionType: 'NovaOperace', bucketName: 'ddt-uploads' } },
	],
	r2ErrorCounts: [
		{ sum: { requests: 3 }, dimensions: { actionType: 'PutObject', actionStatus: 'userError', bucketName: 'ddt-uploads' } },
		{ sum: { requests: 1 }, dimensions: { actionType: 'GetObject', actionStatus: 'internalError', bucketName: 'jiny' } },
	],
	r2ErrorLast: [
		{ sum: { requests: 1 }, dimensions: { actionType: 'PutObject', actionStatus: 'userError', bucketName: 'ddt-uploads', datetime: '2026-11-27T09:31:12Z' } },
		{ sum: { requests: 1 }, dimensions: { actionType: 'PutObject', actionStatus: 'userError', bucketName: 'ddt-uploads', datetime: '2026-11-26T09:31:12Z' } },
	],
};

/** @returns {Response|null} odpověď na dotazy GraphQL pro R2 (nastavení tarifu a data), jiný dotaz = null */
const r2Graphql = ( query, data = r2GraphqlData ) => {
	if ( query.includes( 'DdtDashboardR2Settings' ) ) {
		return new Response( JSON.stringify( { data: { viewer: { accounts: [ { settings: R2_SETTINGS } ] } }, errors: null } ) );
	}
	if ( query.includes( 'DdtDashboardR2' ) ) {
		return new Response( JSON.stringify( { data: { viewer: { accounts: [ data ] } }, errors: null } ) );
	}
	return null;
};

test( 's API tokenem: projekt, domény, nasazení, čerpání a chyby; paměť instance', async () => {
	const { privateKey, publicKey } = await keyPair();
	const requests = [];
	globalThis.fetch = async ( url, options = {} ) => {
		requests.push( { url: String( url ), options } );
		assert.equal( options.headers.Authorization, 'Bearer tajny-token' );
		const path = String( url ).replace( 'https://api.cloudflare.com/client/v4', '' );
		const ok = ( result ) => new Response( JSON.stringify( { success: true, errors: [], result } ), { headers: { 'Content-Type': 'application/json' } } );
		if ( path === `/accounts/${ ACCOUNT }/pages/projects/${ PROJECT }` ) {
			return ok( { name: PROJECT, subdomain: 'projekt.pages.dev', production_branch: 'main', created_on: '2026-11-25T00:00:00Z', domains: [ 'projekt.pages.dev', 'example.cz' ], canonical_deployment: deployment( 'aaaaaaaa-1', 'success', 'a'.repeat( 40 ) ), latest_deployment: deployment( 'bbbbbbbb-2', 'failure', 'b'.repeat( 40 ) ) } );
		}
		if ( path.endsWith( '/domains' ) ) {
			return ok( [ { name: 'example.cz', status: 'pending', verification_data: { status: 'pending', error_message: 'CNAME record not set' } } ] );
		}
		if ( path.includes( '/deployments?per_page=' ) ) {
			return ok( [ deployment( 'bbbbbbbb-2', 'failure', 'b'.repeat( 40 ) ), deployment( 'aaaaaaaa-1', 'success', 'a'.repeat( 40 ) ), deployment( 'cccccccc-3', 'success', 'c'.repeat( 40 ), 'preview' ) ] );
		}
		if ( path === '/graphql' ) {
			const query = JSON.parse( options.body ).query;
			if ( query.includes( 'DdtDashboardSettings' ) ) {
				return new Response( JSON.stringify( { data: { viewer: { accounts: [ { settings: SETTINGS } ] } }, errors: null } ) );
			}
			if ( query.includes( 'DdtDashboardR2' ) ) { // [2026-12-08] R2 má vlastní dotaz – čerpání Pages a D1 ho neobsahuje
				assert.match( query, new RegExp( `accountTag: "${ ACCOUNT }"` ) );
				assert.equal( query.includes( DATASETS.D1 ), false );
				return r2Graphql( query );
			}
			assert.equal( query.includes( R2_DATASETS.OPERATIONS ), false );
			assert.match( query, new RegExp( `accountTag: "${ ACCOUNT }"` ) );
			assert.match( query, /status_neq: "success"/ );
			assert.match( query, new RegExp( `databaseId: "${ DATABASE }"` ) );
			return new Response( JSON.stringify( { data: { viewer: { accounts: [ graphqlData ] } }, errors: null } ) );
		}
		return new Response( JSON.stringify( { success: false, errors: [ { code: 7003, message: 'No route' } ] } ), { status: 404 } );
	};
	const env = { WORDPRESS_PUBLIC_KEY: publicKey, DB: fakeDatabase(), DASHBOARD_API_TOKEN: 'tajny-token' };
	const call = async () => handleDashboardRequest( { request: new Request( ORIGIN + '/api/dashboard', { headers: { Authorization: 'Bearer ' + await sign( privateKey, claimsAt( Math.floor( Date.now() / 1000 ) ) ) } } ), env } );
	const report = await ( await call() ).json();

	assert.equal( report.settings.apiToken, true );
	assert.equal( JSON.stringify( report ).includes( 'tajny-token' ), false );
	const { project, domains, deployments, usage, errors } = report.cloudflare;
	assert.equal( project.productionBranch, 'main' );
	assert.equal( project.canonical.commitHash, 'a'.repeat( 40 ) );
	assert.equal( project.canonical.commitMessage, 'Export webu' ); // jen první řádek
	assert.equal( project.latest.status, 'failure' );
	assert.deepEqual( domains.items, [ { name: 'example.cz', status: 'pending', error: 'CNAME record not set' } ] );
	assert.deepEqual( deployments.items.map( ( item ) => [ item.shortId, item.environment, item.status ] ), [ [ 'bbbbbbbb', 'production', 'failure' ], [ 'aaaaaaaa', 'production', 'success' ], [ 'cccccccc', 'preview', 'success' ] ] );
	assert.equal( usage.pagesFunctions.requests, 1200 );
	assert.equal( usage.workers.requests, 300 );
	assert.deepEqual( usage.d1.database, { rowsRead: 5000, rowsWritten: 40, readQueries: 900, writeQueries: 20 } );
	assert.equal( usage.d1.rowsRead, 5100 ); // limit bezplatného tarifu je na účet
	assert.deepEqual( usage.d1Storage, { accountBytes: 65536, databaseBytes: 61440, databases: 2 } );
	assert.equal( usage.dayStart, isoTime( utcDayStart( Math.floor( Date.now() / 1000 ) ) ) );
	assert.equal( errors.pagesFunctions.total, 3 );
	assert.deepEqual( errors.pagesFunctions.items.map( ( item ) => [ item.status, item.count, item.last ] ), [ [ 'exceededResources', 1, '2026-11-27T09:30:00Z' ], [ 'scriptThrewException', 2, '2026-11-27T08:15:00Z' ] ] );
	assert.deepEqual( errors.d1.items, [ { error: 'D1_ERROR: no such table: foo', count: 4, last: '2026-11-25T12:00:00Z' } ] );
	// [2026-12-08] R2 celého účtu
	const r2 = report.cloudflare.r2;
	assert.equal( r2.monthStart, isoTime( utcMonthStart( Math.floor( Date.now() / 1000 ) ) ) );
	assert.deepEqual( r2.storage.buckets, [ { name: 'ddt-uploads', objects: 12, bytes: 3_402_000 }, { name: 'jiny', objects: 1, bytes: 100 } ] );
	assert.deepEqual( [ r2.storage.objects, r2.storage.bytes ], [ 13, 3_402_100 ] );
	assert.deepEqual( [ r2.operations.classA, r2.operations.classB, r2.operations.free, r2.operations.other, r2.operations.complete ], [ 49, 5, 2, 1, true ] );
	assert.deepEqual( r2.operations.otherTypes, [ 'NovaOperace' ] );
	assert.deepEqual( r2.operations.buckets.map( ( bucket ) => [ bucket.name, bucket.classA, bucket.classB ] ), [ [ 'ddt-uploads', 49, 0 ], [ 'jiny', 0, 5 ] ] );
	assert.equal( r2.errors.total, 4 );
	assert.deepEqual( r2.errors.items, [
		{ actionType: 'PutObject', actionStatus: 'userError', bucketName: 'ddt-uploads', count: 3, last: '2026-11-27T09:31:12Z' },
		{ actionType: 'GetObject', actionStatus: 'internalError', bucketName: 'jiny', count: 1, last: null },
	] );
	assert.equal( report.r2.error.code, ERRORS.NOT_CONFIGURED ); // bez vazby UPLOADS (přijímání souborů vypnuté)

	const count = requests.length;
	const again = await ( await call() ).json();
	assert.equal( requests.length, count ); // druhý dotaz do minuty z paměti instance
	assert.ok( again.cloudflare.cachedAt );
} );

test( 's API tokenem: chybějící oprávnění a nedostupná datová sada nezastaví ostatní části', async () => {
	globalThis.fetch = async ( url, options = {} ) => {
		const path = String( url ).replace( 'https://api.cloudflare.com/client/v4', '' );
		if ( path === '/graphql' ) {
			const query = JSON.parse( options.body ).query;
			if ( query.includes( 'DdtDashboardSettings' ) ) {
				return new Response( JSON.stringify( { data: { viewer: { accounts: [ { settings: { ...SETTINGS, [ DATASETS.WORKERS ]: { enabled: false, maxDuration: 0, notOlderThan: 0 } } } ] } } } ) );
			}
			if ( query.includes( 'DdtDashboardR2' ) ) { // [2026-12-08] neznámé pole v dotazu R2 zahodí jen R2, ne čerpání Pages a D1
				return new Response( JSON.stringify( { data: null, errors: [ { message: 'unknown field "r2Storage"' } ] } ) );
			}
			assert.equal( query.includes( DATASETS.WORKERS ), false ); // nedostupná sada se do dotazu nedává
			return new Response( JSON.stringify( { data: { viewer: { accounts: [ { ...graphqlData, d1Today: null } ] } }, errors: [ { message: 'not authorized for that account', path: [ 'viewer', 'accounts', 0, 'd1Today' ] } ] } ) );
		}
		return new Response( JSON.stringify( { success: false, errors: [ { code: 10000, message: 'Authentication error' } ] } ), { status: 403 } );
	};
	const report = await buildReport( { DB: fakeDatabase(), DASHBOARD_API_TOKEN: 'x' }, { account: ACCOUNT, project: PROJECT, database: DATABASE } );
	assert.deepEqual( report.cloudflare.project.error, { code: ERRORS.CLOUDFLARE_API, message: 'Authentication error', status: 403, cloudflareCode: 10000 } );
	assert.equal( report.cloudflare.deployments.error.code, ERRORS.CLOUDFLARE_API );
	assert.equal( report.cloudflare.usage.workers.error.code, ERRORS.DISABLED );
	assert.equal( report.cloudflare.usage.d1.error.code, ERRORS.GRAPHQL );
	assert.match( report.cloudflare.usage.d1.error.message, /not authorized/ );
	assert.equal( report.cloudflare.usage.pagesFunctions.requests, 1200 );
	assert.equal( report.database.users, 3 );
	assert.equal( report.cloudflare.r2.error.code, ERRORS.GRAPHQL ); // [2026-12-08]
	assert.match( report.cloudflare.r2.error.message, /unknown field/ );
} );

test( 'čerpání: bez chyb, bez databáze a omezený rozsah tarifu', () => {
	const time = utcDayStart( 1_800_000_000 ) + 3600;
	const settings = { ...SETTINGS, [ DATASETS.PAGES ]: { enabled: true, maxDuration: 86400, notOlderThan: 259200 } };
	const shaped = shapeAnalytics( { data: { viewer: { accounts: [ { ...graphqlData, pagesErrorCounts: [], pagesErrorLast: [] } ] } }, errors: [] }, {
		settings, claims: { account: ACCOUNT, project: PROJECT, database: '' }, time, dayStart: utcDayStart( time ), errorSince: { pages: time - 86400 },
	} );
	assert.deepEqual( shaped.errors.pagesFunctions, { since: isoTime( time - 86400 ), total: 0, items: [] } );
	assert.equal( shaped.errors.d1.error.code, ERRORS.NOT_CONFIGURED );
	assert.equal( shaped.usage.d1.database, null );
	assert.equal( shaped.usage.d1Storage.databaseBytes, null );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-02] Přehled proměnných a tajných klíčů (report.variables)

test( 'proměnné: tajné hodnoty jen začátek, konec, délka a otisk; krátké vůbec', async () => {
	assert.deepEqual( await secretFacts( 'kratka' ), { length: 6, preview: null, fingerprint: null } );
	const token = 'cfApiToken0123456789abcdefghijklmnopqrstuv';
	assert.deepEqual( await secretFacts( token ), { length: 42, preview: 'cfAp…stuv', fingerprint: await fingerprintOf( token ) } );
	assert.match( await fingerprintOf( token ), /^[0-9a-f]{12}$/ );
	assert.equal( ( await secretFacts( 'github_pat_11AAAAAAA0' + 'x'.repeat( 60 ) ) ).preview, 'github_pat_11AA…xxxx' ); // veřejná předpona celá
	assert.equal( ( await secretFacts( 'abcdefghij_klm_' + 'Z'.repeat( 10 ) ) ).preview, 'abcd…ZZZZ' ); // dlouhá „předpona“ krátké hodnoty se nebere
	assert.equal( ( await secretFacts( token, false ) ).preview, null );
	assert.equal( ( await secretFacts( 'a'.repeat( 20 ) ) ).preview, 'aaa…aaa' ); // nejvýš šestina délky z každé strany
} );

test( 'proměnné: datum vypršení tokenu GitHubu z hlavičky', () => {
	assert.equal( githubExpiration( '2027-01-31 12:00:00 UTC' ), '2027-01-31T12:00:00Z' );
	assert.equal( githubExpiration( '2027-01-31 12:00:00 +0100' ), '2027-01-31T11:00:00Z' );
	assert.equal( githubExpiration( '2027-01-31 12:00:00 -05:00' ), '2027-01-31T17:00:00Z' );
	assert.equal( githubExpiration( null ), null );
	assert.equal( githubExpiration( 'zítra' ), null );
} );

test( 'proměnné: ověření tokenu GitHubu – platný, neplatný, bez oprávnění, bez repozitáře, datum „teď“', async () => {
	const time = 1_800_000_000;
	const respond = ( status, headers = {}, body = {} ) => {
		globalThis.fetch = async ( url, options ) => {
			assert.equal( options.headers[ 'User-Agent' ].length > 0, true );
			return new Response( JSON.stringify( body ), { status, headers } );
		};
	};
	respond( 200, { 'github-authentication-token-expiration': '2027-01-31 12:00:00 UTC', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990' } );
	assert.deepEqual( await checkGithubToken( 't', 'iiic/web', time ), { valid: true, access: 'ok', repository: 'iiic/web', expiresOn: '2027-01-31T12:00:00Z', expirationUnreliable: false, rateLimit: 5000, rateRemaining: 4990, acceptedPermissions: null, status: 200 } );
	respond( 200, { 'github-authentication-token-expiration': isoTime( time + 30 ).replace( 'T', ' ' ).replace( 'Z', ' UTC' ) } );
	const current = await checkGithubToken( 't', 'iiic/web', time );
	assert.equal( current.expiresOn, null );
	assert.equal( current.expirationUnreliable, true );
	respond( 401, {}, { message: 'Bad credentials' } );
	const invalid = await checkGithubToken( 't', 'iiic/web', time );
	assert.equal( invalid.valid, false );
	assert.equal( invalid.error.message, 'Bad credentials' );
	respond( 403, { 'x-accepted-github-permissions': 'administration=read', 'x-ratelimit-remaining': '4000' }, { message: 'Resource not accessible by personal access token' } );
	const denied = await checkGithubToken( 't', 'iiic/web', time );
	assert.deepEqual( [ denied.valid, denied.access, denied.acceptedPermissions ], [ true, 'denied', 'administration=read' ] );
	respond( 403, { 'x-ratelimit-remaining': '0' }, { message: 'API rate limit exceeded' } );
	assert.equal( ( await checkGithubToken( 't', 'iiic/web', time ) ).valid, null );
	respond( 404, {}, { message: 'Not Found' } );
	assert.equal( ( await checkGithubToken( 't', 'iiic/web', time ) ).access, 'no-repository' );
	globalThis.fetch = async ( url ) => {
		assert.equal( String( url ), 'https://api.github.com/rate_limit' ); // bez repozitáře jen platnost
		return new Response( '{}' );
	};
	assert.equal( ( await checkGithubToken( 't', '', time ) ).access, 'unknown' );
} );

test( 'proměnné: ověření tokenu Cloudflare – uživatele, účtu, neplatný a nedostupné API', async () => {
	const fail = ( status, code, message ) => new Response( JSON.stringify( { success: false, errors: [ { code, message } ] } ), { status } );
	const ok = ( result ) => new Response( JSON.stringify( { success: true, errors: [], result } ) );
	globalThis.fetch = async ( url ) => String( url ).endsWith( '/user/tokens/verify' ) ? ok( { id: 'abc', status: 'active', expires_on: '2027-01-01T00:00:00Z' } ) : assert.fail( 'token uživatele stačí ověřit jednou' );
	assert.deepEqual( await verifyCloudflareToken( 't', ACCOUNT ), { valid: true, owner: 'user', id: 'abc', status: 'active', expiresOn: '2027-01-01T00:00:00Z', notBefore: null } );
	globalThis.fetch = async ( url ) => String( url ).endsWith( '/user/tokens/verify' ) ? fail( 401, 1000, 'Invalid API Token' ) : ok( { id: 'def', status: 'expired' } );
	assert.deepEqual( await verifyCloudflareToken( 't', ACCOUNT ), { valid: true, owner: 'account', id: 'def', status: 'expired', expiresOn: null, notBefore: null } );
	globalThis.fetch = async () => fail( 401, 1000, 'Invalid API Token' );
	const invalid = await verifyCloudflareToken( 't', ACCOUNT );
	assert.equal( invalid.valid, false );
	assert.equal( invalid.error.message, 'Invalid API Token' );
	globalThis.fetch = async () => fail( 503, 0, 'Service unavailable' );
	assert.equal( ( await verifyCloudflareToken( 't', '' ) ).valid, null ); // o tokenu nic neříká
} );

test( 'proměnné: nasazené, čekající na nasazení, změněné, odebrané, tajná uložená jako text; hodnoty neuniknou', async () => {
	const sso = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
	const ssoJwk = await crypto.subtle.exportKey( 'jwk', sso.privateKey );
	const ssoValue = JSON.stringify( { d: ssoJwk.d, kty: 'OKP', crv: 'Ed25519', x: ssoJwk.x } ); // soukromá část na začátku – začátek hodnoty se ukázat nesmí
	const apiToken = 'cfApiToken0123456789abcdefghijklmnopqrstuv';
	const githubToken = 'github_pat_11AAAAAAA0' + 'Q'.repeat( 60 );
	const zoneToken = 'zoneToken-0123456789ABCDEFGHIJKLMNOPQRSTU';
	const env = {
		DB: fakeDatabase(),
		ASSETS: { fetch () {} }, // vazba platformy – v přehledu není
		WORDPRESS_PUBLIC_KEY: 'verejny-klic-wordpressu',
		DASHBOARD_API_TOKEN: apiToken,
		DASHBOARD_GITHUB_TOKEN: githubToken,
		ZONE_SETTINGS_API_TOKEN: zoneToken,
		SSO_PRIVATE_KEY: ssoValue,
		ALLOWED_ORIGINS: 'https://wp.example.cz, https://example.cz/cesta, example.cz',
		RP_ID: 'example.cz',
		RP_NAME: 'Web',
		STARA_PROMENNA: 'kratka',
		UPLOADS: fakeBucket( [ { key: 'uploads/2026-12-08/a-soubor.pdf', size: 10, uploaded: new Date() } ] ), // [2026-12-08]
	};
	globalThis.fetch = async ( url, options = {} ) => {
		const address = String( url );
		const ok = ( result ) => new Response( JSON.stringify( { success: true, errors: [], result } ) );
		if ( address.startsWith( 'https://api.github.com' ) ) {
			assert.equal( address, 'https://api.github.com/repos/iiic/web/traffic/clones' );
			assert.equal( options.headers.Authorization, 'Bearer ' + githubToken );
			return new Response( '{"count":1}', { headers: { 'github-authentication-token-expiration': '2027-01-31 12:00:00 +0100', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999' } } );
		}
		const path = address.replace( 'https://api.cloudflare.com/client/v4', '' );
		if ( path === '/user/tokens/verify' ) {
			return options.headers.Authorization === 'Bearer ' + zoneToken
				? new Response( JSON.stringify( { success: false, errors: [ { code: 1000, message: 'Invalid API Token' } ] } ), { status: 401 } )
				: ok( { id: 'a'.repeat( 32 ), status: 'active', expires_on: '2026-12-20T00:00:00Z' } );
		}
		if ( path === `/accounts/${ ACCOUNT }/tokens/verify` ) {
			return ok( { id: 'b'.repeat( 32 ), status: 'active' } ); // token zóny je token účtu
		}
		assert.equal( options.headers.Authorization, 'Bearer ' + apiToken );
		if ( path === `/accounts/${ ACCOUNT }/pages/projects/${ PROJECT }` ) {
			return ok( {
				name: PROJECT, production_branch: 'main', domains: [], canonical_deployment: deployment( 'aaaaaaaa-1', 'success', 'a'.repeat( 40 ) ),
				deployment_configs: {
					production: {
						env_vars: {
							DASHBOARD_API_TOKEN: { type: 'secret_text', value: '' },
							DASHBOARD_GITHUB_TOKEN: { type: 'plain_text', value: githubToken }, // tajná hodnota uložená jako Text
							SSO_PRIVATE_KEY: { type: 'secret_text', value: '' },
							ALLOWED_ORIGINS: { type: 'plain_text', value: 'https://wp.example.cz' }, // změněná po nasazení
							RP_ID: { type: 'plain_text', value: 'example.cz' },
							NOVA_PROMENNA: { type: 'secret_text', value: '' }, // přidaná po nasazení
						},
						d1_databases: { DB: { id: DATABASE } },
						r2_buckets: { UPLOADS: { name: 'ddt-uploads' } }, // [2026-12-08] vazba R2 má název bucketu, ne ID
						wrangler_config_hash: 'abc123',
					},
					preview: { env_vars: { RP_ID: { type: 'plain_text', value: 'example.cz' } } },
				},
			} );
		}
		if ( path.endsWith( '/domains' ) || path.includes( '/deployments?' ) ) {
			return ok( [] );
		}
		if ( path === '/graphql' ) {
			const query = JSON.parse( options.body ).query;
			return r2Graphql( query ) ?? new Response( JSON.stringify( { data: { viewer: { accounts: [ query.includes( 'DdtDashboardSettings' ) ? { settings: SETTINGS } : graphqlData ] } } } ) );
		}
		return assert.fail( 'nečekaný dotaz ' + address );
	};
	const report = await buildReport( env, { account: ACCOUNT, project: PROJECT, database: DATABASE, repository: 'iiic/web' } );
	const json = JSON.stringify( report );
	for ( const secret of [ apiToken, githubToken, zoneToken, ssoValue, ssoJwk.d, ssoJwk.d.slice( 0, 8 ), 'kratka' ] ) {
		assert.equal( json.includes( secret ), false, 'odpověď nesmí obsahovat tajnou hodnotu ' + secret.slice( 0, 4 ) );
	}
	assert.deepEqual( report.variables.config, { available: true, error: null, preview: true, wrangler: true } );
	const byName = Object.fromEntries( report.variables.items.map( ( item ) => [ item.name, item ] ) );
	assert.equal( byName.ASSETS, undefined );
	assert.deepEqual( report.variables.items.map( ( item ) => item.name ), [ ...VARIABLES.map( ( item ) => item.name ), 'NOVA_PROMENNA', 'STARA_PROMENNA' ] );

	assert.equal( byName.DB.sync, VARIABLE_SYNC.DEPLOYED );
	assert.deepEqual( byName.DB.configured, { production: VARIABLE_KINDS.BINDING, preview: null, binding: 'd1' } );
	assert.deepEqual( byName.DB.check, { works: true, configuredId: DATABASE, wordpressId: DATABASE, matches: true } );
	assert.equal( byName.WORDPRESS_PUBLIC_KEY.sync, VARIABLE_SYNC.DEPLOYED ); // z wrangler.toml – v nastavení projektu být nemusí
	assert.equal( byName.WORDPRESS_PUBLIC_KEY.runtime.value, 'verejny-klic-wordpressu' );

	const dashboard = byName.DASHBOARD_API_TOKEN;
	assert.equal( dashboard.sync, VARIABLE_SYNC.DEPLOYED );
	assert.deepEqual( dashboard.runtime, { present: true, length: 42, preview: 'cfAp…stuv', fingerprint: await fingerprintOf( apiToken ) } );
	assert.deepEqual( [ dashboard.check.valid, dashboard.check.owner, dashboard.check.status, dashboard.check.expiresOn ], [ true, 'user', 'active', '2026-12-20T00:00:00Z' ] );
	assert.deepEqual( dashboard.check.permissions, { pagesRead: true, accountAnalyticsRead: true } );

	const github = byName.DASHBOARD_GITHUB_TOKEN;
	assert.equal( github.configured.production, VARIABLE_KINDS.PLAIN ); // modul nástěnky upozorní: uložená jako Text
	assert.equal( github.runtime.preview, 'github_pat_11AA…QQQQ' );
	assert.deepEqual( [ github.check.valid, github.check.access, github.check.expiresOn ], [ true, 'ok', '2027-01-31T11:00:00Z' ] );

	assert.equal( byName.ZONE_SETTINGS_API_TOKEN.sync, VARIABLE_SYNC.REMOVED );
	assert.deepEqual( [ byName.ZONE_SETTINGS_API_TOKEN.check.valid, byName.ZONE_SETTINGS_API_TOKEN.check.owner ], [ true, 'account' ] );

	const ssoItem = byName.SSO_PRIVATE_KEY;
	assert.equal( ssoItem.runtime.preview, null ); // JSON – začátek by mohl být ze soukromé části
	assert.equal( ssoItem.runtime.length, ssoValue.length );
	assert.deepEqual( ssoItem.check, { state: KEY_STATES.OK, message: null, publicKey: ssoJwk.x } );
	assert.equal( report.settings.ssoPublicKey, ssoJwk.x );

	assert.equal( byName.ALLOWED_ORIGINS.sync, VARIABLE_SYNC.CHANGED );
	assert.deepEqual( byName.ALLOWED_ORIGINS.check, { origins: [ 'https://wp.example.cz', 'https://example.cz' ], invalid: [ 'example.cz' ] } ); // cestu API zahodí, bez schématu to adresa není
	assert.equal( byName.RP_ID.sync, VARIABLE_SYNC.DEPLOYED );
	assert.equal( byName.RP_ID.configured.preview, VARIABLE_KINDS.PLAIN );
	assert.equal( byName.RP_NAME.sync, VARIABLE_SYNC.DEPLOYED );
	assert.equal( byName.RP_NAME.runtime.value, 'Web' );
	// [2026-12-08] vazba UPLOADS: výpis bucketu funguje, název bucketu z nastavení projektu
	assert.deepEqual( byName.UPLOADS.runtime, { present: true, binding: 'r2' } );
	assert.deepEqual( byName.UPLOADS.configured, { production: VARIABLE_KINDS.BINDING, preview: null, binding: 'r2' } );
	assert.deepEqual( byName.UPLOADS.check, { works: true, error: null, configuredBucket: 'ddt-uploads' } );
	assert.equal( report.r2.objects, 1 );
	assert.equal( json.includes( 'soubor.pdf' ), false ); // názvy souborů odpověď neobsahuje (WordPress ji ukládá do databáze)

	assert.deepEqual( byName.NOVA_PROMENNA, { name: 'NOVA_PROMENNA', known: false, kind: VARIABLE_KINDS.SECRET, use: 'other', toml: false, runtime: { present: false }, configured: { production: VARIABLE_KINDS.SECRET, preview: null, binding: null }, sync: VARIABLE_SYNC.PENDING, check: null } );
	assert.deepEqual( byName.STARA_PROMENNA.runtime, { present: true, length: 6, preview: null, fingerprint: null } );
	assert.equal( byName.STARA_PROMENNA.sync, VARIABLE_SYNC.REMOVED );
} );

test( 'proměnné: token bez oprávnění k projektu – přehled jen z běžícího nasazení', async () => {
	globalThis.fetch = async ( url, options = {} ) => {
		const path = String( url ).replace( 'https://api.cloudflare.com/client/v4', '' );
		if ( path === '/user/tokens/verify' ) {
			return new Response( JSON.stringify( { success: true, result: { id: 'x', status: 'active' } } ) );
		}
		if ( path === '/graphql' ) {
			return new Response( JSON.stringify( { data: { viewer: { accounts: [ JSON.parse( options.body ).query.includes( 'DdtDashboardSettings' ) ? {} : graphqlData ] } }, errors: [ { message: 'not authorized for that account' } ] } ) );
		}
		return new Response( JSON.stringify( { success: false, errors: [ { code: 10000, message: 'Authentication error' } ] } ), { status: 403 } );
	};
	const report = await buildReport( { DB: fakeDatabase(), DASHBOARD_API_TOKEN: 'x'.repeat( 40 ) }, { account: ACCOUNT, project: PROJECT, database: DATABASE } );
	assert.equal( report.variables.config.available, false );
	assert.equal( report.variables.config.error.status, 403 );
	const dashboard = report.variables.items.find( ( item ) => item.name === 'DASHBOARD_API_TOKEN' );
	assert.equal( dashboard.sync, VARIABLE_SYNC.DEPLOYED );
	assert.equal( dashboard.configured, null );
	assert.deepEqual( dashboard.check.permissions, { pagesRead: false, accountAnalyticsRead: false } );
	assert.equal( report.variables.items.find( ( item ) => item.name === 'DB' ).check.configuredId, null );
} );

test( '[2026-12-22] proměnné: obsah GOOGLE_SEARCH_CONSOLE_KEY – čemu hodnota odpovídá, platný klíč; nic z hodnoty v odpovědi', async () => {
	globalThis.fetch = async () => new Response( JSON.stringify( { success: false, errors: [ { code: 10000, message: 'Authentication error' } ] } ), { status: 403 } );
	const keyOf = ( report ) => report.variables.items.find( ( item ) => item.name === GOOGLE_KEY_SECRET );
	const claims = { account: ACCOUNT, project: PROJECT, database: DATABASE };
	const keyId = 'c0ffee'.repeat( 6 ) + 'abcd'; // 40 šestnáctkových znaků – ID klíče místo souboru
	const wrong = await buildReport( { DB: fakeDatabase(), [ GOOGLE_KEY_SECRET ]: keyId }, claims );
	assert.equal( keyOf( wrong ).runtime.length, 40 );
	assert.equal( keyOf( wrong ).check.valid, false );
	assert.equal( keyOf( wrong ).check.problem, GOOGLE_KEY_PROBLEMS.KEY_ID );
	assert.match( keyOf( wrong ).check.message, /ID klíče/ );
	assert.ok( !JSON.stringify( wrong ).includes( 'c0ffeec0ffee' ) );
	clearCaches();
	const rsa = await crypto.subtle.generateKey( { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array( [ 1, 0, 1 ] ), hash: 'SHA-256' }, true, [ 'sign', 'verify' ] );
	const pkcs8 = Buffer.from( await crypto.subtle.exportKey( 'pkcs8', rsa.privateKey ) ).toString( 'base64' );
	const file = JSON.stringify( { type: 'service_account', project_id: 'projekt-123', private_key_id: 'abc', private_key: googlePemBoundary( 'BEGIN' ) + '\n' + pkcs8.match( /.{1,64}/g ).join( '\n' ) + '\n' + googlePemBoundary( 'END' ) + '\n', client_email: 'sc@projekt-123.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token' }, null, 2 );
	const valid = await buildReport( { DB: fakeDatabase(), [ GOOGLE_KEY_SECRET ]: file }, claims );
	assert.deepEqual( keyOf( valid ).check, { valid: true, serviceAccount: 'sc@projekt-123.iam.gserviceaccount.com', projectId: 'projekt-123' } );
	assert.equal( keyOf( valid ).runtime.preview, null ); // začátek JSON se neukazuje
	assert.ok( !JSON.stringify( valid ).includes( pkcs8.slice( 0, 24 ) ) );
	clearCaches();
	const missing = await buildReport( { DB: fakeDatabase() }, claims );
	assert.equal( keyOf( missing ).check, null );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-08] Úložiště R2 (report.r2 přes vazbu UPLOADS, report.cloudflare.r2 z GraphQL)

test( 'R2: třídy operací podle ceníku a začátek měsíce v UTC', () => {
	assert.equal( r2ClassOf( 'PutObject' ), R2_CLASSES.A );
	assert.equal( r2ClassOf( 'ListObjects' ), R2_CLASSES.A );
	assert.equal( r2ClassOf( 'GetObject' ), R2_CLASSES.B );
	assert.equal( r2ClassOf( 'HeadObject' ), R2_CLASSES.B );
	assert.equal( r2ClassOf( 'DeleteObject' ), R2_CLASSES.FREE );
	assert.equal( r2ClassOf( 'NovaOperace' ), R2_CLASSES.OTHER );
	assert.equal( r2ClassOf( undefined ), R2_CLASSES.OTHER );
	assert.equal( isoTime( utcMonthStart( Date.UTC( 2026, 11, 8, 13, 5 ) / 1000 ) ), '2026-12-01T00:00:00Z' );
	assert.equal( isoTime( utcMonthStart( Date.UTC( 2026, 11, 1, 0, 0 ) / 1000 ) ), '2026-12-01T00:00:00Z' );
	assert.equal( isoTime( utcMonthStart( Date.UTC( 2026, 11, 31, 23, 59, 59 ) / 1000 ) ), '2026-12-01T00:00:00Z' );
} );

test( 'R2: bucket přes vazbu – počty, velikost, poslední nahrání, paměť instance, chyby a velký bucket', async () => {
	const time = Date.UTC( 2026, 11, 8, 12 ) / 1000;
	const day = 86400 * 1000;
	const bucket = fakeBucket( [
		{ key: 'uploads/2026-11-01/a-stary.pdf', size: 1000, uploaded: new Date( time * 1000 - 37 * day ) },
		{ key: 'uploads/2026-12-07/b-novy.png', size: 2500, uploaded: new Date( time * 1000 - day ) },
		{ key: 'uploads/2026-12-08/c-nejnovejsi.txt', size: 3, uploaded: new Date( time * 1000 - 3600 * 1000 ) },
	] );
	const facts = await readBucket( { UPLOADS: bucket }, time );
	assert.deepEqual( facts, { objects: 3, bytes: 3503, newest: isoTime( time - 3600 ), recent: 2, recentDays: RECENT_DAYS, complete: true, listedAt: isoTime( time ) } );
	assert.deepEqual( bucket.calls, [ { limit: 1000 } ] );
	await readBucket( { UPLOADS: bucket }, time + 30 );
	assert.equal( bucket.calls.length, 1 ); // do minuty z paměti instance (výpis je operace třídy A)

	clearCaches();
	assert.deepEqual( await readBucket( { UPLOADS: fakeBucket( [] ) }, time ), { objects: 0, bytes: 0, newest: null, recent: 0, recentDays: RECENT_DAYS, complete: true, listedAt: isoTime( time ) } );
	assert.equal( ( await readBucket( {}, time ) ).error.code, ERRORS.NOT_CONFIGURED );
	assert.equal( ( await readBucket( { UPLOADS: 'text' }, time ) ).error.code, ERRORS.NOT_CONFIGURED );
	clearCaches();
	const failing = await readBucket( { UPLOADS: fakeBucket( [], { failing: true } ) }, time );
	assert.equal( failing.error.code, ERRORS.BUCKET );
	assert.match( failing.error.message, /internal error/ );

	clearCaches();
	const many = Array.from( { length: 11 }, ( item, index ) => ( { key: 'uploads/' + index, size: 1, uploaded: new Date( time * 1000 ) } ) );
	const large = fakeBucket( many, { pageSize: 2 } );
	const partial = await readBucket( { UPLOADS: large }, time );
	assert.deepEqual( [ partial.objects, partial.bytes, partial.complete, partial.newest, partial.recent ], [ 10, 10, false, null, null ] ); // „nejméně“ – nejnovější soubor může být za výpisem
	assert.deepEqual( large.calls.map( ( call ) => call.cursor ?? null ), [ null, '2', '4', '6', '8' ] );
} );

test( 'R2: čerpání z GraphQL – omezený rozsah tarifu, nedostupná datová sada, chyba části', () => {
	const time = Date.UTC( 2026, 11, 20, 12 ) / 1000;
	const monthStart = utcMonthStart( time );
	const limited = shapeR2( { data: { viewer: { accounts: [ { ...r2GraphqlData, r2ErrorCounts: [], r2ErrorLast: [] } ] } }, errors: [] }, {
		settings: {}, time, monthStart, since: { operations: time - 8 * 86400, errors: time - 7 * 86400, storage: time - 86400 },
	} );
	assert.deepEqual( [ limited.operations.since, limited.operations.complete ], [ isoTime( time - 8 * 86400 ), false ] ); // tarif nedovolí celý měsíc
	assert.deepEqual( limited.errors, { days: 7, since: isoTime( time - 7 * 86400 ), total: 0, items: [] } );

	const disabled = shapeR2( { data: { viewer: { accounts: [ { r2Storage: r2GraphqlData.r2Storage } ] } }, errors: [] }, {
		settings: { [ R2_DATASETS.OPERATIONS ]: { enabled: false } }, time, monthStart, since: { storage: time - 86400 },
	} );
	assert.equal( disabled.operations.error.code, ERRORS.DISABLED );
	assert.equal( disabled.errors.error.code, ERRORS.DISABLED );
	assert.equal( disabled.storage.bytes, 3_402_100 );

	const failed = shapeR2( { data: { viewer: { accounts: [ { ...r2GraphqlData, r2Storage: null } ] } }, errors: [ { message: 'not authorized', path: [ 'viewer', 'accounts', 0, 'r2Storage' ] } ] }, {
		settings: R2_SETTINGS, time, monthStart, since: { operations: monthStart, errors: time - 7 * 86400, storage: time - 86400 },
	} );
	assert.deepEqual( failed.storage.error, { code: ERRORS.GRAPHQL, message: 'not authorized' } );
	assert.equal( failed.operations.classA, 49 );
} );

test( 'R2: celá odpověď s vazbou UPLOADS bez API tokenu a s chybou výpisu', async () => {
	globalThis.fetch = async () => assert.fail( 'bez DASHBOARD_API_TOKEN se API Cloudflare nevolá' );
	const report = await buildReport( { DB: fakeDatabase(), UPLOADS: fakeBucket( [ { key: 'uploads/x', size: 42, uploaded: new Date() } ] ) }, { account: ACCOUNT, project: PROJECT, database: DATABASE } );
	assert.equal( report.r2.objects, 1 );
	assert.equal( report.r2.bytes, 42 );
	assert.equal( report.cloudflare.error.code, ERRORS.TOKEN_MISSING ); // R2 celého účtu z GraphQL jen s API tokenem
	const uploads = report.variables.items.find( ( item ) => item.name === 'UPLOADS' );
	assert.deepEqual( uploads.check, { works: true, error: null, configuredBucket: null } );
	assert.equal( uploads.sync, VARIABLE_SYNC.DEPLOYED );

	clearCaches();
	const failing = await buildReport( { DB: fakeDatabase(), UPLOADS: fakeBucket( [], { failing: true } ) }, { account: '', project: '', database: '' } );
	const failingUploads = failing.variables.items.find( ( item ) => item.name === 'UPLOADS' );
	assert.equal( failingUploads.check.works, false );
	assert.equal( failingUploads.check.error.code, ERRORS.BUCKET );
} );

test( 'kvóta přijímání souborů: počítadla z D1 bez názvů souborů, výpis bucketu se připočte k operacím', { skip: sqlite ? false : 'Node bez node:sqlite' }, async () => { // [2026-12-08]
	const time = Math.floor( Date.parse( '2026-12-08T12:00:00Z' ) / 1000 );
	const { d1, database } = await createD1();
	database.exec( `UPDATE upload_storage SET bytes = 3000, objects = 2, counted_at = ${ time - 60 }, complete = 1;
		INSERT INTO upload_months ( month, bytes, uploads, operations, rejected ) VALUES ( '2026-12', 1200, 2, 5, 1 ), ( '2026-11', 999, 9, 99, 9 );
		INSERT INTO upload_reservations ( id, month, bytes, expires_at ) VALUES ( 'a', '2026-12', 400, ${ time + 100 } ), ( 'stara', '2026-12', 9999, ${ time - 1 } );` );
	const bucket = fakeBucket( [ { key: 'uploads/2026-12-08/id/tajna-smlouva.pdf', size: 3000, uploaded: new Date( time * 1000 ) } ] );
	const env = { UPLOADS: bucket, DB: d1, [ STORAGE_VARIABLE ]: '5000', [ MONTHLY_OPERATIONS_VARIABLE ]: '0' };
	const quota = await readUploadQuota( env, time );
	assert.deepEqual( quota, {
		limits: { storage: 5000, monthlyBytes: 0, monthlyOperations: 0 },
		month: '2026-12',
		storage: { bytes: 3000, objects: 2, countedAt: isoTime( time - 60 ), complete: true },
		monthly: { bytes: 1200, uploads: 2, operations: 5, rejected: 1 },
		reserved: { bytes: 400, uploads: 1, monthBytes: 400, monthUploads: 1 }, // propadlá rezervace se nepočítá
		remaining: { storage: 1600, monthlyBytes: null, monthlyOperations: null },
	} );
	// stránka výpisu bucketu pro nástěnku = operace třídy A do počítadla (z paměti instance už ne)
	await readBucket( env, time );
	await readBucket( env, time + 1 );
	assert.equal( ( await readUploadQuota( env, time ) ).monthly.operations, 6 );
	// celá odpověď: kvóta tam je, názvy souborů ne
	const report = await buildReport( env, { account: '', project: '', database: '' }, time );
	assert.equal( report.uploadQuota.storage.bytes, 3000 );
	assert.equal( JSON.stringify( report ).includes( 'tajna-smlouva' ), false );
	// bez vazby UPLOADS (přijímání vypnuté) nic, bez D1 a bez migrace chyba
	assert.equal( await readUploadQuota( { DB: d1 }, time ), null );
	assert.equal( ( await readUploadQuota( { UPLOADS: bucket }, time ) ).error.code, ERRORS.NOT_CONFIGURED );
	const old = await createD1();
	old.database.exec( 'DROP TABLE upload_months' );
	const missing = await readUploadQuota( { UPLOADS: bucket, DB: old.d1 }, time );
	assert.equal( missing.error.code, ERRORS.NOT_MIGRATED );
	assert.deepEqual( missing.limits, { storage: 10_000_000_000, monthlyBytes: 0, monthlyOperations: 1_000_000 } );
	// dashboard bez tabulek kvóty dál funguje (připočtení operací se tiše vynechá)
	clearCaches();
	assert.equal( ( await readBucket( { UPLOADS: bucket, DB: old.d1 }, time ) ).objects, 1 );
} );
