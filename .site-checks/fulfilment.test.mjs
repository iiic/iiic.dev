/**
* [2026-12-24] Testy expedice e-shopu skladovou službou (functions/_lib/shop-fulfilment.js, shop-fulfilment-run.js,
* shop-shipmall.js, akce expedice v orders.js a orders-admin.js, trasa /api/shop-fulfilment, skript
* .site-checks/shop-fulfilment-sync.mjs): převod zpráv SOAP, předání dobírky a zaplacené objednávky, opakování po výpadku bez
* dvojího odeslání, odmítnutí, stavy a sledování zásilky, zrušení, zásoby (poslední kus, rezervace, vypnutá volba), výdejní
* místa, vybrané dobírky, chybné heslo, nastavení z WordPressu.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: node --test .site-checks/fulfilment.test.mjs
* Shipmall nahrazuje shipmall-fixture.mjs, databázi D1 SQLite v paměti (d1-memory.mjs, Node 22.5+). Bez internetu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createD1 } from './d1-memory.mjs';
import { createShipmall } from './shipmall-fixture.mjs';
import { run as runScript } from './shop-fulfilment-sync.mjs';
import { CATALOG_FILE, ERRORS, handleOrdersRequest } from '../functions/_lib/orders.js';
import { TOKEN_SCOPE, handleAdminRequest } from '../functions/_lib/orders-admin.js';
import { fulfilmentOf, searchKey } from '../functions/_lib/shop-fulfilment.js';
import { fulfilment, handleFulfilmentRequest } from '../functions/_lib/shop-fulfilment-run.js';
import { ERROR_KINDS, SHIPMALL_API, SHIPMALL_ENDPOINT_PATTERN, envelope, element, parseXml, phoneOf, shipmall } from '../functions/_lib/shop-shipmall.js';
import { RESEND_API } from '../functions/_lib/shop-email.js';
import { onRequest as syncRoute } from '../functions/api/shop-fulfilment.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const WORDPRESS = 'https://wp.example.cz';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TRANSFER = 'ByBankTransferInAdvance';
const START = Date.UTC( 2026, 11, 24, 8 ) / 1000;
const HOUR = 3600;
const DAY = 86400;

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( data ) => toBase64Url( new TextEncoder().encode( JSON.stringify( data ) ) );

const catalogOf = ( changes = {} ) => ( {
	version: 1,
	revision: 'r1',
	currency: 'CZK',
	locale: 'cs-CZ',
	timeZone: 'Europe/Prague',
	vat: false,
	stock: true,
	numberFormat: '{YYYY}{NNNN}',
	dueDays: 7,
	withdrawalDays: 14,
	countries: [ 'CZ', 'SK' ],
	orderUrl: SITE + '/objednavka/',
	termsUrl: '',
	bank: { iban: 'CZ6508000000192000145399' },
	sellerText: 'Obchod Příklad',
	deliveries: [
		{ id: 'd1', name: 'Kurýr', description: '', kind: 'address', price: 9900, freeFrom: null, countries: [], payments: [ TRANSFER, 'COD' ] },
		{ id: 'd2', name: 'Osobní odběr', description: '', kind: 'pickup', price: 0, freeFrom: null, countries: [], payments: [ TRANSFER, 'Cash' ] },
		{ id: 'd3', name: 'Výdejní místo', description: '', kind: 'branch', price: 6900, freeFrom: null, countries: [ 'CZ' ], payments: [ TRANSFER, 'COD' ] },
	],
	payments: [ { id: TRANSFER, name: 'Převodem předem', price: 0 }, { id: 'COD', name: 'Dobírka', price: 0 }, { id: 'Cash', name: 'Hotově', price: 0 } ],
	products: {
		10: { name: 'Hrnek', sku: 'HR-1', price: 24900, vatRate: null, buyable: true, available: true, ean: '8594000000017', url: SITE + '/product/hrnek/', image: '' },
		11: { name: 'Kniha', sku: '', price: 30000, vatRate: null, buyable: true, available: false, url: '', image: '' },
		12: { name: 'Předobjednávka', sku: 'PRE', price: 5000, vatRate: null, buyable: true, available: true, unlimited: true, url: '', image: '' },
	},
	texts: { mailCreatedSubject: 'Objednávka %s', mailStateSubject: 'Objednávka %1$s: %2$s', state_shipped: 'odeslaná', mailState_shipped: 'objednávku %s jsme odeslali', tracking: 'Sledování zásilky', ownerCreatedTitle: 'Nová %1$s', ownerFulfilmentTitle: 'Zásah %1$s', branch: 'Výdejní místo', customerAddress: 'Vaše adresa' },
	...changes,
} );

const settingsOf = ( fulfilmentChanges = {}, changes = {} ) => ( {
	provider: 'resend', sender: 'obchod@example.cz', senderName: 'Obchod', replyTo: '', ownerEmail: 'majitel@example.cz', ownerNotify: false, retentionMonths: 0, adminUrl: '',
	fulfilment: { provider: 'shipmall', endpoint: '', project: 'web', auto: true, stock: true, notify: true, cancelStatus: 'STORNO', unit: 'ks', countries: [ 'CZ', 'SK' ], carriers: { d1: { carrier: 'PPLCZ', option: '', branches: false }, d3: { carrier: 'ZASILKOVNA', option: 'Osobní odběr', branches: true } }, ...fulfilmentChanges },
	...changes,
} );

/** Obchod s napodobeninou skladu: clock.time jde posouvat, sync() volá trasu, dokud je co dělat */
const createShop = async ( { catalog = catalogOf(), settings = settingsOf(), secrets = { SHIPMALL_LOGIN: 'obchod', SHIPMALL_PASSWORD: 'tajné:heslo' } } = {} ) => {
	const { d1, database, queries } = await createD1();
	const clock = { time: START };
	const warehouse = createShipmall( { now: () => clock.time } );
	const mails = [];
	const state = { catalog };
	const env = { DB: d1, WORDPRESS_PUBLIC_KEY: PUBLIC_KEY, CANONICAL_ORIGINS: SITE, SHOP_EMAIL_API_KEY: 'x', ...secrets, ASSETS: { fetch: async ( url ) => new URL( url ).pathname === '/' + CATALOG_FILE && state.catalog ? new Response( JSON.stringify( state.catalog ) ) : new Response( 'nic', { status: 404 } ) } };
	const fetch = async ( url, init ) => {
		if ( String( url ) === RESEND_API ) {
			mails.push( JSON.parse( init.body ) );
			return Response.json( { id: 'm' } );
		}
		return warehouse.fetch( url, init );
	};
	const shop = {
		env, database, queries, clock, warehouse, mails, state, fetch,
		call: async ( body, ip = '203.0.113.7' ) => {
			const response = await handleOrdersRequest( { request: new Request( SITE + '/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: SITE, 'CF-Connecting-IP': ip }, body: JSON.stringify( body ) } ), env }, { time: clock.time, fetch, fulfilment } );
			return { status: response.status, data: await response.json() };
		},
		admin: async ( body ) => {
			const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: WORDPRESS, aud: PAGES_DEV, scope: TOKEN_SCOPE, sub: '1', iat: clock.time, exp: clock.time + 300, account: ACCOUNT, project: 'projekt', database: '', repository: '' } );
			const token = input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, new TextEncoder().encode( input ) ) );
			const response = await handleAdminRequest( { request: new Request( PAGES_DEV + '/api/dashboard/orders', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify( body ) } ), env }, { time: clock.time, fetch } );
			return { status: response.status, data: await response.json() };
		},
		round: async () => ( await handleFulfilmentRequest( { request: new Request( SITE + '/api/shop-fulfilment', { method: 'POST' } ), env }, { time: clock.time, fetch } ) ).json(),
		sync: async () => {
			let last = { more: true };
			for ( let round = 0; round < 40 && last.more; round++ ) {
				last = await shop.round();
			}
			return last;
		},
		order: async ( changes = {}, ip ) => {
			const body = { action: 'create', key: crypto.randomUUID(), items: [ { id: 10, quantity: 1 } ], delivery: 'd1', payment: 'COD', customer: { name: 'Jana & Petr <Novákovi>', email: 'jana@example.com', phone: '777 123 456', street: 'Krátká 5', city: 'Brno', postcode: '602 00', country: 'CZ' }, note: 'poznámka pro obchod', ...changes };
			body.total ??= body.items.reduce( ( sum, item ) => sum + state.catalog.products[ item.id ].price * item.quantity, 0 ) + state.catalog.deliveries.find( ( item ) => item.id === body.delivery ).price;
			return shop.call( body, ip );
		},
		row: ( number ) => ( { ...database.prepare( 'SELECT shop_fulfilments.*, shop_orders.state AS order_state, shop_orders.tracking AS order_tracking, paid_at, shop_orders.id FROM shop_orders LEFT JOIN shop_fulfilments ON order_id = shop_orders.id WHERE number = ?' ).get( number ) } ),
		stock: async ( ...items ) => ( await shop.call( { action: 'stock', items } ) ).data.stock,
	};
	if ( settings ) {
		assert.equal( ( await shop.admin( { action: 'settings', settings } ) ).status, 200 );
	}
	return shop;
};

