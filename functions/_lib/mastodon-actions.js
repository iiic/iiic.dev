/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – co účet webu dělá: sledování, oblíbení, sdílení, záložky, poznámky
* a odpovědi (popis celku v mastodon.js). Každá akce změní D1 a zařadí aktivitu do fronty doručování (ap_deliveries,
* activitypub-delivery.js); prvních DELIVER_NOW doručení proběhne hned po odpovědi, zbytek při dalších požadavcích aplikace
* a nejpozději z workflow.
*
* Poznámky a sdílení mají ID <origin>/api/activitypub/notes/<číslo> – servery fediverza si je na té adrese ověřují
* a prohlížeč tam uvidí jednoduchou stránku (handleNoteRequest()). Jsou jen v D1 a ve fediverzu, na web se nedostanou.
* Výjimka: odpověď pod článkem webu (nebo v jeho vláknu) se zapíše i mezi reakce článku (ap_interactions), takže projde
* stejným importem do komentářů WordPressu jako odpovědi ostatních.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs.
*/

import { CONTENT_TYPE, CONTEXT, PUBLIC_AUDIENCE, VISIBILITY, actorFacts, isOwnObject, jsonResponse, notConfiguredResponse } from './activitypub.js';
import { deliverPending, enqueueForFollowers, enqueueForInboxes } from './activitypub-delivery.js';
import { ApiError, MAX_CHARACTERS, createContext, recordId } from './mastodon.js';
import { escapeHtml, plainText, textToHtml, tokensOf } from './mastodon-html.js';
import { DIRECT, KINDS, fetchAccount, findAccount, findAccounts, findPostById, isOwnNote, isOwnPost, isoOf, ownAccount, recountStatement, resolveHandle, secondsOfPostId } from './mastodon-store.js';

/** @type {Number} doručení hned po odpovědi (podpis RSA stojí asi 1 ms z limitu CPU) */
const DELIVER_NOW = 8;

/** @type {Number} zmínek v jedné poznámce */
const MAX_MENTIONS = 20;

/** @type {Array} @context poznámky */
const NOTE_CONTEXT = Object.freeze( [ CONTEXT, Object.freeze( { Hashtag: 'as:Hashtag', sensitive: 'as:sensitive' } ) ] );

/** @returns {Promise<void>} doručí čekající aktivity (activity = jen tahle) */
export const deliver = async function ( /** @type {Object} */ context, /** @type {String|null} */ activity = null, /** @type {Number} */ limit = DELIVER_NOW )
{

	/** @type {CryptoKey|null} */
	const privateKey = await context.privateKey();

	if ( privateKey ) {
		await deliverPending( context.db, { config: context.config, privateKey, activity, limit, now: context.now, fetch: context.fetch } );
	}
};

/**
* Provede změny v D1 spolu se zařazením aktivity do fronty a začne ji doručovat.
*
* @param {Object[]} statements změny
* @param {Object} activity odchozí aktivita
* @param {Object} targets { followers: poslat sledujícím, inboxes: další schránky }
*/
const send = async function ( /** @type {Object} */ context, statements, activity, { followers = false, inboxes = [] } )
{
	await context.db.batch( [
		...statements,
		...followers ? enqueueForFollowers( context.db, activity, context.now ) : [],
		...inboxes.length ? enqueueForInboxes( context.db, activity, inboxes, context.now ) : [],
	] );
	context.background( deliver( context, activity.id ) );
};

/** @returns {Promise<Object>} účet se známou schránkou – vyhodí ApiError */
const reachable = async function ( /** @type {Object} */ context, /** @type {String} */ actor )
{

	/** @type {Object|null} */
	let account = await findAccount( context, actor );

	if ( !account?.inbox ) {
		account = await fetchAccount( context, actor ).catch( ( error ) => {
			console.warn( `Účet ${ actor }: ${ error?.message ?? error }` );
			return null;
		} );
	}
	if ( !account?.inbox ) {
		throw new ApiError( 503, 'Server tohoto účtu neodpovídá – zkuste to později.' );
	}
	return account;
};

