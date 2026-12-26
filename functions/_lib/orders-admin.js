/**
* [2026-12-23] Objednávky e-shopu pro WordPress – /api/dashboard/orders (trasa functions/api/dashboard/orders.js). Šablona
* domdocument-template: E-shop → Objednávky a E-shop → Nastavení prodeje (\FUNCTIONS\ESHOP_SALE, modul
* js/modules/admin-shop-orders.mjs). Objednávky zakládá functions/_lib/orders.js.
*
* Objednávky mají osobní údaje zákazníků, proto jsou jen v D1 – WordPress je neukládá (jeho databáze jde do gitu), jen je
* ukáže přihlášenému administrátorovi. Prohlížeč si krátkodobý token podepsaný WordPressem (scope TOKEN_SCOPE) bere
* z admin-ajax.php a volá <projekt>.pages.dev jako ostatní API administrace (ADMIN_API_PATHS). Všechno je POST: hledané
* jméno nebo e-mail se tak nedostane do adresy ani do logů.
*
* POST { action, … } → JSON (chyba { error, message }):
*   overview { filter, search, before }          → { orders: [ … ], counts, more } – PAGE_SIZE od nejnovější
*   detail { id }                                → { order, events }
*   update { id, updatedAt, set: { state, paid, tracking, adminNote }, notify, message } → { order, events, mail }
*   resend { id }                                → znovu potvrzení objednávky → { order, events, mail }
*   anonymize { id }                             → smaže osobní údaje → { order, events }
*   delete { id }                                → smaže celou zrušenou objednávku → { deleted: true }
*   status {}                                    → { settings, updatedAt, provider, catalog, notify } pro Nastavení prodeje
*   settings { settings: { … } }                 → uloží nastavení e-mailů → jako status
*   test-email { to }                            → { mail: { ok, error } }
* [2026-12-24] expedice skladovou službou (shop-fulfilment-run.js); note = proč se to nepovedlo, '' = v pořádku:
*   fulfil { id }                                → předá objednávku skladu → { order, events, note }
*   fulfil-cancel { id, confirmed }              → zruší ji i ve skladu, confirmed = už ji tam někdo zrušil → { order, events, note }
*   fulfilment-check {}                          → zkusí přihlášení, načte projekty a dopravce → jako status + note
*   fulfilment-statuses { statuses: { název: STATUS_ACTIONS } } → co znamenají stavy služby → jako status
*   fulfilment-sync { force }                    → jeden kousek synchronizace → { more, busy, note } – volat, dokud je more
*   fulfilment-stock {}                          → { products: [ { id, name, code, unlimited, stored, expected, stock } ], counted }
*   fulfilment-products { ids: [ ID ] }          → založí zboží ve skladu, nejvýš PRODUCTS_LIMIT → { results: [ { id, note } ] }
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/orders.test.mjs. Popis: functions/README.md, „Objednávky
* e-shopu“.
*/

import { HttpError, verifySignedToken, wordpressClaims } from './dashboard.js';
import {
	ERRORS,
	EVENTS,
	PAYMENTS,
	RESPONSE_VERSION,
	SETTINGS_NAME,
	STATES,
	anonymizeStatement,
	applyRetention,
	catalogText,
	createdMessage,
	detailedError,
	errorResponse,
	eventStatement,
	findOrder,
	jsonOf,
	jsonResponse,
	lineOf,
	mailCustomer,
	now,
	orderView,
	readBody,
	readCatalog,
	readShopSettings,
	runAction,
	runAfter,
	settingsOf,
	statusMessage,
	statusOf,
	textOf,
} from './orders.js';
import { PROVIDERS, hasKey, keyVariableOf, renderEmail, sendShopEmail } from './shop-email.js';
import { FULFILMENT_STATES, SYNC_NAME, anonymizeFulfilments, codeOf, isActive, isStockCounted, readStock } from './shop-fulfilment.js';
import { CARRIERS_NAME, SERVICES, SINCE_NAME, STATUS_ACTIONS, cancelFulfilment, clearBlock, dispatch, dispatchManually, readBlock, readFulfilmentRow, readSync, readTrouble, refresh, serviceError, serviceOf, synchronize } from './shop-fulfilment-run.js';
import { EMAIL_PATTERN, METHODS as NOTIFY_METHODS, readSettings as readNotifySettings } from './upload-notify.js';

/** @type {String} \VARS\ESHOP_SALE::TOKEN_SCOPE */
export const TOKEN_SCOPE = 'ddt-shop-orders';

/** @type {Number} objednávek na stránku */
export const PAGE_SIZE = 50;

