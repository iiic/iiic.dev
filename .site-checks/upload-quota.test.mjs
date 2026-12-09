/**
* [2026-12-08] Testy kvóty přijímání souborů do R2 (functions/_lib/upload-quota.js přes /api/upload – functions/_lib/upload.js)
* nad skutečným schématem z migrations/ v node:sqlite (d1-memory.mjs; Node bez node:sqlite tyto testy přeskočí): limity
* z proměnných, první přepočet bucketu (soubory nahrané dřív), plné úložiště, uvolněné místo po smazání souborů, měsíční
* limity a nový měsíc, souběžná nahrávání (rezervace), nepovedený zápis, spadlý požadavek, velký bucket, zámek přepočtu,
* chyby D1 a R2. Bucket R2 je náhrada s metodami put() a list() (stránkování kurzorem jako R2).
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test upload-quota.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import { ACCESS_ANYONE, ACCESS_VARIABLE, BUCKET_BINDING, ERRORS, handleRequest } from '../functions/_lib/upload.js';
import {
	COUNT_PAGES,
	COUNT_PAGE_LIMIT,
	DEFAULT_LIMITS,
	LIMITS,
	MONTHLY_BYTES_VARIABLE,
	MONTHLY_OPERATIONS_VARIABLE,
	RECHECK_SECONDS,
	RECOUNT_SECONDS,
	RESERVATION_SECONDS,
	STORAGE_VARIABLE,
	exceededLimit,
	isQuotaActive,
	limitsOf,
	monthOf,
	nextMonthStart,
	readUsage,
	recordOperations,
	remainingOf,
} from '../functions/_lib/upload-quota.js';

const ORIGIN = 'https://web.example.cz';
const NOW = new Date( '2026-12-08T12:00:00.000Z' );
const SECOND = 1000;
const skip = sqlite ? false : 'Node bez node:sqlite';

/** Náhrada bucketu R2: objekty klíč → velikost, list() po stránkách s kurzorem (seřazené podle klíče), put() přečte tělo */
const createBucket = ( initial = {}, { failPut = false, failList = false, beforePut = null, onList = null } = {} ) => {
	const objects = new Map( Object.entries( initial ) );
	const calls = { list: 0, put: 0 };
	return {
		objects,
		calls,
		put: async ( key, body ) => {
			calls.put++;
			await beforePut?.( calls.put );
			if ( failPut ) {
				throw new Error( 'R2 nedostupné' );
			}
			const size = ( await new Response( body ).arrayBuffer() ).byteLength;
			objects.set( key, size );
			return { key, size };
		},
		list: async ( { limit = 1000, cursor } = {} ) => {
			calls.list++;
			onList?.( calls.list );
			if ( failList ) {
				throw new Error( 'R2 výpis selhal' );
			}
			const keys = [ ...objects.keys() ].sort();
			const start = cursor ? Number( cursor ) : 0;
			const page = keys.slice( start, start + limit );
			const truncated = start + limit < keys.length;
			return { objects: page.map( ( key ) => ( { key, size: objects.get( key ) } ) ), truncated, ...( truncated ? { cursor: String( start + limit ) } : {} ) };
		},
	};
};

const envOf = ( d1, bucket, limits = {} ) => ( {
	[ ACCESS_VARIABLE ]: ACCESS_ANYONE,
	[ BUCKET_BINDING ]: bucket,
	DB: d1,
	[ STORAGE_VARIABLE ]: limits.storage,
	[ MONTHLY_BYTES_VARIABLE ]: limits.monthlyBytes,
	[ MONTHLY_OPERATIONS_VARIABLE ]: limits.monthlyOperations,
} );

