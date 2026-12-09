/**
* [2026-12-08] Kvóta přijímání souborů do Cloudflare R2 (šablona domdocument-template, README „Přijímání souborů do Cloudflare
* R2“ → „Kvóta“). /api/upload (functions/_lib/upload.js) přes ni hlídá, aby web nepřijal víc, než dovolí limity:
*
*   STORAGE_VARIABLE              uložená data v bucketu v bajtech (výchozí 10 GB = bezplatný objem R2)
*   MONTHLY_BYTES_VARIABLE        přijatá data za kalendářní měsíc v UTC v bajtech (výchozí 0 = bez limitu – R2 přenos dat
*                                 neúčtuje, ani příchozí, ani odchozí)
*   MONTHLY_OPERATIONS_VARIABLE   operace R2 třídy A za měsíc, které udělají funkce webu – zápis souboru je jedna, stránka
*                                 výpisu bucketu (přepočet, nástěnka) taky jedna (výchozí 1 000 000 = bezplatný objem R2)
*
* Proměnné zapisuje export z WordPressu do wrangler.toml (Nastavení → Standalone template parts & options, sekce „Statický web
* – přijímání souborů“); chybějící nebo neplatná hodnota = výchozí, 0 = bez limitu. Ceník R2: developers.cloudflare.com/r2/
* pricing/ (ověřeno 8. 12. 2026). Bezplatný objem je na celý účet – když má účet další buckety, je potřeba limity snížit
* (widget „Cloudflare“ na nástěnce WordPressu to ukazuje).
*
* Počítadla jsou v D1 (vazba DB, migrations/0002_ddt_upload_quota.sql) – R2 samo okamžitý součet bucketu nemá a analytika
* GraphQL je o minuty až hodiny pozadu. Jak to funguje:
* - Před uložením souboru se pro něj jedním příkazem SQL zarezervuje místo (reserveUpload()): INSERT … SELECT … WHERE součet
*   uloženého, rezervovaného a nového souboru nepřekročí žádný limit. D1 provádí příkazy jeden po druhém, takže ani souběžná
*   nahrávání limit nepřekročí. Rezervace platí RESERVATION_SECONDS – když požadavek spadne, místo se po té době uvolní.
* - Po uložení (commitUpload()) se velikost připíše k obsahu bucketu i k měsíci a rezervace zmizí; nepovedený zápis
*   (releaseUpload()) se počítá jen jako operace.
* - Obsah bucketu se přepočítává výpisem přes vazbu (countBucket(), nejvýš COUNT_PAGES stránek po 1 000 objektech): před
*   prvním nahráním, jednou za RECOUNT_SECONDS a při plném úložišti nejvýš jednou za RECHECK_SECONDS – soubory smazané
*   v administraci Cloudflare tak místo uvolní do pár minut. Soubory nahrané do bucketu jinak (wrangler, administrace) se
*   započítají při přepočtu.
* Když kvótu nejde ověřit (chybí vazba DB, migrace neproběhla, D1 neodpovídá), upload.js soubor nepřijme – raději nic než
* nad limit.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/upload-quota.test.mjs (nad skutečným schématem v node:sqlite).
*/

/** @type {String} uložená data v bucketu v bajtech (\VARS\STATIC_EXPORT::UPLOAD_QUOTA_STORAGE_VARIABLE) */
export const STORAGE_VARIABLE = 'UPLOAD_QUOTA_STORAGE_BYTES';

/** @type {String} přijatá data za měsíc v bajtech (\VARS\STATIC_EXPORT::UPLOAD_QUOTA_MONTHLY_BYTES_VARIABLE) */
export const MONTHLY_BYTES_VARIABLE = 'UPLOAD_QUOTA_MONTHLY_BYTES';

/** @type {String} operace R2 třídy A za měsíc (\VARS\STATIC_EXPORT::UPLOAD_QUOTA_MONTHLY_OPERATIONS_VARIABLE) */
export const MONTHLY_OPERATIONS_VARIABLE = 'UPLOAD_QUOTA_MONTHLY_OPERATIONS';

