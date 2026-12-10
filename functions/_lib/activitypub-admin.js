/**
* [2026-12-10] Fediverzum (ActivityPub) pro WordPress – kroky 3 a 4 (šablona domdocument-template, README „Fediverzum
* (ActivityPub)“, functions/README.md „Fediverzum (ActivityPub)“). Obě trasy čtou D1 přes vazbu DB a nic nezapisují:
*
* - GET /api/activitypub-comments (functions/api/activitypub-comments.js) – odpovědi z fediverza na články webu
*   (ap_interactions typu reply, ukládá je schránka functions/_lib/activitypub-inbox.js) pro moderování ve WordPressu.
*   Prohlížeč správce je načte s tokenem podepsaným WordPressem (scope COMMENTS_TOKEN_SCOPE) a pošle WordPressu, ten
*   z nich udělá komentáře (\FUNCTIONS\ACTIVITYPUB_COMMENTS, js/modules/admin-activitypub-comments.mjs). Vrací jen to, co
*   se od posledního načtení změnilo (kurzor since + after), od nejstaršího. Obsah mají jen veřejné a neveřejně vypsané
*   (unlisted) odpovědi; soukromé (jen sledujícím autora nebo zmíněným) a smazané jen ID a stav – WordPress pak komentář
*   smaže, pokud ho má. Do WordPressu tak nejde nic, co autor nezveřejnil.
* - GET /api/dashboard/activitypub (functions/api/dashboard/activitypub.js) – počty pro stránku Analytická data a widget
*   „Fediverzum“ na nástěnce (token nástěnky, scope TOKEN_SCOPE z dashboard.js): sledující a jejich servery, oblíbení,
*   sdílení a odpovědi celkem, po dnech a u článků, stav fronty rozesílání. Jména sledujících ani adresy schránek
*   v odpovědi nejsou – WordPress ji ukládá do databáze a ta jde do gitu (database/wordpress.sql). Jen domény serverů.
*
* Obě odpovídají i na <projekt>.pages.dev, kam je volají nástroje WordPressu (cesty jsou v ADMIN_API_PATHS ve
* functions/_lib/zone-settings.js – přesměrování z .pages.dev na vlastní doménu je vynechává). Bez proměnné
* ACTIVITYPUB_ACTOR (fediverzum ve WordPressu vypnuté) odpoví 404 not-configured.
*
* Testy: .site-checks/activitypub.test.mjs (D1 z .site-checks/d1-memory.mjs).
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { ERRORS, HttpError, TOKEN_SCOPE, isoTime, json, shortText, verifySignedToken, wordpressClaims } from './dashboard.js';
import { INTERACTIONS, VISIBILITY } from './activitypub-inbox.js';
import { STATE } from './activitypub-delivery.js';
import { NOT_CONFIGURED, configOf, nowSeconds, originOf } from './activitypub.js';

/** @type {String} \VARS\ACTIVITYPUB::COMMENTS_TOKEN_SCOPE – token nástěnky ani jiných nástrojů tu neplatí a naopak */
export const COMMENTS_TOKEN_SCOPE = 'ddt-activitypub-comments';

/** @type {Number} tvar odpovědí – moduly ve WordPressu jiný odmítnou */
export const RESPONSE_VERSION = 1;

/** @type {Number} odpovědí v jedné stránce bez parametru limit (\VARS\ACTIVITYPUB::COMMENTS_PAGE_SIZE) */
export const REPLIES_DEFAULT_LIMIT = 20;

/** @type {Number} nejvíc odpovědí v jedné stránce (obsah jedné může mít až 64 KiB – MAX_CONTENT_CHARACTERS ve schránce) */
export const REPLIES_MAX_LIMIT = 50;

/**
* @type {Number} s – odpovědi změněné v posledních sekundách se vrátí až příště. Kurzor (čas změny, ID) by jinak mohl
* přeskočit odpověď, která přijde ve stejné sekundě jako poslední vrácená a má menší ID.
*/
export const SETTLE_SECONDS = 2;

/** @type {Number} dní po dnech v odpovědi /api/dashboard/activitypub (historie ve WordPressu je delší – skládá ji po dnech) */
export const STATS_DAYS = 30;

/** @type {Number} článků s nejvíc reakcemi v odpovědi */
export const STATS_TOP_OBJECTS = 20;

/** @type {Number} serverů s nejvíc sledujícími v odpovědi */
export const STATS_TOP_SERVERS = 20;