const post = ( env, { size = 100, now = NOW } = {} ) => handleRequest( {
	request: new Request( ORIGIN + '/api/upload?name=soubor.bin', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Length': String( size ) }, body: new Uint8Array( size ) } ),
	env,
}, { now: () => now, randomId: () => crypto.randomUUID() } );

const bodyOf = async ( response ) => JSON.parse( await response.text() );
const timeOf = ( date ) => Math.floor( date.getTime() / 1000 );
const usageOf = ( d1, date = NOW ) => readUsage( d1, timeOf( date ) );
const row = ( database, sql ) => ( { ...database.prepare( sql ).get() } );

test( 'limity z proměnných, měsíc a začátek dalšího měsíce v UTC', () => {
	assert.deepEqual( limitsOf( {} ), DEFAULT_LIMITS );
	assert.deepEqual( DEFAULT_LIMITS, { storage: 10_000_000_000, monthlyBytes: 0, monthlyOperations: 1_000_000 } ); // bezplatný objem R2
	assert.deepEqual( limitsOf( { [ STORAGE_VARIABLE ]: '0', [ MONTHLY_BYTES_VARIABLE ]: ' 5000 ', [ MONTHLY_OPERATIONS_VARIABLE ]: '12' } ), { storage: 0, monthlyBytes: 5000, monthlyOperations: 12 } );
	for ( const invalid of [ '-1', '1e9', '10 GB', '1.5', '9999999999999999' ] ) { // neplatná hodnota = výchozí, ne „bez limitu“
		assert.equal( limitsOf( { [ STORAGE_VARIABLE ]: invalid } ).storage, DEFAULT_LIMITS.storage, invalid );
	}
	assert.equal( isQuotaActive( limitsOf( {} ) ), true );
	assert.equal( isQuotaActive( { storage: 0, monthlyBytes: 0, monthlyOperations: 0 } ), false );
	assert.equal( monthOf( timeOf( new Date( '2026-12-31T23:59:59Z' ) ) ), '2026-12' );
	assert.equal( monthOf( timeOf( new Date( '2027-01-01T00:00:00Z' ) ) ), '2027-01' );
	assert.equal( nextMonthStart( timeOf( NOW ) ), timeOf( new Date( '2027-01-01T00:00:00Z' ) ) );
	const remaining = remainingOf( { storage: 1000, monthlyBytes: 0, monthlyOperations: 5 }, {
		storage: { bytes: 600 }, monthly: { bytes: 0, operations: 4 }, reserved: { bytes: 100, monthBytes: 100, monthUploads: 1 },
	} );
	assert.deepEqual( remaining, { storage: 300, monthlyBytes: null, monthlyOperations: 0 } );
	assert.equal( exceededLimit( remaining, 301 ), LIMITS.STORAGE );
	assert.equal( exceededLimit( { ...remaining, storage: null }, 301 ), LIMITS.MONTHLY_OPERATIONS );
	assert.equal( exceededLimit( { storage: 300, monthlyBytes: 299, monthlyOperations: 1 }, 300 ), LIMITS.MONTHLY_BYTES );
	assert.equal( exceededLimit( { storage: 300, monthlyBytes: null, monthlyOperations: 1 }, 300 ), null );
} );

test( 'první nahrání spočítá bucket – soubory nahrané dřív se započítají', { skip }, async () => {
	const { d1 } = await createD1();
	const bucket = createBucket( { 'stary/a.pdf': 4000, 'stary/b.pdf': 1000 } );
	const response = await post( envOf( d1, bucket ) ); // výchozí limity
	assert.equal( response.status, 201 );
	assert.equal( bucket.calls.list, 1 );
	const usage = await usageOf( d1 );
	assert.deepEqual( usage.storage, { bytes: 5100, objects: 3, countedAt: timeOf( NOW ), complete: true } );
	assert.deepEqual( usage.monthly, { bytes: 100, uploads: 1, operations: 2, rejected: 0 } ); // stránka výpisu + zápis
	assert.equal( usage.reserved.uploads, 0 ); // rezervace po uložení zmizela
	// další nahrání bucket znovu nevypisuje (počítadlo platí RECOUNT_SECONDS)
	assert.equal( ( await post( envOf( d1, bucket ), { now: new Date( NOW.getTime() + ( RECOUNT_SECONDS - 1 ) * SECOND ) } ) ).status, 201 );
	assert.equal( bucket.calls.list, 1 );
	// po RECOUNT_SECONDS se přepočítá – soubor nahraný mimo API se započítá
	bucket.objects.set( 'wrangler/c.zip', 900 );
	assert.equal( ( await post( envOf( d1, bucket ), { now: new Date( NOW.getTime() + RECOUNT_SECONDS * SECOND ) } ) ).status, 201 );
	assert.equal( bucket.calls.list, 2 );
	assert.equal( ( await usageOf( d1 ) ).storage.bytes, 4000 + 1000 + 100 + 100 + 900 + 100 );
} );

test( 'plné úložiště: 507 storage-full, soubor se neuloží, přesně na limit projde', { skip }, async () => {
	const { d1, database } = await createD1();
	const bucket = createBucket( { 'a.bin': 900 } );
	const env = envOf( d1, bucket, { storage: '1000' } );
	const full = await post( env, { size: 200 } );
	assert.equal( full.status, 507 );
	assert.equal( full.headers.get( 'Retry-After' ), null );
	const body = await bodyOf( full );
	assert.equal( body.error, ERRORS.STORAGE_FULL );
	assert.deepEqual( body.quota, { storage: 100, monthlyBytes: null, monthlyOperations: 999_999, resetsAt: '2027-01-01T00:00:00.000Z' } );
	assert.equal( bucket.calls.put, 0 ); // R2 se o soubor ani nepokusí
	assert.equal( row( database, "SELECT rejected FROM upload_months WHERE month = '2026-12'" ).rejected, 1 );
	assert.equal( ( await post( env, { size: 100 } ) ).status, 201 );
	assert.equal( ( await post( env, { size: 1 } ) ).status, 507 );
} );

test( 'smazané soubory uvolní místo – přepočet při plném úložišti nejvýš jednou za RECHECK_SECONDS', { skip }, async () => {
	const { d1 } = await createD1();
	const bucket = createBucket( { 'a.bin': 600, 'b.bin': 400 } );
	const env = envOf( d1, bucket, { storage: '1000' } );
	assert.equal( ( await post( env ) ).status, 507 ); // první přepočet: 1000 z 1000
	assert.equal( bucket.calls.list, 1 );
	bucket.objects.delete( 'a.bin' ); // smazáno v administraci Cloudflare
	const soon = new Date( NOW.getTime() + ( RECHECK_SECONDS - 1 ) * SECOND );
	assert.equal( ( await post( env, { now: soon } ) ).status, 507 ); // ještě se nepřepočítává (každý výpis je operace)
	assert.equal( bucket.calls.list, 1 );
	const later = new Date( NOW.getTime() + RECHECK_SECONDS * SECOND );
	assert.equal( ( await post( env, { now: later } ) ).status, 201 );
	assert.equal( bucket.calls.list, 2 );
	assert.equal( ( await usageOf( d1, later ) ).storage.bytes, 500 );
} );

test( 'přijatá data za měsíc: 429 s Retry-After do konce měsíce, nový měsíc znovu od nuly', { skip }, async () => {
	const { d1 } = await createD1();
	const bucket = createBucket();
	const env = envOf( d1, bucket, { storage: '0', monthlyBytes: '250' } );
	assert.equal( ( await post( env ) ).status, 201 );
	assert.equal( ( await post( env ) ).status, 201 );
	assert.equal( bucket.calls.list, 0 ); // bez limitu úložiště se bucket nevypisuje
	const over = await post( env );
	assert.equal( over.status, 429 );
	assert.equal( over.headers.get( 'Retry-After' ), String( timeOf( new Date( '2027-01-01T00:00:00Z' ) ) - timeOf( NOW ) ) );
	const body = await bodyOf( over );
	assert.equal( body.error, ERRORS.MONTHLY_BYTES_EXCEEDED );
	assert.equal( body.quota.monthlyBytes, 50 );
	assert.equal( body.quota.storage, null );
	assert.equal( ( await post( env, { size: 50 } ) ).status, 201 ); // co se vejde, projde
	const january = new Date( '2027-01-01T00:00:00Z' );
	assert.equal( ( await post( env, { now: january } ) ).status, 201 );
	assert.deepEqual( ( await usageOf( d1, january ) ).monthly, { bytes: 100, uploads: 1, operations: 1, rejected: 0 } );
} );

test( 'operace za měsíc: zápisy i stránky výpisu, pak 429 monthly-uploads-exceeded', { skip }, async () => {
	const { d1 } = await createD1();
	const bucket = createBucket( { 'a.bin': 1 } );
	const env = envOf( d1, bucket, { monthlyOperations: '3' } ); // úložiště výchozí → první nahrání vypíše bucket (1 operace)
	assert.equal( ( await post( env ) ).status, 201 ); // výpis + zápis = 2
	assert.equal( ( await post( env ) ).status, 201 ); // 3
	const over = await post( env );
	assert.equal( over.status, 429 );
	assert.equal( ( await bodyOf( over ) ).error, ERRORS.MONTHLY_OPERATIONS_EXCEEDED );
	// nástěnka svoje výpisy připočte taky
	await recordOperations( d1, timeOf( NOW ), 4 );
	assert.equal( ( await usageOf( d1 ) ).monthly.operations, 7 );
} );

test( 'souběžná nahrávání: rezervace – limit nepřekročí ani dva soubory najednou', { skip }, async () => {
	const { d1 } = await createD1();
	let release;
	const gate = new Promise( ( resolve ) => { release = resolve; } );
	const bucket = createBucket( {}, { beforePut: ( call ) => call === 1 ? gate : null } ); // první zápis čeká, než se zkusí druhý soubor (jen ten – chyba v kvótě pak test shodí, nezasekne)
	const env = envOf( d1, bucket, { storage: '1000' } );
	const first = post( env, { size: 600 } );
	await new Promise( ( resolve ) => setTimeout( resolve, 20 ) );
	const usage = await usageOf( d1 );
	assert.deepEqual( usage.reserved, { bytes: 600, uploads: 1, monthBytes: 600, monthUploads: 1 } ); // první soubor drží místo
	const second = await post( env, { size: 600 } );
	assert.equal( second.status, 507 );
	assert.equal( ( await bodyOf( second ) ).quota.storage, 400 ); // rezervace se počítá do obsazeného místa
	release();
	assert.equal( ( await first ).status, 201 );
	assert.equal( ( await usageOf( d1 ) ).storage.bytes, 600 );
	assert.equal( bucket.objects.size, 1 );
} );

test( 'nepovedený zápis uvolní místo hned, spadlý požadavek po RESERVATION_SECONDS', { skip }, async () => {
	const { d1, database } = await createD1();
	const failing = createBucket( {}, { failPut: true } );
	const failed = await post( envOf( d1, failing, { storage: '1000' } ), { size: 800 } );
	assert.equal( failed.status, 502 );
	assert.equal( ( await bodyOf( failed ) ).error, ERRORS.STORAGE_FAILED );
	let usage = await usageOf( d1 );
	assert.equal( usage.reserved.uploads, 0 );
	assert.equal( usage.storage.bytes, 0 );
	assert.deepEqual( usage.monthly, { bytes: 0, uploads: 0, operations: 2, rejected: 0 } ); // výpis + nepovedený zápis
	// požadavek spadl mezi rezervací a uložením – místo drží, dokud rezervace nevyprší
	database.prepare( 'INSERT INTO upload_reservations ( id, month, bytes, expires_at ) VALUES ( ?, ?, ?, ? )' ).run( 'spadly', '2026-12', 800, timeOf( NOW ) + RESERVATION_SECONDS );
	const bucket = createBucket();
	assert.equal( ( await post( envOf( d1, bucket, { storage: '1000' } ), { size: 800 } ) ).status, 507 );
	const expired = new Date( NOW.getTime() + RESERVATION_SECONDS * SECOND );
	assert.equal( ( await post( envOf( d1, bucket, { storage: '1000' } ), { size: 800, now: expired } ) ).status, 201 );
	usage = await usageOf( d1, expired );
	assert.equal( usage.reserved.uploads, 0 );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_reservations' ).count, 0 ); // propadlá rezervace smazaná
} );

test( 'zápisy během přepočtu zůstanou připočtené', { skip }, async () => {
	const { d1, database } = await createD1();
	const bucket = createBucket( { 'a.bin': 1000 }, { onList: () => database.exec( 'UPDATE upload_storage SET bytes = bytes + 300, objects = objects + 1' ) } ); // jiný požadavek uložil soubor
	assert.equal( ( await post( envOf( d1, bucket ) ) ).status, 201 );
	assert.equal( ( await usageOf( d1 ) ).storage.bytes, 1000 + 300 + 100 );
} );

test( 'velký bucket: nejvýš COUNT_PAGES stránek, počítadlo jen roste (complete = false)', { skip }, async () => {
	const { d1, database } = await createD1();
	const initial = {};
	for ( let index = 0; index < COUNT_PAGES * COUNT_PAGE_LIMIT + 5; index++ ) {
		initial[ 'f' + String( index ).padStart( 6, '0' ) ] = 2;
	}
	const bucket = createBucket( initial );
	assert.equal( ( await post( envOf( d1, bucket ) ) ).status, 201 );
	assert.equal( bucket.calls.list, COUNT_PAGES );
	const usage = await usageOf( d1 );
	assert.equal( usage.storage.complete, false );
	assert.equal( usage.storage.bytes, COUNT_PAGES * COUNT_PAGE_LIMIT * 2 + 100 );
	// když počítadlo ukazuje víc než vypsaná část, přepočet ho nesníží
	database.exec( 'UPDATE upload_storage SET bytes = 999999, counted_at = 1' );
	assert.equal( ( await post( envOf( d1, bucket ) ) ).status, 201 );
	assert.equal( ( await usageOf( d1 ) ).storage.bytes, 999999 + 100 );
} );

test( 'kvótu nejde ověřit: 503 quota-unavailable a nic se neuloží', { skip }, async () => {
	// první přepočet bucketu běží v jiném požadavku (zámek)
	const locked = await createD1();
	locked.database.exec( `UPDATE upload_storage SET counting_until = ${ timeOf( NOW ) + 30 }` );
	const bucket = createBucket();
	const busy = await post( envOf( locked.d1, bucket ) );
	assert.equal( busy.status, 503 );
	assert.equal( busy.headers.get( 'Retry-After' ), '60' );
	assert.equal( ( await bodyOf( busy ) ).error, ERRORS.QUOTA_UNAVAILABLE );
	// výpis bucketu selže při prvním přepočtu = 503; při pravidelném přepočtu platí dosavadní počítadlo
	const listing = await createD1();
	const broken = createBucket( {}, { failList: true } );
	assert.equal( ( await post( envOf( listing.d1, broken ) ) ).status, 503 );
	assert.equal( row( listing.database, 'SELECT counting_until FROM upload_storage' ).counting_until, 0 ); // zámek uvolněný
	listing.database.exec( 'UPDATE upload_storage SET counted_at = 1' );
	assert.equal( ( await post( envOf( listing.d1, broken ) ) ).status, 201 );
	// D1 neodpovídá
	const down = await createD1( { failWhen: ( sql ) => sql.includes( 'upload_' ) } );
	assert.equal( ( await post( envOf( down.d1, bucket ) ) ).status, 503 );
	// migrace 0002 neproběhla (tabulky chybí)
	const old = await createD1();
	old.database.exec( 'DROP TABLE upload_reservations' );
	assert.equal( ( await post( envOf( old.d1, bucket ) ) ).status, 503 );
	assert.equal( bucket.calls.put, 0 );
} );

test( 'uložený soubor, který se nepodařilo započítat, se návštěvníkovi neohlásí jako chyba', { skip }, async () => {
	const { d1 } = await createD1( { failWhen: ( sql ) => sql.startsWith( 'UPDATE upload_storage SET bytes = bytes +' ) } );
	const bucket = createBucket();
	const response = await post( envOf( d1, bucket ) );
	assert.equal( response.status, 201 );
	assert.equal( bucket.objects.size, 1 );
	assert.equal( ( await usageOf( d1 ) ).reserved.uploads, 1 ); // rezervace zůstala (batch se vrátil celý) – vyprší sama, přepočet srovná bucket
} );
