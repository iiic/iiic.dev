/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – účty a příspěvky v D1 (ap_accounts, ap_posts; migrace
* migrations/0011_ddt_mastodon_api.sql, [2026-12-17] 0012_ddt_mastodon_more.sql, 0013_ddt_mastodon_quotes.sql), jejich
* stahování z jiných serverů a úklid starých (popis celku v mastodon.js).
*
* Co v D1 je:
* - ap_accounts: účty, které se v aplikaci ukazují. Účet ze zmínky nebo z příchozí aktivity je zpočátku jen „vizitka“
*   (fetched_at = 0) – celý profil se stáhne, až když si ho v aplikaci někdo otevře nebo ho web začne sledovat.
* - ap_posts: příspěvky sledovaných účtů a odpovědi ze schránky, příspěvky stažené kvůli vláknu nebo sdílení, vlastní
*   poznámky, sdílení a články webu. Články se načítají ze souborů exportu (activitypub/objects/…) podle ap_objects, když
*   jsou potřeba (loadOwnArticles()).
* Obsah se čistí už při ukládání (mastodon-html.js) – do aplikace jde tak, jak je v D1.
*
* Dokument z jiného serveru platí jen pro objekty z jeho domény: ID příspěvku i autora musí být ze stejné adresy, ze které
* se stáhl (fetchDocument() a noteOf()).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs.
*/

import { ACTOR_FILE, PUBLIC_IDS, VISIBILITY, assetJson, cleanUrl, fetchDocument, idOf, idsOf, isOwnObject, limitedText, originOf, typesOf, visibilityOf } from './activitypub.js';
import { ApiError } from './mastodon.js';
import { escapeHtml, plainText, sanitizeHtml } from './mastodon-html.js';

/** @type {String} viditelnost „jen zmínění“ – navíc proti VISIBILITY z activitypub.js (tam patří do private) */
export const DIRECT = 'direct';

/** @type {Object} druhy řádků ap_posts.kind */
export const KINDS = Object.freeze( {
	POST: 'post',
	BOOST: 'boost',
	DELETED: 'deleted',
} );

/**
* [2026-12-17] Stav citace (ap_posts.quote_state, '' = příspěvek nic necituje). Stejné hodnoty má API Mastodonu, jen LEGACY je
* navíc: starší druh citace (Misskey, Fedibird…), u kterého se autor citovaného příspěvku na souhlas neptá.
*
* @type {Object}
*/
export const QUOTES = Object.freeze( {
	PENDING: 'pending', // čeká na souhlas autora, nebo se souhlas ještě neověřil
	LEGACY: 'legacy',
	ACCEPTED: 'accepted',
	REJECTED: 'rejected',
	REVOKED: 'revoked',
	DELETED: 'deleted', // citovaný příspěvek autor smazal
} );

/** @type {Set<String>} typy účtů */
const ACTOR_TYPES = new Set( [ 'Person', 'Organization', 'Service', 'Application', 'Group' ] );

/** @type {Set<String>} typy objektů, které se ukazují jako příspěvek (kromě Note a Question s názvem a odkazem) */
const POST_TYPES = new Set( [ 'Note', 'Question', 'Article', 'Page', 'Video', 'Audio', 'Image', 'Event' ] );

/** @type {Object<String, Number>} nejvýš položek u příspěvku a profilu */
const LIMITS = Object.freeze( { MENTIONS: 50, TAGS: 50, EMOJIS: 50, ATTACHMENTS: 16, FIELDS: 20, OPTIONS: 20 } );

/** @type {Number} sekund, po kterých se profil při zobrazení v aplikaci obnoví (i s počty) */
export const ACCOUNT_REFRESH_SECONDS = 86400;

/** @type {Number} sekund, po kterých se při zobrazení profilu znovu načtou jeho poslední příspěvky */
export const OUTBOX_REFRESH_SECONDS = 1800;

/** @type {Number} připnutých příspěvků na profilu (vlastních i stažených z cizího) */
export const MAX_PINNED = 5;

/** @type {Number} cizí příspěvky starší (podle přijetí) se mažou, když k nim nic neváže */
export const RETENTION_SECONDS = 60 * 86400;

/** @type {Number} řádků smazaných jedním úklidem (limit zápisů D1) */
const PURGE_LIMIT = 500;

/** @type {Number} článků webu načtených najednou */
const ARTICLES_LIMIT = 10;

/** @returns {Promise<Uint8Array>} otisk adresy */
const digest = async ( /** @type {String} */ text ) => new Uint8Array( await crypto.subtle.digest( 'SHA-256', new TextEncoder().encode( text ) ) );

/** @returns {Promise<Number>} číslo účtu v API – 48 bitů otisku adresy profilu (v JS i SQLite přesné) */
export const accountIdOf = async ( /** @type {String} */ actor ) => ( await digest( actor ) ).slice( 0, 6 ).reduce( ( number, byte ) => number * 256 + byte, 0 ) || 1;

/** @returns {Promise<Number>} číslo příspěvku – čas zveřejnění × 1 000 000 + otisk adresy (řazení podle čísla = podle času) */
export const postIdOf = async ( /** @type {String} */ uri, /** @type {Number} */ seconds ) => seconds * 1000000 + ( await digest( uri ) ).slice( 0, 6 ).reduce( ( number, byte ) => number * 256 + byte, 0 ) % 1000000;

/** @returns {Number} sekundy z čísla příspěvku */
export const secondsOfPostId = ( /** @type {Number} */ id ) => Math.floor( id / 1000000 );

/** @returns {String} ISO 8601 s milisekundami (tvar Mastodonu) */
export const isoOf = ( /** @type {Number} */ seconds ) => new Date( seconds * 1000 ).toISOString();

/** @returns {Number} čas z dokumentu v sekundách – neplatný nebo budoucí = teď */
const secondsOf = function ( /** @type {*} */ value, /** @type {Number} */ now )
{

	/** @type {Number} */
	const seconds = Math.floor( Date.parse( typeof value === 'string' ? value : '' ) / 1000 );

	return seconds > 0 && seconds < now ? seconds : now;
};

/** @returns {Boolean} poznámka nebo sdílení z aplikace (api/activitypub/notes/<číslo>) */
export const isOwnNote = ( /** @type {Object} */ config, /** @type {String} */ uri ) => typeof uri === 'string' && uri.startsWith( config.notesPrefix ) && /^\d{1,16}$/.test( uri.slice( config.notesPrefix.length ) );

/** @returns {Boolean} vlastní příspěvek – poznámka nebo článek webu */
export const isOwnPost = ( /** @type {Object} */ config, /** @type {String} */ uri ) => isOwnNote( config, uri ) || isOwnObject( config, uri );

/** @returns {Object} JSON ze sloupce, {} = poškozený */
const parsed = function ( /** @type {*} */ text )
{
	try {
		return JSON.parse( String( text ) ) ?? {};
	} catch {
		return {};
	}
};

/** @returns {String} řetězec do délky */
const limited = ( /** @type {*} */ value, /** @type {Number} */ length ) => typeof value === 'string' ? value.trim().slice( 0, length ) : '';

/** @returns {Array} hodnota jako pole */
const listOf = ( /** @type {*} */ value ) => Array.isArray( value ) ? value : value === undefined || value === null ? [] : [ value ];