/** @type {Object<String, String>} limity – klíče v limitsOf(), remainingOf() a v odpovědi API */
export const LIMITS = Object.freeze( {
	STORAGE: 'storage',
	MONTHLY_BYTES: 'monthlyBytes',
	MONTHLY_OPERATIONS: 'monthlyOperations',
} );

/**
* @type {Object<String, Number>} výchozí limity = bezplatný objem R2 (developers.cloudflare.com/r2/pricing/, ověřeno 8. 12. 2026);
* stejné hodnoty má WordPress (\VARS\OPTION\DEFAULTS::FILE_UPLOAD_QUOTA_…). GB desítkově jako u limitů nástěnky
* (\VARS\DASHBOARD_WIDGET::CLOUDFLARE_LIMIT_R2_STORAGE) – ceník neříká, jestli 10⁹, nebo 2³⁰ bajtů; menší hodnota je bezpečnější.
*/
export const DEFAULT_LIMITS = Object.freeze( {
	[ LIMITS.STORAGE ]: 10 * 1000 ** 3,
	[ LIMITS.MONTHLY_BYTES ]: 0, // přenos dat R2 neúčtuje
	[ LIMITS.MONTHLY_OPERATIONS ]: 1000000,
} );

/** @type {Object<String, String>} limit → proměnná */
const VARIABLES = Object.freeze( {
	[ LIMITS.STORAGE ]: STORAGE_VARIABLE,
	[ LIMITS.MONTHLY_BYTES ]: MONTHLY_BYTES_VARIABLE,
	[ LIMITS.MONTHLY_OPERATIONS ]: MONTHLY_OPERATIONS_VARIABLE,
} );

/** @type {Number} s – jak dlouho rezervace drží místo (100 MB i po pomalém připojení) */
export const RESERVATION_SECONDS = 3600;

/** @type {Number} s – jak často se obsah bucketu přepočítá výpisem i bez plného úložiště */
export const RECOUNT_SECONDS = 86400;

/** @type {Number} s – při plném úložišti se přepočítá nejvýš jednou za tuto dobu (soubory smazané v administraci Cloudflare) */
export const RECHECK_SECONDS = 300;

/** @type {Number} s – zámek přepočtu (jiný požadavek mezitím nepočítá) */
export const COUNT_LOCK_SECONDS = 60;

/** @type {Number} nejvíc stránek výpisu na jeden přepočet (každá je operace třídy A a dotaz z Function) */
export const COUNT_PAGES = 20;

/** @type {Number} objektů na stránku výpisu (nejvíc, co R2 dovolí) */
export const COUNT_PAGE_LIMIT = 1000;

/** @type {RegExp} hodnota proměnné: celé číslo bez znaménka (nejvýš 15 číslic – Number ho uloží přesně) */
const LIMIT_PATTERN = /^\d{1,15}$/;

/** Kvóta by se překročila – limit, který by se překročil, a kolik ještě zbývá (remainingOf()) */
export class QuotaExceededError extends Error
{

	constructor ( /** @type {String} */ limit, /** @type {Object} */ remaining, /** @type {Number} */ resetsAt )
	{
		super( `Kvóta přijímání souborů: limit ${ limit } by se překročil.` );
		this.limit = limit;
		this.remaining = remaining;
		this.resetsAt = resetsAt;
	}

}

/** Kvótu teď nejde ověřit (chybí D1 nebo tabulky, první přepočet bucketu běží jinde, R2 výpis nedá) */
export class QuotaUnavailableError extends Error
{
}

/** @returns {Object<String, Number>} limity z proměnných – chybějící nebo neplatná hodnota = DEFAULT_LIMITS, 0 = bez limitu */
export const limitsOf = function ( /** @type {Object} */ env )
{
	return Object.fromEntries( Object.entries( VARIABLES ).map( ( [ key, name ] ) =>
	{

		/** @type {String} */
		const value = String( env?.[ name ] ?? '' ).trim();

		return [ key, LIMIT_PATTERN.test( value ) ? Number( value ) : DEFAULT_LIMITS[ key ] ];
	} ) );
};

/** @returns {Boolean} hlídá se aspoň jeden limit */
export const isQuotaActive = ( /** @type {Object} */ limits ) => Object.values( limits ).some( ( value ) => value > 0 );

