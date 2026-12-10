/**
* [2026-12-10] Rozesílání článků sledujícím ve fediverzu (ActivityPub). Spouští ho workflow
* .github/workflows/activitypub-delivery.yml po nasazení webu, každé 2 hodiny (opakování nedoručeného) a ručně.
*
* Adresu účtu vezme z activitypub/delivery.json v repozitáři (vytváří ho export z WordPressu se zapnutým fediverzem)
* a volá POST <web>/api/activitypub/deliver s tokenem (functions/_lib/activitypub-delivery.js), dokud Function hlásí
* remaining > 0 – každé volání pošle jen malou dávku (limity bezplatného tarifu), nejvýš MAX_ROUNDS kol. Předtím počká,
* až web na adrese účtu vydává stejný delivery.json jako commit (nasazení se projeví se zpožděním).
*
* Token: proměnná prostředí ACTIVITYPUB_DELIVERY_TOKEN (tajemství repozitáře, stejné jako tajná proměnná projektu Pages –
* .site-checks/activitypub-keygen.mjs). Bez tokenu nebo bez delivery.json (fediverzum vypnuté) skončí upozorněním
* s kódem 0. Chyba nastavení (token nesedí, chybí klíč, Function nenasazená) = kód 1 – workflow skončí chybou a GitHub
* pošle e-mail. Nedoručené aktivity cizím serverům chybou nejsou (Function je zkusí znovu s odkladem) – jsou v souhrnu.
*
*   ACTIVITYPUB_DELIVERY_TOKEN=… node .site-checks/activitypub-deliver.mjs
*   ACTIVITYPUB_DELIVERY_TOKEN=… node .site-checks/activitypub-deliver.mjs --no-wait     bez čekání na nasazení
*
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY). Testy: .site-checks/activitypub.test.mjs.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { appendFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {String} soubor z exportu (\VARS\ACTIVITYPUB::DELIVERY_FILE) */
export const DELIVERY_FILE = 'activitypub/delivery.json';

/** @type {String} Function rozesílání (\VARS\ACTIVITYPUB::DELIVER_PATH) */
export const DELIVER_PATH = 'api/activitypub/deliver';

/** @type {String} proměnná prostředí s tokenem (\VARS\ACTIVITYPUB::DELIVERY_TOKEN_SECRET) */
export const TOKEN_VARIABLE = 'ACTIVITYPUB_DELIVERY_TOKEN';

/** @type {Number} nejvýš volání za běh (každé doručí ~5 aktivit a zpracuje ~5 změn článků) */
export const MAX_ROUNDS = 40;

/** @type {Number} ms mezi voláními */
export const ROUND_PAUSE_MS = 1000;

/** @type {Number} pokusů o kontrolu nasazení a ms mezi nimi */
export const DEPLOY_CHECKS = 9;
export const DEPLOY_PAUSE_MS = 20000;

