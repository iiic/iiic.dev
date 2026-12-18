/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – blokování, ztlumení, blokované servery, soukromé poznámky k účtům,
* odebrání sledujícího, ztlumení vlákna a nahlášení (popis celku v mastodon.js).
*
* - Zablokovaný účet (a účet z blokovaného serveru) přestane web sledovat a naopak, jeho server se to dozví (aktivity Block,
*   Reject, Undo) a schránka od něj nic nového nepřijme – ani odpověď pod článek (isRefused(), activitypub-inbox.js).
* - Ztlumení je jen tady a nikdo se o něm nedozví: příspěvky a oznámení se přestanou ukazovat (shownSql() v mastodon-store.js).
* - Nahlášení dostane správce serveru, na kterém účet je (aktivita Flag). Tenhle web žádné správce nemá, nahlášení bez
*   přeposlání by proto nikdo nečetl.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-more.test.mjs.
*/

import { CONTEXT, idOf } from './activitypub.js';
import { enqueueActivities } from './activitypub-delivery.js';
import { ApiError, json } from './mastodon.js';
import { accountEntity } from './mastodon-entities.js';
import { deliver, forgetFollowingStatements, reachable, send, sharedInboxOf } from './mastodon-actions.js';
import { findAccountById, isoOf, onDomainSql, selectAccounts, selectPosts } from './mastodon-store.js';
import { hashOf } from './indieauth.js';

/** @type {Set<String>} sloupce ap_relations, které se mění */
const COLUMNS = new Set( [ 'blocked', 'block_id', 'blocked_by', 'muted', 'mute_notifications', 'mute_until', 'note' ] );

/** @type {Number} znaků soukromé poznámky k účtu (Mastodon totéž) */
const MAX_NOTE = 2000;

/** @type {Number} znaků vysvětlení u nahlášení */
const MAX_COMMENT = 1000;

/** @returns {Object} příkaz D1: změna vztahu k účtu (ostatní sloupce zůstanou) */
const relationStatement = function ( /** @type {Object} */ context, /** @type {String} */ actor, /** @type {Object} */ changes )
{

	/** @type {String[]} */
	const columns = Object.keys( changes ).filter( ( column ) => COLUMNS.has( column ) );

	return context.db.prepare(
		`INSERT INTO ap_relations ( actor, updated_at, ${ columns.join( ', ' ) } ) VALUES ( ?1, ?2, ${ columns.map( ( column, index ) => `?${ index + 3 }` ).join( ', ' ) } ) `
		+ `ON CONFLICT ( actor ) DO UPDATE SET updated_at = excluded.updated_at, ${ columns.map( ( column ) => `${ column } = excluded.${ column }` ).join( ', ' ) }`
	).bind( actor, context.now, ...columns.map( ( column ) => changes[ column ] ) );
};

/** Vyhodí chybu u vlastního účtu */
const requireOther = function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	if ( account.actor === context.config.actorId ) {
		throw new ApiError( 422, 'Tohle jde jen s cizím účtem.' );
	}
};

/** @returns {Promise<String>} schránka účtu, '' = server neodpovídá (změna platí i tak, jen se o ní nedozví) */
const inboxOf = async ( /** @type {Object} */ context, /** @type {Object} */ account ) => ( await reachable( context, account.actor ).catch( () => null ) )?.inbox ?? '';

/** @returns {Object} Undo našeho Follow */
const undoFollow = ( /** @type {Object} */ config, /** @type {String} */ actor, /** @type {String} */ followId ) => ( {
	'@context': CONTEXT,
	id: followId + '-undo',
	type: 'Undo',
	actor: config.actorId,
	object: { id: followId, type: 'Follow', actor: config.actorId, object: actor },
} );

