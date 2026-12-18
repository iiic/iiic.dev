/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – ankety (popis celku v mastodon.js).
*
* - Vlastní anketa je poznámka typu Question (noteDocument() v mastodon-actions.js). Hlas přijde do schránky jako odpověď
*   s názvem možnosti místo textu (recordVote()); ukládá se do ap_poll_votes a počty se z nich dopočítají jedním příkazem
*   SQL, takže dva hlasy najednou se nepřepíšou.
* - Hlasování v cizí anketě je stejná odpověď poslaná jejímu autorovi (vote()); skutečné počty zná jeho server.
* - Po skončení (ap_scheduled, tick() v mastodon-schedule.js) dostane účet oznámení a u vlastní ankety servery sledujících
*   a hlasujících konečné počty.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-more.test.mjs.
*/

import { CONTEXT, idOf, typesOf } from './activitypub.js';
import { enqueueActivities } from './activitypub-delivery.js';
import { ApiError } from './mastodon.js';
import { NOTE_CONTEXT, deliver, knownInboxes, noteDocument, pollEndStatements, reachable, send } from './mastodon-actions.js';
import { NOTIFICATIONS, announce, notificationStatement } from './mastodon-notify.js';
import { DIRECT, fetchRemote, findPost, isOwnNote, isoOf, noteOf } from './mastodon-store.js';

/** @type {Object<String, Number>} limity vlastní ankety (stejné jako Mastodon) – aplikace je čtou z /api/v2/instance */
export const LIMITS = Object.freeze( {
	OPTIONS: 4,
	CHARACTERS: 50, // jedné možnosti
	MIN_SECONDS: 300,
	MAX_SECONDS: 2629746, // měsíc
} );

/**
* Anketa z parametrů nového příspěvku.
*
* @returns {Object|null} { options (texty), expiresIn (s), multiple, hideTotals }, null = příspěvek je bez ankety – vyhodí ApiError
*/
export const pollOfParameters = function ( /** @type {Parameters} */ parameters )
{

	/** @type {String[]} */
	const options = parameters.all( 'poll[options]' ).map( ( option ) => option.trim() ).filter( Boolean );

	if ( !options.length ) {
		return null;
	}

	/** @type {Number} */
	const expiresIn = Number( parameters.get( 'poll[expires_in]' ) );

	if ( options.length < 2 || options.length > LIMITS.OPTIONS ) {
		throw new ApiError( 422, `Anketa musí mít 2 až ${ LIMITS.OPTIONS } možnosti.` );
	}
	if ( options.some( ( option ) => [ ...option ].length > LIMITS.CHARACTERS ) || new Set( options ).size !== options.length ) {
		throw new ApiError( 422, `Možnosti ankety musí být různé a mít nejvýš ${ LIMITS.CHARACTERS } znaků.` );
	}
	if ( !Number.isInteger( expiresIn ) || expiresIn < LIMITS.MIN_SECONDS || expiresIn > LIMITS.MAX_SECONDS ) {
		throw new ApiError( 422, 'Anketa musí trvat 5 minut až měsíc.' );
	}
	return { options, expiresIn, multiple: parameters.flag( 'poll[multiple]' ), hideTotals: parameters.flag( 'poll[hide_totals]' ) };
};

/** @returns {Object|null} anketa, jak se ukládá v příspěvku (stejný tvar jako cizí, pollOf() v mastodon-store.js) */
export const pollFrom = ( /** @type {Object|null} */ poll, /** @type {Number} */ now ) => poll ? {
	multiple: poll.multiple,
	expires: isoOf( now + poll.expiresIn ),
	hideTotals: poll.hideTotals,
	votes: 0,
	voters: 0,
	options: poll.options.map( ( title ) => ( { title, votes: 0 } ) ),
} : null;

/** @returns {Boolean} skončila anketa? */
export const isExpired = ( /** @type {Object} */ poll, /** @type {Number} */ now ) => poll.expires !== '' && Date.parse( poll.expires ) <= now * 1000;

// -----------------------------------------------------------------------------------------------------------------------------
// Vlastní anketa

/** @returns {Boolean} je objekt hlas v anketě (odpověď s názvem možnosti a bez textu)? – není to odpověď, kterou by šlo ukázat */
export const isVote = ( /** @type {*} */ object ) => typesOf( object ).includes( 'Note' ) && typeof object.name === 'string' && object.name !== '' && !object.content && idOf( object.inReplyTo ) !== '';

