/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – veřejný přehled příspěvků na stránce webu /fediverzum/ (popis celku
* v mastodon.js, route functions/fediverzum/[[path]].js).
*
* Stránku s profilem účtu vytvoří export (fediverse-profile.php šablony) a místo příspěvků v ní nechá prvek s atributem
* SLOT_ATTRIBUTE. Function ji při každém zobrazení vezme ze souborů webu a do prvku doplní příspěvky z D1 – objeví se tak hned
* po odeslání z aplikace, bez exportu a bez JavaScriptu. Když se D1 přečíst nepodaří, zůstane v prvku náhradní text z exportu.
*
* Co v přehledu je: vlastní veřejné a neuvedené („unlisted“) poznámky včetně pokračování vlastních vláken, nejdřív připnuté.
* Odpovědi cizím lidem, sdílení, články webu a příspěvky jen pro sledující v něm nejsou. Popisky, jazyk a časové pásmo jsou
* v hodnotě atributu (JSON, \FUNCTIONS\MASTODON_API\profileTexts()), aby šly přeložit spolu se šablonou.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-quotes.test.mjs.
*/

import { VISIBILITY } from './activitypub.js';
import { isHtmlResponse, unconditionalRequest } from './csp-nonce.js';
import { PATHS, createContext, recordId } from './mastodon.js';
import { decodeEntities, escapeHtml, plainText } from './mastodon-html.js';
import { loadQuotes, quoteStateOf } from './mastodon-quotes.js';
import { QUOTES, findAccounts, isoOf, secondsOfPostId, selectPosts } from './mastodon-store.js';

/** @type {String} prvek, do kterého se příspěvky doplní (\VARS\MASTODON_API::PROFILE_ATTRIBUTE) */
export const SLOT_ATTRIBUTE = 'data-ddt-fediverse-posts';

/** @type {String} starší stránka: ?max_id=<číslo posledního příspěvku předchozí stránky> (jako v API Mastodonu) */
const OLDER_PARAMETER = 'max_id';

/** @type {Number} příspěvků na stránku */
const PAGE_SIZE = 20;

/** @type {Number} znaků ukázky citovaného příspěvku */
const EXCERPT_LENGTH = 300;

/** @type {Number} s – jak dlouho smí stránku držet mezipaměť */
const MAX_AGE = 60;

/** @returns {Promise<Object[]>} vlastní veřejné poznámky bez odpovědí cizím lidem */
const ownPosts = ( /** @type {Object} */ context, /** @type {String} */ condition, /** @type {Array} */ values = [] ) => selectPosts( context,
	`WHERE p.actor = ?1 AND p.kind = 'post' AND p.visibility IN ( '${ VISIBILITY.PUBLIC }', '${ VISIBILITY.UNLISTED }' ) AND substr( p.uri, 1, length( ?2 ) ) = ?2 AND ( p.in_reply_to = '' OR parent.actor = p.actor ) AND ${ condition }`,
	[ context.config.notesPrefix, ...values ] );

/**
* Příspěvky jedné stránky přehledu.
*
* @param {Number|null} before číslo příspěvku, od kterého pokračovat ke starším; null = nejnovější
* @returns {Promise<Object>} { pinned, posts, older (číslo pro další stránku nebo null), quotes (z loadQuotes()), authors (Map) }
*/
const loadPage = async function ( /** @type {Object} */ context, before )
{

	/** @type {Object[][]} */
	const [ pinned, rows ] = await Promise.all( [
		before === null ? ownPosts( context, 'p.pinned > 0 ORDER BY p.pinned DESC' ) : [],
		ownPosts( context, `p.pinned = 0 ${ before === null ? '' : 'AND p.id < ?3 ' }ORDER BY p.id DESC LIMIT ${ PAGE_SIZE + 1 }`, before === null ? [] : [ before ] ),
	] );

	/** @type {Object[]} */
	const posts = rows.slice( 0, PAGE_SIZE );

	/** @type {Object} */
	const quotes = await loadQuotes( context, [ ...pinned, ...posts ] );

	return { pinned, posts, older: rows.length > PAGE_SIZE ? posts.at( -1 ).id : null, quotes, authors: await findAccounts( context, [ ...quotes.quoted.values() ].map( ( post ) => post.actor ) ) };
};

