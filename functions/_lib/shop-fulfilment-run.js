/**
* [2026-12-24] Expedice objednávek e-shopu – předávání skladové službě a synchronizace. Šablona domdocument-template:
* E-shop → Nastavení prodeje → Expedice. Rozhraní služeb je v SERVICES (první je Shipmall, shop-shipmall.js), zásoby
* a výdejní místa pro objednávku ve shop-fulfilment.js.
*
* Kdy se objednávka předá: má způsob dopravy s přiřazeným dopravcem, je zaplacená nebo na dobírku, není zrušená a vznikla
* až po zapnutí předávání (starší se samy nepošlou). Hned po objednávce na dobírku a po označení platby (dispatch()),
* případně tlačítkem ve WordPressu. Co se nepovede, čeká ve frontě (shop_fulfilments) a zkusí se znovu.
*
* Dvojí odeslání: řádek fronty si vždy zamkne jen jeden běh. Když odpověď nepřijde, služba objednávku mít může – před
* dalším pokusem se jí proto Function zeptá (operace find) a znovu ji pošle, jen když ji nezná.
*
* Synchronizace (synchronize()): služba sama nic neoznamuje, ptát se musí web. Jedno volání udělá jeden kousek práce, který
* je na řadě – předání z fronty, zásoby, stavy objednávek, vybrané dobírky, výdejní místa – a řekne, jestli něco zbývá
* (more). Vejde se tak do limitů Cloudflare (50 požadavků a málo času procesoru na volání). Spouští ji
* 1. provoz webu: po odpovědi na objednávku, dotaz na zásoby a výpis objednávek (refresh()),
* 2. workflow .github/workflows/shop-fulfilment.yml každé dvě hodiny přes POST /api/shop-fulfilment,
* 3. tlačítko ve WordPressu.
* Naráz běží jen jedna (zámek v shop_state).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/fulfilment.test.mjs. Popis: functions/README.md, „Expedice
* objednávek“.
*/

import { HttpError, shortText } from './dashboard.js';
import { isCanonicalRequest, wrongHostMessage } from './canonical-origin.js';
import { ERRORS, EVENTS, PAYMENTS, SETTINGS_NAME, STATES, errorResponse, eventStatement, findOrder, jsonOf, jsonResponse, mailCustomer, notifyOwner, now, readCatalog, readShopSettings, runAction, statusMessage } from './orders.js';
import { FULFILMENT_PROVIDERS, FULFILMENT_STATES, SYNC_NAME, codeOf, isActive, searchKey, sourceOf } from './shop-fulfilment.js';
import { ERROR_KINDS, ServiceError, shipmall } from './shop-shipmall.js';
import { randomBase64Url } from './webauthn.js';

/** @type {Object<String, Object>} skladové služby se stejnými operacemi */
export const SERVICES = Object.freeze( { [ FULFILMENT_PROVIDERS.SHIPMALL ]: shipmall } );

/** @type {Object<String, String>} co znamená stav hlášený službou (shop_fulfilment_statuses.action, \VARS\ESHOP_SALE::STATUS_ACTIONS) */
export const STATUS_ACTIONS = Object.freeze( {
	AUTO: 'auto', // odesláno, jakmile služba zpracovala balík
	NONE: 'none', // nic se nemění
	SHIPPED: 'shipped',
	DONE: 'done',
	PROBLEM: 'problem',
} );

/** @type {String} řádek shop_state: updated_at = od kdy vzniklé objednávky se předávají samy */
export const SINCE_NAME = 'fulfilment_since';

/** @type {String} řádek shop_state: zámek synchronizace (value = kdo, updated_at = do kdy) */
const LOCK_NAME = 'fulfilment_lock';

/** @type {String} řádek shop_state: služba odmítá přihlášení (value = důvod, updated_at = do kdy ji nevolat) */
const BLOCK_NAME = 'fulfilment_block';

/** @type {String} řádek shop_state: projekty a dopravci služby pro WordPress (JSON) */
export const CARRIERS_NAME = 'fulfilment_carriers';

/** @type {Object<String, Number>} s – jak často se co načítá */
const INTERVALS = Object.freeze( { STOCK: 600, STOCK_FULL: 86400, NEWS: 900, PAYMENTS: 6 * 3600, BRANCHES: 3 * 86400 } );

/** @type {Object<String, Number>} řádků na stránku odpovědi služby */
const PAGE_SIZES = Object.freeze( { STOCK: 200, NEWS: 10, BRANCHES: 250 } );

/** @type {Number} s – o kolik se překrývají po sobě jdoucí období, kdyby se hodiny služby lišily */
const OVERLAP = 900;

/** @type {Number} s – platby služba vydává po dnech */
const PAYMENTS_OVERLAP = 3 * 86400;

/** @type {Number} s */
const LOCK_SECONDS = 90;

/** @type {Number} s – jak dlouho smí trvat jedno odeslání, než se řádek fronty zase uvolní */
const SENDING_SECONDS = 120;

/** @type {Number} s – po odmítnutém přihlášení; opakované pokusy by mohly účet zablokovat */
const BLOCK_SECONDS = 1800;

/** @type {Number[]} s – za jak dlouho zkusit znovu 1., 2., … neúspěšné předání; dál platí poslední */
const RETRY_AFTER = Object.freeze( [ 300, 900, 3600, 7200, 14400, 21600 ] );

/** @type {Number} pak už musí zasáhnout člověk */
const MAX_ATTEMPTS = 30;

/** @type {Number} s – nepředaná objednávka starší než tohle je v přehledu problém */
const STUCK_AFTER = 6 * 3600;

/** @type {Number} objednávek z fronty na jedno volání */
const SEND_LIMIT = 3;

/** @type {Number} s – dočasná chyba služby odloží i zbytek synchronizace */
const PAUSE_AFTER_ERROR = 300;

/** @type {String} objednávka, kterou jde předat bez čekání na platbu (SQL) */
const IS_PAID = `( paid_at IS NOT NULL OR payment_id = '${ PAYMENTS.COD }' )`;

