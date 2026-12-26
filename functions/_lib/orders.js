/**
* [2026-12-23] Objednávky e-shopu ze statického webu – /api/orders (trasa functions/api/orders.js). Šablona
* domdocument-template: E-shop → Nastavení prodeje, PHP \FUNCTIONS\ESHOP_SALE, moduly js/modules/shop.mjs (tlačítko do
* košíku) a js/modules/shop-checkout.mjs (košík, pokladna, stránka objednávky). Objednávky pro WordPress vydává a mění
* functions/_lib/orders-admin.js.
*
* Jak to funguje:
* 1. Košík je jen v prohlížeči zákazníka (localStorage), server o něm neví.
* 2. Export z WordPressu zapíše do kořene webu CATALOG_FILE: zboží s cenami, dopravu, platby, texty a údaje prodejce.
*    Function ho čte z téhož nasazení (env.ASSETS), takže ceny z prohlížeče nepotřebuje – ten posílá jen ID a počty kusů
*    a částku, kterou zákazník viděl. Když nesouhlasí, objednávka nevznikne a zákazník uvidí novou cenu.
* 3. Objednávka se uloží do D1 (migrace 0017), zákazník dostane tajný odkaz <stránka objednávky>#<token> a e-mail.
*    Token je za znakem #, prohlížeč ho tedy neposílá v adrese ani v hlavičce Referer.
* 4. E-maily (functions/_lib/shop-email.js) a oznámení vlastníkovi odchází až po odpovědi (waitUntil). Jejich chyba
*    objednávku nezruší, jen se zapíše do historie.
* 5. [2026-12-24] S expedicí skladovou službou se objednávka předá sama (shop-fulfilment-run.js – trasa ho předá v options)
*    a prodávat se dá podle zásob služby (shop-fulfilment.js).
*
* POST /api/orders, tělo application/json:
*   { action: 'create', key, items: [ { id, quantity } ], delivery, payment, customer: { … }, note, terms: true, total }
*                              → 201 { version, token, number, order, bank }; stejný key podruhé → 200 se stejnou objednávkou
*   { action: 'status', token }                         → { version, order, bank, mailed } – mailed: potvrzení odešlo nebo může odejít
*   { action: 'withdraw', token, name, email, scope }   → { version, order, bank } – odstoupení od smlouvy
*   [2026-12-24] { action: 'stock', items: [ ID ] }     → { version, stock: { ID: kusů, nejvýš MAX_QUANTITY | null } } –
*                                                        null = počet se nehlídá (jen se zásobami ze skladové služby)
*   [2026-12-24] { action: 'branches', delivery, search } → { version, branches: [ { id, name, street, city, country, url } ],
*                                                        more } – výdejní místa dopravce; vybrané jde do create jako branch
* Chyba: { error, message, … podrobnosti } – kódy ERRORS, texty pro zákazníka jsou v PHP (\FUNCTIONS\ESHOP_SALE\pageTexts()).
*
* Zneužití: jen hlavní adresa webu (CANONICAL_ORIGINS) a její stránky (Origin), nejvýš ATTEMPTS objednávek z jedné IP
* (ukládá se jen HMAC), skryté pole website, limity délek. Odkaz na objednávku má 192 náhodných bitů, hádat ho nejde.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/orders.test.mjs. Popis: functions/README.md, „Objednávky
* e-shopu“.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, shortText } from './dashboard.js';
import { WRONG_HOST, isCanonicalRequest, wrongHostMessage } from './canonical-origin.js';
import { ipKeyOf, trustedOrigins } from './polls.js';
import { EMAIL_PATTERN, METHODS as NOTIFY_METHODS, deliver, readSettings as readNotifySettings } from './upload-notify.js';
import { PROVIDERS, hasKey, renderEmail, sendShopEmail } from './shop-email.js';
import { anonymizeFulfilments, codeOf, findBranch, fulfilmentOf, isActive, isStockCounted, readFulfilment, readStock, searchBranches, stockCondition } from './shop-fulfilment.js';
import { fromBase64Url, randomBase64Url, toBase64Url } from './webauthn.js';

/** @type {String} soubor s katalogem v kořeni webu (\VARS\ESHOP_SALE::CATALOG_FILE) */
export const CATALOG_FILE = 'shop-catalog.json';

/** @type {Number} tvar katalogu (\VARS\ESHOP_SALE::CATALOG_VERSION) */
export const CATALOG_VERSION = 1;

/** @type {Number} tvar odpovědi (\VARS\ESHOP_SALE::RESPONSE_VERSION) – modul jiný odmítne */
export const RESPONSE_VERSION = 1;

/** @type {Object<String, String>} kódy chyb */
export const ERRORS = Object.freeze( {
	...DASHBOARD_ERRORS,
	FORBIDDEN_ORIGIN: 'forbidden-origin', // 403 – stránka z jiného webu
	WRONG_HOST, // 403 – jiná než hlavní adresa webu
	UNSUPPORTED_MEDIA_TYPE: 'unsupported-media-type', // 415
	PAYLOAD_TOO_LARGE: 'payload-too-large', // 413
	INVALID_REQUEST: 'invalid-request', // 400
	SHOP_CLOSED: 'shop-closed', // 503 – nasazený web nemá katalog, nebo je prodej vypnutý (open: false)
	EMPTY_CART: 'empty-cart', // 400
	UNAVAILABLE: 'unavailable', // 409 – zboží už není v prodeji (products: [ ID ])
	INVALID_DELIVERY: 'invalid-delivery', // 409 – doprava není v nabídce nebo do země nevozí
	INVALID_PAYMENT: 'invalid-payment', // 409 – platba není v nabídce nebo k dopravě nepatří
	INVALID_CUSTOMER: 'invalid-customer', // 400 – údaje zákazníka (fields: [ pole ])
	TERMS_REQUIRED: 'terms-required', // 400 – chybí souhlas s obchodními podmínkami
	PRICE_CHANGED: 'price-changed', // 409 – zákazník viděl jinou částku (total)
	OUT_OF_STOCK: 'out-of-stock', // 409 – [2026-12-24] tolik kusů na skladě není (stock: { ID: volné kusy })
	INVALID_BRANCH: 'invalid-branch', // 409 – [2026-12-24] výdejní místo chybí nebo už neexistuje
	TOO_MANY_ORDERS: 'too-many-orders', // 429
	ORDER_NOT_FOUND: 'order-not-found', // 404
	WITHDRAWAL_CLOSED: 'withdrawal-closed', // 409 – odstoupit už nejde
} );

/** @type {Object<String, String>} */
export const ACTIONS = Object.freeze( { CREATE: 'create', STATUS: 'status', WITHDRAW: 'withdraw', STOCK: 'stock', BRANCHES: 'branches' } );

/** @type {Object<String, String>} stavy objednávky v D1 */
export const STATES = Object.freeze( { NEW: 'new', READY: 'ready', SHIPPED: 'shipped', DONE: 'done', CANCELLED: 'cancelled' } );

/** @type {Object<String, String>} způsoby platby (\SCHEMA_ORG\…\PaymentMethod) */
export const PAYMENTS = Object.freeze( { TRANSFER: 'ByBankTransferInAdvance', COD: 'COD', CASH: 'Cash' } );

/** @type {Object<String, String>} */
export const DELIVERY_KINDS = Object.freeze( { ADDRESS: 'address', PICKUP: 'pickup', BRANCH: 'branch' } ); // [2026-12-24] branch = výdejní místo dopravce

/** @type {Object<String, String>} zápisy do historie objednávky */
export const EVENTS = Object.freeze( {
	CREATED: 'created',
	STATE: 'state', // detail = nový stav
	PAID: 'paid',
	UNPAID: 'unpaid',
	EMAIL: 'email', // detail = která zpráva (created, state, withdrawn, owner)
	EMAIL_FAILED: 'email-failed', // detail = která zpráva: důvod
	WITHDRAWN: 'withdrawn',
	NOTE: 'note',
	TRACKING: 'tracking',
	ANONYMIZED: 'anonymized',
	FULFILMENT: 'fulfilment', // [2026-12-24] předání skladové službě, detail = FULFILMENT_STATES (sent, failed, stopped, cancelled)
	FULFILMENT_STATUS: 'fulfilment-status', // [2026-12-24] detail = stav, jak ho hlásí služba
} );

/** @type {Number} bajtů těla požadavku */
export const MAX_BODY_BYTES = 32768;

/** @type {Number} různých produktů v objednávce */
export const MAX_ITEMS = 50;

/** @type {Number} kusů jednoho produktu (\VARS\ESHOP_SALE::MAX_QUANTITY) */
export const MAX_QUANTITY = 99;

/** @type {Array<Object>} nejvíc objednávek z jedné IP adresy za dobu (s) */
export const ATTEMPTS = Object.freeze( [ { seconds: 600, limit: 5 }, { seconds: 86400, limit: 20 } ] );