/** @returns {Promise<String[]>} osobní schránka autora příspěvku; u vlastního příspěvku nic (sám sobě se neposílá) */
const authorInboxes = async ( /** @type {Object} */ context, /** @type {Object} */ post ) => post.actor === context.config.actorId ? [] : [ ( await reachable( context, post.actor ) ).inbox ];

/** @returns {String} schránka serveru účtu */
const sharedInboxOf = ( /** @type {Object} */ account ) => account.sharedInbox || account.inbox;

// -----------------------------------------------------------------------------------------------------------------------------
// Sledování

/** @returns {Object} aktivita Follow */
const followActivity = ( /** @type {Object} */ config, /** @type {String} */ id, /** @type {String} */ actor ) => ( { '@context': CONTEXT, id, type: 'Follow', actor: config.actorId, object: actor } );

/** Začne účet sledovat, u sledovaného změní jen zobrazování sdílení; čekající žádost pošle znovu */
export const follow = async function ( /** @type {Object} */ context, /** @type {Object} */ account, /** @type {Boolean} */ boosts = true )
{
	const { db, config, now } = context;

	if ( account.actor === config.actorId ) {
		throw new ApiError( 403, 'Účet nemůže sledovat sám sebe.' );
	}

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT follow_id, state FROM ap_following WHERE actor = ?1' ).bind( account.actor ).first();

	if ( row?.state === 'accepted' ) {
		await db.batch( [
			db.prepare( 'UPDATE ap_following SET boosts = ?2 WHERE actor = ?1' ).bind( account.actor, boosts ? 1 : 0 ),
			...boosts ? [] : [ db.prepare( "UPDATE ap_posts SET home = 0 WHERE actor = ?1 AND kind = 'boost' AND home = 1" ).bind( account.actor ) ],
		] );
		return;
	}

	/** @type {Object} */
	const target = await reachable( context, account.actor );

	/** @type {Object} */
	const activity = followActivity( config, row?.follow_id ?? `${ config.actorId }#follows/${ account.id }-${ now }`, account.actor );

	await send( context, [
		db.prepare( "INSERT INTO ap_following ( actor, follow_id, state, boosts, created_at ) VALUES ( ?1, ?2, 'requested', ?3, ?4 ) ON CONFLICT ( actor ) DO UPDATE SET boosts = excluded.boosts" ).bind( account.actor, activity.id, boosts ? 1 : 0, now ),
	], activity, { inboxes: [ target.inbox ] } );
};

/** Přestane účet sledovat */
export const unfollow = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	const { db, config } = context;

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT follow_id FROM ap_following WHERE actor = ?1' ).bind( account.actor ).first();

	if ( !row ) {
		return;
	}
	await send( context, [
		db.prepare( 'DELETE FROM ap_following WHERE actor = ?1' ).bind( account.actor ),
		db.prepare( 'UPDATE ap_posts SET home = 0 WHERE actor = ?1 AND home = 1' ).bind( account.actor ),
	], {
		'@context': CONTEXT,
		id: row.follow_id + '-undo',
		type: 'Undo',
		actor: config.actorId,
		object: { id: row.follow_id, type: 'Follow', actor: config.actorId, object: account.actor },
	}, { inboxes: [ account.inbox ].filter( Boolean ) } );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Oblíbení, sdílení, záložky

/** Přidá příspěvek do oblíbených */
export const like = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config, now } = context;

	if ( post.liked !== '' ) {
		return;
	}

	/** @type {Object} */
	const activity = { '@context': CONTEXT, id: `${ config.actorId }#likes/${ post.id }-${ now }`, type: 'Like', actor: config.actorId, object: post.uri };

	if ( post.actor === config.actorId ) {
		await db.batch( [ db.prepare( 'UPDATE ap_posts SET liked = ?2 WHERE uri = ?1' ).bind( post.uri, activity.id ), recountStatement( context, post.uri ) ] );
		return;
	}
	await send( context, [ db.prepare( "UPDATE ap_posts SET liked = ?2, likes = likes + 1 WHERE uri = ?1 AND liked = ''" ).bind( post.uri, activity.id ) ], activity, { inboxes: await authorInboxes( context, post ) } );
};

