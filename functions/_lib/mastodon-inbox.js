/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – co s aktivitou, kterou přijala schránka webu (popis celku v mastodon.js).
*
* activitypub-inbox.js aktivitu ověří (podpis) a zpracuje jako dřív (sledující, reakce na články → ap_interactions). Se
* zapnutými aplikacemi pak zavolá handleClientActivity():
* - Accept / Reject našeho sledování → ap_following (po přijetí se na pozadí načtou poslední příspěvky účtu)
* - Create příspěvku sledovaného účtu, zmínky webu nebo odpovědi ve známém vláknu → ap_posts, zmínka i oznámení. Do domovské
*   osy jdou jen příspěvky sledovaných (odpovědi jen sobě, webu a dalším sledovaným – belongsHome())
* - Announce sledovaného účtu → sdílení v domovské ose, sdílený příspěvek se stáhne na pozadí z jeho serveru (obsahu
*   vloženému v aktivitě se nevěří). Lemmy posílá Announce s aktivitou Create uvnitř – bere se ID jejího příspěvku.
* - Like a Announce vlastního příspěvku (článek, poznámka) a Follow → oznámení a počty
* - Undo, Update a Delete totéž mění a maže
* - [2026-12-17] hlas ve vlastní anketě → ap_poll_votes; nový příspěvek účtu se zapnutým zvonkem → oznámení; upravený
*   příspěvek → předchozí verze do historie (a oznámení, když ho web sdílí); Block → web účet přestane sledovat. Nová
*   oznámení se na pozadí pošlou do telefonů a prohlížečů (announce() v mastodon-notify.js).
* - [2026-12-17] QuoteRequest, odpověď na náš a Delete schválení → citace (mastodon-quotes.js); Move → přestěhovaný účet
*   (mastodon-move.js)
* Příspěvky, které se webu netýkají, se neukládají.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs, mastodon-more.test.mjs,
* mastodon-quotes.test.mjs.
*/

import { cleanUrl, idOf, idsOf, originOf, typesOf } from './activitypub.js';
import { forgetFollowingStatements, keepVersionStatement, versionOf } from './mastodon-actions.js';
import { handleMove } from './mastodon-move.js';
import { NOTIFICATIONS, announce, notificationStatement } from './mastodon-notify.js';
import { isVote, recordVote } from './mastodon-polls.js';
import { authorizationDeletedStatement, handleQuoteAnswer, handleQuoteRequest, quotedUpdateStatements, resolveQuotes } from './mastodon-quotes.js';
import { handleBlocked } from './mastodon-relations.js';
import { KINDS, accountFrom, accountStub, backfill, belongsHome, fetchPosts, findAccount, findPost, inheritMuteStatement, isOwnPost, noteOf, postIdOf, recountStatement, storeAccountsStatement, storePosts, storePostsStatements } from './mastodon-store.js';

/** @returns {Promise<Object>} vizitka odesílatele z údajů, které schránka zná z jeho profilu (actorFacts()) */
const senderStub = ( /** @type {Object} */ facts ) => accountStub( facts.id, /^@([^@]+)@/.exec( facts.handle )?.[ 1 ] ?? '', { name: facts.name, url: facts.url, avatar: facts.icon } );

/** Accept / Reject našeho Follow */
const handleAnswer = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context, /** @type {Boolean} */ accepted )
{

	/** @type {Object|null} */
	const row = await context.db.prepare( 'SELECT follow_id, state FROM ap_following WHERE actor = ?1' ).bind( facts.id ).first();

	/** @type {Boolean} odpověď na naše sledování – podle ID, nebo (servery, které ho mění) podle vloženého Follow od nás */
	const ours = row && ( idOf( activity.object ) === row.follow_id || ( typesOf( activity.object ).includes( 'Follow' ) && idOf( activity.object.actor ) === context.config.actorId ) );

	if ( !ours ) {
		return;
	}
	if ( !accepted ) { // odmítnutí i pozdější odebrání sledujícího
		await context.db.batch( forgetFollowingStatements( context.db, facts.id ) );
		return;
	}
	if ( row.state !== 'accepted' ) {
		await context.db.prepare( "UPDATE ap_following SET state = 'accepted' WHERE actor = ?1" ).bind( facts.id ).run();
		context.background( ( async () => {

			/** @type {Object|null} */
			const account = await findAccount( context, facts.id );

			if ( account ) {
				await backfill( context, account, true );
			}
		} )() );
	}
};

