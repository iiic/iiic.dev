/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – HTML: čištění obsahu z cizích serverů a text vlastní poznámky → HTML
* (popis celku v mastodon.js).
*
* Aplikace obsah příspěvku vkládají do stránky tak, jak jim ho server dá – čistit ho musí server (u Mastodonu totéž). Výstup
* sanitizeHtml() se skládá znovu jen z povolených značek a atributů: text má vždy zakódované < a >, atributy vznikají
* z ověřených hodnot a značky jsou vždy uzavřené. Nezáleží tak na tom, jestli prohlížeč a tenhle kód čtou pokažené HTML
* stejně. (HTMLRewriter je jen v Cloudflare, v testech v Node není.)
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs.
*/

/** @type {Number} znaků HTML, které se čtou (zbytek se zahodí) */
export const MAX_HTML_CHARACTERS = 64 * 1024;

/** @type {Map<String, String[]>} značka ve vstupu → značky ve výstupu (nadpisy jako odstavec s tučným textem – jako Mastodon) */
const TAGS = new Map( [
	...[ 'p', 'br', 'span', 'a', 'del', 's', 'pre', 'blockquote', 'code', 'b', 'strong', 'u', 'i', 'em', 'ul', 'ol', 'li' ].map( ( tag ) => [ tag, [ tag ] ] ),
	...[ 'h1', 'h2', 'h3', 'h4', 'h5', 'h6' ].map( ( tag ) => [ tag, [ 'p', 'strong' ] ] ),
] );

/** @type {Set<String>} značky, jejichž obsah se zahodí celý */
const DROPPED = new Set( [ 'script', 'style', 'template', 'noscript', 'iframe', 'object', 'svg', 'math', 'title', 'textarea', 'select' ] );

/** @type {RegExp} třídy, podle kterých aplikace poznají zmínky, štítky a zkrácené odkazy */
const CLASS_PATTERN = /^(?:h-card|u-url|mention|hashtag|ellipsis|invisible|quote-inline)$/;

