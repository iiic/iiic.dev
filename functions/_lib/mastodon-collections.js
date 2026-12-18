/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – seznamy, filtry a soukromé konverzace (popis celku v mastodon.js).
* Všechno je jen v D1, nikam se to neposílá.
*
* - Seznam: sledované účty s vlastní časovou osou (/api/v1/timelines/list/<id>); „exclusive“ je z domovské osy vyřadí.
* - Filtr: slova a příspěvky, které má aplikace skrýt, schovat pod varování, nebo rozmazat. Shodu hledá web a k příspěvku ji
*   přidá (Status.filtered) – co se s ním stane, zařídí aplikace. Starší podoba API (v1) má jeden filtr na jedno slovo.
* - Konverzace: soukromé zprávy seskupené podle vlákna (čísla první zprávy). Co je přečtené a schované, si pamatuje každá
*   zpráva (ap_posts.seen), ne číslo poslední z nich – číslo je podle času napsání, takže zpráva, která se cestou zdržela, by
*   pod ním zapadla.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-more.test.mjs.
*/

import { ApiError, isTrue, json, recordId } from './mastodon.js';
import { decodeEntities } from './mastodon-html.js';
import { DIRECT, isoOf, shownSql } from './mastodon-store.js';

/** @type {String[]} na co seznam ukazuje odpovědi */
const REPLIES_POLICIES = [ 'followed', 'list', 'none' ];

/** @type {String[]} kde filtr platí */
const CONTEXTS = [ 'home', 'notifications', 'public', 'thread', 'account' ];

/** @type {String[]} co má aplikace s příspěvkem udělat */
const ACTIONS = [ 'warn', 'hide', 'blur' ];

/** @type {Number} znaků názvu a slova */
const MAX_TEXT = 200;

/** @type {Object<String, Number>} stav soukromé zprávy (ap_posts.seen) */
const SEEN = Object.freeze( { NEW: 0, READ: 1, HIDDEN: 2 } );

/** @type {Number} soukromých zpráv, ze kterých se skládá přehled konverzací */
const CONVERSATION_POSTS = 500;

/** @returns {ApiError} */
const notFound = () => new ApiError( 404, 'Record not found' );

