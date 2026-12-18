/**
* [2026-12-10] Fediverzum (ActivityPub) – rozesílání článků sledujícím (Cloudflare Pages Function pro
* /api/activitypub/deliver, volá ho workflow .github/workflows/activitypub-delivery.yml skriptem
* .site-checks/activitypub-deliver.mjs) a fronta doručování, kterou používá i schránka (Accept na Follow).
*
*   POST /api/activitypub/deliver  Authorization: Bearer <ACTIVITYPUB_DELIVERY_TOKEN>
*     → 200 { version, sync: { created, updated, deleted, actor, pending, initialized, recorded } | null, syncError,
*             delivered, failed, dropped, errors, remaining, scheduled, followers }
*
* Jedno volání:
* 1. Synchronizace (syncObjects()): přečte activitypub/delivery.json z právě nasazeného webu (env.ASSETS – stejné nasazení
*    jako Function) a porovná ho s tabulkou ap_objects. Nový článek = Create, změněná verze (čas poslední úpravy) = Update,
*    článek ze seznamu smazaných = Delete, změněný otisk profilu = Update profilu. Aktivity jdou do fronty pro schránky
*    sledujících (sdílená schránka serveru jen jednou). Článek, který v seznamu chybí, ale smazaný uvedený není, se
*    nechává být – pokažený export tak nesmaže články u všech sledujících. Při úplně prvním běhu se jen zapíše stav
*    (stávající články sledujícím nechodí, jinak by noví sledující dostali celý archiv najednou).
*    Najednou nejvýš MAX_CHANGES změn – zbytek příště (remaining > 0 → skript volá znovu).
* 2. Doručení (deliverPending()): nejvýš BATCH_SIZE položek fronty, které jsou na řadě, podepsaných HTTP podpisem
*    (functions/_lib/http-signature.js). Úspěch (2xx) položku smaže; 4xx kromě 401, 408 a 429 ji zahodí (cíl ji nikdy
*    nepřijme – jako Mastodon); jinak se zkusí znovu s delším odkladem (RETRY_BASE_SECONDS × 2^pokus, nejvýš
*    RETRY_MAX_SECONDS) a po MAX_ATTEMPTS pokusech se zahodí. Položky si volání nejdřív zamkne (UPDATE … RETURNING),
*    takže dvě souběžná volání stejnou aktivitu dvakrát nepošlou.
* 3. [2026-12-17] Se zapnutými aplikacemi pro Mastodon (mastodon.js) ještě před doručením jeden naplánovaný příspěvek nebo
*    konec ankety (tick() v mastodon-schedule.js), a když nic na řadě není, úklid starých příspěvků a nepoužitých souborů.
*
* Limity bezplatného tarifu (Workers Free: 50 podrequestů, 50 dotazů D1 a ~10 ms CPU na volání; podpis RSA stojí
* kolem 1 ms): proto malé dávky a víc volání ze skriptu, ne jedno velké.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/activitypub.test.mjs. Popis: functions/README.md,
* „Fediverzum (ActivityPub)“.
*/

import { signedFetch } from './http-signature.js';
import {
	ACTOR_FILE,
	CONTENT_TYPE,
	CONTEXT,
	DELIVERY_FILE,
	DELIVERY_TOKEN_SECRET,
	PUBLIC_AUDIENCE,
	SECURITY_CONTEXT,
	assetJson,
	configOf,
	errorResponse,
	isOwnObject,
	jsonResponse,
	limitedText,
	notConfiguredResponse,
	nowSeconds,
	privateKeyOf,
	typesOf,
} from './activitypub.js';
import { createContext } from './mastodon.js';
import { purgeMedia } from './mastodon-media.js';
import { tick } from './mastodon-schedule.js';
import { purge } from './mastodon-store.js';

/** @type {Number} verze odpovědi */
export const RESPONSE_VERSION = 1;

/** @type {Number} verze souboru activitypub/delivery.json, kterou Function zná (\FUNCTIONS\ACTIVITYPUB\exportFiles()) */
export const MANIFEST_VERSION = 1;

/** @type {Number} doručení na jedno volání */
export const BATCH_SIZE = 5;

/** @type {Number} změn článků (Create / Update / Delete) na jedno volání – každá jsou 2–3 příkazy D1 a soubor z webu */
export const MAX_CHANGES = 5;

