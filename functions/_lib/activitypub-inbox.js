/**
* [2026-12-10] Fediverzum (ActivityPub) – schránka účtu webu (Cloudflare Pages Function pro /api/activitypub/inbox;
* v profilu je to inbox i sdílená schránka endpoints.sharedInbox). Sem posílají servery fediverza aktivity:
*
*   POST /api/activitypub/inbox  tělo = aktivita JSON (application/activity+json), podepsaná podpisem HTTP
*     → 202 bez těla (přijato), 401 { error, message } (podpis), 4xx / 503 (jiná chyba – 503 server zkusí znovu)
*
* Ověření (každý požadavek): adresa = doména účtu, velikost do MAX_BODY_BYTES, podpis HTTP pokrývá cíl, host, čas a otisk
* těla (functions/_lib/http-signature.js), klíč patří účtu v poli actor. Veřejný klíč odesílatele se stáhne z jeho profilu
* podepsaným GET a uloží do ap_actors (na ACTOR_CACHE_SECONDS; když podpis s uloženým klíčem nesedí, stáhne se znovu –
* výměna klíče).
*
* Co se s aktivitou stane:
* - Follow účtu webu → sledující do ap_followers a hned Accept (fronta ap_deliveries; nepovede-li se hned, doručí ho
*   rozesílání z workflow). Web sledující neschvaluje (manuallyApprovesFollowers: false v profilu).
* - Undo Follow → sledující pryč. Delete účtu (actor = object) → sledující, uložený profil i jeho reakce pryč; Delete
*   neznámého účtu se bez stahování ignoruje (servery je posílají hromadně a profil už neexistuje).
* - Update profilu → nové údaje (i schránky sledujícího).
* - Create odpovědi na článek webu (inReplyTo = activitypub/objects/…) nebo na už uloženou odpověď, Like a Announce
*   článku, jejich Update / Delete / Undo → ap_interactions (pro komentáře z fediverza a počty – další kroky; obsah se
*   ukládá tak, jak přišel, čistí ho až ten, kdo ho zobrazí). Viditelnost (public / unlisted / private) se ukládá, aby
*   neveřejné odpovědi na web nikdy nešly.
* - [2026-12-16] Se zapnutým přihlašováním z aplikací pro Mastodon (mastodon.js) navíc příspěvky sledovaných účtů, zmínky,
*   sdílení, odpověď na naše sledování (Accept / Reject) a oznámení – handleClientActivity() v mastodon-inbox.js.
* - [2026-12-17] Od účtu nebo serveru, který je v aplikaci zablokovaný (mastodon-relations.js), se přijme jen Undo, Delete
*   a Block; ostatní se zahodí, než se cokoli uloží – ani odpověď pod článek.
* - Cokoli jiného (Flag, EmojiReact…) se přijme (202) a zahodí; [2026-12-17] Move a QuoteRequest umí jen přihlášení z aplikací
*   pro Mastodon (handleClientActivity()).
*
* Limity bezplatného tarifu: ověření podpisu je levné, stažení profilu je jeden podrequest a jeden podpis RSA, Accept
* další. Ochrana proti zahlcení: pravidlo Rate limiting v Cloudflare (functions/README.md).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/activitypub.test.mjs. Popis: functions/README.md,
* „Fediverzum (ActivityPub)“.
*/

import { VERIFY_ERRORS, checkRequest, verifyParsed } from './http-signature.js';
import {
	CONTEXT,
	VISIBILITY,
	actorFacts,
	cleanUrl,
	configOf,
	errorResponse,
	fetchDocument,
	idOf,
	isOwnObject,
	limitedBytes,
	notConfiguredResponse,
	nowSeconds,
	originOf,
	privateKeyOf,
	typesOf,
	visibilityOf,
} from './activitypub.js';
import { deliverPending, enqueueForInbox } from './activitypub-delivery.js';
import { createContext, isMigrationMissing } from './mastodon.js';
import { handleClientActivity } from './mastodon-inbox.js';
import { isVote } from './mastodon-polls.js';
import { isRefused } from './mastodon-relations.js';
import { tick } from './mastodon-schedule.js';