/** @returns {Promise<Object>} Reject sledování, které jsme dřív přijali */
const rejectFollow = async ( /** @type {Object} */ config, /** @type {String} */ actor, /** @type {String} */ followId ) => ( {
	'@context': CONTEXT,
	id: `${ config.actorId }#rejects/follows/${ ( await hashOf( followId ) ).slice( 0, 22 ) }`,
	type: 'Reject',
	actor: config.actorId,
	object: { id: followId, type: 'Follow', actor, object: config.actorId },
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Blokování účtu

/** Zablokuje účet */
export const block = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	const { db, config, now } = context;

	requireOther( context, account );

	/** @type {Object} */
	const row = await db.prepare( 'SELECT ( SELECT blocked FROM ap_relations WHERE actor = ?1 ) AS blocked, ( SELECT follow_id FROM ap_following WHERE actor = ?1 ) AS follow_id' ).bind( account.actor ).first();

	if ( Number( row.blocked ) ) {
		return;
	}

	/** @type {String} */
	const id = `${ config.actorId }#blocks/${ account.id }-${ now }`;

	/** @type {String} */
	const inbox = await inboxOf( context, account );

	await db.batch( [
		...forgetFollowingStatements( db, account.actor ),
		db.prepare( 'DELETE FROM ap_followers WHERE actor = ?1' ).bind( account.actor ),
		relationStatement( context, account.actor, { blocked: 1, block_id: id } ),
		...inbox !== '' ? enqueueActivities( db, [
			...row.follow_id ? [ { inbox, activity: undoFollow( config, account.actor, row.follow_id ) } ] : [],
			{ inbox, activity: { '@context': CONTEXT, id, type: 'Block', actor: config.actorId, object: account.actor } },
		], now ) : [],
	] );
	context.background( deliver( context, null, 3 ) );
};

/** Zruší zablokování – sledování se samo neobnoví */
export const unblock = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	const { config } = context;

	/** @type {Object|null} */
	const row = await context.db.prepare( 'SELECT block_id FROM ap_relations WHERE actor = ?1 AND blocked = 1' ).bind( account.actor ).first();

	if ( !row ) {
		return;
	}

	/** @type {String} */
	const inbox = await inboxOf( context, account );

	await send( context, [ relationStatement( context, account.actor, { blocked: 0, block_id: '' } ) ], {
		'@context': CONTEXT,
		id: row.block_id + '-undo',
		type: 'Undo',
		actor: config.actorId,
		object: { id: row.block_id, type: 'Block', actor: config.actorId, object: account.actor },
	}, { inboxes: [ inbox ].filter( Boolean ) } );
};

/** Ztlumí účet: duration s (0 = bez konce), notifications = i oznámení */
export const mute = async function ( /** @type {Object} */ context, /** @type {Object} */ account, /** @type {Object} */ { notifications = true, duration = 0 } = {} )
{
	requireOther( context, account );
	await relationStatement( context, account.actor, { muted: 1, mute_notifications: notifications ? 1 : 0, mute_until: duration > 0 ? context.now + duration : 0 } ).run();
};

/** Zruší ztlumení */
export const unmute = ( /** @type {Object} */ context, /** @type {Object} */ account ) => relationStatement( context, account.actor, { muted: 0, mute_until: 0 } ).run();

/** Soukromá poznámka k účtu, '' = smazat */
export const setNote = async function ( /** @type {Object} */ context, /** @type {Object} */ account, /** @type {String} */ text )
{
	requireOther( context, account );
	await relationStatement( context, account.actor, { note: [ ...text.trim() ].slice( 0, MAX_NOTE ).join( '' ) } ).run();
};

/** Odebere sledujícího – jeho server dostane Reject */
export const removeFollower = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	const { db, config } = context;

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT follow_id, inbox FROM ap_followers WHERE actor = ?1' ).bind( account.actor ).first();

	if ( row ) {
		await send( context, [ db.prepare( 'DELETE FROM ap_followers WHERE actor = ?1' ).bind( account.actor ) ], await rejectFollow( config, account.actor, row.follow_id ), { inboxes: [ row.inbox ] } );
	}
};

/** @returns {Promise<Response>} GET v1/blocks */
export const listBlocks = async ( /** @type {Object} */ { context, parameters } ) => json( ( await selectAccounts( context, 'JOIN ap_relations r ON r.actor = a.actor WHERE r.blocked = 1 ORDER BY r.updated_at DESC LIMIT ?1', [ parameters.limit( 40, 80 ) ] ) ).map( ( account ) => accountEntity( context, account ) ) );