/** @type {String} zápis řádku shop_state */
const STATE_UPSERT = 'INSERT INTO shop_state ( name, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( name ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at';

/** @returns {Object} service pro operace adaptéru */
export const serviceOf = ( /** @type {Object} */ env, /** @type {Object} */ fulfilment, /** @type {Object} */ options ) => ( { env, settings: fulfilment, fetch: options.fetch } );

/** @returns {ServiceError} neočekávaná chyba jako dočasná (kód služby ji nesmí poslat zákazníkovi ani zastavit frontu) */
export const serviceError = function ( /** @type {*} */ error )
{
	if ( error instanceof ServiceError ) {
		return error;
	}
	console.error( error );
	return new ServiceError( ERROR_KINDS.TEMPORARY, shortText( error?.message ?? error ), { uncertain: true } );
};

/** @returns {Boolean} chyba, kterou opraví jen změna nastavení */
const isBlocking = ( /** @type {ServiceError} */ error ) => [ ERROR_KINDS.CREDENTIALS, ERROR_KINDS.NOT_CONFIGURED ].includes( error.kind );

/** @returns {Object} příkaz, který na chvíli zastaví volání služby */
const blockStatement = ( /** @type {Object} */ db, /** @type {String} */ message, /** @type {Number} */ time ) => db.prepare( STATE_UPSERT ).bind( BLOCK_NAME, message, time + BLOCK_SECONDS );

/** Správce opravil nastavení nebo přihlášení: služba se smí zase volat a zadržené objednávky jsou hned na řadě */
export const clearBlock = ( /** @type {Object} */ db ) => db.batch( [
	db.prepare( 'DELETE FROM shop_state WHERE name = ?' ).bind( BLOCK_NAME ),
	db.prepare( `UPDATE shop_fulfilments SET next_at = 0 WHERE state = '${ FULFILMENT_STATES.WAITING }'` ),
] );

// -----------------------------------------------------------------------------------------------------------------------------
// Stav hlášený službou

/** @returns {Promise<Map<String, String>>} stav služby → co znamená; nové stavy zapíše, ať je jde ve WordPressu nastavit */
const statusActions = async function ( /** @type {Object} */ db, /** @type {String[]} */ statuses, /** @type {Number} */ time )
{

	/** @type {Array} */
	const results = await db.batch( [
		db.prepare( `INSERT INTO shop_fulfilment_statuses ( status, seen_at ) SELECT value, ?2 FROM json_each( ?1 ) WHERE value <> '' ON CONFLICT ( status ) DO UPDATE SET seen_at = excluded.seen_at` ).bind( JSON.stringify( [ ...new Set( statuses ) ] ), time ),
		db.prepare( 'SELECT status, action FROM shop_fulfilment_statuses' ),
	] );

	return new Map( ( results[ 1 ].results ?? [] ).map( ( row ) => [ row.status, row.action ] ) );
};