export { VISIBILITY, visibilityOf }; // [2026-12-16] definice v activitypub.js (používá je i API aplikací pro Mastodon)

/** @type {Number} bajtů těla aktivity (odpověď s dlouhým textem má jednotky kB) */
export const MAX_BODY_BYTES = 256 * 1024;

/** @type {Number} sekund, po které platí uložený profil (klíč) cizího účtu */
export const ACTOR_CACHE_SECONDS = 7 * 86400;

/** @type {Number} sekund – uložený profil mladší než tohle se po nesedícím podpisu znovu nestahuje */
export const ACTOR_REFRESH_SECONDS = 600;

/** @type {Number} znaků obsahu odpovědi a celého objektu JSON v ap_interactions */
export const MAX_CONTENT_CHARACTERS = 64 * 1024;

/** @type {Object} typy reakcí v ap_interactions.type */
export const INTERACTIONS = Object.freeze( {
	REPLY: 'reply',
	LIKE: 'like',
	ANNOUNCE: 'announce',
} );

/** @type {Set<String>} typy objektů, které se berou jako odpověď */
const REPLY_TYPES = new Set( [ 'Note', 'Article', 'Page', 'Question' ] );

/** @type {Set<String>} typy účtů (Update profilu) */
const ACTOR_TYPES = new Set( [ 'Person', 'Organization', 'Service', 'Application', 'Group' ] );

/** @type {Set<String>} typy obsahu, které schránka přijme (Mastodon posílá application/activity+json) */
const CONTENT_TYPES = new Set( [ 'application/activity+json', 'application/ld+json', 'application/json' ] );

/** @type {Object} kódy chyb (podpis: VERIFY_ERRORS z http-signature.js) */
export const ERRORS = Object.freeze( {
	METHOD: 'method-not-allowed',
	WRONG_HOST: 'wrong-host',
	CONTENT_TYPE: 'unsupported-content-type',
	TOO_LARGE: 'too-large',
	INVALID: 'invalid-activity',
	KEY: 'key-unavailable', // klíč odesílatele nejde získat
	ACTOR_MISMATCH: 'actor-mismatch', // podepsal jiný účet, než je v poli actor
	DATABASE: 'database',
} );

/** @returns {Response} 202 bez těla */
const accepted = () => new Response( null, { status: 202, headers: { 'Cache-Control': 'no-store' } } );

/** @returns {String} text omezený na znaky */
const limited = ( /** @type {*} */ value, /** @type {Number} */ length ) => typeof value === 'string' ? value.slice( 0, length ) : '';

/** @returns {Object} údaje uloženého účtu ve tvaru actorFacts() */
const rowFacts = ( /** @type {Object} */ row ) => ( {
	id: row.id,
	keyId: row.key_id,
	publicKey: row.public_key,
	inbox: row.inbox,
	sharedInbox: row.shared_inbox,
	handle: row.handle,
	name: row.name,
	url: row.url,
	icon: row.icon,
	fetchedAt: row.fetched_at,
} );

/** @returns {Object} příkaz D1: uložit / aktualizovat účet */
const storeActorStatement = ( /** @type {Object} */ db, /** @type {Object} */ facts, /** @type {Number} */ now ) => db.prepare(
	'INSERT INTO ap_actors ( id, key_id, public_key, inbox, shared_inbox, handle, name, url, icon, fetched_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 ) '
	+ 'ON CONFLICT ( id ) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key, inbox = excluded.inbox, shared_inbox = excluded.shared_inbox, '
	+ 'handle = excluded.handle, name = excluded.name, url = excluded.url, icon = excluded.icon, fetched_at = excluded.fetched_at'
).bind( facts.id, facts.keyId, facts.publicKey, facts.inbox, facts.sharedInbox, facts.handle, facts.name, facts.url, facts.icon, now );