/** Create: příspěvek sledovaného, zmínka, odpověď ve známém vláknu */
const handleCreate = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config } = context;

	if ( isVote( activity.object ) ) {
		if ( idOf( activity.object.attributedTo ) === facts.id ) {
			await recordVote( context, activity.object, facts.id );
		}
		return;
	}

	/** @type {Object|null} */
	const note = await noteOf( context, activity.object, { actor: facts.id } );

	if ( !note ) {
		return;
	}

	/** @type {Object[]} */
	const [ followedRows, parentRows ] = ( await db.batch( [
		db.prepare( "SELECT actor, notify FROM ap_following WHERE state = 'accepted' AND actor IN ( SELECT value FROM json_each( ?1 ) )" ).bind( JSON.stringify( [ facts.id, ...note.mentions.map( ( mention ) => mention.actor ) ] ) ),
		db.prepare( "SELECT actor FROM ap_posts WHERE uri = ?1 AND kind = 'post'" ).bind( note.inReplyTo ),
	] ) ).map( ( result ) => result.results );

	/** @type {Set<String>} */
	const followed = new Set( followedRows.map( ( row ) => row.actor ) );

	/** @type {String} */
	const parentActor = parentRows[ 0 ]?.actor ?? ( isOwnPost( config, note.inReplyTo ) ? config.actorId : '' );

	if ( parentActor !== '' && !followed.has( parentActor ) && parentActor !== config.actorId && await db.prepare( "SELECT 1 AS found FROM ap_following WHERE actor = ?1 AND state = 'accepted'" ).bind( parentActor ).first() ) {
		followed.add( parentActor ); // odpověď sledovanému bez zmínky v tag
	}

	/** @type {Boolean} zmínka podle tag i jen podle adresátů (soukromá zpráva bez zmínky), nebo odpověď webu */
	const mentioned = parentActor === config.actorId || note.mentions.some( ( mention ) => mention.actor === config.actorId ) || [ ...idsOf( activity.object.to ), ...idsOf( activity.object.cc ) ].includes( config.actorId );

	if ( !mentioned && !followed.has( facts.id ) && parentActor === '' ) {
		return;
	}
	note.home = followed.has( facts.id ) && belongsHome( config, note, parentActor, followed ) ? 1 : 0;

	/** @type {Boolean} zvonek u účtu: nové příspěvky a pokračování vlastního vlákna, ne odpovědi ostatním (jako Mastodon) */
	const watched = !mentioned && ( note.inReplyTo === '' || parentActor === facts.id ) && followedRows.some( ( row ) => row.actor === facts.id && Number( row.notify ) === 1 );

	announce( context, await db.batch( [
		...await storePostsStatements( context, [ note ], [ await senderStub( facts ) ] ),
		...note.inReplyTo !== '' ? [ inheritMuteStatement( context, note.uri ) ] : [],
		...mentioned ? [ notificationStatement( context, NOTIFICATIONS.MENTION, note.uri, facts.id, note.uri ) ] : [],
		...watched ? [ notificationStatement( context, NOTIFICATIONS.STATUS, note.uri + '#status', facts.id, note.uri ) ] : [],
	] ) );
	if ( note.quoteOf !== '' ) {
		context.background( resolveQuotes( context, [ note.uri ] ) );
	}
};

