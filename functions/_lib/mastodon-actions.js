/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – co účet webu dělá: sledování, oblíbení, sdílení, záložky, poznámky
* a odpovědi, [2026-12-17] jejich úpravy a připnutí na profil (popis celku v mastodon.js). Každá akce změní D1 a zařadí aktivitu do fronty doručování (ap_deliveries,
* activitypub-delivery.js); prvních DELIVER_NOW doručení proběhne hned po odpovědi, zbytek při dalších požadavcích aplikace
* a nejpozději z workflow.
*
* Poznámky a sdílení mají ID <origin>/api/activitypub/notes/<číslo> – servery fediverza si je na té adrese ověřují
* a prohlížeč tam uvidí jednoduchou stránku (handleNoteRequest()). Jsou jen v D1 a ve fediverzu, na web se nedostanou.
* Výjimka: odpověď pod článkem webu (nebo v jeho vláknu) se zapíše i mezi reakce článku (ap_interactions), takže projde
* stejným importem do komentářů WordPressu jako odpovědi ostatních.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs, mastodon-more.test.mjs,
* mastodon-quotes.test.mjs.
*/

import { CONTENT_TYPE, CONTEXT, PUBLIC_AUDIENCE, VISIBILITY, actorFacts, isOwnObject, jsonResponse, notConfiguredResponse } from './activitypub.js';
import { deliverPending, enqueueForFollowers, enqueueForInboxes } from './activitypub-delivery.js';
import { ApiError, MAX_CHARACTERS, PATHS, createContext, recordId } from './mastodon.js';
import { escapeHtml, plainText, textToHtml, tokensOf } from './mastodon-html.js';
import { attachStatements, attachmentOfRow, focusPair } from './mastodon-media.js';
import { changeQuotePolicy, forgetQuotesStatements, policyDocument, policyOf, quoteRequestActivity, quotedFor } from './mastodon-quotes.js';
import { DIRECT, KINDS, MAX_PINNED, QUOTES, fetchAccount, findAccount, findAccounts, findPost, findPostById, inheritMuteStatement, isOwnNote, isOwnPost, isoOf, ownAccount, recountStatement, resolveHandle, secondsOfPostId } from './mastodon-store.js';

/** @type {Number} doručení hned po odpovědi (podpis RSA stojí asi 1 ms z limitu CPU) */
const DELIVER_NOW = 8;

/** @type {Number} zmínek v jedné poznámce */
const MAX_MENTIONS = 20;

/** @type {Array} @context poznámky (toot: = rozšíření Mastodonu; [2026-12-17] citace a kdo smí citovat: FEP-044f, gts: = GoToSocial) */
export const NOTE_CONTEXT = Object.freeze( [ CONTEXT, Object.freeze( {
	Hashtag: 'as:Hashtag',
	sensitive: 'as:sensitive',
	toot: 'http://joinmastodon.org/ns#',
	votersCount: 'toot:votersCount',
	focalPoint: Object.freeze( { '@container': '@list', '@id': 'toot:focalPoint' } ),
	quote: Object.freeze( { '@id': 'https://w3id.org/fep/044f#quote', '@type': '@id' } ),
	quoteUri: 'http://fedibird.com/ns#quoteUri',
	_misskey_quote: 'https://misskey-hub.net/ns#_misskey_quote',
	quoteAuthorization: Object.freeze( { '@id': 'https://w3id.org/fep/044f#quoteAuthorization', '@type': '@id' } ),
	gts: 'https://gotosocial.org/ns#',
	interactionPolicy: Object.freeze( { '@id': 'gts:interactionPolicy', '@type': '@id' } ),
	canQuote: Object.freeze( { '@id': 'gts:canQuote', '@type': '@id' } ),
	automaticApproval: Object.freeze( { '@id': 'gts:automaticApproval', '@type': '@id' } ),
	manualApproval: Object.freeze( { '@id': 'gts:manualApproval', '@type': '@id' } ),
} ) ] );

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
* @returns {Promise<Object[]>} výsledky příkazů statements (a za nimi fronty)
*/
export const send = async function ( /** @type {Object} */ context, statements, activity, { followers = false, inboxes = [] } )
{

	/** @type {Object[]} */
	const results = await context.db.batch( [
		...statements,
		...followers ? enqueueForFollowers( context.db, activity, context.now ) : [],
		...inboxes.length ? enqueueForInboxes( context.db, activity, inboxes, context.now ) : [],
	] );

	context.background( deliver( context, activity.id ) );
	return results;
};