/** @type {Number} zboží zakládaného ve skladu na jeden požadavek */
export const PRODUCTS_LIMIT = 5;

/** @type {String} objednávka čeká na převod */
const WAITING = `state = '${ STATES.NEW }' AND paid_at IS NULL AND payment_id = '${ PAYMENTS.TRANSFER }'`;

/** @type {String} [2026-12-24] objednávku má skladová služba */
const HANDED = `shop_orders.id IN ( SELECT order_id FROM shop_fulfilments WHERE state = '${ FULFILMENT_STATES.SENT }' )`;

/** @type {String} [2026-12-24] expedice potřebuje zásah: odmítnutá nebo dlouho nepředaná, problém u služby, zrušená jen tady, jiná dobírka */
const TROUBLE = `EXISTS ( SELECT 1 FROM shop_fulfilments AS handed WHERE handed.order_id = shop_orders.id AND (
	handed.state = '${ FULFILMENT_STATES.FAILED }'
	OR ( handed.state IN ( '${ FULFILMENT_STATES.WAITING }', '${ FULFILMENT_STATES.SENDING }' ) AND handed.attempts > 3 )
	OR ( handed.state = '${ FULFILMENT_STATES.SENT }' AND ( shop_orders.state = '${ STATES.CANCELLED }' OR ( handed.problem <> '' AND shop_orders.state <> '${ STATES.DONE }' ) ) )
	OR ( handed.cod_amount <> shop_orders.total AND shop_orders.paid_at IS NULL )
) )`;

/** @type {Object<String, String>} filtry výpisu → podmínka SQL (bez hodnot z požadavku) */
export const FILTERS = Object.freeze( {
	open: `state NOT IN ( '${ STATES.DONE }', '${ STATES.CANCELLED }' )`,
	waiting: WAITING,
	todo: `state = '${ STATES.NEW }' AND NOT ( ${ WAITING } ) AND NOT ( ${ HANDED } )`, // zaplacené nebo placené při převzetí – připravit
	handed: `state IN ( '${ STATES.NEW }', '${ STATES.READY }' ) AND ${ HANDED }`, // [2026-12-24] připravuje je skladová služba
	trouble: TROUBLE, // [2026-12-24]
	sent: `state IN ( '${ STATES.READY }', '${ STATES.SHIPPED }' )`,
	withdrawn: `withdrawn_at IS NOT NULL AND state <> '${ STATES.CANCELLED }'`,
	done: `state = '${ STATES.DONE }'`,
	cancelled: `state = '${ STATES.CANCELLED }'`,
	all: '1 = 1',
} );

/** @type {Object<String, String>} nový stav → sloupec s jeho časem */
const STATE_COLUMNS = Object.freeze( { [ STATES.READY ]: 'ready_at', [ STATES.SHIPPED ]: 'shipped_at', [ STATES.DONE ]: 'done_at', [ STATES.CANCELLED ]: 'cancelled_at' } );

/** @returns {HttpError} */
const invalid = ( /** @type {String} */ message ) => new HttpError( 400, ERRORS.INVALID_REQUEST, message );

/** @returns {Promise<Object>} { row, items } – jinak ORDER_NOT_FOUND */
const requireOrder = async function ( /** @type {Object} */ db, /** @type {*} */ id )
{

	/** @type {Object|null} */
	const stored = Number.isInteger( id ) && id > 0 ? await findOrder( db, 'id', id ) : null;

	if ( !stored ) {
		throw new HttpError( 404, ERRORS.ORDER_NOT_FOUND, 'Objednávka neexistuje.' );
	}
	return stored;
};