test( 'XML: zápis, čtení, entity, jmenné prostory a neplatné odpovědi', () => {
	assert.equal( element( 'a', 'x < y & "z"\u0001\uD800', { b: '"' } ), '<a b="&quot;">x &lt; y &amp; &quot;z&quot;\uFFFD</a>' );
	assert.equal( element( 'a', null ), '' );
	assert.equal( element( 'a', [ element( 'b', 0 ), element( 'c', undefined ) ] ), '<a><b>0</b></a>' );
	const node = parseXml( '\uFEFF<?xml version="1.0"?><!-- x --><s:A xmlns:s="urn:x" s:id=\'1 &amp; 2\'>\n<s:B/><B>č&#x10D;&#269;&lt;<![CDATA[<b>&amp;]]></B></s:A>\n' );
	assert.equal( node.name, 'A' );
	assert.equal( node.attributes.id, '1 & 2' );
	assert.equal( node.children[ 1 ].text, 'ččč<<b>&amp;' );
	for ( const source of [ '', 'nic', '<a>', '<a></b>', '<a/><b/>', '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', '<a b=c></a>' ] ) {
		assert.throws( () => parseXml( source ), SyntaxError, source );
	}
	assert.ok( parseXml( envelope( 'ProjectListGet', [] ) ).children[ 0 ].children[ 0 ].name === 'ProjectListGet' );
	assert.deepEqual( [ [ '777 123 456', 'CZ' ], [ '00420 777123456', 'CZ' ], [ '0905 123 456', 'SK' ], [ '+48 600 100 200', 'PL' ], [ '600100200', 'PL' ], [ '', 'CZ' ] ].map( ( [ phone, country ] ) => phoneOf( phone, country ) ), [ '+420777123456', '+420777123456', '+421905123456', '+48600100200', '600100200', '' ] );
} );

test( 'adresa rozhraní: přihlášení jde jen na servery Shipmallu', () => {
	for ( const address of [ SHIPMALL_API, 'https://demo.elogist.shipmall.cz/api/soap', 'https://elogist-demo.comgate.cz/api/soap' ] ) {
		assert.ok( SHIPMALL_ENDPOINT_PATTERN.test( address ), address );
	}
	for ( const address of [ 'http://elogist.shipmall.cz/api/soap', 'https://shipmall.cz.example.com/', 'https://evilshipmall.cz/', 'https://x@example.com/shipmall.cz/', 'https://elogist.shipmall.cz:8443/', 'https://elogist.shipmall.cz/?x=1' ] ) {
		assert.ok( !SHIPMALL_ENDPOINT_PATTERN.test( address ), address );
	}
	assert.equal( fulfilmentOf( { provider: 'shipmall', endpoint: 'https://example.com/' } ).endpoint, '' );
	assert.deepEqual( fulfilmentOf( null ).carriers, {} );
	assert.deepEqual( fulfilmentOf( { carriers: { d1: { carrier: ' PPL ' }, x: { carrier: 'A' }, d2: { carrier: '' }, d3: null } } ).carriers, { d1: { carrier: 'PPL', option: '', branches: false } } );
} );