/** Like vlastního příspěvku */
const handleLike = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{

	/** @type {String} */
	const id = cleanUrl( idOf( activity ), true );

	/** @type {String} */
	const post = idOf( activity.object );

	if ( originOf( id ) !== originOf( facts.id ) || !isOwnPost( context.config, post ) ) {
		return;
	}
	announce( context, await context.db.batch( [
		storeAccountsStatement( context, [ await senderStub( facts ) ] ),
		notificationStatement( context, NOTIFICATIONS.FAVOURITE, id, facts.id, post ),
		recountStatement( context, post ),
	] ) );
};

/** Announce: vlastní příspěvek = oznámení, od sledovaného = sdílení v domovské ose */
const handleAnnounce = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config, now } = context;

	/** @type {String} */
	const id = cleanUrl( idOf( activity ), true );

	/** @type {*} Lemmy: Announce s aktivitou Create uvnitř, jiné aktivity (Like, Update…) se nesdílí */
	const inner = typesOf( activity.object ).includes( 'Create' ) ? activity.object.object : activity.object;

	/** @type {String} */
	const target = cleanUrl( idOf( inner ), true );

	if ( target === '' || originOf( id ) !== originOf( facts.id ) ) {
		return;
	}
	if ( isOwnPost( config, target ) ) {
		announce( context, await db.batch( [
			storeAccountsStatement( context, [ await senderStub( facts ) ] ),
			notificationStatement( context, NOTIFICATIONS.REBLOG, id, facts.id, target ),
			recountStatement( context, target ),
		] ) );
		return;
	}
	if ( typesOf( inner ).some( ( type ) => [ 'Like', 'Dislike', 'Undo', 'Update', 'Delete', 'Remove', 'Add', 'Block', 'Lock', 'Follow', 'Accept', 'Announce' ].includes( type ) )
		|| !await db.prepare( "SELECT 1 AS found FROM ap_following WHERE actor = ?1 AND state = 'accepted' AND boosts = 1" ).bind( facts.id ).first() ) {
		return;
	}

	/** @type {Number} */
	const published = Math.floor( Date.parse( activity.published ?? '' ) / 1000 );

	await storePosts( context, [ { id: await postIdOf( id, published > 0 && published < now ? published : now ), uri: id, actor: facts.id, kind: KINDS.BOOST, boostOf: target, home: 1 } ], [ await senderStub( facts ) ] );
	context.background( resolveBoosts( context, [ target ] ) );
};

/**
* Stáhne sdílené příspěvky, které v D1 chybí; nepovedenému se zvýší počet pokusů (po třetím se sdílení neukazuje).
* Volá ho i domovská osa (mastodon-api.js), když na sdílený příspěvek narazí dřív, než se stáhl.
*/
export const resolveBoosts = async function ( /** @type {Object} */ context, /** @type {String[]} */ targets )
{

	/** @type {Map<String, String>} */
	const found = await fetchPosts( context, targets, 5 );

	/** @type {String[]} */
	const failed = targets.slice( 0, 5 ).filter( ( uri ) => !found.has( uri ) );

	/** @type {Array[]} adresa v Announce nemusí být ID příspěvku (přesměrování) – sdílení se převede na ID */
	const renamed = [ ...found ].filter( ( [ uri, id ] ) => uri !== id );

	if ( failed.length || renamed.length ) {
		await context.db.batch( [
			...failed.length ? [ context.db.prepare( "UPDATE ap_posts SET attempts = attempts + 1 WHERE boost_of != '' AND boost_of IN ( SELECT value FROM json_each( ?1 ) )" ).bind( JSON.stringify( failed ) ) ] : [],
			...renamed.map( ( [ uri, id ] ) => context.db.prepare( "UPDATE ap_posts SET boost_of = ?2 WHERE boost_of = ?1 AND boost_of != ''" ).bind( uri, id ) ),
		] );
	}
};

