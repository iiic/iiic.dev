/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – citace příspěvků (popis celku v mastodon.js). Řídí se návrhem FEP-044f
* (https://w3id.org/fep/044f), stejně jako Mastodon od verze 4.5: citovat jde jen se souhlasem autora.
*
* Vlastní citace cizího příspěvku:
* 1. Poznámka se zveřejní hned (quote = adresa citovaného, stav pending) a jeho autorovi jde žádost QuoteRequest.
* 2. Autorův server odpoví Accept s adresou schválení (QuoteAuthorization) nebo Reject (handleQuoteAnswer()). Po schválení web
*    pošle poznámku znovu i s tou adresou – teprve pak ostatní servery citovaný příspěvek ukážou.
* 3. Když autor souhlas odvolá, přijde Delete toho schválení (authorizationDeletedStatement()).
*
* Cizí citace vlastního příspěvku nebo článku webu: na QuoteRequest odpoví web sám podle toho, kdo smí příspěvek citovat
* (policyOf(); článek kdokoli). Souhlas je řádek ap_quote_grants a dokument na /api/activitypub/quotes/<číslo>, který si ostatní
* servery ověří. V aplikaci jde souhlas odvolat (revokeQuote()).
*
* Cizí citace cizího příspěvku: ukáže se, až když se citovaný příspěvek stáhl a jeho autor citaci schválil (resolveQuotes() na
* pozadí – při přijetí a při prvním zobrazení). Do té doby má stav pending a aplikace ukážou jen odkaz v textu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-quotes.test.mjs.
*/

import { CONTENT_TYPE, PUBLIC_AUDIENCE, VISIBILITY, cleanUrl, idOf, isOwnObject, jsonResponse, notConfiguredResponse, originOf, typesOf } from './activitypub.js';
import { enqueueForInboxes } from './activitypub-delivery.js';
import { hashOf } from './indieauth.js';
import { NOTE_CONTEXT, deliver, newPostId, reachable, resendNote, send } from './mastodon-actions.js';
import { ApiError, createContext, recordId } from './mastodon.js';
import { NOTIFICATIONS, announce, notificationStatement } from './mastodon-notify.js';
import { DIRECT, KINDS, QUOTES, accountStub, fetchPosts, fetchRemote, findPost, findPosts, isOwnNote, isOwnPost, loadOwnArticles, noteOf, onDomainSql, storePostsStatements } from './mastodon-store.js';

/** @type {Object} kdo smí příspěvek citovat – hodnoty parametru quote_approval_policy */
export const POLICIES = Object.freeze( {
	PUBLIC: 'public',
	FOLLOWERS: 'followers',
	NOBODY: 'nobody',
} );

/** @returns {Array} @context žádostí a schválení (funkce – moduly se importují navzájem, NOTE_CONTEXT při načítání ještě nemusí být) */
const quoteContext = () => [ NOTE_CONTEXT[ 0 ], {
	...NOTE_CONTEXT[ 1 ],
	QuoteRequest: 'https://w3id.org/fep/044f#QuoteRequest',
	QuoteAuthorization: 'https://w3id.org/fep/044f#QuoteAuthorization',
	interactingObject: { '@id': 'gts:interactingObject', '@type': '@id' },
	interactionTarget: { '@id': 'gts:interactionTarget', '@type': '@id' },
} ];

/** @type {Number} citací ověřených jedním voláním (každá až 2 požadavky a několik dotazů D1) */
const RESOLVE_LIMIT = 3;

/** @type {Number} pokusů o ověření – pak se citace ověří znovu, až když její autor příspěvek pošle upravený */
const MAX_ATTEMPTS = 3;

// -----------------------------------------------------------------------------------------------------------------------------
// Kdo smí citovat

/** @returns {Object} hodnota quote_approval_policy → jak se ukládá v příspěvku (data.quoting); soukromé příspěvky nikdo – vyhodí ApiError */
export const policyOf = function ( /** @type {String} */ policy, /** @type {String} */ visibility )
{
	if ( policy !== '' && !Object.values( POLICIES ).includes( policy ) ) {
		throw new ApiError( 422, 'Neznámé nastavení, kdo smí příspěvek citovat.' );
	}
	return {
		automatic: policy === POLICIES.NOBODY || visibility === VISIBILITY.PRIVATE || visibility === DIRECT ? [] : [ policy || POLICIES.PUBLIC ],
		manual: [],
	};
};

/** @returns {Object} vlastnost interactionPolicy poznámky; poznámka z doby před citacemi nemá nic nastavené = nikdo */
export const policyDocument = ( /** @type {Object} */ config, /** @type {Object|undefined} */ quoting ) => ( {
	canQuote: {
		automaticApproval: quoting?.automatic.length
			? quoting.automatic.map( ( who ) => who === POLICIES.PUBLIC ? PUBLIC_AUDIENCE : config.followers )
			: [ config.actorId ], // jen autor
	},
} );

/**
* Vztah účtu webu k autorům příspěvků, na kterých záleží, jestli se citace ukáže a jestli jde citovat.
*
* @returns {Promise<Map<String, Object>>} adresa profilu → { following, follower, blocked, muted, banned }
*/
export const quoteRelations = async function ( /** @type {Object} */ context, /** @type {Iterable<String>} */ actors )
{

	/** @type {String[]} */
	const wanted = [ ...new Set( actors ) ].filter( ( actor ) => actor && actor !== context.config.actorId );

	/** @type {Object[]} */
	const results = wanted.length ? ( await context.db.prepare(
		"SELECT asked.value AS actor, EXISTS ( SELECT 1 FROM ap_following f WHERE f.actor = asked.value AND f.state = 'accepted' ) AS following, EXISTS ( SELECT 1 FROM ap_followers f WHERE f.actor = asked.value ) AS follower, "
		+ 'EXISTS ( SELECT 1 FROM ap_relations r WHERE r.actor = asked.value AND r.blocked = 1 ) AS blocked, EXISTS ( SELECT 1 FROM ap_relations r WHERE r.actor = asked.value AND r.muted = 1 AND ( r.mute_until = 0 OR r.mute_until > ?2 ) ) AS muted, '
		+ `EXISTS ( SELECT 1 FROM ap_domain_blocks banned WHERE ${ onDomainSql( 'asked.value', 'banned.domain' ) } ) AS banned FROM json_each( ?1 ) asked`
	).bind( JSON.stringify( wanted ), context.now ).all() ).results : [];

	return new Map( results.map( ( row ) => [ row.actor, Object.fromEntries( Object.entries( row ).filter( ( [ key ] ) => key !== 'actor' ).map( ( [ key, value ] ) => [ key, Number( value ) === 1 ] ) ) ] ) );
};

/** @returns {Boolean} záleží u příspěvku na vztahu k autorovi (citovat smí jen jeho sledující nebo ti, které sleduje)? */
export const needsRelation = ( /** @type {Object} */ config, /** @type {Object} */ post ) => post.actor !== config.actorId && !post.data.quoting?.automatic.includes( POLICIES.PUBLIC )
	&& ( ( post.data.quoting?.automatic.length ?? 0 ) > 0 || ( post.data.quoting?.manual.length ?? 0 ) > 0 );

/**
* QuoteApproval – kdo smí příspěvek citovat a jestli to smí účet webu.
*
* @param {Object|undefined} account autor (adresy jeho kolekcí)
* @param {Object|undefined} relation z quoteRelations()
* @returns {Object} { automatic, manual, current_user }
*/
export const quoteApproval = function ( /** @type {Object} */ config, /** @type {Object} */ post, account, relation )
{

	/** @type {Boolean} */
	const own = post.actor === config.actorId;

	/** @type {Object} článek webu smí citovat kdokoli, i když ho export ještě nemá jak říct */
	const quoting = isOwnObject( config, post.uri ) ? { automatic: [ POLICIES.PUBLIC ], manual: [] } : post.data.quoting ?? { automatic: [], manual: [] };

	/** @returns {String[]} */
	const keys = ( /** @type {String[]} */ allowed ) => [ ...new Set( allowed.map( ( who ) => [ 'public', 'followers' ].includes( who ) ? who
		: who === account?.profile.followers ? 'followers' : who === account?.profile.following ? 'following' : 'unsupported_policy' ) ) ];

	/** @type {String[][]} */
	const [ automatic, manual ] = [ keys( quoting.automatic ), keys( quoting.manual ) ];

	/** @returns {Boolean} */
	const includes = ( /** @type {String[]} */ allowed ) => allowed.includes( 'public' ) || ( allowed.includes( 'followers' ) && relation?.following === true ) || ( allowed.includes( 'following' ) && relation?.follower === true );

	return {
		automatic,
		manual,
		current_user: post.visibility === DIRECT ? 'denied' : own || includes( automatic ) ? 'automatic' : includes( manual ) ? 'manual' : [ ...automatic, ...manual ].includes( 'unsupported_policy' ) ? 'unknown' : 'denied',
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Vlastní citace

/**
* Ověří, že příspěvek jde citovat, a připraví údaje pro poznámku.
*
* @param {Object|null} quote citovaný příspěvek
* @param {String} visibility viditelnost, kterou chce aplikace
* @returns {Promise<Object>} { quoted: { uri, url, actor, state, auth, inbox } nebo null, visibility } – vyhodí ApiError
*/
export const quotedFor = async function ( /** @type {Object} */ context, quote, visibility )
{
	const { config } = context;

	if ( !quote ) {
		return { quoted: null, visibility };
	}

	/** @type {Boolean} */
	const own = quote.actor === config.actorId;

	if ( quote.visibility === DIRECT || ( quote.visibility === VISIBILITY.PRIVATE && !own ) ) {
		throw new ApiError( 422, 'Citovat jde jen veřejný příspěvek.' );
	}

	/** @type {Object} */
	const quoted = { uri: quote.uri, url: quote.data.url || quote.uri, actor: quote.actor, state: QUOTES.ACCEPTED, auth: '', inbox: '' };

	if ( own ) {
		return { quoted, visibility: quote.visibility === VISIBILITY.PRIVATE && visibility !== DIRECT ? VISIBILITY.PRIVATE : visibility }; // příspěvek pro sledující se citací nesmí dostat dál
	}

	/** @type {Object} */
	const author = await reachable( context, quote.actor );

	/** @type {Object|undefined} */
	const relation = needsRelation( config, quote ) ? ( await quoteRelations( context, [ quote.actor ] ) ).get( quote.actor ) : undefined;

	if ( quoteApproval( config, quote, author, relation ).current_user === 'denied' ) {
		throw new ApiError( 422, 'Autor citování tohoto příspěvku nepovolil.' );
	}
	return { quoted: { ...quoted, state: QUOTES.PENDING, inbox: author.inbox }, visibility };
};

/** @returns {Object} žádost o souhlas s citací – i s celou poznámkou (neveřejnou by si server autora stáhnout nemohl) */
export const quoteRequestActivity = ( /** @type {Object} */ config, /** @type {Object} */ post, /** @type {Object} */ document ) => ( {
	'@context': quoteContext(),
	id: `${ config.actorId }#quote-requests/${ post.id }`,
	type: 'QuoteRequest',
	actor: config.actorId,
	object: post.quoteOf,
	instrument: document,
} );

/**
* Accept / Reject naší žádosti o souhlas.
*
* @param {Object} facts údaje odesílatele (actorFacts())
* @returns {Promise<Boolean>} byla to odpověď na žádost o citaci?
*/
export const handleQuoteAnswer = async function ( /** @type {Object} */ activity, facts, /** @type {Object} */ context, /** @type {Boolean} */ accepted )
{
	const { db, config } = context;

	/** @type {String} */
	const prefix = config.actorId + '#quote-requests/';

	/** @type {String} */
	const id = idOf( activity.object );

	if ( !id.startsWith( prefix ) && !typesOf( activity.object ).includes( 'QuoteRequest' ) ) {
		return false;
	}

	/** @type {Object|null} */
	const post = await findPost( context, id.startsWith( prefix ) ? config.notesPrefix + id.slice( prefix.length ) : idOf( activity.object.instrument ) );

	if ( !post || post.actor !== config.actorId || post.quoteOf === '' || post.quoteState === QUOTES.DELETED || ( await findPost( context, post.quoteOf ) )?.actor !== facts.id ) {
		return true;
	}

	/** @type {String} */
	const authorization = cleanUrl( idOf( activity.result ), true );

	if ( !accepted ) {
		await refuseStatement( context, 'uri = ?1 AND quote_of != \'\'', [ post.uri ] ).run();
	} else if ( authorization !== '' && originOf( authorization ) === originOf( facts.id ) && authorization !== post.quoteAuth ) {

		/** @type {Object} */
		const approved = { ...post, quoteState: QUOTES.ACCEPTED, quoteAuth: authorization };

		await resendNote( context, approved, [ db.prepare( 'UPDATE ap_posts SET quote_state = ?2, quote_auth = ?3 WHERE uri = ?1' ).bind( post.uri, approved.quoteState, approved.quoteAuth ) ] );
	}
	return true;
};

/** @returns {Object} příkaz D1: autor citaci odmítl, nebo (už schválenou) odvolal */
const refuseStatement = ( /** @type {Object} */ context, /** @type {String} */ where, /** @type {Array} */ values ) => context.db.prepare(
	`UPDATE ap_posts SET quote_state = CASE WHEN quote_state IN ( '${ QUOTES.ACCEPTED }', '${ QUOTES.REVOKED }' ) THEN '${ QUOTES.REVOKED }' ELSE '${ QUOTES.REJECTED }' END, quote_auth = '' WHERE ${ where }`
).bind( ...values );

/** Delete schválení od autora citovaného příspěvku (id je z jeho domény – ověřuje handleDelete() v mastodon-inbox.js) */
export const authorizationDeletedStatement = ( /** @type {Object} */ context, /** @type {String} */ id, /** @type {String} */ actor ) => refuseStatement( context, "quote_of != '' AND quote_auth = ?1 AND quote_of IN ( SELECT uri FROM ap_posts WHERE actor = ?2 )", [ id, actor ] );

/** Změní, kdo smí vlastní poznámku citovat (dřív schválené citace platí dál) */
export const changeQuotePolicy = async function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {String} */ policy )
{
	if ( !isOwnNote( context.config, post.uri ) || post.kind !== KINDS.POST ) {
		throw new ApiError( 422, isOwnPost( context.config, post.uri ) ? 'Články webu smí citovat každý.' : 'Nastavit, kdo smí citovat, jde jen u vlastního příspěvku.' );
	}

	/** @type {Object} */
	const quoting = policyOf( policy, post.visibility );

	if ( JSON.stringify( quoting ) !== JSON.stringify( post.data.quoting ) ) {
		await resendNote( context, { ...post, data: { ...post.data, quoting } }, [ context.db.prepare( "UPDATE ap_posts SET data = json_set( data, '$.quoting', json( ?2 ) ) WHERE uri = ?1" ).bind( post.uri, JSON.stringify( quoting ) ) ] );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Citace vlastních příspěvků

/** @returns {Object} dokument schválení (bez @context) */
const authorizationDocument = ( /** @type {Object} */ config, /** @type {Object} */ grant ) => ( {
	id: config.quotesPrefix + grant.id,
	type: 'QuoteAuthorization',
	attributedTo: config.actorId,
	interactingObject: grant.quoting,
	interactionTarget: grant.post,
} );

/** @returns {Object[]} příkazy D1: smazaný vlastní příspěvek – schválení zaniknou a citace ukazují, že citovaný příspěvek už není */
export const forgetQuotesStatements = ( /** @type {Object} */ context, /** @type {String} */ uri ) => [
	context.db.prepare( `UPDATE ap_posts SET quote_state = '${ QUOTES.DELETED }', quote_auth = '' WHERE quote_of = ?1 AND quote_of != ''` ).bind( uri ),
	context.db.prepare( 'DELETE FROM ap_quote_grants WHERE post = ?1' ).bind( uri ),
];

/** @returns {Promise<Boolean>} smí účet citovat vlastní příspěvek target? null = takový veřejný příspěvek web nemá */
const mayQuote = async function ( /** @type {Object} */ context, /** @type {String} */ target, /** @type {String} */ actor )
{
	const { db, config } = context;

	if ( isOwnObject( config, target ) ) {
		return await db.prepare( 'SELECT 1 AS found FROM ap_objects WHERE id = ?1 AND deleted = 0' ).bind( target ).first() ? true : null;
	}

	/** @type {Object|null} */
	const row = isOwnNote( config, target ) ? await db.prepare( "SELECT p.data ->> '$.quoting.automatic[0]' AS policy, EXISTS ( SELECT 1 FROM ap_followers WHERE actor = ?2 ) AS follower FROM ap_posts p WHERE p.uri = ?1 AND p.kind = 'post' AND p.visibility IN ( 'public', 'unlisted' )" ).bind( target, actor ).first() : null;

	return row ? row.policy === POLICIES.PUBLIC || ( row.policy === POLICIES.FOLLOWERS && Number( row.follower ) === 1 ) : null;
};

/** QuoteRequest: někdo chce citovat vlastní příspěvek nebo článek webu */
export const handleQuoteRequest = async function ( /** @type {Object} */ activity, /** @type {Object} */ facts, /** @type {Object} */ context )
{
	const { db, config, now } = context;

	/** @type {String} */
	const id = cleanUrl( idOf( activity ), true );

	/** @type {String} */
	const target = idOf( activity.object );

	/** @type {String} */
	const quoting = cleanUrl( idOf( activity.instrument ), true );

	if ( originOf( id ) !== originOf( facts.id ) || originOf( quoting ) !== originOf( facts.id ) || !isOwnPost( config, target ) ) {
		return;
	}

	/** @type {Boolean|null} */
	const allowed = await mayQuote( context, target, facts.id );

	if ( allowed === null ) {
		return;
	}

	/** @type {Object|null} stejná žádost podruhé dostane stejné schválení, odvolaná už žádné */
	const known = await db.prepare( 'SELECT id, post, revoked FROM ap_quote_grants WHERE quoting = ?1' ).bind( quoting ).first();

	/** @type {Object} */
	const answer = { '@context': quoteContext(), actor: config.actorId, object: { id, type: 'QuoteRequest', actor: facts.id, object: target, instrument: quoting } };

	/** @type {Object[]} */
	const statements = [];

	if ( known ? Number( known.revoked ) || known.post !== target : !allowed ) {
		Object.assign( answer, { id: `${ config.actorId }#rejects/quote-requests/${ ( await hashOf( id ) ).slice( 0, 22 ) }`, type: 'Reject' } );
	} else {

		/** @type {Object|null} vložený příspěvek podepsal autor spolu s aktivitou, jinak se stáhne */
		const note = await noteOf( context, typeof activity.instrument === 'object' ? activity.instrument : await fetchRemote( context, quoting ).catch( ( error ) => {
			if ( error.status >= 400 && error.status < 500 ) {
				return null;
			}
			throw error; // server teď neodpovídá – schránka odmítne dočasně a žádost přijde znovu
		} ), { actor: facts.id } );

		if ( !note || note.uri !== quoting || note.quoteOf !== target ) {
			return;
		}

		/** @type {Number} */
		const grant = Number( known?.id ?? newPostId( now ) );

		Object.assign( answer, { id: `${ config.actorId }#accepts/quote-requests/${ grant }`, type: 'Accept', result: config.quotesPrefix + grant } );
		statements.push(
			db.prepare( 'INSERT OR IGNORE INTO ap_quote_grants ( id, post, quoting, actor, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5 )' ).bind( grant, target, quoting, facts.id, now ),
			...await storePostsStatements( context, [ { ...note, quoteState: QUOTES.ACCEPTED, quoteAuth: answer.result } ], [ await accountStub( facts.id, /^@([^@]+)@/.exec( facts.handle )?.[ 1 ] ?? '', { name: facts.name, url: facts.url, avatar: facts.icon } ) ] ),
			notificationStatement( context, NOTIFICATIONS.QUOTE, quoting + '#quote', facts.id, quoting ),
		);
	}
	announce( context, await db.batch( [ ...statements, ...enqueueForInboxes( db, answer, [ facts.inbox ], now ) ] ) );
	context.background( deliver( context, answer.id, 1 ) );
};

/** POST v1/statuses/:id/quotes/:quoting_status_id/revoke – odvolá souhlas s citací vlastního příspěvku */
export const revokeQuote = async function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object|null} */ quoting )
{
	const { db, config } = context;

	if ( post.actor !== config.actorId ) {
		throw new ApiError( 403, 'Odvolat jde jen citaci vlastního příspěvku.' );
	}

	/** @type {Object|null} */
	const grant = quoting?.quoteOf === post.uri ? await db.prepare( 'SELECT g.*, a.inbox FROM ap_quote_grants g LEFT JOIN ap_actors a ON a.id = g.actor WHERE g.quoting = ?1 AND g.post = ?2' ).bind( quoting.uri, post.uri ).first() : null;

	if ( !grant ) {
		throw new ApiError( 404, 'Record not found' );
	}
	if ( Number( grant.revoked ) ) {
		return;
	}

	/** @type {Object} */
	const authorization = authorizationDocument( config, grant );

	await send( context, [
		db.prepare( 'UPDATE ap_quote_grants SET revoked = 1 WHERE id = ?1' ).bind( grant.id ),
		refuseStatement( context, 'uri = ?1', [ quoting.uri ] ),
	], { '@context': quoteContext(), id: authorization.id + '#delete', type: 'Delete', actor: config.actorId, to: [ PUBLIC_AUDIENCE ], object: authorization }, { followers: true, inboxes: [ grant.inbox ].filter( Boolean ) } );
};

/** GET /api/activitypub/quotes/<číslo> – dokument schválení, podle kterého si ostatní servery citaci ověří; odvolané 404 */
export const handleQuoteAuthorizationRequest = async function ( /** @type {Object} */ event, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const context = createContext( event, options );

	if ( !context ) {
		return notConfiguredResponse();
	}
	if ( event.request.method !== 'GET' && event.request.method !== 'HEAD' ) {
		return jsonResponse( { error: 'Schválení citace se čte požadavkem GET.' }, 405, { Allow: 'GET, HEAD' } );
	}

	/** @type {Object|null} bez migrace 0013 žádné není */
	const grant = await context.db.prepare( 'SELECT id, post, quoting FROM ap_quote_grants WHERE id = ?1 AND revoked = 0' ).bind( recordId( event.params?.id ) ?? 0 ).first().catch( () => null );

	/** @type {Object} */
	const headers = { 'Access-Control-Allow-Origin': '*' };

	return grant ? jsonResponse( { '@context': quoteContext(), ...authorizationDocument( context.config, grant ) }, 200, headers, CONTENT_TYPE ) : jsonResponse( { error: 'Takové schválení citace není.' }, 404, headers );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Cizí citace

/** @returns {Promise<String>} stav citace po ověření, '' = teď se to nepovedlo (zkusí se znovu) */
const verifiedState = async function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object} */ quoted )
{
	const { db, config } = context;

	if ( quoted.actor === post.actor ) {
		return QUOTES.ACCEPTED; // sám sebe smí citovat každý
	}
	if ( quoted.actor === config.actorId ) {
		return await db.prepare( 'SELECT 1 AS found FROM ap_quote_grants WHERE quoting = ?1 AND post = ?2 AND revoked = 0' ).bind( post.uri, quoted.uri ).first() ? QUOTES.ACCEPTED : '';
	}
	if ( post.quoteAuth === '' || originOf( post.quoteAuth ) !== originOf( quoted.actor ) ) {
		return ''; // souhlas ještě není – přijde v upraveném příspěvku
	}
	try {

		/** @type {Object} */
		const document = await fetchRemote( context, post.quoteAuth );

		return typesOf( document ).includes( 'QuoteAuthorization' ) && idOf( document.attributedTo ) === quoted.actor && idOf( document.interactingObject ) === post.uri && idOf( document.interactionTarget ) === quoted.uri ? QUOTES.ACCEPTED : QUOTES.REJECTED;
	} catch ( error ) {
		console.warn( `Schválení citace ${ post.quoteAuth } nejde ověřit: ${ error?.message ?? error }` );
		return [ 404, 410 ].includes( error.status ) ? QUOTES.REVOKED : '';
	}
};

/** @returns {Boolean} má se citace ověřit (nebo se má stáhnout citovaný příspěvek, který v D1 není)? */
export const isUnresolved = ( /** @type {Object} */ config, /** @type {Object} */ post, /** @type {Object|undefined} */ quoted ) => post.quoteOf !== '' && post.attempts < MAX_ATTEMPTS
	&& ( post.actor !== config.actorId && [ QUOTES.PENDING, QUOTES.LEGACY ].includes( post.quoteState ) || ( post.quoteState === QUOTES.ACCEPTED && !quoted ) );

/** Stáhne citované příspěvky a ověří souhlas jejich autorů (na pozadí); nepovedené se zkusí nejvýš MAX_ATTEMPTS× */
export const resolveQuotes = async function ( /** @type {Object} */ context, /** @type {String[]} */ uris )
{
	const { db, config } = context;

	/** @type {Object[]} */
	const posts = [ ...( await findPosts( context, uris.slice( 0, RESOLVE_LIMIT ) ) ).values() ].filter( ( post ) => post.quoteOf !== '' );

	/** @type {String[]} */
	const wanted = posts.map( ( post ) => post.quoteOf );

	if ( !posts.length ) {
		return;
	}
	if ( wanted.some( ( uri ) => isOwnObject( config, uri ) ) ) {
		await loadOwnArticles( context );
	}

	/** @type {Map<String, String>} žádaná adresa → ID (po přesměrování se může lišit) */
	const found = await fetchPosts( context, wanted, RESOLVE_LIMIT );

	/** @type {Map<String, Object>} */
	const quoted = await findPosts( context, found.values() );

	/** @type {Object[]} */
	const statements = await Promise.all( posts.map( async ( post ) => {

		/** @type {Object|undefined} */
		const target = quoted.get( found.get( post.quoteOf ) ?? '' );

		/** @type {String} */
		const state = !target ? '' : post.quoteState === QUOTES.ACCEPTED ? QUOTES.ACCEPTED : await verifiedState( context, post, target );

		return state === ''
			? db.prepare( 'UPDATE ap_posts SET attempts = attempts + 1 WHERE uri = ?1' ).bind( post.uri )
			: db.prepare( 'UPDATE ap_posts SET quote_state = ?2, quote_of = ?3 WHERE uri = ?1 AND quote_of = ?4' ).bind( post.uri, state, target.uri, post.quoteOf );
	} ) );

	await db.batch( statements );
};

/**
* Citace k zobrazení: ke každému příspěvku stav a citovaný příspěvek. Co je potřeba ověřit nebo stáhnout, se dožene na pozadí
* (jednou za požadavek).
*
* @param {Object[]} posts příspěvky ze selectPosts()
* @returns {Promise<Object>} { quoted: Map adresa → příspěvek, nested: totéž pro citace uvnitř citovaných (aplikace dostane jen jejich číslo), relations: Map z quoteRelations() }
*/
export const loadQuotes = async function ( /** @type {Object} */ context, posts )
{
	const { config } = context;

	/** @returns {Promise<Map<String, Object>>} */
	const targetsOf = ( /** @type {Object[]} */ quoting ) => findPosts( context, quoting.filter( ( post ) => post.quoteState === QUOTES.ACCEPTED ).map( ( post ) => post.quoteOf ) );

	/** @type {Map<String, Object>} */
	const quoted = await targetsOf( posts );

	/** @type {Map<String, Object>} */
	const nested = await targetsOf( [ ...quoted.values() ] );

	/** @type {String[]} */
	const unresolved = posts.filter( ( post ) => isUnresolved( config, post, quoted.get( post.quoteOf ) ) ).map( ( post ) => post.uri );

	if ( unresolved.length && !context.quotesResolved ) {
		context.quotesResolved = true;
		context.background( resolveQuotes( context, unresolved ) );
	}
	return { quoted, nested, relations: await quoteRelations( context, [ ...quoted.values(), ...nested.values(), ...posts.filter( ( post ) => needsRelation( config, post ) ) ].map( ( post ) => post.actor ) ) };
};

/** @returns {Object|null} stav citace pro API { state, post (citovaný příspěvek nebo null) }, null = nic necituje (nebo jen odkazem v textu) */
export const quoteStateOf = function ( /** @type {Object} */ post, /** @type {Object} */ { quoted, nested, relations } )
{
	if ( !post.quoteOf || post.quoteState === QUOTES.LEGACY || post.quoteState === '' ) {
		return null;
	}
	if ( post.quoteState !== QUOTES.ACCEPTED ) {
		return { state: post.quoteState, post: null };
	}

	/** @type {Object|undefined} */
	const target = quoted.get( post.quoteOf ) ?? nested.get( post.quoteOf );

	/** @type {Object|undefined} */
	const relation = relations.get( target?.actor );

	return target
		? { state: relation?.blocked ? 'blocked_account' : relation?.banned ? 'blocked_domain' : relation?.muted ? 'muted_account' : QUOTES.ACCEPTED, post: target }
		: { state: post.attempts < MAX_ATTEMPTS ? QUOTES.PENDING : 'unauthorized', post: null }; // ještě se stahuje / nejde stáhnout
};

/** @returns {Promise<Object[]>} příkazy D1 k oznámení: web cituje příspěvek, který autor upravil */
export const quotedUpdateStatements = async ( /** @type {Object} */ context, /** @type {Object} */ note, /** @type {String} */ actor ) => ( await context.db.prepare(
	"SELECT uri FROM ap_posts WHERE quote_of = ?1 AND quote_of != '' AND quote_state = 'accepted' AND actor = ?2 AND kind = 'post' LIMIT 5"
).bind( note.uri, context.config.actorId ).all() ).results.map( ( row ) => notificationStatement( context, NOTIFICATIONS.QUOTED_UPDATE, `${ row.uri }#quoted-update-${ note.data.edited }`, actor, row.uri ) );
