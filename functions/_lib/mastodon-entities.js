/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – účty, příspěvky a oznámení z D1 jako objekty API Mastodonu
* (https://docs.joinmastodon.org/entities/; popis celku v mastodon.js).
*
* Aplikace jsou na tvar citlivé (Tusky příspěvek bez povinného pole vůbec neukáže), proto mají objekty všechna pole, i když
* k nim web nic nemá. Čísla záznamů jsou řetězce. Obsah je vyčištěný už v D1 (mastodon-store.js).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs, mastodon-more.test.mjs.
*/

import { API_LEVEL, PATHS } from './mastodon.js';
import { plainText } from './mastodon-html.js';
import { versionOf } from './mastodon-actions.js';
import { activeFilters, filterResults } from './mastodon-collections.js';
import { LIMITS as MEDIA_LIMITS, TYPES as MEDIA_TYPES, bucketOf, mediaEntity } from './mastodon-media.js';
import { NOTIFICATIONS, vapidPublicKey } from './mastodon-notify.js';
import { LIMITS as POLL_LIMITS, isExpired } from './mastodon-polls.js';
import { POLICIES, loadQuotes, quoteApproval, quoteStateOf } from './mastodon-quotes.js';
import { MAX_PINNED, accountIdOf, fetchAccount, findAccount, findAccounts, findPosts, isoOf, onDomainSql, ownAccount, secondsOfPostId } from './mastodon-store.js';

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

/** @returns {Promise<Object>} [2026-12-17] Account i s účtem, na který se přestěhoval (moved) – pro zobrazení profilu */
export const profileEntity = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{

	/** @type {String} */
	const target = account.profile.moved ?? '';

	/** @type {Object|null} */
	const moved = target === '' || target === account.actor ? null : target === context.config.actorId ? await ownAccount( context )
		: await findAccount( context, target ) ?? await fetchAccount( context, target ).catch( () => null );

	return { ...accountEntity( context, account ), ...moved ? { moved: accountEntity( context, moved ) } : {} };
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
			quote_policy: POLICIES.PUBLIC, // [2026-12-17]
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

/** @returns {Object} MediaAttachment; vlastní přílohy mají číslo z ap_media (aplikace s nimi při úpravě pracuje dál) */
const attachmentEntity = ( /** @type {Object} */ attachment, /** @type {Number} */ index, /** @type {Object} */ post ) => mediaEntity( attachment, String( attachment.id ?? `${ post.id }${ index }` ) );

/**
* Poll. Po hlasování (a u vlastní ankety vždy) aplikace místo tlačítek ukáže výsledky.
*
* @param {Number[]} votes vlastní hlasy (pořadí možností)
* @returns {Object}
*/
const pollEntity = function ( /** @type {Object} */ context, /** @type {Object} */ post, votes )
{
	const { poll } = post.data;

	/** @type {Boolean} */
	const expired = isExpired( poll, context.now );

	return {
		id: String( post.id ),
		expires_at: poll.expires || null,
		expired,
		multiple: poll.multiple,
		votes_count: poll.votes,
		voters_count: poll.voters,
		voted: post.actor === context.config.actorId || votes.length > 0,
		own_votes: votes,
		options: poll.options.map( ( option ) => ( { title: option.title, votes_count: poll.hideTotals && !expired ? null : option.votes } ) ),
		emojis: [],
	};
};

/**
* Příspěvky jako Status – účty, sdílené a [2026-12-17] citované příspěvky se k nim načtou najednou.
*
* @param {Object[]} posts z selectPosts()
* @returns {Promise<Object>} { statuses (bez sdílení, jejichž příspěvek v D1 není), missing: adresy chybějících sdílených příspěvků }
*/
export const statusEntities = async function ( /** @type {Object} */ context, posts )
{

	/** @type {Map<String, Object>} */
	const targets = await findPosts( context, posts.map( ( post ) => post.boostOf ) );

	/** @type {Object} [2026-12-17] */
	const quotes = await loadQuotes( context, [ ...posts, ...targets.values() ] );

	/** @type {Object[]} */
	const all = [ ...posts, ...targets.values(), ...quotes.quoted.values() ];

	/** @type {Map<String, Object>} */
	const accounts = await accountsOf( context, [ ...new Set( all.flatMap( ( post ) => [ post.actor, post.parentActor, ...( post.data.mentions ?? [] ).map( ( mention ) => mention.actor ) ] ) ) ].filter( Boolean ) );

	/** @type {Object[]} [2026-12-17] */
	const filters = await activeFilters( context );

	/** @type {String[]} cizí ankety – mohl v nich účet hlasovat */
	const polls = all.filter( ( post ) => post.data.poll && post.actor !== context.config.actorId ).map( ( post ) => post.uri );

	/** @type {Object[]} */
	const votes = polls.length ? ( await context.db.prepare( 'SELECT post, choice FROM ap_poll_votes WHERE actor = ?1 AND post IN ( SELECT value FROM json_each( ?2 ) ) ORDER BY choice' ).bind( context.config.actorId, JSON.stringify( polls ) ).all() ).results : [];

	/** @returns {Promise<Object|null>} [2026-12-17] Quote; u příspěvku, který je sám citovaný (nested), jen ShallowQuote */
	const quoteOf = async ( /** @type {Object} */ post, /** @type {Boolean} */ nested ) => {

		/** @type {Object|null} */
		const quote = quoteStateOf( post, quotes );

		return quote && nested ? { state: quote.state, quoted_status_id: quote.post ? String( quote.post.id ) : null }
			: quote ? { state: quote.state, quoted_status: quote.post ? await statusOf( quote.post, true ) : null } : null;
	};

	/** @returns {Promise<Object|null>} */
	const statusOf = async ( /** @type {Object} */ post, /** @type {Boolean} */ nested = false ) => {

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
			poll: data.poll ? pollEntity( context, post, votes.filter( ( row ) => row.post === post.uri ).map( ( row ) => Number( row.choice ) ) ) : null,
			replies_count: post.replies,
			reblogs_count: post.boosts,
			favourites_count: post.likes,
			quotes_count: post.quotes,
			quote: await quoteOf( post, nested ),
			quote_approval: quoteApproval( context.config, post, account, quotes.relations.get( post.actor ) ),
			favourited: post.liked !== '',
			reblogged: post.boostId !== null,
			bookmarked: post.bookmarked,
			muted: post.muted,
			pinned: post.actor === context.config.actorId && post.pinned > 0,
			filtered: post.actor === context.config.actorId ? [] : filterResults( filters, post ),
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
		'SELECT asked.value AS actor, f.state, f.boosts, f.notify, EXISTS ( SELECT 1 FROM ap_followers WHERE actor = asked.value ) AS follower, r.*, '
		+ `EXISTS ( SELECT 1 FROM ap_domain_blocks banned WHERE ${ onDomainSql( 'asked.value', 'banned.domain' ) } ) AS banned `
		+ 'FROM json_each( ?1 ) asked LEFT JOIN ap_following f ON f.actor = asked.value LEFT JOIN ( SELECT actor AS related, blocked, blocked_by, muted, mute_notifications, mute_until, note FROM ap_relations ) r ON r.related = asked.value'
	).bind( JSON.stringify( accounts.map( ( account ) => account.actor ) ) ).all();

	/** @type {Map<String, Object>} */
	const rows = new Map( results.map( ( row ) => [ row.actor, row ] ) );

	return accounts.map( ( account ) => {

		/** @type {Object|undefined} */
		const row = rows.get( account.actor );

		/** @type {Boolean} ztlumení mohlo mezitím vypršet */
		const muting = Number( row?.muted ?? 0 ) === 1 && ( Number( row.mute_until ) === 0 || Number( row.mute_until ) > context.now );

		return {
			id: String( account.id ),
			following: row?.state === 'accepted',
			requested: row?.state === 'requested',
			showing_reblogs: row?.state === 'accepted' && Number( row.boosts ) === 1,
			notifying: row?.state === 'accepted' && Number( row.notify ) === 1,
			languages: null,
			followed_by: Number( row?.follower ?? 0 ) === 1,
			requested_by: false,
			blocking: Number( row?.blocked ?? 0 ) === 1,
			blocked_by: Number( row?.blocked_by ?? 0 ) === 1,
			muting,
			muting_notifications: muting && Number( row.mute_notifications ) === 1,
			domain_blocking: Number( row?.banned ?? 0 ) === 1,
			endorsed: false,
			note: row?.note ?? '',
		};
	} );
};

/** @type {Set<String>} [2026-12-17] druhy oznámení, které se seskupují */
const GROUPED = new Set( [ NOTIFICATIONS.FAVOURITE, NOTIFICATIONS.REBLOG, NOTIFICATIONS.FOLLOW ] );

/** @type {Number} [2026-12-17] s – oznámení stejného druhu k jednomu příspěvku z jednoho takového úseku jsou jedna skupina */
export const GROUP_SECONDS = 43200;

/** @returns {String} [2026-12-17] klíč skupiny: druh-příspěvek-úsek, jinak ungrouped-číslo (grouped = druhy, které chce aplikace seskupit; null = všechny) */
export const groupKeyOf = ( /** @type {Object} */ row, /** @type {Number|undefined} */ postId, /** @type {String[]|null} */ grouped = null ) => GROUPED.has( row.type ) && ( grouped?.includes( row.type ) ?? true )
	? `${ row.type }-${ postId ?? 0 }-${ Math.floor( Number( row.created_at ) / GROUP_SECONDS ) }` : `ungrouped-${ row.id }`;

/**
* [2026-12-17] GroupedNotificationsResults – účty a příspěvky zvlášť, oznámení na ně odkazují čísly.
*
* @param {Object[]} rows řádky ap_notifications od nejnovějšího
* @param {String[]|null} grouped druhy, které chce aplikace seskupit
* @returns {Promise<Object>}
*/
export const groupedNotificationsEntity = async function ( /** @type {Object} */ context, rows, grouped = null )
{

	/** @type {Object[]} */
	const notifications = await notificationEntities( context, rows );

	/** @type {Map<String, Object>} */
	const groups = new Map();

	for ( const notification of notifications ) {

		/** @type {String} */
		const key = groupKeyOf( rows.find( ( row ) => String( row.id ) === notification.id ), notification.status ? Number( notification.status.id ) : undefined, grouped );

		/** @type {Object} */
		const group = groups.get( key ) ?? {
			group_key: key,
			notifications_count: 0,
			type: notification.type,
			most_recent_notification_id: Number( notification.id ), // číslo – jako Mastodon
			page_min_id: '',
			page_max_id: notification.id,
			latest_page_notification_at: notification.created_at,
			sample_account_ids: [],
			...notification.status ? { status_id: notification.status.id } : {},
		};

		group.notifications_count++;
		group.page_min_id = notification.id;
		if ( group.sample_account_ids.length < 8 && !group.sample_account_ids.includes( notification.account.id ) ) {
			group.sample_account_ids.push( notification.account.id );
		}
		groups.set( key, group );
	}
	return {
		accounts: [ ...new Map( notifications.map( ( { account } ) => [ account.id, account ] ) ).values() ],
		statuses: [ ...new Map( notifications.filter( ( { status } ) => status ).map( ( { status } ) => [ status.id, status ] ) ).values() ],
		notification_groups: [ ...groups.values() ],
	};
};

/** @returns {Promise<Object[]>} Notification – oznámení o příspěvku, který už v D1 není, se vynechá */
export const notificationEntities = async function ( /** @type {Object} */ context, /** @type {Object[]} */ rows )
{

	/** @type {Map<String, Object>} */
	const posts = await findPosts( context, rows.map( ( row ) => row.post ) );

	/** @type {Map<String, Object>} */
	const statuses = new Map( ( await statusEntities( context, [ ...posts.values() ] ) ).statuses.map( ( status ) => [ status.uri, status ] ) );

	/** @type {Map<String, Object>} */
	const accounts = await accountsOf( context, rows.map( ( row ) => row.actor ) ); // u konce vlastní ankety je to účet webu

	return rows.filter( ( row ) => accounts.has( row.actor ) && ( row.post === '' || statuses.has( row.post ) ) ).map( ( row ) => ( {
		id: String( row.id ),
		type: row.type,
		created_at: isoOf( Number( row.created_at ) ),
		group_key: groupKeyOf( row, posts.get( row.post )?.id ),
		account: accountEntity( context, accounts.get( row.actor ) ),
		...row.post !== '' ? { status: statuses.get( row.post ) } : {},
	} ) );
};

/** @returns {Object[]} [2026-12-17] StatusEdit – předchozí verze (řádky ap_edits od nejstarší) a současná */
export const historyEntities = async function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object[]} */ rows )
{

	/** @type {Object|undefined} */
	const account = ( await accountsOf( context, [ post.actor ] ) ).get( post.actor );

	/** @type {Object[]} */
	const versions = [
		...rows.map( ( row ) => ( { data: JSON.parse( row.data ), time: isoOf( Number( row.created_at ) ) } ) ),
		{ data: versionOf( post.data ), time: post.data.edited || isoOf( secondsOfPostId( post.id ) ) },
	];

	return account ? versions.map( ( { data, time } ) => ( {
		content: data.content,
		spoiler_text: data.summary,
		sensitive: data.sensitive,
		created_at: time,
		account: accountEntity( context, account ),
		media_attachments: data.attachments.map( ( attachment, index ) => attachmentEntity( attachment, index, post ) ),
		...data.poll ? { poll: { options: data.poll.options } } : {},
		emojis: emojiEntities( data.emojis ),
	} ) ) : [];
};