/** @returns {Promise<Object>} účet se známou schránkou – vyhodí ApiError */
export const reachable = async function ( /** @type {Object} */ context, /** @type {String} */ actor )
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
export const sharedInboxOf = ( /** @type {Object} */ account ) => account.sharedInbox || account.inbox;

// -----------------------------------------------------------------------------------------------------------------------------
// Sledování

/** @returns {Object} aktivita Follow */
const followActivity = ( /** @type {Object} */ config, /** @type {String} */ id, /** @type {String} */ actor ) => ( { '@context': CONTEXT, id, type: 'Follow', actor: config.actorId, object: actor } );

/**
* Začne účet sledovat, u sledovaného změní jen nastavení; čekající žádost pošle znovu.
*
* @param {Object} settings boosts (ukazovat, co sdílí) a [2026-12-17] notify (oznámení na nové příspěvky); null = neměnit
*/
export const follow = async function ( /** @type {Object} */ context, /** @type {Object} */ account, /** @type {Object} */ { boosts = null, notify = null } = {} )
{
	const { db, config, now } = context;

	if ( account.actor === config.actorId ) {
		throw new ApiError( 403, 'Účet nemůže sledovat sám sebe.' );
	}

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT ( SELECT follow_id FROM ap_following WHERE actor = ?1 ) AS follow_id, ( SELECT state FROM ap_following WHERE actor = ?1 ) AS state, EXISTS ( SELECT 1 FROM ap_relations WHERE actor = ?1 AND blocked = 1 ) AS blocked' ).bind( account.actor ).first();

	if ( Number( row.blocked ) ) {
		throw new ApiError( 403, 'Zablokovaný účet sledovat nejde – nejdřív ho odblokujte.' );
	}

	/** @type {Number[]} změny pro SQL: 1 / 0, -1 = neměnit */
	const [ showBoosts, sendNotifications ] = [ boosts, notify ].map( ( value ) => value === null ? -1 : value ? 1 : 0 );

	if ( row.state === 'accepted' ) {
		await db.batch( [
			db.prepare( 'UPDATE ap_following SET boosts = CASE WHEN ?2 < 0 THEN boosts ELSE ?2 END, notify = CASE WHEN ?3 < 0 THEN notify ELSE ?3 END WHERE actor = ?1' ).bind( account.actor, showBoosts, sendNotifications ),
			...showBoosts !== 0 ? [] : [ db.prepare( "UPDATE ap_posts SET home = 0 WHERE actor = ?1 AND kind = 'boost' AND home = 1" ).bind( account.actor ) ],
		] );
		return;
	}

	/** @type {Object} */
	const target = await reachable( context, account.actor );

	/** @type {Object} */
	const activity = followActivity( config, row.follow_id ?? `${ config.actorId }#follows/${ account.id }-${ now }`, account.actor );

	await send( context, [
		db.prepare( "INSERT INTO ap_following ( actor, follow_id, state, boosts, notify, created_at ) VALUES ( ?1, ?2, 'requested', ?3, ?4, ?5 ) ON CONFLICT ( actor ) DO UPDATE SET boosts = excluded.boosts, notify = excluded.notify" ).bind( account.actor, activity.id, showBoosts === 0 ? 0 : 1, sendNotifications === 1 ? 1 : 0, now ),
	], activity, { inboxes: [ target.inbox ] } );
};

/** @returns {Object[]} příkazy D1: účet už není mezi sledovanými, v seznamech ani v domovské ose */
export const forgetFollowingStatements = ( /** @type {Object} */ db, /** @type {String} */ actor ) => [
	db.prepare( 'DELETE FROM ap_following WHERE actor = ?1' ).bind( actor ),
	db.prepare( 'DELETE FROM ap_list_accounts WHERE actor = ?1' ).bind( actor ),
	db.prepare( 'UPDATE ap_posts SET home = 0 WHERE actor = ?1 AND home = 1' ).bind( actor ),
];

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
		...forgetFollowingStatements( db, account.actor ),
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
export const newPostId = ( /** @type {Number} */ now ) => now * 1000000 + crypto.getRandomValues( new Uint32Array( 1 ) )[ 0 ] % 1000000;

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