/**
* Stáhne účet podle keyId: dokument na adrese klíče je buď profil (Mastodon – keyId = profil#main-key), nebo samostatný
* klíč s owner (GoToSocial a další) – pak se stáhne i profil vlastníka. Klíč musí být z domény účtu.
*
* @returns {Promise<Object>} údaje actorFacts(); vyhodí chybu (error.status z HTTP)
*/
const fetchActorByKey = async function ( /** @type {String} */ keyId, /** @type {Object} */ options )
{

	/** @type {Object} */
	let document = await fetchDocument( keyId, options );

	if ( typeof document.publicKeyPem === 'string' && document.owner !== undefined && !document.inbox ) {
		document = await fetchDocument( idOf( document.owner ), options );
	}

	/** @type {Object|null} */
	const facts = actorFacts( document, keyId );

	if ( !facts || originOf( facts.id ) !== originOf( keyId ) ) {
		throw new Error( `${ keyId }: dokument není účet s tímto klíčem` );
	}
	return facts;
};

/**
* Ověří podpis požadavku a najde účet, který ho podepsal.
*
* @param {Object} context { db, now (sekundy) }
* @param {Object} fetchOptions volby fetchDocument() – { config, privateKey, fetch, now (Date) }
* @returns {Promise<Object>} { facts } nebo { response } (odpověď chyby, u Delete neznámého účtu 202)
*/
const authenticate = async function ( /** @type {Object} */ parsed, /** @type {Object} */ parts, /** @type {Object} */ activity, context, fetchOptions )
{
	const { db, now } = context;

	/** @type {String} */
	const keyId = cleanUrl( parsed.keyId, true );

	if ( keyId === '' ) {
		return { response: errorResponse( 401, ERRORS.KEY, 'keyId podpisu není adresa https://.' ) };
	}

	/** @type {Boolean} smazání účtu – po smazání jeho profil (a klíč) už stáhnout nejde */
	const accountDeletion = typesOf( activity ).includes( 'Delete' ) && idOf( activity.object ) === idOf( activity.actor );

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT * FROM ap_actors WHERE key_id = ?1 ORDER BY fetched_at DESC LIMIT 1' ).bind( keyId ).first();

	/** @type {Object|null} */
	let facts = row ? rowFacts( row ) : null;

	/** @type {Boolean} */
	let fresh = false;

	/** @returns {Promise<Boolean>} stáhl se? */
	const refresh = async () => {
		try {
			facts = { ...await fetchActorByKey( keyId, fetchOptions ), fetchedAt: now };
			fresh = true;
			await storeActorStatement( db, facts, now ).run();
			return true;
		} catch ( error ) {
			console.warn( `ActivityPub: klíč ${ keyId } nejde získat – ${ error?.message ?? error }` );
			return false;
		}
	};

	if ( !facts ) {
		if ( accountDeletion ) {
			return { response: accepted() }; // neznámý účet – nic o něm nemáme, není co mazat
		}
		if ( !await refresh() ) {
			return { response: errorResponse( 401, ERRORS.KEY, 'Klíč odesílatele nejde stáhnout.' ) };
		}
	} else if ( facts.fetchedAt < now - ACTOR_CACHE_SECONDS && !accountDeletion ) {
		await refresh(); // nepovede-li se, ověří se uloženým klíčem
	}

	/** @type {Boolean} */
	let valid = await verifyParsed( parsed, parts, facts.publicKey );

	if ( !valid && !fresh && !accountDeletion && facts.fetchedAt < now - ACTOR_REFRESH_SECONDS && await refresh() ) {
		valid = await verifyParsed( parsed, parts, facts.publicKey );
	}
	if ( !valid ) {
		return { response: errorResponse( 401, VERIFY_ERRORS.INVALID, 'Podpis HTTP nesedí s klíčem odesílatele.' ) };
	}
	if ( idOf( activity.actor ) !== facts.id ) {
		return { response: errorResponse( 401, ERRORS.ACTOR_MISMATCH, 'Aktivitu podepsal jiný účet, než je v poli actor.' ) };
	}
	return { facts };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Zpracování aktivit

/**
* Follow: uložit sledujícího a poslat Accept.
*
* @returns {Promise<String|null>} ID aktivity Accept k okamžitému doručení, null = nic
*/
const handleFollow = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config, now } = context;

	/** @type {String} */
	const followId = cleanUrl( idOf( activity ), true );

	if ( idOf( activity.object ) !== config.actorId || followId === '' ) {
		return null; // sledování někoho jiného – na tomto webu nikdo jiný není
	}

	/** @type {String} krátký otisk ID sledování – ID přijetí je na doméně webu a pro stejné sledování stejné */
	const hash = [ ...new Uint8Array( await crypto.subtle.digest( 'SHA-256', new TextEncoder().encode( followId ) ) ) ].slice( 0, 16 ).map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );

	/** @type {Object} */
	const accept = {
		'@context': CONTEXT,
		id: `${ config.actorId }#accepts/follows/${ hash }`,
		type: 'Accept',
		actor: config.actorId,
		object: { id: followId, type: 'Follow', actor: facts.id, object: config.actorId },
	};

	await db.batch( [
		db.prepare(
			'INSERT INTO ap_followers ( actor, inbox, shared_inbox, follow_id, handle, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6 ) '
			+ 'ON CONFLICT ( actor ) DO UPDATE SET inbox = excluded.inbox, shared_inbox = excluded.shared_inbox, follow_id = excluded.follow_id, handle = excluded.handle'
		).bind( facts.id, facts.inbox, facts.sharedInbox, followId, facts.handle, now ),
		...enqueueForInbox( db, accept, facts.inbox, now ), // Accept do osobní schránky (Mastodon ho tam čeká)
	] );
	return accept.id;
};

