/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – účty, příspěvky a oznámení z D1 jako objekty API Mastodonu
* (https://docs.joinmastodon.org/entities/; popis celku v mastodon.js).
*
* Aplikace jsou na tvar citlivé (Tusky příspěvek bez povinného pole vůbec neukáže), proto mají objekty všechna pole, i když
* k nim web nic nemá. Čísla záznamů jsou řetězce. Obsah je vyčištěný už v D1 (mastodon-store.js).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs.
*/

import { PATHS } from './mastodon.js';
import { plainText } from './mastodon-html.js';
import { accountIdOf, findAccounts, findPosts, isoOf, ownAccount, secondsOfPostId } from './mastodon-store.js';

/** @returns {Object[]} vlastní emoji */
const emojiEntities = ( /** @type {Object[]} */ emojis = [] ) => emojis.map( ( emoji ) => ( { shortcode: emoji.shortcode, url: emoji.url, static_url: emoji.url, visible_in_picker: false } ) );

/** @returns {String} adresa účtu v aplikaci: jméno (účet webu) nebo jméno@doména */
const acctOf = ( /** @type {Object} */ account ) => account.username + ( account.domain !== '' ? '@' + account.domain : '' );

/** @returns {Object} Account */
export const accountEntity = function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	const { profile, counts } = account;

	/** @type {String} */
	const blank = `${ context.config.origin }/${ PATHS.BLANK_IMAGE }`;

	return {
		id: String( account.id ),
		username: account.username,
		acct: acctOf( account ),
		display_name: profile.name ?? '',
		locked: profile.locked === true,
		bot: profile.bot === true,
		group: profile.group === true,
		discoverable: profile.discoverable === true,
		indexable: false,
		noindex: false,
		created_at: profile.created || isoOf( account.createdAt ),
		note: profile.note ?? '',
		url: profile.url || account.actor,
		uri: account.actor,
		avatar: profile.avatar || blank,
		avatar_static: profile.avatar || blank,
		header: profile.header || blank,
		header_static: profile.header || blank,
		followers_count: counts.followers ?? 0,
		following_count: counts.following ?? 0,
		statuses_count: counts.statuses ?? 0,
		last_status_at: account.lastPostId ? isoOf( secondsOfPostId( account.lastPostId ) ).slice( 0, 10 ) : null,
		hide_collections: true,
		emojis: emojiEntities( profile.emojis ),
		fields: ( profile.fields ?? [] ).map( ( field ) => ( { name: field.name, value: field.value, verified_at: null } ) ),
		roles: [],
	};
};

/** @returns {Promise<Object>} CredentialAccount – účet webu s výchozím nastavením psaní */
export const credentialEntity = async function ( /** @type {Object} */ context )
{

	/** @type {Object} */
	const own = await ownAccount( context );

	return {
		...accountEntity( context, own ),
		source: {
			privacy: 'public',
			sensitive: false,
			language: null,
			note: plainText( own.profile.note ),
			fields: own.profile.fields.map( ( field ) => ( { name: field.name, value: plainText( field.value ), verified_at: null } ) ),
			follow_requests_count: 0,
			hide_collections: true,
			discoverable: own.profile.discoverable,
			indexable: false,
		},
		role: { id: '-99', name: '', color: '', permissions: '0', highlighted: false },
	};
};

/** @returns {Promise<Map<String, Object>>} účty (i účet webu) podle adresy profilu */
const accountsOf = async function ( /** @type {Object} */ context, /** @type {String[]} */ actors )
{

	/** @type {Map<String, Object>} */
	const accounts = await findAccounts( context, actors.filter( ( actor ) => actor !== context.config.actorId ) );

	if ( actors.includes( context.config.actorId ) ) {
		accounts.set( context.config.actorId, await ownAccount( context ) );
	}
	return accounts;
};

/** @returns {Object} MediaAttachment */
const attachmentEntity = function ( /** @type {Object} */ attachment, /** @type {Number} */ index, /** @type {Object} */ post )
{

	/** @type {Object} */
	const size = attachment.width && attachment.height ? { width: attachment.width, height: attachment.height, size: `${ attachment.width }x${ attachment.height }`, aspect: attachment.width / attachment.height } : null;

	return {
		id: `${ post.id }${ index }`,
		type: attachment.type,
		url: attachment.url,
		preview_url: attachment.preview || null,
		remote_url: attachment.url,
		preview_remote_url: null,
		text_url: null,
		meta: size ? { original: size, small: size } : {},
		description: attachment.description || null,
		blurhash: attachment.blurhash || null,
	};
};

