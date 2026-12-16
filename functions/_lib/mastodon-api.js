/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – /api/v1/* a /api/v2/* (https://docs.joinmastodon.org/methods/; popis
* celku v mastodon.js). Trasy jsou v ROUTES, každá s oprávněním, které token musí mít; co API neumí, odpoví buď prázdným
* seznamem (EMPTY – seznamy, filtry, trendy…), nebo chybou s českým vysvětlením (UNSUPPORTED – obrázky, ankety, blokování…).
*
* Čtení z jiných serverů: profil, vlákno a hledání si chybějící věci stáhnou hned (nejvýš context.budget požadavků), sdílený
* příspěvek domovské osy na pozadí – ukáže se při příštím načtení.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs.
*/

import { VISIBILITY, cleanUrl, idOf, originOf, typesOf } from './activitypub.js';
import { bookmark, boost, createNote, deleteNote, deliver, follow, like, unboost, unfollow, unlike } from './mastodon-actions.js';
import { accountEntity, credentialEntity, instanceV1Entity, instanceV2Entity, notificationEntities, relationshipEntities, sourceEntity, statusEntities } from './mastodon-entities.js';
import { resolveBoosts } from './mastodon-inbox.js';
import { hashOf } from './indieauth.js';
import { authenticate, handleAppsRequest } from './mastodon-oauth.js';
import { API_VERSION, ApiError, CORS_HEADERS, MAX_CHARACTERS, errorResponse, json, open, preflightResponse, readParameters, recordId } from './mastodon.js';
import { DIRECT, OUTBOX_REFRESH_SECONDS, accountStub, backfill, fetchAccount, fetchPosts, fetchProfiles, fetchRemote, findAccount, findAccountById, findAccounts, findPost, findPostById, findPosts, loadOwnArticles, noteOf, ownAccount, refreshAccount, resolveHandle, selectAccounts, selectPosts, storeAccountsStatement, storePosts } from './mastodon-store.js';

/** @type {String} průhledný obrázek PNG 1 × 1 px (PATHS.BLANK_IMAGE) */
const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** @type {Number} s – jak často se při otevření vlákna stahují odpovědi z cizího serveru */
const REPLIES_REFRESH_SECONDS = 300;

/** @type {RegExp} GET, na které web odpoví prázdným seznamem */
const EMPTY = /^v1\/(?:filters|lists|custom_emojis|announcements|follow_requests|blocks|mutes|domain_blocks|conversations|suggestions|followed_tags|featured_tags|endorsements|scheduled_statuses|directory|trends(?:\/(?:tags|statuses|links))?|instance\/(?:peers|activity|rules|domain_blocks|translation_languages)|timelines\/(?:list\/\d+|direct|link)|accounts\/\d+\/(?:featured_tags|lists|identity_proofs|endorsements)|statuses\/\d+\/history|notifications\/requests)$|^v2\/(?:filters|suggestions)$/;