/** @returns {Object[]} příkazy D1: reakce účtu „smazané“ – obsah pryč, řádek zůstává (smazané se znovu neuloží) */
const eraseStatements = ( /** @type {Object} */ db, /** @type {String} */ where, /** @type {Array} */ values, /** @type {Number} */ now ) => [
	db.prepare( `UPDATE ap_interactions SET deleted_at = ?1, content = '', summary = '', raw = '' WHERE deleted_at = 0 AND ${ where }` ).bind( now, ...values ),
];

/** @returns {Object|null} údaje odpovědi k uložení, null = objekt není použitelná odpověď */
const replyFacts = function ( /** @type {Object} */ object, /** @type {Object} */ facts )
{
	if ( !object || typeof object !== 'object' || !typesOf( object ).some( ( type ) => REPLY_TYPES.has( type ) ) || isVote( object ) ) {
		return null; // hlas v anketě vypadá jako odpověď bez textu
	}

	/** @type {String} */
	const id = cleanUrl( idOf( object ), true );

	if ( id === '' || originOf( id ) !== originOf( facts.id ) || idOf( object.attributedTo ) !== facts.id ) {
		return null; // odpověď musí být z domény autora a jeho
	}

	/** @type {String} */
	const raw = JSON.stringify( object );

	/** @type {Object} */
	const contentMap = object.contentMap && typeof object.contentMap === 'object' ? object.contentMap : {};

	/** @type {String} */
	const language = Object.keys( contentMap ).find( ( key ) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test( key ) ) ?? '';

	/** @type {*} */
	const url = Array.isArray( object.url ) ? object.url[ 0 ] : object.url;

	return {
		id,
		inReplyTo: idOf( object.inReplyTo ),
		content: limited( typeof object.content === 'string' ? object.content : contentMap[ language ] ?? '', MAX_CONTENT_CHARACTERS ),
		summary: limited( object.summary, 2000 ),
		url: cleanUrl( typeof url === 'string' ? url : url?.href ?? '' ),
		language: language.slice( 0, 35 ),
		visibility: visibilityOf( object ),
		sensitive: object.sensitive === true ? 1 : 0,
		published: limited( object.published, 40 ),
		raw: raw.length <= MAX_CONTENT_CHARACTERS ? raw : '',
	};
};