/**
* Promítne zprávu služby do objednávky: stav předání, sledování zásilky, problém a stav objednávky (jen dopředu – ručně
* nastavený pozdější stav ani zrušenou objednávku nemění). O odeslání pošle zákazníkovi e-mail.
*
* @param {Object} target { stored: { row, items }, row: řádek shop_fulfilments }
* @param {Object} context { env, settings (celé nastavení), catalog|null, time, options, actions }
*/
const applyShipment = async function ( /** @type {Object} */ { stored, row }, /** @type {Object} */ shipment, /** @type {Object} */ { env, settings, catalog, time, options, actions } )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const id = stored.row.id;

	/** @type {String} */
	const action = actions.get( shipment.status ) ?? STATUS_ACTIONS.AUTO;

	/** @type {Boolean} odeslání podle zpracovaného balíku, dokud ho neurčuje některý z pojmenovaných stavů */
	const processed = action === STATUS_ACTIONS.AUTO && shipment.processed && ![ ...actions.values() ].includes( STATUS_ACTIONS.SHIPPED );

	/** @type {Boolean} */
	const active = [ FULFILMENT_STATES.WAITING, FULFILMENT_STATES.SENDING, FULFILMENT_STATES.FAILED, FULFILMENT_STATES.SENT ].includes( row.state );

	/** @type {String} */
	const problem = active && stored.row.state !== STATES.CANCELLED ? shortText( shipment.problem || ( action === STATUS_ACTIONS.PROBLEM ? shipment.status : '' ) ) : '';

	/** @type {String|null} */
	const state = !active ? null : action === STATUS_ACTIONS.DONE ? STATES.DONE : action === STATUS_ACTIONS.SHIPPED || processed ? STATES.SHIPPED : null;

	/** @type {Object[]} */
	const statements = [
		db.prepare( `UPDATE shop_fulfilments SET state = ?2, sent_at = COALESCE( sent_at, ?3 ), error = '', uncertain = 0, external_id = ?4, external_status = ?5, external_changed = ?6, tracking = ?7, problem = ?8, updated_at = ?3 WHERE order_id = ?1` )
			.bind( id, active ? FULFILMENT_STATES.SENT : row.state, time, shipment.id || row.external_id, shipment.status, shipment.changed, shipment.tracking || row.tracking, problem ),
	];

	if ( row.state !== FULFILMENT_STATES.SENT && active ) {
		statements.push( eventStatement( db, id, EVENTS.FULFILMENT, FULFILMENT_STATES.SENT, time ) );
	}
	if ( shipment.status !== '' && shipment.status !== row.external_status ) {
		statements.push( eventStatement( db, id, EVENTS.FULFILMENT_STATUS, shipment.status, time ) );
	}
	if ( active && shipment.tracking !== '' && shipment.tracking !== stored.row.tracking ) { // číslo přepsané ve WordPressu zůstane
		statements.push( db.prepare( `UPDATE shop_orders SET tracking = ?2, updated_at = MAX( updated_at + 1, ?3 ) WHERE id = ?1 AND anonymized_at IS NULL AND tracking IN ( '', ?4 )` ).bind( id, shipment.tracking, time, row.tracking ) );
	}
	await db.batch( statements );
	if ( state !== null ) {

		/** @type {String[]} */
		const from = state === STATES.DONE ? [ STATES.NEW, STATES.READY, STATES.SHIPPED ] : [ STATES.NEW, STATES.READY ];

		/** @type {Object} */
		const changed = await db.prepare( `UPDATE shop_orders SET state = ?2, shipped_at = COALESCE( shipped_at, ?3 ), ${ state === STATES.DONE ? 'done_at = ?3, ' : '' }updated_at = MAX( updated_at + 1, ?3 ) WHERE id = ?1 AND state IN ( SELECT value FROM json_each( ?4 ) )` ).bind( id, state, time, JSON.stringify( from ) ).run();

		if ( Number( changed.meta?.changes ) > 0 ) {
			await eventStatement( db, id, EVENTS.STATE, state, time ).run();
			if ( state === STATES.SHIPPED && settings.fulfilment.notify && catalog && !stored.row.anonymized_at ) {

				/** @type {Object} */
				const current = await findOrder( db, 'id', id );

				await mailCustomer( env, settings, current, catalog, EVENTS.STATE, statusMessage( current, catalog ), { ...options, time, key: `${ current.row.request_key }-shipped` } );
			}
		}
	}
	if ( problem !== '' && row.problem === '' && catalog ) {
		await notifyOwner( env, settings, stored, catalog, EVENTS.FULFILMENT, { ...options, time, key: `${ stored.row.request_key }-problem-${ time }` } );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Předání objednávky

/** @returns {String} proč objednávku předat nejde, '' = jde */
const obstacleOf = function ( /** @type {Object} */ { row }, /** @type {Object} */ fulfilment, /** @type {Boolean} */ manual )
{
	if ( row.anonymized_at ) {
		return 'Objednávka už nemá údaje zákazníka.';
	}
	if ( row.state !== STATES.NEW && row.state !== STATES.READY ) {
		return row.state === STATES.CANCELLED ? 'Objednávka je zrušená.' : 'Objednávka už je odeslaná.';
	}
	if ( row.withdrawn_at && !manual ) {
		return 'Zákazník od smlouvy odstoupil.';
	}
	if ( !fulfilment.carriers[ row.delivery_id ] ) {
		return `Doprava „${ row.delivery_name }“ nemá v Nastavení prodeje přiřazeného dopravce skladové služby.`;
	}
	return '';
};

/** @returns {Object} zásilka pro operaci send */
const shipmentRequest = function ( /** @type {Object} */ { row, items }, /** @type {Object} */ fulfilment )
{

	/** @type {Object} */
	const customer = jsonOf( row.customer, {} );

	/** @type {Object} */
	const mapping = fulfilment.carriers[ row.delivery_id ];

	return {
		number: row.number,
		createdAt: row.created_at,
		name: row.name,
		street: customer.street ?? '',
		city: customer.city ?? '',
		postcode: customer.postcode ?? '',
		country: customer.country ?? '',
		phone: customer.phone ?? '',
		email: row.email,
		carrier: mapping.carrier,
		option: mapping.option,
		branch: customer.branch?.id ?? '',
		cod: row.payment_id === PAYMENTS.COD && !row.paid_at ? { amount: row.total, currency: row.currency } : null,
		items: items.map( ( item ) => ( { code: codeOf( item ), quantity: item.quantity } ) ),
	};
};

/** @returns {Promise<Object|null>} řádek fronty */
export const readFulfilmentRow = ( /** @type {Object} */ db, /** @type {Number} */ orderId ) => db.prepare( 'SELECT * FROM shop_fulfilments WHERE order_id = ?' ).bind( orderId ).first();

/**
* Předá jednu objednávku, která je ve frontě a na řadě.
*
* @param {Object} context { env, settings, catalog|null, time, options }
* @returns {Promise<ServiceError|null>} chyba služby
*/
const sendOrder = async function ( /** @type {Object} */ context, /** @type {Number} */ orderId )
{

	const { env, settings, catalog, time, options } = context;

	/** @type {Object} */
	const db = env.DB;

	/** @type {Object} */
	const fulfilment = settings.fulfilment;

	/** @type {Object|null} */
	const row = await readFulfilmentRow( db, orderId );

	/** @type {Object|null} */
	const stored = row ? await findOrder( db, 'id', orderId ) : null;

	if ( !stored || ![ FULFILMENT_STATES.WAITING, FULFILMENT_STATES.SENDING ].includes( row.state ) || row.next_at > time ) {
		return null;
	}

	/** @type {Boolean} */
	const manual = row.manual === 1;

	/** @type {String} */
	const obstacle = obstacleOf( stored, fulfilment, manual );

	if ( obstacle !== '' && !row.uncertain ) {
		await db.batch( [
			db.prepare( `UPDATE shop_fulfilments SET state = '${ FULFILMENT_STATES.STOPPED }', error = ?2, updated_at = ?3 WHERE order_id = ?1` ).bind( orderId, obstacle, time ),
			eventStatement( db, orderId, EVENTS.FULFILMENT, FULFILMENT_STATES.STOPPED, time ),
		] );
		return null;
	}
	if ( !manual && !row.uncertain && !stored.row.paid_at && stored.row.payment_id !== PAYMENTS.COD ) { // platbu mezitím někdo odznačil
		await db.prepare( 'DELETE FROM shop_fulfilments WHERE order_id = ?' ).bind( orderId ).run();
		return null;
	}

	/** @type {Object} zámek: druhý souběžný běh už řádek v tomhle stavu nenajde */
	const locked = await db.prepare( `UPDATE shop_fulfilments SET state = '${ FULFILMENT_STATES.SENDING }', attempts = attempts + 1, uncertain = 1, next_at = ?3, updated_at = ?4 WHERE order_id = ?1 AND state = ?5 AND attempts = ?2` ).bind( orderId, row.attempts, time + SENDING_SECONDS, time, row.state ).run();

	if ( Number( locked.meta?.changes ) < 1 ) {
		return null;
	}

	/** @type {Object} */
	const service = serviceOf( env, fulfilment, options );

	/** @type {Object} */
	const operations = SERVICES[ fulfilment.provider ];

	/** @type {Boolean} zatím se nic neodeslalo, takže platí jistota z minula */
	let uncertain = row.uncertain === 1;

	try {

		/** @type {Object|null} */
		let shipment = uncertain ? await operations.find( service, stored.row.number ) : null;

		if ( !shipment ) {
			uncertain = false;
			if ( obstacle !== '' ) { // služba ji nemá a už se předávat nemá
				await db.prepare( `UPDATE shop_fulfilments SET state = '${ FULFILMENT_STATES.STOPPED }', uncertain = 0, error = ?2, updated_at = ?3 WHERE order_id = ?1` ).bind( orderId, obstacle, time ).run();
				return null;
			}
			shipment = await operations.send( service, shipmentRequest( stored, fulfilment ) );
		}
		await applyShipment( { stored, row }, shipment, { ...context, actions: await statusActions( db, [ shipment.status ], time ) } );
		return null;
	} catch ( exception ) {

		/** @type {ServiceError} */
		const error = serviceError( exception );

		/** @type {Boolean} */
		const blocking = isBlocking( error );

		/** @type {Boolean} */
		const failed = error.kind === ERROR_KINDS.REJECTED || row.attempts + 1 >= MAX_ATTEMPTS;

		await db.batch( [
			db.prepare( `UPDATE shop_fulfilments SET state = ?2, attempts = ?3, uncertain = ?4, next_at = ?5, error = ?6, updated_at = ?7 WHERE order_id = ?1` ).bind(
				orderId,
				failed ? FULFILMENT_STATES.FAILED : FULFILMENT_STATES.WAITING,
				blocking ? row.attempts : row.attempts + 1, // chybné heslo není chyba objednávky
				uncertain || error.uncertain ? 1 : 0,
				time + ( blocking ? BLOCK_SECONDS : RETRY_AFTER[ Math.min( row.attempts, RETRY_AFTER.length - 1 ) ] ),
				error.message,
				time,
			),
			...failed ? [ eventStatement( db, orderId, EVENTS.FULFILMENT, FULFILMENT_STATES.FAILED, time ) ] : [], // důvod jen ve frontě – může v něm být adresa zákazníka
			...blocking ? [ blockStatement( db, error.message, time ) ] : [],
		] );
		if ( failed && catalog ) {
			await notifyOwner( env, settings, stored, catalog, EVENTS.FULFILMENT, { ...options, time, key: `${ stored.row.request_key }-failed-${ time }` } );
		}
		return error;
	}
};

/** @returns {Promise<Object|null>} zastavené volání služby { message, until } */
export const readBlock = async function ( /** @type {Object} */ db, /** @type {Number} */ time )
{

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT value, updated_at FROM shop_state WHERE name = ? AND updated_at > ?' ).bind( BLOCK_NAME, time ).first();

	return row ? { message: row.value, until: row.updated_at } : null;
};

/** @returns {Object} příkaz, který do fronty zařadí objednávky, co se mají předat samy (orderId = jen jednu z nich) */
const enqueueStatement = function ( /** @type {Object} */ db, /** @type {Object} */ fulfilment, /** @type {Number} */ time, /** @type {Number|null} */ orderId = null )
{
	return db.prepare( `INSERT INTO shop_fulfilments ( order_id, provider, state, created_at, updated_at )
		SELECT id, ?1, '${ FULFILMENT_STATES.WAITING }', ?2, ?2 FROM shop_orders
		WHERE state = '${ STATES.NEW }' AND ${ IS_PAID } AND withdrawn_at IS NULL AND anonymized_at IS NULL
			AND delivery_id IN ( SELECT value FROM json_each( ?3 ) )
			AND created_at >= COALESCE( ( SELECT updated_at FROM shop_state WHERE name = '${ SINCE_NAME }' ), ?2 )
			AND ( ?4 IS NULL OR id = ?4 )
			AND id NOT IN ( SELECT order_id FROM shop_fulfilments )
		ORDER BY id LIMIT 100
		ON CONFLICT ( order_id ) DO NOTHING` ).bind( fulfilment.provider, time, JSON.stringify( Object.keys( fulfilment.carriers ) ), orderId );
};

/**
* Zkusí hned předat jednu objednávku – po objednávce na dobírku a po označení platby. Nic nevyhazuje, chyba zůstane ve frontě.
*/
export const dispatch = async function ( /** @type {Object} */ env, /** @type {Object|null} */ catalog, /** @type {Number} */ orderId, /** @type {Object} */ options = {} )
{

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object} */
	const { settings } = await readShopSettings( env.DB );

	if ( !isActive( settings.fulfilment ) || !settings.fulfilment.auto ) {
		return;
	}
	await enqueueStatement( env.DB, settings.fulfilment, time, orderId ).run();
	if ( !await readBlock( env.DB, time ) ) {
		await sendOrder( { env, settings, catalog, time, options }, orderId );
	}
};