/** @type {Number} pokusů o doručení, pak se položka zahodí (s odklady celkem asi 21 hodin) */
export const MAX_ATTEMPTS = 8;

/** @type {Number} sekund prvního odkladu po chybě (další dvojnásobné) */
export const RETRY_BASE_SECONDS = 300;

/** @type {Number} nejdelší odklad */
export const RETRY_MAX_SECONDS = 86400;

/** @type {Number} sekund, na které si volání zamkne položky fronty (déle doručení netrvá – fetch má 10 s) */
export const LEASE_SECONDS = 120;

/** @type {Number} znaků chyby v D1 a v odpovědi */
const ERROR_LIMIT = 300;

/** @type {Object} klíče ap_state */
export const STATE = Object.freeze( {
	INITIALIZED: 'initialized', // čas prvního zápisu stavu
	ACTOR_VERSION: 'actor_version', // otisk profilu, o kterém sledující ví
	LAST_SYNC: 'last_sync_at',
	LAST_DELIVERY: 'last_delivery_at',
} );

/** @type {Object} kódy chyb */
export const ERRORS = Object.freeze( {
	METHOD: 'method-not-allowed',
	UNAUTHORIZED: 'unauthorized', // chybí nebo nesedí token
	WRONG_HOST: 'wrong-host',
	NO_KEY: 'private-key-missing', // tajná proměnná ACTIVITYPUB_PRIVATE_KEY chybí
	DATABASE: 'database', // D1 nedostupná nebo bez migrace 0004
	MANIFEST: 'manifest', // activitypub/delivery.json chybí nebo nepatří tomuto účtu
} );

/** @returns {String} chyba zkrácená */
const errorText = ( /** @type {*} */ error ) => String( error?.message ?? error ).replace( /\s+/g, ' ' ).slice( 0, ERROR_LIMIT );

/** @returns {Object} příkaz D1: hodnota stavu (value je TEXT – čísla jako řetězec, D1 by je vázala jako REAL „123.0“) */
const stateStatement = ( /** @type {Object} */ db, /** @type {String} */ key, /** @type {String} */ value, /** @type {Number} */ now ) => db.prepare(
	'INSERT INTO ap_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( key ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
).bind( key, value, now );

/** @returns {Number} sekund odkladu po pokusu attempts (1 = první nepovedený) */
export const retryDelay = ( /** @type {Number} */ attempts ) => Math.min( RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.max( 0, attempts - 1 ) );

/** @returns {Boolean} zahodit po odpovědi se stavem status? (Mastodon: 4xx kromě 401, 408, 429) */
export const isUnsalvageable = ( /** @type {Number} */ status ) => status >= 400 && status < 500 && ![ 401, 408, 429 ].includes( status );