/** @returns {Promise<void>} Create: odpověď na článek webu nebo na uloženou odpověď */
const handleCreate = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config, now } = context;

	/** @type {Object|null} */
	const reply = replyFacts( activity.object, facts );

	if ( !reply || reply.inReplyTo === '' ) {
		return;
	}

	/** @type {String} článek na začátku vlákna */
	let root = isOwnObject( config, reply.inReplyTo ) ? reply.inReplyTo : '';

	if ( root === '' ) {

		/** @type {Object|null} */
		const parent = await db.prepare( 'SELECT object FROM ap_interactions WHERE id = ?1 AND type = ?2 AND deleted_at = 0' ).bind( reply.inReplyTo, INTERACTIONS.REPLY ).first();

		root = parent?.object ?? '';
	}
	if ( root === '' ) {
		return; // odpověď na něco, co web nezná (zmínka účtu webu v cizím vlákně)
	}
	await db.prepare(
		'INSERT OR IGNORE INTO ap_interactions ( id, type, object, in_reply_to, actor, activity, content, summary, url, language, visibility, sensitive, published, raw, received_at ) '
		+ 'VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15 )'
	).bind( reply.id, INTERACTIONS.REPLY, root, reply.inReplyTo, facts.id, cleanUrl( idOf( activity ), true ), reply.content, reply.summary, reply.url, reply.language, reply.visibility, reply.sensitive, reply.published, reply.raw, now ).run();
};

/** @returns {Promise<void>} Update: profil účtu nebo uložená odpověď */
const handleUpdate = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, now } = context;

	/** @type {*} */
	const object = activity.object;

	if ( idOf( object ) === facts.id && typesOf( object ).some( ( type ) => ACTOR_TYPES.has( type ) ) ) {

		/** @type {Object|null} profil z aktivity (podepsané tímto účtem) – klíč z něj jen se stejným keyId */
		const updated = actorFacts( object, facts.keyId );

		if ( updated && updated.id === facts.id ) {
			await db.batch( [
				storeActorStatement( db, updated, now ),
				db.prepare( 'UPDATE ap_followers SET inbox = ?2, shared_inbox = ?3, handle = ?4 WHERE actor = ?1' ).bind( facts.id, updated.inbox, updated.sharedInbox, updated.handle ),
			] );
		}
		return;
	}

	/** @type {Object|null} */
	const reply = replyFacts( object, facts );

	if ( reply ) {
		await db.prepare(
			'UPDATE ap_interactions SET content = ?3, summary = ?4, url = ?5, language = ?6, visibility = ?7, sensitive = ?8, raw = ?9, updated_at = ?10 '
			+ 'WHERE id = ?1 AND actor = ?2 AND type = \'reply\' AND deleted_at = 0'
		).bind( reply.id, facts.id, reply.content, reply.summary, reply.url, reply.language, reply.visibility, reply.sensitive, reply.raw, now ).run();
	}
};

/** @returns {Promise<void>} Delete: účet (actor = object) nebo odpověď */
const handleDelete = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, now } = context;

	/** @type {String} */
	const objectId = idOf( activity.object );

	if ( objectId === facts.id ) {
		await db.batch( [
			db.prepare( 'DELETE FROM ap_followers WHERE actor = ?1' ).bind( facts.id ),
			...eraseStatements( db, 'actor = ?2', [ facts.id ], now ),
			db.prepare( 'DELETE FROM ap_actors WHERE id = ?1' ).bind( facts.id ),
		] );
		return;
	}
	if ( objectId !== '' ) {
		await db.batch( eraseStatements( db, 'id = ?2 AND actor = ?3', [ objectId, facts.id ], now ) );
	}
};