/** @returns {String} adresa z url / href (řetězec, objekt nebo pole; z více odkazů přednostně stránka HTML) */
const linkOf = function ( /** @type {*} */ value )
{

	/** @type {Array} */
	const links = listOf( value );

	/** @type {*} */
	const link = links.find( ( item ) => item?.mediaType === 'text/html' ) ?? links[ 0 ];

	return cleanUrl( typeof link === 'string' ? link : link?.href ?? link?.url ?? '' );
};

/** @returns {Object[]} vlastní emoji z tag: [ { shortcode, url } ] */
const emojisOf = ( /** @type {Object} */ document ) => listOf( document.tag ).filter( ( tag ) => typesOf( tag ).includes( 'Emoji' ) )
	.map( ( tag ) => ( { shortcode: limited( tag.name, 100 ).replace( /^:|:$/g, '' ), url: linkOf( tag.icon ) } ) )
	.filter( ( emoji ) => /^[\p{L}\p{N}_-]+$/u.test( emoji.shortcode ) && emoji.url !== '' ).slice( 0, LIMITS.EMOJIS );

/** @returns {String} SQL: doména serveru (i s portem) z adresy ve sloupci nebo parametru */
export const hostSql = function ( /** @type {String} */ column )
{

	/** @type {String} adresa za https:// */
	const address = `substr( ${ column }, instr( ${ column }, '://' ) + 3 )`;

	return `substr( ${ address }, 1, instr( ${ address } || '/', '/' ) - 1 )`;
};

/** @returns {String} podmínka SQL: server z adresy je doména domain (výraz SQL) nebo její subdoména */
export const onDomainSql = ( /** @type {String} */ column, /** @type {String} */ domain ) => `( ${ hostSql( column ) } = ${ domain } OR substr( ${ hostSql( column ) }, -length( ${ domain } ) - 1 ) = '.' || ${ domain } )`;

/**
* Podmínka SQL, že účet ani jeho server nejsou zablokované a účet není ztlumený. Vyřazuje se až při čtení – po odblokování se
* příspěvky a oznámení zase ukážou. (LIKE se nehodí, D1 bere vzor nejvýš 50 bajtů.)
*
* @param {String} column sloupec s adresou profilu
* @param {Boolean} notifications jde o oznámení – ztlumený účet je v nich vidět, když je ztlumení nemá zahrnovat
* @returns {String}
*/
export const shownSql = ( /** @type {Object} */ context, column, notifications = false ) => `NOT EXISTS ( SELECT 1 FROM ap_relations hidden WHERE hidden.actor = ${ column } AND ( hidden.blocked = 1 OR ( hidden.muted = 1 AND `
	+ `${ notifications ? 'hidden.mute_notifications = 1 AND ' : '' }( hidden.mute_until = 0 OR hidden.mute_until > ${ Math.floor( context.now ) } ) ) ) ) AND NOT EXISTS ( SELECT 1 FROM ap_domain_blocks banned WHERE ${ onDomainSql( column, 'banned.domain' ) } )`;

// -----------------------------------------------------------------------------------------------------------------------------
// Stahování

/**
* Dokument z jiného serveru – nejdřív bez podpisu (levnější), se stavem 401, 403 a 404 znovu podepsaný („authorized fetch“).
*
* @returns {Promise<Object>} dokument – vyhodí chybu (error.status)
*/
export const fetchRemote = async function ( /** @type {Object} */ context, /** @type {String} */ url )
{
	for ( const signed of [ false, true ] ) {
		if ( --context.budget < 0 ) {
			throw new Error( `${ url }: vyčerpaný počet požadavků na jiné servery v jednom volání` );
		}
		try {
			return await fetchDocument( url, { config: context.config, privateKey: signed ? await context.privateKey() : null, fetch: context.fetch, now: new Date( context.now * 1000 ) } );
		} catch ( error ) {
			if ( signed || ![ 401, 403, 404 ].includes( error.status ) || !await context.privateKey() ) {
				throw error;
			}
		}
	}
};

/**
* WebFinger: adresa účtu @jméno@doména → adresa profilu.
*
* @returns {Promise<Object|null>} { actor, domain (doména, kterou server uvádí v subject) }, null = účet není
*/
const webfinger = async function ( /** @type {Object} */ context, /** @type {String} */ username, /** @type {String} */ domain )
{
	if ( --context.budget < 0 ) {
		return null;
	}
	try {

		/** @type {URL} http jen na tomto počítači (vývoj) */
		const url = new URL( `${ /^localhost(?::\d+)?$/.test( domain ) ? 'http' : 'https' }://${ domain }/.well-known/webfinger` );

		url.searchParams.set( 'resource', `acct:${ username }@${ domain }` );

		/** @type {Response} */
		const response = await context.fetch( url.href, { headers: { Accept: 'application/jrd+json, application/json', 'User-Agent': context.config.userAgent }, redirect: 'follow', signal: AbortSignal.timeout( 8000 ) } );

		if ( !response.ok ) {
			await response.body?.cancel().catch( () => {} );
			return null;
		}

		/** @type {Object} */
		const document = parsed( await limitedText( response, 64 * 1024 ) );

		/** @type {Object|undefined} */
		const self = listOf( document.links ).find( ( link ) => link?.rel === 'self' && /^application\/(?:activity\+json|ld\+json)/.test( String( link.type ?? '' ) ) );

		/** @type {String} */
		const actor = cleanUrl( self?.href );

		/** @type {String} */
		const subject = /^acct:[^@]+@([^@/\s]+)$/i.exec( String( document.subject ?? '' ) )?.[ 1 ]?.toLowerCase() ?? domain;

		return actor === '' ? null : { actor, domain: subject };
	} catch ( error ) {
		console.warn( `WebFinger ${ username }@${ domain }: ${ error?.message ?? error }` );
		return null;
	}
};