/** @returns {Promise<Object>} { version, order, events } – detail objednávky s interními údaji */
const detailOf = async function ( /** @type {Object} */ db, /** @type {Object} */ stored, /** @type {Object} */ catalog, /** @type {Number} */ time )
{

	/** @type {Object[]} */
	const events = ( await db.prepare( 'SELECT type, detail, created_at FROM shop_order_events WHERE order_id = ? ORDER BY id' ).bind( stored.row.id ).all() ).results ?? [];

	/** @type {Object|null} [2026-12-24] */
	const handed = await readFulfilmentRow( db, stored.row.id );

	/** @type {Object} */
	const { fulfilment } = ( await readShopSettings( db ) ).settings;

	return {
		version: RESPONSE_VERSION,
		order: {
			id: stored.row.id,
			...orderView( stored, catalog, time ),
			adminNote: stored.row.admin_note,
			readyAt: stored.row.ready_at ?? null,
			doneAt: stored.row.done_at ?? null,
			cancelledAt: stored.row.cancelled_at ?? null,
			token: stored.row.anonymized_at ? '' : stored.row.token, // odkaz na stránku objednávky pro zákazníka
			fulfilment: handed ? {
				state: handed.state,
				error: handed.error,
				nextAt: handed.state === FULFILMENT_STATES.WAITING && handed.error !== '' ? handed.next_at : null,
				sentAt: handed.sent_at ?? null,
				id: handed.external_id,
				status: handed.external_status,
				problem: handed.problem,
				codAmount: handed.cod_amount ?? null,
			} : null,
			fulfilmentReady: isActive( fulfilment ) && Object.hasOwn( fulfilment.carriers, stored.row.delivery_id ), // jde ji předat skladu?
			fulfilmentCancel: isActive( fulfilment ) && fulfilment.cancelStatus !== '', // umí ji web ve skladu i zrušit?
		},
		events: events.map( ( event ) => ( { type: event.type, detail: event.detail, at: event.created_at } ) ),
	};
};

/** @returns {Promise<Object>} výpis objednávek */
const overview = async function ( { env, body, time, origin, options } )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {String} */
	const filter = Object.hasOwn( FILTERS, String( body.filter ) ) ? body.filter : 'open';

	/** @type {String} */
	const search = lineOf( body.search, 100 );

	/** @type {String[]} */
	const conditions = [ FILTERS[ filter ] ];

	/** @type {Array} */
	const values = [];

	if ( search !== '' ) {
		values.push( search );
		conditions.push( `instr( lower( number || ' ' || name || ' ' || email ), lower( ?1 ) ) > 0` ); // [2026-12-24] LIKE má v D1 vzor nejvýš 50 bajtů, dlouhý e-mail by skončil chybou
	}
	if ( Number.isInteger( body.before ) && body.before > 0 ) {
		values.push( body.before );
		conditions.push( `id < ?${ values.length }` );
	}

	/** @type {Array} */
	const [ list, counts ] = await db.batch( [
		db.prepare( `SELECT shop_orders.*, ( SELECT SUM( quantity ) FROM shop_order_items WHERE order_id = shop_orders.id ) AS pieces,
			( SELECT type FROM shop_order_events WHERE order_id = shop_orders.id AND type IN ( '${ EVENTS.EMAIL }', '${ EVENTS.EMAIL_FAILED }' ) ORDER BY id DESC LIMIT 1 ) AS last_mail,
			( SELECT state FROM shop_fulfilments WHERE order_id = shop_orders.id ) AS handed, ${ TROUBLE } AS trouble
			FROM shop_orders WHERE ${ conditions.map( ( condition ) => `( ${ condition } )` ).join( ' AND ' ) } ORDER BY id DESC LIMIT ${ PAGE_SIZE + 1 }` ).bind( ...values ),
		db.prepare( `SELECT ${ Object.entries( FILTERS ).map( ( [ name, condition ] ) => `COALESCE( SUM( CASE WHEN ${ condition } THEN 1 ELSE 0 END ), 0 ) AS "${ name }"` ).join( ', ' ) } FROM shop_orders` ),
	] );

	/** @type {Object[]} */
	const rows = list.results ?? [];

	return {
		data: {
			version: RESPONSE_VERSION,
			filter,
			orders: rows.slice( 0, PAGE_SIZE ).map( ( row ) => ( {
				id: row.id,
				number: row.number,
				status: statusOf( row ),
				paid: Boolean( row.paid_at ),
				createdAt: row.created_at,
				dueAt: row.due_at ?? null,
				name: row.name,
				total: row.total,
				currency: row.currency,
				pieces: Number( row.pieces ) || 0,
				delivery: row.delivery_name,
				payment: row.payment_name,
				withdrawn: Boolean( row.withdrawn_at ),
				mailFailed: row.last_mail === EVENTS.EMAIL_FAILED,
				anonymized: Boolean( row.anonymized_at ),
				fulfilment: row.handed ?? null,
				trouble: Boolean( row.trouble ),
			} ) ),
			more: rows.length > PAGE_SIZE,
			counts: Object.fromEntries( Object.keys( FILTERS ).map( ( name ) => [ name, Number( counts.results?.[ 0 ]?.[ name ] ) || 0 ] ) ),
		},
		after: async () => {
			await applyRetention( db, ( await readShopSettings( db ) ).settings, time );
			await refresh( env, await readCatalog( env, origin ).catch( () => null ), { ...options, time } );
		},
	};
};