/** Undo: oblíbení, sdílení, sledování */
const handleUndo = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config } = context;

	/** @type {*} */
	const object = activity.object;

	/** @type {String} */
	const id = cleanUrl( idOf( object ), true );

	/** @type {String} cíl zrušené aktivity – pro servery, které u vloženého Like / Announce ID neuvádí */
	const target = typeof object === 'object' ? idOf( object?.object ) : '';

	if ( typesOf( object ).includes( 'Block' ) ) {
		await handleBlocked( context, object.object, facts.id, false );
		return;
	}

	/** @type {String|undefined} */
	const type = typesOf( object ).includes( 'Like' ) ? NOTIFICATIONS.FAVOURITE : typesOf( object ).includes( 'Announce' ) ? NOTIFICATIONS.REBLOG : typesOf( object ).includes( 'Follow' ) && target === config.actorId ? NOTIFICATIONS.FOLLOW : undefined;

	/** @type {Object} */
	const { results } = await db.prepare( 'DELETE FROM ap_notifications WHERE actor = ?1 AND ( source = ?2 OR ( type = ?3 AND post = ?4 ) ) RETURNING post' )
		.bind( facts.id, id, type ?? '', type === NOTIFICATIONS.FOLLOW ? '' : target || '-' ).all();

	/** @type {String[]} */
	const posts = [ ...new Set( results.map( ( row ) => row.post ).filter( Boolean ) ) ];

	await db.batch( [
		db.prepare( "DELETE FROM ap_posts WHERE actor = ?1 AND kind = 'boost' AND ( uri = ?2 OR ( ?3 != '' AND boost_of = ?3 ) )" ).bind( facts.id, id, type === NOTIFICATIONS.REBLOG ? target : '' ),
		...posts.slice( 0, 10 ).map( ( post ) => recountStatement( context, post ) ),
	] );
};

/** Update: uložený příspěvek, profil uloženého účtu */
const handleUpdate = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	if ( idOf( activity.object ) === facts.id ) {

		/** @type {Object|null} */
		const known = await findAccount( context, facts.id );

		/** @type {Object|null} */
		const account = known ? await accountFrom( activity.object, { now: context.now } ) : null;

		if ( account ) {
			await storeAccountsStatement( context, [ account ] ).run();
		}
		return;
	}

	/** @type {Object|null} */
	const note = await noteOf( context, activity.object, { actor: facts.id } );

	/** @type {Object|null} */
	const known = note ? await findPost( context, note.uri ) : null;

	if ( !known || known.actor !== facts.id ) {
		return;
	}

	/** @type {Boolean} úprava textu (má nový čas updated), ne jen nové počty hlasů v anketě */
	const edited = note.data.edited !== '' && note.data.edited !== known.data.edited && JSON.stringify( versionOf( note.data ) ) !== JSON.stringify( versionOf( known.data ) );

	announce( context, await context.db.batch( [
		...edited ? [ keepVersionStatement( context, known ) ] : [],
		...await storePostsStatements( context, [ note ] ),
		...edited && known.boostId !== null ? [ notificationStatement( context, NOTIFICATIONS.UPDATE, `${ note.uri }#update-${ note.data.edited }`, facts.id, note.uri ) ] : [],
		...edited ? await quotedUpdateStatements( context, note, facts.id ) : [],
	] ) );
	if ( note.quoteOf !== '' ) {
		context.background( resolveQuotes( context, [ note.uri ] ) ); // přibyl souhlas autora citovaného příspěvku
	}
};

