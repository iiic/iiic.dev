/**
* [2026-12-23] Testy objednávek e-shopu (functions/_lib/orders.js, orders-admin.js, shop-email.js, trasy /api/orders
* a /api/dashboard/orders): výpočet ceny z katalogu nasazeného webu (podvržená cena, zboží mimo prodej, doprava zdarma, DPH),
* údaje zákazníka, číselná řada, opakované odeslání, omezení počtu, tajný odkaz, QR platba (SPAYD) a kód SEPA, odstoupení
* od smlouvy, e-maily všech služeb, oznámení vlastníkovi, výpis a změny pro WordPress, osobní údaje, chybějící migrace.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: node --test .site-checks/orders.test.mjs
* Databáze D1 = SQLite v paměti (d1-memory.mjs, Node 22.5+), bez internetu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './d1-memory.mjs';
import { CATALOG_FILE, ERRORS, handleOrdersRequest, numberSeries, paymentCode, quoteOrder, vatSummary } from '../functions/_lib/orders.js';
import { TOKEN_SCOPE, handleAdminRequest } from '../functions/_lib/orders-admin.js';
import { BREVO_API, RESEND_API, emailRequest, renderEmail, withoutAddresses } from '../functions/_lib/shop-email.js';
import { onRequest as ordersRoute } from '../functions/api/orders.js';
import { onRequest as adminRoute } from '../functions/api/dashboard/orders.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const WORDPRESS = 'https://wp.example.cz';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TRANSFER = 'ByBankTransferInAdvance';
const TIME = Date.UTC( 2026, 11, 23, 12 ) / 1000;
const DAY = 86400;

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const PUBLIC_KEY = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( data ) => toBase64Url( new TextEncoder().encode( JSON.stringify( data ) ) );
const wordpressToken = async ( claims = {} ) => {
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: WORDPRESS, aud: PAGES_DEV, scope: TOKEN_SCOPE, sub: '1', iat: TIME, exp: TIME + 300, account: ACCOUNT, project: 'projekt', database: '', repository: '', ...claims } );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, new TextEncoder().encode( input ) ) );
};

const catalogOf = ( changes = {} ) => ( {
	version: 1,
	revision: 'r1',
	currency: 'CZK',
	locale: 'cs-CZ',
	timeZone: 'Europe/Prague',
	vat: true,
	deliveryVatRate: 21,
	numberFormat: '{YYYY}{NNNN}',
	dueDays: 7,
	withdrawalDays: 30,
	phoneRequired: false,
	countries: [ 'CZ', 'SK' ],
	orderUrl: SITE + '/objednavka/',
	termsUrl: SITE + '/obchodni-podminky/',
	bank: { account: '19-2000145399/0800', iban: 'CZ6508000000192000145399', bic: 'GIBACZPX', owner: 'Obchod Příklad' },
	sellerText: 'Obchod Příklad\nDlouhá 1, Praha',
	mailNote: 'Poznámka na konec.',
	withdrawalText: 'Zboží pošlete zpět do 14 dnů.',
	deliveries: [
		{ id: 'd1', name: 'Kurýr', description: 'Do dvou dnů.', kind: 'address', price: 9900, freeFrom: 100000, countries: [], payments: [ TRANSFER, 'COD' ] },
		{ id: 'd2', name: 'Osobní odběr', description: '', kind: 'pickup', price: 0, freeFrom: null, countries: [], payments: [ TRANSFER, 'Cash' ] },
		{ id: 'd3', name: 'Pošta', description: '', kind: 'address', price: 5000, freeFrom: null, countries: [ 'CZ' ], payments: [ TRANSFER ] },
	],
	payments: [
		{ id: TRANSFER, name: 'Převodem předem', description: '', price: 0 },
		{ id: 'COD', name: 'Dobírka', description: '', price: 3900 },
		{ id: 'Cash', name: 'Hotově', description: '', price: 0 },
	],
	products: {
		10: { name: 'Hrnek <modrý> & bílý', sku: 'HR-1', price: 24900, vatRate: 21, buyable: true, url: SITE + '/product/hrnek/', image: '' },
		11: { name: 'Kniha', sku: '', price: 30000, vatRate: 12, buyable: true, url: SITE + '/product/kniha/', image: '' },
		12: { name: 'Vyprodané', sku: '', price: 5000, vatRate: 21, buyable: false, url: '', image: '' },
	},
	texts: { paymentMessage: 'Objednávka č. %s', mailCreatedSubject: 'Objednávka %s', mailCreatedText: 'děkujeme za objednávku %s', mailStateSubject: 'Objednávka %1$s: %2$s', state_shipped: 'odeslaná', state_paid: 'zaplacená', mailState_shipped: 'objednávku %s jsme odeslali', mailState_paid: 'platba došla', tracking: 'Sledování zásilky', mailWithdrawnSubject: 'Odstoupení %s', ownerCreatedTitle: 'Nová objednávka %1$s za %2$s', ownerWithdrawnTitle: 'Odstoupení %s', mailTestSubject: 'Zkouška', mailTestText: 'Funguje.', free: 'zdarma', total: 'Celkem', vatRow: 'DPH %s %' },
	...changes,
} );

const environment = async ( { catalog = catalogOf(), migrated = true, extra = {} } = {} ) => {
	const { d1, database } = await createD1();
	if ( !migrated ) { // web nasazený dřív, než proběhla migrace 0017
		for ( const { name } of database.prepare( "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'shop\\_%' ESCAPE '\\'" ).all() ) {
			database.exec( 'DROP TABLE ' + name );
		}
	}
	const state = { catalog };
	return {
		state,
		database,
		env: {
			DB: d1,
			WORDPRESS_PUBLIC_KEY: PUBLIC_KEY,
			CANONICAL_ORIGINS: SITE,
			ASSETS: { fetch: async ( url ) => new URL( url ).pathname === '/' + CATALOG_FILE && state.catalog ? new Response( JSON.stringify( state.catalog ) ) : new Response( 'nic', { status: 404 } ) },
			...extra,
		},
	};
};

const mailbox = ( answer = () => Response.json( { id: 'x' } ) ) => {
	const sent = [];
	return { sent, fetch: async ( url, init ) => {
		sent.push( { url, headers: init.headers, body: JSON.parse( init.body ) } );
		return answer( url, init );
	} };
};

const customer = ( changes = {} ) => ( { name: 'Jana Nováková', email: 'jana@example.com', phone: '+420 777 123 456', street: 'Krátká 5', city: 'Brno', postcode: '602 00', country: 'CZ', ...changes } );

const orderBody = ( changes = {} ) => ( { action: 'create', key: crypto.randomUUID(), items: [ { id: 10, quantity: 2 }, { id: 11, quantity: 1 } ], delivery: 'd1', payment: TRANSFER, customer: customer(), note: '', terms: true, total: 24900 * 2 + 30000 + 9900, ...changes } );

const call = async ( env, body, { origin = SITE, host = SITE, ip = '203.0.113.7', time = TIME, contentType = 'application/json', method = 'POST', fetch = async () => { throw new Error( 'síť v testu nejde' ); } } = {} ) => {
	const headers = { 'Content-Type': contentType, 'CF-Connecting-IP': ip, ...origin === null ? {} : { Origin: origin } };
	const response = await handleOrdersRequest( { request: new Request( host + '/api/orders', { method, headers, ...method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify( body ) } : {} } ), env }, { time, fetch } );
	return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json() };
};

const admin = async ( env, body, { time = TIME, claims = {}, fetch, token = null } = {} ) => {
	const response = await handleAdminRequest( { request: new Request( PAGES_DEV + '/api/dashboard/orders', { method: 'POST', headers: { Authorization: 'Bearer ' + ( token ?? await wordpressToken( { iat: time, exp: time + 300, ...claims } ) ), 'Content-Type': 'application/json' }, body: JSON.stringify( body ) } ), env }, { time, fetch } );
	return { status: response.status, data: await response.json() };
};

const saveSettings = ( env, settings = {} ) => admin( env, { action: 'settings', settings: { provider: 'resend', sender: 'obchod@example.cz', senderName: 'Obchod', replyTo: 'info@example.cz', ownerEmail: 'majitel@example.cz', ownerNotify: false, retentionMonths: 0, adminUrl: WORDPRESS + '/wp-admin/edit.php?post_type=product&page=ddt-objednavky', ...settings } } );

test( 'výpočet: ceny jen z katalogu, doprava zdarma, příplatek, DPH shora podle sazeb', () => {
	const catalog = catalogOf();
	const quote = quoteOrder( catalog, { items: [ { id: 10, quantity: 2, price: 1 }, { id: 11, quantity: 1 }, { id: 10, quantity: 1 } ], delivery: 'd1', payment: 'COD' } );
	assert.equal( quote.itemsTotal, 3 * 24900 + 30000 );
	assert.equal( quote.deliveryPrice, 0, 'zdarma od 1000 Kč' );
	assert.equal( quote.paymentPrice, 3900 );
	assert.equal( quote.total, 3 * 24900 + 30000 + 3900 );
	assert.deepEqual( quote.vat, [ { rate: 21, base: 64959, vat: 13641, total: 78600 }, { rate: 12, base: 26786, vat: 3214, total: 30000 } ] );
	assert.equal( quoteOrder( catalog, { items: [ { id: 10, quantity: 4 } ], delivery: 'd1', payment: TRANSFER } ).deliveryPrice, 9900, 'těsně pod hranicí se doprava platí' );
	assert.deepEqual( quoteOrder( catalogOf( { vat: false } ), { items: [ { id: 10, quantity: 1 } ], delivery: 'd2', payment: 'Cash' } ).vat, [], 'neplátce nemá rozpis DPH' );
	assert.deepEqual( vatSummary( [ { rate: 0, total: 100 }, { rate: null, total: 50 } ] ), [ { rate: 0, base: 100, vat: 0, total: 100 } ] );
	for ( const [ request, code ] of [
		[ { items: [], delivery: 'd1', payment: TRANSFER }, ERRORS.EMPTY_CART ],
		[ { items: [ { id: 10, quantity: 0 } ], delivery: 'd1', payment: TRANSFER }, ERRORS.INVALID_REQUEST ],
		[ { items: [ { id: 10, quantity: 1.5 } ], delivery: 'd1', payment: TRANSFER }, ERRORS.INVALID_REQUEST ],
		[ { items: [ { id: 10, quantity: 60 }, { id: 10, quantity: 60 } ], delivery: 'd1', payment: TRANSFER }, ERRORS.INVALID_REQUEST ],
		[ { items: [ { id: 12, quantity: 1 }, { id: 99, quantity: 1 } ], delivery: 'd1', payment: TRANSFER }, ERRORS.UNAVAILABLE ],
		[ { items: [ { id: 10, quantity: 1 } ], delivery: 'd9', payment: TRANSFER }, ERRORS.INVALID_DELIVERY ],
		[ { items: [ { id: 10, quantity: 1 } ], delivery: 'd3', payment: 'COD' }, ERRORS.INVALID_PAYMENT ],
		[ { items: [ { id: 10, quantity: 1 } ], delivery: 'd1', payment: 'PayPal' }, ERRORS.INVALID_PAYMENT ],
	] ) {
		assert.throws( () => quoteOrder( catalog, request ), ( error ) => error.code === code, code );
	}
} );

test( 'objednávka: uložení, číslo, odkaz, QR platba, opakované odeslání a zobrazení', async () => {
	const { env, database } = await environment();
	const body = orderBody( { note: ' Prosím  zabalit \u0007 jako dárek\n\n\n\nděkuji ', customer: customer( { billing: { name: 'Firma s.r.o.', companyId: '12345678', vatId: 'cz12345678', street: 'Dlouhá 1', city: 'Praha', postcode: '11000', country: 'CZ' } } ) } );
	const created = await call( env, body );
	assert.equal( created.status, 201, JSON.stringify( created.data ) );
	assert.equal( created.headers.get( 'Cache-Control' ), 'no-store' );
	assert.equal( created.data.number, '20260001' );
	assert.match( created.data.token, /^[A-Za-z0-9_-]{32}$/ );
	assert.equal( created.data.order.status, 'waiting' );
	assert.equal( created.data.order.total, 89700 );
	assert.equal( created.data.order.dueAt, TIME + 7 * DAY );
	assert.equal( created.data.order.note, 'Prosím  zabalit   jako dárek\n\nděkuji' );
	assert.equal( created.data.order.customer.billing.vatId, 'CZ12345678' );
	assert.equal( created.data.order.termsUrl, SITE + '/obchodni-podminky/' );
	assert.deepEqual( created.data.bank, { account: '19-2000145399/0800', iban: 'CZ6508000000192000145399', bic: 'GIBACZPX', owner: 'Obchod Příklad', symbol: '20260001', amount: 89700, code: 'SPD*1.0*ACC:CZ6508000000192000145399+GIBACZPX*AM:897.00*CC:CZK*X-VS:20260001*MSG:OBJEDNAVKA C. 20260001' } );

	const again = await call( env, body );
	assert.equal( again.status, 200 );
	assert.equal( again.data.token, created.data.token );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM shop_orders' ).get().count, 1 );
	assert.equal( ( await call( env, orderBody() ) ).data.number, '20260002' );

	const shown = await call( env, { action: 'status', token: created.data.token } );
	assert.equal( shown.status, 200 );
	assert.deepEqual( shown.data.order, created.data.order );
	assert.equal( shown.data.order.items[ 0 ].name, 'Hrnek <modrý> & bílý' );
	for ( const token of [ 'x', 'A'.repeat( 32 ), null, 5 ] ) {
		assert.equal( ( await call( env, { action: 'status', token } ) ).data.error, ERRORS.ORDER_NOT_FOUND );
	}
	assert.equal( database.prepare( "SELECT COUNT(*) AS count FROM shop_order_attempts WHERE ip_key LIKE '%203.0.113%'" ).get().count, 0, 'IP adresa se neukládá' );
	assert.equal( ( await ordersRoute( { request: new Request( SITE + '/api/orders' ), env } ) ).status, 405 );
} );

test( 'dvě stejná odeslání naráz založí jednu objednávku, obsazené číslo se přeskočí', async () => {
	const { env, database } = await environment();
	const body = orderBody();
	const results = await Promise.all( [ call( env, body ), call( env, body ) ] );
	assert.equal( results[ 0 ].data.token, results[ 1 ].data.token );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM shop_orders' ).get().count, 1 );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM shop_order_items' ).get().count, 2 );
	const taken = Number( database.prepare( "SELECT value FROM shop_order_series WHERE series = '2026'" ).get().value ) + 1;
	database.prepare( 'UPDATE shop_orders SET number = ?' ).run( '2026' + String( taken ).padStart( 4, '0' ) );
	assert.equal( ( await call( env, orderBody() ) ).data.number, '2026' + String( taken + 1 ).padStart( 4, '0' ) );
} );

test( 'číselná řada: rok a měsíc v časovém pásmu webu, neplatný formát = výchozí', () => {
	const newYear = Date.UTC( 2026, 11, 31, 23, 30 ) / 1000; // v Praze už 1. 1. 2027
	assert.deepEqual( numberSeries( '{YYYY}{NNNN}', newYear, 'Europe/Prague' ), { series: '2027', length: 4 } );
	assert.deepEqual( numberSeries( '7{YY}{MM}{NNN}', newYear, 'UTC' ), { series: '72612', length: 3 } );
	assert.deepEqual( numberSeries( 'OBJ-{NNNN}', newYear, 'Neznámé/Pásmo' ), { series: '2026', length: 4 } );
} );

test( 'odmítnuté objednávky: jiná cena, zboží mimo prodej, údaje, souhlas, robot, cizí web', async () => {
	const { env, state, database } = await environment();
	const refused = async ( changes, code, status, options ) => {
		const result = await call( env, orderBody( changes ), options );
		assert.equal( result.data.error, code, JSON.stringify( result.data ) );
		assert.equal( result.status, status );
		return result.data;
	};
	assert.equal( ( await refused( { total: 100 }, ERRORS.PRICE_CHANGED, 409 ) ).total, 89700 );
	assert.deepEqual( ( await refused( { items: [ { id: 12, quantity: 1 } ] }, ERRORS.UNAVAILABLE, 409 ) ).products, [ 12 ] );
	assert.deepEqual( ( await refused( { customer: customer( { email: 'jana@', postcode: '1', street: '', phone: 'zavolejte' } ) }, ERRORS.INVALID_CUSTOMER, 400 ) ).fields, [ 'email', 'phone', 'street', 'postcode' ] );
	assert.deepEqual( ( await refused( { customer: customer( { country: 'DE', postcode: '10115' } ) }, ERRORS.INVALID_CUSTOMER, 400 ) ).fields, [ 'country' ] );
	assert.deepEqual( ( await refused( { delivery: 'd3', total: 84800, customer: customer( { country: 'SK' } ) }, ERRORS.INVALID_CUSTOMER, 400 ) ).fields, [ 'country' ], 'doprava jen do Česka' );
	assert.deepEqual( ( await refused( { customer: customer( { billing: {} } ) }, ERRORS.INVALID_CUSTOMER, 400 ) ).fields, [ 'billing.name', 'billing.street', 'billing.city', 'billing.postcode', 'billing.country' ] );
	await refused( { terms: false }, ERRORS.TERMS_REQUIRED, 400 );
	await refused( { website: 'http://spam.example' }, ERRORS.INVALID_REQUEST, 400 );
	await refused( { key: 'abc' }, ERRORS.INVALID_REQUEST, 400 );
	await refused( {}, ERRORS.FORBIDDEN_ORIGIN, 403, { origin: 'https://jiny.example' } );
	await refused( {}, ERRORS.FORBIDDEN_ORIGIN, 403, { origin: null } );
	await refused( {}, ERRORS.WRONG_HOST, 403, { host: PAGES_DEV, origin: PAGES_DEV } );
	assert.equal( ( await call( env, orderBody(), { contentType: 'text/plain' } ) ).status, 415 );
	assert.equal( ( await call( env, '{' ) ).data.error, ERRORS.INVALID_REQUEST );
	assert.equal( ( await call( env, JSON.stringify( orderBody( { note: 'x'.repeat( 40000 ) } ) ) ) ).status, 413 );
	assert.equal( ( await call( env, { action: 'jina' } ) ).data.error, ERRORS.INVALID_REQUEST );
	for ( const action of [ 'constructor', 'toString', 'hasOwnProperty', '__proto__', [ 'valueOf' ] ] ) { // [2026-12-26] vlastnosti, které má každý objekt, nejsou akce
		const result = await call( env, { action } );
		assert.deepEqual( [ result.status, result.data?.error ], [ 400, ERRORS.INVALID_REQUEST ], String( action ) );
	}
	state.catalog = catalogOf( { phoneRequired: true } );
	assert.deepEqual( ( await refused( { customer: customer( { phone: '' } ) }, ERRORS.INVALID_CUSTOMER, 400 ) ).fields, [ 'phone' ] );
	state.catalog = null;
	await refused( {}, ERRORS.SHOP_CLOSED, 503 );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM shop_orders' ).get().count, 0 );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM shop_order_attempts' ).get().count, 0, 'odmítnuté objednávky limit neubírají' );
	const preflight = await call( env, null, { method: 'OPTIONS' } );
	assert.equal( preflight.headers.get( 'Access-Control-Allow-Origin' ), SITE );
	assert.equal( ( await call( env, null, { method: 'OPTIONS', origin: 'https://jiny.example' } ) ).headers.get( 'Access-Control-Allow-Origin' ), null );
} );

test( 'vypnutý prodej: nová objednávka ne, dřívější jde zobrazit i od ní odstoupit', async () => {
	const { env, state } = await environment();
	const { data } = await call( env, orderBody() );
	state.catalog = catalogOf( { open: false } );
	const refused = await call( env, orderBody() );
	assert.equal( refused.status, 503 );
	assert.equal( refused.data.error, ERRORS.SHOP_CLOSED );
	assert.equal( ( await call( env, { action: 'status', token: data.token } ) ).data.order.canWithdraw, true );
	assert.equal( ( await call( env, { action: 'withdraw', token: data.token, name: 'Jana Nováková', email: 'jana@example.com' } ) ).status, 200 );
} );

test( 'osobní odběr nechce adresu, dobírka nemá údaje pro převod', async () => {
	const { env } = await environment();
	const pickup = await call( env, orderBody( { items: [ { id: 11, quantity: 1 } ], delivery: 'd2', payment: 'Cash', total: 30000, customer: { name: 'Petr Malý', email: 'petr@example.com', street: 'Neposílat 1' } } ) );
	assert.equal( pickup.status, 201, JSON.stringify( pickup.data ) );
	assert.equal( pickup.data.bank, null );
	assert.equal( pickup.data.order.status, 'new' );
	assert.equal( pickup.data.order.dueAt, null );
	assert.equal( pickup.data.order.customer.street, '' );
	const cod = await call( env, orderBody( { payment: 'COD', total: 89700 + 3900 } ) );
	assert.equal( cod.data.bank, null );
	assert.equal( cod.data.order.payment.price, 3900 );
} );

test( 'omezení počtu objednávek z jedné adresy', async () => {
	const { env } = await environment();
	for ( let index = 0; index < 5; index++ ) {
		assert.equal( ( await call( env, orderBody(), { time: TIME + index } ) ).status, 201 );
	}
	const refused = await call( env, orderBody(), { time: TIME + 10 } );
	assert.equal( refused.status, 429 );
	assert.equal( refused.data.error, ERRORS.TOO_MANY_ORDERS );
	assert.ok( Number( refused.headers.get( 'Retry-After' ) ) > 0 );
	assert.equal( ( await call( env, orderBody(), { time: TIME + 10, ip: '203.0.113.8' } ) ).status, 201 );
	assert.equal( ( await call( env, orderBody(), { time: TIME + 700 } ) ).status, 201, 'po deseti minutách zase' );
} );

test( 'kód pro platbu: SPAYD v korunách, SEPA v eurech, jiná měna nic', () => {
	const bank = { iban: 'CZ6508000000192000145399', bic: '', owner: 'Květinářství Růže*' };
	const payment = { amount: 12345, currency: 'CZK', symbol: '1', message: 'Žluťoučký*kůň 100%' };
	assert.equal( paymentCode( bank, payment ), 'SPD*1.0*ACC:CZ6508000000192000145399*AM:123.45*CC:CZK*X-VS:1*MSG:ZLUTOUCKY KUN 100' );
	assert.equal( paymentCode( bank, { ...payment, currency: 'EUR' } ), 'BCD\n002\n1\nSCT\n\nKvetinarstvi Ruze\nCZ6508000000192000145399\nEUR123.45\n\n\nZlutoucky kun 100' );
	assert.equal( paymentCode( bank, { ...payment, currency: 'PLN' } ), '' );
	assert.equal( paymentCode( { iban: '' }, payment ), '' );
} );

test( 'e-maily: potvrzení zákazníkovi, oznámení vlastníkovi bez osobních údajů, chyba objednávku nezruší', async () => {
	const { env, database } = await environment( { extra: { SHOP_EMAIL_API_KEY: ' klic ' } } );
	assert.equal( ( await saveSettings( env ) ).status, 200 );
	const box = mailbox();
	const created = await call( env, orderBody( { note: 'Volejte <po> 17' } ), { fetch: box.fetch } );
	assert.equal( created.status, 201 );
	assert.equal( box.sent.length, 2 );
	const [ confirmation, owner ] = box.sent;
	assert.equal( confirmation.url, RESEND_API );
	assert.equal( confirmation.headers.Authorization, 'Bearer klic' );
	assert.deepEqual( confirmation.body.to, [ 'jana@example.com' ] );
	assert.equal( confirmation.body.from, 'Obchod <obchod@example.cz>' );
	assert.equal( confirmation.body.reply_to, 'info@example.cz' );
	assert.equal( confirmation.body.subject, 'Objednávka 20260001' );
	for ( const expected of [ '2 × Hrnek <modrý> & bílý (HR-1)', 'CZ65 0800 0000 1920 0014 5399', 'Krátká 5', '602 00 Brno', 'Česko', 'Volejte <po> 17', SITE + '/objednavka/#' + created.data.token, SITE + '/obchodni-podminky/', 'Poznámka na konec.', 'DPH 21 %' ] ) {
		assert.ok( confirmation.body.text.replaceAll( '\u00a0', ' ' ).includes( expected ), expected );
	}
	assert.ok( confirmation.body.html.includes( 'Hrnek &lt;modrý&gt; &amp; bílý' ) );
	assert.ok( !confirmation.body.html.includes( '<po>' ) );
	assert.deepEqual( owner.body.to, [ 'majitel@example.cz' ] );
	assert.equal( owner.body.subject.replaceAll( '\u00a0', ' ' ), 'Nová objednávka 20260001 za 897 Kč' );
	for ( const secret of [ 'jana@example.com', 'Nováková', 'Krátká', created.data.token ] ) {
		assert.ok( !JSON.stringify( owner.body ).includes( secret ), secret );
	}
	assert.notEqual( confirmation.headers[ 'Idempotency-Key' ], owner.headers[ 'Idempotency-Key' ] );

	const broken = mailbox( () => Response.json( { message: 'Domain not verified for jana@example.com' }, { status: 403 } ) );
	assert.equal( ( await call( env, orderBody(), { fetch: broken.fetch } ) ).status, 201 );
	const failures = database.prepare( "SELECT detail FROM shop_order_events WHERE type = 'email-failed' ORDER BY id" ).all();
	assert.equal( failures.length, 2 );
	assert.equal( failures[ 0 ].detail, 'created: Resend odpověděl 403: Domain not verified for …' );
	assert.equal( ( await call( env, orderBody(), { fetch: async () => { throw new Error( 'spadlo' ); } } ) ).status, 201 );
} );

test( 'stránka objednávky slibuje odkaz v e-mailu, jen když e-mail odešel nebo může odejít', async () => {
	const place = async ( env, fetch ) => ( await call( env, orderBody(), { fetch } ) ).data.token;
	const mailed = async ( env, token, time = TIME ) => ( await call( env, { action: 'status', token }, { time } ) ).data.mailed;

	const { env: without } = await environment();
	assert.equal( await mailed( without, await place( without ) ), false, 'nastavení e-mailů na Cloudflare není' );

	const { env, database } = await environment( { extra: { SHOP_EMAIL_API_KEY: 'tajne' } } );
	await saveSettings( env );
	const sent = await place( env, mailbox().fetch );
	assert.equal( await mailed( env, sent ), true, 'potvrzení odešlo' );
	const failed = await place( env, mailbox( () => Response.json( { message: 'ne' }, { status: 403 } ) ).fetch );
	assert.equal( await mailed( env, failed ), false, 'potvrzení neodešlo' );
	database.exec( "DELETE FROM shop_order_events WHERE type IN ( 'email', 'email-failed' )" );
	assert.equal( await mailed( env, sent, TIME + 5 ), true, 'čerstvá objednávka: e-mail se teprve posílá' );
	assert.equal( await mailed( env, sent, TIME + DAY ), false, 'výsledek se v historii neobjevil' );
	assert.equal( await mailed( { ...env, SHOP_EMAIL_API_KEY: undefined }, sent, TIME + 5 ), false, 'chybí klíč služby' );
} );

test( 'e-mailové služby: tvar požadavku, chybějící klíč, odsazené jméno', () => {
	const settings = { provider: 'brevo', sender: 'obchod@example.cz', senderName: 'Obchod "U <Růže>"', replyTo: '', account: ACCOUNT };
	const message = { to: 'a@example.com', subject: 'Ahoj\nBcc: x', text: 't', html: '<p>t</p>', key: 'k' };
	const brevo = emailRequest( settings, message, 'tajny' );
	assert.equal( brevo.url, BREVO_API );
	assert.equal( brevo.init.headers[ 'api-key' ], 'tajny' );
	assert.deepEqual( JSON.parse( brevo.init.body ), { sender: { email: 'obchod@example.cz', name: 'Obchod  U  Růže' }, to: [ { email: 'a@example.com' } ], subject: 'Ahoj Bcc: x', textContent: 't', htmlContent: '<p>t</p>' } );
	const cloudflare = emailRequest( { ...settings, provider: 'cloudflare', replyTo: 'info@example.cz' }, message, 'tajny' );
	assert.ok( cloudflare.url.includes( '/accounts/' + ACCOUNT + '/email/sending/send' ) );
	assert.equal( JSON.parse( cloudflare.init.body ).reply_to, 'info@example.cz' );
	assert.equal( withoutAddresses( 'nejde <a.b@x.cz>, c@y.cz.' ), 'nejde <…>, …' );
	const rendered = renderEmail( 'P & S', [ { heading: 'Nadpis' }, { text: 'a\nb' }, { note: '' }, { rows: [ [ 'x', '1' ] ] } ], 'cs-CZ' );
	assert.equal( rendered.text, 'NADPIS\n\na\nb\n\nx: 1\n' );
	assert.ok( rendered.html.includes( '<title>P &amp; S</title>' ) && rendered.html.includes( 'a<br>b' ) );
} );

test( 'odstoupení od smlouvy: potvrzení s obsahem a časem, jen jednou, jen v době', async () => {
	const { env } = await environment( { extra: { SHOP_EMAIL_API_KEY: 'klic' } } );
	await saveSettings( env );
	const { data } = await call( env, orderBody(), { fetch: mailbox().fetch } );
	assert.equal( data.order.canWithdraw, true );
	assert.deepEqual( ( await call( env, { action: 'withdraw', token: data.token, name: 'J', email: 'x' } ) ).data.fields, [ 'name', 'email' ] );
	const box = mailbox();
	const withdrawn = await call( env, { action: 'withdraw', token: data.token, name: 'Jana Nováková', email: 'jina@example.com', scope: 'jen hrnky' }, { time: TIME + 60, fetch: box.fetch } );
	assert.equal( withdrawn.status, 200 );
	assert.deepEqual( withdrawn.data.order.withdrawal, { at: TIME + 60, name: 'Jana Nováková', email: 'jina@example.com', scope: 'jen hrnky' } );
	assert.equal( withdrawn.data.order.canWithdraw, false );
	assert.deepEqual( box.sent[ 0 ].body.to, [ 'jina@example.com' ] );
	for ( const expected of [ 'jen hrnky', '23. prosince 2026', '13:01:00', '20260001', 'Zboží pošlete zpět' ] ) {
		assert.ok( box.sent[ 0 ].body.text.replaceAll( '\u00a0', ' ' ).includes( expected ), expected );
	}
	assert.equal( box.sent[ 1 ].body.subject, 'Odstoupení 20260001' );
	assert.equal( ( await call( env, { action: 'withdraw', token: data.token, name: 'Jana Nováková', email: 'jina@example.com' } ) ).data.error, ERRORS.WITHDRAWAL_CLOSED );

	const second = ( await call( env, orderBody(), { fetch: mailbox().fetch } ) ).data;
	const { order } = ( await admin( env, { action: 'detail', id: 2 } ) ).data;
	await admin( env, { action: 'update', id: 2, updatedAt: order.updatedAt, set: { state: 'shipped' } }, { time: TIME + DAY } );
	const shown = ( await call( env, { action: 'status', token: second.token }, { time: TIME + 2 * DAY } ) ).data.order;
	assert.equal( shown.withdrawUntil, TIME + DAY + 30 * DAY );
	assert.equal( ( await call( env, { action: 'withdraw', token: second.token, name: 'Jana Nováková', email: 'jana@example.com' }, { time: TIME + 32 * DAY } ) ).data.error, ERRORS.WITHDRAWAL_CLOSED );
} );

test( 'WordPress: token, výpis s filtry a hledáním, stránkování', async () => {
	const { env } = await environment();
	for ( let index = 0; index < 4; index++ ) {
		await call( env, orderBody( index === 3 ? { payment: 'COD', total: 93600, customer: customer( { name: 'Karel 100%', email: 'karel@example.com' } ) } : {} ), { ip: '198.51.100.' + index, time: TIME + index } );
	}
	for ( const [ token, status ] of [ [ 'a.b.c', 401 ], [ await wordpressToken( { scope: 'jiny' } ), 401 ], [ await wordpressToken( { aud: SITE } ), 401 ], [ await wordpressToken( { iat: TIME - 900, exp: TIME - 600 } ), 401 ] ] ) {
		assert.equal( ( await admin( env, { action: 'overview' }, { token } ) ).status, status );
	}
	assert.equal( ( await adminRoute( { request: new Request( PAGES_DEV + '/api/dashboard/orders', { method: 'POST' } ), env } ) ).status, 401 );
	const { data } = await admin( env, { action: 'overview' } );
	assert.deepEqual( data.orders.map( ( order ) => order.number ), [ '20260004', '20260003', '20260002', '20260001' ] );
	assert.deepEqual( data.counts, { open: 4, waiting: 3, todo: 1, handed: 0, trouble: 0, sent: 0, withdrawn: 0, done: 0, cancelled: 0, all: 4 } );
	assert.equal( data.orders[ 0 ].pieces, 3 );
	assert.ok( !JSON.stringify( data ).includes( 'token' ) );
	assert.deepEqual( ( await admin( env, { action: 'overview', filter: 'todo' } ) ).data.orders.map( ( order ) => order.name ), [ 'Karel 100%' ] );
	assert.equal( ( await admin( env, { action: 'overview', search: '0%' } ) ).data.orders.length, 1, '% se hledá doslova' );
	assert.equal( ( await admin( env, { action: 'overview', search: 'JANA@' } ) ).data.orders.length, 3 );
	assert.deepEqual( ( await admin( env, { action: 'overview', search: 'jana', before: 3 } ) ).data.orders.map( ( order ) => order.id ), [ 2, 1 ] );
	assert.equal( ( await admin( env, { action: 'smazat-vse' } ) ).status, 400 );
} );

test( 'WordPress: změna stavu se zprávou, souběh, znovu poslat, smazání údajů a objednávky', async () => {
	const { env, database, state } = await environment( { extra: { SHOP_EMAIL_API_KEY: 'klic' } } );
	await saveSettings( env, { ownerEmail: '' } );
	const { token } = ( await call( env, orderBody(), { fetch: mailbox().fetch } ) ).data;
	let { order } = ( await admin( env, { action: 'detail', id: 1 } ) ).data;
	assert.equal( order.token, token );
	const box = mailbox();
	const paid = await admin( env, { action: 'update', id: 1, updatedAt: order.updatedAt, set: { paid: true, adminNote: 'tajné' }, notify: true }, { time: TIME + 10, fetch: box.fetch } );
	assert.equal( paid.data.order.status, 'paid' );
	assert.deepEqual( paid.data.mail, { ok: true, error: null } );
	assert.equal( box.sent[ 0 ].body.subject, 'Objednávka 20260001: zaplacená' );
	assert.ok( !JSON.stringify( box.sent ).includes( 'tajné' ) );
	const stale = await admin( env, { action: 'update', id: 1, updatedAt: order.updatedAt, set: { state: 'cancelled' } } );
	assert.equal( stale.status, 409 );
	assert.equal( stale.data.error, 'order-changed' );
	order = paid.data.order;
	const shipped = await admin( env, { action: 'update', id: 1, updatedAt: order.updatedAt, set: { state: 'shipped', tracking: 'https://zasilka.example/1' }, notify: true, message: 'Dorazí zítra.' }, { time: TIME + 20, fetch: box.fetch } );
	assert.equal( shipped.data.order.shippedAt, TIME + 20 );
	assert.ok( box.sent[ 1 ].body.html.includes( 'href="https://zasilka.example/1"' ) && box.sent[ 1 ].body.text.includes( 'Dorazí zítra.' ) );
	assert.deepEqual( shipped.data.events.map( ( event ) => event.type ), [ 'created', 'email', 'paid', 'note', 'email', 'state', 'tracking', 'email' ] );
	const publicOrder = ( await call( env, { action: 'status', token } ) ).data;
	assert.ok( !JSON.stringify( publicOrder ).includes( 'tajné' ), 'interní poznámku zákazník nevidí' );
	assert.equal( publicOrder.bank, null );
	assert.equal( ( await admin( env, { action: 'resend', id: 1 }, { fetch: box.fetch } ) ).data.mail.ok, true );
	assert.equal( box.sent[ 2 ].body.subject, 'Objednávka 20260001' );

	assert.equal( ( await admin( env, { action: 'anonymize', id: 1 } ) ).status, 409 );
	assert.equal( ( await admin( env, { action: 'delete', id: 1 } ) ).status, 409 );
	order = shipped.data.order;
	const cancelled = ( await admin( env, { action: 'update', id: 1, updatedAt: order.updatedAt, set: { state: 'cancelled' } }, { time: TIME + 30 } ) ).data.order;
	assert.equal( cancelled.status, 'cancelled' );
	const anonymous = ( await admin( env, { action: 'anonymize', id: 1 }, { time: TIME + 40 } ) ).data;
	assert.equal( anonymous.order.customer, null );
	assert.equal( anonymous.order.total, 89700 );
	const row = JSON.stringify( database.prepare( 'SELECT * FROM shop_orders' ).get() );
	for ( const secret of [ 'jana', 'Nov', 'Krátká', 'tajné', 'zasilka' ] ) {
		assert.ok( !row.includes( secret ), secret );
	}
	assert.equal( ( await admin( env, { action: 'resend', id: 1 } ) ).status, 400 );
	state.catalog = null; // vypnutý prodej: objednávky ve WordPressu zůstávají vidět
	assert.equal( ( await admin( env, { action: 'detail', id: 1 } ) ).status, 200 );
	assert.equal( ( await admin( env, { action: 'delete', id: 1 } ) ).data.deleted, true );
	assert.equal( database.prepare( 'SELECT ( SELECT COUNT(*) FROM shop_orders ) + ( SELECT COUNT(*) FROM shop_order_items ) + ( SELECT COUNT(*) FROM shop_order_events ) AS count' ).get().count, 0 );
} );

test( 'WordPress: nastavení e-mailů, stav, zkušební e-mail, doba uložení osobních údajů', async () => {
	const { env, database } = await environment( { extra: { SHOP_EMAIL_API_KEY: 'tajny-klic' } } );
	const empty = ( await admin( env, { action: 'status' } ) ).data;
	assert.equal( empty.updatedAt, null );
	assert.equal( empty.settings.provider, 'none' );
	assert.deepEqual( empty.keys, { cloudflare: { variable: 'EMAIL_SENDING_API_TOKEN', present: false }, resend: { variable: 'SHOP_EMAIL_API_KEY', present: true }, brevo: { variable: 'SHOP_EMAIL_API_KEY', present: true } } );
	assert.deepEqual( empty.catalog, { products: 3, currency: 'CZK', revision: 'r1' } );
	for ( const wrong of [ { sender: 'x' }, { sender: '' }, { ownerEmail: 'a@b' }, { adminUrl: 'javascript:alert(1)' } ] ) {
		assert.equal( ( await saveSettings( env, wrong ) ).status, 400, JSON.stringify( wrong ) );
	}
	const saved = ( await saveSettings( env, { retentionMonths: 1 } ) ).data;
	assert.equal( saved.settings.account, ACCOUNT, 'ID účtu bere z tokenu WordPressu' );
	assert.equal( saved.updatedAt, TIME );
	assert.ok( !JSON.stringify( saved ).includes( 'tajny-klic' ) );
	const box = mailbox();
	assert.deepEqual( ( await admin( env, { action: 'test-email', to: 'ja@example.com' }, { fetch: box.fetch } ) ).data.mail, { ok: true, error: null } );
	assert.equal( box.sent[ 0 ].body.subject, 'Zkouška' );
	assert.equal( ( await admin( env, { action: 'test-email', to: 'nic' } ) ).status, 400 );

	await call( env, orderBody(), { fetch: box.fetch } );
	await call( env, orderBody(), { fetch: box.fetch } );
	const { order } = ( await admin( env, { action: 'detail', id: 1 } ) ).data;
	await admin( env, { action: 'update', id: 1, updatedAt: order.updatedAt, set: { state: 'done' } } );
	await admin( env, { action: 'overview' }, { time: TIME + 29 * DAY } );
	assert.equal( database.prepare( 'SELECT COUNT(*) AS count FROM shop_orders WHERE anonymized_at IS NOT NULL' ).get().count, 0 );
	await admin( env, { action: 'overview' }, { time: TIME + 32 * DAY } );
	assert.deepEqual( database.prepare( 'SELECT id FROM shop_orders WHERE anonymized_at IS NOT NULL' ).all().map( ( row ) => row.id ), [ 1 ], 'jen vyřízená, nevyřízená údaje potřebuje' );
} );

test( 'oznámení vlastníkovi stejně jako o přijatých souborech (webhook)', async () => {
	const { env, database } = await environment();
	database.prepare( "UPDATE upload_notify SET method = 'webhook', webhook_url = 'https://hooks.example.com/x', site_url = ?" ).run( SITE );
	await saveSettings( env, { provider: 'none', ownerNotify: true } );
	const box = mailbox( () => new Response( 'ok' ) );
	await call( env, orderBody(), { fetch: box.fetch } );
	assert.equal( box.sent.length, 1 );
	assert.equal( box.sent[ 0 ].url, 'https://hooks.example.com/x' );
	assert.equal( box.sent[ 0 ].body.event, 'ddt.shop.created' );
	assert.ok( box.sent[ 0 ].body.text.includes( '20260001' ) && !box.sent[ 0 ].body.text.includes( 'Nováková' ) );
} );

test( 'bez migrace 0017 a bez vazby DB srozumitelná chyba', async () => {
	const { env } = await environment( { migrated: false } );
	const missing = await call( env, orderBody() );
	assert.equal( missing.status, 503 );
	assert.equal( missing.data.error, ERRORS.NOT_MIGRATED );
	assert.equal( ( await admin( env, { action: 'overview' } ) ).data.error, ERRORS.NOT_MIGRATED );
	assert.equal( ( await call( { ...env, DB: undefined }, orderBody() ) ).data.error, ERRORS.SERVER_MISCONFIGURED );
} );