/** Odebere příspěvek z oblíbených */
export const unlike = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config } = context;

	if ( post.liked === '' ) {
		return;
	}
	if ( post.actor === config.actorId ) {
		await db.batch( [ db.prepare( "UPDATE ap_posts SET liked = '' WHERE uri = ?1" ).bind( post.uri ), recountStatement( context, post.uri ) ] );
		return;
	}
	await send( context, [ db.prepare( "UPDATE ap_posts SET liked = '', likes = MAX( 0, likes - 1 ) WHERE uri = ?1 AND liked != ''" ).bind( post.uri ) ], {
		'@context': CONTEXT,
		id: post.liked + '-undo',
		type: 'Undo',
		actor: config.actorId,
		object: { id: post.liked, type: 'Like', actor: config.actorId, object: post.uri },
	}, { inboxes: await authorInboxes( context, post ) } );
};

/** @returns {Object} vlastní sdílení jako aktivita Announce (bez @context) */
const announceActivity = ( /** @type {Object} */ config, /** @type {Number} */ id, /** @type {String} */ target, /** @type {String} */ author ) => ( {
	id: config.notesPrefix + id,
	type: 'Announce',
	actor: config.actorId,
	published: isoOf( secondsOfPostId( id ) ),
	to: [ PUBLIC_AUDIENCE ],
	cc: [ config.followers, ...author !== '' && author !== config.actorId ? [ author ] : [] ],
	object: target,
} );

/** @returns {Number} číslo nové poznámky nebo sdílení (čas + náhoda) */
const newPostId = ( /** @type {Number} */ now ) => now * 1000000 + crypto.getRandomValues( new Uint32Array( 1 ) )[ 0 ] % 1000000;

/** @returns {Promise<Number>} sdílí příspěvek; číslo sdílení */
export const boost = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config, now } = context;

	if ( post.visibility !== VISIBILITY.PUBLIC && post.visibility !== VISIBILITY.UNLISTED ) {
		throw new ApiError( 422, 'Sdílet jde jen veřejný příspěvek.' );
	}
	if ( post.boostId !== null ) {
		return post.boostId;
	}

	/** @type {Number} */
	const id = newPostId( now );

	/** @type {Object} */
	const announce = announceActivity( config, id, post.uri, post.actor );

	await send( context, [
		db.prepare( "INSERT INTO ap_posts ( id, uri, actor, kind, boost_of, visibility, home, received_at ) VALUES ( ?1, ?2, ?3, 'boost', ?4, 'public', 1, ?5 )" ).bind( id, announce.id, config.actorId, post.uri, now ),
		post.actor === config.actorId ? recountStatement( context, post.uri ) : db.prepare( 'UPDATE ap_posts SET boosts = boosts + 1 WHERE uri = ?1' ).bind( post.uri ),
	], { '@context': CONTEXT, ...announce }, { followers: true, inboxes: await authorInboxes( context, post ) } );
	return id;
};

/** Zruší sdílení */
export const unboost = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config } = context;

	if ( post.boostId === null ) {
		return;
	}

	/** @type {Object} */
	const announce = announceActivity( config, post.boostId, post.uri, post.actor );

	await send( context, [
		db.prepare( "DELETE FROM ap_posts WHERE boost_of = ?1 AND boost_of != '' AND actor = ?2 AND kind = 'boost'" ).bind( post.uri, config.actorId ),
		post.actor === config.actorId ? recountStatement( context, post.uri ) : db.prepare( 'UPDATE ap_posts SET boosts = MAX( 0, boosts - 1 ) WHERE uri = ?1' ).bind( post.uri ),
	], { '@context': CONTEXT, id: announce.id + '#undo', type: 'Undo', actor: config.actorId, to: announce.to, cc: announce.cc, object: announce }, { followers: true, inboxes: await authorInboxes( context, post ) } );
};