/** @type {Number} chyb doručení vypsaných v souhrnu */
const SHOWN_ERRORS = 10;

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
		local = await readFile( resolve( root, DELIVERY_FILE ), 'utf8' );
	} catch {
		log( `Fediverzum je vypnuté – v repozitáři není ${ DELIVERY_FILE } (vytváří ho export se zapnutou volbou „Účet webu ve fediverzu“).` );
		return 0;
	}

	/** @type {Object|null} */
	let manifest = null;

	try {
		manifest = JSON.parse( local );
	} catch {
		// níže
	}

	/** @type {URL|null} */
	let actor = null;

	try {
		actor = new URL( manifest?.actor );
	} catch {
		// níže
	}
	if ( !actor || actor.protocol !== 'https:' ) {
		error( `${ DELIVERY_FILE } nemá adresu účtu (actor) – spusťte export z WordPressu znovu.` );
		return 1;
	}

	/** @type {String} */
	const token = String( env[ TOKEN_VARIABLE ] ?? '' ).trim();

	if ( token === '' ) {
		warn( `Chybí tajemství repozitáře ${ TOKEN_VARIABLE } (Settings → Secrets and variables → Actions) – články se sledujícím nerozešlou. Token vytvoří node .site-checks/activitypub-keygen.mjs --token, stejná hodnota patří i do tajné proměnné projektu Cloudflare Pages (functions/README.md, „Fediverzum (ActivityPub)“).` );
		return 0;
	}

	/** @type {String} */
	const origin = actor.origin;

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
				const response = await fetchImpl( `${ origin }/${ DELIVERY_FILE }`, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout( 15000 ) } );

				live = response.ok && normalized( await response.text() ) === expected;
			} catch {
				live = false;
			}
		}
		if ( !live ) {
			warn( `${ origin }/${ DELIVERY_FILE } se liší od commitu (nasazení ještě neproběhlo nebo selhalo) – rozesílá se podle nasazené verze, zbytek dožene další běh.` );
		}
	}

	/** @type {Object} součty za všechna volání */
	const total = { rounds: 0, created: 0, updated: 0, deleted: 0, recorded: 0, actor: false, initialized: false, delivered: 0, failed: 0, dropped: 0, remaining: 0, scheduled: 0, followers: 0, syncError: '', errors: [] };

	for ( let round = 0; round < MAX_ROUNDS; round++ ) {
		if ( round > 0 ) {
			await sleep( ROUND_PAUSE_MS );
		}

		/** @type {Response} */
		let response;

		/** @type {Object|null} */
		let body = null;

		try {
			response = await fetchImpl( `${ origin }/${ DELIVER_PATH }`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${ token }`, 'Content-Type': 'application/json' },
				body: '{}',
				signal: AbortSignal.timeout( 60000 ),
			} );
			body = await response.json().catch( () => null );
		} catch ( exception ) {
			error( `${ origin }/${ DELIVER_PATH } neodpověděl: ${ exception?.message ?? exception }` );
			return 1;
		}
		if ( !response.ok || !body ) {

			/** @type {String} */
			const hint = response.status === 404
				? ' Function není nasazená, nebo wrangler.toml nemá ACTIVITYPUB_ACTOR (export se zapnutým fediverzem a hostingem „web i API na Cloudflare Pages“).'
				: response.status === 401
					? ` Token nesedí – tajemství repozitáře ${ TOKEN_VARIABLE } a tajná proměnná projektu Pages musí mít stejnou hodnotu (po změně tajné proměnné je potřeba nové nasazení).`
					: '';

			error( `Rozesílání odpovědělo ${ response.status }: ${ body?.message ?? body?.error ?? 'bez popisu' }.${ hint }` );
			return 1;
		}
		total.rounds++;
		for ( const key of [ 'created', 'updated', 'deleted', 'recorded' ] ) {
			total[ key ] += Number( body.sync?.[ key ] ?? 0 );
		}
		total.actor ||= body.sync?.actor === true;
		total.initialized ||= body.sync?.initialized === true;
		for ( const key of [ 'delivered', 'failed', 'dropped' ] ) {
			total[ key ] += Number( body[ key ] ?? 0 );
		}
		total.errors.push( ...( Array.isArray( body.errors ) ? body.errors : [] ) );
		total.syncError = body.syncError || total.syncError;
		total.remaining = Number( body.remaining ?? 0 );
		total.scheduled = Number( body.scheduled ?? 0 );
		total.followers = Number( body.followers ?? 0 );
		if ( total.remaining <= 0 ) {
			break;
		}
	}

	/** @type {String[]} */
	const lines = [
		`Fediverzum – rozesílání (${ origin }), počet volání: ${ total.rounds }`,
		total.initialized
			? `- první běh: stav ${ total.recorded } článků zapsán, stávající články se sledujícím neposílají`
			: `- články: ${ total.created } nových, ${ total.updated } upravených, ${ total.deleted } smazaných${ total.actor ? ', upravený profil' : '' }`,
		`- doručeno ${ total.delivered }, k opakování ${ total.failed }, zahozeno ${ total.dropped }`,
		`- sledujících ${ total.followers }; ve frontě na teď ${ total.remaining }, odložených ${ total.scheduled }`,
	];

	if ( total.syncError ) {
		warn( `Synchronizace článků: ${ total.syncError }` );
		lines.push( `- synchronizace: ${ total.syncError }` );
	}
	if ( total.remaining > 0 ) {
		warn( `Po ${ MAX_ROUNDS } voláních zbývá ve frontě ${ total.remaining } položek – dokončí je další běh (každé 2 hodiny).` );
	}
	for ( const item of total.errors.slice( 0, SHOWN_ERRORS ) ) {
		lines.push( `  - ${ item.inbox }: ${ item.error }` );
	}
	if ( total.errors.length > SHOWN_ERRORS ) {
		lines.push( `  - … a ${ total.errors.length - SHOWN_ERRORS } dalších chyb` );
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
