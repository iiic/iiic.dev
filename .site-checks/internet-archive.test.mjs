/**
* [2026-12-23] Testy Internet Archive (functions/_lib/internet-archive.js) a skriptu workflow (.site-checks/internet-archive-save.mjs):
* klíče archive.org, seznam z exportu, synchronizace s D1 (první běh bez dosavadního obsahu, nová / upravená / odebraná stránka,
* pozdější zapnutí dosavadního obsahu, otisk seznamu), odesílání do Save Page Now (odstup mezi odesláními, stav úloh, odklady,
* vzdání, odmítnuté klíče, limity účtu), trasy /api/internet-archive a /api/dashboard/internet-archive (token, otisk těla)
* a kontrola odkazů s kopií z Wayback Availability API. Archiv i weby jsou podvržené přes fetch.
*
*   node --test .site-checks/internet-archive.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createD1, sqlite } from './d1-memory.mjs';
import {
	ACCESS_KEY_SECRET,
	ACTION_CLAIM,
	AVAILABILITY_URL,
	ERRORS,
	LINK_STATES,
	MANIFEST_FILE,
	MAX_ATTEMPTS,
	PAUSES,
	PENDING_TIMEOUT,
	RETRY_BASE_SECONDS,
	SAVE_URL,
	SECRET_KEY_SECRET,
	STATES,
	STATUS_URL,
	SUBMIT_INTERVAL_SECONDS,
	TOKEN_SCOPE,
	USER_STATUS_URL,
	checkLink,
	checkPending,
	handleDashboardRequest,
	handleSaveRequest,
	keysOf,
	manifestOf,
	sha256Hex,
	submitNext,
	syncPages,
	waybackCopyOf,
} from '../functions/_lib/internet-archive.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';
// Skript workflow dává export jen se zapnutou archivací (\VARS\STATIC_EXPORT::INTERNET_ARCHIVE_REPOSITORY_PATHS), testy Functions
// s každým hostingem na Cloudflare – stejně jako u odesílání zmínek se skript načte, jen když je.
const runSaveScript = ( await import( './internet-archive-save.mjs' ).catch( ( error ) => {
	if ( error?.code === 'ERR_MODULE_NOT_FOUND' && String( error?.message ?? '' ).includes( 'internet-archive-save.mjs' ) ) {
		return null;
	}
	throw error;
} ) )?.run ?? null;

const skip = sqlite ? false : 'Node bez node:sqlite';
const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const T0 = Date.UTC( 2027, 0, 15, 8 ) / 1000;
const KEYS = { [ ACCESS_KEY_SECRET ]: 'AccessKey123', [ SECRET_KEY_SECRET ]: 'SecretKey456' };
const AUTHORIZATION = 'LOW AccessKey123:SecretKey456';
const encoder = new TextEncoder();
const jsonResponse = ( data, status = 200 ) => new Response( JSON.stringify( data ), { status, headers: { 'Content-Type': 'application/json' } } );

/** @returns {String} seznam z exportu */
const manifestText = ( pages, { existing = false, outlinks = false, origin = SITE } = {} ) => JSON.stringify( { version: 1, origin, options: { outlinks, existing }, pages: pages.map( ( [ path, version ] ) => ( { url: origin + path, version } ) ) } );

/**
* Podvržený archiv: odeslání vrací job_id (nebo odpověď z submitReply), stav úlohy podle statuses (job_id → odpověď).
* Zapisuje požadavky (saves, statusQueries).
*/
const createArchive = ( { submitReply = null, statuses = new Map() } = {} ) => {
	const archive = { saves: [], statusQueries: [], statuses, submitReply, jobs: 0 };
	archive.fetch = async ( url, init = {} ) => {
		const target = String( url );
		if ( target === SAVE_URL ) {
			const form = new URLSearchParams( init.body );
			archive.saves.push( { url: form.get( 'url' ), form, authorization: init.headers?.Authorization } );
			if ( archive.submitReply ) {
				return archive.submitReply( form );
			}
			archive.jobs++;
			return jsonResponse( { url: form.get( 'url' ), job_id: `spn2-${ archive.jobs }` } );
		}
		if ( target === STATUS_URL ) {
			const ids = new URLSearchParams( init.body ).get( 'job_ids' ).split( ',' );
			archive.statusQueries.push( ids );
			return jsonResponse( ids.map( ( id ) => archive.statuses.get( id ) ?? { status: 'pending', job_id: id, resources: [] } ) );
		}
		throw new Error( 'nečekaný požadavek ' + target );
	};
	return archive;
};