/** @type {Map<String, String>} pojmenované entity, které se dekódují v atributech a v textu bez značek */
const ENTITIES = new Map( Object.entries( { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', sol: '/', period: '.', commat: '@', num: '#', Tab: '\t', NewLine: '\n' } ) );

/** @type {Object<String, String>} */
const ESCAPES = Object.freeze( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } );

/** @returns {String} text do HTML i do atributu v uvozovkách */
export const escapeHtml = ( /** @type {*} */ text ) => String( text ?? '' ).replace( /[&<>"']/g, ( character ) => ESCAPES[ character ] );

/** @returns {String} hodnota s dekódovanými entitami (číselné a ENTITIES) */
export const decodeEntities = ( /** @type {String} */ text ) => text.replace( /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z]{2,10}));?/g, ( match, decimal, hexadecimal, name ) => {
	if ( name !== undefined ) {
		return ENTITIES.get( name ) ?? match;
	}

	/** @type {Number} */
	const code = decimal !== undefined ? Number( decimal ) : parseInt( hexadecimal, 16 );

	return code > 0 && code <= 0x10FFFF && !( code >= 0xD800 && code <= 0xDFFF ) ? String.fromCodePoint( code ) : '';
} );

/** @returns {String} adresa http(s) nebo mailto, '' = jiná (javascript:, data:, relativní…) */
export const safeHref = function ( /** @type {*} */ value )
{
	try {

		/** @type {URL} */
		const url = new URL( String( value ) );

		return [ 'http:', 'https:', 'mailto:' ].includes( url.protocol ) ? url.href : '';
	} catch {
		return '';
	}
};

/** @returns {Number} index znaku > na konci značky, -1 = neuzavřená (> uvnitř uvozovek značku nekončí) */
const tagEnd = function ( /** @type {String} */ html, /** @type {Number} */ start )
{

	/** @type {String} */
	let quote = '';

	for ( let index = start; index < html.length; index++ ) {

		/** @type {String} */
		const character = html[ index ];

		if ( quote !== '' ) {
			quote = character === quote ? '' : quote;
		} else if ( character === '>' ) {
			return index;
		} else if ( ( character === '"' || character === "'" ) && html[ index - 1 ] === '=' ) {
			quote = character;
		}
	}
	return -1;
};

/** @returns {String} povolené atributy značky pro výstup (s mezerou na začátku) */
const attributesOf = function ( /** @type {String} */ tag, /** @type {String} */ source )
{

	/** @type {Map<String, String>} */
	const attributes = new Map();

	for ( const match of source.matchAll( /([a-zA-Z][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g ) ) {
		if ( !attributes.has( match[ 1 ].toLowerCase() ) ) {
			attributes.set( match[ 1 ].toLowerCase(), decodeEntities( match[ 2 ] ?? match[ 3 ] ?? match[ 4 ] ?? '' ) );
		}
	}

	/** @type {String} */
	let result = '';

	if ( tag === 'a' ) {

		/** @type {String} */
		const href = safeHref( ( attributes.get( 'href' ) ?? '' ).trim() );

		if ( href === '' ) {
			return '';
		}
		result += ` href="${ escapeHtml( href ) }" rel="nofollow noopener noreferrer" target="_blank"`;
	}
	if ( tag === 'p' && /(?:^|\s)quote-inline(?:\s|$)/.test( attributes.get( 'class' ) ?? '' ) ) { // [2026-12-17] „RE: adresa“ nad citací – aplikace, které citaci ukážou, ho schovají
		result += ' class="quote-inline"';
	}
	if ( tag === 'a' || tag === 'span' ) {

		/** @type {String[]} */
		const classes = ( attributes.get( 'class' ) ?? '' ).split( /\s+/ ).filter( ( name ) => CLASS_PATTERN.test( name ) );

		result += classes.length ? ` class="${ classes.join( ' ' ) }"` : '';
		result += attributes.get( 'translate' ) === 'no' ? ' translate="no"' : '';
	}
	if ( tag === 'ol' && /^-?\d{1,6}$/.test( attributes.get( 'start' ) ?? '' ) ) {
		result += ` start="${ attributes.get( 'start' ) }"`;
	}
	return result;
};

/** @returns {String} HTML z cizího serveru jen z povolených značek */
export const sanitizeHtml = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const html = typeof value === 'string' ? value.slice( 0, MAX_HTML_CHARACTERS ) : '';

	/** @type {String[]} */
	const output = [];

	/** @type {Object[]} otevřené značky: { tag (ve vstupu), closing (text uzavření) } */
	const stack = [];

	/** @type {Number} */
	let position = 0;

	while ( position < html.length ) {

		/** @type {Number} */
		const start = html.indexOf( '<', position );

		output.push( html.slice( position, start === -1 ? html.length : start ).replaceAll( '>', '&gt;' ) );
		if ( start === -1 ) {
			break;
		}
		if ( html.startsWith( '<!--', start ) ) {

			/** @type {Number} */
			const end = html.indexOf( '-->', start + 4 );

			position = end === -1 ? html.length : end + 3;
			continue;
		}
		if ( !/[a-zA-Z/!?]/.test( html[ start + 1 ] ?? '' ) ) { // „a < b“ – obyčejný text
			output.push( '&lt;' );
			position = start + 1;
			continue;
		}

		/** @type {Number} */
		const end = tagEnd( html, start + 1 );

		if ( end === -1 ) {
			break; // neuzavřená značka na konci – prohlížeč ji taky zahodí
		}
		position = end + 1;

		/** @type {RegExpExecArray|null} */
		const match = /^(\/?)([a-zA-Z][a-zA-Z0-9]*)/.exec( html.slice( start + 1, Math.min( end, start + 40 ) ) );

		if ( !match ) {
			continue; // <!doctype>, <?xml>…
		}

		/** @type {String} */
		const tag = match[ 2 ].toLowerCase();

		if ( match[ 1 ] === '/' ) {

			/** @type {Number} */
			const opened = stack.findLastIndex( ( item ) => item.tag === tag );

			if ( opened !== -1 ) { // uzavřít i všechno, co zůstalo otevřené uvnitř
				stack.splice( opened ).reverse().forEach( ( item ) => output.push( item.closing ) );
			}
			continue;
		}
		if ( DROPPED.has( tag ) ) {

			/** @type {RegExp} */
			const closing = new RegExp( `</${ tag }\\s*>`, 'gi' );

			closing.lastIndex = position;
			position = closing.exec( html ) ? closing.lastIndex : html.length;
			continue;
		}

		/** @type {String[]|undefined} */
		const tags = TAGS.get( tag );

		if ( !tags || stack.length > 50 ) {
			continue; // neznámá značka (nebo nesmyslně hluboko) – obsah zůstane
		}
		if ( tag === 'br' ) {
			output.push( '<br>' );
			continue;
		}

		/** @type {String} */
		const attributes = attributesOf( tag, html.slice( start + 1 + match[ 0 ].length, end ) );

		if ( tag === 'a' && attributes === '' ) {
			continue; // odkaz bez použitelné adresy – zůstane text
		}
		output.push( tags.map( ( name ) => `<${ name }${ name === tag ? attributes : '' }>` ).join( '' ) );
		stack.push( { tag, closing: [ ...tags ].reverse().map( ( name ) => `</${ name }>` ).join( '' ) } );
	}
	stack.reverse().forEach( ( item ) => output.push( item.closing ) );
	return output.join( '' );
};

/** @returns {String} text bez značek (jména, popisy, náhledy) */
export const plainText = ( /** @type {*} */ html ) => decodeEntities( sanitizeHtml( html ).replace( /<br>|<\/(?:p|li)>/g, ' ' ).replace( /<[^>]*>/g, '' ) ).replace( /\s+/g, ' ' ).trim();

// -----------------------------------------------------------------------------------------------------------------------------
// Vlastní poznámka

/** @type {RegExp} adresa | zmínka @jméno(@doména) | #štítek */
const TOKENS = /(https?:\/\/[^\s<>"'`]+)|(?<![\p{L}\p{N}_/@.])@([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)(?:@([\p{L}\p{N}.-]+\.\p{L}{2,}(?::\d{1,5})?))?|(?<![\p{L}\p{N}_&/])#([\p{L}\p{N}_]*[\p{L}_][\p{L}\p{N}_]*)/gu;

/** @returns {Object} { mentions: [ 'jméno@doména' | 'jméno' ] malými písmeny, tags: [ štítek ] } bez opakování */
export const tokensOf = function ( /** @type {String} */ text )
{

	/** @type {Set<String>} */
	const mentions = new Set();

	/** @type {Map<String, String>} */
	const tags = new Map();

	for ( const [ , url, username, domain, tag ] of text.matchAll( TOKENS ) ) {
		if ( url !== undefined ) {
			continue;
		}
		if ( username !== undefined ) {
			mentions.add( ( username + ( domain !== undefined ? '@' + domain : '' ) ).toLowerCase() );
		} else if ( !tags.has( tag.toLowerCase() ) ) {
			tags.set( tag.toLowerCase(), tag );
		}
	}
	return { mentions: [ ...mentions ], tags: [ ...tags.values() ] };
};

/** @returns {String} <a> se zkráceným zobrazením jako Mastodon (bez https://, konec dlouhé adresy skrytý) */
const linkHtml = function ( /** @type {String} */ url )
{

	/** @type {String} */
	const href = safeHref( url );

	if ( href === '' ) {
		return escapeHtml( url );
	}

	/** @type {String} */
	const prefix = /^https?:\/\/(?:www\.)?/i.exec( url )?.[ 0 ] ?? '';

	/** @type {String} */
	const shown = url.slice( prefix.length, prefix.length + 30 );

	/** @type {String} */
	const rest = url.slice( prefix.length + 30 );

	return `<a href="${ escapeHtml( href ) }" rel="nofollow noopener noreferrer" target="_blank" translate="no"><span class="invisible">${ escapeHtml( prefix ) }</span><span${ rest !== '' ? ' class="ellipsis"' : '' }>${ escapeHtml( shown ) }</span><span class="invisible">${ escapeHtml( rest ) }</span></a>`;
};

/**
* Text poznámky → HTML: odstavce, konce řádků, odkazy, zmínky a štítky (stejné značky jako Mastodon).
*
* @param {Map<String, Object>} mentions 'jméno@doména' (tak, jak je v tokensOf()) → { username, url }; neznámá zmínka zůstane textem
* @param {Function} tagUrl štítek → adresa
* @returns {String}
*/
export const textToHtml = function ( /** @type {String} */ text, /** @type {Map<String, Object>} */ mentions, /** @type {Function} */ tagUrl )
{

	/** @returns {String} */
	const inline = ( /** @type {String} */ line ) => {

		/** @type {String} */
		let html = '';

		/** @type {Number} */
		let position = 0;

		for ( const match of line.matchAll( TOKENS ) ) {

			/** @type {String} */
			let token = match[ 0 ];

			/** @type {String} */
			let replacement = '';

			if ( match[ 1 ] !== undefined ) { // interpunkce za adresou k ní nepatří, závorka jen když je v adrese i otevírací
				token = token.replace( /[.,;:!?…“”]+$/u, '' );
				while ( token.endsWith( ')' ) && token.split( ')' ).length > token.split( '(' ).length ) {
					token = token.slice( 0, -1 );
				}
				replacement = linkHtml( token );
			} else if ( match[ 2 ] !== undefined ) {

				/** @type {Object|undefined} */
				const account = mentions.get( ( match[ 2 ] + ( match[ 3 ] !== undefined ? '@' + match[ 3 ] : '' ) ).toLowerCase() );

				replacement = account ? `<span class="h-card" translate="no"><a href="${ escapeHtml( account.url ) }" class="u-url mention">@<span>${ escapeHtml( account.username ) }</span></a></span>` : escapeHtml( token );
			} else {
				replacement = `<a href="${ escapeHtml( tagUrl( match[ 4 ] ) ) }" class="mention hashtag" rel="tag">#<span>${ escapeHtml( match[ 4 ] ) }</span></a>`;
			}
			html += escapeHtml( line.slice( position, match.index ) ) + replacement;
			position = match.index + token.length;
		}
		return html + escapeHtml( line.slice( position ) );
	};

	return text.replace( /\r\n?/g, '\n' ).trim().split( /\n{2,}/ ).filter( ( paragraph ) => paragraph !== '' )
		.map( ( paragraph ) => `<p>${ paragraph.split( '\n' ).map( inline ).join( '<br>' ) }</p>` ).join( '' );
};
