/**
* [2026-12-08] Databáze D1 pro testy: SQLite v paměti (node:sqlite) se schématem ze všech migrací (migrations/*.sql)
* a obal s rozhraním D1, které funkce používají – prepare().bind().first() / all() / run() a batch() (jedna transakce,
* chyba vrátí všechny příkazy zpět jako v D1). Výsledky mají tvar D1: { success, results, meta: { changes, last_row_id } }.
* Parametry ?1, ?2… (číslované) i ? fungují jako v D1.
*
* Používají ho .site-checks/upload-quota.test.mjs, file-upload.test.mjs a [2026-12-10] activitypub.test.mjs. Node bez
* node:sqlite (starší než 22.5): sqlite je null a testy nad databází se přeskočí.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { readFile, readdir } from 'node:fs/promises';

/** @type {Object|null} node:sqlite (Node 22.5+, bez přepínače od 22.13) */
export const sqlite = await import( 'node:sqlite' ).catch( () => null );

/** @type {RegExp} příkaz, který vrací řádky (ostatní vrací jen počet změn); [2026-12-10] i INSERT / UPDATE / DELETE … RETURNING */
const READ_PATTERN = /^\s*(?:SELECT|WITH|PRAGMA)\b|\bRETURNING\b/i;

/**
* @param {Object} options failWhen( sql ) → true = příkaz vyhodí chybu jako nedostupná D1
* @returns {Promise<Object>} { database (DatabaseSync), d1 (rozhraní D1), queries() – kolik příkazů proběhlo }
*/
export const createD1 = async function ( { failWhen = null } = {} )
{
	const database = new sqlite.DatabaseSync( ':memory:' );
	const directory = new URL( '../migrations/', import.meta.url );
	for ( const name of ( await readdir( directory ) ).filter( ( file ) => file.endsWith( '.sql' ) ).sort() ) {
		database.exec( await readFile( new URL( name, directory ), 'utf8' ) );
	}
	let queries = 0;

	/** @returns {Object} výsledek ve tvaru D1 */
	const execute = ( /** @type {String} */ sql, /** @type {Array} */ values ) => {
		queries++;
		if ( failWhen?.( sql ) ) {
			throw new Error( 'D1_ERROR: databáze neodpovídá (test)' );
		}
		const statement = database.prepare( sql );
		if ( READ_PATTERN.test( sql ) ) {
			return { success: true, results: statement.all( ...values ).map( ( row ) => ( { ...row } ) ), meta: { changes: 0 } };
		}
		const result = statement.run( ...values );
		return { success: true, results: [], meta: { changes: Number( result.changes ), last_row_id: Number( result.lastInsertRowid ) } };
	};

	const statement = ( /** @type {String} */ sql, /** @type {Array} */ values = [] ) => ( {
		sql,
		values,
		bind: ( ...next ) => statement( sql, next ),
		first: async ( /** @type {String|undefined} */ column ) => {
			const row = execute( sql, values ).results[ 0 ] ?? null;
			return column === undefined || row === null ? row : row[ column ] ?? null;
		},
		all: async () => execute( sql, values ),
		run: async () => execute( sql, values ),
	} );

	const d1 = {
		prepare: ( /** @type {String} */ sql ) => statement( sql ),
		batch: async ( /** @type {Array} */ statements ) => {
			database.exec( 'BEGIN' );
			try {
				const results = statements.map( ( item ) => execute( item.sql, item.values ) );
				database.exec( 'COMMIT' );
				return results;
			} catch ( error ) {
				database.exec( 'ROLLBACK' );
				throw error;
			}
		},
	};
	return { database, d1, queries: () => queries };
};