test( 'dobírka se předá hned, převod až po zaplacení, osobní odběr nikdy', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	const cod = await shop.order( { items: [ { id: 10, quantity: 2 }, { id: 12, quantity: 1 } ] } );
	assert.equal( cod.status, 201, JSON.stringify( cod.data ) );
	const sent = shop.warehouse.orders.get( cod.data.number );
	assert.deepEqual( sent.request, { number: '20260001', project: 'web', date: '2026-12-24T08:00:00Z', name: 'Jana & Petr <Novákovi>', street: 'Krátká 5', city: 'Brno', postcode: '602 00', country: 'CZ', phone: '+420777123456', email: 'jana@example.com', carrier: 'PPLCZ', service: null, branch: null, cod: '647.00', currency: 'CZK', items: [ [ 'HR-1', 2 ], [ 'PRE', 1 ] ] } );
	assert.ok( !shop.warehouse.calls[ 0 ].xml.includes( 'poznámka' ), 'poznámka pro obchod do skladu nepatří' );
	assert.equal( shop.warehouse.calls[ 0 ].url, SHIPMALL_API );
	assert.equal( shop.row( cod.data.number ).state, 'sent' );
	assert.equal( shop.row( cod.data.number ).external_id, '70000' );
	assert.equal( shop.row( cod.data.number ).order_state, 'new' );

	const transfer = await shop.order( { payment: TRANSFER, items: [ { id: 10, quantity: 1 } ] } );
	const pickup = await shop.order( { payment: 'Cash', delivery: 'd2' } );
	await shop.sync();
	assert.equal( shop.warehouse.count( 'DeliveryOrder' ), 1 );
	assert.equal( shop.row( transfer.data.number ).state, null );
	const { id } = shop.row( transfer.data.number );
	const before = await shop.admin( { action: 'detail', id } );
	assert.equal( before.data.order.fulfilment, null );
	assert.equal( before.data.order.fulfilmentReady, true );
	const paid = await shop.admin( { action: 'update', id, updatedAt: before.data.order.updatedAt, set: { paid: true } } );
	assert.equal( paid.data.order.fulfilment.state, 'sent' );
	assert.equal( paid.data.note, '' );
	assert.equal( shop.warehouse.orders.get( transfer.data.number ).request.cod, null, 'zaplacená objednávka nemá dobírku' );
	assert.deepEqual( paid.data.events.map( ( event ) => event.type ).slice( -3 ), [ 'paid', 'fulfilment', 'fulfilment-status' ] );
	await shop.admin( { action: 'update', id: shop.row( pickup.data.number ).id, updatedAt: START, set: { paid: true } } );
	assert.equal( shop.row( pickup.data.number ).state, null );
	const overview = await shop.admin( { action: 'overview', filter: 'handed' } );
	assert.deepEqual( overview.data.orders.map( ( order ) => [ order.number, order.fulfilment ] ), [ [ transfer.data.number, 'sent' ], [ cod.data.number, 'sent' ] ] );
	assert.equal( overview.data.counts.todo, 1, 'zbývá jen osobní odběr' );
} );

test( 'vypnuté předávání: nic se nepošle samo, tlačítkem ano – i nezaplacená', async () => {
	const shop = await createShop( { settings: settingsOf( { auto: false, stock: false } ) } );
	const { data } = await shop.order( { payment: TRANSFER } );
	await shop.order();
	await shop.sync();
	assert.equal( shop.warehouse.count( 'DeliveryOrder' ), 0 );
	const { id } = shop.row( data.number );
	const result = await shop.admin( { action: 'fulfil', id } );
	assert.equal( result.data.note, '' );
	assert.equal( result.data.order.fulfilment.state, 'sent' );
	assert.match( ( await shop.admin( { action: 'fulfil', id } ) ).data.note, /už je předaná/ );
	assert.equal( shop.warehouse.count( 'DeliveryOrder' ), 1 );
} );

test( 'zapnutí předávání se netýká starších objednávek', async () => {
	const shop = await createShop( { settings: settingsOf( { auto: false, stock: false } ) } );
	const old = await shop.order();
	shop.clock.time += HOUR;
	await shop.admin( { action: 'settings', settings: settingsOf( { stock: false } ) } );
	await shop.sync();
	assert.equal( shop.row( old.data.number ).state, null );
	shop.clock.time += 60;
	await shop.admin( { action: 'settings', settings: settingsOf( { stock: false, notify: false } ) } ); // jiná změna začátek neposune
	const fresh = await shop.order();
	assert.equal( shop.row( fresh.data.number ).state, 'sent' );
	assert.equal( ( await shop.admin( { action: 'fulfil', id: shop.row( old.data.number ).id } ) ).data.order.fulfilment.state, 'sent' );
} );

test( 'výpadek po odeslání: objednávka se neposílá podruhé', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	const original = shop.warehouse.fetch;
	shop.warehouse.fetch = async ( ...args ) => { // sklad objednávku založil, ale odpověď se ztratila
		await original( ...args );
		throw new Error( 'spojení přerušeno' );
	};
	const { data } = await shop.order();
	assert.equal( data.order.number, data.number, 'zákazník o výpadku neví' );
	let row = shop.row( data.number );
	assert.deepEqual( [ row.state, row.uncertain, row.attempts, row.next_at ], [ 'waiting', 1, 1, START + 300 ] );
	assert.match( row.error, /spojení přerušeno/ );
	assert.equal( shop.warehouse.orders.size, 1 );
	shop.warehouse.fetch = original;
	await shop.sync();
	assert.equal( shop.row( data.number ).state, 'waiting', 'čeká na další pokus' );
	shop.clock.time += 301;
	await shop.sync();
	row = shop.row( data.number );
	assert.deepEqual( [ row.state, row.uncertain, row.error ], [ 'sent', 0, '' ] );
	assert.equal( shop.warehouse.count( 'DeliveryOrder' ), 1 );
	assert.equal( shop.warehouse.count( 'DeliveryOrderStatusGet' ), 1 );
} );

test( 'výpadek před odesláním: služba objednávku nezná, pošle se znovu; pokusy se vzdalují', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	await shop.sync(); // výdejní místa už jsou načtená, na řadě je jen fronta
	shop.warehouse.failures.push( () => new Response( '<html>502</html>', { status: 502 } ), () => new Response( 'pomalu', { status: 429 } ) );
	const { data } = await shop.order();
	assert.equal( shop.row( data.number ).uncertain, 1 );
	shop.clock.time += 301;
	await shop.round(); // 429 na dotaz, jestli objednávku zná
	assert.deepEqual( [ shop.row( data.number ).state, shop.row( data.number ).uncertain, shop.row( data.number ).next_at ], [ 'waiting', 1, shop.clock.time + 900 ] );
	shop.clock.time += 901;
	await shop.sync();
	assert.equal( shop.row( data.number ).state, 'sent' );
	assert.equal( shop.warehouse.orders.size, 1 );
} );

test( 'dva běhy naráz pošlou objednávku jednou a synchronizace běží jen jedna', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	shop.warehouse.failures.push( () => new Response( '', { status: 503 } ) );
	const { data } = await shop.order();
	shop.clock.time += 301;
	const id = shop.row( data.number ).id;
	const results = await Promise.all( [ shop.round(), shop.round(), fulfilment.dispatch( shop.env, null, id, { time: shop.clock.time, fetch: shop.fetch } ), fulfilment.dispatch( shop.env, null, id, { time: shop.clock.time, fetch: shop.fetch } ) ] );
	assert.equal( results.slice( 0, 2 ).filter( ( result ) => result.busy ).length, 1 );
	assert.equal( shop.warehouse.count( 'DeliveryOrder' ), 2, 'první nepovedené a jedno další' );
	assert.equal( shop.row( data.number ).state, 'sent' );
} );