/** @type {Number} s – za jak dlouho po objednávce musí být v historii výsledek potvrzovacího e-mailu */
const MAIL_WAIT = 120;

/** @type {RegExp} token objednávky – 24 bajtů v base64url */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/** @type {RegExp} klíč odeslání – UUID z prohlížeče */
const KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** @type {RegExp} */
const PHONE_PATTERN = /^\+?[0-9][0-9 ()/.-]{5,28}$/;

/** @type {RegExp} číslo objednávky: číslice a {YYYY}, {YY}, {MM}, na konci pořadí {N…} (\VARS\ESHOP_SALE::NUMBER_FORMAT_PATTERN) */
const NUMBER_FORMAT_PATTERN = /^(?:\d|\{YYYY\}|\{YY\}|\{MM\})*\{(N{3,8})\}$/;

/** @type {String} */
export const DEFAULT_NUMBER_FORMAT = '{YYYY}{NNNN}';

/** @type {Number} kolik čísel zkusit, když je číslo obsazené (změněný formát řady) */
const NUMBER_ATTEMPTS = 25;

/** @type {Number} s */
const DAY = 86400;

/** @type {String} řádek shop_state s náhodným klíčem HMAC pro IP adresy */
const SECRET_NAME = 'ip_secret';

/** @type {String} řádek shop_state s nastavením e-mailů z WordPressu */
export const SETTINGS_NAME = 'settings';

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {Function} */
export const now = () => Math.floor( Date.now() / 1000 );

// -----------------------------------------------------------------------------------------------------------------------------
// Pomocné funkce

/** @returns {HttpError} chyba s podrobnostmi, které jdou do těla odpovědi */
export const detailedError = function ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ details = {}, /** @type {Object} */ headers = {} )
{

	/** @type {HttpError} */
	const error = new HttpError( status, code, message, headers );

	error.details = details;
	return error;
};

/** @returns {HttpError} chyba databáze (bez migrace srozumitelná) */
export const databaseError = function ( /** @type {*} */ error )
{
	if ( error instanceof HttpError ) {
		return error;
	}

	/** @type {String} */
	const message = String( error?.message ?? error );

	return /no such table/i.test( message )
		? new HttpError( 503, ERRORS.NOT_MIGRATED, 'Tabulky objednávek v D1 chybí – migrace 0017_ddt_orders.sql nebo 0018_ddt_shop_fulfilment.sql ještě neproběhla (spustí je workflow při nasazení, functions/README.md „Objednávky e-shopu“).' )
		: new HttpError( 503, ERRORS.DATABASE, shortText( message ) );
};

/** @returns {String} jednořádkový text bez řídicích znaků, zkrácený */
export const lineOf = function ( /** @type {*} */ value, /** @type {Number} */ length )
{
	return typeof value === 'string' ? [ ...value.replace( /[\p{Cc}\p{Cf}]+/gu, ' ' ).replace( /\s+/gu, ' ' ).trim() ].slice( 0, length ).join( '' ).trim() : '';
};

/** @returns {String} víceřádkový text bez ostatních řídicích znaků, zkrácený */
export const textOf = function ( /** @type {*} */ value, /** @type {Number} */ length )
{
	return typeof value === 'string' ? [ ...value.replace( /\r\n?/g, '\n' ).replace( /[^\P{Cc}\n]+/gu, ' ' ).replace( /\n{3,}/g, '\n\n' ).trim() ].slice( 0, length ).join( '' ).trim() : '';
};

/** @returns {*} hodnota z JSON v databázi, neplatná = výchozí */
export const jsonOf = function ( /** @type {*} */ value, /** @type {*} */ fallback )
{
	try {

		/** @type {*} */
		const data = JSON.parse( String( value ) );

		return data !== null && typeof data === 'object' ? data : fallback;
	} catch {
		return fallback;
	}
};

/** @returns {Boolean} */
const isUniqueViolation = ( /** @type {*} */ error, /** @type {String} */ column ) => String( error?.message ?? error ).includes( 'UNIQUE constraint failed: shop_orders.' + column );

// -----------------------------------------------------------------------------------------------------------------------------
// Katalog

/**
* Katalog z právě nasazeného webu.
*
* @returns {Promise<Object>} vyhodí SHOP_CLOSED, když ho web nemá
*/
export const readCatalog = async function ( /** @type {Object} */ env, /** @type {String} */ origin )
{
	if ( typeof env?.ASSETS?.fetch !== 'function' ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Vazba ASSETS (soubory webu) chybí.' );
	}

	/** @type {Response} */
	const response = await env.ASSETS.fetch( new URL( '/' + CATALOG_FILE, origin ).href );

	/** @type {*} */
	const catalog = response.ok ? await response.json().catch( () => null ) : null;

	if ( !catalog || typeof catalog !== 'object' || catalog.version !== CATALOG_VERSION || !catalog.products || !Array.isArray( catalog.deliveries ) || !Array.isArray( catalog.payments ) || !catalog.texts ) {
		throw new HttpError( 503, ERRORS.SHOP_CLOSED, `Nasazený web nemá platný ${ CATALOG_FILE } – e-shop objednávky nepřijímá.` );
	}
	return catalog;
};

/** @returns {String} text z katalogu s doplněnými hodnotami (%s, %1$s…) */
export const catalogText = function ( /** @type {Object} */ catalog, /** @type {String} */ key, /** @type {...(String|Number)} */ ...values )
{

	let index = 0;

	return String( catalog.texts[ key ] ?? key ).replace( /%(?:(\d+)\$)?s/g, ( match, position ) => String( values[ position ? Number( position ) - 1 : index++ ] ?? '' ) );
};

/** @returns {String} částka s měnou */
export const moneyText = function ( /** @type {Object} */ catalog, /** @type {Number} */ amount, /** @type {String} */ currency = catalog.currency )
{
	return new Intl.NumberFormat( catalog.locale, { style: 'currency', currency, trailingZeroDisplay: 'stripIfInteger' } ).format( amount / 100 );
};

/** @returns {Intl.DateTimeFormat} s časovým pásmem webu (neznámé pásmo = UTC) */
const dateFormat = function ( /** @type {String} */ locale, /** @type {String} */ timeZone, /** @type {Object} */ options )
{
	try {
		return new Intl.DateTimeFormat( locale, { ...options, timeZone } );
	} catch {
		return new Intl.DateTimeFormat( locale, { ...options, timeZone: 'UTC' } );
	}
};