/**
* Předá objednávku na přání z WordPressu – i nezaplacenou, odmítnutou nebo starší než zapnutí předávání.
*
* @returns {Promise<String>} důvod neúspěchu, '' = předaná
*/
export const dispatchManually = async function ( /** @type {Object} */ env, /** @type {Object|null} */ catalog, /** @type {Object} */ stored, /** @type {Object} */ options )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object} */
	const { settings } = await readShopSettings( db );

	/** @type {String} */
	const obstacle = !isActive( settings.fulfilment ) ? 'Expedici skladovou službou web nemá zapnutou (E-shop → Nastavení prodeje → Expedice).' : obstacleOf( stored, settings.fulfilment, true );

	if ( obstacle !== '' ) {
		return obstacle;
	}

	/** @type {Object|null} */
	const row = await readFulfilmentRow( db, stored.row.id );

	if ( row?.state === FULFILMENT_STATES.SENT ) {
		return 'Objednávka už je předaná.';
	}
	if ( row?.state === FULFILMENT_STATES.SENDING && row.next_at > time ) {
		return 'Objednávka se právě předává, za chvíli ji načtěte znovu.';
	}
	await db.prepare( `INSERT INTO shop_fulfilments ( order_id, provider, state, manual, created_at, updated_at ) VALUES ( ?1, ?2, '${ FULFILMENT_STATES.WAITING }', 1, ?3, ?3 )
		ON CONFLICT ( order_id ) DO UPDATE SET provider = excluded.provider, state = excluded.state, manual = 1, attempts = 0, next_at = 0, uncertain = CASE WHEN state = '${ FULFILMENT_STATES.CANCELLED }' THEN 0 ELSE uncertain END, sent_at = NULL, error = '', problem = '', updated_at = excluded.updated_at` ).bind( stored.row.id, settings.fulfilment.provider, time ).run();

	/** @type {ServiceError|null} */
	const error = await sendOrder( { env, settings, catalog, time, options }, stored.row.id );

	if ( !error || !isBlocking( error ) ) {
		await clearBlock( db );
	}
	return error?.message ?? '';
};