/** @returns {Object} [2026-12-17] anketa jako část objektu Question */
const pollDocument = function ( /** @type {Object} */ poll, /** @type {Number} */ now )
{

	/** @type {Boolean} */
	const closed = Date.parse( poll.expires ) <= now * 1000;

	return {
		endTime: poll.expires,
		...closed ? { closed: poll.expires } : {},
		votersCount: poll.voters ?? 0,
		[ poll.multiple ? 'anyOf' : 'oneOf' ]: poll.options.map( ( option ) => ( { type: 'Note', name: option.title, replies: { type: 'Collection', totalItems: poll.hideTotals && !closed ? 0 : option.votes } } ) ),
	};
};

/** @returns {Object} [2026-12-17] citace jako část objektu Note – i starší názvy, které čtou Misskey a Fedibird */
const quoteProperties = ( /** @type {Object} */ post ) => !post.quoteOf ? {} : post.quoteState === QUOTES.DELETED ? { quote: { type: 'Tombstone' } } : {
	quote: post.quoteOf,
	_misskey_quote: post.quoteOf,
	quoteUri: post.quoteOf,
	...post.quoteAuth ? { quoteAuthorization: post.quoteAuth } : {},
};

/** @returns {String} [2026-12-17] odkaz na citovaný příspěvek nad textem – pro servery, které citace neumí (ostatní ho podle třídy schovají) */
const quoteFallback = ( /** @type {Object} */ post ) => post.quoteOf && post.data.quoteUrl && post.quoteState !== QUOTES.DELETED
	? `<p class="quote-inline">RE: <a href="${ escapeHtml( post.data.quoteUrl ) }">${ escapeHtml( post.data.quoteUrl ) }</a></p>` : '';

/** @returns {Object} poznámka jako objekt ActivityPub (bez @context) */
export const noteDocument = function ( /** @type {Object} */ { config, now }, /** @type {Object} */ post )
{
	const { data } = post;

	/** @type {String} */
	const content = quoteFallback( post ) + data.content;

	return {
		id: post.uri,
		type: data.poll ? 'Question' : 'Note',
		attributedTo: config.actorId,
		inReplyTo: post.inReplyTo || null,
		published: isoOf( secondsOfPostId( post.id ) ),
		...data.edited ? { updated: data.edited } : {},
		url: post.uri,
		to: data.to,
		cc: data.cc,
		summary: data.summary || null,
		sensitive: data.sensitive,
		content,
		...data.language ? { contentMap: { [ data.language ]: content } } : {},
		...quoteProperties( post ),
		interactionPolicy: policyDocument( config, data.quoting ),
		tag: data.tag,
		attachment: data.attachments.map( ( item ) => ( {
			type: 'Document',
			mediaType: item.mediaType,
			url: item.url,
			name: item.description || null,
			...item.width && item.height ? { width: item.width, height: item.height } : {},
			...focusPair( item.focus ) ? { focalPoint: focusPair( item.focus ) } : {},
		} ) ),
		...data.poll ? pollDocument( data.poll, now ) : {},
	};
};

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
		).bind( post.uri, root, post.inReplyTo, config.actorId, post.uri + '#create', post.data.content, post.data.summary, post.data.language, post.visibility === DIRECT ? VISIBILITY.PRIVATE : post.visibility, post.data.sensitive ? 1 : 0, isoOf( secondsOfPostId( post.id ) ), JSON.stringify( noteDocument( context, post ) ), now ),
	];
};