/** @returns {Object} Poll – jen k prohlížení: hlasování web neposílá, voted proto schová tlačítka a ukáže výsledky */
const pollEntity = ( /** @type {Object} */ poll, /** @type {Object} */ post, /** @type {Number} */ now ) => ( {
	id: String( post.id ),
	expires_at: poll.expires || null,
	expired: poll.expires !== '' && Date.parse( poll.expires ) <= now * 1000,
	multiple: poll.multiple,
	votes_count: poll.votes,
	voters_count: poll.voters,
	voted: true,
	own_votes: [],
	options: poll.options.map( ( option ) => ( { title: option.title, votes_count: option.votes } ) ),
	emojis: [],
} );

/**
* Příspěvky jako Status – účty a sdílené příspěvky se k nim načtou najednou.
*
* @param {Object[]} posts z selectPosts()
* @returns {Promise<Object>} { statuses (bez sdílení, jejichž příspěvek v D1 není), missing: adresy chybějících sdílených příspěvků }
*/
export const statusEntities = async function ( /** @type {Object} */ context, posts )
{

	/** @type {Map<String, Object>} */
	const targets = await findPosts( context, posts.map( ( post ) => post.boostOf ) );

	/** @type {Object[]} */
	const all = [ ...posts, ...targets.values() ];

	/** @type {Map<String, Object>} */
	const accounts = await accountsOf( context, [ ...new Set( all.flatMap( ( post ) => [ post.actor, post.parentActor, ...( post.data.mentions ?? [] ).map( ( mention ) => mention.actor ) ] ) ) ].filter( Boolean ) );

	/** @returns {Promise<Object|null>} */
	const statusOf = async ( /** @type {Object} */ post ) => {

		/** @type {Object|undefined} */
		const account = accounts.get( post.actor );

		if ( !account ) {
			return null;
		}
		const { data } = post;

		return {
			id: String( post.id ),
			uri: post.uri,
			url: data.url || post.uri,
			created_at: isoOf( secondsOfPostId( post.id ) ),
			edited_at: data.edited || null,
			account: accountEntity( context, account ),
			content: data.content ?? '',
			spoiler_text: data.summary ?? '',
			sensitive: data.sensitive === true,
			visibility: post.visibility,
			language: data.language || null,
			in_reply_to_id: post.parentId !== null ? String( post.parentId ) : null,
			in_reply_to_account_id: post.parentActor !== '' ? String( accounts.get( post.parentActor )?.id ?? await accountIdOf( post.parentActor ) ) : null,
			reblog: null,
			application: null,
			media_attachments: ( data.attachments ?? [] ).map( ( attachment, index ) => attachmentEntity( attachment, index, post ) ),
			mentions: ( data.mentions ?? [] ).map( ( mention ) => {

				/** @type {Object} */
				const mentioned = accounts.get( mention.actor ) ?? { ...mention, domain: new URL( mention.actor ).host, profile: {} };

				return { id: String( mention.id ), username: mentioned.username, acct: acctOf( mentioned ), url: mentioned.profile.url || mention.actor };
			} ),
			tags: ( data.tags ?? [] ).map( ( name ) => ( { name, url: `${ context.config.origin }/#${ encodeURIComponent( name ) }` } ) ),
			emojis: emojiEntities( data.emojis ),
			card: null,
			poll: data.poll ? pollEntity( data.poll, post, context.now ) : null,
			replies_count: post.replies,
			reblogs_count: post.boosts,
			favourites_count: post.likes,
			favourited: post.liked !== '',
			reblogged: post.boostId !== null,
			bookmarked: post.bookmarked,
			muted: false,
			pinned: false,
			filtered: [],
			...data.text !== undefined ? { text: data.text } : {},
		};
	};

	/** @type {String[]} */
	const missing = [];

	/** @type {Object[]} */
	const statuses = [];

	for ( const post of posts ) {
		if ( post.boostOf === '' ) {
			statuses.push( await statusOf( post ) );
			continue;
		}

		/** @type {Object|undefined} */
		const target = targets.get( post.boostOf );

		/** @type {Object|null} */
		const reblog = target ? await statusOf( target ) : null;

		if ( !reblog ) {
			if ( post.attempts < 3 ) {
				missing.push( post.boostOf );
			}
			continue;
		}

		/** @type {Object|undefined} */
		const account = accounts.get( post.actor );

		statuses.push( account ? { ...reblog, id: String( post.id ), uri: post.uri, created_at: isoOf( secondsOfPostId( post.id ) ), account: accountEntity( context, account ), reblog } : null );
	}
	return { statuses: statuses.filter( Boolean ), missing: [ ...new Set( missing ) ] };
};