/** @returns {Promise<Object>} změna objednávky, případně se zprávou zákazníkovi */
const update = async function ( { env, body, time, catalog, options } )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Object} */
	const { row } = await requireOrder( db, body.id );

	/** @type {Object} */
	const set = body.set && typeof body.set === 'object' && !Array.isArray( body.set ) ? body.set : {};

	/** @type {String} */
	const statusBefore = statusOf( row );

	/** @type {Object<String, *>} */
	const changes = {};

	/** @type {Array} */
	const events = [];

	if ( body.updatedAt !== row.updated_at ) {
		throw detailedError( 409, 'order-changed', 'Objednávku mezitím změnil někdo jiný (nebo zákazník). Načtěte ji znovu.' );
	}
	if ( set.state !== undefined ) {
		if ( !Object.values( STATES ).includes( set.state ) ) {
			throw invalid( 'Neznámý stav objednávky.' );
		}
		if ( set.state !== row.state ) {
			changes.state = set.state;
			for ( const [ state, column ] of Object.entries( STATE_COLUMNS ) ) {
				if ( state === set.state ) {
					changes[ column ] = time;
				}
			}
			if ( set.state === STATES.NEW ) { // vrácení omylem změněného stavu
				Object.assign( changes, { ready_at: null, shipped_at: null, done_at: null, cancelled_at: null } );
			} else if ( set.state !== STATES.CANCELLED ) {
				changes.cancelled_at = null;
			}
			events.push( [ EVENTS.STATE, set.state ] );
		}
	}
	if ( set.paid !== undefined && Boolean( set.paid ) !== Boolean( row.paid_at ) ) {
		changes.paid_at = set.paid ? time : null;
		events.push( [ set.paid ? EVENTS.PAID : EVENTS.UNPAID, '' ] );
	}
	if ( set.tracking !== undefined && lineOf( set.tracking, 300 ) !== row.tracking ) {
		changes.tracking = lineOf( set.tracking, 300 );
		events.push( [ EVENTS.TRACKING, '' ] );
	}
	if ( set.adminNote !== undefined && textOf( set.adminNote, 2000 ) !== row.admin_note ) {
		changes.admin_note = textOf( set.adminNote, 2000 );
		events.push( [ EVENTS.NOTE, '' ] );
	}

	/** @type {String[]} */
	const columns = Object.keys( changes );

	if ( columns.length ) {
		await db.batch( [
			db.prepare( `UPDATE shop_orders SET ${ columns.map( ( column ) => column + ' = ?' ).join( ', ' ) }, updated_at = ? WHERE id = ?` ).bind( ...columns.map( ( column ) => changes[ column ] ), Math.max( time, row.updated_at + 1 ), row.id ),
			...events.map( ( [ type, detail ] ) => eventStatement( db, row.id, type, detail, time ) ),
		] );
	}

	/** @type {Object} */
	let stored = await findOrder( db, 'id', row.id );

	/** @type {Object|null} */
	let mail = null;

	if ( body.notify === true && !stored.row.anonymized_at && ( statusOf( stored.row ) !== statusBefore || textOf( body.message, 2000 ) !== '' ) ) {
		mail = await mailCustomer( env, ( await readShopSettings( db ) ).settings, stored, catalog, EVENTS.STATE, statusMessage( stored, catalog, textOf( body.message, 2000 ) ), { ...options, time, key: `${ stored.row.request_key }-${ stored.row.updated_at }` } );
	}

	/** @type {String} [2026-12-24] co se nepovedlo ve skladové službě */
	let note = '';

	if ( changes.state === STATES.CANCELLED ) {
		note = await cancelFulfilment( env, stored, false, { ...options, time } );
	} else if ( changes.paid_at ) { // zaplacenou předat hned; neúspěch zůstane ve frontě a je vidět u objednávky
		await dispatch( env, realCatalog( catalog ), row.id, { ...options, time } );
		stored = await findOrder( db, 'id', row.id );
	}
	return { data: { ...await detailOf( db, stored, catalog, time ), mail, note } };
};

/** @returns {Object|null} katalog nasazeného webu, null = web ho nemá a texty zpráv chybí */
const realCatalog = ( /** @type {Object} */ catalog ) => catalog === EMPTY_CATALOG ? null : catalog;