/** @type {Number} nedoručených položek fronty v odpovědi (jen server schránky, počet pokusů a chyba) */
export const STATS_ERRORS = 10;

/** @type {Number} znaků ID v kurzoru after (stejně jako MAX_URL_LENGTH v activitypub.js) */
const MAX_ID_LENGTH = 2000;

/** @type {Object} CORS předběžného dotazu (hlavička Authorization) */
const PREFLIGHT_HEADERS = Object.freeze( {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET',
	'Access-Control-Allow-Headers': 'Authorization',
	'Access-Control-Max-Age': '600',
} );

/** @returns {String} řetězec z databáze ('' = jiný typ) */
const textOf = ( /** @type {*} */ value ) => typeof value === 'string' ? value : '';

/** @returns {Number} celé číslo z databáze (jiné = 0) */
const integerOf = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const number = Number( value );

	return Number.isFinite( number ) ? Math.trunc( number ) : 0;
};

/** @returns {String} doména adresy ('' = neplatná) */
export const hostOf = function ( /** @type {String} */ url )
{
	try {
		return new URL( url ).host;
	} catch {
		return '';
	}
};

/** @returns {String} RRRR-MM-DD (UTC) */
const dateOf = ( /** @type {Number} */ seconds ) => new Date( seconds * 1000 ).toISOString().slice( 0, 10 );

/** @returns {HttpError} chyba dotazu do D1 – chybějící tabulky (migrace 0004) s radou */
const databaseError = function ( /** @type {*} */ error )
{

	/** @type {String} */
	const message = shortText( error?.message ?? error );

	return new HttpError( 500, ERRORS.DATABASE, /no such table/i.test( message )
		? 'Tabulky fediverza v D1 chybí – migrace migrations/0004_ddt_activitypub.sql ještě neproběhla (spustí ji příští nasazení).'
		: message );
};

/**
* Společný začátek obou tras: předběžný dotaz CORS, jen GET, token WordPressu se $scope, fediverzum zapnuté, vazba DB.
*
* @returns {Promise<Object>} { response } (hotová odpověď), nebo { config, time, url }
*/
const prepare = async function ( /** @type {EventContext} */ context, /** @type {String} */ scope, /** @type {Number} */ time )
{

	/** @type {Request} */
	const request = context.request;

	if ( request.method === 'OPTIONS' ) {
		return { response: new Response( null, { status: 204, headers: PREFLIGHT_HEADERS } ) };
	}
	if ( request.method !== 'GET' ) {
		throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, OPTIONS' } );
	}

	/** @type {RegExpExecArray|null} */
	const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

	if ( !match ) {
		throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
	}

	/** @type {URL} */
	const url = new URL( request.url );

	wordpressClaims( await verifySignedToken( match[ 1 ], context.env?.WORDPRESS_PUBLIC_KEY, url.origin, time, scope ) ); // údaje tokenu trasy nepotřebují, jen je ověří

	/** @type {Object|null} */
	const config = configOf( context.env ?? {} );

	if ( !config ) {
		throw new HttpError( 404, NOT_CONFIGURED, 'Fediverzum (ActivityPub) na webu není zapnuté – nasazení nemá proměnnou ACTIVITYPUB_ACTOR (zapíše ji export se zapnutou volbou „Účet webu ve fediverzu“).' );
	}
	if ( !context.env.DB ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
	}
	return { config, url };
};