/** @returns {Promise<Response>} GET v1/mutes – MutedAccount s koncem ztlumení */
export const listMutes = async function ( /** @type {Object} */ { context, parameters } )
{

	/** @type {Object} */
	const { results } = await context.db.prepare( 'SELECT actor, mute_until FROM ap_relations WHERE muted = 1 AND ( mute_until = 0 OR mute_until > ?1 ) ORDER BY updated_at DESC LIMIT ?2' ).bind( context.now, parameters.limit( 40, 80 ) ).all();

	/** @type {Map<String, Object>} */
	const accounts = new Map( ( await selectAccounts( context, 'WHERE a.actor IN ( SELECT value FROM json_each( ?1 ) )', [ JSON.stringify( results.map( ( row ) => row.actor ) ) ] ) ).map( ( account ) => [ account.actor, account ] ) );

	return json( results.filter( ( row ) => accounts.has( row.actor ) ).map( ( row ) => ( { ...accountEntity( context, accounts.get( row.actor ) ), mute_expires_at: Number( row.mute_until ) ? isoOf( Number( row.mute_until ) ) : null } ) ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Blokování serveru

/** @returns {String} doména z parametru (i s portem) – vyhodí ApiError */
const domainOf = function ( /** @type {Object} */ context, /** @type {Parameters} */ parameters )
{

	/** @type {String} */
	const value = parameters.get( 'domain' ).trim().toLowerCase().replace( /^https?:\/\//, '' ).replace( /\/.*$/, '' );

	try {

		/** @type {String} */
		const { host } = new URL( 'https://' + value );

		if ( host !== '' && !/[@%]/.test( value ) && host !== context.config.host ) {
			return host;
		}
	} catch {
		// neplatná doména – chyba níž
	}
	throw new ApiError( 422, 'Zadejte doménu cizího serveru.' );
};

/** @returns {Promise<Response>} GET, POST a DELETE v1/domain_blocks */
export const handleDomainBlocks = async function ( /** @type {Object} */ { context, request, parameters } )
{
	const { db, config, now } = context;

	if ( request.method === 'GET' || request.method === 'HEAD' ) {
		return json( ( await db.prepare( 'SELECT domain FROM ap_domain_blocks ORDER BY created_at DESC, domain LIMIT 200' ).all() ).results.map( ( row ) => row.domain ) );
	}

	/** @type {String} */
	const domain = domainOf( context, parameters );

	if ( request.method === 'DELETE' ) {
		await db.prepare( 'DELETE FROM ap_domain_blocks WHERE domain = ?1' ).bind( domain ).run();
		return json( {} );
	}

	/** @type {Object[][]} koho z toho serveru web sleduje a kdo z něj sleduje web */
	const [ following, followers ] = ( await db.batch( [
		db.prepare( `SELECT f.actor, f.follow_id, a.inbox FROM ap_following f JOIN ap_accounts a ON a.actor = f.actor WHERE a.inbox != '' AND ${ onDomainSql( 'f.actor', '?1' ) } LIMIT 100` ).bind( domain ),
		db.prepare( `SELECT actor, follow_id, inbox FROM ap_followers WHERE ${ onDomainSql( 'actor', '?1' ) } LIMIT 100` ).bind( domain ),
	] ) ).map( ( result ) => result.results );

	await db.batch( [
		db.prepare( 'INSERT OR IGNORE INTO ap_domain_blocks ( domain, created_at ) VALUES ( ?1, ?2 )' ).bind( domain, now ),
		...[ 'ap_following', 'ap_followers', 'ap_list_accounts' ].map( ( table ) => db.prepare( `DELETE FROM ${ table } WHERE ${ onDomainSql( 'actor', '?1' ) }` ).bind( domain ) ),
		db.prepare( `UPDATE ap_posts SET home = 0 WHERE home = 1 AND ${ onDomainSql( 'actor', '?1' ) }` ).bind( domain ),
		...enqueueActivities( db, [
			...following.map( ( row ) => ( { inbox: row.inbox, activity: undoFollow( config, row.actor, row.follow_id ) } ) ),
			...await Promise.all( followers.map( async ( row ) => ( { inbox: row.inbox, activity: await rejectFollow( config, row.actor, row.follow_id ) } ) ) ),
		], now ),
	] );
	context.background( deliver( context ) );
	return json( {} );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Schránka

/** @returns {Promise<Boolean>} je odesílatel zablokovaný (nebo je z blokovaného serveru)? */
export const isRefused = async ( /** @type {Object} */ context, /** @type {String} */ actor ) => Number( ( await context.db.prepare(
	`SELECT EXISTS ( SELECT 1 FROM ap_relations WHERE actor = ?1 AND blocked = 1 ) OR EXISTS ( SELECT 1 FROM ap_domain_blocks banned WHERE ${ onDomainSql( '?1', 'banned.domain' ) } ) AS refused`
).bind( actor ).first() )?.refused ?? 0 ) === 1;

/** Block od cizího účtu: web ho přestane sledovat a on web taky; Undo Block to jen odvolá */
export const handleBlocked = async function ( /** @type {Object} */ context, /** @type {*} */ object, /** @type {String} */ actor, /** @type {Boolean} */ on )
{
	const { db, config } = context;

	if ( idOf( object ) === config.actorId ) {
		await db.batch( [
			...on ? [ ...forgetFollowingStatements( db, actor ), db.prepare( 'DELETE FROM ap_followers WHERE actor = ?1' ).bind( actor ) ] : [],
			relationStatement( context, actor, { blocked_by: on ? 1 : 0 } ),
		] );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Vlákno, nahlášení

/** Ztlumí celé vlákno příspěvku (oznámení z něj se přestanou ukazovat); nové odpovědi to zdědí (inheritMuteStatement()) */
export const muteThread = ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Boolean} */ on ) => context.db.prepare(
	"WITH RECURSIVE up ( uri, depth ) AS ( SELECT ?1, 0 UNION ALL SELECT p.in_reply_to, up.depth + 1 FROM up JOIN ap_posts p ON p.uri = up.uri WHERE p.in_reply_to != '' AND up.depth < 60 ), "
	+ 'root ( uri ) AS ( SELECT uri FROM up ORDER BY depth DESC LIMIT 1 ), '
	+ "down ( uri, depth ) AS ( SELECT uri, 0 FROM root UNION ALL SELECT d.uri, down.depth + 1 FROM down JOIN ap_posts d ON d.in_reply_to = down.uri AND d.in_reply_to != '' WHERE down.depth < 60 LIMIT 1000 ) "
	+ 'UPDATE ap_posts SET muted = ?2 WHERE uri IN ( SELECT uri FROM down )'
).bind( post.uri, on ? 1 : 0 ).run();

/** @returns {Promise<Response>} POST v1/reports */
export const report = async function ( /** @type {Object} */ { context, parameters } )
{
	const { config, now } = context;

	/** @type {Object|null} */
	const account = await findAccountById( context, parameters.id( 'account_id' ) );

	if ( !account ) {
		throw new ApiError( 404, 'Record not found' );
	}
	requireOther( context, account );
	if ( !parameters.flag( 'forward' ) ) {
		throw new ApiError( 422, 'Tenhle web nemá správce, kteří by nahlášení řešili – zapněte v aplikaci přeposlání na server účtu, nebo účet zablokujte.' );
	}

	/** @type {Object[]} nahlášené příspěvky toho účtu */
	const posts = ( await selectPosts( context, "WHERE p.kind = 'post' AND p.actor = ?2 AND p.id IN ( SELECT value FROM json_each( ?3 ) )", [ account.actor, JSON.stringify( parameters.all( 'status_ids' ).map( Number ).filter( Number.isSafeInteger ).slice( 0, 50 ) ) ] ) );

	/** @type {Object} */
	const target = await reachable( context, account.actor );

	/** @type {String} */
	const comment = [ ...parameters.get( 'comment' ).trim() ].slice( 0, MAX_COMMENT ).join( '' );

	/** @type {Number} */
	const id = now * 1000 + crypto.getRandomValues( new Uint16Array( 1 ) )[ 0 ] % 1000;

	await send( context, [], { '@context': CONTEXT, id: `${ config.actorId }#flags/${ id }`, type: 'Flag', actor: config.actorId, content: comment, object: [ account.actor, ...posts.map( ( post ) => post.uri ) ] }, { inboxes: [ sharedInboxOf( target ) ] } );
	return json( {
		id: String( id ),
		action_taken: false,
		action_taken_at: null,
		category: parameters.get( 'category' ) || 'other',
		comment,
		forwarded: true,
		created_at: isoOf( now ),
		status_ids: posts.map( ( post ) => String( post.id ) ),
		rule_ids: null,
		target_account: accountEntity( context, account ),
	} );
};
