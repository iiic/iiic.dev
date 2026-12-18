/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – /api/v1/* a /api/v2/* (https://docs.joinmastodon.org/methods/; popis
* celku v mastodon.js). Trasy jsou v ROUTES, každá s oprávněním, které token musí mít; co API neumí, odpoví buď prázdným
* seznamem (EMPTY – trendy, doporučení, pravidla…), nebo chybou s českým vysvětlením (UNSUPPORTED – překlad, úprava profilu…).
*
* Čtení z jiných serverů: profil, vlákno a hledání si chybějící věci stáhnou hned (nejvýš context.budget požadavků), sdílený
* příspěvek domovské osy na pozadí – ukáže se při příštím načtení.
*
* [2026-12-17] Co má vlastní soubor: přílohy (mastodon-media.js), oznámení do telefonu (mastodon-notify.js), ankety
* (mastodon-polls.js), naplánované příspěvky (mastodon-schedule.js), blokování a ztlumení (mastodon-relations.js), seznamy,
* filtry a konverzace (mastodon-collections.js), citace (mastodon-quotes.js). Zablokované a ztlumené účty vynechávají časové osy
* a oznámení (shownSql()).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs, mastodon-more.test.mjs.
*/

import { VISIBILITY, cleanUrl, idOf, originOf, typesOf } from './activitypub.js';
import { bookmark, boost, deleteNote, deliver, editNote, follow, like, pin, unboost, unfollow, unlike } from './mastodon-actions.js';
import { NOT_EXCLUSIVE_SQL, changeListAccounts, conversationsOf, findList, handleFilterKeywords, handleFilterStatuses, handleFilters, handleLegacyFilters, handleList, listLists, listTimelineSql, markConversation, textOf } from './mastodon-collections.js';
import { GROUP_SECONDS, accountEntity, credentialEntity, groupedNotificationsEntity, historyEntities, instanceV1Entity, instanceV2Entity, notificationEntities, profileEntity, relationshipEntities, sourceEntity, statusEntities } from './mastodon-entities.js';
import { resolveBoosts } from './mastodon-inbox.js';
import { hashOf } from './indieauth.js';
import { handleMediaItem, handleUpload, mediaForPost, removeUnusedMedia } from './mastodon-media.js';
import { handlePushSubscription, vapidPublicKey, visibleNotificationSql } from './mastodon-notify.js';
import { authenticate, handleAppsRequest } from './mastodon-oauth.js';
import { pollFrom, pollOfParameters, refreshPoll, vote } from './mastodon-polls.js';
import { POLICIES, changeQuotePolicy, policyOf, revokeQuote } from './mastodon-quotes.js';
import { block, handleDomainBlocks, listBlocks, listMutes, mute, muteThread, removeFollower, report, setNote, unblock, unmute } from './mastodon-relations.js';
import { handleScheduledItem, listScheduled, publish, schedule, scheduledTime, tick } from './mastodon-schedule.js';
import { API_VERSION, ApiError, CORS_HEADERS, MAX_CHARACTERS, errorResponse, json, open, preflightResponse, readParameters, recordId } from './mastodon.js';
import { DIRECT, OUTBOX_REFRESH_SECONDS, accountStub, backfill, fetchAccount, fetchFeatured, fetchPosts, fetchProfiles, fetchRemote, findAccount, findAccountById, findAccounts, findPost, findPostById, loadOwnArticles, noteOf, ownAccount, refreshAccount, resolveHandle, selectAccounts, selectPosts, shownSql, storeAccountsStatement, storePosts } from './mastodon-store.js';

/** @type {String} průhledný obrázek PNG 1 × 1 px (PATHS.BLANK_IMAGE) */
const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** @type {Number} s – jak často se při otevření vlákna stahují odpovědi z cizího serveru */
const REPLIES_REFRESH_SECONDS = 300;

/** @type {Number} [2026-12-17] účtů ze seznamu sledujících (sledovaných) cizího účtu – každý neznámý je požadavek na jeho server */
const REMOTE_FOLLOWS = 10;

/** @type {Number} příspěvků, ve kterých se hledají slova (kandidáti z D1, od nejnovějšího) */
const SEARCH_CANDIDATES = 300;

/** @type {RegExp} GET, na které web odpoví prázdným seznamem */
const EMPTY = /^v1\/(?:custom_emojis|announcements|follow_requests|suggestions|followed_tags|featured_tags|endorsements|directory|trends(?:\/(?:tags|statuses|links))?|instance\/(?:peers|activity|rules|domain_blocks|translation_languages)|timelines\/link|accounts\/\d+\/(?:featured_tags|identity_proofs|endorsements)|notifications\/requests)$|^v2\/suggestions$/;