/** Záložka – jen v D1, nikam se neposílá */
export const bookmark = ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Boolean} */ on ) => context.db.prepare( 'UPDATE ap_posts SET bookmarked = ?2 WHERE uri = ?1' ).bind( post.uri, on ? 1 : 0 ).run();

// -----------------------------------------------------------------------------------------------------------------------------
// Poznámky

/** @returns {Object} poznámka jako objekt ActivityPub (bez @context) */
const noteDocument = ( /** @type {Object} */ config, /** @type {Object} */ post ) => ( {
	id: post.uri,
	type: 'Note',
	attributedTo: config.actorId,
	inReplyTo: post.inReplyTo || null,
	published: isoOf( secondsOfPostId( post.id ) ),
	url: post.uri,
	to: post.data.to,
	cc: post.data.cc,
	summary: post.data.summary || null,
	sensitive: post.data.sensitive,
	content: post.data.content,
	...post.data.language ? { contentMap: { [ post.data.language ]: post.data.content } } : {},
	tag: post.data.tag,
	attachment: [],
} );

/** @returns {Object} adresáti poznámky { to, cc } */
const audienceOf = function ( /** @type {Object} */ config, /** @type {String} */ visibility, /** @type {String[]} */ actors )
{
	switch ( visibility ) {
		case VISIBILITY.PUBLIC:
			return { to: [ PUBLIC_AUDIENCE ], cc: [ config.followers, ...actors ] };
		case VISIBILITY.UNLISTED:
			return { to: [ config.followers ], cc: [ PUBLIC_AUDIENCE, ...actors ] };
		case VISIBILITY.PRIVATE:
			return { to: [ config.followers ], cc: actors };
		default:
			return { to: actors, cc: [] };
	}
};

/** @returns {Promise<Object[]>} příkazy D1: odpověď ve vláknu článku webu i mezi jeho reakce (import do komentářů WordPressu) */
const interactionStatements = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config, now } = context;

	/** @type {String} článek na začátku vlákna */
	const root = isOwnObject( config, post.inReplyTo ) ? post.inReplyTo
		: ( await db.prepare( "SELECT object FROM ap_interactions WHERE id = ?1 AND type = 'reply' AND deleted_at = 0" ).bind( post.inReplyTo ).first() )?.object ?? '';

	if ( root === '' ) {
		return [];
	}

	/** @type {Object|null} vlastní účet mezi odesílateli – import z něj bere jméno a avatar autora komentáře */
	const facts = actorFacts( ( await ownAccount( context ) ).document );

	return [
		...facts ? [ db.prepare(
			'INSERT INTO ap_actors ( id, key_id, public_key, inbox, shared_inbox, handle, name, url, icon, fetched_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 ) '
			+ 'ON CONFLICT ( id ) DO UPDATE SET public_key = excluded.public_key, handle = excluded.handle, name = excluded.name, url = excluded.url, icon = excluded.icon, fetched_at = excluded.fetched_at'
		).bind( facts.id, facts.keyId, facts.publicKey, facts.inbox, facts.sharedInbox, facts.handle, facts.name, facts.url, facts.icon, now ) ] : [],
		db.prepare(
			'INSERT OR IGNORE INTO ap_interactions ( id, type, object, in_reply_to, actor, activity, content, summary, url, language, visibility, sensitive, published, raw, received_at ) '
			+ "VALUES ( ?1, 'reply', ?2, ?3, ?4, ?5, ?6, ?7, ?1, ?8, ?9, ?10, ?11, ?12, ?13 )"
		).bind( post.uri, root, post.inReplyTo, config.actorId, post.uri + '#create', post.data.content, post.data.summary, post.data.language, post.visibility === DIRECT ? VISIBILITY.PRIVATE : post.visibility, post.data.sensitive ? 1 : 0, isoOf( secondsOfPostId( post.id ) ), JSON.stringify( noteDocument( config, post ) ), now ),
	];
};