/** @returns {Promise<Object>} D1 se synchronizovaným seznamem */
const databaseWith = async ( pages, options = {}, now = T0 ) => {
	const { d1 } = await createD1();
	await syncPages( d1, { manifest: manifestOf( manifestText( pages, options ) ), hash: '', now } );
	return d1;
};

const rowsOf = async ( d1 ) => ( await d1.prepare( 'SELECT url, version, state, job_id, attempts, next_at, archived_version, captured_at, detail FROM ia_pages ORDER BY url' ).all() ).results;

// -----------------------------------------------------------------------------------------------------------------------------
// Klíče a seznam

test( 'klíče: chybějící, dvojtečka, mezery, stejné hodnoty, platné', () => {
	assert.equal( keysOf( {} ).code, ERRORS.KEYS_MISSING );
	assert.match( keysOf( { [ ACCESS_KEY_SECRET ]: 'a' } ).message, new RegExp( SECRET_KEY_SECRET ) );
	assert.equal( keysOf( { [ ACCESS_KEY_SECRET ]: 'a:b', [ SECRET_KEY_SECRET ]: 'c' } ).code, ERRORS.KEYS_FORMAT );
	assert.equal( keysOf( { [ ACCESS_KEY_SECRET ]: 'a b', [ SECRET_KEY_SECRET ]: 'c' } ).code, ERRORS.KEYS_FORMAT );
	assert.equal( keysOf( { [ ACCESS_KEY_SECRET ]: 'same', [ SECRET_KEY_SECRET ]: 'same' } ).code, ERRORS.KEYS_FORMAT );
	const keys = keysOf( { [ ACCESS_KEY_SECRET ]: ' AccessKey123\n', [ SECRET_KEY_SECRET ]: 'SecretKey456' } );
	assert.equal( keys.ok, true );
	assert.equal( keys.authorization, AUTHORIZATION );
} );

test( 'seznam: verze, stránky jen z webu a bez opakování', () => {
	const manifest = manifestOf( JSON.stringify( { version: 1, origin: SITE, options: { outlinks: true, existing: false }, pages: [
		{ url: SITE + '/a/', version: '1' },
		{ url: SITE + '/a/', version: '2' },
		{ url: 'https://jinde.cz/b/', version: '1' },
		{ url: SITE + '/c/', version: '' },
		{ url: SITE + '/', version: '3' },
	] } ) );
	assert.deepEqual( [ ...manifest.pages ], [ [ SITE + '/a/', '1' ], [ SITE + '/', '3' ] ] );
	assert.equal( manifest.outlinks, true );
	assert.equal( manifest.existing, false );
	assert.throws( () => manifestOf( '{"version":2}' ) );
	assert.throws( () => manifestOf( JSON.stringify( { version: 1, origin: SITE, pages: [] } ) ) );
} );