/** @returns {String} RRRR-MM (UTC) */
export const monthOf = ( /** @type {Number} */ time ) => new Date( time * 1000 ).toISOString().slice( 0, 7 );

/** @returns {Number} unixový čas začátku příštího měsíce v UTC (měsíční limity se vynulují) */
export const nextMonthStart = function ( /** @type {Number} */ time )
{

	/** @type {Date} */
	const date = new Date( time * 1000 );

	return Date.UTC( date.getUTCFullYear(), date.getUTCMonth() + 1, 1 ) / 1000;
};

/** @returns {Number} celé nezáporné číslo z hodnoty D1 */
const count = ( /** @type {*} */ value ) => Number.isFinite( Number( value ) ) && Number( value ) > 0 ? Math.floor( Number( value ) ) : 0;

/** @type {String} přičte k měsíci: ?1 měsíc, ?2 bajty, ?3 soubory, ?4 operace, ?5 odmítnuté */
const ADD_TO_MONTH = 'INSERT INTO upload_months ( month, bytes, uploads, operations, rejected ) VALUES ( ?1, ?2, ?3, ?4, ?5 ) '
	+ 'ON CONFLICT ( month ) DO UPDATE SET bytes = bytes + excluded.bytes, uploads = uploads + excluded.uploads, '
	+ 'operations = operations + excluded.operations, rejected = rejected + excluded.rejected';

/** @returns {Object} příkaz D1, který k měsíci přičte hodnoty */
const addToMonth = ( /** @type {Object} */ db, /** @type {String} */ month, { bytes = 0, uploads = 0, operations = 0, rejected = 0 } = {} ) =>
	db.prepare( ADD_TO_MONTH ).bind( month, bytes, uploads, operations, rejected );

/**
* Stav počítadel: obsah bucketu, aktuální měsíc a rezervace, které ještě platí.
*
* @returns {Promise<Object>} { month, storage: { bytes, objects, countedAt, complete }, monthly: { bytes, uploads, operations,
* rejected }, reserved: { bytes, uploads, monthBytes, monthUploads } }; chyba D1 (i chybějící tabulka) se vyhodí
*/
export const readUsage = async function ( /** @type {Object} */ db, /** @type {Number} */ time )
{

	/** @type {String} */
	const month = monthOf( time );

	const [ storage, monthly, reserved ] = await db.batch( [
		db.prepare( 'SELECT bytes, objects, counted_at, complete FROM upload_storage WHERE id = 1' ),
		db.prepare( 'SELECT bytes, uploads, operations, rejected FROM upload_months WHERE month = ?1' ).bind( month ),
		db.prepare( 'SELECT COALESCE( SUM( bytes ), 0 ) AS bytes, COUNT(*) AS uploads, '
			+ 'COALESCE( SUM( CASE WHEN month = ?2 THEN bytes ELSE 0 END ), 0 ) AS month_bytes, '
			+ 'COALESCE( SUM( CASE WHEN month = ?2 THEN 1 ELSE 0 END ), 0 ) AS month_uploads '
			+ 'FROM upload_reservations WHERE expires_at > ?1' ).bind( time, month ),
	] );

	/** @type {Object} */
	const storageRow = storage?.results?.[ 0 ] ?? {};

	/** @type {Object} */
	const monthRow = monthly?.results?.[ 0 ] ?? {};

	/** @type {Object} */
	const reservedRow = reserved?.results?.[ 0 ] ?? {};

	return {
		month,
		storage: { bytes: count( storageRow.bytes ), objects: count( storageRow.objects ), countedAt: count( storageRow.counted_at ), complete: count( storageRow.complete ) === 1 },
		monthly: { bytes: count( monthRow.bytes ), uploads: count( monthRow.uploads ), operations: count( monthRow.operations ), rejected: count( monthRow.rejected ) },
		reserved: { bytes: count( reservedRow.bytes ), uploads: count( reservedRow.uploads ), monthBytes: count( reservedRow.month_bytes ), monthUploads: count( reservedRow.month_uploads ) },
	};
};