/** @returns {Promise<String>} doména v adrese účtu – jiná než server profilu jen, když ji potvrdí WebFinger z obou stran */
const domainOf = async function ( /** @type {Object} */ context, /** @type {String} */ username, /** @type {String} */ actor )
{

	/** @type {String} */
	const host = new URL( actor ).host;

	/** @type {Object|null} */
	const found = await webfinger( context, username, host );

	if ( !found || found.actor !== actor || found.domain === host ) {
		return host;
	}

	/** @type {Object|null} */
	const confirmed = await webfinger( context, username, found.domain );

	return confirmed?.actor === actor && confirmed.domain === found.domain ? found.domain : host;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Účty

/** @returns {Object} řádek ap_accounts → účet */
const accountOf = ( /** @type {Object} */ row ) => ( {
	id: Number( row.id ),
	actor: row.actor,
	username: row.username,
	domain: row.domain,
	profile: parsed( row.profile ),
	counts: parsed( row.counts ),
	inbox: row.inbox,
	sharedInbox: row.shared_inbox,
	fetchedAt: Number( row.fetched_at ),
	checkedAt: Number( row.checked_at ),
	outboxAt: Number( row.outbox_at ),
	featuredAt: Number( row.featured_at ?? 0 ),
	createdAt: Number( row.created_at ),
} );

/** @returns {Object} profil účtu k zobrazení (sloupec ap_accounts.profile) */
export const profileOf = ( /** @type {Object} */ document ) => ( {
	name: plainText( limited( document.name, 500 ) ).slice( 0, 200 ),
	note: sanitizeHtml( document.summary ),
	url: linkOf( document.url ),
	avatar: linkOf( document.icon ),
	header: linkOf( document.image ),
	locked: document.manuallyApprovesFollowers === true,
	bot: typesOf( document ).some( ( type ) => type === 'Service' || type === 'Application' ),
	group: typesOf( document ).includes( 'Group' ),
	discoverable: document.discoverable === true,
	created: Number.isNaN( Date.parse( document.published ) ) ? '' : new Date( document.published ).toISOString(),
	fields: listOf( document.attachment ).filter( ( item ) => typesOf( item ).includes( 'PropertyValue' ) ).slice( 0, LIMITS.FIELDS )
		.map( ( item ) => ( { name: plainText( limited( item.name, 500 ) ), value: sanitizeHtml( limited( item.value, 4000 ) ) } ) ),
	emojis: emojisOf( document ),
	outbox: cleanUrl( idOf( document.outbox ) ),
	followers: cleanUrl( idOf( document.followers ) ),
	following: cleanUrl( idOf( document.following ) ),
	featured: cleanUrl( idOf( document.featured ) ), // [2026-12-17] připnuté příspěvky
	moved: cleanUrl( idOf( document.movedTo ) ), // [2026-12-17] účet, na který se tenhle přestěhoval
} );

/** @returns {Promise<Object|null>} účet z jeho profilu (připravený pro storeAccountsStatement()), null = dokument není účet */
export const accountFrom = async function ( /** @type {Object} */ document, /** @type {Object} */ { now, domain = null } )
{

	/** @type {String} */
	const actor = cleanUrl( idOf( document ) );

	/** @type {String} */
	const inbox = cleanUrl( document?.inbox );

	/** @type {String} */
	const username = limited( document?.preferredUsername, 100 );

	return actor !== '' && inbox !== '' && /^[^\s@/<>"]+$/.test( username ) && typesOf( document ).some( ( type ) => ACTOR_TYPES.has( type ) ) ? {
		id: await accountIdOf( actor ),
		actor,
		username,
		domain: domain ?? new URL( actor ).host,
		profile: profileOf( document ),
		inbox,
		sharedInbox: cleanUrl( document.endpoints?.sharedInbox ),
		fetchedAt: now,
	} : null;
};

/** @returns {Promise<Object>} „vizitka“ účtu, jehož profil web nestáhl (ze zmínky, z příchozí aktivity) */
export const accountStub = async function ( /** @type {String} */ actor, /** @type {String} */ username = '', /** @type {Object|null} */ profile = null )
{

	/** @type {URL} */
	const url = new URL( actor );

	return {
		id: await accountIdOf( actor ),
		actor,
		username: ( username || decodeURIComponent( url.pathname.split( '/' ).filter( Boolean ).pop() ?? '' ).replace( /[\s@/<>"]/g, '' ) || url.hostname ).slice( 0, 100 ),
		domain: url.host,
		profile,
		inbox: '',
		sharedInbox: '',
		fetchedAt: 0,
	};
};

/**
* Uloží účty. Vizitka nepřepíše stažený profil a doménu v adrese účtu mění jen ověřená (verified).
*
* @param {Object[]} accounts z accountFrom() nebo accountStub()
* @returns {Object} příkaz D1
*/
export const storeAccountsStatement = ( /** @type {Object} */ context, accounts, /** @type {Boolean} */ verified = false ) => context.db.prepare(
	'INSERT INTO ap_accounts ( id, actor, username, domain, profile, inbox, shared_inbox, fetched_at, created_at ) '
	+ "SELECT value ->> 'id', value ->> 'actor', value ->> 'username', value ->> 'domain', value ->> 'profile', value ->> 'inbox', value ->> 'sharedInbox', value ->> 'fetchedAt', ?2 FROM json_each( ?1 ) WHERE true "
	+ 'ON CONFLICT ( actor ) DO UPDATE SET username = excluded.username, domain = CASE WHEN ?3 THEN excluded.domain ELSE ap_accounts.domain END, profile = excluded.profile, '
	+ "inbox = CASE WHEN excluded.inbox != '' THEN excluded.inbox ELSE ap_accounts.inbox END, shared_inbox = CASE WHEN excluded.inbox != '' THEN excluded.shared_inbox ELSE ap_accounts.shared_inbox END, fetched_at = excluded.fetched_at "
	+ "WHERE excluded.profile != '{}' AND ( excluded.fetched_at > 0 OR ap_accounts.fetched_at = 0 ) ON CONFLICT DO NOTHING"
).bind( JSON.stringify( accounts.map( ( account ) => ( { ...account, profile: JSON.stringify( account.profile ?? {} ) } ) ) ), context.now, verified ? 1 : 0 );

/** @returns {Promise<Map<String, Object>>} uložené účty podle adresy profilu */
export const findAccounts = async function ( /** @type {Object} */ context, /** @type {Iterable<String>} */ actors )
{

	/** @type {String[]} */
	const wanted = [ ...new Set( actors ) ].filter( Boolean );

	if ( !wanted.length ) {
		return new Map();
	}

	/** @type {Object} */
	const { results } = await context.db.prepare( 'SELECT * FROM ap_accounts WHERE actor IN ( SELECT value FROM json_each( ?1 ) )' ).bind( JSON.stringify( wanted ) ).all();

	return new Map( results.map( ( row ) => [ row.actor, accountOf( row ) ] ) );
};

/** @returns {Promise<Object|null>} uložený účet podle adresy profilu */
export const findAccount = async ( /** @type {Object} */ context, /** @type {String} */ actor ) => ( await findAccounts( context, [ actor ] ) ).get( actor ) ?? null;

/** @returns {Promise<Object[]>} uložené účty podle podmínky (výraz SQL za WHERE, parametry od ?1) */
export const selectAccounts = async ( /** @type {Object} */ context, /** @type {String} */ clause, /** @type {Array} */ values ) => ( await context.db.prepare( `SELECT a.* FROM ap_accounts a ${ clause }` ).bind( ...values ).all() ).results.map( accountOf );

/** @returns {Promise<Object|null>} uložený účet podle čísla */
export const findAccountById = async ( /** @type {Object} */ context, /** @type {Number|null} */ id ) => id === null ? null : ( await selectAccounts( context, 'WHERE a.id = ?1', [ id ] ) )[ 0 ] ?? null;

/** @returns {Promise<Object|null>} účet stažený z jeho serveru a uložený, null = dokument není účet */
export const fetchAccount = async function ( /** @type {Object} */ context, /** @type {String} */ actor, /** @type {Object} */ { domain = null, document = null } = {} )
{

	/** @type {Object|null} */
	const account = await accountFrom( document ?? await fetchRemote( context, actor ), { now: context.now, domain } );

	if ( !account || account.actor === context.config.actorId ) {
		return null;
	}
	await storeAccountsStatement( context, [ account ], domain !== null ).run();
	return findAccount( context, account.actor );
};

/** @returns {Promise<Object|null>} účet podle jméno@doména – uložený, jinak přes WebFinger */
export const resolveHandle = async function ( /** @type {Object} */ context, /** @type {String} */ username, /** @type {String} */ domain, /** @type {Boolean} */ remote = true )
{

	/** @type {String} */
	const host = domain.toLowerCase();

	if ( host === '' || host === context.config.host ) {

		/** @type {Object} */
		const own = await ownAccount( context );

		return own.username.toLowerCase() === username.toLowerCase() ? own : null;
	}

	/** @type {Object|undefined} vizitce (fetched_at = 0) se podle jména nevěří – server profilu může mít účty na jiné doméně */
	const known = ( await selectAccounts( context, 'WHERE a.username = ?1 COLLATE NOCASE AND a.domain = ?2 COLLATE NOCASE AND a.fetched_at > 0 LIMIT 1', [ username, host ] ) )[ 0 ];

	if ( known || !remote ) {
		return known ?? null;
	}

	/** @type {Object|null} */
	const found = await webfinger( context, username, host );

	if ( !found ) {
		return null;
	}

	/** @type {Object} */
	const document = await fetchRemote( context, found.actor );

	if ( cleanUrl( idOf( document ) ) !== found.actor ) {
		return null;
	}
	return fetchAccount( context, found.actor, { document, domain: found.domain === host ? host : await domainOf( context, limited( document.preferredUsername, 100 ), found.actor ) } );
};

/** @returns {Promise<Object>} účet s čerstvým profilem a počty (nejvýš jednou za ACCOUNT_REFRESH_SECONDS) – chyba sítě nechá uložený */
export const refreshAccount = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	if ( account.actor === context.config.actorId ) {
		return ownAccount( context );
	}
	if ( account.fetchedAt > 0 && account.checkedAt > context.now - ACCOUNT_REFRESH_SECONDS ) {
		return account;
	}

	/** @type {Object} */
	let current = account;

	/** @type {Object} */
	let counts = account.counts;

	try {

		/** @type {Object} */
		const document = await fetchRemote( context, account.actor );

		if ( cleanUrl( idOf( document ) ) !== account.actor ) {
			throw new Error( `${ account.actor }: profil má jiné ID` );
		}

		/** @type {String[]} */
		const collections = [ 'followers', 'following', 'outbox' ].map( ( name ) => cleanUrl( idOf( document[ name ] ) ) );

		/** @type {Array} */
		const [ domain, ...totals ] = await Promise.all( [
			domainOf( context, limited( document.preferredUsername, 100 ), account.actor ),
			...collections.map( async ( url ) => originOf( url ) === originOf( account.actor ) ? Number( ( await fetchRemote( context, url ).catch( () => null ) )?.totalItems ?? NaN ) : NaN ),
		] );

		current = await fetchAccount( context, account.actor, { document, domain } ) ?? account;
		counts = Object.fromEntries( [ 'followers', 'following', 'statuses' ].map( ( name, index ) => [ name, Number.isSafeInteger( totals[ index ] ) && totals[ index ] >= 0 ? totals[ index ] : account.counts[ name ] ?? 0 ] ) );
	} catch ( error ) {
		console.warn( `Profil ${ account.actor } nejde obnovit: ${ error?.message ?? error }` );
	}
	await context.db.prepare( 'UPDATE ap_accounts SET counts = ?2, checked_at = ?3 WHERE actor = ?1' ).bind( account.actor, JSON.stringify( counts ), context.now ).run();
	return { ...current, counts, checkedAt: context.now };
};

/** @returns {Promise<Object>} účet webu – profil ze souboru exportu (activitypub/actor.json), počty z D1 */
export const ownAccount = async function ( /** @type {Object} */ context )
{
	if ( context.own ) {
		return context.own;
	}
	const { db, config, now } = context;

	/** @type {Object} */
	const document = await assetJson( context.env, config, ACTOR_FILE );

	/** @type {Object|null} */
	const account = await accountFrom( document, { now, domain: '' } );

	if ( !account || account.actor !== config.actorId ) {
		throw new ApiError( 503, `${ ACTOR_FILE } není profil účtu ${ config.actorId } – je web exportovaný se zapnutým fediverzem?` );
	}

	/** @type {Object|null} */
	const row = await db.prepare(
		"SELECT ( SELECT profile FROM ap_accounts WHERE actor = ?1 ) AS profile, ( SELECT created_at FROM ap_accounts WHERE actor = ?1 ) AS created, ( SELECT COUNT(*) FROM ap_followers ) AS followers, ( SELECT COUNT(*) FROM ap_following WHERE state = 'accepted' ) AS following, "
		+ "( SELECT COUNT(*) FROM ap_posts WHERE actor = ?1 AND kind = 'post' AND visibility != 'direct' ) AS statuses, ( SELECT MAX( id ) FROM ap_posts WHERE actor = ?1 AND kind = 'post' ) AS last"
	).bind( config.actorId ).first();

	if ( row?.profile !== JSON.stringify( account.profile ) ) {
		await storeAccountsStatement( context, [ account ], true ).run();
	}
	context.own = {
		...account,
		counts: { followers: Number( row?.followers ?? 0 ), following: Number( row?.following ?? 0 ), statuses: Number( row?.statuses ?? 0 ) },
		lastPostId: row?.last ? Number( row.last ) : null,
		checkedAt: now,
		outboxAt: now,
		createdAt: Number( row?.created ?? now ),
		document, // celý profil (klíč do ap_actors u vlastních odpovědí pod články)
	};
	return context.own;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Příspěvky

/** @type {String} SQL příspěvku s počtem odpovědí a [2026-12-17] citací, vlastním sdílením a rodičem; ?1 = účet webu, další podmínky od ?2 */
const SELECT_POSTS = "SELECT p.*, ( SELECT COUNT(*) FROM ap_posts r WHERE r.in_reply_to = p.uri AND r.in_reply_to != '' AND r.kind = 'post' ) AS replies, "
	+ "( SELECT COUNT(*) FROM ap_posts q WHERE q.quote_of = p.uri AND q.quote_of != '' AND q.quote_state = 'accepted' ) AS quotes, "
	+ "( SELECT b.id FROM ap_posts b WHERE b.boost_of = p.uri AND b.boost_of != '' AND b.actor = ?1 AND b.kind = 'boost' LIMIT 1 ) AS boost_id, parent.id AS parent_id, parent.actor AS parent_actor "
	+ "FROM ap_posts p LEFT JOIN ap_posts parent ON parent.uri = p.in_reply_to AND p.in_reply_to != '' AND parent.kind = 'post' ";

/** @returns {Object} řádek SELECT_POSTS → příspěvek */
const postOf = ( /** @type {Object} */ row ) => ( {
	id: Number( row.id ),
	uri: row.uri,
	actor: row.actor,
	kind: row.kind,
	boostOf: row.boost_of,
	inReplyTo: row.in_reply_to,
	visibility: row.visibility,
	data: parsed( row.data ),
	liked: row.liked,
	bookmarked: Number( row.bookmarked ) === 1,
	pinned: Number( row.pinned ?? 0 ),
	muted: Number( row.muted ?? 0 ) === 1,
	likes: Number( row.likes ),
	boosts: Number( row.boosts ),
	replies: Number( row.replies ),
	repliesAt: Number( row.replies_at ),
	quotes: Number( row.quotes ),
	quoteOf: row.quote_of,
	quoteState: row.quote_state,
	quoteAuth: row.quote_auth,
	attempts: Number( row.attempts ),
	boostId: row.boost_id ? Number( row.boost_id ) : null,
	parentId: row.parent_id ? Number( row.parent_id ) : null,
	parentActor: row.parent_actor ?? '',
} );

/** @returns {Promise<Object[]>} příspěvky podle konce dotazu (WHERE … ORDER BY … LIMIT, parametry od ?2) */
export const selectPosts = async ( /** @type {Object} */ context, /** @type {String} */ clause, /** @type {Array} */ values ) => ( await context.db.prepare( SELECT_POSTS + clause ).bind( context.config.actorId, ...values ).all() ).results.map( postOf );

/** @returns {Promise<Object|null>} příspěvek nebo sdílení podle čísla */
export const findPostById = async ( /** @type {Object} */ context, /** @type {Number|null} */ id ) => id === null ? null : ( await selectPosts( context, "WHERE p.id = ?2 AND p.kind != 'deleted'", [ id ] ) )[ 0 ] ?? null;

/** @returns {Promise<Map<String, Object>>} příspěvky podle adres */
export const findPosts = async function ( /** @type {Object} */ context, /** @type {Iterable<String>} */ uris )
{

	/** @type {String[]} */
	const wanted = [ ...new Set( uris ) ].filter( Boolean );

	return new Map( wanted.length ? ( await selectPosts( context, "WHERE p.uri IN ( SELECT value FROM json_each( ?2 ) ) AND p.kind = 'post'", [ JSON.stringify( wanted ) ] ) ).map( ( post ) => [ post.uri, post ] ) : [] );
};

/** @returns {Promise<Object|null>} */
export const findPost = async ( /** @type {Object} */ context, /** @type {String} */ uri ) => ( await findPosts( context, [ uri ] ) ).get( uri ) ?? null;

/** @returns {Object|null} přílohy objektu: { type, url, preview, description, blurhash, width, height, focus („x,y“) } */
const attachmentOf = function ( /** @type {Object} */ item )
{

	/** @type {String} */
	const url = linkOf( item?.url ?? item?.href );

	/** @type {String} */
	const mediaType = limited( item?.mediaType ?? listOf( item?.url )[ 0 ]?.mediaType, 100 );

	/** @type {String|undefined} */
	const type = [ 'image', 'video', 'audio' ].find( ( name ) => mediaType.startsWith( name + '/' ) || typesOf( item ).some( ( value ) => value.toLowerCase() === name ) );

	/** @returns {Number} */
	const size = ( /** @type {*} */ value ) => Number.isSafeInteger( value ) && value > 0 && value < 100000 ? value : 0;

	return url === '' || type === undefined ? null : {
		type,
		url,
		preview: linkOf( item.icon ) || ( type === 'image' ? url : '' ),
		description: plainText( limited( item.name ?? item.summary, 2000 ) ),
		blurhash: /^[\x21-\x7e]{6,120}$/.test( item.blurhash ?? '' ) ? item.blurhash : '',
		width: size( item.width ),
		height: size( item.height ),
		focus: Array.isArray( item.focalPoint ) && item.focalPoint.length === 2 && item.focalPoint.every( ( value ) => typeof value === 'number' && Math.abs( value ) <= 1 ) && item.focalPoint.some( ( value ) => value !== 0 ) ? item.focalPoint.join( ',' ) : '',
	};
};

/** @returns {Object|null} anketa { multiple, expires, votes, voters, options: [ { title, votes } ] } */
const pollOf = function ( /** @type {Object} */ object )
{

	/** @type {Array} */
	const options = listOf( object.oneOf ?? object.anyOf ).slice( 0, LIMITS.OPTIONS ).map( ( option ) => ( { title: plainText( limited( option?.name, 500 ) ), votes: Math.max( 0, Number( option?.replies?.totalItems ) || 0 ) } ) );

	/** @type {Number} */
	const expires = Date.parse( object.endTime ?? object.closed ?? '' );

	return !typesOf( object ).includes( 'Question' ) || !options.length ? null : {
		multiple: object.anyOf !== undefined,
		expires: Number.isNaN( expires ) ? '' : new Date( expires ).toISOString(),
		votes: options.reduce( ( sum, option ) => sum + option.votes, 0 ),
		voters: Number.isSafeInteger( object.votersCount ) ? object.votersCount : null,
		options,
	};
};

/**
* [2026-12-17] Kdo smí příspěvek citovat (interactionPolicy.canQuote).
*
* @returns {Object|null} { automatic, manual } – 'public' nebo adresy účtů a kolekcí (sledující autora…), prázdné = nikdo; null = autor nic neuvádí
*/
const quotePolicyOf = function ( /** @type {Object} */ object, /** @type {String} */ author )
{

	/** @type {*} */
	const policy = object.interactionPolicy?.canQuote;

	/** @returns {String[]} */
	const allowed = ( /** @type {*} */ value ) => [ ...new Set( idsOf( value ).filter( ( id ) => id !== author ).map( ( id ) => PUBLIC_IDS.has( id ) ? 'public' : cleanUrl( id, true ) ) ) ].filter( Boolean ).slice( 0, 5 );

	return policy && typeof policy === 'object' ? { automatic: allowed( policy.automaticApproval ), manual: allowed( policy.manualApproval ) } : null;
};

/** @returns {Object} [2026-12-17] citace v příspěvku: { quoteOf, quoteState, quoteAuth }, samé '' = nic necituje */
const quoteOf = function ( /** @type {Object} */ object, /** @type {String} */ uri )
{

	/** @type {String} */
	const key = [ 'quote', '_misskey_quote', 'quoteUrl', 'quoteUri' ].find( ( name ) => idOf( object[ name ] ) !== '' ) ?? '';

	/** @type {String} */
	const target = key !== '' ? cleanUrl( idOf( object[ key ] ), true ) : '';

	if ( typesOf( object.quote ).includes( 'Tombstone' ) ) {
		return { quoteOf: target, quoteState: target !== '' ? QUOTES.DELETED : '', quoteAuth: '' };
	}
	if ( target === '' || target === uri || ( key !== 'quote' && originOf( target ) !== originOf( uri ) ) ) { // starší druh jen jako citace sebe, jinak zůstane odkaz v textu (jako Mastodon)
		return { quoteOf: '', quoteState: '', quoteAuth: '' };
	}
	return { quoteOf: target, quoteState: key === 'quote' ? QUOTES.PENDING : QUOTES.LEGACY, quoteAuth: cleanUrl( idOf( object.quoteAuthorization ), true ) };
};

/**
* Objekt ActivityPub → příspěvek připravený pro storePosts().
*
* @param {Object} options actor = autor, který musí sedět ('' = kterýkoli ze stejné domény); version = verze článku webu
* @returns {Promise<Object|null>} { id, uri, actor, kind, inReplyTo, visibility, home: 0, data, mentions, likes, boosts, [2026-12-17] quoteOf, quoteState, quoteAuth }, null = nepoužitelný
*/
export const noteOf = async function ( /** @type {Object} */ context, /** @type {*} */ object, /** @type {Object} */ { actor = '', version = '' } = {} )
{
	const { config, now } = context;

	if ( !object || typeof object !== 'object' || !typesOf( object ).some( ( type ) => POST_TYPES.has( type ) ) ) {
		return null;
	}

	/** @type {String} */
	const uri = cleanUrl( idOf( object ), true );

	/** @type {String} autor – u více autorů (PeerTube: účet a kanál) první ze stejné domény, přednostně osoba */
	const author = cleanUrl( idOf( [ ...listOf( object.attributedTo ) ].sort( ( a, b ) => Number( typesOf( b ).includes( 'Person' ) ) - Number( typesOf( a ).includes( 'Person' ) ) )
		.find( ( item ) => originOf( idOf( item ) ) === originOf( uri ) ) ) );

	if ( uri === '' || author === '' || ( actor !== '' && author !== actor ) || ( author === config.actorId && version === '' ) ) {
		return null; // vlastní příspěvky se neberou z cizích rukou
	}

	/** @type {Object[]} */
	const tags = listOf( object.tag );

	/** @type {Object[]} zmínky: { id, actor, username } */
	const mentions = await Promise.all( [ ...new Map( tags.filter( ( tag ) => typesOf( tag ).includes( 'Mention' ) )
		.map( ( tag ) => [ cleanUrl( tag.href ), limited( tag.name, 300 ).replace( /^@/, '' ).split( '@' )[ 0 ] ] )
		.filter( ( [ href, username ] ) => href !== '' && /^[^\s@/<>"]{1,100}$/.test( username ) ) ) ].slice( 0, LIMITS.MENTIONS )
		.map( async ( [ href, username ] ) => ( { id: await accountIdOf( href ), actor: href, username } ) ) );

	/** @type {Object} */
	const contentMap = object.contentMap && typeof object.contentMap === 'object' ? object.contentMap : {};

	/** @type {String} */
	const language = Object.keys( contentMap ).find( ( key ) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test( key ) ) ?? '';

	/** @type {String} */
	let content = sanitizeHtml( typeof object.content === 'string' ? object.content : contentMap[ language ] ?? '' );

	/** @type {String} */
	const url = linkOf( object.url ) || uri;

	/** @type {Boolean} článek, video, událost… – summary je perex (u poznámky varování před obsahem) */
	const titled = !typesOf( object ).some( ( type ) => type === 'Note' || type === 'Question' );

	/** @type {String} */
	const title = titled ? plainText( limited( object.name, 1000 ) ) : '';

	if ( titled ) {
		content = ( title !== '' ? `<p><strong>${ escapeHtml( title ) }</strong></p>` : '' ) + ( content || sanitizeHtml( object.summary ) )
			+ ( content.includes( escapeHtml( url ) ) ? '' : `<p><a href="${ escapeHtml( url ) }" rel="nofollow noopener noreferrer" target="_blank">${ escapeHtml( url ) }</a></p>` );
	}

	/** @type {String} */
	const audience = visibilityOf( object );

	/** @type {Set<String>} */
	const addressed = new Set( [ config.actorId, ...mentions.map( ( mention ) => mention.actor ) ] );

	/** @type {Number} */
	const published = secondsOf( object.published, now );

	/** @type {Number} */
	const edited = Math.floor( Date.parse( object.updated ?? '' ) / 1000 );

	return {
		id: await postIdOf( uri, published ),
		uri,
		actor: author,
		kind: KINDS.POST,
		boostOf: '',
		inReplyTo: cleanUrl( idOf( object.inReplyTo ), true ),
		visibility: audience === VISIBILITY.PRIVATE && [ ...idsOf( object.to ), ...idsOf( object.cc ) ].every( ( id ) => addressed.has( id ) ) ? DIRECT : audience,
		home: 0,
		mentions,
		likes: Math.max( 0, Number( object.likes?.totalItems ) || 0 ), // Mastodon 4.4+
		boosts: Math.max( 0, Number( object.shares?.totalItems ) || 0 ),
		...quoteOf( object, uri ),
		data: {
			url,
			content,
			title,
			summary: titled ? '' : plainText( limited( object.summary, 2000 ) ),
			sensitive: object.sensitive === true,
			language: language.split( '-' )[ 0 ].toLowerCase(),
			edited: edited > published ? isoOf( edited ) : '',
			attachments: [ ...listOf( object.attachment ), ...titled && !listOf( object.attachment ).length ? listOf( object.image ).slice( 0, 1 ) : [] ].map( attachmentOf ).filter( Boolean ).slice( 0, LIMITS.ATTACHMENTS ),
			mentions,
			tags: [ ...new Set( tags.filter( ( tag ) => typesOf( tag ).includes( 'Hashtag' ) ).map( ( tag ) => limited( tag.name, 100 ).replace( /^#/, '' ) ).filter( ( name ) => /^[\p{L}\p{N}_]+$/u.test( name ) ) ) ].slice( 0, LIMITS.TAGS ),
			emojis: emojisOf( object ),
			poll: pollOf( object ),
			replies: originOf( cleanUrl( idOf( object.replies ) ) ) === originOf( uri ) ? cleanUrl( idOf( object.replies ) ) : '',
			quoting: quotePolicyOf( object, author ),
			...version !== '' ? { version } : {},
		},
	};
};

/** @type {String} SQL: [2026-12-17] citace v novém obsahu je stejná jako v uloženém – její ověřený stav platí dál (i ověřené smazání) */
const SAME_QUOTE = "( excluded.quote_of = ap_posts.quote_of AND excluded.quote_auth = ap_posts.quote_auth AND excluded.quote_state != 'deleted' )";

/**
* Příkazy D1, které uloží příspěvky i vizitky účtů, o kterých se v nich mluví. Už uložený příspěvek dostane nový obsah,
* zůstane v domovské ose a neztratí oblíbení ani záložku.
*
* @param {Object[]} posts z noteOf() nebo sdílení { id, uri, actor, kind: boost, boostOf, home }
* @param {Object[]} accounts další vizitky z accountStub()
* @returns {Promise<Object[]>}
*/
export const storePostsStatements = async function ( /** @type {Object} */ context, posts, accounts = [] )
{

	/** @type {Map<String, Object>} */
	const stubs = new Map( accounts.map( ( account ) => [ account.actor, account ] ) );

	for ( const post of posts ) {
		for ( const { actor, username } of [ { actor: post.actor, username: '' }, ...post.mentions ?? [] ] ) {
			if ( !stubs.has( actor ) && actor !== context.config.actorId ) {
				stubs.set( actor, await accountStub( actor, username ) );
			}
		}
	}
	stubs.delete( context.config.actorId );
	return [
		...stubs.size ? [ storeAccountsStatement( context, [ ...stubs.values() ] ) ] : [],
		...posts.length ? [ context.db.prepare(
			'INSERT INTO ap_posts ( id, uri, actor, kind, boost_of, in_reply_to, visibility, home, data, likes, boosts, quote_of, quote_state, quote_auth, received_at ) '
			+ "SELECT value ->> 'id', value ->> 'uri', value ->> 'actor', value ->> 'kind', value ->> 'boostOf', value ->> 'inReplyTo', value ->> 'visibility', value ->> 'home', value ->> 'data', value ->> 'likes', value ->> 'boosts', value ->> 'quoteOf', value ->> 'quoteState', value ->> 'quoteAuth', ?2 FROM json_each( ?1 ) WHERE true "
			+ 'ON CONFLICT ( uri ) DO UPDATE SET data = excluded.data, visibility = excluded.visibility, home = MAX( ap_posts.home, excluded.home ), likes = MAX( ap_posts.likes, excluded.likes ), boosts = MAX( ap_posts.boosts, excluded.boosts ), '
			+ `quote_of = excluded.quote_of, quote_auth = excluded.quote_auth, quote_state = CASE WHEN ${ SAME_QUOTE } THEN ap_posts.quote_state ELSE excluded.quote_state END, attempts = CASE WHEN ${ SAME_QUOTE } THEN ap_posts.attempts ELSE 0 END `
			+ 'WHERE ap_posts.actor = excluded.actor AND ap_posts.kind = excluded.kind ON CONFLICT DO NOTHING'
		).bind( JSON.stringify( posts.map( ( post ) => ( { ...post, boostOf: post.boostOf ?? '', inReplyTo: post.inReplyTo ?? '', visibility: post.visibility ?? VISIBILITY.PUBLIC, home: post.home ?? 0, likes: post.likes ?? 0, boosts: post.boosts ?? 0, quoteOf: post.quoteOf ?? '', quoteState: post.quoteState ?? '', quoteAuth: post.quoteAuth ?? '', mentions: undefined, data: JSON.stringify( post.data ?? {} ) } ) ) ), context.now ) ] : [],
	];
};

/** @returns {Object} příkaz D1: [2026-12-17] odpověď ve ztlumeném vláknu je ztlumená taky */
export const inheritMuteStatement = ( /** @type {Object} */ context, /** @type {String} */ uri ) => context.db.prepare( "UPDATE ap_posts SET muted = 1 WHERE uri = ?1 AND in_reply_to != '' AND in_reply_to IN ( SELECT uri FROM ap_posts WHERE muted = 1 )" ).bind( uri );

/** @returns {Promise<void>} */
export const storePosts = async function ( /** @type {Object} */ context, /** @type {Object[]} */ posts, /** @type {Object[]} */ accounts = [] )
{

	/** @type {Object[]} */
	const statements = await storePostsStatements( context, posts, accounts );

	if ( statements.length ) {
		await context.db.batch( statements );
	}
};

/** @returns {Promise<Object|null>} příspěvek z dokumentu stažené adresy (i aktivity Create), null = není to příspěvek */
const noteFrom = ( /** @type {Object} */ context, /** @type {Object} */ document ) => noteOf( context, typesOf( document ).includes( 'Create' ) && typeof document.object === 'object' ? document.object : document );

/**
* Stáhne příspěvky, které v D1 nejsou, i s profily jejich autorů. Chybějící, smazané a neveřejné se přeskočí.
*
* @param {Number} limit nejvýš stažených
* @returns {Promise<Map<String, String>>} žádaná adresa → ID uloženého příspěvku (stažené i ty, které už uložené byly)
*/
export const fetchPosts = async function ( /** @type {Object} */ context, /** @type {Iterable<String>} */ uris, /** @type {Number} */ limit = 5 )
{

	/** @type {String[]} */
	const wanted = [ ...new Set( uris ) ].filter( Boolean );

	/** @type {Map<String, String>} */
	const result = new Map( [ ...( await findPosts( context, wanted ) ).keys() ].map( ( uri ) => [ uri, uri ] ) );

	/** @type {String[]} */
	const missing = wanted.filter( ( uri ) => !result.has( uri ) && originOf( uri ) !== context.config.origin ).slice( 0, limit );

	/** @type {Object[]} */
	const notes = ( await Promise.all( missing.map( async ( uri ) => {
		try {

			/** @type {Object|null} */
			const note = await noteFrom( context, await fetchRemote( context, uri ) );

			return note ? { uri, note } : null;
		} catch ( error ) {
			console.warn( `Příspěvek ${ uri } nejde stáhnout: ${ error?.message ?? error }` );
			return null;
		}
	} ) ) ).filter( Boolean );

	if ( notes.length ) {
		await storePosts( context, notes.map( ( item ) => item.note ) );
		notes.forEach( ( item ) => result.set( item.uri, item.note.uri ) );
		await fetchProfiles( context, notes.map( ( item ) => item.note.actor ) );
	}
	return result;
};

/** @returns {Promise<void>} stáhne profily účtů, které web zná jen z vizitky bez jména */
export const fetchProfiles = async function ( /** @type {Object} */ context, /** @type {Iterable<String>} */ actors, /** @type {Number} */ limit = 10 )
{

	/** @type {Map<String, Object>} */
	const known = await findAccounts( context, actors );

	await Promise.all( [ ...known.values() ].filter( ( account ) => account.fetchedAt === 0 && account.profile.name === undefined && account.actor !== context.config.actorId ).slice( 0, limit )
		.map( ( account ) => fetchAccount( context, account.actor ).catch( ( error ) => console.warn( `Profil ${ account.actor } nejde stáhnout: ${ error?.message ?? error }` ) ) ) );
};

/** @returns {Boolean} patří příspěvek sledovaného účtu do domovské osy? (odpovědi jen sobě, webu a sledovaným – jako Mastodon) */
export const belongsHome = function ( /** @type {Object} */ config, /** @type {Object} */ note, /** @type {String} */ parentActor = '', /** @type {Set<String>} */ followed = new Set() )
{

	/** @type {String} komu odpovídá: autor rodiče, u neznámého rodiče první zmíněný, bez zmínek sám sobě (vlákno) */
	const target = parentActor || ( note.mentions.find( ( mention ) => mention.actor !== note.actor )?.actor ?? note.actor );

	return note.visibility !== DIRECT && ( note.inReplyTo === '' || target === note.actor || target === config.actorId || followed.has( target ) );
};

/**
* Poslední příspěvky účtu z jeho outboxu (první strana). Sdílení se vynechávají – sdílené příspěvky by se musely stahovat
* po jednom.
*
* @param {Boolean} home dát je i do domovské osy (nově sledovaný účet)
* @returns {Promise<void>} chyba sítě se jen zapíše do protokolu
*/
export const backfill = async function ( /** @type {Object} */ context, /** @type {Object} */ account, home = false )
{
	await context.db.prepare( 'UPDATE ap_accounts SET outbox_at = ?2 WHERE actor = ?1' ).bind( account.actor, context.now ).run();
	try {

		/** @type {String} */
		const outbox = account.profile.outbox ?? '';

		if ( originOf( outbox ) !== originOf( account.actor ) ) {
			return;
		}

		/** @type {Object} */
		const collection = await fetchRemote( context, outbox );

		/** @type {String} */
		const first = typeof collection.first === 'string' ? cleanUrl( collection.first ) : '';

		/** @type {Object} */
		const page = first !== '' && originOf( first ) === originOf( outbox ) ? await fetchRemote( context, first ) : typeof collection.first === 'object' && collection.first ? collection.first : collection;

		/** @type {Object[]} */
		const notes = ( await Promise.all( listOf( page.orderedItems ?? page.items ).slice( 0, 20 )
			.map( ( item ) => noteOf( context, typesOf( item ).includes( 'Create' ) ? item.object : item, { actor: account.actor } ) ) ) ).filter( Boolean );

		await storePosts( context, notes.map( ( note ) => ( { ...note, home: home && belongsHome( context.config, note ) ? 1 : 0 } ) ) );
	} catch ( error ) {
		console.warn( `Příspěvky účtu ${ account.actor } nejde načíst: ${ error?.message ?? error }` );
	}
};

/**
* [2026-12-17] Připnuté příspěvky cizího účtu (kolekce featured z jeho profilu) – stáhne je a označí v ap_posts.pinned.
*
* @returns {Promise<void>} chyba sítě se jen zapíše do protokolu
*/
export const fetchFeatured = async function ( /** @type {Object} */ context, /** @type {Object} */ account )
{
	const { db, now } = context;

	await db.prepare( 'UPDATE ap_accounts SET featured_at = ?2 WHERE actor = ?1' ).bind( account.actor, now ).run();
	try {

		/** @type {String} */
		const url = account.profile.featured ?? '';

		if ( url === '' || originOf( url ) !== originOf( account.actor ) ) {
			return;
		}

		/** @type {Object} */
		const collection = await fetchRemote( context, url );

		/** @type {Array} příspěvky celé (Mastodon) nebo jen jejich adresy */
		const items = listOf( collection.orderedItems ?? collection.items ).slice( 0, MAX_PINNED );

		/** @type {Object[]} */
		const notes = ( await Promise.all( items.map( ( item ) => noteOf( context, item, { actor: account.actor } ) ) ) ).filter( Boolean );

		await storePosts( context, notes );

		/** @type {Map<String, String>} */
		const found = await fetchPosts( context, items.map( ( item ) => cleanUrl( idOf( item ), true ) ), MAX_PINNED );

		/** @type {String} */
		const pinned = JSON.stringify( items.map( ( item ) => found.get( cleanUrl( idOf( item ), true ) ) ).filter( Boolean ) );

		await db.batch( [
			db.prepare( 'UPDATE ap_posts SET pinned = 0 WHERE actor = ?1 AND pinned != 0' ).bind( account.actor ),
			db.prepare( 'UPDATE ap_posts SET pinned = ?3 - ( SELECT key FROM json_each( ?2 ) WHERE value = ap_posts.uri ) WHERE actor = ?1 AND uri IN ( SELECT value FROM json_each( ?2 ) )' ).bind( account.actor, pinned, now ),
		] );
	} catch ( error ) {
		console.warn( `Připnuté příspěvky účtu ${ account.actor } nejde načíst: ${ error?.message ?? error }` );
	}
};

/** @type {String} SQL: počet reakcí na vlastní příspěvek ?1 – na článek z ap_interactions (i před zapnutím aplikací), na poznámku z oznámení */
const countSql = ( /** @type {String} */ interaction, /** @type {String} */ notification ) => `( SELECT COUNT(*) FROM ap_interactions WHERE object = ?1 AND type = '${ interaction }' AND deleted_at = 0 ) + CASE WHEN ?2 THEN 0 ELSE ( SELECT COUNT(*) FROM ap_notifications WHERE post = ?1 AND post != '' AND type = '${ notification }' ) END`;

/** @returns {Object} příkaz D1: přepočítat oblíbení a sdílení vlastního příspěvku */
export const recountStatement = ( /** @type {Object} */ context, /** @type {String} */ uri ) => context.db.prepare( `UPDATE ap_posts SET likes = ( liked != '' ) + ${ countSql( 'like', 'favourite' ) }, boosts = EXISTS ( SELECT 1 FROM ap_posts b WHERE b.boost_of = ?1 AND b.boost_of != '' AND b.actor = ap_posts.actor ) + ${ countSql( 'announce', 'reblog' ) } WHERE uri = ?1` )
	.bind( uri, isOwnObject( context.config, uri ) ? 1 : 0 );

/**
* Články webu, které v ap_posts chybí nebo se od posledního načtení změnily, ze souborů exportu (nejnovější první, nejvýš
* ARTICLES_LIMIT – zbytek příště). Smazané články zmizí. Seznam článků vede rozesílání (ap_objects).
*
* @returns {Promise<void>} chybějící soubor se přeskočí
*/
export const loadOwnArticles = async function ( /** @type {Object} */ context )
{
	const { db, config, env } = context;

	/** @type {Object[]} */
	const [ , missing ] = await db.batch( [
		db.prepare( 'DELETE FROM ap_posts WHERE actor = ?1 AND uri IN ( SELECT id FROM ap_objects WHERE deleted = 1 )' ).bind( config.actorId ),
		db.prepare( "SELECT o.id, o.version FROM ap_objects o LEFT JOIN ap_posts p ON p.uri = o.id WHERE o.deleted = 0 AND ( p.uri IS NULL OR p.data ->> 'version' IS NOT o.version ) ORDER BY o.created_at DESC, o.rowid DESC LIMIT ?1" ).bind( ARTICLES_LIMIT ),
	] );

	/** @type {Object[]} */
	const notes = ( await Promise.all( missing.results.filter( ( row ) => isOwnObject( config, row.id ) ).map( async ( row ) => {
		try {

			/** @type {Object|null} */
			const note = await noteOf( context, await assetJson( env, config, new URL( row.id ).pathname ), { actor: config.actorId, version: row.version || '-' } );

			return note ? { ...note, home: 1 } : null;
		} catch ( error ) {
			console.warn( `Článek ${ row.id }: ${ error?.message ?? error }` );
			return null;
		}
	} ) ) ).filter( Boolean );

	if ( notes.length ) {
		await db.batch( [ ...await storePostsStatements( context, notes ), ...notes.map( ( note ) => recountStatement( context, note.uri ) ) ] );
	}
};

/**
* Úklid: cizí příspěvky starší než RETENTION_SECONDS, ke kterým nic neváže (oblíbení, záložka, oznámení, vlastní odpověď
* nebo sdílení), a vizitky účtů, o kterých už nikde nic není. Spouští ho rozesílání (workflow po 2 hodinách).
*
* @returns {Promise<void>}
*/
export const purge = async function ( /** @type {Object} */ context )
{
	const { db, config, now } = context;

	await db.batch( [
		db.prepare(
			'DELETE FROM ap_posts WHERE id IN ( SELECT p.id FROM ap_posts p WHERE p.received_at < ?2 AND p.actor != ?1 '
			+ "AND p.liked = '' AND p.bookmarked = 0 AND NOT EXISTS ( SELECT 1 FROM ap_notifications n WHERE n.post = p.uri AND n.post != '' ) "
			+ "AND NOT EXISTS ( SELECT 1 FROM ap_posts r WHERE r.in_reply_to = p.uri AND r.in_reply_to != '' AND r.actor = ?1 ) AND NOT EXISTS ( SELECT 1 FROM ap_posts b WHERE b.boost_of = p.uri AND b.boost_of != '' AND ( b.actor = ?1 OR b.received_at >= ?2 ) ) "
			+ "AND NOT EXISTS ( SELECT 1 FROM ap_posts q WHERE q.quote_of = p.uri AND q.quote_of != '' ) " // [2026-12-17] citovaný zmizí, až když zmizí ten, kdo cituje
			+ 'ORDER BY p.received_at LIMIT ?3 )'
		).bind( config.actorId, now - RETENTION_SECONDS, PURGE_LIMIT ),
		db.prepare(
			'DELETE FROM ap_accounts WHERE id IN ( SELECT a.id FROM ap_accounts a WHERE a.actor != ?1 AND MAX( a.created_at, a.checked_at ) < ?2 AND NOT EXISTS ( SELECT 1 FROM ap_posts p WHERE p.actor = a.actor ) '
			+ 'AND NOT EXISTS ( SELECT 1 FROM ap_following f WHERE f.actor = a.actor ) AND NOT EXISTS ( SELECT 1 FROM ap_notifications n WHERE n.actor = a.actor ) AND NOT EXISTS ( SELECT 1 FROM ap_relations r WHERE r.actor = a.actor ) LIMIT ?3 )'
		).bind( config.actorId, now - RETENTION_SECONDS, PURGE_LIMIT ),
		db.prepare( "DELETE FROM ap_state WHERE key LIKE 'idempotency:%' AND updated_at < ?1" ).bind( now - 86400 ),

		// [2026-12-17] co patřilo ke smazaným příspěvkům a odhlášeným aplikacím
		db.prepare( "DELETE FROM ap_edits WHERE NOT EXISTS ( SELECT 1 FROM ap_posts p WHERE p.uri = ap_edits.post AND p.kind = 'post' )" ),
		db.prepare( "DELETE FROM ap_poll_votes WHERE NOT EXISTS ( SELECT 1 FROM ap_posts p WHERE p.uri = ap_poll_votes.post AND p.kind = 'post' )" ),
		db.prepare( 'DELETE FROM ap_filter_statuses WHERE NOT EXISTS ( SELECT 1 FROM ap_posts p WHERE p.id = ap_filter_statuses.post )' ),
		db.prepare( 'DELETE FROM ap_push WHERE NOT EXISTS ( SELECT 1 FROM indieauth_tokens t WHERE t.token_hash = ap_push.token_hash AND t.expires_at > ?1 )' ).bind( now ),
	] );
};