/** @returns {String} datum, případně s časem */
export const dateText = function ( /** @type {Object} */ catalog, /** @type {Number} */ time, /** @type {Boolean} */ withTime = false )
{
	return dateFormat( catalog.locale, catalog.timeZone, withTime ? { dateStyle: 'long', timeStyle: 'long' } : { dateStyle: 'long' } ).format( new Date( time * 1000 ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Výpočet objednávky

/** @returns {Object[]} rozpis DPH [ { rate, base, vat, total } ] podle sazeb, prázdný = prodejce není plátce */
export const vatSummary = function ( /** @type {Object[]} */ amounts )
{

	/** @type {Map<Number, Number>} */
	const totals = new Map();

	for ( const { rate, total } of amounts ) {
		if ( typeof rate === 'number' && total > 0 ) {
			totals.set( rate, ( totals.get( rate ) ?? 0 ) + total );
		}
	}
	return [ ...totals ].sort( ( first, second ) => second[ 0 ] - first[ 0 ] ).map( ( [ rate, total ] ) => {

		/** @type {Number} DPH shora – ceny jsou včetně DPH */
		const vat = Math.round( total * rate / ( 100 + rate ) );

		return { rate, base: total - vat, vat, total };
	} );
};

/** @returns {Number} cena dopravy pro hodnotu zboží (doprava zdarma od částky) */
export const deliveryPrice = ( /** @type {Object} */ delivery, /** @type {Number} */ itemsTotal ) => Number.isInteger( delivery.freeFrom ) && itemsTotal >= delivery.freeFrom ? 0 : delivery.price;

/** @returns {String[]} země, kam způsob dopravy vozí */
export const deliveryCountries = ( /** @type {Object} */ catalog, /** @type {Object} */ delivery ) => Array.isArray( delivery.countries ) && delivery.countries.length ? delivery.countries : catalog.countries;

/**
* Spočítá objednávku podle katalogu – z požadavku bere jen ID a počty kusů.
*
* @param {Boolean} counted [2026-12-24] prodej se řídí zásobami skladové služby; jinak platí ruční dostupnost (available)
* @returns {Object} { items, itemsTotal, delivery, payment, deliveryPrice, paymentPrice, total, vat, currency }
*/
export const quoteOrder = function ( /** @type {Object} */ catalog, /** @type {Object} */ request, /** @type {Boolean} */ counted = false )
{
	if ( !Array.isArray( request.items ) || request.items.length === 0 ) {
		throw new HttpError( 400, ERRORS.EMPTY_CART, 'Košík je prázdný.' );
	}
	if ( request.items.length > MAX_ITEMS ) {
		throw new HttpError( 400, ERRORS.INVALID_REQUEST, `Objednávka smí mít nejvýš ${ MAX_ITEMS } různých produktů.` );
	}

	/** @type {Map<Number, Number>} */
	const quantities = new Map();

	for ( const item of request.items ) {
		if ( !Number.isInteger( item?.id ) || item.id < 1 || !Number.isInteger( item.quantity ) || item.quantity < 1 ) {
			throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Položka košíku musí mít id a quantity.' );
		}
		quantities.set( item.id, ( quantities.get( item.id ) ?? 0 ) + item.quantity );
	}

	/** @type {Number[]} */
	const unavailable = [];

	/** @type {Object[]} */
	const items = [];

	for ( const [ id, quantity ] of quantities ) {

		/** @type {Object|undefined} */
		const product = Object.hasOwn( catalog.products, String( id ) ) ? catalog.products[ String( id ) ] : undefined;

		if ( quantity > MAX_QUANTITY ) {
			throw new HttpError( 400, ERRORS.INVALID_REQUEST, `Jednoho produktu jde objednat nejvýš ${ MAX_QUANTITY } kusů.` );
		}
		if ( !product || product.buyable !== true || ( !counted && product.available === false ) || !Number.isInteger( product.price ) || product.price < 1 ) {
			unavailable.push( id );
			continue;
		}
		items.push( {
			product: id,
			sku: String( product.sku ?? '' ),
			name: String( product.name ),
			url: String( product.url ?? '' ),
			quantity,
			price: product.price,
			vatRate: catalog.vat && typeof product.vatRate === 'number' ? product.vatRate : null,
			total: product.price * quantity,
		} );
	}
	if ( unavailable.length ) {
		throw detailedError( 409, ERRORS.UNAVAILABLE, 'Některé zboží už není v prodeji.', { products: unavailable } );
	}

	/** @type {Number} */
	const itemsTotal = items.reduce( ( sum, item ) => sum + item.total, 0 );

	/** @type {Object|undefined} */
	const delivery = catalog.deliveries.find( ( item ) => item.id === request.delivery );

	if ( !delivery ) {
		throw new HttpError( 409, ERRORS.INVALID_DELIVERY, 'Vybraná doprava už není v nabídce.' );
	}

	/** @type {Object|undefined} */
	const payment = catalog.payments.find( ( item ) => item.id === request.payment );

	if ( !payment || !delivery.payments.includes( payment.id ) ) {
		throw new HttpError( 409, ERRORS.INVALID_PAYMENT, 'Vybraná platba není k této dopravě v nabídce.' );
	}

	/** @type {Number} */
	const priceOfDelivery = deliveryPrice( delivery, itemsTotal );

	/** @type {Number|null} */
	const serviceRate = catalog.vat && typeof catalog.deliveryVatRate === 'number' ? catalog.deliveryVatRate : null;

	return {
		items,
		itemsTotal,
		delivery,
		payment,
		deliveryPrice: priceOfDelivery,
		paymentPrice: payment.price,
		total: itemsTotal + priceOfDelivery + payment.price,
		vat: vatSummary( [ ...items.map( ( item ) => ( { rate: item.vatRate, total: item.total } ) ), { rate: serviceRate, total: priceOfDelivery + payment.price } ] ),
		currency: catalog.currency,
	};
};

/** @returns {Object} ověřené údaje zákazníka { name, email, phone, street, city, postcode, country, billing } */
export const checkCustomer = function ( /** @type {Object} */ catalog, /** @type {Object} */ delivery, /** @type {*} */ value )
{

	/** @type {Object} */
	const data = value && typeof value === 'object' && !Array.isArray( value ) ? value : {};

	/** @type {String[]} */
	const invalid = [];

	/** @type {Function} */
	const check = ( /** @type {String} */ field, /** @type {Boolean} */ valid ) => {
		if ( !valid ) {
			invalid.push( field );
		}
	};

	/** @type {Object} */
	const customer = {
		name: lineOf( data.name, 100 ),
		email: lineOf( data.email, 254 ),
		phone: lineOf( data.phone, 30 ),
		street: '',
		city: '',
		postcode: '',
		country: '',
		billing: null,
	};

	check( 'name', customer.name.length >= 2 );
	check( 'email', EMAIL_PATTERN.test( customer.email ) );
	check( 'phone', customer.phone === '' ? catalog.phoneRequired !== true : PHONE_PATTERN.test( customer.phone ) );
	if ( delivery.kind !== DELIVERY_KINDS.PICKUP ) { // výdejní místo: adresu zákazníka chce dopravce taky
		Object.assign( customer, { street: lineOf( data.street, 120 ), city: lineOf( data.city, 80 ), postcode: lineOf( data.postcode, 12 ), country: lineOf( data.country, 2 ).toUpperCase() } );
		check( 'street', customer.street.length >= 2 );
		check( 'city', customer.city.length >= 2 );
		check( 'postcode', isPostcode( customer.postcode, customer.country ) );
		check( 'country', deliveryCountries( catalog, delivery ).includes( customer.country ) );
	}
	if ( data.billing && typeof data.billing === 'object' && !Array.isArray( data.billing ) ) {

		/** @type {Object} */
		const billing = {
			name: lineOf( data.billing.name, 120 ),
			companyId: lineOf( data.billing.companyId, 20 ),
			vatId: lineOf( data.billing.vatId, 20 ).toUpperCase(),
			street: lineOf( data.billing.street, 120 ),
			city: lineOf( data.billing.city, 80 ),
			postcode: lineOf( data.billing.postcode, 12 ),
			country: lineOf( data.billing.country, 2 ).toUpperCase(),
		};

		check( 'billing.name', billing.name.length >= 2 );
		check( 'billing.companyId', billing.companyId === '' || /^[A-Z0-9 .-]{2,20}$/i.test( billing.companyId ) );
		check( 'billing.vatId', billing.vatId === '' || /^[A-Z0-9 .-]{4,20}$/.test( billing.vatId ) );
		check( 'billing.street', billing.street.length >= 2 );
		check( 'billing.city', billing.city.length >= 2 );
		check( 'billing.postcode', isPostcode( billing.postcode, billing.country ) );
		check( 'billing.country', /^[A-Z]{2}$/.test( billing.country ) );
		customer.billing = billing;
	}
	if ( invalid.length ) {
		throw detailedError( 400, ERRORS.INVALID_CUSTOMER, 'Zkontrolujte vyplněné údaje: ' + invalid.join( ', ' ) + '.', { fields: invalid } );
	}
	return customer;
};

/** @returns {Boolean} PSČ – Česko a Slovensko pět číslic, jinde jen rozumná délka */
const isPostcode = function ( /** @type {String} */ value, /** @type {String} */ country )
{
	return [ 'CZ', 'SK' ].includes( country ) ? /^\d{3} ?\d{2}$/.test( value ) : /^[A-Z0-9][A-Z0-9 -]{1,11}$/i.test( value );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Číslo objednávky

/** @returns {Object} { series, length } – část čísla před pořadím a nejmenší počet číslic pořadí */
export const numberSeries = function ( /** @type {String} */ format, /** @type {Number} */ time, /** @type {String} */ timeZone )
{

	/** @type {String} */
	const used = NUMBER_FORMAT_PATTERN.test( String( format ?? '' ) ) ? format : DEFAULT_NUMBER_FORMAT;

	/** @type {Object<String, String>} */
	const parts = Object.fromEntries( dateFormat( 'en-US', timeZone, { year: 'numeric', month: '2-digit' } ).formatToParts( new Date( time * 1000 ) ).map( ( part ) => [ part.type, part.value ] ) );

	return {
		series: used.replace( /\{N+\}$/, '' ).replaceAll( '{YYYY}', parts.year ).replaceAll( '{YY}', parts.year.slice( -2 ) ).replaceAll( '{MM}', parts.month ),
		length: NUMBER_FORMAT_PATTERN.exec( used )[ 1 ].length,
	};
};

/** @returns {Promise<String>} další číslo řady (atomicky – dvě souběžné objednávky dostanou různá) */
const nextNumber = async function ( /** @type {Object} */ db, /** @type {Object} */ catalog, /** @type {Number} */ time )
{

	/** @type {Object} */
	const { series, length } = numberSeries( catalog.numberFormat, time, catalog.timeZone );

	/** @type {Number} */
	const value = Number( await db.prepare( 'INSERT INTO shop_order_series ( series, value ) VALUES ( ?, 1 ) ON CONFLICT ( series ) DO UPDATE SET value = value + 1 RETURNING value' ).bind( series ).first( 'value' ) );

	return series + String( value ).padStart( length, '0' );
};

/** @returns {String} variabilní symbol – nejvýš 10 číslic */
export const symbolOf = ( /** @type {String} */ number ) => number.slice( -10 );

// -----------------------------------------------------------------------------------------------------------------------------
// Omezení počtu objednávek

/** @returns {Promise<String>} HMAC IP adresy klíčem ze shop_state (první použití ho vytvoří) */
const ipHash = async function ( /** @type {Object} */ db, /** @type {String} */ ip )
{

	/** @type {Function} */
	const read = () => db.prepare( 'SELECT value FROM shop_state WHERE name = ?' ).bind( SECRET_NAME ).first( 'value' );

	/** @type {String|null} */
	let secret = await read();

	if ( !secret ) {
		await db.prepare( 'INSERT INTO shop_state ( name, value ) VALUES ( ?, ? ) ON CONFLICT ( name ) DO NOTHING' ).bind( SECRET_NAME, randomBase64Url( 32 ) ).run();
		secret = await read(); // souběžně vytvořený klíč: platí ten první
	}

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', fromBase64Url( String( secret ) ), { name: 'HMAC', hash: 'SHA-256' }, false, [ 'sign' ] );

	return toBase64Url( await crypto.subtle.sign( 'HMAC', key, textEncoder.encode( 'order\n' + ip ) ) );
};

/** Zapíše pokus o objednávku, nad limit vyhodí TOO_MANY_ORDERS */
const countAttempt = async function ( /** @type {Object} */ db, /** @type {Request} */ request, /** @type {Number} */ time )
{

	/** @type {String} */
	const key = await ipHash( db, ipKeyOf( request.headers.get( 'CF-Connecting-IP' ) ) );

	/** @type {Array} */
	const results = await db.batch( [
		db.prepare( 'DELETE FROM shop_order_attempts WHERE created_at < ?' ).bind( time - DAY ),
		...ATTEMPTS.map( ( { seconds } ) => db.prepare( 'SELECT COUNT(*) AS count FROM shop_order_attempts WHERE ip_key = ? AND created_at > ?' ).bind( key, time - seconds ) ),
	] );

	for ( const [ index, { seconds, limit } ] of ATTEMPTS.entries() ) {
		if ( Number( results[ index + 1 ]?.results?.[ 0 ]?.count ) >= limit ) {
			throw new HttpError( 429, ERRORS.TOO_MANY_ORDERS, 'Z této adresy přišlo moc objednávek najednou. Zkuste to později.', { 'Retry-After': String( Math.min( seconds, 3600 ) ) } );
		}
	}
	await db.prepare( 'INSERT INTO shop_order_attempts ( ip_key, created_at ) VALUES ( ?, ? )' ).bind( key, time ).run();
};

// -----------------------------------------------------------------------------------------------------------------------------
// Objednávka v D1

/** @returns {Promise<Object|null>} { row, items } podle sloupce number / token / request_key / id */
export const findOrder = async function ( /** @type {Object} */ db, /** @type {String} */ column, /** @type {String|Number} */ value )
{
	if ( ![ 'id', 'token', 'request_key', 'number' ].includes( column ) ) {
		throw new Error( 'Neznámý sloupec objednávky.' );
	}

	/** @type {Object|null} */
	const row = await db.prepare( `SELECT * FROM shop_orders WHERE ${ column } = ?` ).bind( value ).first();

	if ( !row ) {
		return null;
	}
	return { row, items: ( await db.prepare( 'SELECT * FROM shop_order_items WHERE order_id = ? ORDER BY position' ).bind( row.id ).all() ).results ?? [] };
};

/** @returns {Object} příkaz s řádkem historie */
export const eventStatement = ( /** @type {Object} */ db, /** @type {Number} */ orderId, /** @type {String} */ type, /** @type {String} */ detail, /** @type {Number} */ time ) =>
	db.prepare( 'INSERT INTO shop_order_events ( order_id, type, detail, created_at ) VALUES ( ?, ?, ?, ? )' ).bind( orderId, type, shortText( detail ), time );

/** @returns {String} stav pro zákazníka – klíč textu state_<stav> v katalogu */
export const statusOf = function ( /** @type {Object} */ row )
{
	if ( row.state !== STATES.NEW ) {
		return row.state;
	}
	if ( row.paid_at ) {
		return 'paid';
	}
	return row.payment_id === PAYMENTS.TRANSFER ? 'waiting' : 'new';
};

/** @returns {Number|null|false} do kdy jde odstoupit: čas, null = bez omezení (ještě neodesláno), false = nejde */
export const withdrawalUntil = function ( /** @type {Object} */ catalog, /** @type {Object} */ row )
{

	/** @type {Number} */
	const days = Number( catalog.withdrawalDays ) || 0;

	if ( days <= 0 || row.state === STATES.CANCELLED || row.anonymized_at || row.withdrawn_at ) {
		return false;
	}

	/** @type {Number} */
	const sent = Math.max( Number( row.shipped_at ) || 0, Number( row.done_at ) || 0 );

	return sent > 0 ? sent + days * DAY : null;
};

/** @returns {Boolean} */
export const canWithdraw = function ( /** @type {Object} */ catalog, /** @type {Object} */ row, /** @type {Number} */ time )
{

	/** @type {Number|null|false} */
	const until = withdrawalUntil( catalog, row );

	return until === null || ( until !== false && time <= until );
};

/** @returns {Object} objednávka pro zákazníka i pro WordPress (ten přidává interní údaje, orders-admin.js) */
export const orderView = function ( /** @type {Object} */ { row, items }, /** @type {Object} */ catalog, /** @type {Number} */ time )
{

	/** @type {Object} */
	const customer = jsonOf( row.customer, {} );

	/** @type {Object|null} */
	const withdrawal = row.withdrawn_at ? { at: row.withdrawn_at, ...jsonOf( row.withdrawal, {} ) } : null;

	return {
		number: row.number,
		status: statusOf( row ),
		state: row.state,
		paid: Boolean( row.paid_at ),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		dueAt: row.due_at ?? null,
		paidAt: row.paid_at ?? null,
		shippedAt: row.shipped_at ?? null,
		currency: row.currency,
		items: items.map( ( item ) => ( { product: item.product, sku: item.sku, name: item.name, url: item.url, quantity: item.quantity, price: item.price, total: item.price * item.quantity, vatRate: item.vat_rate ?? null } ) ),
		itemsTotal: row.items_total,
		delivery: { id: row.delivery_id, name: row.delivery_name, kind: row.delivery_kind, price: row.delivery_price },
		payment: { id: row.payment_id, name: row.payment_name, price: row.payment_price },
		total: row.total,
		vat: jsonOf( row.vat, [] ),
		tracking: row.tracking,
		customer: row.anonymized_at ? null : { name: row.name, email: row.email, ...customer },
		note: row.note,
		termsUrl: row.terms_url,
		withdrawal,
		canWithdraw: canWithdraw( catalog, row, time ),
		withdrawUntil: withdrawalUntil( catalog, row ) || null,
		anonymized: Boolean( row.anonymized_at ),
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Platba převodem

/** @returns {String} text jen ze znaků ASCII pro QR kód (bez háčků, čárek, hvězdičky a procenta – ty mají v SPAYD zvláštní význam) */
const paymentMessage = ( /** @type {String} */ text, /** @type {Number} */ length ) => text.normalize( 'NFD' ).replace( /\p{M}+/gu, '' ).replace( /[^ -$&-)+-~]+/g, ' ' ).replace( /\s+/g, ' ' ).trim().slice( 0, length );

/**
* Obsah QR kódu pro platbu: v korunách QR platba (SPAYD, standard České bankovní asociace), v eurech evropský kód SEPA
* (EPC069-12). Jiné měny kód nemají.
*
* @returns {String} '' = bez kódu
*/
export const paymentCode = function ( /** @type {Object} */ bank, /** @type {Object} */ payment )
{
	if ( !bank?.iban ) {
		return '';
	}

	/** @type {String} */
	const amount = ( payment.amount / 100 ).toFixed( 2 );

	if ( payment.currency === 'CZK' ) {
		return [ 'SPD', '1.0', `ACC:${ bank.iban }${ bank.bic ? '+' + bank.bic : '' }`, `AM:${ amount }`, 'CC:CZK', `X-VS:${ payment.symbol }`, `MSG:${ paymentMessage( payment.message, 60 ).toUpperCase() }` ].join( '*' );
	}
	if ( payment.currency === 'EUR' && bank.owner ) {
		return [ 'BCD', '002', '1', 'SCT', bank.bic ?? '', paymentMessage( bank.owner, 70 ), bank.iban, `EUR${ amount }`, '', '', paymentMessage( payment.message, 140 ) ].join( '\n' );
	}
	return '';
};

/** @returns {Object|null} údaje pro převod, null = není co platit převodem */
export const bankView = function ( /** @type {Object} */ row, /** @type {Object} */ catalog )
{
	if ( row.payment_id !== PAYMENTS.TRANSFER || row.paid_at || row.state === STATES.CANCELLED || !catalog.bank?.iban ) {
		return null;
	}

	/** @type {String} */
	const symbol = symbolOf( row.number );

	return {
		account: catalog.bank.account ?? '',
		iban: catalog.bank.iban,
		bic: catalog.bank.bic ?? '',
		owner: catalog.bank.owner ?? '',
		symbol,
		amount: row.total,
		code: paymentCode( catalog.bank, { amount: row.total, currency: row.currency, symbol, message: catalogText( catalog, 'paymentMessage', row.number ) } ),
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení e-mailů (z WordPressu, orders-admin.js)

/** @returns {Object} ošetřené nastavení */
export const settingsOf = function ( /** @type {*} */ value )
{

	/** @type {Object} */
	const data = value && typeof value === 'object' && !Array.isArray( value ) ? value : {};

	/** @type {Function} */
	const text = ( /** @type {String} */ name ) => typeof data[ name ] === 'string' ? data[ name ] : '';

	return {
		provider: Object.values( PROVIDERS ).includes( data.provider ) ? data.provider : PROVIDERS.NONE,
		sender: text( 'sender' ),
		senderName: text( 'senderName' ),
		replyTo: text( 'replyTo' ),
		ownerEmail: text( 'ownerEmail' ),
		ownerNotify: data.ownerNotify === true,
		retentionMonths: Number.isInteger( data.retentionMonths ) && data.retentionMonths > 0 ? data.retentionMonths : 0,
		adminUrl: text( 'adminUrl' ),
		account: text( 'account' ),
		fulfilment: fulfilmentOf( data.fulfilment ), // [2026-12-24] expedice skladovou službou
	};
};

/** @returns {Promise<Object>} { settings, updatedAt (0 = WordPress ještě nic neposlal) } */
export const readShopSettings = async function ( /** @type {Object} */ db )
{

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT value, updated_at FROM shop_state WHERE name = ?' ).bind( SETTINGS_NAME ).first();

	return { settings: settingsOf( jsonOf( row?.value, {} ) ), updatedAt: Number( row?.updated_at ) || 0 };
};

// -----------------------------------------------------------------------------------------------------------------------------
// E-maily a oznámení

/** @returns {String} odkaz na stránku objednávky */
export const orderUrl = ( /** @type {Object} */ catalog, /** @type {String} */ token ) => String( catalog.orderUrl ).replace( /#.*$/, '' ) + '#' + token;

/** @returns {String} adresa na řádky */
export const addressText = function ( /** @type {Object} */ catalog, /** @type {Object} */ address )
{

	/** @type {String} */
	let country = address.country ?? '';

	try {
		country = country === '' ? '' : new Intl.DisplayNames( [ catalog.locale ], { type: 'region' } ).of( country ) ?? country;
	} catch {
		// zůstane kód země
	}
	return [ address.name, address.street, [ address.postcode, address.city ].filter( Boolean ).join( ' ' ), country ].filter( Boolean ).join( '\n' );
};

/** @returns {Array} řádky se zbožím, dopravou, platbou, součtem a DPH */
const orderRows = function ( /** @type {Object} */ order, /** @type {Object} */ catalog )
{

	/** @type {Function} */
	const money = ( /** @type {Number} */ amount ) => moneyText( catalog, amount, order.currency );

	return [
		...order.items.map( ( item ) => [ `${ item.quantity } × ${ item.name }${ item.sku ? ` (${ item.sku })` : '' }`, money( item.total ) ] ),
		[ order.delivery.name, order.delivery.price ? money( order.delivery.price ) : catalogText( catalog, 'free' ) ],
		[ order.payment.name, order.payment.price ? money( order.payment.price ) : catalogText( catalog, 'free' ) ],
		[ catalogText( catalog, 'total' ), money( order.total ), true ],
		...order.vat.map( ( item ) => [ catalogText( catalog, 'vatRow', new Intl.NumberFormat( catalog.locale ).format( item.rate ) ), money( item.vat ) ] ),
	];
};

/** @returns {Array} řádky s údaji pro převod */
const bankRows = function ( /** @type {Object} */ bank, /** @type {Object} */ order, /** @type {Object} */ catalog )
{
	return [
		[ catalogText( catalog, 'amount' ), moneyText( catalog, bank.amount, order.currency ), true ],
		...bank.account ? [ [ catalogText( catalog, 'account' ), bank.account ] ] : [],
		[ 'IBAN', bank.iban.replace( /(.{4})(?=.)/g, '$1 ' ) ],
		...bank.bic ? [ [ 'BIC (SWIFT)', bank.bic ] ] : [],
		...bank.owner ? [ [ catalogText( catalog, 'accountOwner' ), bank.owner ] ] : [],
		[ catalogText( catalog, 'symbol' ), bank.symbol ],
		...order.dueAt ? [ [ catalogText( catalog, 'due' ), dateText( catalog, order.dueAt ) ] ] : [],
	];
};

/** @returns {Object[]} závěr každého e-mailu zákazníkovi: odkaz na objednávku a prodejce */
const closingParts = ( /** @type {Object} */ catalog, /** @type {String} */ token ) => [
	{ link: { label: catalogText( catalog, 'mailOrderLink' ), url: orderUrl( catalog, token ) } },
	{ note: catalog.sellerText ?? '' },
];

/** @returns {Object} { subject, parts } potvrzení přijaté objednávky */
export const createdMessage = function ( /** @type {Object} */ stored, /** @type {Object} */ catalog, /** @type {Number} */ time )
{

	/** @type {Object} */
	const order = orderView( stored, catalog, time );

	/** @type {Object|null} */
	const bank = bankView( stored.row, catalog );

	/** @type {Object|undefined} */
	const delivery = catalog.deliveries.find( ( item ) => item.id === order.delivery.id );

	return {
		subject: catalogText( catalog, 'mailCreatedSubject', order.number ),
		parts: [
			{ text: catalogText( catalog, 'mailGreeting' ) },
			{ text: catalogText( catalog, 'mailCreatedText', order.number ) },
			...bank ? [ { heading: catalogText( catalog, 'transferTitle' ) }, { rows: bankRows( bank, order, catalog ) }, { note: catalogText( catalog, bank.code === '' ? 'mailTransferNote' : 'mailTransferQrNote' ) } ] : [],
			{ heading: catalogText( catalog, 'orderContent' ) },
			{ rows: orderRows( order, catalog ) },
			...catalog.vat ? [] : [ { note: catalogText( catalog, 'notVatPayer' ) } ],
			...delivery?.description ? [ { text: `${ delivery.name }: ${ delivery.description }` } ] : [],
			...order.customer?.branch ? [ { heading: catalogText( catalog, 'branch' ) }, { text: addressText( catalog, order.customer.branch ) } ] : [],
			...order.customer?.street ? [ { heading: catalogText( catalog, order.customer.branch ? 'customerAddress' : 'deliveryAddress' ) }, { text: addressText( catalog, order.customer ) } ] : [],
			...order.customer?.billing ? [ { heading: catalogText( catalog, 'billingAddress' ) }, { text: [ addressText( catalog, order.customer.billing ), order.customer.billing.companyId ? `${ catalogText( catalog, 'companyId' ) }: ${ order.customer.billing.companyId }` : '', order.customer.billing.vatId ? `${ catalogText( catalog, 'vatId' ) }: ${ order.customer.billing.vatId }` : '' ].filter( Boolean ).join( '\n' ) } ] : [],
			...order.note ? [ { heading: catalogText( catalog, 'customerNote' ) }, { text: order.note } ] : [],
			...order.termsUrl ? [ { link: { label: catalogText( catalog, 'terms' ), url: order.termsUrl } } ] : [],
			...Number( catalog.withdrawalDays ) > 0 ? [ { note: catalogText( catalog, 'mailWithdrawalNote' ) } ] : [],
			{ note: catalog.mailNote ?? '' },
			...closingParts( catalog, stored.row.token ),
		],
	};
};

/** @returns {Object} { subject, parts } změna stavu (paid, ready, shipped, done, cancelled) se vzkazem z WordPressu */
export const statusMessage = function ( /** @type {Object} */ stored, /** @type {Object} */ catalog, /** @type {String} */ message = '' )
{

	/** @type {String} */
	const status = statusOf( stored.row );

	return {
		subject: catalogText( catalog, 'mailStateSubject', stored.row.number, catalogText( catalog, 'state_' + status ) ),
		parts: [
			{ text: catalogText( catalog, 'mailGreeting' ) },
			{ text: catalogText( catalog, 'mailState_' + status, stored.row.number ) },
			...status === STATES.SHIPPED && stored.row.tracking ? [ /^https:\/\//.test( stored.row.tracking ) ? { link: { label: catalogText( catalog, 'tracking' ), url: stored.row.tracking } } : { rows: [ [ catalogText( catalog, 'tracking' ), stored.row.tracking ] ] } ] : [],
			{ text: message },
			...closingParts( catalog, stored.row.token ),
		],
	};
};

/** @returns {Object} { subject, parts } potvrzení, že odstoupení od smlouvy došlo (s jeho obsahem, datem a časem) */
export const withdrawnMessage = function ( /** @type {Object} */ stored, /** @type {Object} */ catalog )
{

	/** @type {Object} */
	const withdrawal = jsonOf( stored.row.withdrawal, {} );

	return {
		subject: catalogText( catalog, 'mailWithdrawnSubject', stored.row.number ),
		parts: [
			{ text: catalogText( catalog, 'mailGreeting' ) },
			{ text: catalogText( catalog, 'mailWithdrawnText', stored.row.number ) },
			{ rows: [
				[ catalogText( catalog, 'withdrawnAt' ), dateText( catalog, stored.row.withdrawn_at, true ) ],
				[ catalogText( catalog, 'orderNumber' ), stored.row.number ],
				[ catalogText( catalog, 'name' ), withdrawal.name ?? '' ],
				[ catalogText( catalog, 'email' ), withdrawal.email ?? '' ],
				[ catalogText( catalog, 'withdrawalScope' ), withdrawal.scope || catalogText( catalog, 'withdrawalAll' ) ],
			] },
			{ note: catalog.withdrawalText ?? '' },
			...closingParts( catalog, stored.row.token ),
		],
	};
};

/**
* Pošle zákazníkovi zprávu a výsledek zapíše do historie objednávky.
*
* @returns {Promise<Object>} { ok, error }
*/
export const mailCustomer = async function ( /** @type {Object} */ env, /** @type {Object} */ settings, /** @type {Object} */ stored, /** @type {Object} */ catalog, /** @type {String} */ kind, /** @type {Object} */ message, /** @type {Object} */ options = {} )
{

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object} */
	const result = await sendShopEmail( env, settings, {
		to: options.to ?? stored.row.email,
		subject: message.subject,
		...renderEmail( message.subject, message.parts, catalog.locale ),
		key: options.key ?? `${ stored.row.request_key }-${ kind }`,
	}, options );

	await eventStatement( env.DB, stored.row.id, result.ok ? EVENTS.EMAIL : EVENTS.EMAIL_FAILED, result.ok ? kind : `${ kind }: ${ result.error.message }`, time ).run();
	return result;
};

/**
* Oznámení vlastníkovi (nová objednávka, odstoupení, [2026-12-24] potíž s expedicí): e-mail na adresu z Nastavení prodeje a stejný způsob jako oznámení
* o přijatých souborech (upload-notify.js – push do prohlížeče, webhook). Osobní údaje zákazníka v něm nejsou.
*/
export const notifyOwner = async function ( /** @type {Object} */ env, /** @type {Object} */ settings, /** @type {Object} */ stored, /** @type {Object} */ catalog, /** @type {String} */ kind, /** @type {Object} */ options = {} )
{

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object} */
	const order = orderView( stored, catalog, time );

	/** @type {String} */
	const title = catalogText( catalog, { [ EVENTS.WITHDRAWN ]: 'ownerWithdrawnTitle', [ EVENTS.FULFILMENT ]: 'ownerFulfilmentTitle' }[ kind ] ?? 'ownerCreatedTitle', order.number, moneyText( catalog, order.total, order.currency ) );

	/** @type {Array} */
	const rows = orderRows( order, catalog );

	/** @type {String[]} */
	const failures = [];

	if ( settings.ownerEmail !== '' && settings.provider !== PROVIDERS.NONE ) {

		/** @type {Object} */
		const result = await sendShopEmail( env, { ...settings, replyTo: '' }, {
			to: settings.ownerEmail,
			subject: title,
			...renderEmail( title, [ { text: title }, { rows }, ...settings.adminUrl ? [ { link: { label: catalogText( catalog, 'ownerLink' ), url: settings.adminUrl } } ] : [] ], catalog.locale ),
			key: options.key ?? `${ stored.row.request_key }-owner-${ kind }`,
		}, options );

		if ( !result.ok ) {
			failures.push( result.error.message );
		}
	}
	if ( settings.ownerNotify ) {

		/** @type {Object|null} */
		const notify = await readNotifySettings( env.DB ).catch( () => null );

		if ( notify && notify.method !== NOTIFY_METHODS.NONE ) {

			/** @type {String[]} */
			const lines = rows.map( ( [ label, value ] ) => `${ label }: ${ value }` );

			/** @type {String} */
			const link = settings.adminUrl === '' ? '' : `${ catalogText( catalog, 'ownerLink' ) }: ${ settings.adminUrl }`;

			/** @type {Object} */
			const result = await deliver( env, notify, {
				title,
				intro: order.delivery.name + ', ' + order.payment.name,
				lines,
				outro: link,
				...renderEmail( title, [ { text: title }, { rows }, ...settings.adminUrl ? [ { link: { label: catalogText( catalog, 'ownerLink' ), url: settings.adminUrl } } ] : [] ], catalog.locale ),
				short: lines.join( '\n' ),
				url: settings.adminUrl || notify.siteUrl,
				count: 0,
				bytes: 0,
				files: [],
				more: 0,
				test: false,
				event: 'ddt.shop.' + kind,
				tag: 'ddt-shop-' + order.number,
			}, { fetch: options.fetch } );

			if ( !result.ok ) {
				failures.push( result.error?.message ?? '' );
			}
		}
	}
	if ( failures.length ) {
		await eventStatement( env.DB, stored.row.id, EVENTS.EMAIL_FAILED, 'owner: ' + failures.join( ' ' ), time ).run();
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Osobní údaje

/** @returns {Object} příkaz, který z objednávek podle podmínky smaže osobní údaje (zboží, částky a stav zůstanou) */
export const anonymizeStatement = ( /** @type {Object} */ db, /** @type {String} */ condition, /** @type {Array} */ values, /** @type {Number} */ time ) =>
	db.prepare( `UPDATE shop_orders SET email = '', name = '', customer = '{}', note = '', admin_note = '', tracking = '', withdrawal = '', anonymized_at = ?1, updated_at = ?1 WHERE anonymized_at IS NULL AND ${ condition }` ).bind( time, ...values );

/** Smaže osobní údaje vyřízených a zrušených objednávek starších než nastavená doba */
export const applyRetention = async function ( /** @type {Object} */ db, /** @type {Object} */ settings, /** @type {Number} */ time )
{
	if ( settings.retentionMonths > 0 ) {
		await db.batch( [ anonymizeStatement( db, `state IN ( '${ STATES.DONE }', '${ STATES.CANCELLED }' ) AND updated_at < ?2`, [ time - Math.round( settings.retentionMonths * 30.44 * DAY ) ], time ), anonymizeFulfilments( db ) ] );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Akce

/** @returns {Promise<Object>} { status, data, after } – after = práce po odpovědi (e-maily) */
const createOrder = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ body, /** @type {Object} */ options )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const time = options.time ?? now();

	if ( typeof body.key !== 'string' || !KEY_PATTERN.test( body.key ) || ( body.website ?? '' ) !== '' ) { // website = pole skryté lidem, vyplní ho jen robot
		throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Neplatná objednávka.' );
	}

	/** @type {Object} */
	const catalog = await readCatalog( env, new URL( request.url ).origin );

	/** @type {Function} */
	const answer = ( /** @type {Object} */ stored, /** @type {Number} */ status ) => ( {
		status,
		data: { version: RESPONSE_VERSION, token: stored.row.token, number: stored.row.number, order: orderView( stored, catalog, time ), bank: bankView( stored.row, catalog ) },
	} );

	/** @type {Object|null} */
	const existing = await findOrder( db, 'request_key', body.key );

	if ( existing ) { // zákazník klikl dvakrát nebo se odpověď cestou ztratila
		return answer( existing, 200 );
	}

	if ( catalog.open === false ) { // vypnutý prodej – stránky dřívějších objednávek (status, withdraw) fungují dál
		throw new HttpError( 503, ERRORS.SHOP_CLOSED, 'Obchod teď objednávky nepřijímá.' );
	}

	/** @type {Object|null} [2026-12-24] zásoby a výdejní místa skladové služby, jen když je nasazený web používá */
	const fulfilment = catalog.stock === true || catalog.deliveries.some( ( item ) => item.kind === DELIVERY_KINDS.BRANCH ) ? await readFulfilment( db, SETTINGS_NAME ) : null;

	/** @type {Boolean} */
	const counted = fulfilment !== null && isStockCounted( catalog, fulfilment );

	/** @type {Object} */
	const quote = quoteOrder( catalog, body, counted );

	/** @type {Object} */
	const customer = checkCustomer( catalog, quote.delivery, body.customer );

	if ( quote.delivery.kind === DELIVERY_KINDS.BRANCH ) {

		/** @type {Object|undefined} */
		const mapping = fulfilment.settings.carriers[ quote.delivery.id ];

		customer.branch = mapping?.branches ? await findBranch( db, mapping, deliveryCountries( catalog, quote.delivery ), body.branch ) : null;
		if ( !customer.branch ) {
			throw new HttpError( 409, ERRORS.INVALID_BRANCH, 'Vyberte výdejní místo ze seznamu.' );
		}
	}

	if ( catalog.termsUrl && body.terms !== true ) {
		throw new HttpError( 400, ERRORS.TERMS_REQUIRED, 'Bez souhlasu s obchodními podmínkami objednat nejde.' );
	}
	if ( body.total !== quote.total ) {
		throw detailedError( 409, ERRORS.PRICE_CHANGED, 'Cena se mezitím změnila.', { total: quote.total } );
	}

	/** @type {Object[]} [2026-12-24] zboží, u kterého rozhodují zásoby (předobjednávku a zboží na objednávku ne) */
	const wanted = counted ? quote.items.filter( ( item ) => catalog.products[ String( item.product ) ].unlimited !== true ).map( ( item ) => ( { product: item.product, code: codeOf( item ), quantity: item.quantity } ) ) : [];

	/** Vyhodí OUT_OF_STOCK, když něčeho není dost */
	const checkStock = async () => {

		/** @type {Map<String, Number>} */
		const stock = await readStock( db, fulfilment.sync, wanted.map( ( item ) => item.code ), time );

		if ( wanted.some( ( item ) => stock.get( item.code ) < item.quantity ) ) {
			throw detailedError( 409, ERRORS.OUT_OF_STOCK, 'Tolik kusů na skladě není.', { stock: Object.fromEntries( wanted.map( ( item ) => [ item.product, Math.min( MAX_QUANTITY, stock.get( item.code ) ) ] ) ) } );
		}
	};

	if ( wanted.length ) {
		await checkStock();
	}
	await countAttempt( db, request, time );

	/** @type {String} */
	const token = randomBase64Url( 24 );

	/** @type {Object} */
	const { name, email, ...details } = customer;

	/** @type {Number|null} */
	const dueAt = quote.payment.id === PAYMENTS.TRANSFER ? time + Math.max( 1, Number( catalog.dueDays ) || 7 ) * DAY : null;

	/** @type {Object|null} */
	let stored = null;

	/** @type {Object} [2026-12-24] objednávka vznikne, jen když je zboží pořád dost (dva zákazníci, jeden poslední kus) */
	const condition = wanted.length ? stockCondition( fulfilment.sync, wanted, time, 23 ) : { sql: '1 = 1', values: [] };

	for ( let attempt = 0; stored === null; attempt++ ) {

		/** @type {String} */
		const number = await nextNumber( db, catalog, time );

		try {
			await db.batch( [
				db.prepare( `INSERT INTO shop_orders ( number, token, request_key, state, currency, items_total, delivery_id, delivery_name, delivery_kind, delivery_price, payment_id, payment_name, payment_price, total, vat, due_at, email, name, customer, note, terms_url, created_at, updated_at )
					SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?22 WHERE ${ condition.sql }` )
					.bind( number, token, body.key, STATES.NEW, quote.currency, quote.itemsTotal, quote.delivery.id, quote.delivery.name, quote.delivery.kind, quote.deliveryPrice, quote.payment.id, quote.payment.name, quote.paymentPrice, quote.total, JSON.stringify( quote.vat ), dueAt, email, name, JSON.stringify( details ), textOf( body.note, 1000 ), catalog.termsUrl ?? '', time, ...condition.values ),
				...quote.items.map( ( item, position ) => db.prepare( `INSERT INTO shop_order_items ( order_id, position, product, sku, name, url, quantity, price, vat_rate )
					VALUES ( ( SELECT id FROM shop_orders WHERE token = ?1 ), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 )` )
					.bind( token, position, item.product, item.sku, item.name, item.url, item.quantity, item.price, item.vatRate ) ),
				db.prepare( 'INSERT INTO shop_order_events ( order_id, type, detail, created_at ) VALUES ( ( SELECT id FROM shop_orders WHERE token = ?1 ), ?2, ?3, ?4 )' ).bind( token, EVENTS.CREATED, '', time ),
			] );
			stored = await findOrder( db, 'token', token );
		} catch ( error ) {
			if ( isUniqueViolation( error, 'request_key' ) ) { // dvě odeslání se stejným klíčem naráz
				return answer( await findOrder( db, 'request_key', body.key ), 200 );
			}
			if ( wanted.length && /NOT NULL constraint failed: shop_order_items\.order_id/.test( String( error?.message ?? error ) ) ) { // podmínka condition neplatila, objednávka nevznikla
				await checkStock();
				if ( attempt < NUMBER_ATTEMPTS ) { // mezitím se zboží uvolnilo
					continue;
				}
			}
			if ( !isUniqueViolation( error, 'number' ) || attempt >= NUMBER_ATTEMPTS ) {
				throw error;
			}
		}
	}
	return {
		...answer( stored, 201 ),
		after: async () => {

			/** @type {Object} */
			const { settings } = await readShopSettings( db );

			if ( settings.provider !== PROVIDERS.NONE ) {
				await mailCustomer( env, settings, stored, catalog, EVENTS.CREATED, createdMessage( stored, catalog, time ), options );
			}
			await notifyOwner( env, settings, stored, catalog, EVENTS.CREATED, options );
			await applyRetention( db, settings, time );
			if ( options.fulfilment && isActive( settings.fulfilment ) ) { // [2026-12-24] dobírku předat hned
				await options.fulfilment.dispatch( env, catalog, stored.row.id, options );
				await options.fulfilment.refresh( env, catalog, options );
			}
		},
	};
};

/** @returns {Promise<Object>} objednávka podle tokenu, jinak ORDER_NOT_FOUND */
const requireOrder = async function ( /** @type {Object} */ db, /** @type {*} */ token )
{

	/** @type {Object|null} */
	const stored = typeof token === 'string' && TOKEN_PATTERN.test( token ) ? await findOrder( db, 'token', token ) : null;

	if ( !stored ) {
		throw new HttpError( 404, ERRORS.ORDER_NOT_FOUND, 'Objednávka s tímto odkazem neexistuje.' );
	}
	return stored;
};

/**
* Má zákazník odkaz na objednávku i v e-mailu? Stránka objednávky to píše jen, když je to pravda – jinak řekne, ať si odkaz
* uloží. Rozhoduje výsledek posledního potvrzení v historii; u čerstvé objednávky, kde ještě není, jestli jde e-mail poslat.
*
* @returns {Promise<Boolean>}
*/
const isMailed = async function ( /** @type {Object} */ env, /** @type {Object} */ row, /** @type {Number} */ time )
{

	/** @type {Object|null} */
	const last = await env.DB.prepare( `SELECT type FROM shop_order_events WHERE order_id = ? AND type IN ( '${ EVENTS.EMAIL }', '${ EVENTS.EMAIL_FAILED }' ) AND ( detail = '${ EVENTS.CREATED }' OR detail LIKE '${ EVENTS.CREATED }:%' ) ORDER BY id DESC LIMIT 1` ).bind( row.id ).first();

	if ( last || time - row.created_at > MAIL_WAIT ) {
		return last?.type === EVENTS.EMAIL;
	}

	/** @type {Object} */
	const { settings } = await readShopSettings( env.DB );

	return settings.provider !== PROVIDERS.NONE && settings.sender !== '' && hasKey( env, settings.provider );
};

/** @returns {Promise<Object>} { status, data } */
const showOrder = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ body, /** @type {Object} */ options )
{

	/** @type {Object} */
	const stored = await requireOrder( env.DB, body.token );

	/** @type {Object} */
	const catalog = await readCatalog( env, new URL( request.url ).origin );

	/** @type {Number} */
	const time = options.time ?? now();

	return { status: 200, data: { version: RESPONSE_VERSION, order: orderView( stored, catalog, time ), bank: bankView( stored.row, catalog ), mailed: await isMailed( env, stored.row, time ) } };
};

/** @returns {Promise<Object>} { status, data, after } – odstoupení od smlouvy */
const withdraw = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ body, /** @type {Object} */ options )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object} */
	const { row } = await requireOrder( db, body.token );

	/** @type {Object} */
	const catalog = await readCatalog( env, new URL( request.url ).origin );

	if ( !canWithdraw( catalog, row, time ) ) {
		throw new HttpError( 409, ERRORS.WITHDRAWAL_CLOSED, 'Od této objednávky už odstoupit nejde, nebo odstoupení už přišlo.' );
	}

	/** @type {Object} */
	const statement = { name: lineOf( body.name, 100 ), email: lineOf( body.email, 254 ), scope: textOf( body.scope, 1000 ) };

	/** @type {String[]} */
	const invalid = [ ...statement.name.length >= 2 ? [] : [ 'name' ], ...EMAIL_PATTERN.test( statement.email ) ? [] : [ 'email' ] ];

	if ( invalid.length ) {
		throw detailedError( 400, ERRORS.INVALID_CUSTOMER, 'Zkontrolujte vyplněné údaje: ' + invalid.join( ', ' ) + '.', { fields: invalid } );
	}

	/** @type {Object} */
	const result = await db.prepare( 'UPDATE shop_orders SET withdrawn_at = ?1, withdrawal = ?2, updated_at = ?1 WHERE id = ?3 AND withdrawn_at IS NULL' ).bind( time, JSON.stringify( statement ), row.id ).run();

	if ( Number( result.meta?.changes ) < 1 ) { // souběžné druhé odeslání
		throw new HttpError( 409, ERRORS.WITHDRAWAL_CLOSED, 'Odstoupení od této objednávky už přišlo.' );
	}
	await eventStatement( db, row.id, EVENTS.WITHDRAWN, '', time ).run();

	/** @type {Object} */
	const stored = await findOrder( db, 'id', row.id );

	return {
		status: 200,
		data: { version: RESPONSE_VERSION, order: orderView( stored, catalog, time ), bank: bankView( stored.row, catalog ) },
		after: async () => {

			/** @type {Object} */
			const { settings } = await readShopSettings( db );

			if ( settings.provider !== PROVIDERS.NONE ) {
				await mailCustomer( env, settings, stored, catalog, EVENTS.WITHDRAWN, withdrawnMessage( stored, catalog ), { ...options, to: statement.email } );
			}
			await notifyOwner( env, settings, stored, catalog, EVENTS.WITHDRAWN, options );
		},
	};
};

/** @returns {Promise<Object>} { status, data, after } – [2026-12-24] kolik kusů jde koupit (stránka produktu a košík) */
const showStock = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ body, /** @type {Object} */ options )
{

	/** @type {Object} */
	const catalog = await readCatalog( env, new URL( request.url ).origin );

	/** @type {Number[]} */
	const ids = Array.isArray( body.items ) ? [ ...new Set( body.items ) ].filter( ( id ) => Number.isInteger( id ) && Object.hasOwn( catalog.products, String( id ) ) ).slice( 0, MAX_ITEMS ) : [];

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object|null} */
	const fulfilment = catalog.stock === true ? await readFulfilment( env.DB, SETTINGS_NAME ) : null;

	/** @type {Boolean} */
	const counted = fulfilment !== null && isStockCounted( catalog, fulfilment );

	/** @type {Map<Number, String>} */
	const codes = new Map( counted ? ids.filter( ( id ) => catalog.products[ String( id ) ].unlimited !== true ).map( ( id ) => [ id, codeOf( { product: id, sku: catalog.products[ String( id ) ].sku } ) ] ) : [] );

	/** @type {Map<String, Number>} */
	const stock = await readStock( env.DB, fulfilment?.sync ?? {}, [ ...codes.values() ], time );

	/** @returns {Number|null} */
	const amountOf = ( /** @type {Number} */ id ) => codes.has( id ) ? Math.min( MAX_QUANTITY, stock.get( codes.get( id ) ) ) : !counted && catalog.products[ String( id ) ].available === false ? 0 : null;

	return {
		status: 200,
		data: { version: RESPONSE_VERSION, stock: Object.fromEntries( ids.map( ( id ) => [ id, amountOf( id ) ] ) ) },
		after: options.fulfilment && fulfilment ? () => options.fulfilment.refresh( env, catalog, options ) : undefined,
	};
};

/** @returns {Promise<Object>} { status, data } – [2026-12-24] hledání výdejního místa */
const showBranches = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ body )
{

	/** @type {Object} */
	const catalog = await readCatalog( env, new URL( request.url ).origin );

	/** @type {Object|undefined} */
	const delivery = catalog.deliveries.find( ( item ) => item.id === body.delivery && item.kind === DELIVERY_KINDS.BRANCH );

	/** @type {Object|undefined} */
	const mapping = delivery ? ( await readFulfilment( env.DB, SETTINGS_NAME ) ).settings.carriers[ delivery.id ] : undefined;

	if ( !mapping?.branches ) {
		throw new HttpError( 409, ERRORS.INVALID_DELIVERY, 'Tahle doprava výdejní místa nemá.' );
	}
	return { status: 200, data: { version: RESPONSE_VERSION, ...await searchBranches( env.DB, mapping, deliveryCountries( catalog, delivery ), lineOf( body.search, 80 ) ) } };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Požadavek

/** @returns {Response} JSON bez ukládání do mezipaměti */
export const jsonResponse = function ( /** @type {Object} */ data, /** @type {Number} */ status, /** @type {Object} */ headers )
{
	return new Response( JSON.stringify( data ), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } } );
};

/** @returns {Promise<Object>} tělo požadavku jako objekt JSON */
export const readBody = async function ( /** @type {Request} */ request )
{
	if ( !( request.headers.get( 'Content-Type' ) ?? '' ).toLowerCase().startsWith( 'application/json' ) ) {
		throw new HttpError( 415, ERRORS.UNSUPPORTED_MEDIA_TYPE, 'Tělo požadavku musí být application/json.' );
	}

	/** @type {String} */
	const text = await request.text();

	if ( textEncoder.encode( text ).length > MAX_BODY_BYTES ) {
		throw new HttpError( 413, ERRORS.PAYLOAD_TOO_LARGE, 'Tělo požadavku je příliš velké.' );
	}

	/** @type {*} */
	const body = jsonOf( text, null );

	if ( !body || Array.isArray( body ) ) {
		throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být objekt JSON.' );
	}
	return body;
};

/** @returns {Response} odpověď na chybu; neočekávaná se jen zapíše do logu */
export const errorResponse = function ( /** @type {*} */ error, /** @type {Object} */ headers )
{
	if ( error instanceof HttpError ) {
		return jsonResponse( { error: error.code, message: error.message, ...error.details ?? {} }, error.status, { ...headers, ...error.headers } );
	}
	console.error( error );
	return jsonResponse( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500, headers );
};

/** @returns {Promise<Object>} výsledek akce; chyby databáze srozumitelně */
export const runAction = async function ( /** @type {Function} */ callback )
{
	try {
		return await callback();
	} catch ( error ) {
		throw error instanceof HttpError || !/D1_|SQLITE|no such table|constraint failed/i.test( String( error?.message ?? error ) ) ? error : databaseError( error );
	}
};

/** Práce po odpovědi: na Cloudflare přes waitUntil, chyba se jen zapíše do logu */
export const runAfter = async function ( /** @type {EventContext} */ context, /** @type {Function|undefined} */ after )
{
	if ( !after ) {
		return;
	}

	/** @type {Promise<void>} */
	const work = after().catch( ( error ) => console.error( error ) );

	if ( typeof context.waitUntil === 'function' ) {
		context.waitUntil( work );
	} else {
		await work;
	}
};

/**
* Pages Function pro /api/orders (functions/api/orders.js).
*
* @param {Object} options fulfilment = { dispatch, refresh } ze shop-fulfilment-run.js (dává ho trasa); pro testy: time (s), fetch
* @returns {Promise<Response>}
*/
export const handleOrdersRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	/** @type {String|null} */
	const origin = request.headers.get( 'Origin' );

	/** @type {Boolean} */
	const trusted = origin !== null && trustedOrigins( request, env ).has( origin );

	/** @type {Object} */
	const cors = { Vary: 'Origin', ...trusted ? { 'Access-Control-Allow-Origin': origin } : {} };

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' } } );
		}
		if ( request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'POST, OPTIONS' } );
		}
		if ( !isCanonicalRequest( request, env ) ) {
			throw new HttpError( 403, ERRORS.WRONG_HOST, wrongHostMessage( env ) );
		}
		if ( !trusted ) {
			throw new HttpError( 403, ERRORS.FORBIDDEN_ORIGIN, `Ze stránek na adrese ${ origin ?? '(bez hlavičky Origin)' } se objednávat nedá.` );
		}
		if ( !env.DB ) {
			throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu, viz functions/README.md).' );
		}

		/** @type {Object} */
		const body = await readBody( request );

		/** @type {Function|undefined} [2026-12-26] Map, ne obyčejný objekt – ten zná i „constructor“ nebo „toString“ a místo chyby 400 se volala cizí funkce (našel CodeQL) */
		const action = new Map( [
			[ ACTIONS.CREATE, createOrder ],
			[ ACTIONS.STATUS, showOrder ],
			[ ACTIONS.WITHDRAW, withdraw ],
			[ ACTIONS.STOCK, showStock ],
			[ ACTIONS.BRANCHES, showBranches ],
		] ).get( body.action );

		if ( !action ) {
			throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí mít action create, status, withdraw, stock nebo branches.' );
		}

		/** @type {Object} */
		const result = await runAction( () => action( request, env, body, options ) );

		await runAfter( context, result.after );
		return jsonResponse( result.data, result.status, cors );
	} catch ( error ) {
		return errorResponse( error, cors );
	}
};