test( 'odmítnutá objednávka: důvod ve WordPressu, oznámení vlastníkovi, znovu až na přání', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	shop.warehouse.reject = ( request ) => `Neznámé zboží ${ request.items[ 0 ][ 0 ] }`;
	const { data } = await shop.order();
	const row = shop.row( data.number );
	assert.deepEqual( [ row.state, row.error, row.uncertain ], [ 'failed', 'Shipmall: Neznámé zboží HR-1 (kód 4000)', 0 ] );
	assert.deepEqual( shop.mails.filter( ( mail ) => mail.to[ 0 ] === 'majitel@example.cz' ).map( ( mail ) => mail.subject ), [ 'Nová 20260001', 'Zásah 20260001' ] );
	shop.clock.time += DAY;
	await shop.sync();
	assert.equal( shop.warehouse.count( 'DeliveryOrder' ), 1 );
	const overview = await shop.admin( { action: 'overview', filter: 'trouble' } );
	assert.deepEqual( [ overview.data.orders.length, overview.data.orders[ 0 ].trouble, overview.data.counts.trouble ], [ 1, true, 1 ] );
	assert.equal( ( await shop.admin( { action: 'fulfil', id: row.id } ) ).data.note, 'Shipmall: Neznámé zboží HR-1 (kód 4000)' );
	shop.warehouse.reject = null;
	const again = await shop.admin( { action: 'fulfil', id: row.id } );
	assert.deepEqual( [ again.data.note, again.data.order.fulfilment.state, again.data.order.fulfilment.error ], [ '', 'sent', '' ] );
	assert.ok( !JSON.stringify( again.data.events ).includes( 'Neznámé' ), 'důvod v historii není, může mít údaje zákazníka' );
} );

test( 'chybné heslo: služba se chvíli nevolá, oprava a kontrola spojení frontu rozjede', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ), secrets: { SHIPMALL_LOGIN: 'obchod', SHIPMALL_PASSWORD: 'špatné' } } );
	const first = await shop.order();
	assert.equal( shop.warehouse.calls.length, 1 );
	assert.deepEqual( [ shop.row( first.data.number ).state, shop.row( first.data.number ).attempts ], [ 'waiting', 0 ] );
	await shop.order();
	const blocked = await shop.sync();
	assert.equal( shop.warehouse.calls.length, 1, 'další pokusy by mohly účet zablokovat' );
	assert.equal( blocked.kind, ERROR_KINDS.CREDENTIALS );
	assert.match( blocked.error, /odmítl přihlášení/ );
	const wrong = await shop.admin( { action: 'fulfilment-check' } );
	assert.match( wrong.data.note, /odmítl přihlášení/ );
	assert.equal( wrong.data.fulfilment.block.message.length > 0, true );
	shop.env.SHIPMALL_PASSWORD = 'tajné:heslo';
	const right = await shop.admin( { action: 'fulfilment-check' } );
	assert.equal( right.data.note, '' );
	assert.equal( right.data.fulfilment.block, null );
	assert.deepEqual( right.data.fulfilment.service.projects, [ { id: 'web', name: 'Web & e-shop' } ] );
	assert.deepEqual( right.data.fulfilment.service.carriers[ 1 ], { id: 'ZASILKOVNA', name: 'Zásilkovna', services: [ { name: 'Na adresu', branches: false }, { name: 'Osobní odběr', branches: true } ] } );
	await shop.sync();
	assert.equal( shop.warehouse.orders.size, 2, 'zadržené objednávky jdou hned po opravě' );
	assert.ok( !JSON.stringify( right.data ).includes( 'heslo' ), 'přihlášení se nevydává' );

	delete shop.env.SHIPMALL_LOGIN;
	const missing = await shop.admin( { action: 'fulfilment-check' } );
	assert.deepEqual( missing.data.fulfilment.missing, [ 'SHIPMALL_LOGIN' ] );
	assert.match( missing.data.note, /chybí tajná proměnná SHIPMALL_LOGIN/ );
} );

test( 'odeslání: podle zpracovaného balíku, sledování, jeden e-mail, vyřízení a problém podle nastavených stavů', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	const { data } = await shop.order();
	const other = await shop.order( {}, '203.0.113.8' );
	const parcel = shop.warehouse.orders.get( data.number );
	shop.warehouse.orders.set( 'CIZI-1', { ...parcel, number: 'CIZI-1', changed: START + 900 } );
	shop.clock.time += HOUR;
	Object.assign( parcel, { status: 'BALÍ SE', changed: shop.clock.time } );
	await shop.sync();
	assert.equal( shop.row( data.number ).order_state, 'new' );
	assert.equal( shop.row( data.number ).external_status, 'BALÍ SE' );
	shop.clock.time += HOUR;
	Object.assign( parcel, { status: 'NA CESTĚ', changed: shop.clock.time, processed: true, tracking: [ 'PPL123' ], web: 'https://www.ppl.cz/sledovani?cislo=PPL123' } );
	await shop.sync();
	assert.deepEqual( [ shop.row( data.number ).order_state, shop.row( data.number ).order_tracking ], [ 'shipped', 'https://www.ppl.cz/sledovani?cislo=PPL123' ] );
	const shipped = shop.mails.filter( ( mail ) => mail.to[ 0 ] === 'jana@example.com' && mail.subject === 'Objednávka 20260001: odeslaná' );
	assert.equal( shipped.length, 1 );
	assert.ok( shipped[ 0 ].text.includes( 'https://www.ppl.cz/sledovani?cislo=PPL123' ) );
	shop.clock.time += 900;
	await shop.sync(); // období se překrývají – stejná zpráva přijde znovu
	assert.equal( shop.mails.filter( ( mail ) => mail.subject === 'Objednávka 20260001: odeslaná' ).length, 1 );
	assert.equal( shop.database.prepare( "SELECT COUNT(*) AS count FROM shop_order_events WHERE type = 'state'" ).get().count, 1 );

	const report = ( await shop.admin( { action: 'status' } ) ).data.fulfilment;
	assert.deepEqual( report.statuses, [ { status: 'BALÍ SE', action: 'auto' }, { status: 'NA CESTĚ', action: 'auto' }, { status: 'NOVA', action: 'auto' } ] );
	const saved = await shop.admin( { action: 'fulfilment-statuses', statuses: { 'NA CESTĚ': 'shipped', NOVA: 'problem', 'BALÍ SE': 'nesmysl', JINÝ: 'done' } } );
	assert.deepEqual( saved.data.fulfilment.statuses, [ { status: 'BALÍ SE', action: 'auto' }, { status: 'NA CESTĚ', action: 'shipped' }, { status: 'NOVA', action: 'problem' } ] );

	shop.clock.time += HOUR;
	const second = shop.warehouse.orders.get( other.data.number );
	Object.assign( second, { status: 'BALÍ SE', processed: true, changed: shop.clock.time, problem: 'Chybí zboží' } );
	await shop.sync();
	assert.equal( shop.row( other.data.number ).order_state, 'new', 'odeslání teď určuje nastavený stav' );
	assert.equal( shop.row( other.data.number ).problem, 'Chybí zboží' );
	assert.equal( shop.mails.filter( ( mail ) => mail.subject === `Zásah ${ other.data.number }` ).length, 1 );
	shop.clock.time += HOUR;
	Object.assign( second, { status: 'NA CESTĚ', changed: shop.clock.time, problem: '', tracking: [ 'A1', 'A2' ], web: 'https://www.ppl.cz/' } );
	await shop.sync();
	assert.deepEqual( [ shop.row( other.data.number ).order_state, shop.row( other.data.number ).order_tracking, shop.row( other.data.number ).problem ], [ 'shipped', 'A1, A2', '' ] );
} );