test( 'adresa kopie ve Wayback Machine', () => {
	assert.equal( waybackCopyOf( 'http://web.archive.org/web/20130919044612/http://example.com/' ), 'https://web.archive.org/web/20130919044612/http://example.com/' );
	assert.equal( waybackCopyOf( 'https://web.archive.org/web/2013/http://example.com/' ), '' );
	assert.equal( waybackCopyOf( 'https://evil.example/web/20130919044612/http://example.com/' ), '' );
	assert.equal( waybackCopyOf( 'https://web.archive.org/web/20130919044612/http://example.com/"onmouseover' ), '' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Synchronizace

test( 'synchronizace: první běh bez dosavadního obsahu, nová, upravená a odebraná stránka, pozdější zapnutí', { skip }, async () => {
	const { d1 } = await createD1();
	const first = await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '1' ], [ '/a/', '1' ] ] ) ), hash: 'h1', now: T0 } );
	assert.equal( first.initialized, true );
	assert.equal( first.skipped, 2 );
	assert.deepEqual( ( await rowsOf( d1 ) ).map( ( row ) => row.state ), [ STATES.SKIPPED, STATES.SKIPPED ] );

	const again = await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '1' ], [ '/a/', '1' ] ] ) ), hash: 'h1', now: T0 + 1 } );
	assert.equal( again.unchanged, true );

	const second = await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '2' ], [ '/b/', '1' ] ] ) ), hash: 'h2', now: T0 + 2 } );
	assert.deepEqual( { added: second.added, changed: second.changed, removed: second.removed, initialized: second.initialized }, { added: 1, changed: 1, removed: 1, initialized: false } );
	assert.deepEqual( ( await rowsOf( d1 ) ).map( ( row ) => [ row.url, row.state, row.version ] ), [ [ SITE + '/', STATES.QUEUED, '2' ], [ SITE + '/b/', STATES.QUEUED, '1' ] ] );

	await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '2' ], [ '/b/', '1' ], [ '/c/', '1' ] ] ) ), hash: 'h3', now: T0 + 3 } );
	await d1.prepare( 'UPDATE ia_pages SET state = ?1 WHERE url = ?2' ).bind( STATES.SKIPPED, SITE + '/c/' ).run(); // jako by zůstala z prvního běhu
	const existing = await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '2' ], [ '/b/', '1' ], [ '/c/', '1' ] ], { existing: true } ) ), hash: 'h4', now: T0 + 4 } );
	assert.equal( existing.requeued, 1 );
	assert.equal( ( await rowsOf( d1 ) ).find( ( row ) => row.url === SITE + '/c/' ).state, STATES.QUEUED );
} );

test( 'synchronizace: první běh s dosavadním obsahem zařadí všechno', { skip }, async () => {
	const d1 = await databaseWith( [ [ '/', '1' ], [ '/a/', '1' ] ], { existing: true } );
	assert.deepEqual( ( await rowsOf( d1 ) ).map( ( row ) => row.state ), [ STATES.QUEUED, STATES.QUEUED ] );
} );

test( 'synchronizace: nejvýš maxChanges změn, zbytek příště', { skip }, async () => {
	const d1 = await databaseWith( [ [ '/', '1' ] ] );
	const pages = Array.from( { length: 5 }, ( _, index ) => [ `/p${ index }/`, '1' ] );
	const summary = await syncPages( d1, { manifest: manifestOf( manifestText( pages ) ), hash: 'x', now: T0 + 10, maxChanges: 3 } );
	assert.equal( summary.pending, 3 ); // 5 nových + 1 odebraná = 6 změn, zapsané 3
	const rest = await syncPages( d1, { manifest: manifestOf( manifestText( pages ) ), hash: 'x', now: T0 + 11, maxChanges: 3 } );
	assert.equal( rest.pending, 0 );
	assert.equal( ( await rowsOf( d1 ) ).length, 5 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Odesílání a stav úloh

test( 'odeslání: jedna stránka za interval, nejdřív naposledy změněná, výsledek úlohy', { skip }, async () => {
	const d1 = await databaseWith( [ [ '/', '1' ], [ '/a/', '1' ] ], { existing: true } );
	await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '1' ], [ '/a/', '2' ] ], { existing: true } ) ), hash: '', now: T0 + 5 } );
	const archive = createArchive();

	const first = await submitNext( d1, { authorization: AUTHORIZATION, outlinks: true, now: T0 + 10, fetch: archive.fetch } );
	assert.equal( first.submitted.url, SITE + '/a/' ); // upravená stránka má přednost
	assert.equal( archive.saves[ 0 ].authorization, AUTHORIZATION );
	assert.equal( archive.saves[ 0 ].form.get( 'capture_outlinks' ), '1' );
	assert.equal( archive.saves[ 0 ].form.get( 'skip_first_archive' ), '1' );

	const early = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 15, fetch: archive.fetch } );
	assert.equal( early.submitted, null );
	assert.equal( early.wait, 5 );
	assert.equal( archive.saves.length, 1 );

	const second = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 10 + SUBMIT_INTERVAL_SECONDS, fetch: archive.fetch } );
	assert.equal( second.submitted.url, SITE + '/' );
	assert.equal( archive.saves[ 1 ].form.get( 'capture_outlinks' ), null );

	archive.statuses.set( 'spn2-1', { status: 'success', job_id: 'spn2-1', timestamp: '20270115080012', original_url: SITE + '/a/' } );
	archive.statuses.set( 'spn2-2', { status: 'error', job_id: 'spn2-2', status_ext: 'error:not-found', message: 'Server returned 404' } );
	const checked = await checkPending( d1, { authorization: AUTHORIZATION, now: T0 + 60, fetch: archive.fetch } );
	assert.deepEqual( { saved: checked.saved, failed: checked.failed, retry: checked.retry }, { saved: 1, failed: 1, retry: 0 } );
	const rows = await rowsOf( d1 );
	assert.deepEqual( [ rows[ 0 ].state, rows[ 0 ].detail ], [ STATES.FAILED, 'error:not-found: Server returned 404' ] );
	assert.deepEqual( [ rows[ 1 ].state, rows[ 1 ].archived_version, rows[ 1 ].captured_at ], [ STATES.DONE, '2', '20270115080012' ] );
	const log = ( await d1.prepare( 'SELECT url, result, captured_at FROM ia_log ORDER BY id' ).all() ).results;
	assert.equal( log.length, 2 );
} );