/**
* Poznámka z toho, co člověk napsal: HTML, zmínky, štítky, adresáti.
*
* @param {Object} note { id, text, inReplyTo, parent (příspěvek nebo null), visibility, spoiler, sensitive, language, media (řádky ap_media), poll, edited,
*   [2026-12-17] quoted (citovaný příspěvek { uri, url, actor, state, auth } nebo null), quoting (kdo smí poznámku citovat – policyOf() v mastodon-quotes.js) }
* @returns {Promise<Object>} { post, recipients (účty, kterým poznámka přijde osobně) } – vyhodí ApiError
*/
const compose = async function ( /** @type {Object} */ context, { id, text, inReplyTo, parent, visibility, spoiler, sensitive, language, media, poll, edited, quoted, quoting } )
{
	const { config } = context;

	if ( text.trim() === '' && !media.length && !quoted ) {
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

	/** @type {Object[]} zmínění a (kromě soukromé zprávy) autor, kterému se odpovídá */
	const recipients = [ ...new Map( [
		...[ ...mentions.values() ].filter( ( account ) => account.actor !== config.actorId ),
		...parent && visibility !== DIRECT && parent.actor !== config.actorId ? [ await reachable( context, parent.actor ) ] : [],
	].map( ( account ) => [ account.actor, account ] ) ).values() ];

	if ( visibility === DIRECT && !recipients.length ) {
		throw new ApiError( 422, 'Soukromá zpráva nemá příjemce – zmiňte účet jako @jméno@server.' );
	}
	if ( visibility === DIRECT && quoted?.actor && quoted.actor !== config.actorId && !recipients.some( ( account ) => account.actor === quoted.actor ) ) { // při úpravě je quoted.actor prázdný – ověřilo se při zveřejnění
		throw new ApiError( 422, 'V soukromé zprávě jde citovat jen toho, komu je určená – zmiňte ho.' );
	}

	/** @type {Function} */
	const tagUrl = ( /** @type {String} */ tag ) => `${ config.origin }/#${ encodeURIComponent( tag ) }`;

	/** @type {String} */
	const uri = config.notesPrefix + id;

	return {
		recipients,
		post: {
			id,
			uri,
			inReplyTo,
			visibility,
			quoteOf: quoted?.uri ?? '',
			quoteState: quoted?.state ?? '',
			quoteAuth: quoted?.auth ?? '',
			data: {
				url: uri,
				content: textToHtml( text, mentions, tagUrl ),
				title: '',
				summary: spoiler,
				sensitive: sensitive || spoiler !== '',
				language,
				edited,
				attachments: media.map( ( row ) => attachmentOfRow( config, row ) ),
				mentions: [ ...new Map( [ ...mentions.values() ].map( ( account ) => [ account.actor, { id: account.id, actor: account.actor, username: account.username } ] ) ).values() ],
				tags: tokens.tags,
				emojis: [],
				poll,
				replies: '',
				quoting,
				...quoted ? { quoteUrl: quoted.url } : {},
				text,
				...audienceOf( config, visibility, recipients.map( ( account ) => account.actor ) ),
				tag: [
					...recipients.map( ( account ) => ( { type: 'Mention', href: account.actor, name: `@${ account.username }@${ account.domain }` } ) ),
					...tokens.tags.map( ( tag ) => ( { type: 'Hashtag', href: tagUrl( tag ), name: '#' + tag } ) ),
				],
			},
		},
	};
};

/** @returns {Object[]} [2026-12-17] příkazy D1: naplánuje konec ankety (finishPoll() v mastodon-polls.js), bez ankety plán zruší */
export const pollEndStatements = ( /** @type {Object} */ context, /** @type {String} */ uri, /** @type {Object|null} */ poll ) => [
	context.db.prepare( "DELETE FROM ap_scheduled WHERE kind = 'poll' AND ref = ?1" ).bind( uri ),
	...poll?.expires ? [ context.db.prepare( "INSERT INTO ap_scheduled ( kind, at, ref, created_at ) VALUES ( 'poll', ?1, ?2, ?3 )" ).bind( Math.ceil( Date.parse( poll.expires ) / 1000 ), uri, context.now ) ] : [],
];

/**
* Zveřejní poznámku nebo odpověď.
*
* @param {Object} note { text, parent (příspěvek nebo null), visibility, spoiler, sensitive, language,
*   [2026-12-17] media (řádky ap_media z mediaForPost()), poll (z pollOfParameters()), statements (další příkazy D1 ve stejné transakci),
*   quote (citovaný příspěvek nebo null), quotePolicy (kdo smí poznámku citovat: public / followers / nobody) }
* @returns {Promise<Number>} číslo poznámky
*/
export const createNote = async function ( /** @type {Object} */ context, { text, parent = null, spoiler = '', sensitive = false, language = '', media = [], poll = null, statements = [], quote = null, quotePolicy = '', visibility: wanted = VISIBILITY.PUBLIC } )
{
	const { db, config, now } = context;

	const { quoted, visibility } = await quotedFor( context, quote, wanted );

	const { post, recipients } = await compose( context, { id: newPostId( now ), text, inReplyTo: parent?.uri ?? '', parent, visibility, spoiler, sensitive, language, media, poll, edited: '', quoted, quoting: policyOf( quotePolicy, visibility ) } );

	/** @type {Object} */
	const object = noteDocument( context, post );

	/** @type {Object|null} [2026-12-17] žádost o souhlas s citací – autorovi citovaného příspěvku */
	const request = post.quoteState === QUOTES.PENDING ? quoteRequestActivity( config, post, object ) : null;

	await send( context, [
		db.prepare( "INSERT INTO ap_posts ( id, uri, actor, kind, in_reply_to, visibility, home, data, received_at, quote_of, quote_state ) VALUES ( ?1, ?2, ?3, 'post', ?4, ?5, ?6, ?7, ?8, ?9, ?10 )" )
			.bind( post.id, post.uri, config.actorId, post.inReplyTo, visibility, visibility === DIRECT ? 0 : 1, JSON.stringify( post.data ), now, post.quoteOf, post.quoteState ),
		...request ? enqueueForInboxes( db, request, [ quoted.inbox ], now ) : [],
		...post.inReplyTo !== '' ? [ inheritMuteStatement( context, post.uri ), ...await interactionStatements( context, post ) ] : [],
		...media.length ? attachStatements( context, post.uri, media ) : [],
		...poll ? pollEndStatements( context, post.uri, poll ) : [],
		...statements,
	], { '@context': NOTE_CONTEXT, id: post.uri + '#create', type: 'Create', actor: config.actorId, published: object.published, to: object.to, cc: object.cc, object }, {
		followers: visibility !== DIRECT,
		inboxes: [ ...new Set( recipients.map( sharedInboxOf ) ) ],
	} );
	if ( request ) {
		context.background( deliver( context, request.id, 1 ) );
	}
	return post.id;
};

/** [2026-12-17] Pošle poznámku znovu beze změny textu (přibyl souhlas s citací, změnilo se, kdo ji smí citovat) */
export const resendNote = async ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object[]} */ statements = [] ) => {

	/** @type {Object} */
	const object = noteDocument( context, post );

	await send( context, statements, { '@context': NOTE_CONTEXT, id: `${ post.uri }#updates/${ newPostId( context.now ) }`, type: 'Update', actor: context.config.actorId, to: object.to, cc: object.cc, object }, {
		followers: post.visibility !== DIRECT,
		inboxes: await knownInboxes( context, post ),
	} );
};