/** @returns {String} text z parametru – vyhodí ApiError, když je prázdný */
const requiredText = function ( /** @type {*} */ value, /** @type {String} */ message )
{

	/** @type {String} */
	const text = [ ...String( value ?? '' ).trim() ].slice( 0, MAX_TEXT ).join( '' );

	if ( text === '' ) {
		throw new ApiError( 422, message );
	}
	return text;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Seznamy

/** @returns {Object} List */
const listEntity = ( /** @type {Object} */ row ) => ( { id: String( row.id ), title: row.title, replies_policy: row.replies_policy, exclusive: Number( row.exclusive ) === 1 } );

/** @returns {Promise<Object>} řádek ap_lists z adresy – vyhodí 404 */
export const findList = async function ( /** @type {Object} */ context, /** @type {*} */ id )
{

	/** @type {Object|null} */
	const row = await context.db.prepare( 'SELECT * FROM ap_lists WHERE id = ?1' ).bind( recordId( id ) ?? 0 ).first();

	if ( !row ) {
		throw notFound();
	}
	return row;
};

/** @returns {Promise<Response>} GET v1/lists, GET v1/accounts/:id/lists (actor = jen seznamy, ve kterých účet je) */
export const listLists = async ( /** @type {Object} */ context, /** @type {String} */ actor = '' ) => json( ( await context.db.prepare(
	"SELECT * FROM ap_lists WHERE ?1 = '' OR id IN ( SELECT list FROM ap_list_accounts WHERE actor = ?1 ) ORDER BY title COLLATE NOCASE, id"
).bind( actor ).all() ).results.map( listEntity ) );

/** @returns {Promise<Response>} POST v1/lists; GET, PUT a DELETE v1/lists/:id */
export const handleList = async function ( /** @type {Object} */ { context, request, parameters, match } )
{
	const { db, now } = context;

	/** @type {Object|null} */
	const row = match[ 1 ] !== undefined ? await findList( context, match[ 1 ] ) : null;

	if ( request.method === 'DELETE' ) {
		await db.batch( [ db.prepare( 'DELETE FROM ap_lists WHERE id = ?1' ).bind( row.id ), db.prepare( 'DELETE FROM ap_list_accounts WHERE list = ?1' ).bind( row.id ) ] );
		return json( {} );
	}
	if ( request.method !== 'POST' && request.method !== 'PUT' ) {
		return json( listEntity( row ) );
	}

	/** @type {String} */
	const title = row && !parameters.has( 'title' ) ? row.title : requiredText( parameters.get( 'title' ), 'Seznam musí mít název.' );

	/** @type {String} */
	const policy = REPLIES_POLICIES.includes( parameters.get( 'replies_policy' ) ) ? parameters.get( 'replies_policy' ) : row?.replies_policy ?? 'list';

	/** @type {Number} */
	const exclusive = parameters.flag( 'exclusive', Number( row?.exclusive ?? 0 ) === 1 ) ? 1 : 0;

	return json( listEntity( await ( row
		? db.prepare( 'UPDATE ap_lists SET title = ?2, replies_policy = ?3, exclusive = ?4 WHERE id = ?1 RETURNING *' ).bind( row.id, title, policy, exclusive )
		: db.prepare( 'INSERT INTO ap_lists ( title, replies_policy, exclusive, created_at ) VALUES ( ?1, ?2, ?3, ?4 ) RETURNING *' ).bind( title, policy, exclusive, now ) ).first() ) );
};

/** @returns {Promise<Response>} POST a DELETE v1/lists/:id/accounts (account_ids[]) – přidat jde jen sledovaný účet */
export const changeListAccounts = async function ( /** @type {Object} */ { context, request, parameters, match } )
{

	/** @type {Object} */
	const list = await findList( context, match[ 1 ] );

	/** @type {String} */
	const ids = JSON.stringify( parameters.all( 'account_ids' ).map( recordId ).filter( Boolean ).slice( 0, 100 ) );

	if ( request.method === 'DELETE' ) {
		await context.db.prepare( 'DELETE FROM ap_list_accounts WHERE list = ?1 AND actor IN ( SELECT actor FROM ap_accounts WHERE id IN ( SELECT value FROM json_each( ?2 ) ) )' ).bind( list.id, ids ).run();
		return json( {} );
	}

	/** @type {Object} */
	const known = await context.db.prepare( 'SELECT COUNT(*) AS total FROM ap_accounts a JOIN ap_following f ON f.actor = a.actor WHERE a.id IN ( SELECT value FROM json_each( ?1 ) )' ).bind( ids ).first();

	if ( !Number( known.total ) ) {
		throw new ApiError( 422, 'Do seznamu jde přidat jen účet, který sledujete.' );
	}
	await context.db.prepare(
		'INSERT OR IGNORE INTO ap_list_accounts ( list, actor, created_at ) SELECT ?1, a.actor, ?3 FROM ap_accounts a JOIN ap_following f ON f.actor = a.actor WHERE a.id IN ( SELECT value FROM json_each( ?2 ) )'
	).bind( list.id, ids, context.now ).run();
	return json( {} );
};

/**
* Podmínka časové osy seznamu: příspěvky jeho účtů, které patří do domovské osy, a odpovědi podle nastavení seznamu.
*
* @returns {String} SQL nad SELECT_POSTS (číslo seznamu je ?2)
*/
export const listTimelineSql = function ( /** @type {Object} */ list )
{

	/** @type {String} */
	const members = 'SELECT actor FROM ap_list_accounts WHERE list = ?2';

	/** @type {Object<String, String>} */
	const replies = {
		followed: '',
		none: " AND ( p.in_reply_to = '' OR parent.actor = p.actor )",
		list: ` AND ( p.in_reply_to = '' OR parent.actor = p.actor OR parent.actor = ?1 OR parent.actor IN ( ${ members } ) )`,
	};

	return `p.home = 1 AND p.actor IN ( ${ members } )${ replies[ list.replies_policy ] ?? '' }`;
};

/** @type {String} SQL: příspěvek není od účtu, který je v seznamu vyřazeném z domovské osy */
export const NOT_EXCLUSIVE_SQL = 'NOT EXISTS ( SELECT 1 FROM ap_list_accounts member JOIN ap_lists list ON list.id = member.list WHERE list.exclusive = 1 AND member.actor = p.actor )';

// -----------------------------------------------------------------------------------------------------------------------------
// Filtry

/** @type {String} */
const SELECT_FILTERS = "SELECT f.*, ( SELECT json_group_array( json_object( 'id', k.id, 'keyword', k.keyword, 'whole', k.whole_word ) ) FROM ap_filter_keywords k WHERE k.filter = f.id ) AS keywords, "
	+ "( SELECT json_group_array( json_object( 'id', s.id, 'post', s.post ) ) FROM ap_filter_statuses s WHERE s.filter = f.id ) AS statuses FROM ap_filters f ";

/** @returns {Object} řádek SELECT_FILTERS → filtr */
const filterOf = ( /** @type {Object} */ row ) => ( {
	id: Number( row.id ),
	title: row.title,
	contexts: row.contexts.split( ' ' ).filter( Boolean ),
	action: row.action,
	expiresAt: Number( row.expires_at ),
	keywords: JSON.parse( row.keywords ),
	statuses: JSON.parse( row.statuses ),
} );

/** @returns {Promise<Object>} filtr podle čísla – vyhodí 404 */
const findFilter = async function ( /** @type {Object} */ context, /** @type {*} */ id )
{

	/** @type {Object|null} */
	const row = await context.db.prepare( SELECT_FILTERS + 'WHERE f.id = ?1' ).bind( recordId( id ) ?? 0 ).first();

	if ( !row ) {
		throw notFound();
	}
	return filterOf( row );
};

/** @returns {Promise<Object[]>} filtry, které teď platí, i s výrazy k hledání slov (jednou na požadavek) */
export const activeFilters = ( /** @type {Object} */ context ) => context.filters ??= context.db.prepare( SELECT_FILTERS + 'WHERE f.expires_at = 0 OR f.expires_at > ?1' ).bind( context.now ).all().then( ( { results } ) => results.map( filterOf ).map( ( filter ) => ( {
	...filter,
	keywords: filter.keywords.map( ( item ) => {

		/** @type {String} */
		const pattern = item.keyword.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' );

		/** @type {String} hranice slova jen u znaku, který ve slově být může („#štítek“ vepředu hranici nemá) */
		const word = '[\\p{L}\\p{N}_]';

		return { ...item, pattern: new RegExp( Number( item.whole ) ? `${ new RegExp( '^' + word, 'u' ).test( item.keyword ) ? `(?<!${ word })` : '' }${ pattern }${ new RegExp( word + '$', 'u' ).test( item.keyword ) ? `(?!${ word })` : '' }` : pattern, 'iu' ) };
	} ),
} ) ) );

/** @returns {String} text příspěvku, varování, popisy příloh a možnosti ankety (pro filtry a hledání) */
export const textOf = ( /** @type {Object} */ data ) => [
	data.summary,
	decodeEntities( String( data.content ?? '' ).replace( /<br>|<\/(?:p|li|blockquote|pre)>/g, '\n' ).replace( /<[^>]*>/g, '' ) ),
	...( data.attachments ?? [] ).map( ( attachment ) => attachment.description ),
	...( data.poll?.options ?? [] ).map( ( option ) => option.title ),
].filter( Boolean ).join( '\n\n' );

/** @returns {Object[]} FilterResult – filtry, které příspěvku odpovídají */
export const filterResults = function ( /** @type {Object[]} */ filters, /** @type {Object} */ post )
{
	if ( !filters.length ) {
		return [];
	}

	/** @type {String} */
	const text = textOf( post.data );

	return filters.map( ( filter ) => {

		/** @type {String[]} */
		const keywords = filter.keywords.filter( ( item ) => item.pattern.test( text ) ).map( ( item ) => item.keyword );

		/** @type {Boolean} */
		const chosen = filter.statuses.some( ( item ) => Number( item.post ) === post.id );

		return keywords.length || chosen ? {
			filter: { id: String( filter.id ), title: filter.title, context: filter.contexts, expires_at: filter.expiresAt ? isoOf( filter.expiresAt ) : null, filter_action: filter.action },
			keyword_matches: keywords.length ? keywords : null,
			status_matches: chosen ? [ String( post.id ) ] : null,
		} : null;
	} ).filter( Boolean );
};

/** @returns {Object} FilterKeyword */
const keywordEntity = ( /** @type {Object} */ item ) => ( { id: String( item.id ), keyword: item.keyword, whole_word: Number( item.whole ?? item.whole_word ) === 1 } );

/** @returns {Object} FilterStatus */
const filterStatusEntity = ( /** @type {Object} */ item ) => ( { id: String( item.id ), status_id: String( item.post ) } );

/** @returns {Object} Filter (v2) */
const filterEntity = ( /** @type {Object} */ filter ) => ( {
	id: String( filter.id ),
	title: filter.title,
	context: filter.contexts,
	expires_at: filter.expiresAt ? isoOf( filter.expiresAt ) : null,
	filter_action: filter.action,
	keywords: filter.keywords.map( keywordEntity ),
	statuses: filter.statuses.map( filterStatusEntity ),
} );

/** @returns {String} místa, kde filtr platí, oddělená mezerou – vyhodí ApiError */
const contextsOf = function ( /** @type {Parameters} */ parameters, /** @type {Object|null} */ filter )
{

	/** @type {String[]} */
	const contexts = parameters.has( 'context' ) ? CONTEXTS.filter( ( name ) => parameters.all( 'context' ).includes( name ) ) : filter?.contexts ?? [];

	if ( !contexts.length ) {
		throw new ApiError( 422, 'Vyberte, kde má filtr platit.' );
	}
	return contexts.join( ' ' );
};

/** @returns {Number} konec platnosti z expires_in (s; prázdné = bez konce) */
const expirationOf = function ( /** @type {Object} */ context, /** @type {Parameters} */ parameters, /** @type {Object|null} */ filter )
{

	/** @type {Number} */
	const seconds = Number( parameters.get( 'expires_in' ) || 0 );

	return parameters.has( 'expires_in' ) ? ( Number.isInteger( seconds ) && seconds > 0 ? context.now + seconds : 0 ) : filter?.expiresAt ?? 0;
};

/** @returns {Promise<Response>} GET a POST v2/filters; GET, PUT a DELETE v2/filters/:id */
export const handleFilters = async function ( /** @type {Object} */ { context, request, parameters, match } )
{
	const { db, now } = context;

	/** @type {Object|null} */
	const filter = match[ 1 ] !== undefined ? await findFilter( context, match[ 1 ] ) : null;

	if ( request.method === 'GET' || request.method === 'HEAD' ) {
		return json( filter ? filterEntity( filter ) : ( await db.prepare( SELECT_FILTERS + 'ORDER BY f.id' ).all() ).results.map( ( row ) => filterEntity( filterOf( row ) ) ) );
	}
	if ( request.method === 'DELETE' ) {
		await db.batch( [ 'ap_filter_keywords WHERE filter', 'ap_filter_statuses WHERE filter', 'ap_filters WHERE id' ].map( ( target ) => db.prepare( `DELETE FROM ${ target } = ?1` ).bind( filter.id ) ) );
		return json( {} );
	}

	/** @type {Array} */
	const values = [
		filter && !parameters.has( 'title' ) ? filter.title : requiredText( parameters.get( 'title' ), 'Filtr musí mít název.' ),
		contextsOf( parameters, filter ),
		ACTIONS.includes( parameters.get( 'filter_action' ) ) ? parameters.get( 'filter_action' ) : filter?.action ?? 'warn',
		expirationOf( context, parameters, filter ),
	];

	/** @type {Number} */
	const id = filter?.id ?? Number( ( await db.prepare( 'INSERT INTO ap_filters ( title, contexts, action, expires_at, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5 ) RETURNING id' ).bind( ...values, now ).first() ).id );

	/** @type {Object[]} slova z aplikace: { id (u změny a smazání), keyword, whole_word, _destroy } */
	const keywords = parameters.records( 'keywords_attributes' ).slice( 0, 200 ).map( ( item ) => ( {
		id: recordId( item.id ) ?? 0,
		keyword: item.keyword !== undefined ? [ ...item.keyword.trim() ].slice( 0, MAX_TEXT ).join( '' ) : null,
		whole: item.whole_word !== undefined ? ( isTrue( item.whole_word ) ? 1 : 0 ) : null,
		remove: isTrue( item._destroy ) ? 1 : 0,
	} ) );

	/** @type {String} */
	const rows = JSON.stringify( keywords );

	await db.batch( [
		db.prepare( 'UPDATE ap_filters SET title = ?2, contexts = ?3, action = ?4, expires_at = ?5 WHERE id = ?1' ).bind( id, ...values ),
		...keywords.length ? [
			db.prepare( "DELETE FROM ap_filter_keywords WHERE filter = ?1 AND id IN ( SELECT value ->> 'id' FROM json_each( ?2 ) WHERE value ->> 'remove' = 1 )" ).bind( id, rows ),
			db.prepare(
				"UPDATE ap_filter_keywords SET keyword = COALESCE( ( SELECT value ->> 'keyword' FROM json_each( ?2 ) WHERE value ->> 'id' = ap_filter_keywords.id AND value ->> 'keyword' != '' ), keyword ), "
				+ "whole_word = COALESCE( ( SELECT value ->> 'whole' FROM json_each( ?2 ) WHERE value ->> 'id' = ap_filter_keywords.id ), whole_word ) WHERE filter = ?1 AND id IN ( SELECT value ->> 'id' FROM json_each( ?2 ) )"
			).bind( id, rows ),
			db.prepare( "INSERT INTO ap_filter_keywords ( filter, keyword, whole_word ) SELECT ?1, value ->> 'keyword', COALESCE( value ->> 'whole', 0 ) FROM json_each( ?2 ) WHERE value ->> 'id' = 0 AND value ->> 'remove' = 0 AND COALESCE( value ->> 'keyword', '' ) != ''" ).bind( id, rows ),
		] : [],
	] );
	return json( filterEntity( await findFilter( context, id ) ) );
};

/** @returns {Promise<Response>} GET a POST v2/filters/:id/keywords; GET, PUT a DELETE v2/filters/keywords/:id */
export const handleFilterKeywords = async function ( /** @type {Object} */ { context, request, parameters, match } )
{
	const { db } = context;

	if ( match[ 1 ] !== undefined ) { // seznam slov filtru

		/** @type {Object} */
		const filter = await findFilter( context, match[ 1 ] );

		if ( request.method !== 'POST' ) {
			return json( filter.keywords.map( keywordEntity ) );
		}
		return json( keywordEntity( await db.prepare( 'INSERT INTO ap_filter_keywords ( filter, keyword, whole_word ) VALUES ( ?1, ?2, ?3 ) RETURNING *' )
			.bind( filter.id, requiredText( parameters.get( 'keyword' ), 'Zadejte slovo, které se má filtrovat.' ), parameters.flag( 'whole_word' ) ? 1 : 0 ).first() ) );
	}

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT * FROM ap_filter_keywords WHERE id = ?1' ).bind( recordId( match[ 2 ] ) ?? 0 ).first();

	if ( !row ) {
		throw notFound();
	}
	if ( request.method === 'DELETE' ) {
		await db.prepare( 'DELETE FROM ap_filter_keywords WHERE id = ?1' ).bind( row.id ).run();
		return json( {} );
	}
	return json( keywordEntity( request.method !== 'PUT' ? row : await db.prepare( 'UPDATE ap_filter_keywords SET keyword = ?2, whole_word = ?3 WHERE id = ?1 RETURNING *' )
		.bind( row.id, requiredText( parameters.get( 'keyword' ) || row.keyword, 'Zadejte slovo, které se má filtrovat.' ), parameters.flag( 'whole_word', Number( row.whole_word ) === 1 ) ? 1 : 0 ).first() ) );
};

/** @returns {Promise<Response>} GET a POST v2/filters/:id/statuses; GET a DELETE v2/filters/statuses/:id */
export const handleFilterStatuses = async function ( /** @type {Object} */ { context, request, parameters, match } )
{
	const { db } = context;

	if ( match[ 1 ] !== undefined ) { // příspěvky filtru

		/** @type {Object} */
		const filter = await findFilter( context, match[ 1 ] );

		if ( request.method !== 'POST' ) {
			return json( filter.statuses.map( filterStatusEntity ) );
		}

		/** @type {Object|null} u sdílení sdílený příspěvek */
		const row = await db.prepare( "INSERT INTO ap_filter_statuses ( filter, post ) SELECT ?1, COALESCE( ( SELECT t.id FROM ap_posts t WHERE t.uri = p.boost_of AND p.boost_of != '' ), p.id ) FROM ap_posts p WHERE p.id = ?2 ON CONFLICT DO UPDATE SET post = excluded.post RETURNING *" ).bind( filter.id, parameters.id( 'status_id' ) ?? 0 ).first();

		if ( !row ) {
			throw notFound();
		}
		return json( filterStatusEntity( row ) );
	}

	/** @type {Object|null} */
	const row = await db.prepare( request.method === 'DELETE' ? 'DELETE FROM ap_filter_statuses WHERE id = ?1 RETURNING *' : 'SELECT * FROM ap_filter_statuses WHERE id = ?1' ).bind( recordId( match[ 2 ] ) ?? 0 ).first();

	if ( !row ) {
		throw notFound();
	}
	return json( request.method === 'DELETE' ? {} : filterStatusEntity( row ) );
};

/** @returns {Object} V1::Filter – jedno slovo filtru */
const legacyEntity = ( /** @type {Object} */ filter, /** @type {Object} */ item ) => ( {
	id: String( item.id ),
	phrase: item.keyword,
	context: filter.contexts,
	whole_word: Number( item.whole ) === 1,
	expires_at: filter.expiresAt ? isoOf( filter.expiresAt ) : null,
	irreversible: filter.action === 'hide',
} );

/** @returns {Promise<Response>} starší podoba: GET a POST v1/filters; GET, PUT a DELETE v1/filters/:id (číslo slova) */
export const handleLegacyFilters = async function ( /** @type {Object} */ { context, request, parameters, match } )
{
	const { db, now } = context;

	if ( match[ 1 ] === undefined && request.method !== 'POST' ) {
		return json( ( await db.prepare( SELECT_FILTERS + 'ORDER BY f.id' ).all() ).results.map( filterOf ).flatMap( ( filter ) => filter.keywords.map( ( item ) => legacyEntity( filter, item ) ) ) );
	}

	/** @type {Object|null} */
	const row = match[ 1 ] !== undefined ? await db.prepare( 'SELECT * FROM ap_filter_keywords WHERE id = ?1' ).bind( recordId( match[ 1 ] ) ?? 0 ).first() : null;

	if ( match[ 1 ] !== undefined && !row ) {
		throw notFound();
	}

	/** @type {Object|null} */
	const filter = row ? await findFilter( context, row.filter ) : null;

	/** @type {Number} */
	let keyword = Number( row?.id ?? 0 );

	if ( request.method === 'DELETE' ) {
		await db.batch( [
			db.prepare( 'DELETE FROM ap_filter_keywords WHERE id = ?1' ).bind( keyword ),
			db.prepare( 'DELETE FROM ap_filters WHERE id = ?1 AND NOT EXISTS ( SELECT 1 FROM ap_filter_keywords WHERE filter = ?1 ) AND NOT EXISTS ( SELECT 1 FROM ap_filter_statuses WHERE filter = ?1 )' ).bind( filter.id ),
		] );
		return json( {} );
	}
	if ( request.method === 'POST' || request.method === 'PUT' ) {

		/** @type {String} */
		const phrase = requiredText( parameters.get( 'phrase' ) || row?.keyword, 'Zadejte slovo, které se má filtrovat.' );

		/** @type {Array} */
		const values = [ contextsOf( parameters, filter ), parameters.flag( 'irreversible', filter?.action === 'hide' ) ? 'hide' : filter && filter.action !== 'hide' ? filter.action : 'warn', expirationOf( context, parameters, filter ) ];

		/** @type {Number} */
		const whole = parameters.flag( 'whole_word', Number( row?.whole_word ?? 0 ) === 1 ) ? 1 : 0;

		if ( filter ) {
			await db.batch( [
				db.prepare( 'UPDATE ap_filters SET contexts = ?2, action = ?3, expires_at = ?4 WHERE id = ?1' ).bind( filter.id, ...values ),
				db.prepare( 'UPDATE ap_filter_keywords SET keyword = ?2, whole_word = ?3 WHERE id = ?1' ).bind( keyword, phrase, whole ),
			] );
		} else {

			/** @type {Object} */
			const created = await db.prepare( 'INSERT INTO ap_filters ( title, contexts, action, expires_at, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5 ) RETURNING id' ).bind( phrase, ...values, now ).first();

			keyword = Number( ( await db.prepare( 'INSERT INTO ap_filter_keywords ( filter, keyword, whole_word ) VALUES ( ?1, ?2, ?3 ) RETURNING id' ).bind( created.id, phrase, whole ).first() ).id );
			match[ 1 ] = created.id;
		}
	}

	/** @type {Object} */
	const current = await findFilter( context, filter?.id ?? match[ 1 ] );

	return json( legacyEntity( current, current.keywords.find( ( item ) => Number( item.id ) === keyword ) ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Soukromé konverzace

/**
* Soukromé zprávy seskupené do konverzací (nejnovější první).
*
* @returns {Promise<Object[]>} { id (číslo první zprávy), last (číslo poslední), posts (čísla všech), unread, actors (účastníci bez účtu webu) }
*/
export const conversationsOf = async function ( /** @type {Object} */ context )
{
	const { db, config } = context;

	const { results: posts } = await db.prepare(
		`SELECT p.id, p.uri, p.actor, p.in_reply_to, p.seen, p.received_at, ( SELECT json_group_array( value ->> 'actor' ) FROM json_each( p.data, '$.mentions' ) ) AS mentions FROM ap_posts p WHERE p.visibility = '${ DIRECT }' AND p.kind = 'post' AND ${ shownSql( context, 'p.actor' ) } ORDER BY p.id DESC LIMIT ${ CONVERSATION_POSTS }`
	).all();

	/** @type {Map<String, Object>} */
	const byUri = new Map( posts.map( ( post ) => [ post.uri, post ] ) );

	/** @type {Map<Number, Object>} */
	const conversations = new Map();

	for ( const post of posts ) { // od nejnovější – první, která se do konverzace dostane, je poslední zpráva

		/** @type {Object} */
		let root = post;

		for ( let step = 0; step < CONVERSATION_POSTS && byUri.has( root.in_reply_to ); step++ ) {
			root = byUri.get( root.in_reply_to );
		}

		/** @type {Number} */
		const id = Number( root.id );

		/** @type {Object} */
		const conversation = conversations.get( id ) ?? { id, last: Number( post.id ), posts: [], hidden: true, newest: -1, answered: 0, actors: new Set() };

		conversation.posts.push( Number( post.id ) );
		conversation.hidden &&= Number( post.seen ) === SEEN.HIDDEN;
		if ( post.actor === config.actorId ) { // vlastní odpověď znamená, že předchozí zprávy jsou přečtené
			conversation.answered = Math.max( conversation.answered, Number( post.received_at ) );
		} else if ( Number( post.seen ) === SEEN.NEW ) {
			conversation.newest = Math.max( conversation.newest, Number( post.received_at ) );
		}
		[ post.actor, ...JSON.parse( post.mentions ) ].filter( ( actor ) => actor !== config.actorId ).forEach( ( actor ) => conversation.actors.add( actor ) );
		conversations.set( id, conversation );
	}
	return [ ...conversations.values() ].filter( ( { hidden } ) => !hidden ).map( ( { id, last, posts: ids, newest, answered, actors } ) => ( { id, last, posts: ids, unread: newest >= answered, actors } ) );
};

/** Označí konverzaci jako přečtenou, nebo (hide) ji schová, dokud do ní nepřijde další zpráva */
export const markConversation = ( /** @type {Object} */ context, /** @type {Object} */ conversation, /** @type {Boolean} */ hide ) => context.db.prepare(
	'UPDATE ap_posts SET seen = MAX( seen, ?2 ) WHERE id IN ( SELECT value FROM json_each( ?1 ) )'
).bind( JSON.stringify( conversation.posts ), hide ? SEEN.HIDDEN : SEEN.READ ).run();