test( 'stav jde jen dopředu a ručně přepsané sledování zůstane', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false, notify: false } ) } );
	const { data } = await shop.order();
	const { id } = shop.row( data.number );
	const detail = ( await shop.admin( { action: 'detail', id } ) ).data.order;
	assert.equal( ( await shop.admin( { action: 'update', id, updatedAt: detail.updatedAt, set: { state: 'done', tracking: 'moje číslo' } } ) ).data.note, '' );
	shop.clock.time += HOUR;
	Object.assign( shop.warehouse.orders.get( data.number ), { processed: true, tracking: [ 'X1' ], changed: shop.clock.time } );
	await shop.sync();
	assert.deepEqual( [ shop.row( data.number ).order_state, shop.row( data.number ).order_tracking, shop.row( data.number ).tracking ], [ 'done', 'moje číslo', 'X1' ] );
	assert.equal( shop.mails.filter( ( mail ) => /odeslaná/.test( mail.subject ) ).length, 0 );
} );

test( 'zrušení: ve skladu samo, bez kódu a po zabalení ručně, nepředaná se vyřadí', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	const cancel = async ( number ) => {
		const { id } = shop.row( number );
		const { updatedAt } = ( await shop.admin( { action: 'detail', id } ) ).data.order;
		return ( await shop.admin( { action: 'update', id, updatedAt, set: { state: 'cancelled' } } ) ).data;
	};
	const first = ( await shop.order() ).data.number;
	const cancelled = await cancel( first );
	assert.deepEqual( [ cancelled.note, cancelled.order.fulfilment.state, cancelled.order.fulfilment.status, shop.warehouse.orders.get( first ).status ], [ '', 'cancelled', 'STORNO', 'STORNO' ] );

	const second = ( await shop.order() ).data.number;
	shop.warehouse.orders.get( second ).processed = true;
	const refused = await cancel( second );
	assert.match( refused.note, /zrušte ji tam ručně.*Stav už změnit nejde/ );
	assert.deepEqual( [ refused.order.state, refused.order.fulfilment.state ], [ 'cancelled', 'sent' ] );
	const { id } = shop.row( second );
	assert.equal( ( await shop.admin( { action: 'overview', filter: 'trouble' } ) ).data.orders[ 0 ].number, second );
	assert.equal( ( await shop.admin( { action: 'delete', id } ) ).status, 409 );
	assert.equal( ( await shop.admin( { action: 'fulfil-cancel', id, confirmed: true } ) ).data.order.fulfilment.state, 'cancelled' );
	assert.equal( ( await shop.admin( { action: 'delete', id } ) ).status, 200 );
	assert.equal( shop.database.prepare( 'SELECT COUNT(*) AS count FROM shop_fulfilments' ).get().count, 1 );

	await shop.admin( { action: 'settings', settings: settingsOf( { stock: false, cancelStatus: '' } ) } );
	assert.match( ( await cancel( ( await shop.order() ).data.number ) ).note, /Zrušte ji i tam/ );

	shop.warehouse.reject = () => 'ne';
	const failed = ( await shop.order() ).data.number;
	assert.deepEqual( [ ( await cancel( failed ) ).note, shop.row( failed ).state ], [ '', 'stopped' ] );
	const stopped = await shop.admin( { action: 'fulfil', id: shop.row( failed ).id } );
	assert.equal( stopped.data.note, 'Objednávka je zrušená.' );
} );

test( 'zásoby: poslední kus koupí jen jeden, rezervace, neznámé zboží, předobjednávka', async () => {
	const shop = await createShop( { secrets: {} } );
	assert.deepEqual( await shop.stock( 10, 11, 12, 99 ), { 10: null, 11: 0, 12: null }, 'nenačtené zásoby: platí ruční dostupnost' );
	assert.equal( ( await shop.order( { items: [ { id: 11, quantity: 1 } ] } ) ).data.error, ERRORS.UNAVAILABLE );
	Object.assign( shop.env, { SHIPMALL_LOGIN: 'obchod', SHIPMALL_PASSWORD: 'tajné:heslo' } );
	await shop.admin( { action: 'fulfilment-check' } );
	for ( let index = 0; index < 250; index++ ) { // druhá stránka zásob
		shop.warehouse.stock.set( 'JINÉ-' + index, { stored: 5 } );
	}
	shop.warehouse.stock.set( 'HR-1', { stored: 3, expected: 10 } );
	shop.warehouse.stock.set( '11', { stored: 200 } );
	await shop.sync();
	assert.equal( shop.warehouse.count( 'StockInventoryGet' ), 2 );
	assert.deepEqual( await shop.stock( 10, 11, 12 ), { 10: 3, 11: 99, 12: null } );
	assert.equal( ( await shop.order( { items: [ { id: 11, quantity: 1 } ] } ) ).status, 201, 'ručně vyprodané, ale sklad ho má' );

	const transfer = await shop.order( { payment: TRANSFER, items: [ { id: 10, quantity: 2 } ] } );
	assert.equal( transfer.status, 201 );
	assert.deepEqual( await shop.stock( 10 ), { 10: 1 }, 'nezaplacená objednávka kusy drží' );
	const short = await shop.order( { items: [ { id: 10, quantity: 2 }, { id: 12, quantity: 50 } ] } );
	assert.deepEqual( [ short.status, short.data.error, short.data.stock ], [ 409, ERRORS.OUT_OF_STOCK, { 10: 1 } ] );

	const race = await Promise.all( [ shop.order( {}, '203.0.113.1' ), shop.order( {}, '203.0.113.2' ), shop.order( {}, '203.0.113.3' ) ] );
	assert.deepEqual( race.map( ( result ) => result.status ).sort(), [ 201, 409, 409 ] );
	assert.deepEqual( await shop.stock( 10 ), { 10: 0 } );

	shop.clock.time += 700;
	await shop.sync();
	assert.equal( shop.warehouse.count( 'StockInventoryGetNews' ), 1, 'mezitím jen změny' );
	assert.deepEqual( await shop.stock( 10 ), { 10: 0 }, 'předanou objednávku už odečetla služba, podruhé se neodečte' );
	shop.clock.time += 11 * DAY; // převod nikdo nezaplatil: splatnost a tři dny
	assert.deepEqual( ( await shop.stock( 10 ) )[ 10 ], 2 );

	shop.warehouse.stock.delete( 'HR-1' );
	await shop.sync();
	assert.deepEqual( await shop.stock( 10 ), { 10: 0 }, 'zboží, které ve skladu není' );
	const list = await shop.admin( { action: 'fulfilment-stock' } );
	assert.equal( list.data.counted, true );
	assert.deepEqual( list.data.products[ 0 ], { id: 10, name: 'Hrnek', code: 'HR-1', unlimited: false, stored: null, expected: null, stock: null } );
	assert.equal( list.data.products[ 1 ].stored, 200 );
} );