/** @returns {Object} [2026-12-17] co se z příspěvku ukazuje v historii úprav (a podle čeho se pozná, že se něco změnilo) */
export const versionOf = ( /** @type {Object} */ data ) => ( {
	content: data.content ?? '',
	summary: data.summary ?? '',
	sensitive: data.sensitive === true,
	attachments: data.attachments ?? [],
	poll: data.poll ? { multiple: data.poll.multiple, options: data.poll.options.map( ( option ) => ( { title: option.title } ) ) } : null,
	emojis: data.emojis ?? [],
} );

/** @returns {Object} příkaz D1: předchozí verze příspěvku do historie úprav */
export const keepVersionStatement = ( /** @type {Object} */ context, /** @type {Object} */ post ) => context.db.prepare( 'INSERT INTO ap_edits ( post, data, created_at ) VALUES ( ?1, ?2, ?3 )' )
	.bind( post.uri, JSON.stringify( versionOf( post.data ) ), post.data.edited ? Math.floor( Date.parse( post.data.edited ) / 1000 ) : secondsOfPostId( post.id ) );

/**
* @returns {Promise<String[]>} schránky serverů, které o vlastní poznámce ví navíc (zmínění dřív, kdo reagoval nebo hlasoval,
* [2026-12-17] kdo ji cituje a koho cituje ona) – dostanou i úpravu a smazání
*/
export const knownInboxes = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{

	/** @type {Object} */
	const { results } = await context.db.prepare(
		"SELECT DISTINCT CASE WHEN shared_inbox != '' THEN shared_inbox ELSE inbox END AS target FROM ( "
		+ 'SELECT a.inbox, a.shared_inbox FROM ap_accounts a WHERE a.actor IN ( SELECT value FROM json_each( ?2 ) ) '
		+ "UNION ALL SELECT a.inbox, a.shared_inbox FROM ap_notifications n JOIN ap_actors a ON a.id = n.actor WHERE n.post = ?1 AND n.post != '' "
		+ "UNION ALL SELECT a.inbox, a.shared_inbox FROM ap_poll_votes v JOIN ap_actors a ON a.id = v.actor WHERE v.post = ?1 "
		+ 'UNION ALL SELECT a.inbox, a.shared_inbox FROM ap_quote_grants g JOIN ap_actors a ON a.id = g.actor WHERE g.post = ?1 AND g.revoked = 0 '
		+ "UNION ALL SELECT a.inbox, a.shared_inbox FROM ap_posts p JOIN ap_posts quoted ON quoted.uri = p.quote_of JOIN ap_accounts a ON a.actor = quoted.actor WHERE p.uri = ?1 AND p.quote_of != '' ) WHERE inbox != '' LIMIT 200"
	).bind( post.uri, JSON.stringify( ( post.data.tag ?? [] ).filter( ( tag ) => tag.type === 'Mention' ).map( ( tag ) => tag.href ) ) ).all();

	return results.map( ( row ) => row.target );
};