/** @returns {Object} společné limity (configuration) pro obě podoby údajů o serveru; bez bucketu R2 web soubory nepřijímá */
const configurationOf = function ( /** @type {Object} */ context, /** @type {Number} */ characters )
{

	/** @type {Boolean} */
	const media = bucketOf( context.env ) !== null;

	return {
		accounts: { max_featured_tags: 0, max_pinned_statuses: MAX_PINNED },
		statuses: { max_characters: characters, max_media_attachments: media ? MEDIA_LIMITS.ATTACHMENTS : 0, characters_reserved_per_url: 23 },
		media_attachments: {
			supported_mime_types: media ? Object.keys( MEDIA_TYPES ) : [],
			image_size_limit: media ? MEDIA_LIMITS.IMAGE_BYTES : 0,
			image_matrix_limit: MEDIA_LIMITS.PIXELS,
			video_size_limit: media ? MEDIA_LIMITS.VIDEO_BYTES : 0,
			video_frame_rate_limit: 120,
			video_matrix_limit: 8294400,
			description_limit: MEDIA_LIMITS.DESCRIPTION,
		},
		polls: { max_options: POLL_LIMITS.OPTIONS, max_characters_per_option: POLL_LIMITS.CHARACTERS, min_expiration: POLL_LIMITS.MIN_SECONDS, max_expiration: POLL_LIMITS.MAX_SECONDS },
		translation: { enabled: false },
	};
};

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
		configuration: configurationOf( context, characters ),
		contact_account: accountEntity( context, own ),
		rules: [],
	};
};

/** @type {Object} [2026-12-17] časové osy ukazuje web jen přihlášeným */
const TIMELINES_ACCESS = Object.freeze( Object.fromEntries( [ 'live_feeds', 'hashtag_feeds', 'trending_link_feeds' ].map( ( name ) => [ name, { local: 'authenticated', remote: 'authenticated' } ] ) ) );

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
		configuration: { ...configurationOf( context, characters ), urls: {}, limited_federation: false, timelines_access: TIMELINES_ACCESS, vapid: { public_key: await vapidPublicKey( context ) } },
		registrations: { enabled: false, approval_required: false, message: null, url: null },
		api_versions: { mastodon: API_LEVEL }, // [2026-12-17] dřív nic
		contact: { email: '', account: accountEntity( context, own ) },
		rules: [],
	};
};

/** @returns {Object} StatusSource – text vlastní poznámky (znovunapsání smazané) */
export const sourceEntity = ( /** @type {Object} */ post ) => ( { id: String( post.id ), text: post.data.text ?? plainText( post.data.content ), spoiler_text: post.data.summary ?? '' } );