/**
* Zrušení objednávky ve službě. Nepředaná se jen vyřadí z fronty. U předané záleží na nastavení: s hodnotou stavu pro
* zrušení ji Function zruší sama, bez ní zůstane předaná a WordPress připomene, že se má zrušit ručně.
*
* @param {Boolean} confirmed člověk potvrdil, že ji ve službě zrušil sám
* @returns {Promise<String>} důvod neúspěchu, '' = vyřízeno
*/
export const cancelFulfilment = async function ( /** @type {Object} */ env, /** @type {Object} */ stored, /** @type {Boolean} */ confirmed, /** @type {Object} */ options )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object|null} */
	const row = await readFulfilmentRow( db, stored.row.id );

	/** @type {Function} */
	const finish = ( /** @type {String} */ state, /** @type {String} */ status = '' ) => db.batch( [
		db.prepare( `UPDATE shop_fulfilments SET state = ?2, error = '', problem = '', external_status = COALESCE( NULLIF( ?4, '' ), external_status ), updated_at = ?3 WHERE order_id = ?1` ).bind( stored.row.id, state, time, status ),
		eventStatement( db, stored.row.id, EVENTS.FULFILMENT, state, time ),
	] );

	if ( !row || [ FULFILMENT_STATES.STOPPED, FULFILMENT_STATES.CANCELLED ].includes( row.state ) ) {
		return '';
	}
	if ( row.state !== FULFILMENT_STATES.SENT && !row.uncertain ) {
		await finish( FULFILMENT_STATES.STOPPED );
		return '';
	}
	if ( confirmed ) {
		await finish( FULFILMENT_STATES.CANCELLED );
		return '';
	}
	if ( row.state !== FULFILMENT_STATES.SENT ) {
		return 'Skladová služba na předání této objednávky neodpověděla, takže ji možná má. Ověřte to u ní a případně ji tam zrušte.';
	}

	/** @type {Object} */
	const { settings } = await readShopSettings( db );

	if ( !isActive( settings.fulfilment ) || settings.fulfilment.cancelStatus === '' ) {
		return 'Objednávka už je předaná skladové službě. Zrušte ji i tam.';
	}

	/** @type {Object} */
	let shipment;

	try {
		shipment = await SERVICES[ settings.fulfilment.provider ].cancel( serviceOf( env, settings.fulfilment, options ), stored.row.number, settings.fulfilment.cancelStatus );
	} catch ( error ) {
		return `Zrušení ve skladové službě se nepovedlo, zrušte ji tam ručně. ${ serviceError( error ).message }`;
	}
	await finish( FULFILMENT_STATES.CANCELLED, shipment.status );
	return '';
};

// -----------------------------------------------------------------------------------------------------------------------------
// Kousky synchronizace: ( context ) → { worked: něco se volalo, more: zbývá další kousek }. context.sync si upravují samy.

/** @returns {Boolean} */
const isDue = ( /** @type {Object|undefined} */ part, /** @type {Number} */ interval, /** @type {Number} */ time ) => Boolean( part?.window ) || time >= ( Number( part?.at ) || 0 ) + interval;

/** Objednávky z fronty */
const runQueue = async function ( /** @type {Object} */ context )
{

	const { env, settings, time } = context;

	/** @type {Object} */
	const db = env.DB;

	if ( settings.fulfilment.auto ) {
		await enqueueStatement( db, settings.fulfilment, time ).run();
	}

	/** @type {Object[]} */
	const rows = ( await db.prepare( `SELECT order_id FROM shop_fulfilments WHERE state IN ( '${ FULFILMENT_STATES.WAITING }', '${ FULFILMENT_STATES.SENDING }' ) AND next_at <= ? ORDER BY next_at, order_id LIMIT ${ SEND_LIMIT + 1 }` ).bind( time ).all() ).results ?? [];

	for ( const row of rows.slice( 0, SEND_LIMIT ) ) {

		/** @type {ServiceError|null} */
		const error = await sendOrder( context, row.order_id );

		if ( error && error.kind !== ERROR_KINDS.REJECTED ) {
			throw error; // služba nejede – další objednávky by dopadly stejně
		}
	}
	return { worked: rows.length > 0, more: rows.length > SEND_LIMIT };
};

/** Zásoby: jednou denně celý sklad, mezitím jen změny */
const runStock = async function ( /** @type {Object} */ { env, settings, sync, time, service, operations } )
{

	/** @type {Object} */
	const db = env.DB;

	if ( !settings.fulfilment.stock || !isDue( sync.stock, INTERVALS.STOCK, time ) ) {
		return { worked: false, more: false };
	}

	/** @type {Object} */
	const state = sync.stock ?? {};

	/** @type {Object} */
	const window = state.window ?? { started: time, page: 1, after: time >= ( Number( state.full ) || 0 ) + INTERVALS.STOCK_FULL ? null : state.at - OVERLAP };

	/** @type {Object} */
	const result = await operations.stock( service, { after: window.after, page: window.page, size: PAGE_SIZES.STOCK } );

	/** @type {Object[]} */
	const items = result.items.filter( ( item ) => item.code !== '' );

	/** @type {Object[]} */
	const statements = items.length ? [ db.prepare( `INSERT INTO shop_stock ( code, available, stored, expected, updated_at )
		SELECT json_extract( value, '$.code' ), json_extract( value, '$.available' ), json_extract( value, '$.stored' ), json_extract( value, '$.expected' ), ?2 FROM json_each( ?1 ) WHERE true
		ON CONFLICT ( code ) DO UPDATE SET available = excluded.available, stored = excluded.stored, expected = excluded.expected, updated_at = excluded.updated_at` ).bind( JSON.stringify( items ), window.started ) ] : [];

	if ( !result.more && window.after === null ) { // zboží, které v celém skladu už není
		statements.push( db.prepare( 'DELETE FROM shop_stock WHERE updated_at < ?' ).bind( window.started ) );
	}
	if ( statements.length ) {
		await db.batch( statements );
	}
	sync.stock = result.more
		? { ...state, window: { ...window, page: window.page + 1 } }
		: { at: window.started, full: window.after === null ? window.started : state.full };
	return { worked: true, more: result.more };
};