/** Zapíše hlas, který přišel do schránky: anketa je vlastní, běží, možnost v ní je a hlasující ještě nehlasoval (u výběru více možností tuhle) */
export const recordVote = async function ( /** @type {Object} */ context, /** @type {Object} */ object, /** @type {String} */ actor )
{
	const { db, config, now } = context;

	/** @type {String} */
	const post = idOf( object.inReplyTo );

	if ( !isOwnNote( config, post ) || actor === config.actorId ) {
		return;
	}
	await db.batch( [
		db.prepare(
			"INSERT OR IGNORE INTO ap_poll_votes ( post, actor, choice, created_at ) SELECT p.uri, ?2, choice.key, ?4 FROM ap_posts p, json_each( p.data, '$.poll.options' ) choice "
			+ "WHERE p.uri = ?1 AND p.actor = ?5 AND p.kind = 'post' AND choice.value ->> 'title' = ?3 AND p.data ->> '$.poll.expires' > ?6 "
			+ "AND ( p.data ->> '$.poll.multiple' = 1 OR NOT EXISTS ( SELECT 1 FROM ap_poll_votes v WHERE v.post = ?1 AND v.actor = ?2 ) )"
		).bind( post, actor, object.name.trim(), now, config.actorId, isoOf( now ) ),
		db.prepare(
			"UPDATE ap_posts SET data = json_set( data, '$.poll.votes', ( SELECT COUNT(*) FROM ap_poll_votes WHERE post = ?1 ), '$.poll.voters', ( SELECT COUNT( DISTINCT actor ) FROM ap_poll_votes WHERE post = ?1 ), "
			+ "'$.poll.options', json( ( SELECT json_group_array( json_object( 'title', choice.value ->> 'title', 'votes', ( SELECT COUNT(*) FROM ap_poll_votes v WHERE v.post = ?1 AND v.choice = choice.key ) ) ) FROM json_each( ap_posts.data, '$.poll.options' ) choice ) ) ) "
			+ "WHERE uri = ?1 AND json_type( data, '$.poll' ) = 'object'"
		).bind( post ),
	] );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Cizí anketa

/** @returns {Promise<void>} načte z cizího serveru nové počty; chyba sítě nechá uložené */
export const refreshPoll = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	if ( post.actor === context.config.actorId ) {
		return;
	}
	try {

		/** @type {Object|null} */
		const note = await noteOf( context, await fetchRemote( context, post.uri ), { actor: post.actor } );

		if ( note?.data.poll && note.uri === post.uri ) {
			await context.db.prepare( "UPDATE ap_posts SET data = json_set( data, '$.poll', json( ?2 ) ) WHERE uri = ?1" ).bind( post.uri, JSON.stringify( note.data.poll ) ).run();
		}
	} catch ( error ) {
		console.warn( `Anketu ${ post.uri } nejde obnovit: ${ error?.message ?? error }` );
	}
};

/** Hlasuje v cizí anketě: za každou možnost jedna odpověď autorovi; počty se zatím přičtou jen tady */
export const vote = async function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Number[]} */ choices )
{
	const { db, config, now } = context;
	const { poll } = post.data;

	/** @type {Number[]} */
	const wanted = [ ...new Set( choices ) ];

	if ( !poll ) {
		throw new ApiError( 404, 'Record not found' );
	}
	if ( post.actor === config.actorId ) {
		throw new ApiError( 422, 'Ve vlastní anketě hlasovat nejde.' );
	}
	if ( isExpired( poll, now ) ) {
		throw new ApiError( 422, 'Anketa už skončila.' );
	}
	if ( !wanted.length || ( !poll.multiple && wanted.length > 1 ) || wanted.some( ( choice ) => poll.options[ choice ] === undefined ) ) {
		throw new ApiError( 422, 'Vybraná možnost v anketě není.' );
	}
	if ( await db.prepare( 'SELECT 1 AS found FROM ap_poll_votes WHERE post = ?1 AND actor = ?2' ).bind( post.uri, config.actorId ).first() ) {
		throw new ApiError( 422, 'V této anketě jste už hlasovali.' );
	}

	/** @type {Object} */
	const author = await reachable( context, post.actor );

	/** @type {Object} */
	const counted = { ...poll, votes: poll.votes + wanted.length, ...poll.voters !== null ? { voters: poll.voters + 1 } : {}, options: poll.options.map( ( option, index ) => ( { ...option, votes: option.votes + ( wanted.includes( index ) ? 1 : 0 ) } ) ) };

	await db.batch( [
		db.prepare( 'INSERT OR IGNORE INTO ap_poll_votes ( post, actor, choice, created_at ) SELECT ?1, ?2, value, ?4 FROM json_each( ?3 )' ).bind( post.uri, config.actorId, JSON.stringify( wanted ), now ),
		db.prepare( "UPDATE ap_posts SET data = json_set( data, '$.poll', json( ?2 ) ) WHERE uri = ?1" ).bind( post.uri, JSON.stringify( counted ) ),
		...pollEndStatements( context, post.uri, poll ), // oznámení, až skončí
		...enqueueActivities( db, wanted.map( ( choice ) => {

			/** @type {String} */
			const id = `${ config.actorId }#votes/${ post.id }-${ choice }`;

			return { inbox: author.inbox, activity: {
				'@context': CONTEXT,
				id: id + '-create',
				type: 'Create',
				actor: config.actorId,
				to: [ post.actor ],
				object: { id, type: 'Note', name: poll.options[ choice ].title, attributedTo: config.actorId, to: [ post.actor ], inReplyTo: post.uri },
			} };
		} ), now ),
	] );
	context.background( deliver( context ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Konec

/** Skončila anketa, kterou účet napsal nebo ve které hlasoval: oznámení, u vlastní i konečné počty ostatním serverům */
export const finishPoll = async function ( /** @type {Object} */ context, /** @type {String} */ uri, /** @type {Object[]} */ statements )
{
	const { db, config } = context;

	/** @type {Object|null} */
	const post = await findPost( context, uri );

	if ( !post?.data.poll ) {
		await db.batch( statements ); // příspěvek mezitím zmizel
		return;
	}

	/** @type {Object[]} */
	const all = [ ...statements, notificationStatement( context, NOTIFICATIONS.POLL, uri + '#poll', post.actor, uri ) ];

	if ( post.actor !== config.actorId ) {
		await refreshPoll( context, post );
		announce( context, await db.batch( all ) );
		return;
	}

	/** @type {Object} */
	const object = noteDocument( context, post );

	announce( context, await send( context, all, { '@context': NOTE_CONTEXT, id: uri + '#updates/poll', type: 'Update', actor: config.actorId, to: object.to, cc: object.cc, object }, { followers: post.visibility !== DIRECT, inboxes: await knownInboxes( context, post ) } ) );
};