/** @returns {Object<String, Number|null>} kolik do limitu zbývá (bajty, u operací počet), null = limit vypnutý */
export const remainingOf = function ( /** @type {Object} */ limits, /** @type {Object} */ usage )
{

	/** @returns {Number|null} */
	const left = ( /** @type {Number} */ limit, /** @type {Number} */ used ) => limit > 0 ? Math.max( 0, limit - used ) : null;

	return {
		[ LIMITS.STORAGE ]: left( limits[ LIMITS.STORAGE ], usage.storage.bytes + usage.reserved.bytes ),
		[ LIMITS.MONTHLY_BYTES ]: left( limits[ LIMITS.MONTHLY_BYTES ], usage.monthly.bytes + usage.reserved.monthBytes ),
		[ LIMITS.MONTHLY_OPERATIONS ]: left( limits[ LIMITS.MONTHLY_OPERATIONS ], usage.monthly.operations + usage.reserved.monthUploads ),
	};
};

/** @returns {String|null} první limit, který by soubor o bytes bajtech překročil, null = vejde se */
export const exceededLimit = function ( /** @type {Object} */ remaining, /** @type {Number} */ bytes )
{
	if ( remaining[ LIMITS.STORAGE ] !== null && bytes > remaining[ LIMITS.STORAGE ] ) {
		return LIMITS.STORAGE;
	}
	if ( remaining[ LIMITS.MONTHLY_BYTES ] !== null && bytes > remaining[ LIMITS.MONTHLY_BYTES ] ) {
		return LIMITS.MONTHLY_BYTES;
	}
	if ( remaining[ LIMITS.MONTHLY_OPERATIONS ] !== null && remaining[ LIMITS.MONTHLY_OPERATIONS ] < 1 ) {
		return LIMITS.MONTHLY_OPERATIONS;
	}
	return null;
};

/**
* Přepočítá obsah bucketu výpisem přes vazbu. Zápisy, které skončily během výpisu, zůstanou připočtené (mohly být ve výpisu
* i v počítadle – pak je číslo do dalšího přepočtu o ně vyšší, nikdy nižší). Bucket větší než COUNT_PAGES stránek: počítadlo
* se jen zvýší na vypsané množství (complete = 0).
*
* @returns {Promise<Object>} { counted: true, complete, bytes, objects, pages } nebo { counted: false } – počítá jiný požadavek
*/
export const countBucket = async function ( /** @type {Object} */ db, /** @type {Object} */ bucket, /** @type {Number} */ time )
{
	const [ , lock ] = await db.batch( [
		db.prepare( 'INSERT OR IGNORE INTO upload_storage ( id ) VALUES ( 1 )' ), // řádek zakládá migrace – kdyby ho někdo smazal
		db.prepare( 'UPDATE upload_storage SET counting_until = ?1 WHERE id = 1 AND counting_until <= ?2' ).bind( time + COUNT_LOCK_SECONDS, time ),
	] );

	if ( count( lock?.meta?.changes ) !== 1 ) {
		return { counted: false };
	}

	/** @type {Object|null} */
	const before = await db.prepare( 'SELECT bytes, objects FROM upload_storage WHERE id = 1' ).first();

	let bytes = 0;
	let objects = 0;
	let pages = 0;

	/** @type {String|null} */
	let cursor = null;

	try {
		do {

			/** @type {*} */
			const page = await bucket.list( cursor ? { limit: COUNT_PAGE_LIMIT, cursor } : { limit: COUNT_PAGE_LIMIT } );

			pages++;
			for ( const object of Array.isArray( page?.objects ) ? page.objects : [] ) {
				objects++;
				bytes += count( object?.size );
			}
			cursor = page?.truncated === true && typeof page.cursor === 'string' && page.cursor !== '' ? page.cursor : null;
		} while ( cursor !== null && pages < COUNT_PAGES );
	} catch ( error ) {
		await db.batch( [
			db.prepare( 'UPDATE upload_storage SET counting_until = 0 WHERE id = 1' ),
			addToMonth( db, monthOf( time ), { operations: pages + 1 } ), // i nepovedená stránka je operace
		] );
		throw error;
	}

	/** @type {Boolean} */
	const complete = cursor === null;

	await db.batch( [
		complete
			? db.prepare( 'UPDATE upload_storage SET bytes = ?1 + MAX( 0, bytes - ?3 ), objects = ?2 + MAX( 0, objects - ?4 ), counted_at = ?5, complete = 1, counting_until = 0 WHERE id = 1' )
				.bind( bytes, objects, count( before?.bytes ), count( before?.objects ), time )
			: db.prepare( 'UPDATE upload_storage SET bytes = MAX( bytes, ?1 ), objects = MAX( objects, ?2 ), counted_at = ?3, complete = 0, counting_until = 0 WHERE id = 1' )
				.bind( bytes, objects, time ),
		addToMonth( db, monthOf( time ), { operations: pages } ),
	] );
	return { counted: true, complete, bytes, objects, pages };
};