/** Delete: příspěvek, celý účet */
const handleDelete = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db } = context;

	/** @type {String} */
	const id = idOf( activity.object );

	if ( id === facts.id ) {
		await db.batch( [
			db.prepare( "UPDATE ap_posts SET quote_state = 'deleted', quote_auth = '' WHERE quote_of != '' AND quote_of IN ( SELECT uri FROM ap_posts WHERE actor = ?1 )" ).bind( id ),
			db.prepare( 'DELETE FROM ap_quote_grants WHERE actor = ?1' ).bind( id ),
			db.prepare( "DELETE FROM ap_posts WHERE boost_of != '' AND boost_of IN ( SELECT uri FROM ap_posts WHERE actor = ?1 )" ).bind( id ),
			...[ 'ap_posts', 'ap_notifications', 'ap_following', 'ap_list_accounts', 'ap_poll_votes', 'ap_accounts' ].map( ( table ) => db.prepare( `DELETE FROM ${ table } WHERE actor = ?1` ).bind( id ) ),
		] );
		return;
	}
	if ( id !== '' && originOf( id ) === originOf( facts.id ) ) {
		await db.batch( [
			authorizationDeletedStatement( context, id, facts.id ), // [2026-12-17] odvolaný souhlas s citací
			db.prepare( "UPDATE ap_posts SET quote_state = 'deleted', quote_auth = '' WHERE quote_of != '' AND quote_of = ( SELECT uri FROM ap_posts WHERE uri = ?1 AND actor = ?2 )" ).bind( id, facts.id ),
			db.prepare( 'DELETE FROM ap_quote_grants WHERE quoting = ?1 AND actor = ?2' ).bind( id, facts.id ),
			db.prepare( "DELETE FROM ap_notifications WHERE post != '' AND post = ( SELECT uri FROM ap_posts WHERE uri = ?1 AND actor = ?2 )" ).bind( id, facts.id ),
			db.prepare( "DELETE FROM ap_posts WHERE boost_of != '' AND boost_of = ( SELECT uri FROM ap_posts WHERE uri = ?1 AND actor = ?2 )" ).bind( id, facts.id ),
			db.prepare( 'DELETE FROM ap_posts WHERE uri = ?1 AND actor = ?2' ).bind( id, facts.id ),
		] );
	}
};

/**
* Zpracuje ověřenou aktivitu pro aplikace.
*
* @param {Object} activity aktivita
* @param {Object} facts údaje odesílatele (actorFacts())
* @param {Object} context createContext() z mastodon.js
* @returns {Promise<void>}
*/
export const handleClientActivity = async function ( activity, facts, context )
{

	/** @type {String[]} */
	const types = typesOf( activity );

	if ( types.includes( 'Accept' ) || types.includes( 'Reject' ) ) {
		if ( !await handleQuoteAnswer( activity, facts, context, types.includes( 'Accept' ) ) ) {
			await handleAnswer( activity, facts, context, types.includes( 'Accept' ) );
		}
	} else if ( types.includes( 'Follow' ) ) {

		/** @type {String} */
		const id = cleanUrl( idOf( activity ), true );

		if ( id !== '' && idOf( activity.object ) === context.config.actorId ) {
			announce( context, await context.db.batch( [
				storeAccountsStatement( context, [ await senderStub( facts ) ] ),
				context.db.prepare( 'DELETE FROM ap_notifications WHERE actor = ?1 AND type = ?2 AND source != ?3' ).bind( facts.id, NOTIFICATIONS.FOLLOW, id ), // sledování znovu = jedno oznámení
				notificationStatement( context, NOTIFICATIONS.FOLLOW, id, facts.id ),
			] ) );
		}
	} else if ( types.includes( 'Undo' ) ) {
		await handleUndo( activity, facts, context );
	} else if ( types.includes( 'Delete' ) ) {
		await handleDelete( activity, facts, context );
	} else if ( types.includes( 'Update' ) ) {
		await handleUpdate( activity, facts, context );
	} else if ( types.includes( 'Create' ) ) {
		await handleCreate( activity, facts, context );
	} else if ( types.includes( 'Like' ) ) {
		await handleLike( activity, facts, context );
	} else if ( types.includes( 'Announce' ) ) {
		await handleAnnounce( activity, facts, context );
	} else if ( types.includes( 'Block' ) ) {
		await handleBlocked( context, activity.object, facts.id, true );
	} else if ( types.includes( 'QuoteRequest' ) ) {
		await handleQuoteRequest( activity, facts, context );
	} else if ( types.includes( 'Move' ) ) {
		await handleMove( activity, facts, context );
	}
};