/**
* [2026-12-17] Upraví zveřejněnou poznámku: předchozí verze jde do historie, ostatní servery dostanou Update. Viditelnost
* a na co poznámka odpovídá (nebo co cituje) se měnit nedá. Když se změní možnosti ankety, hlasy se vynulují (jako u Mastodonu).
*
* @param {Object} note { text, spoiler, sensitive, language, media, poll, quotePolicy ('' = neměnit) } jako u createNote()
* @returns {Promise<void>}
*/
export const editNote = async function ( /** @type {Object} */ context, /** @type {Object} */ post, { text, spoiler = '', sensitive = false, language = '', media = [], poll = null, quotePolicy = '' } )
{
	const { db, config, now } = context;

	if ( !isOwnNote( config, post.uri ) || post.kind !== KINDS.POST ) {
		throw new ApiError( 422, isOwnPost( config, post.uri ) ? 'Článek webu se upravuje ve WordPressu.' : 'Upravit jde jen vlastní příspěvek.' );
	}

	/** @type {Object|null} */
	const previous = post.data.poll;

	/** @type {Boolean} stejné možnosti – hlasy platí dál */
	const samePoll = previous && poll && JSON.stringify( versionOf( { poll } ).poll ) === JSON.stringify( versionOf( { poll: previous } ).poll );

	const { post: next, recipients } = await compose( context, {
		id: post.id,
		text,
		inReplyTo: post.inReplyTo,
		parent: post.inReplyTo !== '' ? await findPost( context, post.inReplyTo ) : null,
		visibility: post.visibility,
		spoiler,
		sensitive,
		language,
		media,
		poll: samePoll ? { ...previous, expires: poll.expires, hideTotals: poll.hideTotals } : poll,
		edited: isoOf( now ),
		quoted: post.quoteOf !== '' ? { uri: post.quoteOf, url: post.data.quoteUrl ?? '', actor: '', state: post.quoteState, auth: post.quoteAuth } : null,
		quoting: quotePolicy !== '' ? policyOf( quotePolicy, post.visibility ) : post.data.quoting,
	} );

	if ( JSON.stringify( versionOf( next.data ) ) === JSON.stringify( versionOf( post.data ) ) ) { // beze změny – jen jazyk, o kterém se nikomu nic neposílá
		await db.prepare( "UPDATE ap_posts SET data = json_set( data, '$.language', ?2 ) WHERE uri = ?1" ).bind( post.uri, language ).run();
		if ( quotePolicy !== '' ) {
			await changeQuotePolicy( context, { ...post, data: { ...post.data, language } }, quotePolicy ); // [2026-12-17]
		}
		return;
	}

	/** @type {Object} */
	const object = noteDocument( context, next );

	await send( context, [
		keepVersionStatement( context, post ),
		db.prepare( 'UPDATE ap_posts SET data = ?2 WHERE uri = ?1' ).bind( post.uri, JSON.stringify( next.data ) ),
		db.prepare( 'UPDATE ap_interactions SET content = ?2, summary = ?3, language = ?4, sensitive = ?5, raw = ?6, updated_at = ?7 WHERE id = ?1 AND deleted_at = 0' )
			.bind( post.uri, next.data.content, next.data.summary, next.data.language, next.data.sensitive ? 1 : 0, JSON.stringify( object ), now ),
		...attachStatements( context, post.uri, media ),
		...samePoll ? [] : [ db.prepare( 'DELETE FROM ap_poll_votes WHERE post = ?1' ).bind( post.uri ) ],
		...previous || poll ? pollEndStatements( context, post.uri, poll ) : [],
	], { '@context': NOTE_CONTEXT, id: `${ post.uri }#updates/${ newPostId( now ) }`, type: 'Update', actor: config.actorId, published: next.data.edited, to: object.to, cc: object.cc, object }, {
		followers: post.visibility !== DIRECT,
		inboxes: [ ...new Set( [ ...recipients.map( sharedInboxOf ), ...await knownInboxes( context, post ) ] ) ],
	} );
};