/** @type {Array[]} co web neumí: [ metoda a cesta, vysvětlení ] */
const UNSUPPORTED = [
	[ /^POST v1\/statuses\/\d+\/translate$/, 'Překládat příspěvky tenhle web neumí – použijte překladač v aplikaci nebo v prohlížeči.' ],
	[ /^PATCH v1\/accounts\/update_credentials$/, 'Profil účtu se upravuje ve WordPressu (fediverzum v nastavení statického webu).' ],
	[ /^POST v1\/tags\/[^/]+\/(?:un)?follow$/, 'Sledovat štítky tenhle web neumí – nemá server, který by příspěvky s nimi sbíral.' ],
	[ /^POST v1\/accounts\/\d+\/(?:un)?(?:pin|endorse)$/, 'Doporučovat účty na profilu tenhle web neumí.' ],
	[ /^(?:POST|PUT|DELETE|PATCH) v[12]\//, 'Tuhle akci web neumí.' ],
	[ /^GET v1\/streaming/, 'Průběžné aktualizace (streaming) web neumí – aplikace si nové příspěvky načítá sama.' ],
];

// -----------------------------------------------------------------------------------------------------------------------------
// Stránkování

/**
* Podmínky max_id, since_id a min_id a pořadí.
*
* @param {String} column sloupec s číslem (p.id)
* @param {Number} first číslo prvního volného parametru SQL
* @returns {Object} { clause, values, reverse (výsledek otočit) }
*/
const pageClause = function ( /** @type {Parameters} */ parameters, column, first, /** @type {Number} */ limit )
{

	/** @type {Number|null} */
	const max = parameters.id( 'max_id' );

	/** @type {Number|null} */
	const min = parameters.id( 'min_id' );

	/** @type {Number|null} */
	const since = min ?? parameters.id( 'since_id' );

	/** @type {Array} */
	const values = [];

	/** @type {String} */
	let clause = '';

	for ( const [ value, operator ] of [ [ max, '<' ], [ since, '>' ] ] ) {
		if ( value !== null ) {
			clause += ` AND ${ column } ${ operator } ?${ first + values.length }`;
			values.push( value );
		}
	}
	values.push( limit );
	return { clause: `${ clause } ORDER BY ${ column } ${ min !== null ? 'ASC' : 'DESC' } LIMIT ?${ first + values.length - 1 }`, values, reverse: min !== null };
};

/** @returns {Object} hlavička Link na další (starší) a předchozí (novější) stranu */
const linkHeaders = function ( /** @type {Request} */ request, /** @type {Object} */ config, /** @type {Object[]} */ rows )
{
	if ( !rows.length ) {
		return {};
	}

	/** @returns {String} */
	const link = ( /** @type {String} */ name, /** @type {Number} */ id, /** @type {String} */ rel ) => {

		/** @type {URL} */
		const url = new URL( request.url );

		for ( const parameter of [ 'max_id', 'since_id', 'min_id' ] ) {
			url.searchParams.delete( parameter );
		}
		url.searchParams.set( name, String( id ) );
		return `<${ config.origin }${ url.pathname }${ url.search }>; rel="${ rel }"`;
	};

	return { Link: `${ link( 'max_id', rows.at( -1 ).id, 'next' ) }, ${ link( 'min_id', rows[ 0 ].id, 'prev' ) }` };
};

/** @returns {String} SQL: [2026-12-17] příspěvek není od zablokovaného ani ztlumeného účtu a nesdílí nic od něj */
const shownPostSql = ( /** @type {Object} */ context ) => ` AND ${ shownSql( context, 'p.actor' ) } AND ( p.boost_of = '' OR NOT EXISTS ( SELECT 1 FROM ap_posts original WHERE original.uri = p.boost_of AND NOT ( ${ shownSql( context, 'original.actor' ) } ) ) )`;

/** @returns {Promise<Response>} strana příspěvků podle podmínky (parametry od ?2) */
const timeline = async function ( /** @type {Object} */ { context, request, parameters }, /** @type {String} */ where, /** @type {Array} */ values = [] )
{

	/** @type {Object} */
	const page = pageClause( parameters, 'p.id', 2 + values.length, parameters.limit( 20, 40 ) );

	/** @type {Object[]} */
	const posts = await selectPosts( context, `WHERE ${ where }${ page.clause }`, [ ...values, ...page.values ] );

	if ( page.reverse ) {
		posts.reverse();
	}

	/** @type {Object} */
	const { statuses, missing } = await statusEntities( context, posts );

	if ( missing.length ) {
		context.background( resolveBoosts( context, missing ) );
	}

	/** @type {Set<String>} stejný příspěvek sdílený víc účty na jedné straně jen jednou (nejnovější) */
	const seen = new Set();

	return json( statuses.filter( ( status ) => {

		/** @type {String} */
		const id = status.reblog?.id ?? status.id;

		return !seen.has( id ) && seen.add( id );
	} ), 200, linkHeaders( request, context.config, posts ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Pomocné

/** @returns {Promise<Object>} účet z adresy – vyhodí 404 */
const accountParameter = async function ( /** @type {Object} */ { context, match } )
{

	/** @type {Number|null} */
	const id = recordId( match[ 1 ] );

	/** @type {Object} */
	const account = await findAccountById( context, id );

	if ( !account ) {

		/** @type {Object} vlastní účet se do D1 zapíše až při prvním použití */
		const own = await ownAccount( context );

		if ( own.id === id ) {
			return own;
		}
		throw new ApiError( 404, 'Record not found' );
	}
	return account;
};

/** @returns {Promise<Object>} příspěvek z adresy (u sdílení sdílený příspěvek) – vyhodí 404 */
const postParameter = async function ( /** @type {Object} */ { context, match }, /** @type {Boolean} */ proper = true )
{

	/** @type {Object|null} */
	const found = await findPostById( context, recordId( match[ 1 ] ) );

	/** @type {Object|null} */
	const post = proper && found?.boostOf ? await findPost( context, found.boostOf ) : found;

	if ( !post ) {
		throw new ApiError( 404, 'Record not found' );
	}
	return post;
};

/** @returns {Promise<Object>} příspěvek nebo sdílení jako Status – vyhodí 404 */
const statusById = async function ( /** @type {Object} */ context, /** @type {Number} */ id )
{

	/** @type {Object|null} */
	const post = await findPostById( context, id );

	/** @type {Object|undefined} */
	const status = post ? ( await statusEntities( context, [ post ] ) ).statuses[ 0 ] : undefined;

	if ( !status ) {
		throw new ApiError( 404, 'Record not found' );
	}
	return status;
};

/** @returns {Function} trasa: provede akci s příspěvkem a vrátí ho znovu načtený */
const postAction = ( /** @type {Function} */ action ) => async ( /** @type {Object} */ state ) => {

	/** @type {Object} */
	const post = await postParameter( state );

	/** @type {*} u sdílení číslo nového sdílení */
	const id = await action( state.context, post );

	return json( await statusById( state.context, typeof id === 'number' ? id : post.id ) );
};

/** @returns {Promise<Response>} účty jako Account */
const accountsResponse = async ( /** @type {Object} */ context, /** @type {Iterable<Object>} */ accounts ) => json( [ ...accounts ].map( ( account ) => accountEntity( context, account ) ) );

/** @returns {Promise<Response>} účty, které na vlastní příspěvek reagovaly (z oznámení) */
const reactionAccounts = async function ( /** @type {Object} */ state, /** @type {String} */ type )
{

	/** @type {Object} */
	const post = await postParameter( state );

	return accountsResponse( state.context, await selectAccounts( state.context, 'JOIN ap_notifications n ON n.actor = a.actor WHERE n.post = ?1 AND n.type = ?2 ORDER BY n.id DESC LIMIT 80', [ post.uri, type ] ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Účty

/** GET v1/accounts/:id/statuses */
const accountStatuses = async function ( /** @type {Object} */ state )
{
	const { context, parameters } = state;

	/** @type {Object} */
	const account = await accountParameter( state );

	if ( parameters.flag( 'pinned' ) ) {
		if ( account.actor !== context.config.actorId && account.featuredAt < context.now - OUTBOX_REFRESH_SECONDS ) {
			await fetchFeatured( context, account.fetchedAt > 0 ? account : await refreshAccount( context, account ) );
		}
		return json( ( await statusEntities( context, await selectPosts( context, `WHERE p.actor = ?2 AND p.pinned > 0 AND p.kind = 'post' AND p.visibility != '${ DIRECT }' ORDER BY p.pinned DESC LIMIT 20`, [ account.actor ] ) ) ).statuses );
	}
	if ( !parameters.has( 'max_id' ) ) { // první strana – doplnit, co v D1 chybí
		if ( account.actor === context.config.actorId ) {
			await loadOwnArticles( context );
		} else if ( account.outboxAt < context.now - OUTBOX_REFRESH_SECONDS ) {
			await backfill( context, account.fetchedAt > 0 ? account : await refreshAccount( context, account ) );
		}
	}

	/** @type {String} */
	const tag = parameters.get( 'tagged' );

	return timeline( state, `p.actor = ?2 AND p.visibility != '${ DIRECT }' AND p.kind ${ parameters.flag( 'exclude_reblogs' ) ? "= 'post'" : "IN ( 'post', 'boost' )" }`
		+ ( parameters.flag( 'exclude_replies' ) ? " AND ( p.in_reply_to = '' OR parent.actor = p.actor )" : '' )
		+ ( parameters.flag( 'only_media' ) ? " AND json_array_length( p.data, '$.attachments' ) > 0" : '' )
		+ ( tag !== '' ? " AND EXISTS ( SELECT 1 FROM json_each( p.data, '$.tags' ) WHERE value = ?3 COLLATE NOCASE )" : '' ), [ account.actor, ...tag !== '' ? [ tag ] : [] ] );
};

/** @returns {Promise<Object[]>} [2026-12-17] začátek seznamu sledujících nebo sledovaných cizího účtu (když ho jeho server zveřejňuje) */
const remoteFollows = async function ( /** @type {Object} */ context, /** @type {String|undefined} */ url )
{
	if ( !url ) {
		return [];
	}
	try {

		/** @type {Object} */
		const collection = await fetchRemote( context, url );

		/** @type {*} */
		const first = collection.first ?? collection;

		/** @type {Object} */
		const page = typeof first === 'string' ? originOf( first ) === originOf( url ) ? await fetchRemote( context, first ) : {} : first;

		/** @type {String[]} */
		const actors = [ page.orderedItems ?? page.items ?? [] ].flat().map( ( item ) => cleanUrl( idOf( item ) ) ).filter( Boolean ).slice( 0, REMOTE_FOLLOWS );

		/** @type {Map<String, Object>} */
		const known = await findAccounts( context, actors );

		await Promise.all( actors.filter( ( actor ) => !known.has( actor ) ).map( async ( actor ) => known.set( actor, await fetchAccount( context, actor ).catch( () => null ) ) ) );
		return actors.map( ( actor ) => known.get( actor ) ).filter( Boolean );
	} catch ( error ) {
		console.warn( `Seznam ${ url } nejde načíst: ${ error?.message ?? error }` );
		return [];
	}
};

/** GET v1/accounts/:id/followers a following – u účtu webu z D1, u cizích jen první strana z jejich serveru */
const accountFollows = ( /** @type {Boolean} */ followers ) => async ( /** @type {Object} */ state ) => {
	const { context, parameters } = state;

	/** @type {Object} */
	const account = await accountParameter( state );

	if ( account.actor !== context.config.actorId ) {
		return accountsResponse( context, parameters.has( 'max_id' ) ? [] : await remoteFollows( context, account.profile[ followers ? 'followers' : 'following' ] ) );
	}

	/** @type {Number} */
	const limit = parameters.limit( 40, 80 );

	if ( !followers ) {
		return accountsResponse( context, await selectAccounts( context, 'JOIN ap_following f ON f.actor = a.actor WHERE f.state = \'accepted\' ORDER BY f.created_at DESC LIMIT ?1', [ limit ] ) );
	}

	/** @type {Object} sledující ze schránky – jejich vizitky z profilů, které stáhla kvůli klíči */
	const { results } = await context.db.prepare( 'SELECT f.actor, f.handle, p.name, p.url, p.icon FROM ap_followers f LEFT JOIN ap_actors p ON p.id = f.actor ORDER BY f.created_at DESC LIMIT ?1' ).bind( limit ).all();

	if ( results.length ) {
		await storeAccountsStatement( context, await Promise.all( results.map( ( row ) => accountStub( row.actor, /^@([^@]+)@/.exec( row.handle )?.[ 1 ] ?? '', { name: row.name ?? '', url: row.url ?? '', avatar: row.icon ?? '' } ) ) ) ).run();
	}

	/** @type {Map<String, Object>} */
	const accounts = await findAccounts( context, results.map( ( row ) => row.actor ) );

	return accountsResponse( context, results.map( ( row ) => accounts.get( row.actor ) ).filter( Boolean ) );
};

/**
* Hledání účtu: @jméno@doména (i jméno@doména a adresa profilu), jinak mezi známými účty podle jména.
*
* @param {Boolean} remote smí se ptát jiného serveru
* @returns {Promise<Object[]>}
*/
const searchAccounts = async function ( /** @type {Object} */ context, /** @type {String} */ query, /** @type {Number} */ limit, remote )
{

	/** @type {RegExpExecArray|null} */
	const handle = /^@?([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)@([^\s@/]+\.[^\s@/.]+|localhost:\d+)$/u.exec( query );

	if ( handle ) {

		/** @type {Object|null} */
		const account = await resolveHandle( context, handle[ 1 ], handle[ 2 ], remote ).catch( ( error ) => {
			console.warn( `Účet ${ query }: ${ error?.message ?? error }` );
			return null;
		} );

		return account ? [ account ] : [];
	}

	/** @type {String} bez LIKE – D1 bere vzor nejvýš 50 bajtů */
	const text = query.replace( /^@/, '' ).toLowerCase();

	return text === '' ? [] : selectAccounts( context, "WHERE instr( lower( a.username ), ?1 ) > 0 OR instr( lower( a.profile ->> 'name' ), ?1 ) > 0 ORDER BY EXISTS ( SELECT 1 FROM ap_following f WHERE f.actor = a.actor ) DESC, a.fetched_at DESC LIMIT ?2", [ text, limit ] );
};

/** @returns {Promise<Object[]>} [2026-12-17] příspěvky uložené v D1, ve kterých jsou všechna hledaná slova (od nejnovějšího) */
const searchPosts = async function ( /** @type {Object} */ context, /** @type {String} */ query, /** @type {Parameters} */ parameters )
{

	/** @type {String[]} */
	const words = query.toLowerCase().replace( /["„“]/g, ' ' ).split( /\s+/u ).filter( Boolean ).slice( 0, 8 );

	/** @type {String[]} nejdelší úsek slova bez diakritiky – lower() v SQLite mění jen ASCII, celá slova se porovnají až tady */
	const pieces = words.map( ( word ) => ( word.match( /[a-z0-9]+/g ) ?? [] ).sort( ( a, b ) => b.length - a.length )[ 0 ] ).filter( Boolean );

	if ( !words.length ) {
		return [];
	}

	/** @type {Object} */
	const { results } = await context.db.prepare(
		"SELECT p.id, p.data FROM ap_posts p WHERE p.kind = 'post' AND NOT EXISTS ( SELECT 1 FROM json_each( ?1 ) piece WHERE instr( lower( p.data ), piece.value ) = 0 ) AND ( ?2 = 0 OR p.actor = ( SELECT actor FROM ap_accounts WHERE id = ?2 ) ) "
		+ `AND ${ shownSql( context, 'p.actor' ) } ORDER BY p.id DESC LIMIT ${ SEARCH_CANDIDATES }`
	).bind( JSON.stringify( pieces ), parameters.id( 'account_id' ) ?? 0 ).all();

	/** @type {Number} */
	const offset = parameters.id( 'offset' ) ?? 0;

	/** @type {Number[]} */
	const ids = results.filter( ( row ) => {

		/** @type {String} */
		const text = textOf( JSON.parse( row.data ) ).toLowerCase();

		return words.every( ( word ) => text.includes( word ) );
	} ).map( ( row ) => Number( row.id ) ).slice( offset, offset + parameters.limit( 20, 40 ) );

	return ids.length ? selectPosts( context, 'WHERE p.id IN ( SELECT value FROM json_each( ?2 ) ) ORDER BY p.id DESC', [ JSON.stringify( ids ) ] ) : [];
};

/** @returns {Object} Tag – sledovat štítky web neumí */
const tagEntity = ( /** @type {Object} */ context, /** @type {String} */ name ) => ( { name, url: `${ context.config.origin }/#${ encodeURIComponent( name ) }`, history: [], following: false } );

/** GET v2/search */
const search = async function ( /** @type {Object} */ { context, parameters } )
{

	/** @type {String} */
	const query = parameters.get( 'q' ).trim().slice( 0, 500 );

	/** @type {String} */
	const type = parameters.get( 'type' );

	/** @type {Object} */
	const result = { accounts: [], statuses: [], hashtags: [] };

	/** @type {String} */
	const url = cleanUrl( query );

	if ( url !== '' ) { // adresa příspěvku nebo profilu (i stránky – servery na ní vrací JSON)

		/** @type {Object|null} */
		let post = await findPost( context, url );

		/** @type {Object|null} */
		let account = post ? null : await findAccount( context, url );

		if ( !post && !account && originOf( url ) !== context.config.origin ) {
			try {

				/** @type {Object} */
				const document = await fetchRemote( context, url );

				account = await fetchAccount( context, cleanUrl( idOf( document ) ), { document } );

				/** @type {Object|null} */
				const note = account ? null : await noteOf( context, typesOf( document ).includes( 'Create' ) ? document.object : document );

				if ( note ) {
					await storePosts( context, [ note ] );
					await fetchProfiles( context, [ note.actor ] );
					post = await findPost( context, note.uri );
				}
			} catch ( error ) {
				console.warn( `Adresu ${ url } nejde načíst: ${ error?.message ?? error }` );
			}
		}
		result.accounts = account && type !== 'statuses' && type !== 'hashtags' ? [ accountEntity( context, account ) ] : [];
		result.statuses = post && type !== 'accounts' && type !== 'hashtags' ? ( await statusEntities( context, [ post ] ) ).statuses : [];
		return json( result );
	}
	if ( query !== '' && ( type === '' || type === 'accounts' ) && !parameters.id( 'offset' ) ) {
		result.accounts = ( await searchAccounts( context, query, parameters.limit( 20, 40 ), true ) ).map( ( account ) => accountEntity( context, account ) );
	}
	if ( type === 'statuses' || ( type === '' && !parameters.id( 'offset' ) && !/^[#@]/.test( query ) ) ) {
		result.statuses = ( await statusEntities( context, await searchPosts( context, query, parameters ) ) ).statuses;
	}
	if ( type === '' || type === 'hashtags' ) {

		/** @type {String} */
		const tag = query.replace( /^#/, '' );

		result.hashtags = /^[\p{L}\p{N}_]+$/u.test( tag ) && ( query.startsWith( '#' ) || type === 'hashtags' ) ? [ tagEntity( context, tag ) ] : [];
	}
	return json( result );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Příspěvky

/** @returns {Object} [2026-12-17] společné údaje nového a upraveného příspěvku: { text, mediaIds, poll, spoiler, sensitive, language } – vyhodí ApiError */
const statusFields = function ( /** @type {Parameters} */ parameters )
{

	/** @type {String} */
	const language = parameters.get( 'language' ).toLowerCase();

	/** @type {Object} */
	const fields = {
		text: parameters.get( 'status' ).replaceAll( '\0', '' ),
		mediaIds: parameters.all( 'media_ids' ).filter( Boolean ),
		poll: pollOfParameters( parameters ),
		spoiler: parameters.get( 'spoiler_text' ).trim(),
		sensitive: parameters.flag( 'sensitive' ),
		language: /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/.test( language ) ? language : '',
		quotePolicy: parameters.get( 'quote_approval_policy' ), // [2026-12-17]
	};

	policyOf( fields.quotePolicy, VISIBILITY.PUBLIC ); // neznámé hodnotě vyhodí chybu

	if ( fields.mediaIds.length && fields.poll ) {
		throw new ApiError( 422, 'Anketa nemůže mít přílohy.' );
	}
	return fields;
};

/** POST v1/statuses */
const createStatus = async function ( /** @type {Object} */ { context, request, parameters } )
{

	/** @type {String} */
	const idempotency = request.headers.get( 'Idempotency-Key' ) ?? '';

	/** @type {String} */
	const key = idempotency !== '' ? 'idempotency:' + await hashOf( idempotency ) : '';

	/** @type {Object|null} stejný požadavek podruhé (aplikace nedostala odpověď) */
	const sent = key !== '' ? await context.db.prepare( 'SELECT value FROM ap_state WHERE key = ?1' ).bind( key ).first() : null;

	if ( sent ) {
		return sent.value.startsWith( 'scheduled:' )
			? handleScheduledItem( { context, request: { method: 'GET' }, parameters, match: [ '', sent.value.slice( 10 ) ] } )
			: json( await statusById( context, recordId( sent.value ) ) );
	}

	/** @type {Object} */
	const fields = statusFields( parameters );

	/** @type {String} */
	const parentId = parameters.get( 'in_reply_to_id' );

	/** @type {String} */
	const visibility = parameters.get( 'visibility' ) || ( parentId !== '' ? ( await postParameter( { context, match: [ '', parentId ] } ) ).visibility : VISIBILITY.PUBLIC );

	if ( ![ ...Object.values( VISIBILITY ), DIRECT ].includes( visibility ) ) {
		throw new ApiError( 422, 'Neznámá viditelnost příspěvku.' );
	}

	/** @type {String} [2026-12-17] */
	const quotedId = parameters.get( 'quoted_status_id' );

	/** @type {String} */
	const scheduledAt = parameters.get( 'scheduled_at' );

	/** @type {Object|null} ScheduledStatus */
	const scheduled = scheduledAt !== '' ? await schedule( context, { ...fields, parentId, quotedId, visibility }, scheduledTime( context, scheduledAt ) ) : null;

	/** @type {Number|null} */
	const id = scheduled ? null : await publish( context, { ...fields, parentId, quotedId, visibility } );

	if ( key !== '' ) {
		await context.db.prepare( 'INSERT OR REPLACE INTO ap_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( key, scheduled ? 'scheduled:' + scheduled.id : String( id ), context.now ).run();
	}
	return json( scheduled ?? await statusById( context, id ) );
};

/** PUT v1/statuses/:id – [2026-12-17] celý příspěvek znovu: co v požadavku není (přílohy, anketa, varování), z příspěvku zmizí */
const updateStatus = async function ( /** @type {Object} */ state )
{
	const { context, parameters } = state;

	/** @type {Object} */
	const post = await postParameter( state );

	const { mediaIds, poll, ...fields } = statusFields( parameters );

	await editNote( context, post, {
		...fields,
		language: fields.language || post.data.language,
		media: await mediaForPost( context, mediaIds, post.uri, parameters.records( 'media_attributes' ) ),
		poll: pollFrom( poll, context.now ),
	} );
	return json( await statusById( context, post.id ) );
};

/** [2026-12-17] PUT v1/statuses/:id/interaction_policy – kdo smí příspěvek citovat */
const updateQuotePolicy = async function ( /** @type {Object} */ state )
{
	const { context, parameters } = state;

	/** @type {Object} */
	const post = await postParameter( state );

	await changeQuotePolicy( context, post, parameters.get( 'quote_approval_policy' ) || POLICIES.NOBODY );
	return json( await statusById( context, post.id ) );
};

/** [2026-12-17] POST v1/statuses/:id/quotes/:quoting_status_id/revoke – odpověď je příspěvek, který už necituje */
const revokeStatusQuote = async function ( /** @type {Object} */ state )
{
	const { context, match } = state;

	/** @type {Object|null} */
	const quoting = await findPostById( context, recordId( match[ 2 ] ) );

	await revokeQuote( context, await postParameter( state ), quoting );
	return json( await statusById( context, quoting.id ) );
};

/**
* [2026-12-17] GET v1/statuses/:id – u cizího příspěvku uloženého dřív, než web rozuměl citacím, se neví, kdo ho smí citovat;
* při otevření se proto jednou načte znovu.
*/
const showStatus = async function ( /** @type {Object} */ { context, match } )
{

	/** @type {Object|null} */
	const post = await findPostById( context, recordId( match[ 1 ] ) );

	if ( post && post.boostOf === '' && post.actor !== context.config.actorId && post.data.quoting === undefined ) {

		/** @type {Object|null} */
		const note = await fetchRemote( context, post.uri ).then( ( document ) => noteOf( context, document, { actor: post.actor } ) ).catch( () => null );

		if ( note?.uri === post.uri ) {
			await storePosts( context, [ note ] );
		}
	}
	return json( await statusById( context, recordId( match[ 1 ] ) ) );
};

/** GET v1/statuses/:id/history */
const statusHistory = async function ( /** @type {Object} */ state )
{
	const { context } = state;

	/** @type {Object} */
	const post = await postParameter( state );

	return json( await historyEntities( context, post, ( await context.db.prepare( 'SELECT data, created_at FROM ap_edits WHERE post = ?1 ORDER BY id LIMIT 100' ).bind( post.uri ).all() ).results ) );
};

/** DELETE v1/statuses/:id – odpověď nese text, aby ho šlo napsat znovu; přílohy zůstanou ještě den (delete_media=true je smaže hned) */
const deleteStatus = async function ( /** @type {Object} */ state )
{

	/** @type {Object} */
	const post = await postParameter( state, false );

	/** @type {Object} */
	const status = await statusById( state.context, post.id );

	if ( post.boostOf !== '' && post.actor === state.context.config.actorId ) {
		await unboost( state.context, await findPost( state.context, post.boostOf ) );
	} else {
		await deleteNote( state.context, post );
		if ( state.parameters.flag( 'delete_media' ) ) {
			await removeUnusedMedia( state.context, ( post.data.attachments ?? [] ).map( ( attachment ) => attachment.id ).filter( Boolean ) );
		}
	}
	return json( { ...status, text: post.data.text ?? '' } );
};

/** Stáhne odpovědi na cizí příspěvek z kolekce replies jeho serveru (první dvě strany, nejvýš 8 nových) */
const fetchReplies = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	await context.db.prepare( 'UPDATE ap_posts SET replies_at = ?2 WHERE uri = ?1' ).bind( post.uri, context.now ).run();
	try {

		/** @type {Object} */
		let page = await fetchRemote( context, post.data.replies );

		/** @type {String[]} */
		const uris = [];

		for ( let step = 0; step < 3 && page; step++ ) {
			uris.push( ...[ page.items ?? page.orderedItems ?? [] ].flat().map( ( item ) => cleanUrl( idOf( item ), true ) ).filter( Boolean ) );

			/** @type {*} */
			const next = page.first ?? page.next;

			page = next && typeof next === 'object' ? next : originOf( next ) === originOf( post.uri ) ? await fetchRemote( context, next ) : null;
		}
		await fetchPosts( context, uris.slice( 0, 40 ), 8 );
	} catch ( error ) {
		console.warn( `Odpovědi na ${ post.uri } nejde načíst: ${ error?.message ?? error }` );
	}
};

/** GET v1/statuses/:id/context */
const statusContext = async function ( /** @type {Object} */ state )
{
	const { context } = state;

	/** @type {Object} */
	const post = await postParameter( state );

	if ( post.data.replies && post.repliesAt < context.now - REPLIES_REFRESH_SECONDS ) {
		await fetchReplies( context, post );
	}

	/** @type {Object[]} */
	let ancestors = [];

	for ( let step = 0; step < 5; step++ ) { // předci z D1, chybějící nejstarší se stáhne a hledá se dál
		ancestors = await selectPosts( context, "WHERE p.kind = 'post' AND p.uri IN ( WITH RECURSIVE up ( uri, depth ) AS ( SELECT ?2, 1 UNION ALL SELECT u.in_reply_to, up.depth + 1 FROM up JOIN ap_posts u ON u.uri = up.uri WHERE u.in_reply_to != '' AND up.depth < 60 ) SELECT uri FROM up ) ORDER BY p.id", [ post.inReplyTo ] );

		/** @type {Set<String>} */
		const known = new Set( ancestors.map( ( item ) => item.uri ) );

		/** @type {String|undefined} */
		const missing = [ post, ...ancestors ].map( ( item ) => item.inReplyTo ).find( ( uri ) => uri !== '' && !known.has( uri ) );

		if ( missing === undefined || !( await fetchPosts( context, [ missing ], 1 ) ).has( missing ) ) {
			break;
		}
	}

	/** @type {Object[]} */
	const descendants = await selectPosts( context, "WHERE p.kind = 'post' AND p.uri IN ( WITH RECURSIVE down ( uri, depth ) AS ( SELECT ?2, 0 UNION ALL SELECT d.uri, down.depth + 1 FROM down JOIN ap_posts d ON d.in_reply_to = down.uri AND d.in_reply_to != '' AND d.kind = 'post' WHERE down.depth < 30 LIMIT 500 ) SELECT uri FROM down WHERE depth > 0 ) AND " + shownSql( context, 'p.actor' ) + ' ORDER BY p.id LIMIT 200', [ post.uri ] );

	/** @type {Map<String, Object>} */
	const statuses = new Map( ( await statusEntities( context, [ ...ancestors, ...descendants ] ) ).statuses.map( ( status ) => [ status.uri, status ] ) );

	/** @returns {Object[]} */
	const pick = ( /** @type {Object[]} */ posts ) => posts.filter( ( item ) => item.uri !== post.uri ).map( ( item ) => statuses.get( item.uri ) ).filter( Boolean );

	return json( { ancestors: pick( ancestors ), descendants: pick( descendants ) } );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení a drobnosti

/** GET v1/notifications a [2026-12-17] v2/notifications (seskupená – skupina, která je na víc stranách, má na každé stejný klíč) */
const notifications = ( /** @type {Boolean} */ grouped ) => async ( /** @type {Object} */ { context, request, parameters } ) => {
	if ( !parameters.has( 'max_id' ) ) {
		context.background( tick( context ) ); // naplánované příspěvky a konce anket
	}

	/** @type {Number|null} */
	const accountId = parameters.id( 'account_id' );

	/** @type {String} druhy, které aplikace chce a nechce */
	const types = JSON.stringify( parameters.all( 'types' ) );

	/** @type {Object} */
	const page = pageClause( parameters, 'n.id', 4, parameters.limit( 40, 80 ) );

	/** @type {Object[]} */
	const { results } = await context.db.prepare(
		`SELECT n.* FROM ap_notifications n WHERE ${ visibleNotificationSql( context ) } ` + "AND ( ?1 = '[]' OR n.type IN ( SELECT value FROM json_each( ?1 ) ) ) AND n.type NOT IN ( SELECT value FROM json_each( ?2 ) ) "
		+ 'AND ( ?3 = 0 OR n.actor = ( SELECT actor FROM ap_accounts WHERE id = ?3 ) )' + page.clause
	).bind( types, JSON.stringify( parameters.all( 'exclude_types' ) ), accountId ?? 0, ...page.values ).all();

	if ( page.reverse ) {
		results.reverse();
	}
	return json( grouped ? await groupedNotificationsEntity( context, results, parameters.has( 'grouped_types' ) ? parameters.all( 'grouped_types' ) : null ) : await notificationEntities( context, results ), 200, linkHeaders( request, context.config, results ) );
};

/** @returns {Promise<Object[]>} [2026-12-17] oznámení skupiny podle klíče z groupKeyOf(), od nejnovějšího – vyhodí 404 */
const groupRows = async function ( /** @type {Object} */ { context, match } )
{

	/** @type {RegExpExecArray|null} */
	const single = /^ungrouped-(\d{1,16})$/.exec( match[ 1 ] );

	/** @type {RegExpExecArray|null} */
	const group = /^([a-z_]{1,40})-(\d{1,16})-(\d{1,8})$/.exec( match[ 1 ] );

	/** @type {Object[]} */
	const rows = single ? ( await context.db.prepare( 'SELECT * FROM ap_notifications WHERE id = ?1 AND dismissed = 0' ).bind( Number( single[ 1 ] ) ).all() ).results
		: group ? ( await context.db.prepare( `SELECT n.* FROM ap_notifications n WHERE ${ visibleNotificationSql( context ) } AND n.type = ?1 AND n.post = COALESCE( ( SELECT uri FROM ap_posts WHERE id = ?2 ), '' ) AND n.created_at / ${ GROUP_SECONDS } = ?3 ORDER BY n.id DESC LIMIT 80` ).bind( group[ 1 ], Number( group[ 2 ] ), Number( group[ 3 ] ) ).all() ).results
			: [];

	if ( !rows.length ) {
		throw new ApiError( 404, 'Record not found' );
	}
	return rows;
};

/** [2026-12-17] GET v2/notifications/:group_key(/accounts) a POST v2/notifications/:group_key/dismiss */
const notificationGroup = async function ( /** @type {Object} */ state )
{
	const { context, match } = state;

	/** @type {Object[]} */
	const rows = await groupRows( state );

	if ( match[ 2 ] === 'dismiss' ) {
		await context.db.prepare( 'UPDATE ap_notifications SET dismissed = 1 WHERE id IN ( SELECT value FROM json_each( ?1 ) )' ).bind( JSON.stringify( rows.map( ( row ) => Number( row.id ) ) ) ).run();
		return json( {} );
	}

	/** @type {Object} */
	const result = await groupedNotificationsEntity( context, rows );

	return json( match[ 2 ] === 'accounts' ? result.accounts : result );
};

/** @returns {String} [2026-12-17] SQL: kolik nepřečtených oznámení (counted = co se počítá) */
const unreadSql = ( /** @type {Object} */ context, /** @type {String} */ counted ) => `SELECT COUNT( ${ counted } ) AS total FROM ap_notifications n WHERE ${ visibleNotificationSql( context ) } `
	+ "AND n.id > COALESCE( ( SELECT CAST( value ->> 'last_read_id' AS INTEGER ) FROM ap_state WHERE key = 'marker:notifications' ), 0 )";

/** @returns {Promise<Object>} uložené pozice čtení (Marker) */
const markersOf = async function ( /** @type {Object} */ context, /** @type {String[]} */ names )
{

	/** @type {Object} */
	const { results } = await context.db.prepare( "SELECT key, value FROM ap_state WHERE key IN ( 'marker:home', 'marker:notifications' )" ).all();

	return Object.fromEntries( results.map( ( row ) => [ row.key.slice( 7 ), JSON.parse( row.value ) ] ).filter( ( [ name ] ) => names.includes( name ) ) );
};

/** POST v1/markers */
const saveMarkers = async function ( /** @type {Object} */ { context, parameters } )
{

	/** @type {Object} */
	const current = await markersOf( context, [ 'home', 'notifications' ] );

	/** @type {String[]} */
	const names = [ 'home', 'notifications' ].filter( ( name ) => parameters.id( `${ name }[last_read_id]` ) !== null );

	if ( names.length ) {
		await context.db.batch( names.map( ( name ) => {
			current[ name ] = { last_read_id: parameters.get( `${ name }[last_read_id]` ), version: ( current[ name ]?.version ?? 0 ) + 1, updated_at: new Date( context.now * 1000 ).toISOString() };
			return context.db.prepare( 'INSERT OR REPLACE INTO ap_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( 'marker:' + name, JSON.stringify( current[ name ] ), context.now );
		} ) );
	}
	return json( Object.fromEntries( names.map( ( name ) => [ name, current[ name ] ] ) ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-17] Vztahy k účtům, konverzace, ankety, štítky

/** @type {Object<String, Function>} POST v1/accounts/:id/<akce> */
const ACCOUNT_ACTIONS = {
	follow: ( context, account, parameters ) => follow( context, account, { boosts: parameters.has( 'reblogs' ) ? parameters.flag( 'reblogs' ) : null, notify: parameters.has( 'notify' ) ? parameters.flag( 'notify' ) : null } ),
	unfollow,
	remove_from_followers: removeFollower,
	block,
	unblock,
	mute: ( context, account, parameters ) => mute( context, account, { notifications: parameters.flag( 'notifications', true ), duration: parameters.id( 'duration' ) ?? 0 } ),
	unmute,
	note: ( context, account, parameters ) => setNote( context, account, parameters.get( 'comment' ) ),
};

/** Akce s účtem – odpověď je nový vztah k němu (Relationship) */
const accountAction = async function ( /** @type {Object} */ state )
{

	/** @type {Object} */
	const account = await accountParameter( state );

	await ACCOUNT_ACTIONS[ state.match[ 2 ] ]( state.context, account, state.parameters );
	return json( ( await relationshipEntities( state.context, [ account ] ) )[ 0 ] );
};

/** @returns {Promise<Object[]>} Conversation */
const conversationEntities = async function ( /** @type {Object} */ context, /** @type {Object[]} */ conversations )
{

	/** @type {Object[]} */
	const posts = conversations.length ? await selectPosts( context, 'WHERE p.id IN ( SELECT value FROM json_each( ?2 ) )', [ JSON.stringify( conversations.map( ( conversation ) => conversation.last ) ) ] ) : [];

	/** @type {Map<String, Object>} */
	const statuses = new Map( ( await statusEntities( context, posts ) ).statuses.map( ( status ) => [ status.id, status ] ) );

	/** @type {Map<String, Object>} */
	const accounts = await findAccounts( context, conversations.flatMap( ( conversation ) => [ ...conversation.actors ] ) );

	/** @type {Object} u zprávy bez příjemce – s prázdným seznamem účtů by aplikace neuměly pracovat */
	const own = await ownAccount( context );

	return conversations.map( ( conversation ) => {

		/** @type {Object[]} */
		const others = [ ...conversation.actors ].map( ( actor ) => accounts.get( actor ) ).filter( Boolean );

		return { id: String( conversation.id ), unread: conversation.unread, accounts: ( others.length ? others : [ own ] ).map( ( account ) => accountEntity( context, account ) ), last_status: statuses.get( String( conversation.last ) ) ?? null };
	} );
};

/** GET v1/conversations – stránkuje se podle čísla poslední zprávy */
const listConversations = async function ( /** @type {Object} */ { context, request, parameters } )
{

	/** @type {Number|null} */
	const max = parameters.id( 'max_id' );

	/** @type {Number|null} */
	const min = parameters.id( 'min_id' );

	/** @type {Number} */
	const since = min ?? parameters.id( 'since_id' ) ?? 0;

	/** @type {Object[]} */
	const all = ( await conversationsOf( context ) ).filter( ( conversation ) => ( max === null || conversation.last < max ) && conversation.last > since );

	/** @type {Number} */
	const limit = parameters.limit( 20, 40 );

	/** @type {Object[]} */
	const page = min !== null ? all.slice( -limit ) : all.slice( 0, limit );

	return json( await conversationEntities( context, page ), 200, linkHeaders( request, context.config, page.map( ( conversation ) => ( { id: conversation.last } ) ) ) );
};

/** POST v1/conversations/:id/read, DELETE v1/conversations/:id (zprávy zůstanou, jen se neukazují mezi konverzacemi) */
const changeConversation = async function ( /** @type {Object} */ { context, request, match } )
{

	/** @type {Object|undefined} */
	const conversation = ( await conversationsOf( context ) ).find( ( item ) => item.id === recordId( match[ 1 ] ) );

	if ( !conversation ) {
		throw new ApiError( 404, 'Record not found' );
	}
	await markConversation( context, conversation, request.method === 'DELETE' );
	return json( request.method === 'DELETE' ? {} : ( await conversationEntities( context, [ { ...conversation, unread: false } ] ) )[ 0 ] );
};

/** GET v1/polls/:id, POST v1/polls/:id/votes – anketa má číslo svého příspěvku */
const pollResponse = async function ( /** @type {Object} */ state )
{
	const { context, request, parameters } = state;

	/** @type {Object} */
	const post = await postParameter( state );

	if ( request.method === 'POST' ) {
		await vote( context, post, parameters.all( 'choices' ).map( ( choice ) => recordId( choice ) ?? -1 ) );
	} else if ( post.data.poll ) {
		await refreshPoll( context, post );
	}

	const { poll } = await statusById( context, post.id );

	if ( !poll ) {
		throw new ApiError( 404, 'Record not found' );
	}
	return json( poll );
};

/** GET v1/timelines/tag/:štítek – i s dalšími štítky any[], all[] a none[] */
const tagTimeline = ( /** @type {Object} */ state ) => timeline(
	state,
	"p.kind = 'post' AND p.visibility = 'public' AND EXISTS ( SELECT 1 FROM json_each( p.data, '$.tags' ) tag JOIN json_each( ?2 ) wanted ON tag.value = wanted.value COLLATE NOCASE ) "
		+ "AND NOT EXISTS ( SELECT 1 FROM json_each( ?3 ) wanted WHERE NOT EXISTS ( SELECT 1 FROM json_each( p.data, '$.tags' ) tag WHERE tag.value = wanted.value COLLATE NOCASE ) ) "
		+ "AND NOT EXISTS ( SELECT 1 FROM json_each( p.data, '$.tags' ) tag JOIN json_each( ?4 ) wanted ON tag.value = wanted.value COLLATE NOCASE )" + shownPostSql( state.context ),
	[ [ state.match[ 1 ], ...state.parameters.all( 'any' ) ], state.parameters.all( 'all' ), state.parameters.all( 'none' ) ].map( ( tags ) => JSON.stringify( tags.slice( 0, 10 ) ) )
);

// -----------------------------------------------------------------------------------------------------------------------------
// Trasy

/**
* @type {Array[]} [ metody oddělené mezerou, cesta za /api/, oprávnění tokenu ('' = bez přihlášení), obsluha( { context, request,
* parameters, match, token } ), true = tělo požadavku si přečte obsluha sama (soubor) ]
*/
const ROUTES = [
	[ 'GET', /^v1\/instance$/, '', async ( { context } ) => json( await instanceV1Entity( context, API_VERSION, MAX_CHARACTERS ), 200, { 'Cache-Control': 'public, max-age=300' } ) ],
	[ 'GET', /^v2\/instance$/, '', async ( { context } ) => json( await instanceV2Entity( context, API_VERSION, MAX_CHARACTERS ), 200, { 'Cache-Control': 'public, max-age=300' } ) ],
	[ 'GET', /^v1\/blank\.png$/, '', () => new Response( Uint8Array.from( atob( BLANK_PNG ), ( character ) => character.charCodeAt( 0 ) ), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable', ...CORS_HEADERS } } ) ],
	[ 'POST', /^v1\/apps$/, '', ( { context, parameters } ) => handleAppsRequest( context, parameters ) ],
	[ 'GET', /^v1\/apps\/verify_credentials$/, 'read', async ( { context, token } ) => json( { name: token.clientName, website: /^https?:/.test( token.clientId ) ? token.clientId : null, scopes: token.scope.split( ' ' ), vapid_key: await vapidPublicKey( context ) } ) ],

	[ 'GET', /^v1\/accounts\/verify_credentials$/, 'read:accounts', async ( { context } ) => json( await credentialEntity( context ) ) ],
	[ 'GET', /^v1\/accounts\/lookup$/, 'read:accounts', async ( { context, parameters } ) => {
		const [ username, domain = '' ] = parameters.get( 'acct' ).replace( /^@/, '' ).split( '@' );

		/** @type {Object|null} */
		const account = username !== '' ? await resolveHandle( context, username, domain ).catch( () => null ) : null;

		if ( !account ) {
			throw new ApiError( 404, 'Record not found' );
		}
		return json( accountEntity( context, account ) );
	} ],
	[ 'GET', /^v1\/accounts\/search$/, 'read:accounts', async ( { context, parameters } ) => accountsResponse( context, await searchAccounts( context, parameters.get( 'q' ).trim().slice( 0, 200 ), parameters.limit( 40, 80 ), parameters.flag( 'resolve' ) ) ) ],
	[ 'GET', /^v1\/accounts\/relationships$/, 'read:follows', async ( { context, parameters } ) => json( await relationshipEntities( context, await selectAccounts( context, 'WHERE a.id IN ( SELECT value FROM json_each( ?1 ) )', [ JSON.stringify( parameters.all( 'id' ).map( recordId ).filter( Boolean ).slice( 0, 80 ) ) ] ) ) ) ],
	[ 'GET', /^v1\/accounts\/familiar_followers$/, 'read:follows', ( { parameters } ) => json( parameters.all( 'id' ).slice( 0, 80 ).map( ( id ) => ( { id, accounts: [] } ) ) ) ],
	[ 'GET', /^v1\/accounts\/(\d+)$/, 'read:accounts', async ( state ) => json( await profileEntity( state.context, await refreshAccount( state.context, await accountParameter( state ) ) ) ) ],
	[ 'GET', /^v1\/accounts\/(\d+)\/statuses$/, 'read:statuses', accountStatuses ],
	[ 'GET', /^v1\/accounts\/(\d+)\/followers$/, 'read:accounts', accountFollows( true ) ],
	[ 'GET', /^v1\/accounts\/(\d+)\/following$/, 'read:accounts', accountFollows( false ) ],
	[ 'GET', /^v1\/accounts\/(\d+)\/lists$/, 'read:lists', async ( state ) => listLists( state.context, ( await accountParameter( state ) ).actor ) ],
	[ 'POST', /^v1\/accounts\/(\d+)\/(follow|unfollow|remove_from_followers)$/, 'write:follows', accountAction ],
	[ 'POST', /^v1\/accounts\/(\d+)\/(block|unblock)$/, 'write:blocks', accountAction ],
	[ 'POST', /^v1\/accounts\/(\d+)\/(mute|unmute)$/, 'write:mutes', accountAction ],
	[ 'POST', /^v1\/accounts\/(\d+)\/(note)$/, 'write:accounts', accountAction ],
	[ 'GET', /^v1\/blocks$/, 'read:blocks', listBlocks ],
	[ 'GET', /^v1\/mutes$/, 'read:mutes', listMutes ],
	[ 'GET', /^v1\/domain_blocks$/, 'read:blocks', handleDomainBlocks ],
	[ 'POST DELETE', /^v1\/domain_blocks$/, 'write:blocks', handleDomainBlocks ],
	[ 'POST', /^v1\/reports$/, 'write:reports', report ],

	[ 'GET', /^v1\/timelines\/home$/, 'read:statuses', async ( state ) => {
		if ( !state.parameters.has( 'max_id' ) ) {
			await loadOwnArticles( state.context );
			state.context.background( tick( state.context ).then( () => deliver( state.context, null, 3 ) ) ); // co je naplánované a co zbylo ve frontě z předchozích akcí
		}
		return timeline( state, `p.home = 1 AND ${ NOT_EXCLUSIVE_SQL }` + shownPostSql( state.context ) );
	} ],
	[ 'GET', /^v1\/timelines\/public$/, 'read:statuses', ( state ) => timeline( state, "p.kind = 'post' AND p.visibility = 'public' AND p.in_reply_to = ''"
		+ ( state.parameters.flag( 'local' ) ? ' AND p.actor = ?1' : '' ) + ( state.parameters.flag( 'remote' ) ? ' AND p.actor != ?1' : '' )
		+ ( state.parameters.flag( 'only_media' ) ? " AND json_array_length( p.data, '$.attachments' ) > 0" : '' ) + shownPostSql( state.context ) ) ],
	[ 'GET', /^v1\/timelines\/tag\/([^/]+)$/, 'read:statuses', tagTimeline ],
	[ 'GET', /^v1\/timelines\/list\/(\d+)$/, 'read:lists', async ( state ) => {

		/** @type {Object} */
		const list = await findList( state.context, state.match[ 1 ] );

		return timeline( state, listTimelineSql( list ) + shownPostSql( state.context ), [ list.id ] );
	} ],
	[ 'GET', /^v1\/timelines\/direct$/, 'read:statuses', ( state ) => timeline( state, `p.kind = 'post' AND p.visibility = '${ DIRECT }'` + shownPostSql( state.context ) ) ],
	[ 'GET', /^v1\/tags\/([^/]+)$/, 'read:follows', ( { context, match } ) => json( tagEntity( context, match[ 1 ] ) ) ],
	[ 'GET', /^v1\/favourites$/, 'read:favourites', ( state ) => timeline( state, "p.kind = 'post' AND p.liked != ''" ) ],
	[ 'GET', /^v1\/bookmarks$/, 'read:bookmarks', ( state ) => timeline( state, "p.kind = 'post' AND p.bookmarked = 1" ) ],

	[ 'POST', /^v1\/statuses$/, 'write:statuses', createStatus ],
	[ 'GET', /^v1\/statuses$/, 'read:statuses', async ( { context, parameters } ) => json( ( await statusEntities( context, await selectPosts( context, "WHERE p.kind != 'deleted' AND p.id IN ( SELECT value FROM json_each( ?2 ) )", [ JSON.stringify( parameters.all( 'id' ).map( recordId ).filter( Boolean ).slice( 0, 20 ) ) ] ) ) ).statuses ) ],
	[ 'GET', /^v1\/statuses\/(\d+)$/, 'read:statuses', showStatus ],
	[ 'PUT', /^v1\/statuses\/(\d+)$/, 'write:statuses', updateStatus ],
	[ 'DELETE', /^v1\/statuses\/(\d+)$/, 'write:statuses', deleteStatus ],
	[ 'GET', /^v1\/statuses\/(\d+)\/history$/, 'read:statuses', statusHistory ],
	[ 'GET', /^v1\/statuses\/(\d+)\/context$/, 'read:statuses', statusContext ],
	[ 'GET', /^v1\/statuses\/(\d+)\/source$/, 'read:statuses', async ( state ) => json( sourceEntity( await postParameter( state ) ) ) ],
	[ 'GET', /^v1\/statuses\/(\d+)\/quotes$/, 'read:statuses', async ( state ) => timeline( state, "p.kind = 'post' AND p.quote_of = ?2 AND p.quote_of != '' AND p.quote_state = 'accepted'" + shownPostSql( state.context ), [ ( await postParameter( state ) ).uri ] ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/quotes\/(\d+)\/revoke$/, 'write:statuses', revokeStatusQuote ],
	[ 'PUT', /^v1\/statuses\/(\d+)\/interaction_policy$/, 'write:statuses', updateQuotePolicy ],
	[ 'GET', /^v1\/statuses\/(\d+)\/favourited_by$/, 'read:accounts', ( state ) => reactionAccounts( state, 'favourite' ) ],
	[ 'GET', /^v1\/statuses\/(\d+)\/reblogged_by$/, 'read:accounts', ( state ) => reactionAccounts( state, 'reblog' ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/favourite$/, 'write:favourites', postAction( like ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unfavourite$/, 'write:favourites', postAction( unlike ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/reblog$/, 'write:statuses', postAction( boost ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unreblog$/, 'write:statuses', postAction( unboost ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/bookmark$/, 'write:bookmarks', postAction( async ( context, post ) => void await bookmark( context, post, true ) ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unbookmark$/, 'write:bookmarks', postAction( async ( context, post ) => void await bookmark( context, post, false ) ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/pin$/, 'write:accounts', postAction( async ( context, post ) => void await pin( context, post, true ) ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unpin$/, 'write:accounts', postAction( async ( context, post ) => void await pin( context, post, false ) ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/mute$/, 'write:mutes', postAction( async ( context, post ) => void await muteThread( context, post, true ) ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unmute$/, 'write:mutes', postAction( async ( context, post ) => void await muteThread( context, post, false ) ) ],

	[ 'POST', /^v[12]\/media$/, 'write:media', handleUpload, true ],
	[ 'GET PUT DELETE', /^v1\/media\/(\d+)$/, 'write:media', handleMediaItem ],
	[ 'GET', /^v1\/polls\/(\d+)$/, 'read:statuses', pollResponse ],
	[ 'POST', /^v1\/polls\/(\d+)\/votes$/, 'write:statuses', pollResponse ],
	[ 'GET', /^v1\/scheduled_statuses$/, 'read:statuses', listScheduled ],
	[ 'GET', /^v1\/scheduled_statuses\/(\d+)$/, 'read:statuses', handleScheduledItem ],
	[ 'PUT DELETE', /^v1\/scheduled_statuses\/(\d+)$/, 'write:statuses', handleScheduledItem ],

	[ 'GET', /^v1\/lists$/, 'read:lists', ( { context } ) => listLists( context ) ],
	[ 'POST', /^v1\/lists$/, 'write:lists', handleList ],
	[ 'GET', /^v1\/lists\/(\d+)$/, 'read:lists', handleList ],
	[ 'PUT DELETE', /^v1\/lists\/(\d+)$/, 'write:lists', handleList ],
	[ 'GET', /^v1\/lists\/(\d+)\/accounts$/, 'read:lists', async ( { context, match } ) => accountsResponse( context, await selectAccounts( context, 'JOIN ap_list_accounts m ON m.actor = a.actor WHERE m.list = ?1 ORDER BY m.created_at DESC, a.id LIMIT 500', [ ( await findList( context, match[ 1 ] ) ).id ] ) ) ],
	[ 'POST DELETE', /^v1\/lists\/(\d+)\/accounts$/, 'write:lists', changeListAccounts ],

	[ 'GET', /^v2\/filters(?:\/(\d+))?$/, 'read:filters', handleFilters ],
	[ 'POST', /^v2\/filters$/, 'write:filters', handleFilters ],
	[ 'PUT DELETE', /^v2\/filters\/(\d+)$/, 'write:filters', handleFilters ],
	[ 'GET', /^v2\/filters\/(?:(\d+)\/keywords|keywords\/(\d+))$/, 'read:filters', handleFilterKeywords ],
	[ 'POST PUT DELETE', /^v2\/filters\/(?:(\d+)\/keywords|keywords\/(\d+))$/, 'write:filters', handleFilterKeywords ],
	[ 'GET', /^v2\/filters\/(?:(\d+)\/statuses|statuses\/(\d+))$/, 'read:filters', handleFilterStatuses ],
	[ 'POST DELETE', /^v2\/filters\/(?:(\d+)\/statuses|statuses\/(\d+))$/, 'write:filters', handleFilterStatuses ],
	[ 'GET', /^v1\/filters(?:\/(\d+))?$/, 'read:filters', handleLegacyFilters ],
	[ 'POST', /^v1\/filters$/, 'write:filters', handleLegacyFilters ],
	[ 'PUT DELETE', /^v1\/filters\/(\d+)$/, 'write:filters', handleLegacyFilters ],

	[ 'GET', /^v1\/conversations$/, 'read:statuses', listConversations ],
	[ 'POST', /^v1\/conversations\/(\d+)\/read$/, 'write:conversations', changeConversation ],
	[ 'DELETE', /^v1\/conversations\/(\d+)$/, 'write:conversations', changeConversation ],
	[ 'GET POST PUT DELETE', /^v1\/push\/subscription$/, 'push', handlePushSubscription ],

	[ 'GET', /^v[12]\/search$/, 'read:search', search ],
	[ 'GET', /^v1\/notifications$/, 'read:notifications', notifications( false ) ],
	[ 'GET', /^v2\/notifications$/, 'read:notifications', notifications( true ) ],
	[ 'GET', /^v1\/notifications\/(\d+)$/, 'read:notifications', async ( { context, match } ) => {

		/** @type {Object[]} */
		const [ notification ] = await notificationEntities( context, ( await context.db.prepare( 'SELECT * FROM ap_notifications WHERE id = ?1 AND dismissed = 0' ).bind( recordId( match[ 1 ] ) ?? 0 ).all() ).results );

		if ( !notification ) {
			throw new ApiError( 404, 'Record not found' );
		}
		return json( notification );
	} ],
	[ 'GET', /^v1\/notifications\/unread_count$/, 'read:notifications', async ( { context } ) => json( { count: Number( ( await context.db.prepare( unreadSql( context, '*' ) ).first() )?.total ?? 0 ) } ) ],
	[ 'GET', /^v2\/notifications\/unread_count$/, 'read:notifications', async ( { context } ) => json( { count: Number( ( await context.db.prepare( unreadSql( context, `DISTINCT CASE WHEN n.type IN ( 'favourite', 'reblog', 'follow' ) THEN n.type || ' ' || n.post || ' ' || ( n.created_at / ${ GROUP_SECONDS } ) ELSE n.id END` ) ).first() )?.total ?? 0 ) } ) ],
	[ 'POST', /^v1\/notifications\/(?:(\d+)\/dismiss|clear)$/, 'write:notifications', async ( { context, match } ) => {
		await context.db.prepare( 'UPDATE ap_notifications SET dismissed = 1 WHERE ?1 = 0 OR id = ?1' ).bind( recordId( match[ 1 ] ) ?? 0 ).run();
		return json( {} );
	} ],
	[ 'GET', /^v[12]\/notifications\/policy$/, 'read:notifications', () => json( { for_not_following: 'accept', for_not_followers: 'accept', for_new_accounts: 'accept', for_private_mentions: 'accept', for_limited_accounts: 'accept', summary: { pending_requests_count: 0, pending_notifications_count: 0 } } ) ],
	[ 'GET', /^v2\/notifications\/([a-z_]+(?:-\d+)+)(?:\/(accounts))?$/, 'read:notifications', notificationGroup ],
	[ 'POST', /^v2\/notifications\/([a-z_]+(?:-\d+)+)\/(dismiss)$/, 'write:notifications', notificationGroup ],
	[ 'GET', /^v1\/markers$/, 'read:statuses', async ( { context, parameters } ) => json( await markersOf( context, parameters.all( 'timeline' ) ) ) ],
	[ 'POST', /^v1\/markers$/, 'write:statuses', saveMarkers ],
	[ 'GET', /^v1\/preferences$/, 'read:accounts', () => json( { 'posting:default:visibility': 'public', 'posting:default:sensitive': false, 'posting:default:language': null, 'posting:default:quote_policy': POLICIES.PUBLIC, 'reading:expand:media': 'default', 'reading:expand:spoilers': false, 'reading:autoplay:gifs': false } ) ],
	[ 'GET', /^v1\/instance\/extended_description$/, '', () => json( { updated_at: new Date( 0 ).toISOString(), content: '' } ) ],
	[ 'GET', EMPTY, '', () => json( [] ) ], // nic neprozrazují – bez přihlášení je aplikace čtou i před ním
];

/**
* /api/v1/* a /api/v2/*
*
* @param {Object} event kontext Pages Function ({ request, env, waitUntil })
* @param {Object} options pro testy: now, fetch, waitUntil
* @returns {Promise<Response>}
*/
export const handleApiRequest = async function ( event, /** @type {Object} */ options = {} )
{
	const { request } = event;

	if ( request.method === 'OPTIONS' ) {
		return preflightResponse();
	}
	try {

		/** @type {Object} */
		const context = open( event, options );

		/** @type {String} */
		const path = decodeURIComponent( new URL( request.url ).pathname ).replace( /^\/api\//, '' ).replace( /\/$/, '' );

		/** @type {String} */
		const method = request.method === 'HEAD' ? 'GET' : request.method;

		for ( const [ methods, pattern, scope, handler, raw = false ] of ROUTES ) {

			/** @type {RegExpExecArray|null} */
			const match = methods.split( ' ' ).includes( method ) ? pattern.exec( path ) : null;

			if ( match ) {

				/** @type {Object|null} */
				const token = scope !== '' ? await authenticate( context, request, scope ) : null;

				return await handler( { context, request, parameters: raw ? null : await readParameters( request ), match, token } );
			}
		}

		/** @type {Array|undefined} */
		const unsupported = UNSUPPORTED.find( ( [ pattern ] ) => pattern.test( `${ method } ${ path }` ) );

		throw unsupported ? new ApiError( 422, unsupported[ 1 ] ) : new ApiError( 404, 'Record not found' );
	} catch ( error ) {
		return error instanceof URIError ? errorResponse( new ApiError( 400, 'Neplatná adresa.' ) ) : errorResponse( error );
	}
};