/** @returns {Promise<Boolean>} true = místo pro soubor je zarezervované (jeden příkaz – limity hlídá samo SQL) */
const tryReserve = async function ( /** @type {Object} */ db, /** @type {Object} */ limits, /** @type {Object} */ reservation, /** @type {Number} */ time )
{
	const [ , inserted ] = await db.batch( [
		db.prepare( 'DELETE FROM upload_reservations WHERE expires_at <= ?1' ).bind( time ),
		db.prepare( 'INSERT INTO upload_reservations ( id, month, bytes, expires_at ) SELECT ?1, ?2, ?3, ?4 WHERE '
			+ '( ?5 = 0 OR COALESCE( ( SELECT bytes FROM upload_storage WHERE id = 1 ), 0 ) + ( SELECT COALESCE( SUM( bytes ), 0 ) FROM upload_reservations WHERE expires_at > ?8 ) + ?3 <= ?5 ) AND '
			+ '( ?6 = 0 OR COALESCE( ( SELECT bytes FROM upload_months WHERE month = ?2 ), 0 ) + ( SELECT COALESCE( SUM( bytes ), 0 ) FROM upload_reservations WHERE month = ?2 AND expires_at > ?8 ) + ?3 <= ?6 ) AND '
			+ '( ?7 = 0 OR COALESCE( ( SELECT operations FROM upload_months WHERE month = ?2 ), 0 ) + ( SELECT COUNT(*) FROM upload_reservations WHERE month = ?2 AND expires_at > ?8 ) + 1 <= ?7 )' )
			.bind( reservation.id, reservation.month, reservation.bytes, time + RESERVATION_SECONDS,
				limits[ LIMITS.STORAGE ], limits[ LIMITS.MONTHLY_BYTES ], limits[ LIMITS.MONTHLY_OPERATIONS ], time ),
	] );
	return count( inserted?.meta?.changes ) === 1;
};