/** Smaže poznámku – na její adrese zůstane 410. Soubory z ní zůstanou ještě den (smazat a přepsat), pak je smaže úklid. */
export const deleteNote = async function ( /** @type {Object} */ context, /** @type {Object} */ post )
{
	const { db, config, now } = context;

	if ( !isOwnNote( config, post.uri ) || post.kind !== KINDS.POST ) {
		throw new ApiError( 422, isOwnPost( config, post.uri ) ? 'Článek webu se maže ve WordPressu.' : 'Smazat jde jen vlastní příspěvek.' );
	}
	await send( context, [
		db.prepare( "UPDATE ap_posts SET kind = 'deleted', home = 0, data = '{}', liked = '', bookmarked = 0, pinned = 0, quote_of = '', quote_state = '', quote_auth = '' WHERE uri = ?1" ).bind( post.uri ),
		...forgetQuotesStatements( context, post.uri ),
		db.prepare( "DELETE FROM ap_posts WHERE boost_of = ?1 AND boost_of != ''" ).bind( post.uri ),
		db.prepare( "DELETE FROM ap_notifications WHERE post = ?1 AND post != ''" ).bind( post.uri ),
		db.prepare( "UPDATE ap_interactions SET deleted_at = ?2, content = '', summary = '', raw = '' WHERE id = ?1 AND deleted_at = 0" ).bind( post.uri, now ),
		db.prepare( 'DELETE FROM ap_edits WHERE post = ?1' ).bind( post.uri ),
		db.prepare( 'DELETE FROM ap_poll_votes WHERE post = ?1' ).bind( post.uri ),
		...pollEndStatements( context, post.uri, null ),
		...attachStatements( context, post.uri, [] ),
	], { '@context': CONTEXT, id: post.uri + '#delete', type: 'Delete', actor: config.actorId, to: post.data.to, cc: post.data.cc, object: { id: post.uri, type: 'Tombstone' } }, {
		followers: post.visibility !== DIRECT,
		inboxes: await knownInboxes( context, post ),
	} );
};