test( 'souběh přímo v databázi: podmínka platí i po předchozí kontrole', async () => {
	const shop = await createShop();
	shop.warehouse.stock.set( 'HR-1', { stored: 1 } );
	await shop.sync();
	const prepare = shop.env.DB.prepare;
	let sold = false;
	shop.env.DB.prepare = ( sql ) => {
		if ( !sold && sql.startsWith( 'INSERT INTO shop_order_attempts' ) ) { // těsně po kontrole zásob koupí poslední kus někdo jiný
			sold = true;
			shop.database.exec( `UPDATE shop_stock SET available = 0 WHERE code = 'HR-1'` );
		}
		return prepare( sql );
	};
	const result = await shop.order();
	assert.deepEqual( [ result.status, result.data.error, result.data.stock ], [ 409, ERRORS.OUT_OF_STOCK, { 10: 0 } ] );
	assert.equal( shop.database.prepare( 'SELECT COUNT(*) AS count FROM shop_orders' ).get().count, 0 );
} );

test( 'vypnuté zásoby: objednávky se předávají stejně, prodej řídí WordPress', async () => {
	const shop = await createShop( { catalog: catalogOf( { stock: undefined } ), settings: settingsOf( { stock: false } ) } );
	await shop.sync();
	assert.equal( shop.warehouse.count( 'StockInventoryGet' ), 0 );
	assert.deepEqual( await shop.stock( 10, 11 ), { 10: null, 11: 0 } );
	const { data, status } = await shop.order( { items: [ { id: 10, quantity: 50 } ] } );
	assert.equal( status, 201 );
	assert.equal( shop.row( data.number ).state, 'sent' );
} );

test( 'zapnutí zásob po čase nepoužije staré počty, jiný projekt smaže všechno', async () => {
	const shop = await createShop();
	shop.warehouse.stock.set( 'HR-1', { stored: 4 } );
	await shop.sync();
	await shop.admin( { action: 'settings', settings: settingsOf( { stock: false } ) } );
	assert.deepEqual( await shop.stock( 10 ), { 10: null } );
	await shop.admin( { action: 'settings', settings: settingsOf() } );
	assert.equal( ( await shop.admin( { action: 'status' } ) ).data.fulfilment.stockAt, null );
	shop.warehouse.stock.set( 'HR-1', { stored: 2 } );
	await shop.sync();
	assert.deepEqual( await shop.stock( 10 ), { 10: 2 } );
	const report = ( await shop.admin( { action: 'settings', settings: settingsOf( { project: 'jiny' } ) } ) ).data.fulfilment;
	assert.deepEqual( [ report.stockCount, report.stockAt, report.finishedAt ], [ 0, null, null ] );
} );

test( 'výdejní místa: načtení po stránkách, hledání, kontrola při objednávce, kód místa v zásilce', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	for ( let index = 0; index < 300; index++ ) {
		shop.warehouse.branches.push( { carrier: 'ZASILKOVNA', service: 'Osobní odběr', id: 'P' + index, name: 'Z-BOX ' + index, street: `Dlouhá ${ index }`, city: 'Praha', country: 'CZ', url: 'https://www.zasilkovna.cz/p' + index } );
	}
	shop.warehouse.branches.push(
		{ carrier: 'ZASILKOVNA', service: 'Osobní odběr', id: 'U1', name: 'Květinářství', street: 'Mírové náměstí 1', city: 'Ústí nad Labem', country: 'CZ' },
		{ carrier: 'ZASILKOVNA', service: 'Osobní odběr', id: 'S1', name: 'Kiosk', street: 'Hlavná 1', city: 'Košice', country: 'SK' },
		{ carrier: 'ZASILKOVNA', service: 'Osobní odběr', id: 'D1', name: 'Paketshop', street: 'Praha Straße', city: 'Dresden', country: 'DE' },
	);
	await shop.sync();
	assert.equal( shop.database.prepare( 'SELECT COUNT(*) AS count FROM shop_branches' ).get().count, 302, 'Německo se neprodává' );
	const search = async ( text, delivery = 'd3' ) => ( await shop.call( { action: 'branches', delivery, search: text } ) ).data;
	assert.deepEqual( ( await search( 'usti labem' ) ).branches, [ { id: 'U1', name: 'Květinářství', street: 'Mírové náměstí 1', city: 'Ústí nad Labem', country: 'CZ', url: '' } ] );
	assert.deepEqual( ( await search( 'mirove' ) ).branches.map( ( item ) => item.id ), [ 'U1' ], 'jen ulice' );
	assert.deepEqual( ( await search( 'PRAHA dlouhá 299' ) ).branches.map( ( item ) => item.id ), [ 'P299' ] );
	assert.deepEqual( [ ( await search( 'praha' ) ).branches.length, ( await search( 'praha' ) ).more ], [ 20, true ] );
	assert.deepEqual( ( await search( 'košice' ) ).branches, [], 'doprava d3 vozí jen po Česku' );
	assert.deepEqual( ( await search( '%_ ' ) ).branches, [] );
	assert.equal( ( await search( 'praha', 'd1' ) ).error, ERRORS.INVALID_DELIVERY );

	for ( const branch of [ undefined, 'S1', 'X', 5 ] ) {
		assert.equal( ( await shop.order( { delivery: 'd3', branch } ) ).data.error, ERRORS.INVALID_BRANCH, String( branch ) );
	}
	const { data } = await shop.order( { delivery: 'd3', branch: 'U1' } );
	assert.equal( data.order.customer.branch.name, 'Květinářství' );
	assert.deepEqual( [ shop.warehouse.orders.get( data.number ).request.branch, shop.warehouse.orders.get( data.number ).request.service ], [ 'U1', 'Osobní odběr' ] );
	assert.match( shop.mails.find( ( mail ) => mail.to[ 0 ] === 'jana@example.com' ).text, /VÝDEJNÍ MÍSTO\n\nKvětinářství[\s\S]*VAŠE ADRESA[\s\S]*Krátká 5/ );

	shop.warehouse.branches.splice( 0, 299 );
	shop.clock.time += 3 * DAY + 1;
	await shop.sync();
	assert.equal( shop.database.prepare( 'SELECT COUNT(*) AS count FROM shop_branches' ).get().count, 3, 'zrušená místa zmizí' );
	assert.equal( searchKey( '  Žďár n. Sázavou – č. 5 ' ), 'zdar n sazavou c 5' );
} );