/** @returns {Promise<Response>} odpověď trasy – chyby HttpError jako JSON { error, message } */
const respond = async function ( /** @type {Function} */ callback )
{
	try {
		return await callback();
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// GET /api/activitypub-comments – odpovědi pro moderování ve WordPressu

/** @type {String} čas poslední změny řádku (přijetí, Update, Delete) – podle něj kurzor */
const CHANGED = 'MAX( i.received_at, i.updated_at, i.deleted_at )';

/**
* Parametry stránky z adresy: since (čas změny poslední zpracované odpovědi), after (její ID), limit.
*
* @returns {Object} { since, after, limit }
*/
export const cursorOf = function ( /** @type {URLSearchParams} */ parameters )
{

	/** @type {Number} */
	const since = Number( parameters.get( 'since' ) ?? '0' );

	/** @type {Number} */
	const limit = Number( parameters.get( 'limit' ) ?? String( REPLIES_DEFAULT_LIMIT ) );

	/** @type {String} */
	const after = String( parameters.get( 'after' ) ?? '' );

	return {
		since: Number.isSafeInteger( since ) && since > 0 ? since : 0,
		after: after.length <= MAX_ID_LENGTH ? after : '',
		limit: Number.isInteger( limit ) && limit > 0 ? Math.min( limit, REPLIES_MAX_LIMIT ) : REPLIES_DEFAULT_LIMIT,
	};
};

/**
* Odpověď pro WordPress. Obsah jen u platné veřejné / neveřejně vypsané odpovědi, jinak jen ID, stav a vlákno (WordPress
* podle ID komentář najde a smaže).
*
* @returns {Object}
*/
export const replyOf = function ( /** @type {Object} */ row )
{

	/** @type {Boolean} */
	const deleted = integerOf( row.deleted_at ) > 0;

	/** @type {String} */
	const visibility = Object.values( VISIBILITY ).includes( row.visibility ) ? row.visibility : VISIBILITY.PRIVATE;

	/** @type {Boolean} */
	const published = !deleted && visibility !== VISIBILITY.PRIVATE;

	return {
		id: textOf( row.id ),
		object: textOf( row.object ),
		inReplyTo: textOf( row.in_reply_to ),
		visibility,
		deleted,
		changed: integerOf( row.changed ),
		receivedAt: integerOf( row.received_at ),
		updatedAt: integerOf( row.updated_at ),
		actor: published
			? { id: textOf( row.actor ), handle: textOf( row.handle ), name: textOf( row.name ), url: textOf( row.actor_url ), icon: textOf( row.icon ) }
			: { id: textOf( row.actor ) },
		content: published ? textOf( row.content ) : '',
		summary: published ? textOf( row.summary ) : '',
		sensitive: published && integerOf( row.sensitive ) === 1,
		language: published ? textOf( row.language ) : '',
		url: published ? textOf( row.url ) : '',
		published: published ? textOf( row.published ) : '',
	};
};

/**
* Odpovědi změněné po kurzoru (od nejstarší změny), nejvýš limit. Odpovědi změněné v posledních SETTLE_SECONDS se
* vrátí až příště.
*
* @returns {Promise<Object>} { items, next: { since, after }, more }
*/
export const readReplies = async function ( /** @type {Object} */ db, /** @type {Object} */ { since = 0, after = '', limit = REPLIES_DEFAULT_LIMIT } = {}, /** @type {Number} */ time = nowSeconds() )
{

	/** @type {Object[]} */
	let rows;

	try {
		const result = await db.prepare(
			`SELECT i.id, i.object, i.in_reply_to, i.actor, i.content, i.summary, i.url, i.language, i.visibility, i.sensitive, i.published, i.received_at, i.updated_at, i.deleted_at, ${ CHANGED } AS changed, `
			+ 'a.handle, a.name, a.url AS actor_url, a.icon '
			+ 'FROM ap_interactions i LEFT JOIN ap_actors a ON a.id = i.actor '
			+ `WHERE i.type = ?1 AND ${ CHANGED } <= ?2 AND ( ${ CHANGED } > ?3 OR ( ${ CHANGED } = ?3 AND i.id > ?4 ) ) `
			+ `ORDER BY ${ CHANGED }, i.id LIMIT ?5`
		).bind( INTERACTIONS.REPLY, time - SETTLE_SECONDS, since, after, limit + 1 ).all(); // o jednu víc: pozná se, že jsou další
		rows = Array.isArray( result?.results ) ? result.results : [];
	} catch ( error ) {
		throw databaseError( error );
	}

	/** @type {Object[]} */
	const items = rows.slice( 0, limit ).map( replyOf );

	/** @type {Object|undefined} */
	const last = items.at( -1 );

	return {
		items,
		next: last ? { since: last.changed, after: last.id } : { since, after },
		more: rows.length > limit,
	};
};

/**
* Pages Function pro /api/activitypub-comments (functions/api/activitypub-comments.js).
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleCommentsRequest = ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} ) => respond( async () => {

	/** @type {Number} */
	const time = options.now ?? nowSeconds();

	const { response, config, url } = await prepare( context, COMMENTS_TOKEN_SCOPE, time );

	if ( response ) {
		return response;
	}
	return json( {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		actor: config.actorId,
		...await readReplies( context.env.DB, cursorOf( url.searchParams ), time ),
	} );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// GET /api/dashboard/activitypub – počty pro Analytická data a nástěnku

/**
* Text chyby bez cest v adresách (https://server/users/jméno/inbox → https://server/…) – WordPress počty ukládá do databáze,
* která jde do gitu, a účty sledujících tam nepatří.
*
* @returns {String}
*/
export const withoutPaths = ( /** @type {String} */ text ) => text.replace( /\b(https?:\/\/[^\s/?#"'<>]+)[/?#][^\s"'<>]*/gi, '$1/…' );

/**
* Počty z D1 v jedné dávce (env.DB.batch – jedna cesta do databáze).
*
* @returns {Promise<Object>} část activitypub odpovědi
*/
export const readStats = async function ( /** @type {Object} */ db, /** @type {Number} */ time = nowSeconds() )
{

	/** @type {Number} začátek nejstaršího dne v odpovědi (UTC) */
	const firstDay = Math.floor( time / 86400 ) * 86400 - ( STATS_DAYS - 1 ) * 86400;

	/** @type {String} reakce, které se počítají u článku (soukromé odpovědi ne – na web nepatří) */
	const counted = `SUM( type = '${ INTERACTIONS.LIKE }' ) + SUM( type = '${ INTERACTIONS.ANNOUNCE }' ) + SUM( type = '${ INTERACTIONS.REPLY }' AND visibility != '${ VISIBILITY.PRIVATE }' )`;

	/** @type {Array} */
	let results;

	try {
		results = await db.batch( [
			db.prepare( 'SELECT actor, created_at FROM ap_followers' ),
			db.prepare( 'SELECT type, visibility, COUNT(*) AS count FROM ap_interactions WHERE deleted_at = 0 GROUP BY type, visibility' ),
			db.prepare(
				`SELECT object, SUM( type = ?1 ) AS likes, SUM( type = ?2 ) AS announces, SUM( type = ?3 AND visibility != ?4 ) AS replies FROM ap_interactions `
				+ `WHERE deleted_at = 0 GROUP BY object HAVING ${ counted } > 0 ORDER BY ${ counted } DESC, object LIMIT ?5`
			).bind( INTERACTIONS.LIKE, INTERACTIONS.ANNOUNCE, INTERACTIONS.REPLY, VISIBILITY.PRIVATE, STATS_TOP_OBJECTS ),
			db.prepare( "SELECT date( received_at, 'unixepoch' ) AS day, type, visibility, COUNT(*) AS count FROM ap_interactions WHERE received_at >= ?1 AND deleted_at = 0 GROUP BY day, type, visibility" ).bind( firstDay ),
			db.prepare( 'SELECT COUNT(*) AS queued, SUM( next_at <= ?1 ) AS due, SUM( attempts > 0 ) AS retrying, MIN( next_at ) AS next_at FROM ap_deliveries' ).bind( time ),
			db.prepare( 'SELECT inbox, attempts, last_error FROM ap_deliveries WHERE attempts > 0 ORDER BY attempts DESC, id LIMIT ?1' ).bind( STATS_ERRORS ),
			db.prepare( 'SELECT key, value FROM ap_state' ),
			db.prepare( 'SELECT COUNT(*) AS total, SUM( deleted ) AS deleted FROM ap_objects' ),
		] );
	} catch ( error ) {
		throw databaseError( error );
	}

	const [ followerRows, totalRows, objectRows, dayRows, queueRows, errorRows, stateRows, objectCountRows ] = results.map( ( /** @type {Object} */ result ) => Array.isArray( result?.results ) ? result.results : [] );

	// sledující: celkem, servery, noví za 7 a 30 dní (jen ti, kdo sledují dál – zrušené sledování řádek smaže)
	/** @type {Map<String, Number>} */
	const servers = new Map();

	/** @type {Map<String, Number>} RRRR-MM-DD → nových sledujících */
	const follows = new Map();

	/** @type {Number[]} */
	let recent = [ 0, 0 ];

	for ( const row of followerRows ) {

		/** @type {String} */
		const host = hostOf( textOf( row.actor ) );

		/** @type {Number} */
		const created = integerOf( row.created_at );

		if ( host !== '' ) {
			servers.set( host, ( servers.get( host ) ?? 0 ) + 1 );
		}
		recent = [ recent[ 0 ] + ( created > time - 7 * 86400 ? 1 : 0 ), recent[ 1 ] + ( created > time - 30 * 86400 ? 1 : 0 ) ];
		if ( created >= firstDay ) {
			follows.set( dateOf( created ), ( follows.get( dateOf( created ) ) ?? 0 ) + 1 );
		}
	}

	// reakce celkem
	/** @type {Object} */
	const reactions = { likes: 0, announces: 0, replies: 0, privateReplies: 0 };

	for ( const row of totalRows ) {

		/** @type {Number} */
		const count = integerOf( row.count );

		if ( row.type === INTERACTIONS.LIKE ) {
			reactions.likes += count;
		} else if ( row.type === INTERACTIONS.ANNOUNCE ) {
			reactions.announces += count;
		} else if ( row.type === INTERACTIONS.REPLY ) {
			reactions[ row.visibility === VISIBILITY.PRIVATE ? 'privateReplies' : 'replies' ] += count;
		}
	}

	// po dnech (přijaté reakce, které platí dál; noví sledující, kteří sledují dál)
	/** @type {Map<String, Object>} */
	const days = new Map();

	for ( let day = 0; day < STATS_DAYS; day++ ) {

		/** @type {String} */
		const date = dateOf( firstDay + day * 86400 );

		days.set( date, { date, follows: follows.get( date ) ?? 0, likes: 0, announces: 0, replies: 0 } );
	}
	for ( const row of dayRows ) {

		/** @type {Object|undefined} */
		const day = days.get( textOf( row.day ) );

		/** @type {String} */
		const key = row.type === INTERACTIONS.LIKE ? 'likes' : row.type === INTERACTIONS.ANNOUNCE ? 'announces' : row.type === INTERACTIONS.REPLY && row.visibility !== VISIBILITY.PRIVATE ? 'replies' : '';

		if ( day && key !== '' ) {
			day[ key ] += integerOf( row.count );
		}
	}

	/** @type {Object} */
	const state = Object.fromEntries( stateRows.map( ( /** @type {Object} */ row ) => [ textOf( row.key ), textOf( row.value ) ] ) );

	/** @type {Function} čas ze stavu rozesílání (null = ještě nebyl) */
	const stateTime = ( /** @type {String} */ key ) => integerOf( state[ key ] ) > 0 ? integerOf( state[ key ] ) : null;

	/** @type {Object} */
	const queue = queueRows[ 0 ] ?? {};

	return {
		window: { since: dateOf( firstDay ), until: dateOf( time ) },
		followers: {
			total: followerRows.length,
			servers: servers.size,
			last7Days: recent[ 0 ],
			last30Days: recent[ 1 ],
			topServers: [ ...servers ].sort( ( a, b ) => b[ 1 ] - a[ 1 ] || a[ 0 ].localeCompare( b[ 0 ] ) ).slice( 0, STATS_TOP_SERVERS ).map( ( [ host, count ] ) => ( { host, count } ) ),
		},
		reactions,
		objects: objectRows.map( ( /** @type {Object} */ row ) => ( {
			id: textOf( row.object ),
			likes: integerOf( row.likes ),
			announces: integerOf( row.announces ),
			replies: integerOf( row.replies ),
		} ) ),
		days: [ ...days.values() ],
		delivery: {
			queued: integerOf( queue.queued ),
			due: integerOf( queue.due ),
			retrying: integerOf( queue.retrying ),
			nextAt: integerOf( queue.queued ) > 0 ? integerOf( queue.next_at ) : null,
			errors: errorRows.map( ( /** @type {Object} */ row ) => ( { host: hostOf( textOf( row.inbox ) ), attempts: integerOf( row.attempts ), error: withoutPaths( shortText( textOf( row.last_error ) ) ).slice( 0, 200 ) } ) ),
			initializedAt: stateTime( STATE.INITIALIZED ),
			lastSyncAt: stateTime( STATE.LAST_SYNC ),
			lastDeliveryAt: stateTime( STATE.LAST_DELIVERY ),
			objects: integerOf( objectCountRows[ 0 ]?.total ),
			deletedObjects: integerOf( objectCountRows[ 0 ]?.deleted ),
		},
	};
};

/**
* Pages Function pro /api/dashboard/activitypub (functions/api/dashboard/activitypub.js).
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleStatsRequest = ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} ) => respond( async () => {

	/** @type {Number} */
	const time = options.now ?? nowSeconds();

	const { response, config } = await prepare( context, TOKEN_SCOPE, time );

	if ( response ) {
		return response;
	}
	return json( {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		actor: config.actorId,
		server: originOf( config.actorId ),
		activitypub: await readStats( context.env.DB, time ),
	} );
} );