/**
* Zveřejní poznámku nebo odpověď.
*
* @param {Object} note { text, parent (příspěvek nebo null), visibility, spoiler, sensitive, language }
* @returns {Promise<Number>} číslo poznámky
*/
export const createNote = async function ( /** @type {Object} */ context, { text, parent = null, visibility = VISIBILITY.PUBLIC, spoiler = '', sensitive = false, language = '' } )
{
	const { db, config, now } = context;

	if ( text.trim() === '' ) {
		throw new ApiError( 422, 'Příspěvek nemá žádný text.' );
	}
	if ( [ ...text ].length + [ ...spoiler ].length > MAX_CHARACTERS ) {
		throw new ApiError( 422, `Příspěvek je delší než ${ MAX_CHARACTERS } znaků.` );
	}

	/** @type {Object} */
	const tokens = tokensOf( text );

	/** @type {Map<String, Object>} jméno@doména → účet; účet, který se nenajde, zůstane v poznámce jen jako text */
	const mentions = new Map( ( await Promise.all( tokens.mentions.filter( ( handle ) => handle.includes( '@' ) ).slice( 0, MAX_MENTIONS ).map( async ( handle ) => {

		/** @type {Object|null} */
		const account = await resolveHandle( context, ...handle.split( '@' ) ).catch( ( error ) => {
			console.warn( `Zmínka @${ handle }: ${ error?.message ?? error }` );
			return null;
		} );

		return account ? [ handle, { ...account, url: account.profile.url || account.actor } ] : null;
	} ) ) ).filter( Boolean ) );

	/** @type {Object[]} účty, kterým poznámka přijde: zmínění a (kromě soukromé zprávy) autor, kterému se odpovídá */
	const recipients = [ ...new Map( [
		...[ ...mentions.values() ].filter( ( account ) => account.actor !== config.actorId ),
		...parent && visibility !== DIRECT && parent.actor !== config.actorId ? [ await reachable( context, parent.actor ) ] : [],
	].map( ( account ) => [ account.actor, account ] ) ).values() ];

	if ( visibility === DIRECT && !recipients.length ) {
		throw new ApiError( 422, 'Soukromá zpráva nemá příjemce – zmiňte účet jako @jméno@server.' );
	}

	/** @type {Function} */
	const tagUrl = ( /** @type {String} */ tag ) => `${ config.origin }/#${ encodeURIComponent( tag ) }`;

	/** @type {Number} */
	const id = newPostId( now );

	/** @type {Object} */
	const post = {
		id,
		uri: config.notesPrefix + id,
		inReplyTo: parent?.uri ?? '',
		visibility,
		data: {
			url: config.notesPrefix + id,
			content: textToHtml( text, mentions, tagUrl ),
			title: '',
			summary: spoiler,
			sensitive: sensitive || spoiler !== '',
			language,
			edited: '',
			attachments: [],
			mentions: [ ...new Map( [ ...mentions.values() ].map( ( account ) => [ account.actor, { id: account.id, actor: account.actor, username: account.username } ] ) ).values() ],
			tags: tokens.tags,
			emojis: [],
			poll: null,
			replies: '',
			text,
			...audienceOf( config, visibility, recipients.map( ( account ) => account.actor ) ),
			tag: [
				...recipients.map( ( account ) => ( { type: 'Mention', href: account.actor, name: `@${ account.username }@${ account.domain }` } ) ),
				...tokens.tags.map( ( tag ) => ( { type: 'Hashtag', href: tagUrl( tag ), name: '#' + tag } ) ),
			],
		},
	};

	/** @type {Object} */
	const object = noteDocument( config, post );

	await send( context, [
		db.prepare( "INSERT INTO ap_posts ( id, uri, actor, kind, in_reply_to, visibility, home, data, received_at ) VALUES ( ?1, ?2, ?3, 'post', ?4, ?5, ?6, ?7, ?8 )" )
			.bind( id, post.uri, config.actorId, post.inReplyTo, visibility, visibility === DIRECT ? 0 : 1, JSON.stringify( post.data ), now ),
		...post.inReplyTo !== '' ? await interactionStatements( context, post ) : [],
	], { '@context': NOTE_CONTEXT, id: post.uri + '#create', type: 'Create', actor: config.actorId, published: object.published, to: object.to, cc: object.cc, object }, {
		followers: visibility !== DIRECT,
		inboxes: [ ...new Set( recipients.map( sharedInboxOf ) ) ],
	} );
	return id;
};