/** @returns {Object} převod času a textů: { time( ISO ), text( jméno, hodnota ) } – nastavení z atributu stránky */
const formatterOf = function ( /** @type {String|null} */ json )
{

	/** @type {Object} */
	let settings = {};

	try {
		settings = JSON.parse( decodeEntities( json ?? '' ) ) ?? {}; // HTMLRewriter vrací hodnotu atributu s entitami (&quot;)
	} catch {
		// poškozený atribut: výchozí tvar času, bez popisků
	}

	/** @type {Intl.DateTimeFormat} */
	let format;

	try {
		format = new Intl.DateTimeFormat( settings.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: settings.timeZone || 'UTC' } );
	} catch { // pásmo nebo jazyk, které JavaScript nezná (posun „+01:00“ ve starším prostředí)
		format = new Intl.DateTimeFormat( 'cs', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' } );
	}
	return {
		time: ( /** @type {String} */ iso ) => `<time datetime="${ escapeHtml( iso ) }">${ escapeHtml( format.format( new Date( iso ) ) ) }</time>`,
		text: ( /** @type {String} */ name, /** @type {*} */ value = '' ) => escapeHtml( String( settings.texts?.[ name ] ?? ( value === '' ? '' : '%s' ) ).replace( '%s', String( value ) ) ),
	};
};

/** @returns {String} příloha */
const mediaHtml = function ( /** @type {Object} */ { type, url, preview, description, width, height } )
{

	/** @type {String} */
	const label = escapeHtml( description ?? '' );

	/** @type {String} */
	const size = width && height ? ` width="${ Number( width ) }" height="${ Number( height ) }"` : '';

	return type === 'image'
		? `<p><a href="${ escapeHtml( url ) }"><img src="${ escapeHtml( preview || url ) }" alt="${ label }"${ size } loading="lazy" decoding="async"></a></p>`
		: `<p><${ type === 'audio' ? 'audio' : 'video' } src="${ escapeHtml( url ) }" controls preload="none"${ label !== '' ? ` title="${ label }" aria-label="${ label }"` : '' }${ type === 'audio' ? '' : size }></${ type === 'audio' ? 'audio' : 'video' }></p>`;
};

/** @returns {String} výsledky ankety (hlasuje se ve fediverzu) */
const pollHtml = function ( /** @type {Object} */ poll, /** @type {Object} */ { text, time }, /** @type {Number} */ now )
{

	/** @type {Boolean} */
	const closed = Date.parse( poll.expires ) <= now * 1000;

	return `<ul>${ poll.options.map( ( option ) => `<li>${ escapeHtml( option.title ) }${ poll.hideTotals && !closed ? '' : ` – ${ text( 'votes', option.votes ) }` }</li>` ).join( '' ) }</ul><p><small>${ text( closed ? 'pollEnded' : 'pollEnds' ) } ${ time( poll.expires ) }</small></p>`;
};

/** @returns {String} citovaný příspěvek; čeká-li citace na souhlas autora, jen odkaz, odmítnutá nebo smazaná nic */
const quoteHtml = function ( /** @type {Object} */ post, /** @type {Object} */ { quotes, authors }, /** @type {Object} */ { text } )
{

	/** @type {Object|null} */
	const quote = quoteStateOf( post, quotes );

	if ( quote?.state === QUOTES.PENDING && post.data.quoteUrl ) {
		return `<p>${ text( 'quoted' ) } <a href="${ escapeHtml( post.data.quoteUrl ) }" rel="nofollow noopener">${ escapeHtml( post.data.quoteUrl ) }</a></p>`;
	}
	if ( quote?.state !== QUOTES.ACCEPTED || ![ VISIBILITY.PUBLIC, VISIBILITY.UNLISTED ].includes( quote.post.visibility ) ) {
		return '';
	}

	/** @type {Object|undefined} */
	const author = authors.get( quote.post.actor );

	/** @type {String} */
	const excerpt = quote.post.data.title || quote.post.data.summary || plainText( String( quote.post.data.content ?? '' ).replace( /<p class="quote-inline">.*?<\/p>/s, '' ) );

	/** @type {String} */
	const url = escapeHtml( quote.post.data.url || quote.post.uri );

	return `<blockquote cite="${ url }"><p>${ escapeHtml( [ ...excerpt ].length > EXCERPT_LENGTH ? [ ...excerpt ].slice( 0, EXCERPT_LENGTH ).join( '' ) + '…' : excerpt ) }</p>`
		+ `<footer><a href="${ url }" rel="nofollow noopener">${ escapeHtml( author ? `${ author.profile.name || author.username } (@${ author.username }${ author.domain !== '' ? '@' + author.domain : '' })` : quote.post.uri ) }</a></footer></blockquote>`;
};