test( 'stav úlohy: chyba k opakování s odkladem, po MAX_ATTEMPTS vzdáno, ztracená úloha', { skip }, async () => {
	const d1 = await databaseWith( [ [ '/', '1' ] ], { existing: true } );
	const archive = createArchive();
	await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 10, fetch: archive.fetch } );
	archive.statuses.set( 'spn2-1', { status: 'error', job_id: 'spn2-1', status_ext: 'error:service-unavailable', message: 'busy' } );
	await checkPending( d1, { authorization: AUTHORIZATION, now: T0 + 30, fetch: archive.fetch } );
	let [ row ] = await rowsOf( d1 );
	assert.deepEqual( [ row.state, row.next_at, row.attempts ], [ STATES.QUEUED, T0 + 30 + RETRY_BASE_SECONDS, 1 ] );

	await d1.prepare( 'UPDATE ia_pages SET attempts = ?1, next_at = 0' ).bind( MAX_ATTEMPTS - 1 ).run();
	await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 100, fetch: archive.fetch } );
	archive.statuses.set( 'spn2-2', { status: 'error', job_id: 'spn2-2', status_ext: 'error:service-unavailable', message: 'busy' } );
	await checkPending( d1, { authorization: AUTHORIZATION, now: T0 + 120, fetch: archive.fetch } );
	[ row ] = await rowsOf( d1 );
	assert.equal( row.state, STATES.FAILED );

	// nová verze vzdané stránky se archivuje znovu, ztracená úloha = nepovedený pokus
	await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '2' ] ], { existing: true } ) ), hash: '', now: T0 + 200 } );
	await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 210, fetch: archive.fetch } );
	const lost = await checkPending( d1, { authorization: AUTHORIZATION, now: T0 + 210 + PENDING_TIMEOUT + 1, fetch: archive.fetch } );
	assert.equal( lost.retry, 1 );
	[ row ] = await rowsOf( d1 );
	assert.deepEqual( [ row.state, row.attempts ], [ STATES.QUEUED, 1 ] );
} );