/** Smaže poznámku – na její adrese zůstane 410 */
export const deleteNote = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config, now } = context;

	if ( !isOwnNote( config, post.uri ) || post.kind !== KINDS.POST ) {
		throw new ApiError( 422, isOwnPost( config, post.uri ) ? 'Článek webu se maže ve WordPressu.' : 'Smazat jde jen vlastní příspěvek.' );
	}

	/** @type {Map<String, Object>} všichni, kterým poznámka přišla (kromě sledujících) */
	const accounts = await findAccounts( context, post.data.tag.filter( ( tag ) => tag.type === 'Mention' ).map( ( tag ) => tag.href ) );

	await send( context, [
		db.prepare( "UPDATE ap_posts SET kind = 'deleted', home = 0, data = '{}', liked = '', bookmarked = 0 WHERE uri = ?1" ).bind( post.uri ),
		db.prepare( "DELETE FROM ap_posts WHERE boost_of = ?1 AND boost_of != ''" ).bind( post.uri ),
		db.prepare( "DELETE FROM ap_notifications WHERE post = ?1 AND post != ''" ).bind( post.uri ),
		db.prepare( "UPDATE ap_interactions SET deleted_at = ?2, content = '', summary = '', raw = '' WHERE id = ?1 AND deleted_at = 0" ).bind( post.uri, now ),
	], { '@context': CONTEXT, id: post.uri + '#delete', type: 'Delete', actor: config.actorId, to: post.data.to, cc: post.data.cc, object: { id: post.uri, type: 'Tombstone' } }, {
		followers: post.visibility !== DIRECT,
		inboxes: [ ...new Set( [ ...accounts.values() ].map( sharedInboxOf ).filter( Boolean ) ) ],
	} );
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/activitypub/notes/<číslo>, /api/activitypub/following

/** @returns {Response} jednoduchá stránka poznámky pro prohlížeč (bez skriptů a stylů) */
const notePage = function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object} */ own )
{

	/** @type {String} */
	const name = own.profile.name || own.username;

	/** @type {String} */
	const language = post.data.language || 'cs';

	/** @type {String} */
	const time = isoOf( secondsOfPostId( post.id ) );

	return new Response( `<!DOCTYPE html>
<html lang="${ escapeHtml( language ) }">
<head>
<meta charset="utf-8">
<title>${ escapeHtml( `${ name }: ${ ( post.data.summary || plainText( post.data.content ) ).slice( 0, 60 ) }` ) }</title>
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<link rel="alternate" type="${ CONTENT_TYPE }" href="${ escapeHtml( post.uri ) }">
</head>
<body>
<article>
<header><p><a href="${ escapeHtml( own.profile.url || context.config.origin ) }">${ escapeHtml( name ) }</a> (@${ escapeHtml( own.username ) }@${ escapeHtml( context.config.host ) })</p></header>
${ post.inReplyTo !== '' ? `<p><a href="${ escapeHtml( post.inReplyTo ) }" rel="nofollow noopener">↩</a></p>\n` : '' }${ post.data.summary !== '' ? `<p><strong>${ escapeHtml( post.data.summary ) }</strong></p>\n` : '' }${ post.data.content }
<footer><p><time datetime="${ time }">${ escapeHtml( new Date( time ).toLocaleString( language, { timeZone: 'UTC' } ) ) } UTC</time></p></footer>
</article>
</body>
</html>
`, { headers: {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'no-referrer',
		'Cache-Control': 'no-store',
		Vary: 'Accept',
	} } );
};