/** @returns {Promise<Object>} [2026-12-24] stav expedice pro Nastavení prodeje – bez přihlašovacích údajů */
const fulfilmentReport = async function ( /** @type {Object} */ env, /** @type {Object} */ fulfilment, /** @type {Number} */ time )
{
	if ( !isActive( fulfilment ) ) {
		return null;
	}

	/** @type {Object} */
	const db = env.DB;

	/** @type {Object} */
	const sync = await readSync( db );

	/** @type {Array} */
	const [ statuses, counts, cached ] = await db.batch( [
		db.prepare( 'SELECT status, action FROM shop_fulfilment_statuses ORDER BY status' ),
		db.prepare( 'SELECT ( SELECT COUNT(*) FROM shop_stock ) AS stock, ( SELECT COUNT(*) FROM shop_branches ) AS branches' ),
		db.prepare( 'SELECT value, updated_at FROM shop_state WHERE name = ?' ).bind( CARRIERS_NAME ),
	] );

	return {
		missing: SERVICES[ fulfilment.provider ].missingVariables( env ),
		block: await readBlock( db, time ),
		error: sync.error ?? '',
		errorAt: sync.errorAt || null,
		finishedAt: sync.finished || null,
		stockAt: sync.stock?.at || null,
		stockCount: Number( counts.results?.[ 0 ]?.stock ) || 0,
		branchesCount: Number( counts.results?.[ 0 ]?.branches ) || 0,
		statuses: statuses.results ?? [],
		service: cached.results?.length ? { ...jsonOf( cached.results[ 0 ].value, {} ), at: cached.results[ 0 ].updated_at } : null, // { projects, carriers, successCode, at }
		trouble: await readTrouble( db, time ),
	};
};

/** @returns {Promise<Object>} stav pro Nastavení prodeje – bez klíčů služeb */
const statusReport = async function ( /** @type {Object} */ env, /** @type {String} */ origin, /** @type {Number} */ time )
{

	/** @type {Object} */
	const { settings, updatedAt } = await readShopSettings( env.DB );

	/** @type {Object|null} */
	const catalog = await readCatalog( env, origin ).catch( ( error ) => {
		if ( error instanceof HttpError ) {
			return null;
		}
		throw error;
	} );

	/** @type {Object|null} */
	const notify = await readNotifySettings( env.DB ).catch( () => null );

	return {
		version: RESPONSE_VERSION,
		settings,
		updatedAt: updatedAt || null,
		keys: Object.fromEntries( Object.values( PROVIDERS ).filter( ( provider ) => provider !== PROVIDERS.NONE ).map( ( provider ) => [ provider, { variable: keyVariableOf( provider ), present: hasKey( env, provider ) } ] ) ),
		catalog: catalog ? { products: Object.keys( catalog.products ).length, currency: catalog.currency, revision: catalog.revision ?? '' } : null,
		notifyMethod: notify?.method ?? NOTIFY_METHODS.NONE,
		fulfilment: await fulfilmentReport( env, settings.fulfilment, time ),
	};
};