/** Stavy předaných objednávek */
const runNews = async function ( /** @type {Object} */ context )
{

	const { env, sync, time, service, operations } = context;

	/** @type {Object} */
	const db = env.DB;

	if ( !isDue( sync.news, INTERVALS.NEWS, time ) ) {
		return { worked: false, more: false };
	}

	/** @type {Object} */
	const state = sync.news ?? {};

	/** @type {Object|null} */
	const first = state.window || state.at ? null : await db.prepare( 'SELECT MIN( sent_at ) AS at FROM shop_fulfilments' ).first();

	if ( first && !first.at ) { // ještě se nic nepředalo, není se na co ptát
		return { worked: false, more: false };
	}

	/** @type {Object} */
	const window = state.window ?? { after: ( state.at || first.at ) - OVERLAP, before: time, page: 1 };

	/** @type {Object} */
	const result = await operations.news( service, { ...window, size: PAGE_SIZES.NEWS } );

	if ( result.items.length ) {

		/** @type {Map<String, String>} */
		const actions = await statusActions( db, result.items.map( ( item ) => item.status ), time );

		/** @type {Map<String, Object>} číslo objednávky → řádek fronty; objednávky z jiných zdrojů web přeskočí */
		const rows = new Map( ( ( await db.prepare( 'SELECT shop_fulfilments.*, number FROM shop_fulfilments JOIN shop_orders ON shop_orders.id = order_id WHERE number IN ( SELECT value FROM json_each( ? ) )' ).bind( JSON.stringify( result.items.map( ( item ) => item.number ) ) ).all() ).results ?? [] ).map( ( row ) => [ row.number, row ] ) );

		for ( const shipment of result.items ) {

			/** @type {Object|undefined} */
			const row = rows.get( shipment.number );

			if ( !row || shipment.changed < row.external_changed || ( shipment.changed === row.external_changed && shipment.status === row.external_status && ( shipment.tracking === '' || shipment.tracking === row.tracking ) ) ) {
				continue; // cizí objednávka, starší zpráva nebo nic nového (období se překrývají)
			}
			await applyShipment( { stored: await findOrder( db, 'id', row.order_id ), row }, shipment, { ...context, actions } );
		}
	}
	sync.news = result.more ? { ...state, window: { ...window, page: window.page + 1 } } : { at: window.before };
	return { worked: true, more: result.more };
};

/** Vybrané dobírky */
const runPayments = async function ( /** @type {Object} */ { env, sync, time, service, operations } )
{

	/** @type {Object} */
	const db = env.DB;

	if ( !isDue( sync.payments, INTERVALS.PAYMENTS, time ) ) {
		return { worked: false, more: false };
	}

	/** @type {Object|null} nejstarší předaná dobírka, která ještě není zaplacená */
	const oldest = await db.prepare( `SELECT MIN( sent_at ) AS at FROM shop_fulfilments JOIN shop_orders ON shop_orders.id = order_id WHERE payment_id = '${ PAYMENTS.COD }' AND paid_at IS NULL AND shop_orders.state <> '${ STATES.CANCELLED }'` ).first();

	if ( !oldest?.at ) {
		sync.payments = { at: time };
		return { worked: false, more: false };
	}

	/** @type {Object[]} */
	const items = await operations.payments( service, Math.max( oldest.at, Number( sync.payments?.at ) || 0 ) - PAYMENTS_OVERLAP );

	if ( items.length ) {

		/** @type {String} */
		const json = JSON.stringify( items );

		/** @type {String} */
		const matching = `FROM shop_orders JOIN json_each( ?1 ) AS payment ON json_extract( payment.value, '$.number' ) = shop_orders.number AND json_extract( payment.value, '$.currency' ) = shop_orders.currency WHERE payment_id = '${ PAYMENTS.COD }' AND shop_orders.id IN ( SELECT order_id FROM shop_fulfilments )`;

		await db.batch( [
			db.prepare( `UPDATE shop_fulfilments SET cod_amount = ( SELECT json_extract( payment.value, '$.amount' ) ${ matching } AND shop_orders.id = shop_fulfilments.order_id LIMIT 1 ) WHERE order_id IN ( SELECT shop_orders.id ${ matching } )` ).bind( json ),
			db.prepare( `INSERT INTO shop_order_events ( order_id, type, detail, created_at ) SELECT DISTINCT shop_orders.id, '${ EVENTS.PAID }', '${ PAYMENTS.COD }', ?2 ${ matching } AND paid_at IS NULL AND json_extract( payment.value, '$.amount' ) = total` ).bind( json, time ),
			db.prepare( `UPDATE shop_orders SET paid_at = ?2, updated_at = MAX( updated_at + 1, ?2 ) WHERE paid_at IS NULL AND id IN ( SELECT shop_orders.id ${ matching } AND json_extract( payment.value, '$.amount' ) = total )` ).bind( json, time ), // jiná částka se neoznačí, WordPress na ni upozorní (cod_amount)
		] );
	}
	sync.payments = { at: time };
	return { worked: true, more: false };
};