test( 'odeslání: odmítnuté klíče, limit účtu a výpadek archivu – stránka zpět do fronty bez pokusu', { skip }, async () => {
	const d1 = await databaseWith( [ [ '/', '1' ] ], { existing: true } );
	const archive = createArchive( { submitReply: () => jsonResponse( { status: 'error', status_ext: 'error:unauthorized', message: 'You need to be logged in' }, 401 ) } );
	const denied = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 10, fetch: archive.fetch } );
	assert.equal( denied.stop, ERRORS.KEYS_INVALID );
	let [ row ] = await rowsOf( d1 );
	assert.deepEqual( [ row.state, row.attempts ], [ STATES.QUEUED, 0 ] );

	archive.submitReply = () => new Response( 'Too Many Requests', { status: 429 } );
	const limited = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 30, fetch: archive.fetch } );
	assert.equal( limited.stop, ERRORS.RATE_LIMITED );
	const paused = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 60, fetch: archive.fetch } );
	assert.equal( paused.stop, ERRORS.RATE_LIMITED );
	assert.equal( paused.wait, PAUSES.RATE - 30 );
	assert.equal( archive.saves.length, 2 );

	archive.submitReply = () => jsonResponse( { status: 'error', status_ext: 'error:max-daily-bandwidth', message: 'limit' } );
	const quota = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 30 + PAUSES.RATE, fetch: archive.fetch } );
	assert.equal( quota.stop, ERRORS.QUOTA );

	archive.submitReply = () => { throw new TypeError( 'fetch failed' ); };
	const down = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 30 + PAUSES.RATE + PAUSES.QUOTA, fetch: archive.fetch } );
	assert.equal( down.stop, ERRORS.UNAVAILABLE );
	[ row ] = await rowsOf( d1 );
	assert.deepEqual( [ row.state, row.attempts ], [ STATES.QUEUED, 0 ] );

	archive.submitReply = () => jsonResponse( { status: 'error', status_ext: 'error:invalid-url-syntax', message: 'bad' } );
	const bad = await submitNext( d1, { authorization: AUTHORIZATION, now: T0 + 40 + PAUSES.RATE + PAUSES.QUOTA + PAUSES.UNAVAILABLE, fetch: archive.fetch } );
	assert.equal( bad.failure.result, 'failed' );
	[ row ] = await rowsOf( d1 );
	assert.equal( row.state, STATES.FAILED );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/internet-archive

/** @returns {Object} prostředí Function: ASSETS se seznamem, D1, klíče */
const environment = ( d1, text, keys = KEYS ) => ( {
	DB: d1,
	...keys,
	ASSETS: { fetch: async ( url ) => String( url ).endsWith( '/' + MANIFEST_FILE ) && text !== null ? new Response( text ) : new Response( 'Not found', { status: 404 } ) },
} );

test( 'trasa archivace: metoda, vypnutá archivace, jiná adresa, chybějící klíče, migrace', { skip }, async () => {
	const { d1 } = await createD1();
	const text = manifestText( [ [ '/', '1' ] ], { existing: true } );
	const post = ( url = `${ SITE }/api/internet-archive` ) => new Request( url, { method: 'POST', body: '{}' } );
	assert.equal( ( await handleSaveRequest( { request: new Request( `${ SITE }/api/internet-archive` ), env: environment( d1, text ) } ) ).status, 405 );
	const off = await handleSaveRequest( { request: post(), env: environment( d1, null ) } );
	assert.equal( off.status, 404 );
	assert.equal( ( await off.json() ).error, ERRORS.NOT_CONFIGURED );
	assert.equal( ( await handleSaveRequest( { request: post( `${ PAGES_DEV }/api/internet-archive` ), env: environment( d1, text ) } ) ).status, 403 );
	const noKeys = await handleSaveRequest( { request: post(), env: environment( d1, text, {} ) } );
	assert.equal( noKeys.status, 503 );
	assert.equal( ( await noKeys.json() ).error, ERRORS.KEYS_MISSING );

	const missing = await handleSaveRequest( { request: post(), env: { ...environment( d1, text ), DB: { batch: () => {}, prepare: () => { throw new Error( 'D1_ERROR: no such table: ia_state' ); } } } } );
	assert.equal( missing.status, 503 );
	assert.match( ( await missing.json() ).message, /0014_ddt_internet_archive/ );
} );

