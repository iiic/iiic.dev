/**
* [2026-12-16] Obnovení odběrů novinek zpřátelených webů (WebSub). Spouští ho workflow .github/workflows/websub-renewal.yml
* dvakrát denně a ručně.
*
* Adresu webu vezme z proměnné WEBSUB_ORIGIN ve wrangler.toml (vytváří ho export z WordPressu se zapnutou volbou „Přijímat
* novinky zpřátelených webů (WebSub)“) a volá POST <web>/api/websub/renew (functions/_lib/websub.js), dokud Function hlásí
* remaining > 0, nejvýš MAX_ROUNDS kol. Token není potřeba: Function pošle hubům jen žádosti, které jsou na řadě.
*
* Bez WEBSUB_ORIGIN (odběr vypnutý) skončí s kódem 0. Chyba nastavení (Function nenasazená, chybí migrace) = kód 1 – workflow
* skončí chybou a GitHub pošle e-mail. Hub, který žádost nepřijal, chybou není (Function to zkusí znovu s odkladem) – je
* v souhrnu jako varování.
*
*   node .site-checks/websub-renew.mjs
*
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY). Testy: .site-checks/websub.test.mjs.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { appendFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {String} proměnné projektu z exportu */
export const CONFIG_FILE = 'wrangler.toml';

/** @type {String} Function obnovení odběrů (functions/api/websub/renew.js) */
export const RENEW_PATH = 'api/websub/renew';

/** @type {Number} nejvýš volání za běh (každé pošle hubům až 20 žádostí) */
export const MAX_ROUNDS = 5;

/** @type {Number} ms mezi voláními */
export const ROUND_PAUSE_MS = 1000;

/** @type {RegExp} řádek s adresou webu v [vars] */
const ORIGIN_PATTERN = /^[ \t]*WEBSUB_ORIGIN[ \t]*=[ \t]*"([^"]*)"/m;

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

	/** @type {String|undefined} */
	const value = ( await readFile( resolve( root, CONFIG_FILE ), 'utf8' ).catch( () => '' ) ).match( ORIGIN_PATTERN )?.[ 1 ];

	if ( value === undefined ) {
		log( `Odběr novinek (WebSub) je vypnutý – ${ CONFIG_FILE } nemá proměnnou WEBSUB_ORIGIN (zapíše ji export se zapnutou volbou „Přijímat novinky zpřátelených webů (WebSub)“).` );
		return 0;
	}
	if ( !URL.canParse( value ) || new URL( value ).protocol !== 'https:' ) {
		error( `WEBSUB_ORIGIN ve ${ CONFIG_FILE } není adresa https – spusťte export z WordPressu znovu.` );
		return 1;
	}

	/** @type {String} */
	const endpoint = `${ new URL( value ).origin }/${ RENEW_PATH }`;

	/** @type {Object} součty za všechna volání, stav podle posledního */
	const total = { requested: 0, failed: 0, removed: 0, subscriptions: 0, active: 0, pending: 0, remaining: 0, stale: false, lastSyncAt: '' };

	for ( let round = 0; round < MAX_ROUNDS; round++ ) {
		if ( round > 0 ) {
			await sleep( ROUND_PAUSE_MS );
		}

		/** @type {Response} */
		let response;

		try {
			response = await fetchImpl( endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout( 60000 ) } );
		} catch ( exception ) {
			error( `${ endpoint } neodpověděl: ${ exception?.message ?? exception }` );
			return 1;
		}

		/** @type {Object|null} */
		const body = await response.json().catch( () => null );

		if ( !response.ok || !body ) {
			error( `Obnovení odběrů odpovědělo ${ response.status }: ${ body?.message ?? body?.error ?? 'bez popisu (Function není nasazená, nebo požadavek zastavila ochrana Cloudflare)' }` );
			return 1;
		}
		for ( const key of [ 'requested', 'failed', 'removed' ] ) {
			total[ key ] += Number( body[ key ] ?? 0 );
		}
		for ( const key of [ 'subscriptions', 'active', 'pending', 'remaining' ] ) {
			total[ key ] = Number( body[ key ] ?? 0 );
		}
		total.stale = body.stale === true;
		total.lastSyncAt = String( body.lastSyncAt ?? '' );
		if ( total.remaining <= 0 ) {
			break;
		}
	}

	/** @type {String[]} */
	const lines = [
		`Odběry novinek (WebSub) – ${ new URL( endpoint ).origin }`,
		`- odběrů ${ total.subscriptions }, z toho platných ${ total.active }; novinek čekajících na WordPress ${ total.pending }`,
		`- žádostí hubům ${ total.requested }, nepřijatých ${ total.failed }; smazaných odběrů ${ total.removed }`,
		`- poslední synchronizace s WordPressem: ${ total.lastSyncAt || 'zatím žádná' }`,
	];

	if ( total.stale && total.subscriptions > 0 ) {
		warn( 'WordPress se dlouho neozval – odběry se neobnovují. Po jeho spuštění se obnoví samy.' );
	}
	if ( total.failed > 0 ) {
		warn( `Počet žádostí, které hub nepřijal: ${ total.failed }. Důvod je ve WordPressu (Příspěvky → Zpřátelené weby), Function je zkusí znovu.` );
	}
	log( lines.join( '\n' ) );
	if ( env.GITHUB_STEP_SUMMARY ) {
		await appendFile( env.GITHUB_STEP_SUMMARY, lines.join( '\n' ) + '\n' ).catch( () => {} );
	}
	return 0;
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
