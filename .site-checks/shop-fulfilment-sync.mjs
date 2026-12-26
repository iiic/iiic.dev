/**
* [2026-12-24] Synchronizace e-shopu se skladovou službou. Spouští ji workflow .github/workflows/shop-fulfilment.yml každé
* dvě hodiny a ručně.
*
* Adresu webu vezme z proměnné CANONICAL_ORIGINS ve wrangler.toml (první, hlavní) a volá POST <web>/api/shop-fulfilment
* (functions/_lib/shop-fulfilment-run.js), dokud Function hlásí more, nejvýš MAX_ROUNDS kol. Token není potřeba: Function
* udělá jen práci, která je na řadě, a o objednávkách vydá jen počty.
*
* Kód 1 (workflow skončí chybou a GitHub pošle e-mail): služba odmítá přihlášení, chybí tajné proměnné nebo migrace, nebo
* některá objednávka čeká na předání dlouho. Odmítnuté objednávky a problémy u služby jsou jen varování – o těch přijde
* oznámení z e-shopu. Krátký výpadek služby chybou není.
*
*   node .site-checks/shop-fulfilment-sync.mjs
*
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY). Testy: .site-checks/fulfilment.test.mjs.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { appendFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {String} proměnné projektu z exportu */
export const CONFIG_FILE = 'wrangler.toml';

/** @type {String} functions/api/shop-fulfilment.js */
export const SYNC_PATH = 'api/shop-fulfilment';

/** @type {Number} kol za běh; první načtení výdejních míst velkého dopravce jich potřebuje desítky */
export const MAX_ROUNDS = 150;

/** @type {Number} ms mezi koly */
export const ROUND_PAUSE_MS = 500;

/** @type {Number} ms – synchronizaci právě dělá provoz webu */
export const BUSY_PAUSE_MS = 15000;

/** @type {Number} kolikrát na ni počkat */
const MAX_BUSY = 4;

/** @type {RegExp} řádek s adresami webu v [vars] */
const ORIGIN_PATTERN = /^[ \t]*CANONICAL_ORIGINS[ \t]*=[ \t]*"([^"]*)"/m;

/** @type {String[]} druhy chyb, které samy nepřejdou (ERROR_KINDS v shop-shipmall.js) */
const LASTING = [ 'credentials', 'not-configured' ];

/** @type {String} kořen repozitáře */
const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

/** @returns {Promise<void>} */
const wait = ( /** @type {Number} */ ms ) => new Promise( ( done ) => setTimeout( done, ms ) );

/**
* @param {Object} options { root, env, fetch, sleep, log, warn, error } – pro testy
* @returns {Promise<Number>} kód ukončení
*/
export const run = async function ( {
	root = ROOT,
	env = process.env,
	fetch: fetchImpl = fetch,
	sleep = wait,
	log = console.log,
	warn = ( text ) => console.log( env.GITHUB_ACTIONS ? `::warning::${ text }` : `Varování: ${ text }` ),
	error = ( text ) => console.log( env.GITHUB_ACTIONS ? `::error::${ text }` : `Chyba: ${ text }` ),
} = {} )
{

	/** @type {String} */
	const value = ( ( await readFile( resolve( root, CONFIG_FILE ), 'utf8' ).catch( () => '' ) ).match( ORIGIN_PATTERN )?.[ 1 ] ?? '' ).trim().split( /[\s,]+/ )[ 0 ];

	if ( !URL.canParse( value ) || new URL( value ).protocol !== 'https:' ) {
		error( `CANONICAL_ORIGINS ve ${ CONFIG_FILE } nemá adresu https – spusťte export z WordPressu znovu.` );
		return 1;
	}

	/** @type {String} */
	const endpoint = `${ new URL( value ).origin }/${ SYNC_PATH }`;

	/** @type {Object} */
	let body = {};

	let rounds = 0;

	let busy = 0;

	while ( rounds < MAX_ROUNDS ) {

		/** @type {Response} */
		let response;

		try {
			response = await fetchImpl( endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout( 90000 ) } );
		} catch ( exception ) {
			error( `${ endpoint } neodpověděl: ${ exception?.message ?? exception }` );
			return 1;
		}

		/** @type {Object|null} */
		const data = await response.json().catch( () => null );

		if ( !response.ok || !data ) {
			error( `Synchronizace odpověděla ${ response.status }: ${ data?.message ?? data?.error ?? 'bez popisu (Function není nasazená, nebo požadavek zastavila ochrana Cloudflare)' }` );
			return 1;
		}
		body = data;
		if ( body.busy === true ) {
			if ( ++busy > MAX_BUSY ) {
				break;
			}
			await sleep( BUSY_PAUSE_MS );
			continue;
		}
		rounds++;
		if ( body.more !== true ) {
			break;
		}
		await sleep( ROUND_PAUSE_MS );
	}
	if ( body.enabled !== true ) {
		log( 'Web zatím nemá nastavení expedice – pošlete ho z WordPressu (E-shop → Nastavení prodeje → Poslat nastavení na Cloudflare).' );
		return 0;
	}

	/** @type {String[]} */
	const lines = [
		`Expedice e-shopu – ${ new URL( endpoint ).origin }`,
		`- kol synchronizace ${ rounds }${ body.more === true ? ', zbytek dokončí další běh' : '' }`,
		`- objednávek, které sklad odmítl: ${ Number( body.failed ) || 0 }, dlouho čekají na předání: ${ Number( body.stuck ) || 0 }, sklad u nich hlásí problém: ${ Number( body.problems ) || 0 }`,
	];

	log( lines.join( '\n' ) );
	if ( env.GITHUB_STEP_SUMMARY ) {
		await appendFile( env.GITHUB_STEP_SUMMARY, lines.join( '\n' ) + '\n' ).catch( () => {} );
	}
	if ( Number( body.failed ) > 0 || Number( body.problems ) > 0 ) {
		warn( 'Některé objednávky potřebují zásah – E-shop → Objednávky → Potíže s expedicí.' );
	}
	if ( body.error ) {
		( LASTING.includes( body.kind ) ? error : warn )( String( body.error ) );
	}
	if ( Number( body.stuck ) > 0 ) {
		error( 'Některé objednávky čekají na předání skladu dlouho. Důvod je u objednávky ve WordPressu.' );
	}
	return LASTING.includes( body.kind ) || Number( body.stuck ) > 0 ? 1 : 0;
};

const isMain = ( () => {
	try {
		return !!process.argv[ 1 ] && realpathSync( process.argv[ 1 ] ) === realpathSync( fileURLToPath( import.meta.url ) );
	} catch {
		return false;
	}
} )();

if ( isMain ) {
	process.exitCode = await run();
}