test( 'trasa archivace: synchronizace, odeslání a počty', { skip }, async () => {
	const { d1 } = await createD1();
	const archive = createArchive();
	const env = environment( d1, manifestText( [ [ '/', '1' ], [ '/a/', '1' ] ], { existing: true, outlinks: true } ) );
	const response = await handleSaveRequest( { request: new Request( `${ SITE }/api/internet-archive`, { method: 'POST', body: '{}' } ), env }, { now: T0, fetch: archive.fetch } );
	assert.equal( response.status, 200 );
	const body = await response.json();
	assert.equal( body.sync.added, 2 );
	assert.equal( body.submitted.jobId, 'spn2-1' );
	assert.equal( body.outlinks, true );
	assert.deepEqual( body.counts, { due: 1, later: 0, pending: 1, done: 0, failed: 0, skipped: 0 } );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Kontrola odkazů

/** @returns {Function} podvržený web a Availability API: pages = Map( adresa → funkce vracející Response ), copies = Map( adresa+čas → closest ) */
const createWeb = ( pages, copies = new Map() ) => {
	const requests = [];
	const fetchImpl = async ( url, init = {} ) => {
		const target = String( url );
		requests.push( { url: target, redirect: init.redirect } );
		if ( target.startsWith( AVAILABILITY_URL + '?' ) ) {
			const query = new URL( target ).searchParams;
			const closest = copies.get( query.get( 'url' ) + '|' + ( query.get( 'timestamp' ) ?? '' ) );
			return jsonResponse( { archived_snapshots: closest ? { closest } : {} } );
		}
		const page = pages.get( target );
		if ( page === undefined ) {
			throw new TypeError( 'fetch failed' );
		}
		return page();
	};
	return { fetch: fetchImpl, requests };
};

test( 'kontrola odkazu: v pořádku, přesměrování, mrtvý s kopií, nejistý, nedostupný, privátní adresa', async () => {
	const copy = ( timestamp, status = '200', url = 'http://example.com/old' ) => ( { available: true, url: `http://web.archive.org/web/${ timestamp }/${ url }`, timestamp, status } );
	const web = createWeb( new Map( [
		[ 'https://example.com/', () => new Response( 'ok' ) ],
		[ 'https://example.com/moved', () => new Response( null, { status: 301, headers: { Location: '/new' } } ) ],
		[ 'https://example.com/new', () => new Response( 'ok' ) ],
		[ 'http://example.com/old', () => new Response( 'nic', { status: 404 } ) ],
		[ 'https://example.com/private', () => new Response( 'ne', { status: 403 } ) ],
		[ 'https://example.com/loop', () => new Response( null, { status: 302, headers: { Location: '/loop' } } ) ],
		[ 'https://example.com/local', () => new Response( null, { status: 302, headers: { Location: 'http://127.0.0.1/' } } ) ],
		[ 'https://example.com/broken-copy', () => new Response( 'nic', { status: 410 } ) ],
	] ), new Map( [
		[ 'http://example.com/old|20190301', copy( '20190228120000' ) ],
		[ 'https://example.com/broken-copy|2020', copy( '20200101000000', '404', 'https://example.com/broken-copy' ) ],
		[ 'https://example.com/broken-copy|', copy( '20180101000000', '200', 'https://example.com/broken-copy' ) ],
	] ) );

	assert.equal( ( await checkLink( 'https://example.com/', { fetch: web.fetch } ) ).state, LINK_STATES.OK );
	const moved = await checkLink( 'https://example.com/moved', { fetch: web.fetch } );
	assert.deepEqual( [ moved.state, moved.finalUrl ], [ LINK_STATES.OK, 'https://example.com/new' ] );
	assert.equal( web.requests.find( ( request ) => request.url === 'https://example.com/moved' ).redirect, 'manual' );

	const dead = await checkLink( 'http://example.com/old', { timestamp: '20190301', fetch: web.fetch } );
	assert.deepEqual( [ dead.state, dead.code, dead.status ], [ LINK_STATES.DEAD, 'not-found', 404 ] );
	assert.deepEqual( dead.archive, { url: 'https://web.archive.org/web/20190228120000/http://example.com/old', timestamp: '20190228120000' } );

	const fallback = await checkLink( 'https://example.com/broken-copy', { timestamp: '2020', fetch: web.fetch } );
	assert.equal( fallback.code, 'gone' );
	assert.equal( fallback.archive.timestamp, '20180101000000' ); // nejbližší kopie k času byla 404 – vzala se nejnovější

	const forbidden = await checkLink( 'https://example.com/private', { fetch: web.fetch } );
	assert.deepEqual( [ forbidden.state, forbidden.code, forbidden.archive ], [ LINK_STATES.UNCERTAIN, 'forbidden', null ] );
	assert.equal( ( await checkLink( 'https://example.com/loop', { fetch: web.fetch } ) ).code, 'redirects' );
	assert.equal( ( await checkLink( 'https://example.com/local', { fetch: web.fetch } ) ).code, 'bad-redirect' );
	const gone = await checkLink( 'https://neexistuje.example/', { fetch: web.fetch } );
	assert.deepEqual( [ gone.state, gone.code ], [ LINK_STATES.DEAD, 'unreachable' ] );
	assert.equal( ( await checkLink( 'http://192.168.1.1/', { fetch: web.fetch } ) ).state, LINK_STATES.SKIPPED );
	assert.equal( ( await checkLink( 'ftp://example.com/', { fetch: web.fetch } ) ).state, LINK_STATES.SKIPPED );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// /api/dashboard/internet-archive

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

test( 'trasa pro WordPress: CORS, token, stav archivace', { skip }, async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const d1 = await databaseWith( [ [ '/', '1' ] ], { existing: true } );
	const archive = createArchive();
	await submitNext( d1, { authorization: AUTHORIZATION, now: T0, fetch: archive.fetch } );
	const env = { ...environment( d1, manifestText( [ [ '/', '1' ] ], { existing: true } ) ), WORDPRESS_PUBLIC_KEY: publicKey };
	const fetchImpl = async ( url, init ) => String( url ).startsWith( USER_STATUS_URL )
		? ( init.headers.Authorization === AUTHORIZATION ? jsonResponse( { available: 12, processing: 1 } ) : jsonResponse( { message: 'You need to be logged in' }, 401 ) )
		: archive.fetch( url, init );
	const call = async ( token, init = {} ) => handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/internet-archive`, { ...init, headers: { Authorization: `Bearer ${ token }`, ...init.headers } } ), env }, { fetch: fetchImpl } ); // čas tokenu je skutečný

	assert.equal( ( await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/internet-archive`, { method: 'OPTIONS' } ), env } ) ).status, 204 );
	const scopeError = await call( await tokenFor( { action: 'status' }, 'ddt-dashboard' ) );
	assert.equal( scopeError.status, 401 );
	assert.match( ( await scopeError.json() ).message, /není pro toto API/ );
	const longToken = await call( await tokenFor( { action: 'status' }, TOKEN_SCOPE, 600 ) );
	assert.equal( longToken.status, 401 );
	assert.match( ( await longToken.json() ).message, /příliš dlouhou platnost/ );
	assert.equal( ( await call( await tokenFor( { action: 'check' } ) ) ).status, 400 );

	const response = await call( await tokenFor( { action: 'status' } ) );
	assert.equal( response.status, 200 );
	const status = await response.json();
	assert.deepEqual( status.keys, { ok: true, access: true, secret: true, error: null } );
	assert.deepEqual( status.account, { available: 12, processing: 1 } );
	assert.deepEqual( status.manifest, { deployed: true, origin: SITE, pages: 1, outlinks: false, existing: true } );
	assert.equal( status.archive.counts.pending, 1 );
	assert.equal( status.archive.lastSubmit, T0 );

	const wrongKeys = await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/internet-archive`, { headers: { Authorization: `Bearer ${ await tokenFor( { action: 'status' } ) }` } } ), env: { ...env, [ SECRET_KEY_SECRET ]: 'jiny' } }, { fetch: fetchImpl } );
	assert.equal( ( await wrongKeys.json() ).account.error.code, ERRORS.KEYS_INVALID );
} );

test( 'trasa pro WordPress: kontrola odkazů jen s tělem, pro které je token', async () => {
	const { publicKey, tokenFor } = await wordpressKeys();
	const web = createWeb( new Map( [ [ 'https://example.com/', () => new Response( 'ok' ) ] ] ) );
	const env = { WORDPRESS_PUBLIC_KEY: publicKey };
	const body = JSON.stringify( { links: [ { url: 'https://example.com/', timestamp: '20200101' } ] } );
	const call = async ( token, text ) => handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/internet-archive`, { method: 'POST', body: text, headers: { Authorization: `Bearer ${ token }`, 'Content-Type': 'application/json' } } ), env }, { fetch: web.fetch } );

	const forged = await call( await tokenFor( { action: 'check', sha256: await sha256Hex( body ) } ), body.replace( 'example.com', 'example.org' ) );
	assert.equal( forged.status, 400 );
	assert.equal( ( await forged.json() ).error, ERRORS.BODY );

	const response = await call( await tokenFor( { action: 'check', sha256: await sha256Hex( body ) } ), body );
	assert.equal( response.status, 200 );
	const data = await response.json();
	assert.equal( data.results[ 0 ].state, LINK_STATES.OK );

	const tooMany = JSON.stringify( { links: Array.from( { length: 7 }, () => ( { url: 'https://example.com/' } ) ) } );
	assert.equal( ( await call( await tokenFor( { action: 'check', sha256: await sha256Hex( tooMany ) } ), tooMany ) ).status, 400 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Skript workflow

test( 'skript: bez seznamu skončí, jinak volá až do vyprázdnění fronty a vypíše souhrn', { skip: !runSaveScript ? 'skript workflow v repozitáři není' : skip }, async () => {
	const root = await mkdtemp( join( tmpdir(), 'ia-save-' ) );
	try {
		const logs = [];
		assert.equal( await runSaveScript( { root, env: {}, argv: [ '--no-wait' ], log: ( text ) => logs.push( text ) } ), 0 );
		assert.match( logs[ 0 ], /vypnutá/ );

		const text = manifestText( [ [ '/', '1' ], [ '/a/', '1' ] ], { existing: true } );
		await mkdir( join( root, 'internet-archive' ) );
		await writeFile( join( root, MANIFEST_FILE ), text );
		const { d1 } = await createD1();
		const archive = createArchive();
		let now = T0;
		const env = environment( d1, text );
		const fetchImpl = async ( url, init ) => {
			if ( String( url ) === `${ SITE }/api/internet-archive` ) {
				return handleSaveRequest( { request: new Request( url, init ), env }, { now, fetch: archive.fetch } );
			}
			throw new Error( 'nečekaný požadavek ' + url );
		};
		const sleep = async ( ms ) => {
			now += Math.round( ms / 1000 );
			for ( const id of [ 'spn2-1', 'spn2-2' ] ) {
				archive.statuses.set( id, { status: 'success', job_id: id, timestamp: '20270115080000' } );
			}
		};
		const output = [];
		const code = await runSaveScript( { root, env: {}, argv: [ '--no-wait' ], fetch: fetchImpl, sleep, clock: () => now * 1000, log: ( line ) => output.push( line ), warn: ( line ) => output.push( 'W ' + line ), error: ( line ) => output.push( 'E ' + line ) } );
		assert.equal( code, 0 );
		assert.equal( archive.saves.length, 2 );
		assert.match( output.join( '\n' ), /archivováno 2/ );
		assert.match( output.join( '\n' ), /https:\/\/web\.archive\.org\/web\/20270115080000\// );

		// odmítnuté klíče = chyba workflow
		await syncPages( d1, { manifest: manifestOf( manifestText( [ [ '/', '2' ], [ '/a/', '1' ] ], { existing: true } ) ), hash: '', now } );
		archive.submitReply = () => jsonResponse( { status: 'error', status_ext: 'error:unauthorized', message: 'no' }, 401 );
		now += 60;
		assert.equal( await runSaveScript( { root, env: {}, argv: [ '--no-wait' ], fetch: fetchImpl, sleep, clock: () => now * 1000, log: () => {}, warn: () => {}, error: () => {} } ), 1 );
	} finally {
		await rm( root, { recursive: true, force: true } );
	}
} );
