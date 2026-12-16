/**
* [2026-12-15] Odesílání zmínek (Webmention) z článků statického webu. Spouští ho workflow
* .github/workflows/webmention-sending.yml po nasazení webu, každých 6 hodin (opakování neodeslaného) a ručně.
*
* Adresu webu vezme z webmention/outbox.json v repozitáři (vytváří ho export z WordPressu se zapnutým odesíláním zmínek)
* a volá POST <web>/api/webmention-send (functions/_lib/webmention-send.js), dokud Function hlásí remaining > 0 – každé
* volání pošle jen malou dávku (limity bezplatného tarifu), nejvýš MAX_ROUNDS kol. Předtím počká, až web vydává stejný
* seznam jako commit (nasazení se projeví se zpožděním). Token není potřeba: Function posílá jen to, co je v nasazeném
* seznamu, a každou zmínku jednou.
*
* Bez webmention/outbox.json (odesílání vypnuté) skončí s kódem 0. Chyba nastavení (Function nenasazená, chybí migrace)
* = kód 1 – workflow skončí chybou a GitHub pošle e-mail. Cíle, které zmínku nepřijaly, chybou nejsou (Function je zkusí
* znovu s odkladem nebo vzdá) – jsou v souhrnu.
*
*   node .site-checks/webmention-send.mjs
*   node .site-checks/webmention-send.mjs --no-wait     bez čekání na nasazení
*
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY). Testy: .site-checks/webmention-send.test.mjs.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { appendFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {String} seznam z exportu (\VARS\WEBMENTION_SEND::MANIFEST_FILE) */
export const MANIFEST_FILE = 'webmention/outbox.json';

/** @type {String} Function odesílání (\VARS\WEBMENTION_SEND::SEND_PATH) */
export const SEND_PATH = 'api/webmention-send';

/** @type {Number} nejvýš volání za běh (každé pošle ~5 zmínek a zpracuje ~25 změněných článků) */
export const MAX_ROUNDS = 40;

/** @type {Number} ms mezi voláními */
export const ROUND_PAUSE_MS = 1000;

/** @type {Number} pokusů o kontrolu nasazení a ms mezi nimi */
export const DEPLOY_CHECKS = 9;
export const DEPLOY_PAUSE_MS = 20000;

/** @type {Number} výsledků vypsaných v souhrnu */
const SHOWN_RESULTS = 30;

/** @type {Object} popisy výsledků (RESULTS ve functions/_lib/webmention-send.js) */
const RESULT_LABELS = Object.freeze( {
	sent: 'odesláno',
	'no-endpoint': 'cíl zmínky nepřijímá',
	retry: 'zkusí se znovu',
	failed: 'neodesláno',
} );

/** @type {String} kořen repozitáře */
const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

/** @returns {Promise<void>} */
const wait = ( /** @type {Number} */ ms ) => new Promise( ( done ) => setTimeout( done, ms ) );

/** @returns {String} JSON v porovnatelném tvaru ('' = neplatný) */
const normalized = function ( /** @type {String} */ text )
{
	try {
		return JSON.stringify( JSON.parse( text ) );
	} catch {
		return '';
	}
};