/** Výdejní místa dopravců, jen v zemích, kam se prodává */
const runBranches = async function ( /** @type {Object} */ { env, settings, sync, time, service, operations } )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Map<String, Object>} */
	const sources = new Map( Object.values( settings.fulfilment.carriers ).filter( ( mapping ) => mapping.branches ).map( ( mapping ) => [ sourceOf( mapping ), mapping ] ) );

	/** @type {Object<String, Object>} */
	const states = Object.fromEntries( Object.entries( sync.branches ?? {} ).filter( ( [ source ] ) => sources.has( source ) ) );

	/** @type {Array[]} */
	const due = [ ...sources ].filter( ( [ source ] ) => isDue( states[ source ], INTERVALS.BRANCHES, time ) );

	sync.branches = states;
	if ( !due.length ) {
		return { worked: false, more: false };
	}

	/** @type {Array} rozdělané načítání nejdřív */
	const [ source, mapping ] = due.find( ( [ name ] ) => states[ name ]?.window ) ?? due[ 0 ];

	/** @type {Object} */
	const window = states[ source ]?.window ?? { started: time, page: 1 };

	try {

		/** @type {Object} */
		const result = await operations.branches( service, { ...mapping, page: window.page, size: PAGE_SIZES.BRANCHES } );

		/** @type {Object[]} */
		const items = result.items.filter( ( item ) => item.id !== '' && settings.fulfilment.countries.includes( item.country ) ).map( ( item ) => ( { ...item, cityKey: searchKey( item.city ), search: searchKey( `${ item.city } ${ item.name } ${ item.street }` ) } ) );

		/** @type {Object[]} */
		const statements = items.length ? [ db.prepare( `INSERT INTO shop_branches ( source, id, name, street, city, country, url, city_key, search, seen_at )
			SELECT ?2, json_extract( value, '$.id' ), json_extract( value, '$.name' ), json_extract( value, '$.street' ), json_extract( value, '$.city' ), json_extract( value, '$.country' ), json_extract( value, '$.url' ), json_extract( value, '$.cityKey' ), json_extract( value, '$.search' ), ?3 FROM json_each( ?1 ) WHERE true
			ON CONFLICT ( source, id ) DO UPDATE SET name = excluded.name, street = excluded.street, city = excluded.city, country = excluded.country, url = excluded.url, city_key = excluded.city_key, search = excluded.search, seen_at = excluded.seen_at` ).bind( JSON.stringify( items ), source, window.started ) ] : [];

		if ( !result.more ) { // zrušená výdejní místa a dopravci, kteří už v nastavení nejsou
			statements.push( db.prepare( 'DELETE FROM shop_branches WHERE ( source = ?1 AND seen_at < ?2 ) OR source NOT IN ( SELECT value FROM json_each( ?3 ) )' ).bind( source, window.started, JSON.stringify( [ ...sources.keys() ] ) ) );
		}
		if ( statements.length ) {
			await db.batch( statements );
		}
		states[ source ] = result.more ? { ...states[ source ], window: { ...window, page: window.page + 1 } } : { at: window.started };
		return { worked: true, more: result.more || due.length > 1 };
	} catch ( error ) {
		if ( error instanceof ServiceError && error.kind === ERROR_KINDS.REJECTED ) { // dopravce výdejní místa nemá nebo má jiný kód – zkusit až příště
			states[ source ] = { at: time };
		}
		throw error;
	}
};

/** @type {Function[]} v pořadí, v jakém na nich záleží */
const PARTS = Object.freeze( [ runQueue, runStock, runNews, runPayments, runBranches ] );

/** @returns {Number} kdy bude zase co dělat */
const nextTime = function ( /** @type {Object} */ sync, /** @type {Object} */ fulfilment, /** @type {Number} */ time )
{

	/** @type {Number[]} */
	const times = [ Math.max( Number( sync.news?.at ) || 0, time - 1 ) + INTERVALS.NEWS, ( Number( sync.payments?.at ) || 0 ) + INTERVALS.PAYMENTS ];

	if ( fulfilment.stock ) {
		times.push( ( Number( sync.stock?.at ) || 0 ) + INTERVALS.STOCK );
	}
	for ( const mapping of Object.values( fulfilment.carriers ).filter( ( item ) => item.branches ) ) {
		times.push( ( Number( sync.branches?.[ sourceOf( mapping ) ]?.at ) || 0 ) + INTERVALS.BRANCHES );
	}
	return Math.min( ...times );
};

/** @returns {Promise<Object>} stav synchronizace z D1 */
export const readSync = async ( /** @type {Object} */ db ) => jsonOf( await db.prepare( 'SELECT value FROM shop_state WHERE name = ?' ).bind( SYNC_NAME ).first( 'value' ), {} );