/** @returns {Promise<void>} Like / Announce článku webu */
const handleReaction = async function ( /** @type {String} */ type, /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config, now } = context;

	/** @type {String} */
	const id = cleanUrl( idOf( activity ), true );

	/** @type {String} */
	const objectId = idOf( activity.object );

	if ( id === '' || originOf( id ) !== originOf( facts.id ) || !isOwnObject( config, objectId ) ) {
		return;
	}
	await db.prepare( 'INSERT OR IGNORE INTO ap_interactions ( id, type, object, actor, activity, visibility, published, received_at ) VALUES ( ?1, ?2, ?3, ?4, ?1, ?5, ?6, ?7 )' )
		.bind( id, type, objectId, facts.id, visibilityOf( activity ), limited( activity.published, 40 ), now ).run();
};

/** @returns {Promise<void>} Undo: Follow, Like, Announce */
const handleUndo = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, now } = context;

	/** @type {*} */
	const object = activity.object;

	/** @type {String} */
	const objectId = idOf( object );

	/** @type {String[]} */
	const types = typesOf( object );

	if ( object && typeof object === 'object' && idOf( object.actor ) !== '' && idOf( object.actor ) !== facts.id ) {
		return; // ruší cizí aktivitu
	}
	if ( types.includes( 'Follow' ) ) {
		await db.prepare( 'DELETE FROM ap_followers WHERE actor = ?1' ).bind( facts.id ).run();
		return;
	}
	if ( objectId === '' ) {
		return;
	}
	await db.batch( [
		...( types.length ? [] : [ db.prepare( 'DELETE FROM ap_followers WHERE actor = ?1 AND follow_id = ?2' ).bind( facts.id, objectId ) ] ), // jen ID – může to být sledování
		db.prepare( 'UPDATE ap_interactions SET deleted_at = ?1 WHERE id = ?2 AND actor = ?3 AND type IN ( \'like\', \'announce\' ) AND deleted_at = 0' ).bind( now, objectId, facts.id ),
	] );
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/activitypub/inbox