/**
* Zarezervuje místo pro soubor o bytes bajtech, nebo vyhodí QuotaExceededError (soubor by překročil limit – započítá se
* mezi odmítnuté) / QuotaUnavailableError (kvótu teď nejde ověřit). Obsah bucketu nejdřív přepočítá, když to je potřeba
* (viz popis souboru). Chyba D1 se vyhodí jako QuotaUnavailableError.
*
* @returns {Promise<Object>} { id, month, bytes } – pro commitUpload() / releaseUpload()
*/
export const reserveUpload = async function ( { db, bucket, limits, bytes, time, id } )
{

	/** @type {Object} */
	const reservation = { id, month: monthOf( time ), bytes };

	try {

		/** @type {Object} */
		let usage = await readUsage( db, time );

		/** @type {Boolean} */
		let recounted = false;

		if ( limits[ LIMITS.STORAGE ] > 0 && ( usage.storage.countedAt === 0 || time - usage.storage.countedAt >= RECOUNT_SECONDS ) ) {

			/** @type {Boolean} */
			const required = usage.storage.countedAt === 0; // bez prvního přepočtu by počítadlo neznalo soubory nahrané dřív

			try {
				recounted = ( await countBucket( db, bucket, time ) ).counted;
			} catch ( error ) {
				if ( required ) {
					throw new QuotaUnavailableError( 'Obsah bucketu R2 nejde spočítat: ' + String( error?.message ?? error ) );
				}
				console.error( 'Kvóta přijímání souborů: přepočet bucketu selhal, platí dosavadní počítadlo.', error );
			}
			if ( required && !recounted ) {
				throw new QuotaUnavailableError( 'Obsah bucketu R2 právě počítá jiný požadavek.' );
			}
		}

		/** @type {String|null} */
		let limit = null;

		for ( let attempt = 0; attempt < 3; attempt++ ) {
			if ( await tryReserve( db, limits, reservation, time ) ) {
				return reservation;
			}
			usage = await readUsage( db, time );
			limit = exceededLimit( remainingOf( limits, usage ), bytes );
			if ( limit === null ) { // jiná rezervace mezitím skončila – zkusit znovu
				continue;
			}
			if ( limit === LIMITS.STORAGE && !recounted && time - usage.storage.countedAt >= RECHECK_SECONDS ) {
				recounted = true; // soubory mohly zmizet (smazané v administraci Cloudflare) – jednou přepočítat a zkusit znovu
				if ( ( await countBucket( db, bucket, time ).catch( () => ( { counted: false } ) ) ).counted ) {
					continue;
				}
			}
			break;
		}
		await db.batch( [ addToMonth( db, reservation.month, { rejected: 1 } ) ] ).catch( ( error ) => console.error( error ) );
		throw new QuotaExceededError( limit ?? LIMITS.STORAGE, remainingOf( limits, usage ), nextMonthStart( time ) );
	} catch ( error ) {
		if ( error instanceof QuotaExceededError || error instanceof QuotaUnavailableError ) {
			throw error;
		}
		throw new QuotaUnavailableError( 'Kvótu nejde ověřit (D1): ' + String( error?.message ?? error ) );
	}
};

/** Soubor je uložený: připočte ho k bucketu a k měsíci (bytes = skutečná velikost z R2) a uvolní rezervaci */
export const commitUpload = async function ( /** @type {Object} */ db, /** @type {Object} */ reservation, /** @type {Number} */ bytes )
{
	await db.batch( [
		db.prepare( 'UPDATE upload_storage SET bytes = bytes + ?1, objects = objects + 1 WHERE id = 1' ).bind( bytes ),
		addToMonth( db, reservation.month, { bytes, uploads: 1, operations: 1 } ),
		db.prepare( 'DELETE FROM upload_reservations WHERE id = ?1' ).bind( reservation.id ),
	] );
};

/** Zápis do R2 selhal: rezervace pryč, operace se počítá (R2 ji mohlo započítat) */
export const releaseUpload = async function ( /** @type {Object} */ db, /** @type {Object} */ reservation )
{
	await db.batch( [
		addToMonth( db, reservation.month, { operations: 1 } ),
		db.prepare( 'DELETE FROM upload_reservations WHERE id = ?1' ).bind( reservation.id ),
	] );
};

/** Operace třídy A mimo nahrávání (stránky výpisu bucketu pro nástěnku) – jen připočte k měsíci */
export const recordOperations = async function ( /** @type {Object} */ db, /** @type {Number} */ time, /** @type {Number} */ operations )
{
	if ( operations > 0 ) {
		await db.batch( [ addToMonth( db, monthOf( time ), { operations } ) ] );
	}
};

/**
* Pro dotaz modulu na webu (GET /api/upload): kolik do limitů zbývá, aby modul neposílal soubor, který API odmítne.
*
* @returns {Promise<Object|null>} { storage, monthlyBytes, monthlyOperations, resetsAt } (null u vypnutého limitu), null =
* kvóta vypnutá nebo ji nejde přečíst (odeslání pak rozhodne API)
*/
export const quotaStatus = async function ( /** @type {Object} */ env, /** @type {Number} */ time )
{

	/** @type {Object} */
	const limits = limitsOf( env );

	if ( !isQuotaActive( limits ) || !env?.DB || typeof env.DB.batch !== 'function' ) {
		return null;
	}
	try {
		return { ...remainingOf( limits, await readUsage( env.DB, time ) ), resetsAt: new Date( nextMonthStart( time ) * 1000 ).toISOString() };
	} catch ( error ) {
		console.error( 'Kvóta přijímání souborů nejde přečíst:', error );
		return null;
	}
};