/** @returns {Promise<Object[]>} Relationship k účtům (ve stejném pořadí) */
export const relationshipEntities = async function ( /** @type {Object} */ context, /** @type {Object[]} */ accounts )
{

	/** @type {Object} */
	const { results } = await context.db.prepare(
		'SELECT value AS actor, ( SELECT state FROM ap_following WHERE actor = value ) AS state, ( SELECT boosts FROM ap_following WHERE actor = value ) AS boosts, '
		+ 'EXISTS ( SELECT 1 FROM ap_followers WHERE actor = value ) AS follower FROM json_each( ?1 )'
	).bind( JSON.stringify( accounts.map( ( account ) => account.actor ) ) ).all();

	/** @type {Map<String, Object>} */
	const rows = new Map( results.map( ( row ) => [ row.actor, row ] ) );

	return accounts.map( ( account ) => {

		/** @type {Object|undefined} */
		const row = rows.get( account.actor );

		return {
			id: String( account.id ),
			following: row?.state === 'accepted',
			requested: row?.state === 'requested',
			showing_reblogs: row?.state === 'accepted' && Number( row.boosts ) === 1,
			notifying: false,
			languages: null,
			followed_by: Number( row?.follower ?? 0 ) === 1,
			requested_by: false,
			blocking: false,
			blocked_by: false,
			muting: false,
			muting_notifications: false,
			domain_blocking: false,
			endorsed: false,
			note: '',
		};
	} );
};

/** @returns {Promise<Object[]>} Notification – oznámení o příspěvku, který už v D1 není, se vynechá */
export const notificationEntities = async function ( /** @type {Object} */ context, /** @type {Object[]} */ rows )
{

	/** @type {Map<String, Object>} */
	const posts = await findPosts( context, rows.map( ( row ) => row.post ) );

	/** @type {Map<String, Object>} */
	const statuses = new Map( ( await statusEntities( context, [ ...posts.values() ] ) ).statuses.map( ( status ) => [ status.uri, status ] ) );

	/** @type {Map<String, Object>} */
	const accounts = await findAccounts( context, rows.map( ( row ) => row.actor ) );

	return rows.filter( ( row ) => accounts.has( row.actor ) && ( row.post === '' || statuses.has( row.post ) ) ).map( ( row ) => ( {
		id: String( row.id ),
		type: row.type,
		created_at: isoOf( Number( row.created_at ) ),
		group_key: `ungrouped-${ row.id }`,
		account: accountEntity( context, accounts.get( row.actor ) ),
		...row.post !== '' ? { status: statuses.get( row.post ) } : {},
	} ) );
};

/** @returns {Object} společné limity (configuration) pro obě podoby údajů o serveru */
const configurationOf = ( /** @type {Number} */ characters ) => ( {
	accounts: { max_featured_tags: 0, max_pinned_statuses: 0 },
	statuses: { max_characters: characters, max_media_attachments: 0, characters_reserved_per_url: 23 },
	media_attachments: { supported_mime_types: [], image_size_limit: 0, image_matrix_limit: 0, video_size_limit: 0, video_frame_rate_limit: 0, video_matrix_limit: 0, description_limit: 1500 },
	polls: { max_options: 0, max_characters_per_option: 50, min_expiration: 300, max_expiration: 2629746 },
	translation: { enabled: false },
} );

/** @returns {Promise<Object>} V1::Instance */
export const instanceV1Entity = async function ( /** @type {Object} */ context, /** @type {String} */ version, /** @type {Number} */ characters )
{

	/** @type {Object} */
	const own = await ownAccount( context );

	return {
		uri: context.config.host,
		title: context.config.siteName,
		short_description: plainText( own.profile.note ),
		description: own.profile.note,
		email: '',
		version,
		urls: {},
		stats: { user_count: 1, status_count: own.counts.statuses, domain_count: 1 },
		thumbnail: own.profile.avatar || null,
		languages: [ 'cs' ],
		registrations: false,
		approval_required: false,
		invites_enabled: false,
		max_toot_chars: characters,
		configuration: configurationOf( characters ),
		contact_account: accountEntity( context, own ),
		rules: [],
	};
};

/** @returns {Promise<Object>} Instance (v2) */
export const instanceV2Entity = async function ( /** @type {Object} */ context, /** @type {String} */ version, /** @type {Number} */ characters )
{

	/** @type {Object} */
	const own = await ownAccount( context );

	return {
		domain: context.config.host,
		title: context.config.siteName,
		version,
		source_url: context.config.origin,
		description: plainText( own.profile.note ),
		usage: { users: { active_month: 1 } },
		thumbnail: { url: own.profile.avatar || `${ context.config.origin }/${ PATHS.BLANK_IMAGE }` },
		icon: [],
		languages: [ 'cs' ],
		configuration: { ...configurationOf( characters ), urls: {}, vapid: { public_key: '' } },
		registrations: { enabled: false, approval_required: false, message: null, url: null },
		api_versions: {},
		contact: { email: '', account: accountEntity( context, own ) },
		rules: [],
	};
};

/** @returns {Object} StatusSource – text vlastní poznámky (znovunapsání smazané) */
export const sourceEntity = ( /** @type {Object} */ post ) => ( { id: String( post.id ), text: post.data.text ?? plainText( post.data.content ), spoiler_text: post.data.summary ?? '' } );