/**
* @param {Object} context kontext Pages Function ({ request, env, waitUntil })
* @param {Object} options pro testy: now (sekundy), fetch (stahování profilů a Accept), waitUntil( promise )
* @returns {Promise<Response>}
*/
export const handleInboxRequest = async function ( { request, env, waitUntil }, options = {} )
{

	/** @type {Object|null} */
	const config = configOf( env );

	if ( !config ) {
		return notConfiguredResponse();
	}
	if ( request.method !== 'POST' ) {
		return errorResponse( 405, ERRORS.METHOD, 'Schránka přijímá jen aktivity požadavkem POST.', { Allow: 'POST' } );
	}

	/** @type {URL} */
	const url = new URL( request.url );

	if ( url.host !== config.host && url.hostname !== 'localhost' ) {
		return errorResponse( 403, ERRORS.WRONG_HOST, `Schránka je jen na adrese účtu (${ config.inbox }).` );
	}

	/** @type {String} */
	const contentType = ( request.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

	if ( !CONTENT_TYPES.has( contentType ) ) {
		return errorResponse( 415, ERRORS.CONTENT_TYPE, 'Schránka přijímá application/activity+json.' );
	}

	/** @type {Uint8Array|null} */
	const body = await limitedBytes( request, MAX_BODY_BYTES );

	if ( body === null ) {
		return errorResponse( 413, ERRORS.TOO_LARGE, `Aktivita je větší než ${ MAX_BODY_BYTES } bajtů.` );
	}

	/** @type {*} */
	let activity;

	try {
		activity = JSON.parse( new TextDecoder().decode( body ) );
	} catch {
		activity = null;
	}
	if ( !activity || typeof activity !== 'object' || Array.isArray( activity ) || !typesOf( activity ).length || idOf( activity.actor ) === '' ) {
		return errorResponse( 400, ERRORS.INVALID, 'Tělo požadavku není aktivita (objekt JSON s type a actor).' );
	}

	/** @type {Number} */
	const now = options.now ?? nowSeconds();

	/** @type {Object} */
	const parts = { method: request.method, url, headers: request.headers };

	/** @type {Object} */
	const check = await checkRequest( { ...parts, body, now } );

	if ( !check.ok ) {
		return errorResponse( 401, check.error, check.message );
	}
	if ( !env.DB || typeof env.DB.batch !== 'function' ) {
		return errorResponse( 503, ERRORS.DATABASE, 'Chybí vazba databáze D1 (DB) ve wrangler.toml.' );
	}

	/** @type {CryptoKey|null} */
	let privateKey = null;

	try {
		privateKey = await privateKeyOf( env );
	} catch ( error ) {
		console.error( error ); // bez klíče se profily stahují nepodepsané a Accept počká na opravu
	}

	/** @type {Object} */
	const context = { db: env.DB, config, now };

	/** @type {Function} */
	const fetchImpl = options.fetch ?? fetch;

	try {

		/** @type {Object} */
		const auth = await authenticate( check.parsed, parts, activity, context, { config, privateKey, fetch: fetchImpl, now: new Date( now * 1000 ) } );

		if ( auth.response ) {
			return auth.response;
		}

		/** @type {String[]} */
		const types = typesOf( activity );

		/** @type {Object|null} [2026-12-16] přihlašování z aplikací pro Mastodon (mastodon.js), null = vypnuté */
		const clients = createContext( { env, waitUntil }, { ...options, now } );

		if ( clients && !types.some( ( type ) => [ 'Undo', 'Delete', 'Block', 'Move' ].includes( type ) ) && await isRefused( clients, auth.facts.id ).catch( ( error ) => {
			if ( isMigrationMissing( error ) ) {
				return false; // bez migrace 0012 není nikdo zablokovaný
			}
			throw error;
		} ) ) {
			return accepted();
		}

		/** @type {String|null} */
		let deliverNow = null;

		if ( types.includes( 'Follow' ) ) {
			deliverNow = await handleFollow( activity, auth.facts, context );
		} else if ( types.includes( 'Undo' ) ) {
			await handleUndo( activity, auth.facts, context );
		} else if ( types.includes( 'Delete' ) ) {
			await handleDelete( activity, auth.facts, context );
		} else if ( types.includes( 'Update' ) ) {
			await handleUpdate( activity, auth.facts, context );
		} else if ( types.includes( 'Create' ) ) {
			await handleCreate( activity, auth.facts, context );
		} else if ( types.includes( 'Like' ) ) {
			await handleReaction( INTERACTIONS.LIKE, activity, auth.facts, context );
		} else if ( types.includes( 'Announce' ) ) {
			await handleReaction( INTERACTIONS.ANNOUNCE, activity, auth.facts, context );
		}

		if ( clients ) {
			try {
				await handleClientActivity( activity, auth.facts, clients );
				clients.background( tick( clients ) ); // [2026-12-17] naplánované příspěvky a konce anket
			} catch ( error ) {
				if ( !/no such table: (?:main\.)?ap_(?:accounts|following|posts|notifications)\b/i.test( String( error?.message ?? error ) ) ) {
					throw error; // i chybějící migrace 0012 → 503, odesílatel aktivitu pošle znovu
				}
				console.warn( 'ActivityPub: tabulky pro aplikace v D1 chybí – migrace 0011_ddt_mastodon_api.sql ještě neproběhla.' ); // schránka funguje dál jako bez aplikací
			}
		}
		if ( deliverNow !== null && privateKey ) {

			/** @type {Promise} Accept hned po odpovědi; nepovede-li se, zůstane ve frontě pro rozesílání z workflow */
			const delivery = deliverPending( env.DB, { config, privateKey, activity: deliverNow, limit: 1, now, fetch: fetchImpl } ).catch( ( error ) => console.error( error ) );

			( options.waitUntil ?? waitUntil )?.( delivery );
		}
	} catch ( error ) {
		console.error( error );
		return errorResponse( 503, ERRORS.DATABASE, isMigrationMissing( error )
			? 'Tabulky fediverza v D1 chybí – migrace (od 0004_ddt_activitypub.sql) ještě neproběhly.'
			: 'Databáze D1 neodpověděla.' );
	}
	return accepted();
};