/** [2026-12-17] Připne vlastní příspěvek (poznámku i článek webu) na profil, nebo ho odepne */
export const pin = async function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Boolean} */ on )
{
	const { db, config, now } = context;

	if ( post.actor !== config.actorId || post.kind !== KINDS.POST || post.visibility === DIRECT ) {
		throw new ApiError( 422, 'Připnout jde jen vlastní příspěvek, který není soukromá zpráva.' );
	}
	if ( on === post.pinned > 0 ) {
		return;
	}
	if ( on && Number( ( await db.prepare( 'SELECT COUNT(*) AS total FROM ap_posts WHERE actor = ?1 AND pinned != 0' ).bind( config.actorId ).first() ).total ) >= MAX_PINNED ) {
		throw new ApiError( 422, `Připnout jde nejvýš ${ MAX_PINNED } příspěvků.` );
	}

	/** @type {Object} */
	const statement = db.prepare( 'UPDATE ap_posts SET pinned = ?2 WHERE uri = ?1' ).bind( post.uri, on ? now : 0 );

	if ( post.visibility === VISIBILITY.PRIVATE ) {
		await statement.run(); // jiné servery by si příspěvek pro sledující nestáhly
		return;
	}
	await send( context, [ statement ], { '@context': CONTEXT, id: `${ config.actorId }#pins/${ newPostId( now ) }`, type: on ? 'Add' : 'Remove', actor: config.actorId, to: [ PUBLIC_AUDIENCE ], cc: [ config.followers ], object: post.uri, target: config.featured }, { followers: true } );
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/activitypub/notes/<číslo>, /api/activitypub/following

/** @returns {Response} jednoduchá stránka poznámky pro prohlížeč (bez skriptů a stylů); [2026-12-17] jméno vede na přehled všech (mastodon-profile.js) */
const notePage = function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object} */ own )
{

	/** @type {String} */
	const name = own.profile.name || own.username;

	/** @type {String} */
	const language = post.data.language || 'cs';

	/** @type {String} */
	const time = isoOf( secondsOfPostId( post.id ) );

	/** @type {String} [2026-12-17] přílohy a anketa */
	const extras = ( post.data.attachments ?? [] ).map( ( { type, url, description, width, height } ) => type === 'image'
		? `\n<p><a href="${ escapeHtml( url ) }"><img src="${ escapeHtml( url ) }" alt="${ escapeHtml( description ) }"${ width && height ? ` width="${ Math.round( width * Math.min( 1, 600 / width ) ) }" height="${ Math.round( height * Math.min( 1, 600 / width ) ) }"` : '' }></a></p>`
		: `\n<p><${ type } src="${ escapeHtml( url ) }" controls preload="metadata" title="${ escapeHtml( description ) }"${ type === 'video' ? ' width="600"' : '' }></${ type }></p>` ).join( '' )
		+ ( post.data.poll ? `\n<ul>${ post.data.poll.options.map( ( option ) => `<li>${ escapeHtml( option.title ) } – ${ option.votes }</li>` ).join( '' ) }</ul>` : '' );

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
<header><p><a href="/${ PATHS.PROFILE }/">${ escapeHtml( name ) }</a> (@${ escapeHtml( own.username ) }@${ escapeHtml( context.config.host ) })</p></header>
${ post.inReplyTo !== '' ? `<p><a href="${ escapeHtml( post.inReplyTo ) }" rel="nofollow noopener">↩</a></p>\n` : '' }${ post.data.summary !== '' ? `<p><strong>${ escapeHtml( post.data.summary ) }</strong></p>\n` : '' }${ quoteFallback( post ) }${ post.data.content }${ extras }
<footer><p><time datetime="${ time }">${ escapeHtml( new Date( time ).toLocaleString( language, { timeZone: 'UTC' } ) ) } UTC</time>${ post.data.edited ? ` (<time datetime="${ escapeHtml( post.data.edited ) }">${ escapeHtml( new Date( post.data.edited ).toLocaleString( language, { timeZone: 'UTC' } ) ) } UTC</time>)` : '' }</p></footer>
</article>
</body>
</html>
`, { headers: {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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
	return machine ? jsonResponse( { '@context': NOTE_CONTEXT, ...noteDocument( context, post ) }, 200, headers, CONTENT_TYPE ) : notePage( context, post, await ownAccount( context ) );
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

/** @returns {Promise<Response>} [2026-12-17] GET /api/activitypub/featured – připnuté příspěvky (jen jejich adresy, ostatní servery si je stáhnou) */
export const handleFeaturedRequest = async function ( /** @type {Object} */ event, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const context = createContext( event, options );

	if ( !context ) {
		return notConfiguredResponse();
	}
	if ( event.request.method !== 'GET' && event.request.method !== 'HEAD' ) {
		return jsonResponse( { error: 'Kolekce se čte požadavkem GET.' }, 405, { Allow: 'GET, HEAD' } );
	}

	/** @type {Object|null} bez migrace 0012 nic připnuté není */
	const rows = await context.db.prepare( "SELECT uri FROM ap_posts WHERE actor = ?1 AND pinned != 0 AND kind = 'post' AND visibility IN ( 'public', 'unlisted' ) ORDER BY pinned DESC LIMIT ?2" ).bind( context.config.actorId, MAX_PINNED ).all().catch( () => null );

	/** @type {String[]} */
	const items = ( rows?.results ?? [] ).map( ( row ) => row.uri );

	return jsonResponse( { '@context': CONTEXT, id: context.config.featured, type: 'OrderedCollection', totalItems: items.length, orderedItems: items }, 200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' }, CONTENT_TYPE );
};