/**
* @param {Object} options { root, env, argv, fetch, sleep, log, warn, error } – pro testy
* @returns {Promise<Number>} kód ukončení
*/
export const run = async function ( {
	root = ROOT,
	env = process.env,
	argv = process.argv.slice( 2 ),
	fetch: fetchImpl = fetch,
	sleep = wait,
	log = console.log,
	warn = ( text ) => console.log( env.GITHUB_ACTIONS ? `::warning::${ text }` : `Varování: ${ text }` ),
	error = ( text ) => console.log( env.GITHUB_ACTIONS ? `::error::${ text }` : `Chyba: ${ text }` ),
} = {} )
{

	/** @type {String} */
	let local;

	try {
		local = await readFile( resolve( root, MANIFEST_FILE ), 'utf8' );
	} catch {
		log( `Odesílání zmínek je vypnuté – v repozitáři není ${ MANIFEST_FILE } (vytváří ho export se zapnutou volbou „Odesílat zmínky (Webmention)“).` );
		return 0;
	}

	/** @type {URL|null} */
	let site = null;

	try {
		site = new URL( JSON.parse( local )?.origin );
	} catch {
		// níže
	}
	if ( !site || site.protocol !== 'https:' ) {
		error( `${ MANIFEST_FILE } nemá adresu webu (origin) – spusťte export z WordPressu znovu.` );
		return 1;
	}

	/** @type {String} */
	const origin = site.origin;

	if ( !argv.includes( '--no-wait' ) ) {

		/** @type {String} */
		const expected = normalized( local );

		/** @type {Boolean} */
		let live = false;

		for ( let check = 0; check < DEPLOY_CHECKS && !live; check++ ) {
			if ( check > 0 ) {
				await sleep( DEPLOY_PAUSE_MS );
			}
			try {

				/** @type {Response} */
				const response = await fetchImpl( `${ origin }/${ MANIFEST_FILE }`, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout( 15000 ) } );

				live = response.ok && normalized( await response.text() ) === expected;
			} catch {
				live = false;
			}
		}
		if ( !live ) {
			warn( `${ origin }/${ MANIFEST_FILE } se liší od commitu (nasazení ještě neproběhlo nebo selhalo) – odesílá se podle nasazené verze, zbytek dožene další běh.` );
		}
	}

	/** @type {Object} součty za všechna volání */
	const total = { rounds: 0, mode: '', added: 0, changed: 0, removed: 0, retargeted: 0, queued: 0, recorded: 0, initialized: false, sent: 0, noEndpoint: 0, retry: 0, failed: 0, remaining: 0, scheduled: 0, syncError: '', results: [] };

	for ( let round = 0; round < MAX_ROUNDS; round++ ) {
		if ( round > 0 ) {
			await sleep( ROUND_PAUSE_MS );
		}

		/** @type {Response} */
		let response;

		/** @type {Object|null} */
		let body = null;

		try {
			response = await fetchImpl( `${ origin }/${ SEND_PATH }`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{}',
				signal: AbortSignal.timeout( 60000 ),
			} );
			body = await response.json().catch( () => null );
		} catch ( exception ) {
			error( `${ origin }/${ SEND_PATH } neodpověděl: ${ exception?.message ?? exception }` );
			return 1;
		}
		if ( !response.ok || !body ) {

			/** @type {String} */
			const hint = response.status === 404
				? ` Function není nasazená, nebo nasazený web nemá ${ MANIFEST_FILE } (export se zapnutým odesíláním zmínek a hostingem „web i API na Cloudflare Pages“).`
				: '';

			error( `Odesílání zmínek odpovědělo ${ response.status }: ${ body?.message ?? body?.error ?? 'bez popisu' }.${ hint }` );
			return 1;
		}
		total.rounds++;
		total.mode = String( body.mode ?? '' );
		for ( const key of [ 'added', 'changed', 'removed', 'retargeted', 'queued', 'recorded' ] ) {
			total[ key ] += Number( body.sync?.[ key ] ?? 0 );
		}
		total.initialized ||= body.sync?.initialized === true;
		for ( const key of [ 'sent', 'noEndpoint', 'retry', 'failed' ] ) {
			total[ key ] += Number( body[ key ] ?? 0 );
		}
		total.results.push( ...( Array.isArray( body.results ) ? body.results : [] ) );
		total.syncError = body.syncError || total.syncError;
		total.remaining = Number( body.remaining ?? 0 );
		total.scheduled = Number( body.scheduled ?? 0 );
		if ( total.remaining <= 0 ) {
			break;
		}
	}

	/** @type {String[]} */
	const lines = [
		`Odesílání zmínek (Webmention) – ${ origin }, ${ total.mode === 'links' ? 'odpovědi a odkazy v článcích' : 'jen odpovědi' }, počet volání: ${ total.rounds }`,
		total.initialized
			? `- první běh: stav ${ total.recorded } článků zapsán, stávající články zmínky neposílají (pošlou je až po úpravě)`
			: `- články: ${ total.added } nových, ${ total.changed } upravených, ${ total.removed } smazaných${ total.retargeted ? `, ${ total.retargeted } se změněnými cíli bez úpravy (jen zapsáno)` : '' }; do fronty ${ total.queued } zmínek`,
		`- odesláno ${ total.sent }, cíl nepřijímá ${ total.noEndpoint }, zkusí se znovu ${ total.retry }, neodesláno ${ total.failed }`,
		`- ve frontě na teď ${ total.remaining }, odložených ${ total.scheduled }`,
	];

	if ( total.syncError ) {
		warn( `Synchronizace článků: ${ total.syncError }` );
		lines.push( `- synchronizace: ${ total.syncError }` );
	}
	if ( total.remaining > 0 ) {
		warn( `Po ${ MAX_ROUNDS } voláních zbývá ve frontě ${ total.remaining } položek – dokončí je další běh (každých 6 hodin).` );
	}
	for ( const item of total.results.slice( 0, SHOWN_RESULTS ) ) {
		lines.push( `  - ${ item.source } → ${ item.target }: ${ RESULT_LABELS[ item.result ] ?? item.result }${ item.detail ? ` (${ item.detail })` : '' }` );
	}
	if ( total.results.length > SHOWN_RESULTS ) {
		lines.push( `  - … a ${ total.results.length - SHOWN_RESULTS } dalších` );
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
