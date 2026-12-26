/**
* [2026-12-24] Expedice objednávek e-shopu – společná část: nastavení z WordPressu, zásoby a výdejní místa v D1 (migrace
* 0018). Potřebuje ji functions/_lib/orders.js při objednávce, proto se odsud nic nikam neposílá a orders.js se odsud
* nedováží. Předávání objednávek, stavy a synchronizaci dělá shop-fulfilment-run.js, rozhraní služby je ve
* shop-shipmall.js.
*
* Zásoby (volba „Používat i sklad“ v E-shop → Nastavení prodeje → Expedice):
* - zapnutá: koupit jde tolik kusů, kolik jich má služba volných, bez kusů v objednávkách, o kterých služba ještě neví
*   (nepředané, nebo předané až po posledním načtení zásob). Nezaplacený převod kusy drží do splatnosti a DUE_GRACE.
*   Zboží, které služba nezná, má 0 kusů. Produkt s dostupností „Předobjednávka“ a podobnou jde koupit bez omezení
*   (v katalogu unlimited).
* - vypnutá, nebo zásoby ještě nikdo nenačetl: platí ruční dostupnost z WordPressu.
* Počítá se při objednávce znovu a ve stejné transakci, ve které objednávka vzniká, takže poslední kus koupí jen jeden.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/fulfilment.test.mjs. Popis: functions/README.md, „Expedice
* objednávek“.
*/

import { SHIPMALL_ENDPOINT_PATTERN } from './shop-shipmall.js';

/** @type {Object<String, String>} kdo objednávky expeduje (\VARS\ESHOP_SALE::FULFILMENT_…) */
export const FULFILMENT_PROVIDERS = Object.freeze( { NONE: 'none', SHIPMALL: 'shipmall' } );

/** @type {Object<String, String>} stavy předání (shop_fulfilments.state) */
export const FULFILMENT_STATES = Object.freeze( {
	WAITING: 'waiting', // ve frontě, případně čeká na další pokus
	SENDING: 'sending', // právě se odesílá
	SENT: 'sent', // služba ji přijala
	FAILED: 'failed', // služba ji odmítla, čeká na člověka
	STOPPED: 'stopped', // nepředaná a předávat se nebude (zrušená objednávka, odstoupení)
	CANCELLED: 'cancelled', // předaná a ve službě zrušená
} );

/** @type {String} řádek shop_state se stavem synchronizace: { stock: { at, full, window }, news, payments, branches, next, error… } */
export const SYNC_NAME = 'fulfilment_sync';

/** @type {Number} s – jak dlouho po splatnosti nezaplacená objednávka ještě drží zboží */
export const DUE_GRACE = 3 * 86400;

/** @type {Number} s – služba kusy nové objednávky odečte ze zásob až po chvíli */
const SETTLE = 300;

/** @type {Number} výdejních míst v jedné odpovědi */
export const BRANCHES_LIMIT = 20;

/** @type {Number} slov hledání výdejního místa, na která se bere ohled */
const SEARCH_WORDS = 5;

/** @type {String} kód zboží položky objednávky v SQL – stejné pravidlo jako codeOf() */
const ITEM_CODE = `CASE WHEN booked_item.sku = '' THEN CAST( booked_item.product AS TEXT ) ELSE booked_item.sku END`;

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení

/** @returns {Object} ošetřené nastavení expedice */
export const fulfilmentOf = function ( /** @type {*} */ value )
{

	/** @type {Object} */
	const data = value && typeof value === 'object' && !Array.isArray( value ) ? value : {};

	/** @type {Function} */
	const text = ( /** @type {*} */ item, /** @type {Number} */ length = 100 ) => typeof item === 'string' ? item.trim().slice( 0, length ) : '';

	/** @type {Object<String, Object>} */
	const carriers = {};

	if ( data.carriers && typeof data.carriers === 'object' ) {
		for ( const [ delivery, item ] of Object.entries( data.carriers ) ) {
			if ( /^d\d{1,6}$/.test( delivery ) && text( item?.carrier ) !== '' ) {
				carriers[ delivery ] = { carrier: text( item.carrier ), option: text( item.option ), branches: item.branches === true };
			}
		}
	}

	/** @type {String} */
	const endpoint = text( data.endpoint, 300 );

	return {
		provider: Object.values( FULFILMENT_PROVIDERS ).includes( data.provider ) ? data.provider : FULFILMENT_PROVIDERS.NONE,
		endpoint: SHIPMALL_ENDPOINT_PATTERN.test( endpoint ) ? endpoint : '',
		project: text( data.project ),
		auto: data.auto === true, // předávat zaplacené objednávky a dobírky samo
		stock: data.stock === true, // prodávat podle zásob služby
		notify: data.notify === true, // e-mail zákazníkovi o odeslání
		cancelStatus: text( data.cancelStatus ), // hodnota stavu, která objednávku ve službě zruší; '' = zrušit ručně
		unit: text( data.unit, 20 ) || 'ks', // jednotka množství při zakládání zboží
		countries: Array.isArray( data.countries ) ? data.countries.filter( ( country ) => /^[A-Z]{2}$/.test( String( country ) ) ) : [], // kam se prodává – výdejní místa odjinud se neukládají
		carriers, // způsob dopravy → dopravce ve službě; doprava bez záznamu se službě nepředává
	};
};