/** @returns {Promise<Boolean>} shoduje se token? (porovnání otisků v konstantním čase) */
export const tokenMatches = async function ( /** @type {String} */ given, /** @type {String} */ expected )
{
	if ( typeof given !== 'string' || typeof expected !== 'string' || expected === '' ) {
		return false;
	}

	/** @type {TextEncoder} */
	const encoder = new TextEncoder();

	/** @type {Uint8Array[]} */
	const [ left, right ] = await Promise.all( [ given, expected ].map( async ( value ) => new Uint8Array( await crypto.subtle.digest( 'SHA-256', encoder.encode( value ) ) ) ) );

	/** @type {Number} */
	let difference = 0;

	for ( let index = 0; index < left.length; index++ ) {
		difference |= left[ index ] ^ right[ index ];
	}
	return difference === 0;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Fronta

/** @type {String} SQL: schránky sledujících – sdílená schránka serveru místo osobních, každá jednou */
const FOLLOWER_INBOXES_SQL = "SELECT DISTINCT CASE WHEN shared_inbox != '' THEN shared_inbox ELSE inbox END AS target FROM ap_followers";

/** @returns {Promise<String[]>} schránky sledujících (FOLLOWER_INBOXES_SQL) */
export const followerInboxes = async function ( /** @type {Object} */ db )
{

	/** @type {Object} */
	const { results } = await db.prepare( FOLLOWER_INBOXES_SQL + ' ORDER BY target' ).all();

	return results.map( ( row ) => row.target );
};

/**
* Příkazy D1, které aktivitu zařadí do fronty pro všechny sledující (do batch() volajícího) – schránky vybere jeden
* příkaz INSERT … SELECT, takže počet příkazů nezávisí na počtu sledujících (limit dotazů D1 na volání).
*
* @returns {Object[]} připravené příkazy
*/
export const enqueueForFollowers = ( /** @type {Object} */ db, /** @type {Object} */ activity, /** @type {Number} */ now ) => [
	db.prepare( 'INSERT OR IGNORE INTO ap_activities ( id, body, created_at ) VALUES ( ?1, ?2, ?3 )' ).bind( activity.id, JSON.stringify( activity ), now ),
	db.prepare( `INSERT OR IGNORE INTO ap_deliveries ( activity, inbox, next_at, created_at ) SELECT ?1, target, ?2, ?2 FROM ( ${ FOLLOWER_INBOXES_SQL } )` ).bind( activity.id, now ),
];

/** @returns {Object[]} příkazy D1, které aktivitu zařadí do fronty pro jednu schránku (Accept sledujícímu) */
export const enqueueForInbox = ( /** @type {Object} */ db, /** @type {Object} */ activity, /** @type {String} */ inbox, /** @type {Number} */ now ) => [
	db.prepare( 'INSERT OR IGNORE INTO ap_activities ( id, body, created_at ) VALUES ( ?1, ?2, ?3 )' ).bind( activity.id, JSON.stringify( activity ), now ),
	db.prepare( 'INSERT OR IGNORE INTO ap_deliveries ( activity, inbox, next_at, created_at ) VALUES ( ?1, ?2, ?3, ?3 )' ).bind( activity.id, inbox, now ),
];

/** @returns {Object[]} [2026-12-16] příkazy D1, které aktivitu zařadí do fronty pro vybrané schránky (aplikace pro Mastodon) – počet příkazů na počtu schránek nezávisí */
export const enqueueForInboxes = ( /** @type {Object} */ db, /** @type {Object} */ activity, /** @type {String[]} */ inboxes, /** @type {Number} */ now ) => [
	db.prepare( 'INSERT OR IGNORE INTO ap_activities ( id, body, created_at ) VALUES ( ?1, ?2, ?3 )' ).bind( activity.id, JSON.stringify( activity ), now ),
	db.prepare( 'INSERT OR IGNORE INTO ap_deliveries ( activity, inbox, next_at, created_at ) SELECT ?1, value, ?3, ?3 FROM json_each( ?2 )' ).bind( activity.id, JSON.stringify( inboxes ), now ),
];

/** @returns {Object[]} [2026-12-17] příkazy D1, které zařadí do fronty víc různých aktivit, každou pro jednu schránku: [ { activity, inbox } ] */
export const enqueueActivities = function ( /** @type {Object} */ db, /** @type {Object[]} */ items, /** @type {Number} */ now )
{

	/** @type {String} */
	const rows = JSON.stringify( items.map( ( item ) => ( { id: item.activity.id, body: JSON.stringify( item.activity ), inbox: item.inbox } ) ) );

	return items.length ? [
		db.prepare( "INSERT OR IGNORE INTO ap_activities ( id, body, created_at ) SELECT value ->> 'id', value ->> 'body', ?2 FROM json_each( ?1 )" ).bind( rows, now ),
		db.prepare( "INSERT OR IGNORE INTO ap_deliveries ( activity, inbox, next_at, created_at ) SELECT value ->> 'id', value ->> 'inbox', ?2, ?2 FROM json_each( ?1 )" ).bind( rows, now ),
	] : [];
};

/**
* Doručí položky fronty, které jsou na řadě.
*
* @param {Object} options { config, privateKey, limit, activity (jen tahle aktivita – Accept ze schránky), now (sekundy), fetch }
* @returns {Promise<Object>} { delivered, failed, dropped, errors: [ { inbox, error } ] }
*/
export const deliverPending = async function ( /** @type {Object} */ db, { config, privateKey, limit = BATCH_SIZE, activity = null, now = nowSeconds(), fetch: fetchImpl = fetch } )
{

	/** @type {Object} */
	const result = { delivered: 0, failed: 0, dropped: 0, errors: [] };

	/** @type {Object} položky zamčené pro toto volání (souběžné volání je už nevybere) */
	const { results: claimed } = await db.prepare(
		'UPDATE ap_deliveries SET next_at = ?1 + ?2 WHERE id IN ( SELECT id FROM ap_deliveries WHERE next_at <= ?1' + ( activity !== null ? ' AND activity = ?4' : '' ) + ' ORDER BY next_at, id LIMIT ?3 ) RETURNING id, activity, inbox, attempts'
	).bind( ...[ now, LEASE_SECONDS, limit, ...( activity !== null ? [ activity ] : [] ) ] ).all();

	if ( !claimed.length ) {
		return result;
	}

	/** @type {String[]} */
	const activityIds = [ ...new Set( claimed.map( ( row ) => row.activity ) ) ];

	/** @type {Object} */
	const { results: bodies } = await db.prepare( `SELECT id, body FROM ap_activities WHERE id IN ( ${ activityIds.map( ( _, index ) => '?' + ( index + 1 ) ).join( ', ' ) } )` ).bind( ...activityIds ).all();

	/** @type {Map<String, String>} */
	const bodyOf = new Map( bodies.map( ( row ) => [ row.id, row.body ] ) );

	/** @type {Object[]} */
	const statements = [];

	await Promise.all( claimed.map( async ( row ) => {

		/** @type {String|undefined} */
		const body = bodyOf.get( row.activity );

		/** @type {Number} */
		let status = 0;

		/** @type {String} */
		let error = '';

		if ( body === undefined ) {
			status = 410; // aktivita zmizela – položka nemá co poslat
			error = 'aktivita chybí v ap_activities';
		} else {
			try {

				/** @type {Response} */
				const response = await signedFetch( { method: 'POST', url: row.inbox, body, keyId: config.keyId, privateKey, now: new Date( now * 1000 ), contentType: CONTENT_TYPE, accept: CONTENT_TYPE, userAgent: config.userAgent, fetch: fetchImpl } );

				status = response.status;
				if ( !response.ok ) {
					error = `HTTP ${ response.status }: ${ ( await limitedText( response, 2048 ).catch( () => '' ) ?? '' ).trim() }`;
				} else {
					await response.body?.cancel().catch( () => {} );
				}
			} catch ( exception ) {
				error = errorText( exception );
			}
		}
		if ( status >= 200 && status < 300 ) {
			result.delivered++;
			statements.push( db.prepare( 'DELETE FROM ap_deliveries WHERE id = ?1' ).bind( row.id ) );
			return;
		}
		result.errors.push( { inbox: row.inbox, activity: row.activity, error: errorText( error ) } );
		if ( isUnsalvageable( status ) || row.attempts + 1 >= MAX_ATTEMPTS ) {
			result.dropped++;
			statements.push( db.prepare( 'DELETE FROM ap_deliveries WHERE id = ?1' ).bind( row.id ) );
			return;
		}
		result.failed++;
		statements.push( db.prepare( 'UPDATE ap_deliveries SET attempts = attempts + 1, next_at = ?2, last_error = ?3 WHERE id = ?1' ).bind( row.id, now + retryDelay( row.attempts + 1 ), errorText( error ) ) );
	} ) );

	statements.push( db.prepare( 'DELETE FROM ap_activities WHERE NOT EXISTS ( SELECT 1 FROM ap_deliveries WHERE ap_deliveries.activity = ap_activities.id )' ) );
	statements.push( stateStatement( db, STATE.LAST_DELIVERY, String( now ), now ) );
	await db.batch( statements );
	return result;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Aktivity

/** @returns {Object} adresáti článku webu (veřejné + sledující) */
const audience = ( /** @type {Object} */ config ) => ( { to: [ PUBLIC_AUDIENCE ], cc: [ config.followers ] } );

/** @returns {Object} objekt bez @context (do aktivity) */
const withoutContext = function ( /** @type {Object} */ document )
{

	/** @type {Object} */
	const { '@context': context, ...rest } = document;

	return rest;
};

/**
* Create / Update článku – Create stejný jako v outboxu (\FUNCTIONS\ACTIVITYPUB\createActivity()).
*
* @param {String} kind create / update
* @param {Object} document objekt článku ze souboru (s @context)
* @param {String} suffix doplněk ID u Update a opětovného Create (verze)
* @returns {Object}
*/
export const articleActivity = function ( kind, /** @type {Object} */ config, /** @type {Object} */ document, /** @type {String} */ suffix = '' )
{

	/** @type {Object} */
	const object = withoutContext( document );

	return {
		'@context': document[ '@context' ] ?? CONTEXT,
		id: object.id + ( kind === 'create' ? '#create' : '#update' ) + ( suffix !== '' ? '-' + suffix : '' ),
		type: kind === 'create' ? 'Create' : 'Update',
		actor: config.actorId,
		published: kind === 'create' ? object.published : object.updated ?? object.published,
		to: object.to ?? audience( config ).to,
		cc: object.cc ?? audience( config ).cc,
		object,
	};
};

/** @returns {Object} Delete smazaného článku */
export const deleteActivity = ( /** @type {Object} */ config, /** @type {String} */ id ) => ( {
	'@context': CONTEXT,
	id: id + '#delete',
	type: 'Delete',
	actor: config.actorId,
	...audience( config ),
	object: { id, type: 'Tombstone' },
} );

/** @returns {Object} Update profilu účtu */
export const actorUpdateActivity = ( /** @type {Object} */ config, /** @type {Object} */ document, /** @type {String} */ version ) => ( {
	'@context': document[ '@context' ] ?? [ CONTEXT, SECURITY_CONTEXT ],
	id: config.actorId + '#update-' + version.slice( 0, 16 ),
	type: 'Update',
	actor: config.actorId,
	...audience( config ),
	object: withoutContext( document ),
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Synchronizace s exportem

/**
* Porovná activitypub/delivery.json s ap_objects a zařadí aktivity do fronty.
*
* @param {Object} options { config, now, maxChanges }
* @returns {Promise<Object>} { created, updated, deleted, actor (Boolean), pending (změny na příště), initialized (první běh) }
*/
export const syncObjects = async function ( /** @type {Object} */ env, { config, now = nowSeconds(), maxChanges = MAX_CHANGES } )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Object} */
	const manifest = await assetJson( env, config, DELIVERY_FILE );

	if ( manifest?.version !== MANIFEST_VERSION || manifest.actor !== config.actorId || !Array.isArray( manifest.objects ) || !Array.isArray( manifest.deleted ) ) {

		/** @type {Error} */
		const error = new Error( `${ DELIVERY_FILE } nepatří účtu ${ config.actorId } nebo má neznámou verzi – je web exportovaný se zapnutým fediverzem?` );

		error.code = ERRORS.MANIFEST;
		throw error;
	}

	/** @type {Object[][]} */
	const [ stateRows, knownRows, followerRows ] = ( await db.batch( [
		db.prepare( 'SELECT key, value FROM ap_state' ),
		db.prepare( 'SELECT id, version, deleted FROM ap_objects' ),
		db.prepare( 'SELECT COUNT(*) AS followers FROM ap_followers' ),
	] ) ).map( ( item ) => item.results );

	/** @type {Map<String, String>} */
	const state = new Map( stateRows.map( ( row ) => [ row.key, row.value ] ) );

	/** @type {Map<String, Object>} */
	const known = new Map( knownRows.map( ( row ) => [ row.id, row ] ) );

	/** @type {Boolean} první běh – jen zapsat stav, nic neposílat */
	const initializing = !state.has( STATE.INITIALIZED );

	/** @type {Object[]} změny v pořadí manifestu (nejstarší články první) */
	const changes = [];

	for ( const item of manifest.objects ) {
		if ( !isOwnObject( config, item?.id ) || typeof item.version !== 'string' ) {
			continue;
		}

		/** @type {Object|undefined} */
		const row = known.get( item.id );

		if ( !row ) {
			changes.push( { kind: 'create', id: item.id, version: item.version } );
		} else if ( row.deleted ) {
			changes.push( { kind: 'create', id: item.id, version: item.version, again: true } );
		} else if ( row.version !== item.version ) {
			changes.push( { kind: 'update', id: item.id, version: item.version } );
		}
	}
	for ( const id of manifest.deleted ) {
		if ( !isOwnObject( config, id ) ) {
			continue;
		}

		/** @type {Object|undefined} */
		const row = known.get( id );

		if ( !row ) {
			changes.push( { kind: 'forget', id } ); // o článku sledující nikdy nevěděli – jen zapsat jako smazaný
		} else if ( !row.deleted ) {
			changes.push( { kind: 'delete', id } );
		}
	}

	/** @type {Boolean} posílat? (bez sledujících se jen zapíše stav – soubory objektů se nečtou) */
	const sending = !initializing && Number( followerRows[ 0 ]?.followers ?? 0 ) > 0;

	/** @type {Object} */
	const summary = { created: 0, updated: 0, deleted: 0, actor: false, pending: 0, initialized: initializing, recorded: initializing ? changes.length : 0 }; // první běh: nic se neposílá, počty jsou 0 a recorded = zapsané články

	/** @type {Object[]} */
	const statements = [];

	/** @type {Object[]} při prvním běhu se zapíše všechno (bez posílání), jinak nejvýš maxChanges */
	const batch = initializing ? changes : changes.slice( 0, maxChanges );

	summary.pending = changes.length - batch.length;
	for ( const change of batch ) {
		if ( change.kind === 'forget' || change.kind === 'delete' ) {
			if ( change.kind === 'delete' && sending ) {
				statements.push( ...enqueueForFollowers( db, deleteActivity( config, change.id ), now ) );
			}
			if ( change.kind === 'delete' && !initializing ) {
				summary.deleted++;
			}
			statements.push( db.prepare( 'INSERT INTO ap_objects ( id, version, deleted, created_at, updated_at ) VALUES ( ?1, ?2, 1, ?3, ?3 ) ON CONFLICT ( id ) DO UPDATE SET deleted = 1, updated_at = excluded.updated_at' ).bind( change.id, known.get( change.id )?.version ?? '', now ) );
			continue;
		}
		if ( sending ) {

			/** @type {Object} */
			const document = await assetJson( env, config, new URL( change.id ).pathname );

			if ( document?.id !== change.id || !typesOf( document ).includes( 'Article' ) ) {
				throw new Error( `${ change.id }: soubor objektu nesedí s ${ DELIVERY_FILE } (jiné ID nebo typ)` );
			}
			statements.push( ...enqueueForFollowers( db, articleActivity( change.kind, config, document, change.kind === 'update' || change.again ? change.version : '' ), now ) );
		}
		if ( !initializing ) {
			summary[ change.kind === 'create' ? 'created' : 'updated' ]++;
		}
		statements.push( db.prepare( 'INSERT INTO ap_objects ( id, version, deleted, created_at, updated_at ) VALUES ( ?1, ?2, 0, ?3, ?3 ) ON CONFLICT ( id ) DO UPDATE SET version = excluded.version, deleted = 0, updated_at = excluded.updated_at' ).bind( change.id, change.version, now ) );
	}

	/** @type {String} */
	const actorVersion = typeof manifest.actorVersion === 'string' ? manifest.actorVersion : '';

	if ( actorVersion !== '' && state.get( STATE.ACTOR_VERSION ) !== actorVersion ) {
		if ( sending ) {

			/** @type {Object} */
			const document = await assetJson( env, config, ACTOR_FILE );

			if ( document?.id !== config.actorId ) {
				throw new Error( `${ ACTOR_FILE }: ID profilu nesedí s ${ config.actorId }` );
			}
			statements.push( ...enqueueForFollowers( db, actorUpdateActivity( config, document, actorVersion ), now ) );
		}
		summary.actor = !initializing;
		statements.push( stateStatement( db, STATE.ACTOR_VERSION, actorVersion, now ) );
	}
	if ( initializing ) {
		statements.push( db.prepare( 'INSERT OR IGNORE INTO ap_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( STATE.INITIALIZED, String( now ), now ) );
	}
	statements.push( stateStatement( db, STATE.LAST_SYNC, String( now ), now ) );
	await db.batch( statements );
	return summary;
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/activitypub/deliver

/**
* @param {Object} context kontext Pages Function ({ request, env, waitUntil })
* @param {Object} options pro testy: now (sekundy), fetch (odchozí požadavky), waitUntil
* @returns {Promise<Response>}
*/
export const handleDeliverRequest = async function ( { request, env, waitUntil }, options = {} )
{

	/** @type {Object|null} */
	const config = configOf( env );

	if ( !config ) {
		return notConfiguredResponse();
	}
	if ( request.method !== 'POST' ) {
		return errorResponse( 405, ERRORS.METHOD, 'Rozesílání se spouští požadavkem POST.', { Allow: 'POST' } );
	}

	/** @type {URL} */
	const url = new URL( request.url );

	if ( url.host !== config.host && url.hostname !== 'localhost' ) {
		return errorResponse( 403, ERRORS.WRONG_HOST, `Rozesílání běží jen na adrese účtu (${ config.origin }).` );
	}

	/** @type {String} */
	const given = /^Bearer\s+(\S+)$/i.exec( request.headers.get( 'Authorization' ) ?? '' )?.[ 1 ] ?? '';

	if ( !await tokenMatches( given, String( env[ DELIVERY_TOKEN_SECRET ] ?? '' ) ) ) {
		return errorResponse( 401, ERRORS.UNAUTHORIZED, `Chybí nebo nesedí token rozesílání (tajná proměnná ${ DELIVERY_TOKEN_SECRET } projektu Pages a stejné tajemství repozitáře).`, { 'WWW-Authenticate': 'Bearer' } );
	}

	/** @type {CryptoKey|null} */
	let privateKey;

	try {
		privateKey = await privateKeyOf( env );
	} catch ( error ) {
		return errorResponse( 503, ERRORS.NO_KEY, errorText( error ) );
	}
	if ( !privateKey ) {
		return errorResponse( 503, ERRORS.NO_KEY, 'Chybí tajná proměnná ACTIVITYPUB_PRIVATE_KEY projektu Pages (soukromý klíč – .site-checks/activitypub-keygen.mjs).' );
	}
	if ( !env.DB || typeof env.DB.batch !== 'function' ) {
		return errorResponse( 503, ERRORS.DATABASE, 'Chybí vazba databáze D1 (DB) ve wrangler.toml.' );
	}

	/** @type {Number} */
	const now = options.now ?? nowSeconds();

	/** @type {Object} */
	const body = { version: RESPONSE_VERSION, sync: null, syncError: '', delivered: 0, failed: 0, dropped: 0, errors: [], remaining: 0, scheduled: 0, followers: 0 };

	try {
		try {
			body.sync = await syncObjects( env, { config, now } );
		} catch ( error ) {
			if ( /no such table/i.test( String( error?.message ?? error ) ) ) {
				throw error;
			}
			body.syncError = errorText( error ); // fronta se doručuje i tak
		}

		/** @type {Object|null} [2026-12-16] aplikace pro Mastodon – rozesílání kvůli nim selhat nesmí */
		const clients = createContext( { env, waitUntil }, { ...options, now } );

		/** @type {Boolean} změny článků – na naplánované příspěvky by už nemusely zbýt dotazy D1, udělá je další volání */
		const busy = [ 'created', 'updated', 'deleted', 'recorded' ].some( ( key ) => Number( body.sync?.[ key ] ?? 0 ) > 0 );

		/** @type {Number} [2026-12-17] naplánovaný příspěvek nebo konec ankety – jeden na volání; > 0 = zavolat ještě jednou, může toho být víc */
		const more = !clients ? 0 : busy ? 1 : await tick( clients ).catch( ( error ) => {
			console.warn( errorText( error ) );
			return 0;
		} );

		/** @type {Object} */
		const delivery = await deliverPending( env.DB, { config, privateKey, now, fetch: options.fetch ?? fetch } );

		Object.assign( body, delivery );

		/** @type {Object|null} */
		const counts = await env.DB.prepare( 'SELECT ( SELECT COUNT(*) FROM ap_deliveries WHERE next_at <= ?1 ) AS due, ( SELECT COUNT(*) FROM ap_deliveries WHERE next_at > ?1 ) AS later, ( SELECT COUNT(*) FROM ap_followers ) AS followers' ).bind( now ).first();

		body.remaining = Number( counts?.due ?? 0 ) + Number( body.sync?.pending ?? 0 ) + more;
		body.scheduled = Number( counts?.later ?? 0 );
		body.followers = Number( counts?.followers ?? 0 );

		// [2026-12-16] úklid starých příspěvků a [2026-12-17] nepoužitých souborů, když zbývají dotazy D1
		for ( const task of clients && !more ? [ purge, purgeMedia ] : [] ) {
			await task( clients ).catch( ( error ) => console.warn( errorText( error ) ) );
		}
	} catch ( error ) {
		console.error( error );
		return errorResponse( 503, ERRORS.DATABASE, /no such table/i.test( String( error?.message ?? error ) )
			? 'Tabulky fediverza v D1 chybí – migrace 0004_ddt_activitypub.sql ještě neproběhla (spustí ji workflow při nasazení).'
			: 'Databáze D1 neodpověděla: ' + errorText( error ) );
	}
	return jsonResponse( body );
};