/** @returns {Object} ověřené nastavení z WordPressu */
const checkSettings = function ( /** @type {*} */ value, /** @type {String} */ account )
{

	/** @type {Object} */
	const settings = settingsOf( { ...value && typeof value === 'object' ? value : {}, account } );

	/** @type {Object<String, String>} */
	const emails = { sender: 'E-mail odesílatele', replyTo: 'E-mail pro odpovědi', ownerEmail: 'E-mail pro oznámení o objednávkách' };

	for ( const [ name, label ] of Object.entries( emails ) ) {
		settings[ name ] = settings[ name ].trim();
		if ( settings[ name ] !== '' && !EMAIL_PATTERN.test( settings[ name ] ) ) {
			throw invalid( `${ label } není platná adresa.` );
		}
	}
	if ( settings.provider !== PROVIDERS.NONE && settings.sender === '' ) {
		throw invalid( 'Chybí e-mail odesílatele.' );
	}
	if ( settings.adminUrl !== '' && !/^https?:\/\/[^\s"<>]{1,500}$/.test( settings.adminUrl ) ) {
		throw invalid( 'Adresa administrace není platná.' );
	}
	settings.senderName = lineOf( settings.senderName, 70 );
	if ( isActive( settings.fulfilment ) && settings.fulfilment.endpoint !== String( value.fulfilment.endpoint ?? '' ).trim() ) { // [2026-12-24]
		throw invalid( 'Adresa rozhraní nepatří skladové službě.' ); // chybějící projekt nevadí – jejich nabídku načte až fulfilment-check
	}
	return settings;
};

/** @returns {Promise<void>} [2026-12-24] uloží nastavení a po změně expedice zahodí, co s ní už nesouhlasí */
const saveSettings = async function ( /** @type {Object} */ db, /** @type {Object} */ settings, /** @type {Number} */ time )
{

	/** @type {Object} */
	const before = ( await readShopSettings( db ) ).settings.fulfilment;

	/** @type {Object} */
	const after = settings.fulfilment;

	/** @type {Boolean} */
	const anotherAccount = [ 'provider', 'endpoint', 'project' ].some( ( name ) => before[ name ] !== after[ name ] );

	/** @type {String} */
	const upsert = 'INSERT INTO shop_state ( name, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( name ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at';

	await db.batch( [
		db.prepare( upsert ).bind( SETTINGS_NAME, JSON.stringify( settings ), time ),
		...isActive( after ) && after.auto && ( !before.auto || before.provider !== after.provider ) ? [ db.prepare( upsert ).bind( SINCE_NAME, '', time ) ] : [], // dřívější objednávky se samy nepošlou
		...anotherAccount
			? [ db.prepare( 'DELETE FROM shop_state WHERE name IN ( ?1, ?2 )' ).bind( SYNC_NAME, CARRIERS_NAME ), db.prepare( 'DELETE FROM shop_stock' ) ]
			: [ db.prepare( `UPDATE shop_state SET value = json_set( ${ after.stock && !before.stock ? `json_remove( value, '$.stock' )` : 'value' }, '$.next', 0 ) WHERE name = ?` ).bind( SYNC_NAME ) ], // zásoby z doby před vypnutím neplatí
	] );
	await clearBlock( db );
};

/** @returns {Promise<Object>} { service, operations } zvolené skladové služby */
const requireService = async function ( /** @type {Object} */ env, /** @type {Object} */ options )
{

	/** @type {Object} */
	const { fulfilment } = ( await readShopSettings( env.DB ) ).settings;

	if ( !isActive( fulfilment ) ) {
		throw new HttpError( 409, ERRORS.INVALID_REQUEST, 'Web zatím nemá nastavení expedice. Pošlete ho tlačítkem „Poslat nastavení na Cloudflare“.' );
	}
	return { service: serviceOf( env, fulfilment, options ), operations: SERVICES[ fulfilment.provider ] };
};

/** @type {Object<String, Function>} akce → ( { env, body, time, claims, catalog, origin, options } ) → { data, after } */
const ACTIONS = {
	overview,
	update,
	detail: async ( { env, body, time, catalog } ) => ( { data: await detailOf( env.DB, await requireOrder( env.DB, body.id ), catalog, time ) } ),
	resend: async ( { env, body, time, catalog, options } ) => {

		/** @type {Object} */
		const stored = await requireOrder( env.DB, body.id );

		if ( stored.row.anonymized_at ) {
			throw invalid( 'Objednávka už nemá osobní údaje, zprávu není kam poslat.' );
		}

		/** @type {Object} */
		const mail = await mailCustomer( env, ( await readShopSettings( env.DB ) ).settings, stored, catalog, EVENTS.CREATED, createdMessage( stored, catalog, time ), { ...options, time, key: crypto.randomUUID() } );

		return { data: { ...await detailOf( env.DB, stored, catalog, time ), mail } };
	},
	anonymize: async ( { env, body, time, catalog } ) => {

		/** @type {Object} */
		const { row } = await requireOrder( env.DB, body.id );

		if ( ![ STATES.DONE, STATES.CANCELLED ].includes( row.state ) ) {
			throw new HttpError( 409, ERRORS.INVALID_REQUEST, 'Osobní údaje jde smazat jen u vyřízené nebo zrušené objednávky.' );
		}
		await env.DB.batch( [ anonymizeStatement( env.DB, 'id = ?2', [ row.id ], time ), eventStatement( env.DB, row.id, EVENTS.ANONYMIZED, '', time ), anonymizeFulfilments( env.DB ) ] );
		return { data: await detailOf( env.DB, await requireOrder( env.DB, row.id ), catalog, time ) };
	},
	delete: async ( { env, body } ) => {

		/** @type {Object} */
		const { row } = await requireOrder( env.DB, body.id );

		if ( row.state !== STATES.CANCELLED ) {
			throw new HttpError( 409, ERRORS.INVALID_REQUEST, 'Smazat jde jen zrušená objednávka.' );
		}
		if ( ( await readFulfilmentRow( env.DB, row.id ) )?.state === FULFILMENT_STATES.SENT ) { // jinak by se ztratila připomínka, že ji sklad ještě má
			throw new HttpError( 409, ERRORS.INVALID_REQUEST, 'Objednávku má pořád skladová služba. Zrušte ji nejdřív tam.' );
		}
		await env.DB.batch( [ 'shop_order_items', 'shop_order_events', 'shop_fulfilments' ].map( ( table ) => env.DB.prepare( `DELETE FROM ${ table } WHERE order_id = ?` ).bind( row.id ) ).concat( env.DB.prepare( 'DELETE FROM shop_orders WHERE id = ?' ).bind( row.id ) ) );
		return { data: { version: RESPONSE_VERSION, deleted: true } };
	},
	status: async ( { env, origin, time } ) => ( { data: await statusReport( env, origin, time ) } ),
	settings: async ( { env, body, time, claims, origin } ) => {

		/** @type {Object} */
		const settings = checkSettings( body.settings, claims.account );

		await saveSettings( env.DB, settings, time );
		return { data: await statusReport( env, origin, time ) };
	},
	fulfil: async ( { env, body, time, catalog, options } ) => {

		/** @type {String} */
		const note = await dispatchManually( env, realCatalog( catalog ), await requireOrder( env.DB, body.id ), { ...options, time } );

		return { data: { ...await detailOf( env.DB, await requireOrder( env.DB, body.id ), catalog, time ), note } };
	},
	'fulfil-cancel': async ( { env, body, time, catalog, options } ) => {

		/** @type {String} */
		const note = await cancelFulfilment( env, await requireOrder( env.DB, body.id ), body.confirmed === true, { ...options, time } );

		return { data: { ...await detailOf( env.DB, await requireOrder( env.DB, body.id ), catalog, time ), note } };
	},
	'fulfilment-check': async ( { env, time, origin, options } ) => {

		/** @type {Object} */
		const { service, operations } = await requireService( env, options );

		/** @type {String} */
		let note = '';

		try {

			/** @type {Object} */
			const { projects, successCode } = await operations.projects( service );

			/** @type {Object[]} */
			const carriers = await operations.carriers( service );

			await env.DB.prepare( 'INSERT INTO shop_state ( name, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( name ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at' ).bind( CARRIERS_NAME, JSON.stringify( { projects, carriers, successCode } ), time ).run();
			await clearBlock( env.DB );
		} catch ( error ) {
			note = serviceError( error ).message;
		}
		return { data: { ...await statusReport( env, origin, time ), note } };
	},
	'fulfilment-statuses': async ( { env, body, origin, time } ) => {

		/** @type {Object[]} */
		const list = Object.entries( body.statuses && typeof body.statuses === 'object' ? body.statuses : {} ).filter( ( [ , action ] ) => Object.values( STATUS_ACTIONS ).includes( action ) ).map( ( [ status, action ] ) => ( { status, action } ) );

		await env.DB.prepare( `UPDATE shop_fulfilment_statuses SET action = ( SELECT json_extract( value, '$.action' ) FROM json_each( ?1 ) WHERE json_extract( value, '$.status' ) = shop_fulfilment_statuses.status ) WHERE status IN ( SELECT json_extract( value, '$.status' ) FROM json_each( ?1 ) )` ).bind( JSON.stringify( list ) ).run();
		return { data: await statusReport( env, origin, time ) };
	},
	'fulfilment-sync': async ( { env, body, time, catalog, options } ) => {
		await requireService( env, options );

		/** @type {Object} */
		const { more, busy, error } = await synchronize( env, realCatalog( catalog ), { ...options, time, force: body.force === true } );

		return { data: { version: RESPONSE_VERSION, more, busy, note: error } };
	},
	'fulfilment-stock': async ( { env, time, catalog } ) => {

		/** @type {Object} */
		const { settings } = await readShopSettings( env.DB );

		/** @type {Object} */
		const sync = await readSync( env.DB );

		/** @type {Object[]} */
		const products = Object.entries( catalog.products ).map( ( [ id, product ] ) => ( { id: Number( id ), name: product.name, code: codeOf( { product: id, sku: product.sku } ), unlimited: product.unlimited === true } ) );

		/** @type {Map<String, Object>} */
		const known = new Map( ( ( await env.DB.prepare( 'SELECT code, stored, expected FROM shop_stock WHERE code IN ( SELECT value FROM json_each( ? ) )' ).bind( JSON.stringify( products.map( ( product ) => product.code ) ) ).all() ).results ?? [] ).map( ( row ) => [ row.code, row ] ) );

		/** @type {Map<String, Number>} */
		const stock = await readStock( env.DB, sync, [ ...known.keys() ], time );

		return { data: { version: RESPONSE_VERSION, counted: isStockCounted( catalog, { settings: settings.fulfilment, sync } ), products: products.map( ( product ) => ( { ...product, stored: known.get( product.code )?.stored ?? null, expected: known.get( product.code )?.expected ?? null, stock: stock.get( product.code ) ?? null } ) ) } };
	},
	'fulfilment-products': async ( { env, body, catalog, options } ) => {

		/** @type {Object} */
		const { service, operations } = await requireService( env, options );

		/** @type {String[]} */
		const ids = ( Array.isArray( body.ids ) ? body.ids : [] ).map( String ).filter( ( id ) => Object.hasOwn( catalog.products, id ) ).slice( 0, PRODUCTS_LIMIT );

		/** @type {Object[]} */
		const results = [];

		/** @type {Number|undefined} */
		let successCode = jsonOf( await env.DB.prepare( 'SELECT value FROM shop_state WHERE name = ?' ).bind( CARRIERS_NAME ).first( 'value' ), {} ).successCode;

		for ( const id of ids ) {

			/** @type {Object} */
			const product = catalog.products[ id ];

			/** @type {String} */
			let note = '';

			try {
				successCode ??= ( await operations.projects( service ) ).successCode;
				await operations.updateProduct( service, { code: codeOf( { product: id, sku: product.sku } ), name: product.name, barcode: product.ean ?? '', unit: service.settings.unit }, successCode );
			} catch ( error ) {
				note = serviceError( error ).message;
			}
			results.push( { id: Number( id ), note } );
		}
		return { data: { version: RESPONSE_VERSION, results } };
	},
	'test-email': async ( { env, body, catalog, options } ) => {

		/** @type {String} */
		const to = lineOf( body.to, 254 );

		if ( !EMAIL_PATTERN.test( to ) ) {
			throw invalid( 'Zadejte platnou adresu, kam zkušební e-mail poslat.' );
		}

		/** @type {String} */
		const subject = catalogText( catalog, 'mailTestSubject' );

		return { data: { version: RESPONSE_VERSION, mail: await sendShopEmail( env, ( await readShopSettings( env.DB ) ).settings, { to, subject, ...renderEmail( subject, [ { text: catalogText( catalog, 'mailTestText' ) }, { note: catalog.sellerText ?? '' } ], catalog.locale ), key: crypto.randomUUID() }, options ) } };
	},
};

/** @type {Set<String>} akce, které jdou i bez katalogu (prodej ještě není nasazený nebo je vypnutý) */
const WITHOUT_CATALOG = new Set( [ 'overview', 'delete', 'status', 'settings', 'fulfilment-check', 'fulfilment-statuses' ] );

/** @type {Object} náhradní katalog pro staré objednávky, když je prodej vypnutý – jen pro zobrazení ve WordPressu */
const EMPTY_CATALOG = Object.freeze( { locale: 'cs-CZ', timeZone: 'Europe/Prague', withdrawalDays: 0, texts: {}, deliveries: [], payments: [], products: {} } );

/**
* Pages Function pro /api/dashboard/orders (functions/api/dashboard/orders.js).
*
* @param {Object} options pro testy: time (s), fetch
* @returns {Promise<Response>}
*/
export const handleAdminRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	/** @type {Object} bez cookies – bez platného tokenu nic nevydá ani nezmění */
	const cors = { 'Access-Control-Allow-Origin': '*' };

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' } } );
		}
		if ( request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}
		if ( !env.DB ) {
			throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu, viz functions/README.md).' );
		}

		/** @type {String} */
		const origin = new URL( request.url ).origin;

		/** @type {Number} */
		const time = options.time ?? now();

		/** @type {Object} */
		const claims = wordpressClaims( await verifySignedToken( match[ 1 ], env.WORDPRESS_PUBLIC_KEY, origin, time, TOKEN_SCOPE ) );

		/** @type {Object} */
		const body = await readBody( request );

		/** @type {String} */
		const name = String( body.action );

		if ( !Object.hasOwn( ACTIONS, name ) ) {
			throw invalid( 'Neznámá akce.' );
		}

		/** @type {Object} */
		const result = await runAction( async () => {

			/** @type {Object} */
			let catalog = EMPTY_CATALOG;

			if ( !WITHOUT_CATALOG.has( name ) ) {
				try {
					catalog = await readCatalog( env, origin );
				} catch ( error ) {
					if ( !( error instanceof HttpError ) || name === 'resend' || name === 'test-email' || body.notify === true ) { // zpráva zákazníkovi bez textů z katalogu nejde
						throw error;
					}
				}
			}
			return ACTIONS[ name ]( { env, body, time, claims, catalog, origin, options } );
		} );

		await runAfter( context, result.after );
		return jsonResponse( result.data, 200, cors );
	} catch ( error ) {
		return errorResponse( error, cors );
	}
};