/** @returns {Boolean} */
export const isActive = ( /** @type {Object} */ fulfilment ) => fulfilment.provider !== FULFILMENT_PROVIDERS.NONE;

/** @returns {Object} hodnota z JSON v shop_state */
const stateOf = function ( /** @type {*} */ value )
{
	try {

		/** @type {*} */
		const data = JSON.parse( String( value ) );

		return data && typeof data === 'object' && !Array.isArray( data ) ? data : {};
	} catch {
		return {};
	}
};

/** @returns {Promise<Object>} { settings (jen část expedice), sync } jedním dotazem */
export const readFulfilment = async function ( /** @type {Object} */ db, /** @type {String} */ settingsName )
{

	/** @type {Object<String, String>} */
	const rows = Object.fromEntries( ( ( await db.prepare( 'SELECT name, value FROM shop_state WHERE name IN ( ?1, ?2 )' ).bind( settingsName, SYNC_NAME ).all() ).results ?? [] ).map( ( row ) => [ row.name, row.value ] ) );

	return { settings: fulfilmentOf( stateOf( rows[ settingsName ] ).fulfilment ), sync: stateOf( rows[ SYNC_NAME ] ) };
};

/** @returns {Object} příkaz, který smaže údaje ze služby u objednávek bez osobních údajů (v důvodu chyby může být adresa) */
export const anonymizeFulfilments = ( /** @type {Object} */ db ) => db.prepare( `UPDATE shop_fulfilments SET error = '', problem = '', tracking = '' WHERE ( error <> '' OR problem <> '' OR tracking <> '' ) AND order_id IN ( SELECT id FROM shop_orders WHERE anonymized_at IS NOT NULL )` );

// -----------------------------------------------------------------------------------------------------------------------------
// Zásoby

/** @returns {String} kód zboží ve skladové službě: SKU, produkt bez něj má ID z WordPressu */
export const codeOf = ( /** @type {Object} */ item ) => String( item.sku ?? '' ) !== '' ? String( item.sku ) : String( item.product );

/** @returns {Boolean} řídí se prodej zásobami služby? (nasazený web i nastavení na to musí být připravené a zásoby načtené) */
export const isStockCounted = ( /** @type {Object} */ catalog, /** @type {Object} */ { settings, sync } ) => catalog.stock === true && isActive( settings ) && settings.stock && Number( sync.stock?.at ) > 0;

/** @returns {String} výraz SQL: volné kusy kódu (settled = kdy se zásoby začaly načítat, time = teď); může vyjít i záporně */
const availableSql = ( /** @type {String} */ code, /** @type {String} */ settled, /** @type {String} */ time ) => `(
	COALESCE( ( SELECT available FROM shop_stock WHERE shop_stock.code = ${ code } ), 0 )
	- COALESCE( ( SELECT SUM( booked_item.quantity ) FROM shop_orders AS booked
		JOIN shop_order_items AS booked_item ON booked_item.order_id = booked.id
		LEFT JOIN shop_fulfilments AS handed ON handed.order_id = booked.id
		WHERE booked.state IN ( 'new', 'ready' ) AND ${ ITEM_CODE } = ${ code }
			AND ( handed.sent_at IS NULL OR handed.sent_at > ${ settled } )
			AND ( booked.paid_at IS NOT NULL OR booked.due_at IS NULL OR booked.due_at + ${ DUE_GRACE } > ${ time } ) ), 0 )
)`;

/** @returns {Number} předané objednávky novější než tenhle čas služba v zásobách ještě mít nemusí */
const settledAt = ( /** @type {Object} */ sync ) => Number( sync.stock?.at ) - SETTLE;

/** @returns {Promise<Map<String, Number>>} kód → volné kusy (nejmíň 0) */
export const readStock = async function ( /** @type {Object} */ db, /** @type {Object} */ sync, /** @type {String[]} */ codes, /** @type {Number} */ time )
{
	if ( !codes.length ) {
		return new Map();
	}

	/** @type {Object[]} */
	const rows = ( await db.prepare( `SELECT wanted.value AS code, ${ availableSql( 'wanted.value', '?2', '?3' ) } AS available FROM json_each( ?1 ) AS wanted` ).bind( JSON.stringify( codes ), settledAt( sync ), time ).all() ).results ?? [];

	return new Map( rows.map( ( row ) => [ String( row.code ), Math.max( 0, Number( row.available ) || 0 ) ] ) );
};