test( 'vybrané dobírky: zaplacená jen při stejné částce a měně', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	const numbers = [];
	for ( let index = 0; index < 4; index++ ) {
		numbers.push( ( await shop.order( {}, '203.0.113.' + index ) ).data.number );
	}
	shop.warehouse.payments.push(
		{ project: 'web', number: numbers[ 0 ], date: '2026-12-26', amount: '348.00', currency: 'CZK' },
		{ project: 'web', number: numbers[ 1 ], date: '2026-12-26', amount: '300', currency: 'CZK' },
		{ project: 'jiny', number: numbers[ 2 ], date: '2026-12-26', amount: '348.00', currency: 'CZK' },
		{ project: 'web', number: numbers[ 3 ], date: '2026-12-26', amount: '348.00', currency: 'EUR' },
	);
	shop.clock.time += 3 * DAY;
	await shop.sync();
	assert.deepEqual( numbers.map( ( number ) => [ shop.row( number ).paid_at, shop.row( number ).cod_amount ] ), [ [ shop.clock.time, 34800 ], [ null, 30000 ], [ null, null ], [ null, null ] ] );
	assert.deepEqual( ( await shop.admin( { action: 'overview', filter: 'trouble' } ) ).data.orders.map( ( order ) => order.number ), [ numbers[ 1 ] ] );
	shop.clock.time += DAY;
	await shop.sync();
	assert.equal( shop.database.prepare( "SELECT COUNT(*) AS count FROM shop_order_events WHERE type = 'paid'" ).get().count, 1 );
} );

test( 'založení zboží ve skladu a jeho chyby', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	shop.state.catalog.products[ 12 ].name = 'x'.repeat( 61 );
	const { data } = await shop.admin( { action: 'fulfilment-products', ids: [ 10, 11, 12, 99 ] } );
	assert.deepEqual( data.results, [ { id: 10, note: '' }, { id: 11, note: '' }, { id: 12, note: 'Shipmall: Název je příliš dlouhý (kód 4002)' } ] );
	assert.deepEqual( [ ...shop.warehouse.products ], [ [ 'HR-1', { name: 'Hrnek', barcode: '8594000000017', unit: 'ks' } ], [ '11', { name: 'Kniha', barcode: null, unit: 'ks' } ] ] );
	assert.equal( shop.warehouse.count( 'ProjectListGet' ), 1 );
} );

test( 'ruční synchronizace, smazání osobních údajů a práce při provozu webu', async () => {
	const shop = await createShop();
	shop.warehouse.stock.set( 'HR-1', { stored: 5 } );
	await shop.sync();
	const { data } = await shop.order();
	shop.warehouse.stock.get( 'HR-1' ).stored = 9;
	shop.warehouse.stock.get( 'HR-1' ).changed = shop.clock.time;
	Object.assign( shop.warehouse.orders.get( data.number ), { processed: true, tracking: [ 'T1' ], changed: shop.clock.time } );
	let result = { more: true };
	for ( let round = 0; result.more; round++ ) {
		assert.ok( round < 10, 'ruční synchronizace skončí' );
		result = ( await shop.admin( { action: 'fulfilment-sync', force: round === 0 } ) ).data;
	}
	assert.equal( result.note, '' );
	assert.equal( shop.row( data.number ).order_state, 'shipped' );
	assert.deepEqual( await shop.stock( 10 ), { 10: 8 } );

	const { id } = shop.row( data.number );
	const { updatedAt } = ( await shop.admin( { action: 'detail', id } ) ).data.order;
	await shop.admin( { action: 'update', id, updatedAt, set: { state: 'done' } } );
	const anonymous = await shop.admin( { action: 'anonymize', id } );
	assert.deepEqual( [ anonymous.data.order.tracking, anonymous.data.order.fulfilment.state, shop.row( data.number ).tracking ], [ '', 'sent', '' ] );

	const calls = shop.warehouse.calls.length;
	await shop.stock( 10 );
	assert.equal( shop.warehouse.calls.length, calls, 'nic není na řadě' );
	shop.clock.time += 601;
	await shop.stock( 10 );
	assert.equal( shop.warehouse.calls.length, calls + 1, 'dotaz na zásoby načte zásoby na pozadí' );
} );

test( 'jedno volání se vejde do limitu dotazů na D1', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	for ( let index = 0; index < 12; index++ ) {
		assert.equal( ( await shop.order( {}, '198.51.100.' + index ) ).status, 201 );
	}
	shop.clock.time += HOUR;
	for ( const order of shop.warehouse.orders.values() ) {
		Object.assign( order, { processed: true, tracking: [ 'T' + order.number ], changed: shop.clock.time } );
	}
	let most = 0;
	for ( let round = 0, more = true; more && round < 20; round++ ) {
		const before = shop.queries();
		( { more } = await shop.round() );
		most = Math.max( most, shop.queries() - before );
	}
	assert.equal( shop.database.prepare( "SELECT COUNT(*) AS count FROM shop_orders WHERE state = 'shipped'" ).get().count, 12 );
	assert.equal( shop.mails.filter( ( mail ) => /odeslaná/.test( mail.subject ) ).length, 12 );
	assert.ok( most <= 130, `nejvíc příkazů v jednom volání: ${ most }` );
} );