/**
* GET /api/activitypub/notes/<číslo> – veřejná poznámka nebo sdílení: serverům fediverza JSON, prohlížeči stránka.
*
* @param {Object} event kontext Pages Function ({ request, env, params: { id } })
* @returns {Promise<Response>}
*/
export const handleNoteRequest = async function ( event, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const context = createContext( event, options );

	if ( !context ) {
		return notConfiguredResponse();
	}
	if ( event.request.method !== 'GET' && event.request.method !== 'HEAD' ) {
		return jsonResponse( { error: 'Poznámka se čte požadavkem GET.' }, 405, { Allow: 'GET, HEAD' } );
	}

	/** @type {Object} */
	const headers = { 'Access-Control-Allow-Origin': '*', Vary: 'Accept' };

	/** @type {String} */
	const uri = context.config.notesPrefix + ( recordId( event.params?.id ) ?? '' );

	/** @type {Object|null} */
	const row = isOwnNote( context.config, uri ) ? await context.db.prepare( 'SELECT id, kind, visibility FROM ap_posts WHERE uri = ?1' ).bind( uri ).first().catch( () => null ) : null;

	if ( !row || ( row.visibility !== VISIBILITY.PUBLIC && row.visibility !== VISIBILITY.UNLISTED ) ) {
		return jsonResponse( { error: 'Příspěvek neexistuje nebo není veřejný.' }, 404, headers );
	}
	if ( row.kind === KINDS.DELETED ) {
		return jsonResponse( { '@context': CONTEXT, id: uri, type: 'Tombstone' }, 410, headers, CONTENT_TYPE );
	}

	/** @type {Object} */
	const post = await findPostById( context, Number( row.id ) );

	/** @type {Boolean} */
	const machine = /\bapplication\/(?:activity\+json|ld\+json|json)\b/i.test( event.request.headers.get( 'Accept' ) ?? '' );

	if ( post.kind === KINDS.BOOST ) {
		return machine
			? jsonResponse( { '@context': CONTEXT, ...announceActivity( context.config, post.id, post.boostOf, ( await context.db.prepare( 'SELECT actor FROM ap_posts WHERE uri = ?1' ).bind( post.boostOf ).first() )?.actor ?? '' ) }, 200, headers, CONTENT_TYPE )
			: Response.redirect( post.boostOf, 302 );
	}
	return machine ? jsonResponse( { '@context': NOTE_CONTEXT, ...noteDocument( context.config, post ) }, 200, headers, CONTENT_TYPE ) : notePage( context, post, await ownAccount( context ) );
};

/** @returns {Promise<Response>} GET /api/activitypub/following – kolekce sledovaných účtů, jen počet (jako sledující) */
export const handleFollowingRequest = async function ( /** @type {Object} */ event, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const context = createContext( event, options );

	if ( !context ) {
		return notConfiguredResponse();
	}
	if ( event.request.method !== 'GET' && event.request.method !== 'HEAD' ) {
		return jsonResponse( { error: 'Kolekce se čte požadavkem GET.' }, 405, { Allow: 'GET, HEAD' } );
	}

	/** @type {Object|null} bez migrace 0011 nikoho nesleduje */
	const row = await context.db.prepare( "SELECT COUNT(*) AS total FROM ap_following WHERE state = 'accepted'" ).first().catch( () => null );

	return jsonResponse( { '@context': CONTEXT, id: context.config.following, type: 'OrderedCollection', totalItems: Number( row?.total ?? 0 ) }, 200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' }, CONTENT_TYPE );
};