/** @returns {String} jeden příspěvek */
const postHtml = function ( /** @type {Object} */ context, /** @type {Object} */ post, /** @type {Object} */ page, /** @type {Object} */ format )
{
	const { data } = post;
	const { text, time } = format;

	/** @type {String} */
	const media = ( data.attachments ?? [] ).map( mediaHtml ).join( '' );

	/** @returns {String} část, kterou čtenář musí rozkliknout */
	const hidden = ( /** @type {String} */ label, /** @type {String} */ content ) => `<details><summary>${ label }</summary>${ content }</details>`;

	/** @type {String} */
	const body = data.content + ( media !== '' && data.sensitive && !data.summary ? hidden( text( 'sensitive' ), media ) : media ) + ( data.poll ? pollHtml( data.poll, format, context.now ) : '' ) + quoteHtml( post, page, format );

	/** @type {String[]} */
	const details = [
		...post.pinned > 0 ? [ text( 'pinned' ) ] : [],
		`<a href="${ escapeHtml( post.uri ) }">${ time( isoOf( secondsOfPostId( post.id ) ) ) }</a>`,
		...data.edited ? [ `${ text( 'edited' ) } ${ time( data.edited ) }` ] : [],
		...post.inReplyTo !== '' ? [ `<a href="${ escapeHtml( post.inReplyTo ) }">${ text( 'thread' ) }</a>` ] : [],
	];

	/** @type {String[]} jen nenulové počty */
	const counts = [ [ 'replies', post.replies ], [ 'boosts', post.boosts ], [ 'quotes', post.quotes ], [ 'likes', post.likes ] ].filter( ( [ , count ] ) => count > 0 ).map( ( [ name, count ] ) => text( name, count ) );

	return `<article${ data.language ? ` lang="${ escapeHtml( data.language ) }"` : '' }><header><p><small>${ details.join( ' · ' ) }</small></p></header>`
		+ ( data.summary ? hidden( escapeHtml( data.summary ), body ) : body )
		+ ( counts.length ? `<footer><p><small>${ counts.join( ' · ' ) }</small></p></footer>` : '' ) + '</article>';
};

/** @returns {String} obsah prvku SLOT_ATTRIBUTE */
const pageHtml = function ( /** @type {Object} */ context, /** @type {Object} */ page, /** @type {Object} */ format, /** @type {Number|null} */ before )
{

	/** @type {String[]} */
	const links = [
		...before !== null ? [ `<a href="/${ PATHS.PROFILE }/">${ format.text( 'newest' ) }</a>` ] : [],
		...page.older !== null ? [ `<a href="/${ PATHS.PROFILE }/?${ OLDER_PARAMETER }=${ page.older }" rel="next">${ format.text( 'older' ) }</a>` ] : [],
	];

	return ( [ ...page.pinned, ...page.posts ].map( ( post ) => postHtml( context, post, page, format ) ).join( '\n' ) || `<p>${ format.text( 'empty' ) }</p>` )
		+ ( links.length ? `\n<nav aria-label="${ format.text( 'navigation' ) }"><p>${ links.join( ' · ' ) }</p></nav>` : '' );
};

/**
* GET /fediverzum/ – stránka z exportu s doplněnými příspěvky.
*
* @param {Object} event kontext Pages Function ({ request, env, params, next })
* @param {Object} options pro testy: now, fetch, waitUntil, Rewriter (třída HTMLRewriter)
* @returns {Promise<Response>}
*/
export const handleProfileRequest = async function ( /** @type {Object} */ event, /** @type {Object} */ options = {} )
{
	const { request } = event;

	/** @type {Function|undefined} */
	const Rewriter = options.Rewriter ?? globalThis.HTMLRewriter;

	/** @type {Object|null} */
	const context = createContext( event, options );

	if ( !context || !context.db || typeof Rewriter !== 'function' || ( request.method !== 'GET' && request.method !== 'HEAD' ) ) {
		return event.next();
	}

	/** @type {Number|null} */
	const before = recordId( new URL( request.url ).searchParams.get( OLDER_PARAMETER ) );

	/** @type {Array} [ stránka z exportu, příspěvky nebo null ] */
	const [ shell, page ] = await Promise.all( [
		event.next( unconditionalRequest( request ) ),
		loadPage( context, before ).catch( ( error ) => {
			console.error( error );
			return null;
		} ),
	] );

	if ( !isHtmlResponse( shell ) || !shell.ok ) {
		return shell;
	}

	/** @type {Headers} */
	const headers = new Headers( shell.headers );

	[ 'ETag', 'Last-Modified', 'Content-Length' ].forEach( ( name ) => headers.delete( name ) ); // patří k souboru bez příspěvků
	headers.set( 'Cache-Control', page ? `public, max-age=${ MAX_AGE }` : 'no-store' );
	if ( before !== null ) {
		headers.set( 'X-Robots-Tag', 'noindex' ); // na starších stránkách se příspěvky posouvají, vyhledávačům stačí první
	}

	/** @type {Response} */
	const response = new Response( shell.body, { status: shell.status, statusText: shell.statusText, headers } );

	return page ? new Rewriter().on( `[${ SLOT_ATTRIBUTE }]`, {
		element: ( /** @type {Object} */ element ) => {
			element.setInnerContent( pageHtml( context, page, formatterOf( element.getAttribute( SLOT_ATTRIBUTE ) ), before ), { html: true } );
			element.removeAttribute( SLOT_ATTRIBUTE );
		},
	} ).transform( response ) : response;
};