test( 'nastavení z WordPressu: kontrola, vypnutá expedice', async () => {
	const shop = await createShop( { settings: null } );
	assert.deepEqual( await shop.round(), { enabled: false, more: false, busy: false, error: '', kind: '' } );
	assert.equal( ( await shop.admin( { action: 'status' } ) ).data.fulfilment, null );
	assert.equal( ( await shop.admin( { action: 'settings', settings: settingsOf( { endpoint: 'https://example.com/soap' } ) } ) ).status, 400 );
	for ( const action of [ 'fulfilment-check', 'fulfilment-sync', 'fulfilment-products' ] ) {
		assert.equal( ( await shop.admin( { action } ) ).status, 409, action );
	}
	const { data } = await shop.order();
	assert.match( ( await shop.admin( { action: 'fulfil', id: shop.row( data.number ).id } ) ).data.note, /nemá zapnutou/ );
	assert.equal( shop.warehouse.calls.length, 0 );
	const saved = await shop.admin( { action: 'settings', settings: settingsOf( { endpoint: 'https://demo.shipmall.cz/api/soap' } ) } );
	assert.deepEqual( saved.data.settings.fulfilment, settingsOf( { endpoint: 'https://demo.shipmall.cz/api/soap' } ).fulfilment );
	await shop.admin( { action: 'fulfilment-check' } );
	assert.equal( shop.warehouse.calls[ 0 ].url, 'https://demo.shipmall.cz/api/soap' );
	await assert.rejects( shipmall.projects( { env: { SHIPMALL_LOGIN: 'a', SHIPMALL_PASSWORD: 'b' }, settings: { endpoint: 'https://example.com/' }, fetch: () => assert.fail( 'nesmí se volat' ) } ), { kind: ERROR_KINDS.NOT_CONFIGURED } );
} );

test( 'bez ID projektu: nabídka projektů se načte, objednávka počká na jeho vyplnění', async () => {
	const shop = await createShop( { settings: settingsOf( { project: '', stock: false } ) } );
	const { data } = await shop.order();
	assert.match( ( await shop.admin( { action: 'status' } ) ).data.fulfilment.block.message, /ID projektu/ );
	const checked = ( await shop.admin( { action: 'fulfilment-check' } ) ).data;
	assert.equal( checked.note, '' );
	assert.ok( checked.fulfilment.service.projects.some( ( project ) => project.id === 'web' ) );
	assert.equal( shop.row( data.number ).state, 'waiting' );
	assert.match( ( await shop.admin( { action: 'fulfilment-sync', force: true } ) ).data.note, /ID projektu/ );
	assert.ok( shop.warehouse.calls.every( ( call ) => call.operation !== 'DeliveryOrder' ) );
	assert.equal( ( await shop.admin( { action: 'settings', settings: settingsOf( { stock: false } ) } ) ).status, 200 );
	await shop.sync();
	assert.equal( shop.row( data.number ).state, 'sent' );
} );

test( 'trasa synchronizace: jen POST na hlavní adrese, bez textů ze služby', async () => {
	const shop = await createShop( { settings: settingsOf( { stock: false } ) } );
	assert.equal( ( await syncRoute( { request: new Request( SITE + '/api/shop-fulfilment' ), env: shop.env } ) ).status, 405 );
	assert.equal( ( await syncRoute( { request: new Request( PAGES_DEV + '/api/shop-fulfilment', { method: 'POST' } ), env: shop.env } ) ).status, 403 );
	await shop.sync();
	shop.warehouse.failures.push( () => shop.warehouse.fault( 'Server', 'Jana Nováková, Krátká 5' ), () => shop.warehouse.fault( 'Server', 'Jana Nováková, Krátká 5' ) );
	const { data } = await shop.order();
	assert.match( shop.row( data.number ).error, /Krátká 5/ );
	shop.clock.time += 301;
	const result = await shop.round();
	assert.equal( result.kind, ERROR_KINDS.TEMPORARY );
	assert.ok( !JSON.stringify( result ).includes( 'Krátká' ) );
	shop.clock.time += 7 * HOUR;
	shop.warehouse.failures.push( () => new Response( '', { status: 500 } ) );
	assert.equal( ( await shop.round() ).stuck, 1 );
} );

test( 'skript workflow: kola, zaneprázdněná synchronizace, chyby nastavení', async () => {
	const root = await mkdtemp( join( tmpdir(), 'ddt-fulfilment-' ) );
	try {
		const attempt = async ( answers, config = 'CANONICAL_ORIGINS = "https://web.example.cz https://www.example.cz" # x' ) => {
			await writeFile( join( root, 'wrangler.toml' ), '[vars]\n' + config + '\n' );
			const output = { log: [], warn: [], error: [], urls: [], waits: [] };
			const code = await runScript( { root, env: {}, fetch: async ( url ) => {
				output.urls.push( url );
				const answer = answers.length > 1 ? answers.shift() : answers[ 0 ];
				return answer instanceof Response ? answer : Response.json( answer );
			}, sleep: async ( ms ) => output.waits.push( ms ), log: ( text ) => output.log.push( text ), warn: ( text ) => output.warn.push( text ), error: ( text ) => output.error.push( text ) } );
			return { code, ...output };
		};
		const good = await attempt( [ { enabled: true, busy: true }, { enabled: true, more: true }, { enabled: true, more: false, failed: 1, stuck: 0, problems: 0 } ] );
		assert.deepEqual( [ good.code, good.urls.length, good.urls[ 0 ], good.warn.length, good.error.length ], [ 0, 3, 'https://web.example.cz/api/shop-fulfilment', 1, 0 ] );
		assert.deepEqual( good.waits, [ 15000, 500 ] );
		assert.equal( ( await attempt( [ { enabled: false } ] ) ).code, 0 );
		assert.equal( ( await attempt( [ { enabled: true, more: false, error: 'x', kind: 'temporary' } ] ) ).code, 0 );
		assert.equal( ( await attempt( [ { enabled: true, more: false, error: 'x', kind: 'credentials' } ] ) ).code, 1 );
		assert.equal( ( await attempt( [ { enabled: true, more: false, stuck: 1 } ] ) ).code, 1 );
		assert.equal( ( await attempt( [ new Response( '{"message":"bez migrace"}', { status: 503 } ) ] ) ).code, 1 );
		assert.equal( ( await attempt( [ {} ], 'X = "y"' ) ).code, 1 );
	} finally {
		await rm( root, { recursive: true, force: true } );
	}
} );