/** @type {Array[]} co web neumí: [ metoda a cesta, vysvětlení ] */
const UNSUPPORTED = [
	[ /^(?:POST|PUT) v[12]\/media/, 'Nahrávání obrázků a videí tenhle web zatím neumí.' ],
	[ /^POST v1\/polls\//, 'Hlasování v anketách tenhle web zatím neumí.' ],
	[ /^PUT v1\/statuses\/\d+/, 'Úpravu zveřejněného příspěvku tenhle web zatím neumí – smažte ho a napište znovu.' ],
	[ /^POST v1\/statuses\/\d+\/(?:mute|unmute|pin|unpin|translate)$/, 'Tuhle akci s příspěvkem web zatím neumí.' ],
	[ /^PATCH v1\/accounts\/update_credentials$/, 'Profil účtu se upravuje ve WordPressu (fediverzum v nastavení statického webu).' ],
	[ /^(?:POST|DELETE) v1\/(?:accounts\/\d+\/(?:block|mute|note|pin|unpin|remove_from_followers)|domain_blocks|reports)/, 'Blokování, ztlumení a nahlášení účtů tenhle web zatím neumí.' ],
	[ /^(?:POST|PUT|DELETE|PATCH) v[12]\//, 'Tuhle akci web zatím neumí.' ],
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
		return json( [] ); // připnuté příspěvky web nestahuje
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

/** GET v1/accounts/:id/followers a following – jen u účtu webu, seznamy cizích účtů web nestahuje */
const accountFollows = ( /** @type {Boolean} */ followers ) => async ( /** @type {Object} */ state ) => {
	const { context, parameters } = state;

	/** @type {Object} */
	const account = await accountParameter( state );

	if ( account.actor !== context.config.actorId ) {
		return json( [] );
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
	if ( type === '' || type === 'hashtags' ) {

		/** @type {String} */
		const tag = query.replace( /^#/, '' );

		result.hashtags = /^[\p{L}\p{N}_]+$/u.test( tag ) && ( query.startsWith( '#' ) || type === 'hashtags' ) ? [ { name: tag, url: `${ context.config.origin }/#${ encodeURIComponent( tag ) }`, history: [], following: false } ] : [];
	}
	return json( result );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Příspěvky

/** POST v1/statuses */
const createStatus = async function ( /** @type {Object} */ { context, request, parameters } )
{
	if ( parameters.all( 'media_ids' ).length ) {
		throw new ApiError( 422, 'Příspěvek s obrázky tenhle web zatím neumí.' );
	}
	if ( parameters.has( 'poll' ) || parameters.hasNested( 'poll' ) || parameters.get( 'scheduled_at' ) !== '' ) {
		throw new ApiError( 422, 'Ankety a naplánované příspěvky tenhle web zatím neumí.' );
	}

	/** @type {String} */
	const idempotency = request.headers.get( 'Idempotency-Key' ) ?? '';

	/** @type {String} */
	const key = idempotency !== '' ? 'idempotency:' + await hashOf( idempotency ) : '';

	/** @type {Object|null} stejný požadavek podruhé (aplikace nedostala odpověď) */
	const sent = key !== '' ? await context.db.prepare( 'SELECT value FROM ap_state WHERE key = ?1' ).bind( key ).first() : null;

	if ( sent ) {
		return json( await statusById( context, recordId( sent.value ) ) );
	}

	/** @type {Object|null} */
	const parent = parameters.get( 'in_reply_to_id' ) !== '' ? await postParameter( { context, match: [ '', parameters.get( 'in_reply_to_id' ) ] } ) : null;

	/** @type {String} */
	const visibility = parameters.get( 'visibility' ) || parent?.visibility || VISIBILITY.PUBLIC;

	if ( ![ ...Object.values( VISIBILITY ), DIRECT ].includes( visibility ) ) {
		throw new ApiError( 422, 'Neznámá viditelnost příspěvku.' );
	}

	/** @type {String} */
	const language = parameters.get( 'language' ).toLowerCase();

	/** @type {Number} */
	const id = await createNote( context, {
		text: parameters.get( 'status' ).replaceAll( '\0', '' ),
		parent,
		visibility,
		spoiler: parameters.get( 'spoiler_text' ).trim(),
		sensitive: parameters.flag( 'sensitive' ),
		language: /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/.test( language ) ? language : '',
	} );

	if ( key !== '' ) {
		await context.db.prepare( 'INSERT OR REPLACE INTO ap_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( key, String( id ), context.now ).run();
	}
	return json( await statusById( context, id ) );
};

/** DELETE v1/statuses/:id – odpověď nese text, aby ho šlo napsat znovu */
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
	const descendants = await selectPosts( context, "WHERE p.kind = 'post' AND p.uri IN ( WITH RECURSIVE down ( uri, depth ) AS ( SELECT ?2, 0 UNION ALL SELECT d.uri, down.depth + 1 FROM down JOIN ap_posts d ON d.in_reply_to = down.uri AND d.in_reply_to != '' AND d.kind = 'post' WHERE down.depth < 30 LIMIT 500 ) SELECT uri FROM down WHERE depth > 0 ) ORDER BY p.id LIMIT 200", [ post.uri ] );

	/** @type {Map<String, Object>} */
	const statuses = new Map( ( await statusEntities( context, [ ...ancestors, ...descendants ] ) ).statuses.map( ( status ) => [ status.uri, status ] ) );

	/** @returns {Object[]} */
	const pick = ( /** @type {Object[]} */ posts ) => posts.filter( ( item ) => item.uri !== post.uri ).map( ( item ) => statuses.get( item.uri ) ).filter( Boolean );

	return json( { ancestors: pick( ancestors ), descendants: pick( descendants ) } );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení a drobnosti

/** GET v1/notifications */
const notifications = async function ( /** @type {Object} */ { context, request, parameters } )
{

	/** @type {Number|null} */
	const accountId = parameters.id( 'account_id' );

	/** @type {String} druhy, které aplikace chce a nechce */
	const types = JSON.stringify( parameters.all( 'types' ) );

	/** @type {Object} */
	const page = pageClause( parameters, 'n.id', 4, parameters.limit( 40, 80 ) );

	/** @type {Object[]} */
	const { results } = await context.db.prepare(
		"SELECT n.* FROM ap_notifications n WHERE n.dismissed = 0 AND ( ?1 = '[]' OR n.type IN ( SELECT value FROM json_each( ?1 ) ) ) AND n.type NOT IN ( SELECT value FROM json_each( ?2 ) ) "
		+ 'AND ( ?3 = 0 OR n.actor = ( SELECT actor FROM ap_accounts WHERE id = ?3 ) )' + page.clause
	).bind( types, JSON.stringify( parameters.all( 'exclude_types' ) ), accountId ?? 0, ...page.values ).all();

	if ( page.reverse ) {
		results.reverse();
	}
	return json( await notificationEntities( context, results ), 200, linkHeaders( request, context.config, results ) );
};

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
// Trasy

/** @type {Array[]} [ metoda, cesta za /api/, oprávnění tokenu ('' = bez přihlášení), obsluha( { context, request, parameters, match, token } ) ] */
const ROUTES = [
	[ 'GET', /^v1\/instance$/, '', async ( { context } ) => json( await instanceV1Entity( context, API_VERSION, MAX_CHARACTERS ), 200, { 'Cache-Control': 'public, max-age=300' } ) ],
	[ 'GET', /^v2\/instance$/, '', async ( { context } ) => json( await instanceV2Entity( context, API_VERSION, MAX_CHARACTERS ), 200, { 'Cache-Control': 'public, max-age=300' } ) ],
	[ 'GET', /^v1\/blank\.png$/, '', () => new Response( Uint8Array.from( atob( BLANK_PNG ), ( character ) => character.charCodeAt( 0 ) ), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable', ...CORS_HEADERS } } ) ],
	[ 'POST', /^v1\/apps$/, '', ( { context, parameters } ) => handleAppsRequest( context, parameters ) ],
	[ 'GET', /^v1\/apps\/verify_credentials$/, 'read', ( { token } ) => json( { name: token.clientName, website: /^https?:/.test( token.clientId ) ? token.clientId : null, scopes: token.scope.split( ' ' ), vapid_key: '' } ) ],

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
	[ 'GET', /^v1\/accounts\/(\d+)$/, 'read:accounts', async ( state ) => json( accountEntity( state.context, await refreshAccount( state.context, await accountParameter( state ) ) ) ) ],
	[ 'GET', /^v1\/accounts\/(\d+)\/statuses$/, 'read:statuses', accountStatuses ],
	[ 'GET', /^v1\/accounts\/(\d+)\/followers$/, 'read:accounts', accountFollows( true ) ],
	[ 'GET', /^v1\/accounts\/(\d+)\/following$/, 'read:accounts', accountFollows( false ) ],
	[ 'POST', /^v1\/accounts\/(\d+)\/(follow|unfollow|unblock|unmute)$/, 'write:follows', async ( state ) => {

		/** @type {Object} */
		const account = await accountParameter( state );

		if ( state.match[ 2 ] === 'follow' ) {
			await follow( state.context, account, state.parameters.flag( 'reblogs', true ) );
		} else if ( state.match[ 2 ] === 'unfollow' ) {
			await unfollow( state.context, account );
		}
		return json( ( await relationshipEntities( state.context, [ account ] ) )[ 0 ] );
	} ],

	[ 'GET', /^v1\/timelines\/home$/, 'read:statuses', async ( state ) => {
		if ( !state.parameters.has( 'max_id' ) ) {
			await loadOwnArticles( state.context );
			state.context.background( deliver( state.context, null, 3 ) ); // co zbylo ve frontě z předchozích akcí
		}
		return timeline( state, 'p.home = 1' );
	} ],
	[ 'GET', /^v1\/timelines\/public$/, 'read:statuses', ( state ) => timeline( state, "p.kind = 'post' AND p.visibility = 'public' AND p.in_reply_to = ''"
		+ ( state.parameters.flag( 'local' ) ? ' AND p.actor = ?1' : '' ) + ( state.parameters.flag( 'remote' ) ? ' AND p.actor != ?1' : '' )
		+ ( state.parameters.flag( 'only_media' ) ? " AND json_array_length( p.data, '$.attachments' ) > 0" : '' ) ) ],
	[ 'GET', /^v1\/timelines\/tag\/([^/]+)$/, 'read:statuses', ( state ) => timeline( state, "p.kind = 'post' AND p.visibility = 'public' AND EXISTS ( SELECT 1 FROM json_each( p.data, '$.tags' ) WHERE value = ?2 COLLATE NOCASE )", [ state.match[ 1 ] ] ) ],
	[ 'GET', /^v1\/favourites$/, 'read:favourites', ( state ) => timeline( state, "p.kind = 'post' AND p.liked != ''" ) ],
	[ 'GET', /^v1\/bookmarks$/, 'read:bookmarks', ( state ) => timeline( state, "p.kind = 'post' AND p.bookmarked = 1" ) ],

	[ 'POST', /^v1\/statuses$/, 'write:statuses', createStatus ],
	[ 'GET', /^v1\/statuses$/, 'read:statuses', async ( { context, parameters } ) => json( ( await statusEntities( context, await selectPosts( context, "WHERE p.kind != 'deleted' AND p.id IN ( SELECT value FROM json_each( ?2 ) )", [ JSON.stringify( parameters.all( 'id' ).map( recordId ).filter( Boolean ).slice( 0, 20 ) ) ] ) ) ).statuses ) ],
	[ 'GET', /^v1\/statuses\/(\d+)$/, 'read:statuses', async ( { context, match } ) => json( await statusById( context, recordId( match[ 1 ] ) ) ) ],
	[ 'DELETE', /^v1\/statuses\/(\d+)$/, 'write:statuses', deleteStatus ],
	[ 'GET', /^v1\/statuses\/(\d+)\/context$/, 'read:statuses', statusContext ],
	[ 'GET', /^v1\/statuses\/(\d+)\/source$/, 'read:statuses', async ( state ) => json( sourceEntity( await postParameter( state ) ) ) ],
	[ 'GET', /^v1\/statuses\/(\d+)\/favourited_by$/, 'read:accounts', ( state ) => reactionAccounts( state, 'favourite' ) ],
	[ 'GET', /^v1\/statuses\/(\d+)\/reblogged_by$/, 'read:accounts', ( state ) => reactionAccounts( state, 'reblog' ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/favourite$/, 'write:favourites', postAction( like ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unfavourite$/, 'write:favourites', postAction( unlike ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/reblog$/, 'write:statuses', postAction( boost ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unreblog$/, 'write:statuses', postAction( unboost ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/bookmark$/, 'write:bookmarks', postAction( async ( context, post ) => void await bookmark( context, post, true ) ) ],
	[ 'POST', /^v1\/statuses\/(\d+)\/unbookmark$/, 'write:bookmarks', postAction( async ( context, post ) => void await bookmark( context, post, false ) ) ],

	[ 'GET', /^v[12]\/search$/, 'read:search', search ],
	[ 'GET', /^v1\/notifications$/, 'read:notifications', notifications ],
	[ 'GET', /^v1\/notifications\/(\d+)$/, 'read:notifications', async ( { context, match } ) => {

		/** @type {Object[]} */
		const [ notification ] = await notificationEntities( context, ( await context.db.prepare( 'SELECT * FROM ap_notifications WHERE id = ?1 AND dismissed = 0' ).bind( recordId( match[ 1 ] ) ?? 0 ).all() ).results );

		if ( !notification ) {
			throw new ApiError( 404, 'Record not found' );
		}
		return json( notification );
	} ],
	[ 'GET', /^v1\/notifications\/unread_count$/, 'read:notifications', async ( { context } ) => json( { count: Number( ( await context.db.prepare( "SELECT COUNT(*) AS total FROM ap_notifications WHERE dismissed = 0 AND id > COALESCE( ( SELECT CAST( value ->> 'last_read_id' AS INTEGER ) FROM ap_state WHERE key = 'marker:notifications' ), 0 )" ).first() )?.total ?? 0 ) } ) ],
	[ 'POST', /^v1\/notifications\/(?:(\d+)\/dismiss|clear)$/, 'write:notifications', async ( { context, match } ) => {
		await context.db.prepare( 'UPDATE ap_notifications SET dismissed = 1 WHERE ?1 = 0 OR id = ?1' ).bind( recordId( match[ 1 ] ) ?? 0 ).run();
		return json( {} );
	} ],
	[ 'GET', /^v[12]\/notifications\/policy$/, 'read:notifications', () => json( { for_not_following: 'accept', for_not_followers: 'accept', for_new_accounts: 'accept', for_private_mentions: 'accept', for_limited_accounts: 'accept', summary: { pending_requests_count: 0, pending_notifications_count: 0 } } ) ],
	[ 'GET', /^v1\/markers$/, 'read:statuses', async ( { context, parameters } ) => json( await markersOf( context, parameters.all( 'timeline' ) ) ) ],
	[ 'POST', /^v1\/markers$/, 'write:statuses', saveMarkers ],
	[ 'GET', /^v1\/preferences$/, 'read:accounts', () => json( { 'posting:default:visibility': 'public', 'posting:default:sensitive': false, 'posting:default:language': null, 'reading:expand:media': 'default', 'reading:expand:spoilers': false, 'reading:autoplay:gifs': false } ) ],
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

		for ( const [ routeMethod, pattern, scope, handler ] of ROUTES ) {

			/** @type {RegExpExecArray|null} */
			const match = routeMethod === method ? pattern.exec( path ) : null;

			if ( match ) {

				/** @type {Object|null} */
				const token = scope !== '' ? await authenticate( context, request, scope ) : null;

				return await handler( { context, request, parameters: await readParameters( request ), match, token } );
			}
		}

		/** @type {Array|undefined} */
		const unsupported = UNSUPPORTED.find( ( [ pattern ] ) => pattern.test( `${ method } ${ path }` ) );

		throw unsupported ? new ApiError( 422, unsupported[ 1 ] ) : new ApiError( 404, 'Record not found' );
	} catch ( error ) {
		return error instanceof URIError ? errorResponse( new ApiError( 400, 'Neplatná adresa.' ) ) : errorResponse( error );
	}
};