/**
* Podmínka pro INSERT objednávky: platí, jen když je všeho dost. Běží ve stejné transakci jako zápis, takže dvě souběžné
* objednávky nedostanou stejný poslední kus.
*
* @param {Number} first číslo prvního volného parametru příkazu
* @returns {Object} { sql, values }
*/
export const stockCondition = function ( /** @type {Object} */ sync, /** @type {Object[]} */ wanted, /** @type {Number} */ time, /** @type {Number} */ first )
{
	return {
		sql: `NOT EXISTS ( SELECT 1 FROM json_each( ?${ first } ) AS wanted WHERE ${ availableSql( `json_extract( wanted.value, '$.code' )`, `?${ first + 1 }`, `?${ first + 2 }` ) } < json_extract( wanted.value, '$.quantity' ) )`,
		values: [ JSON.stringify( wanted.map( ( { code, quantity } ) => ( { code, quantity } ) ) ), settledAt( sync ), time ],
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Výdejní místa

/** @returns {String} dopravce a jeho služba jako klíč v shop_branches */
export const sourceOf = ( /** @type {Object} */ mapping ) => JSON.stringify( [ mapping.carrier, mapping.option ] );

/** @returns {String} text pro hledání: malá písmena bez diakritiky, jen písmena a číslice */
export const searchKey = ( /** @type {String} */ text ) => text.normalize( 'NFD' ).replace( /\p{M}+/gu, '' ).toLowerCase().replace( /[^\p{L}\p{N}]+/gu, ' ' ).trim();

/** @returns {Object} výdejní místo pro web i pro objednávku */
const branchOf = ( /** @type {Object} */ row ) => ( { id: row.id, name: row.name, street: row.street, city: row.city, country: row.country, url: /^https:\/\//.test( row.url ) ? row.url : '' } );

/** @returns {Promise<Object|null>} výdejní místo podle ID */
export const findBranch = async function ( /** @type {Object} */ db, /** @type {Object} */ mapping, /** @type {String[]} */ countries, /** @type {*} */ id )
{

	/** @type {Object|null} */
	const row = typeof id === 'string' && id !== '' && id.length <= 100 ? await db.prepare( 'SELECT * FROM shop_branches WHERE source = ? AND id = ?' ).bind( sourceOf( mapping ), id ).first() : null;

	return row && countries.includes( row.country ) ? branchOf( row ) : null;
};

/**
* Hledání výdejního místa: první slovo je začátek města, ostatní slova kdekoliv (další slovo města, název, ulice). Když se
* nic nenajde, hledají se všechna slova kdekoliv – třeba jen ulice nebo název místa.
*
* @returns {Promise<Object>} { branches: [ … ], more: je jich víc než BRANCHES_LIMIT }
*/
export const searchBranches = async function ( /** @type {Object} */ db, /** @type {Object} */ mapping, /** @type {String[]} */ countries, /** @type {String} */ search )
{

	/** @type {String[]} */
	const words = searchKey( search ).split( ' ' ).filter( Boolean ).slice( 0, SEARCH_WORDS );

	/** @type {Function} */
	const query = async ( /** @type {Boolean} */ byCity ) => {

		/** @type {Array} */
		const values = [ sourceOf( mapping ), JSON.stringify( countries ) ];

		/** @type {String[]} */
		const conditions = [ 'source = ?1', 'country IN ( SELECT value FROM json_each( ?2 ) )' ];

		for ( const [ index, word ] of words.entries() ) {
			values.push( word );
			if ( byCity && index === 0 ) { // rozsah místo LIKE, aby ho databáze našla v indexu
				conditions.push( `city_key >= ?${ values.length }`, `city_key < ?${ values.length } || char( 1114111 )` );
			} else {
				conditions.push( `instr( search, ?${ values.length } ) > 0` ); // LIKE má v D1 omezenou délku vzoru
			}
		}
		return ( await db.prepare( `SELECT * FROM shop_branches WHERE ${ conditions.join( ' AND ' ) } ORDER BY city_key, name LIMIT ${ BRANCHES_LIMIT + 1 }` ).bind( ...values ).all() ).results ?? [];
	};

	if ( !words.length || words[ 0 ].length < 2 ) {
		return { branches: [], more: false };
	}

	/** @type {Object[]} */
	let rows = await query( true );

	if ( !rows.length && words.join( '' ).length >= 3 ) {
		rows = await query( false );
	}
	return { branches: rows.slice( 0, BRANCHES_LIMIT ).map( branchOf ), more: rows.length > BRANCHES_LIMIT };
};