/**
* Udělá jeden kousek práce, který je na řadě.
*
* @param {Object} options time, fetch, force = načíst hned i zásoby a stavy, které ještě na řadě nejsou
* @returns {Promise<Object>} { enabled, more, busy, error, kind }
*/
export const synchronize = async function ( /** @type {Object} */ env, /** @type {Object|null} */ catalog, /** @type {Object} */ options = {} )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object} */
	const { settings } = await readShopSettings( db );

	if ( !isActive( settings.fulfilment ) ) {
		return { enabled: false, more: false, busy: false, error: '', kind: '' };
	}

	/** @type {Object|null} */
	const block = options.force ? null : await readBlock( db, time );

	if ( block ) {
		return { enabled: true, more: false, busy: false, error: block.message, kind: ERROR_KINDS.CREDENTIALS };
	}

	/** @type {String} */
	const owner = randomBase64Url( 12 );

	/** @type {Object} */
	const locked = await db.prepare( `INSERT INTO shop_state ( name, value, updated_at ) VALUES ( '${ LOCK_NAME }', ?1, ?2 ) ON CONFLICT ( name ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE shop_state.updated_at <= ?3` ).bind( owner, time + LOCK_SECONDS, time ).run();

	if ( Number( locked.meta?.changes ) < 1 ) {
		return { enabled: true, more: false, busy: true, error: '', kind: '' };
	}

	/** @type {Object} */
	const sync = await readSync( db );

	/** @type {ServiceError|null} */
	let error = null;

	/** @type {Boolean} */
	let more = false;

	if ( options.force ) {
		for ( const name of [ 'stock', 'news', 'payments' ] ) {
			if ( sync[ name ] && !sync[ name ].window ) {
				sync[ name ] = { ...sync[ name ], at: name === 'payments' ? sync[ name ].at - INTERVALS.PAYMENTS : Math.min( sync[ name ].at, time - INTERVALS.NEWS ) };
			}
		}
	}

	/** @type {Object} */
	const context = { env, settings, catalog, sync, time, options, service: serviceOf( env, settings.fulfilment, options ), operations: SERVICES[ settings.fulfilment.provider ] };

	try {
		for ( const [ index, run ] of PARTS.entries() ) {

			/** @type {Object} */
			const result = await run( context );

			if ( result.worked ) {
				more = result.more || index < PARTS.length - 1; // co je dál na řadě, ukáže další volání
				break;
			}
		}
	} catch ( exception ) {
		error = serviceError( exception );
		more = false;
	}
	if ( error ) {
		Object.assign( sync, { error: error.message, errorAt: time, next: time + PAUSE_AFTER_ERROR } );
	} else {
		Object.assign( sync, { error: '', errorAt: 0, next: more ? time : Math.max( time + 1, nextTime( sync, settings.fulfilment, time ) ), finished: time } );
	}
	await db.batch( [
		db.prepare( `INSERT INTO shop_state ( name, value, updated_at ) SELECT '${ SYNC_NAME }', ?1, ?2 WHERE EXISTS ( SELECT 1 FROM shop_state WHERE name = '${ LOCK_NAME }' AND value = ?3 ) ON CONFLICT ( name ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at` ).bind( JSON.stringify( sync ), time, owner ),
		db.prepare( `UPDATE shop_state SET updated_at = 0 WHERE name = '${ LOCK_NAME }' AND value = ?` ).bind( owner ),
		...error && isBlocking( error ) ? [ blockStatement( db, error.message, time ) ] : options.force ? [ db.prepare( `DELETE FROM shop_state WHERE name = '${ BLOCK_NAME }'` ) ] : [],
	] );
	return { enabled: true, more, busy: false, error: error?.message ?? '', kind: error?.kind ?? '' };
};

/** Práce po odpovědi z provozu webu: jen když je co dělat (jeden dotaz do D1) */
export const refresh = async function ( /** @type {Object} */ env, /** @type {Object|null} */ catalog, /** @type {Object} */ options = {} )
{

	/** @type {Number} */
	const time = options.time ?? now();

	/** @type {Object|null} */
	const row = await env.DB.prepare( `SELECT ( SELECT json_extract( value, '$.next' ) FROM shop_state WHERE name = '${ SYNC_NAME }' ) AS next, EXISTS ( SELECT 1 FROM shop_fulfilments WHERE state IN ( '${ FULFILMENT_STATES.WAITING }', '${ FULFILMENT_STATES.SENDING }' ) AND next_at <= ?1 ) AS queued FROM shop_state WHERE name = '${ SETTINGS_NAME }' AND json_extract( value, '$.fulfilment.provider' ) <> '${ FULFILMENT_PROVIDERS.NONE }'` ).bind( time ).first();

	if ( row && ( row.queued || time >= ( Number( row.next ) || 0 ) ) ) {
		await synchronize( env, catalog, options );
	}
};

/** @type {Object} co orders.js dostane přes trasu functions/api/orders.js – sám tenhle soubor nedováží */
export const fulfilment = Object.freeze( { dispatch, refresh } );

/** @returns {Promise<Object>} { failed, stuck, problems } – počty objednávek, které potřebují zásah */
export const readTrouble = async function ( /** @type {Object} */ db, /** @type {Number} */ time )
{

	/** @type {Object} */
	const row = await db.prepare( `SELECT
		COALESCE( SUM( state = '${ FULFILMENT_STATES.FAILED }' ), 0 ) AS failed,
		COALESCE( SUM( state IN ( '${ FULFILMENT_STATES.WAITING }', '${ FULFILMENT_STATES.SENDING }' ) AND created_at < ?1 ), 0 ) AS stuck,
		COALESCE( SUM( state = '${ FULFILMENT_STATES.SENT }' AND problem <> '' ), 0 ) AS problems
		FROM shop_fulfilments` ).bind( time - STUCK_AFTER ).first();

	return { failed: Number( row?.failed ) || 0, stuck: Number( row?.stuck ) || 0, problems: Number( row?.problems ) || 0 };
};

/**
* Pages Function pro POST /api/shop-fulfilment (functions/api/shop-fulfilment.js) – volá ji workflow bez tokenu: udělá jen
* práci, která je na řadě, a odpoví bez údajů o objednávkách.
*
* @param {Object} options pro testy: time (s), fetch
* @returns {Promise<Response>} { enabled, more, busy, error, failed, stuck, problems }
*/
export const handleFulfilmentRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	try {
		if ( request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'POST' } );
		}
		if ( !isCanonicalRequest( request, env ) ) {
			throw new HttpError( 403, ERRORS.WRONG_HOST, wrongHostMessage( env ) );
		}
		if ( !env.DB ) {
			throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu, viz functions/README.md).' );
		}

		/** @type {Object} */
		const data = await runAction( async () => {

			/** @type {Object|null} bez katalogu (vypnutý prodej) se jen neposílají zprávy */
			const catalog = await readCatalog( env, new URL( request.url ).origin ).catch( () => null );

			/** @type {Object} */
			const result = await synchronize( env, catalog, options );

			return {
				...result,
				error: result.error === '' || [ ERROR_KINDS.CREDENTIALS, ERROR_KINDS.NOT_CONFIGURED ].includes( result.kind ) ? result.error : 'Skladová služba teď neodpovídá podle očekávání, podrobnosti jsou ve WordPressu.', // text ze služby na veřejnou adresu nepatří
				...result.enabled ? await readTrouble( env.DB, options.time ?? now() ) : {},
			};
		} );

		return jsonResponse( data, 200, {} );
	} catch ( error ) {
		return errorResponse( error, {} );
	}
};
