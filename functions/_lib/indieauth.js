/**
* [2026-12-11] IndieAuth – přihlášení aplikací (Quill, iA Writer, Micropublish…) účtem statického webu, aby do něj mohly
* publikovat přes Micropub (functions/_lib/micropub.js). Šablona domdocument-template, README „Publikování z aplikací
* (Micropub a IndieAuth)“, functions/README.md stejná sekce. Specifikace: indieauth.spec.indieweb.org (OAuth 2.0 s PKCE).
*
*   GET  /api/indieauth/metadata    popis serveru (rel="indieauth-metadata" na úvodní stránce, issuer = adresa webu)
*   GET  /api/indieauth/authorize   žádost aplikace → přesměrování na stránku souhlasu CONSENT_PAGE_PATH (statická stránka
*                                   webu, vytváří ji export; přihlášení přístupovým klíčem a tlačítka Povolit / Zamítnout)
*   POST /api/indieauth/authorize   výměna kódu jen za identitu (aplikace nechce token) → { me, profile? }
*   POST /api/indieauth/consent     pro stránku souhlasu (JSON, cookie relace, jen stejná adresa): check / approve / deny
*   POST /api/indieauth/token       kód → přístupový a obnovovací token; obnovovací token → nové tokeny; action=revoke
*   POST /api/indieauth/revoke      odvolání tokenu (vždy 200)
*   POST /api/indieauth/introspect  údaje o tokenu – jen s tímtéž tokenem v hlavičce Authorization
*
* Identita (me) je vždy adresa webu (https://doména/): web má jeden profil a aplikace se přihlašuje „jako web“. Povolit
* aplikaci smí jen účet z AUTHORS_VARIABLE – ID účtů z D1 (přihlášení přístupovým klíčem) propojených s uživatelem
* WordPressu, který smí publikovat; seznam zapisuje export do wrangler.toml. Odebraný autor (po exportu a nasazení)
* ztratí i vydané tokeny – kontroluje se při každém použití.
*
* Bezpečnost: PKCE S256 povinně, kód jednorázový na CODE_TTL, tokeny a kódy v D1 jen jako SHA-256, adresa pro návrat
* (redirect_uri) na jiném webu než aplikace jen tehdy, když ji aplikace zveřejnila (metadata JSON, <link rel="redirect_uri">
* nebo hlavička Link na adrese client_id) – stáhne se až pro přihlášeného autora, cizí návštěvník tím web stahovat cizí
* adresy nedonutí. Stránka souhlasu volá API jen ze stejné adresy (Origin) s cookie relace SameSite=Strict. Všechny trasy
* přijímají jen na hlavní adrese webu (ORIGIN_VARIABLE) – na *.pages.dev neplatí pravidla zóny (Rate limiting, WAF).
*
* Proměnné projektu Cloudflare Pages ([vars] ve wrangler.toml, zapisuje export z WordPressu): ORIGIN_VARIABLE (hlavní
* adresa webu, bez ní všechny trasy 404), AUTHORS_VARIABLE (ID účtů oddělená mezerou), RP_NAME (název webu do profilu).
* Konstanty odpovídají \VARS\MICROPUB ve functions.php šablony – při změně upravit obojí.
* Testy: .site-checks/micropub.test.mjs (D1 z .site-checks/d1-memory.mjs).
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { clientsConfigOf } from './mastodon.js';
import { getSession } from './session.js';
import { randomBase64Url, sha256, toBase64Url } from './webauthn.js';

/** @type {String} proměnná s hlavní adresou webu (\VARS\MICROPUB::ORIGIN_VARIABLE) – bez ní Micropub i IndieAuth odpoví 404 */
export const ORIGIN_VARIABLE = 'MICROPUB_ORIGIN';

/** @type {String} ID účtů z D1, které smí aplikace povolit a publikovat, oddělená mezerou (\VARS\MICROPUB::AUTHORS_VARIABLE) */
export const AUTHORS_VARIABLE = 'MICROPUB_AUTHORS';

/** @type {Object} cesty od kořene webu (\VARS\MICROPUB::…_PATH) */
export const PATHS = Object.freeze( {
	METADATA: 'api/indieauth/metadata',
	AUTHORIZE: 'api/indieauth/authorize',
	CONSENT: 'api/indieauth/consent',
	TOKEN: 'api/indieauth/token',
	REVOKE: 'api/indieauth/revoke',
	INTROSPECT: 'api/indieauth/introspect',
	GRANTS: 'api/indieauth/grants', // [2026-12-16] povolené aplikace přihlášeného (widget přihlašování, \VARS\PASSKEY_LOGIN::APPS_ATTRIBUTE)
	MICROPUB: 'api/micropub',
	MEDIA: 'api/micropub/media',
	QUEUE: 'api/micropub/queue',
} );

/** @type {String} stránka souhlasu na statickém webu (\VARS\MICROPUB::CONSENT_PATH, vytváří ji export – micropub-authorize.php) */
export const CONSENT_PAGE_PATH = 'povoleni-aplikace';

/**
* @type {Object} oprávnění, která web umí (scopes_supported); create = zveřejnit, draft = jen koncepty, media = obrázky;
* [2026-12-15] update = upravit příspěvek (a číst ho – q=source), delete = smazat i obnovit, undelete = jen obnovit
*/
export const SCOPES = Object.freeze( {
	CREATE: 'create',
	DRAFT: 'draft',
	UPDATE: 'update',
	DELETE: 'delete',
	UNDELETE: 'undelete',
	MEDIA: 'media',
	PROFILE: 'profile',
} );

/** @type {Object} starší názvy oprávnění → dnešní (Micropub dřív používal „post“) */
const SCOPE_ALIASES = Object.freeze( { post: SCOPES.CREATE } );

/** @type {RegExp} [2026-12-16] ID povolení (indieauth_tokens.grant_id – randomBase64Url( 16 )) */
export const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** @type {Number} [2026-12-16] nejvíc povolení jednoho účtu v přehledu (nejnovější) */
export const GRANTS_LIMIT = 100;

/** @type {Object} druhy tokenů (sloupec indieauth_tokens.kind) */
export const TOKEN_KINDS = Object.freeze( {
	ACCESS: 'access',
	REFRESH: 'refresh',
} );

/** @type {Number} s – platnost autorizačního kódu (specifikace doporučuje nejvýš 10 minut) */
export const CODE_TTL = 600;

/** @type {Number} s – platnost přístupového tokenu (aplikace s obnovovacím tokenem si vyžádá nový sama) */
export const ACCESS_TOKEN_TTL = 30 * 86400;

/** @type {Number} s – platnost obnovovacího tokenu; každé obnovení vydá nový (nepoužívané povolení po roce vyprší) */
export const REFRESH_TOKEN_TTL = 365 * 86400;

/** @type {Number} s – jak často se u tokenu zapíše čas posledního použití (ne při každém požadavku – zápisy do D1) */
const LAST_USED_INTERVAL = 3600;

/** @type {Number} znaků adresy client_id a redirect_uri */
export const MAX_URL_LENGTH = 2000;

/** @type {Number} znaků parametru state */
const MAX_STATE_LENGTH = 512;

/** @type {Number} bajtů těla požadavku na token, odvolání a stránky souhlasu */
const MAX_FORM_BYTES = 16 * 1024;

/** @type {Number} ms – stažení údajů aplikace (client_id) */
const CLIENT_FETCH_TIMEOUT = 5000;

/** @type {Number} bajtů stránky nebo JSON aplikace */
const CLIENT_MAX_BYTES = 256 * 1024;

/** @type {Number} znaků názvu aplikace na stránce souhlasu */
const CLIENT_NAME_LENGTH = 100;

/** @type {RegExp} code_challenge i code_verifier PKCE: 43–128 znaků (RFC 7636); challenge S256 má vždy 43 */
const PKCE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

/** @type {RegExp} token, kód: 32 náhodných bajtů v base64url */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** @type {Set<String>} adresy lokálního vývoje (wrangler pages dev) – na Cloudflare takový požadavek přijít nemůže */
const LOCAL_HOSTNAMES = new Set( [ 'localhost', '127.0.0.1', '[::1]' ] );

/** @type {Set<String>} schémata, která adresa pro návrat aplikace mít nesmí (vlastní schéma nativní aplikace smí) */
const FORBIDDEN_SCHEMES = new Set( [ 'javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'filesystem:' ] );

/** @type {Object} kódy chyb – OAuth 2.0 (RFC 6749) a vlastní pro stránku souhlasu (texty k nim má stránka v PHP) */
export const ERRORS = Object.freeze( {
	INVALID_REQUEST: 'invalid_request',
	INVALID_GRANT: 'invalid_grant',
	INVALID_CLIENT: 'invalid_client',
	UNSUPPORTED_GRANT_TYPE: 'unsupported_grant_type',
	INVALID_TOKEN: 'invalid_token',
	ACCESS_DENIED: 'access_denied',
	NOT_CONFIGURED: 'not-configured', // vypnuto ve WordPressu (chybí ORIGIN_VARIABLE)
	WRONG_HOST: 'wrong-host', // jiná adresa než hlavní (.pages.dev)
	METHOD: 'method-not-allowed',
	NOT_FOUND: 'not-found',
	FORBIDDEN_ORIGIN: 'forbidden-origin', // stránka souhlasu z cizí adresy
	UNAUTHENTICATED: 'unauthenticated', // stránka souhlasu: nepřihlášený
	NOT_AUTHOR: 'not-author', // stránka souhlasu: účet nesmí publikovat
	INVALID_REDIRECT: 'invalid-redirect', // redirect_uri na jiném webu, který aplikace nezveřejnila
	DATABASE: 'database',
	SERVER_MISCONFIGURED: 'server-misconfigured',
	SERVER_ERROR: 'server_error',
} );

/** @returns {Number} */
export const nowSeconds = () => Math.floor( Date.now() / 1000 );

/** chyba s HTTP stavem a kódem (OAuth: error + error_description) */
export class IndieAuthError extends Error {

	constructor ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ headers = {} )
	{
		super( message );
		this.status = status;
		this.code = code;
		this.headers = headers;
	}

}

/** @type {Object} odpovědi API se nesmí ukládat (tokeny) */
const NO_STORE = Object.freeze( { 'Cache-Control': 'no-store', Pragma: 'no-cache' } );

/** @returns {Response} JSON */
export const jsonResponse = ( /** @type {*} */ data, /** @type {Number} */ status = 200, /** @type {Object} */ headers = {} ) => new Response( JSON.stringify( data ), {
	status,
	headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE, ...headers },
} );

/** @returns {Response} chyba ve tvaru OAuth 2.0 */
export const errorResponse = ( /** @type {IndieAuthError} */ error, /** @type {Object} */ headers = {} ) => jsonResponse(
	{ error: error.code, error_description: error.message },
	error.status,
	{ ...headers, ...error.headers }
);

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení

/**
* Nastavení z proměnných projektu.
*
* @returns {Object|null} { origin, host, me, issuer, authors (Set), siteName, endpoints }; null = vypnuto (nebo neplatná adresa)
*/
export const configOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const value = String( env?.[ ORIGIN_VARIABLE ] ?? '' ).trim();

	if ( value === '' ) {
		return null;
	}

	/** @type {URL} */
	let url;

	try {
		url = new URL( value );
	} catch {
		return null;
	}
	if ( ( url.protocol !== 'https:' && !( url.protocol === 'http:' && LOCAL_HOSTNAMES.has( url.hostname ) ) ) || url.username !== '' || url.password !== '' || ( url.pathname !== '/' && url.pathname !== '' ) || url.search !== '' ) {
		return null;
	}

	/** @type {String} */
	const origin = url.origin;

	/** @type {Object} */
	const endpoints = Object.fromEntries( Object.entries( PATHS ).map( ( [ key, path ] ) => [ key, origin + '/' + path ] ) );

	return {
		origin,
		host: url.host,
		me: origin + '/',
		issuer: origin + '/',
		authors: new Set( String( env?.[ AUTHORS_VARIABLE ] ?? '' ).split( /[\s,]+/ ).filter( ( id ) => /^[A-Za-z0-9_-]{1,128}$/.test( id ) ) ),
		siteName: String( env?.RP_NAME ?? '' ).trim() || url.hostname,
		endpoints,
		consentPage: origin + '/' + CONSENT_PAGE_PATH + '/',
	};
};

/** @returns {Boolean} přišel požadavek na hlavní adresu webu? (lokální vývoj projde vždy) */
export const isOwnHost = function ( /** @type {Object} */ config, /** @type {Request} */ request )
{

	/** @type {URL} */
	const url = new URL( request.url );

	return url.host === config.host || LOCAL_HOSTNAMES.has( url.hostname );
};

/**
* Společný začátek tras: zapnuto, hlavní adresa webu.
*
* @returns {Object} config – vyhodí IndieAuthError
*/
export const gate = function ( /** @type {Request} */ request, /** @type {Object} */ env )
{

	/** @type {Object|null} */
	const config = configOf( env );

	if ( !config ) {
		throw new IndieAuthError( 404, ERRORS.NOT_CONFIGURED, 'Tento web publikování z aplikací (Micropub, IndieAuth) nemá zapnuté.' );
	}
	if ( !isOwnHost( config, request ) ) {
		throw new IndieAuthError( 403, ERRORS.WRONG_HOST, `Publikování z aplikací funguje jen na adrese ${ config.origin }/.` );
	}
	return config;
};

/** @returns {Object} metadata serveru (odpověď na GET PATHS.METADATA) */
export const metadataOf = ( /** @type {Object} */ config ) => ( {
	issuer: config.issuer,
	authorization_endpoint: config.endpoints.AUTHORIZE,
	token_endpoint: config.endpoints.TOKEN,
	revocation_endpoint: config.endpoints.REVOKE,
	revocation_endpoint_auth_methods_supported: [ 'none' ],
	introspection_endpoint: config.endpoints.INTROSPECT,
	introspection_endpoint_auth_methods_supported: [ 'Bearer' ],
	scopes_supported: Object.values( SCOPES ),
	response_types_supported: [ 'code' ],
	grant_types_supported: [ 'authorization_code', 'refresh_token' ],
	code_challenge_methods_supported: [ 'S256' ],
	authorization_response_iss_parameter_supported: true,
	service_documentation: 'https://indieauth.spec.indieweb.org/',
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Adresy a oprávnění

/** @returns {Boolean} cesta bez segmentů . a .. (ani zakódovaných) */
const hasDotSegments = ( /** @type {String} */ path ) => path.split( '/' ).some( ( segment ) => /^(?:\.|%2e){1,2}$/i.test( segment ) );

/**
* Adresa aplikace (client_id) podle specifikace: http(s), s cestou, bez . a .., fragmentu a přihlašovacích údajů, doména
* nebo 127.0.0.1 / [::1] (jiná IP adresa ne).
*
* @returns {URL|null}
*/
export const clientIdOf = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' || value === '' || value.length > MAX_URL_LENGTH || /[\u0000- \u007f]/.test( value ) || value.includes( '#' ) ) {
		return null;
	}

	/** @type {URL} */
	let url;

	try {
		url = new URL( value );
	} catch {
		return null;
	}
	if ( ![ 'https:', 'http:' ].includes( url.protocol ) || url.username !== '' || url.password !== '' || url.hostname === '' ) {
		return null;
	}

	/** @type {String} cesta tak, jak je v textu (URL by . a .. vyřešila) */
	const rawPath = value.replace( /^[a-z][a-z0-9+.-]*:\/\/[^/?]*/i, '' ).split( '?', 1 )[ 0 ];

	if ( hasDotSegments( rawPath ) ) { // bez cesty = cesta „/“ (specifikace, kanonizace adres) – URL ji doplní
		return null;
	}
	if ( /^\d+\.\d+\.\d+\.\d+$/.test( url.hostname ) ? url.hostname !== '127.0.0.1' : url.hostname.startsWith( '[' ) && url.hostname !== '[::1]' ) {
		return null;
	}
	return url;
};

/** @returns {Boolean} adresa na tomto počítači (aplikace v počítači uživatele) */
const isLoopback = ( /** @type {URL} */ url ) => LOCAL_HOSTNAMES.has( url.hostname );

/**
* Adresa pro návrat (redirect_uri): https, http jen na tomto počítači, nebo vlastní schéma nativní aplikace; bez fragmentu.
*
* @returns {URL|null}
*/
export const redirectUriOf = function ( /** @type {*} */ value )
{
	if ( typeof value !== 'string' || value === '' || value.length > MAX_URL_LENGTH || /[\u0000- \u007f]/.test( value ) || value.includes( '#' ) ) {
		return null;
	}

	/** @type {URL} */
	let url;

	try {
		url = new URL( value );
	} catch {
		return null;
	}
	if ( FORBIDDEN_SCHEMES.has( url.protocol ) || url.username !== '' || url.password !== '' ) {
		return null;
	}
	if ( url.protocol === 'http:' && !isLoopback( url ) ) {
		return null;
	}
	if ( ( url.protocol === 'https:' || url.protocol === 'http:' ) && url.hostname === '' ) {
		return null;
	}
	return url;
};

/** @returns {Boolean} stejné schéma, doména i port – adresu pro návrat pak není potřeba ověřovat stažením údajů aplikace */
export const isSameOrigin = ( /** @type {URL} */ a, /** @type {URL} */ b ) => a.protocol === b.protocol && a.host === b.host;

/**
* Oprávnění z parametru scope.
*
* @returns {Object} { requested: [ všechna (po převodu aliasů) ], supported: [ ta, která web umí ], unsupported: [ ostatní ] }
*/
export const scopesOf = function ( /** @type {*} */ value )
{

	/** @type {String[]} */
	const requested = [ ...new Set( String( typeof value === 'string' ? value : '' ).split( /\s+/ ).filter( ( scope ) => /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test( scope ) ).map( ( scope ) => SCOPE_ALIASES[ scope ] ?? scope ) ) ].slice( 0, 20 );

	/** @type {String[]} */
	const known = Object.values( SCOPES );

	return {
		requested,
		supported: requested.filter( ( scope ) => known.includes( scope ) ),
		unsupported: requested.filter( ( scope ) => !known.includes( scope ) ),
	};
};

/** @returns {Promise<String>} SHA-256 v base64url (tokeny a kódy v D1, PKCE S256) */
export const hashOf = async ( /** @type {String} */ text ) => toBase64Url( await sha256( text ) );

// -----------------------------------------------------------------------------------------------------------------------------
// Žádost aplikace a údaje o ní

/**
* Parametry žádosti o povolení (dotaz z adresy stránky souhlasu) zkontrolované bez stahování.
*
* @returns {Object} { clientId (URL), redirectUri (URL), state, codeChallenge, scopes } – vyhodí IndieAuthError
*/
export const authorizationRequestOf = function ( /** @type {URLSearchParams} */ parameters )
{
	if ( parameters.get( 'response_type' ) !== 'code' ) { // starší „id“ (jen identita) dnešní specifikace nahradila kódem bez scope
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Parametr response_type musí být „code“.' );
	}

	/** @type {URL|null} */
	const clientId = clientIdOf( parameters.get( 'client_id' ) );

	if ( !clientId ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Chybí nebo je neplatná adresa aplikace (client_id).' );
	}

	/** @type {URL|null} */
	const redirectUri = redirectUriOf( parameters.get( 'redirect_uri' ) );

	if ( !redirectUri ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Chybí nebo je neplatná adresa pro návrat do aplikace (redirect_uri).' );
	}

	/** @type {String} */
	const state = parameters.get( 'state' ) ?? '';

	if ( state === '' || state.length > MAX_STATE_LENGTH || /[\u0000-\u001f\u007f]/.test( state ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Chybí nebo je neplatný parametr state.' );
	}

	/** @type {String} */
	const codeChallenge = parameters.get( 'code_challenge' ) ?? '';

	if ( codeChallenge === '' || ( parameters.get( 'code_challenge_method' ) ?? '' ) !== 'S256' || !PKCE_PATTERN.test( codeChallenge ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Aplikace musí použít PKCE s metodou S256 (code_challenge, code_challenge_method) – starší aplikace bez PKCE web nepřijímá.' );
	}
	return { clientId, redirectUri, state, codeChallenge, scopes: scopesOf( parameters.get( 'scope' ) ) };
};

/**
* Tělo odpovědi do limitu bajtů.
*
* @returns {Promise<String|null>} null = větší než limit
*/
const limitedBody = async function ( /** @type {Response|Request} */ message, /** @type {Number} */ limit )
{
	if ( Number( message.headers.get( 'Content-Length' ) ?? '0' ) > limit ) {
		await message.body?.cancel().catch( () => {} );
		return null;
	}
	if ( !message.body ) {
		return '';
	}

	/** @type {ReadableStreamDefaultReader} */
	const reader = message.body.getReader();

	/** @type {Uint8Array[]} */
	const chunks = [];

	/** @type {Number} */
	let size = 0;

	for ( ;; ) {
		const { done, value } = await reader.read();
		if ( done ) {
			break;
		}
		size += value.length;
		if ( size > limit ) {
			await reader.cancel().catch( () => {} );
			return null;
		}
		chunks.push( value );
	}

	/** @type {Uint8Array} */
	const bytes = new Uint8Array( size );

	/** @type {Number} */
	let offset = 0;

	for ( const chunk of chunks ) {
		bytes.set( chunk, offset );
		offset += chunk.length;
	}
	return new TextDecoder().decode( bytes );
};

export { limitedBody };

/** @returns {String[]} adresy z hlavičky Link s daným rel (relativní vůči base) */
export const linkHeaderUrls = function ( /** @type {String|null} */ header, /** @type {String} */ rel, /** @type {String} */ base )
{

	/** @type {String[]} */
	const urls = [];

	for ( const match of String( header ?? '' ).matchAll( /<([^<>]*)>\s*((?:;\s*[^;,]*)*)/g ) ) {

		/** @type {RegExpExecArray|null} */
		const rels = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec( match[ 2 ] );

		if ( rels && ( rels[ 1 ] ?? rels[ 2 ] ).toLowerCase().split( /\s+/ ).includes( rel ) ) {
			try {
				urls.push( new URL( match[ 1 ], base ).href );
			} catch {
				// neplatná adresa v hlavičce
			}
		}
	}
	return urls;
};

/** @returns {String} jeden řádek textu bez řídicích znaků a přepínačů směru, zkrácený */
export const cleanName = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = typeof value === 'string' ? value.normalize( 'NFC' ).replace( /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ' ).replace( /\s+/gu, ' ' ).trim() : '';

	return [ ...text ].length > CLIENT_NAME_LENGTH ? [ ...text ].slice( 0, CLIENT_NAME_LENGTH - 1 ).join( '' ) + '…' : text;
};

/**
* Údaje aplikace z její adresy (client_id): JSON metadata (client_id, client_name, client_uri, logo_uri, redirect_uris),
* nebo HTML s <link rel="redirect_uri"> a mikroformátem h-app (HTMLRewriter – v Node testech není, tam jen JSON a Link),
* a hlavička Link rel="redirect_uri". Chyba sítě = údaje bez adres pro návrat.
*
* @param {Object} options fetch (pro testy)
* @returns {Promise<Object>} { fetched, name, uri, redirectUris: [ … ] }
*/
export const fetchClientInfo = async function ( /** @type {URL} */ clientId, /** @type {Object} */ { fetch: fetchImpl = globalThis.fetch } = {} )
{

	/** @type {Object} */
	const info = { fetched: false, name: '', uri: '', redirectUris: [] };

	if ( isLoopback( clientId ) ) { // aplikace v počítači uživatele – z Cloudflare se stáhnout nedá
		return info;
	}

	/** @type {Response} */
	let response;

	try {
		response = await fetchImpl( clientId.href, {
			headers: { Accept: 'application/json, text/html;q=0.9', 'User-Agent': 'IndieAuth (domdocument-template)' },
			redirect: 'follow',
			signal: AbortSignal.timeout( CLIENT_FETCH_TIMEOUT ),
		} );
	} catch ( error ) {
		console.error( 'IndieAuth: údaje aplikace nejde stáhnout', clientId.href, String( error?.message ?? error ) );
		return info;
	}

	/** @type {String} */
	const base = response.url || clientId.href;

	info.redirectUris.push( ...linkHeaderUrls( response.headers.get( 'Link' ), 'redirect_uri', base ) );
	if ( !response.ok ) {
		await response.body?.cancel().catch( () => {} );
		return { ...info, fetched: true };
	}

	/** @type {String} */
	const contentType = ( response.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();

	/** @type {String|null} */
	const body = await limitedBody( response, CLIENT_MAX_BYTES ).catch( () => null );

	info.fetched = true;
	if ( body === null ) {
		return info;
	}
	if ( contentType === 'application/json' || contentType.endsWith( '+json' ) ) {

		/** @type {*} */
		let data = null;

		try {
			data = JSON.parse( body );
		} catch {
			data = null;
		}
		if ( data && typeof data === 'object' && clientIdOf( data.client_id )?.href === clientId.href ) { // jiné client_id = metadata jiné aplikace (specifikace)
			for ( const uri of Array.isArray( data.redirect_uris ) ? data.redirect_uris.slice( 0, 50 ) : [] ) {
				try {
					info.redirectUris.push( new URL( String( uri ), base ).href );
				} catch {
					// neplatná adresa
				}
			}
			info.name = cleanName( data.client_name );
			if ( typeof data.client_uri === 'string' && clientId.href.startsWith( data.client_uri ) ) {
				info.uri = data.client_uri;
			}
		}
		return info;
	}
	if ( ( contentType === 'text/html' || contentType === 'application/xhtml+xml' ) && typeof globalThis.HTMLRewriter === 'function' ) {

		/** @type {String} */
		let name = '';

		/** @type {Boolean} */
		let nameDone = false;

		await new globalThis.HTMLRewriter()
			.on( 'link[rel~="redirect_uri"][href]', {
				element ( /** @type {Element} */ element ) {
					try {
						info.redirectUris.push( new URL( element.getAttribute( 'href' ) ?? '', base ).href );
					} catch {
						// neplatná adresa
					}
				},
			} )
			.on( '.h-app .p-name, .h-x-app .p-name', {
				text ( /** @type {Text} */ chunk ) {
					if ( !nameDone ) {
						name += chunk.text;
						nameDone = chunk.lastInTextNode && name.trim() !== '';
					}
				},
			} )
			.transform( new Response( body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } } ) )
			.text();
		info.name = cleanName( name );
	}
	return info;
};

/**
* Smí se kód poslat na tuto adresu pro návrat? Stejná adresa jako aplikace = ano; jinak jen adresa, kterou aplikace
* zveřejnila (stáhne údaje aplikace).
*
* @param {Boolean} describe true = stáhnout údaje aplikace i u adresy na stejném webu (jméno aplikace pro stránku souhlasu);
* [2026-12-11] false (povolení / odmítnutí) = u stejného webu nic nestahovat
* @returns {Promise<Object>} { client: { id, name, uri }, verified (Boolean – adresu zveřejnila aplikace) } – vyhodí IndieAuthError
*/
export const verifyRedirect = async function ( /** @type {Object} */ request, /** @type {Object} */ options = {}, /** @type {Boolean} */ describe = true )
{
	if ( !describe && isSameOrigin( request.redirectUri, request.clientId ) ) {
		return { client: { id: request.clientId.href, name: '', uri: '' }, verified: false };
	}

	/** @type {Object} */
	const info = await fetchClientInfo( request.clientId, options );

	/** @type {Boolean} */
	const listed = info.redirectUris.includes( request.redirectUri.href );

	if ( !listed && !isSameOrigin( request.redirectUri, request.clientId ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REDIRECT, info.fetched
			? `Adresa pro návrat ${ request.redirectUri.href } je na jiném webu než aplikace ${ request.clientId.href } a aplikace ji mezi svými adresami (redirect_uri) nezveřejnila – povolení by mohlo skončit u někoho jiného.`
			: `Adresa pro návrat ${ request.redirectUri.href } je na jiném webu než aplikace a údaje aplikace z ${ request.clientId.href } se nepodařilo stáhnout.` );
	}
	return {
		client: { id: request.clientId.href, name: info.name, uri: info.uri },
		verified: listed,
	};
};

/** @returns {String} adresa pro návrat s parametry odpovědi (code nebo error, state, iss) */
export const redirectWith = function ( /** @type {URL} */ redirectUri, /** @type {Object} */ parameters )
{

	/** @type {URL} */
	const url = new URL( redirectUri.href );

	for ( const [ name, value ] of Object.entries( parameters ) ) {
		url.searchParams.set( name, value );
	}
	return url.href;
};

// -----------------------------------------------------------------------------------------------------------------------------
// D1 – kódy a tokeny

/** @returns {IndieAuthError} chyba dotazu do D1 – chybějící tabulka (migrace 0006) s radou */
export const databaseError = function ( /** @type {*} */ error )
{
	console.error( error );

	/** @type {String} */
	const message = String( error?.message ?? error );

	return new IndieAuthError( 503, ERRORS.DATABASE, /no such table/i.test( message )
		? `Tabulky publikování z aplikací v D1 chybí – migrace migrations/${ /micropub_(?:sources|actions|state)/.test( message ) ? '0007_ddt_micropub_updates.sql' : '0006_ddt_micropub.sql' } ještě neproběhla (spustí ji příští nasazení).` // [2026-12-15] + tabulky úprav (0007)
		: /no such column|has no column/i.test( message ) && /client_name|granted_at/.test( message ) // [2026-12-16] sloupce přehledu aplikací
			? 'Databáze D1 nemá sloupce přehledu aplikací – migrace migrations/0009_ddt_indieauth_apps.sql ještě neproběhla (spustí ji příští nasazení).'
			: 'Databáze D1 neodpověděla – zkuste to později.' );
};

/**
* Nový autorizační kód (uložený jen jako hash).
*
* @returns {Promise<String>} kód pro aplikaci
*/
export const createCode = async function ( /** @type {Object} */ db, /** @type {Object} */ { userId, clientId, clientName = '', redirectUri, scope, codeChallenge }, /** @type {Number} */ now = nowSeconds() )
{

	/** @type {String} */
	const code = randomBase64Url( 32 );

	try {
		await db.batch( [
			db.prepare( 'DELETE FROM indieauth_codes WHERE expires_at <= ?1' ).bind( now ),
			db.prepare( 'INSERT INTO indieauth_codes ( code_hash, user_id, client_id, redirect_uri, scope, code_challenge, created_at, expires_at, client_name ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 )' ) // [2026-12-16] + client_name (migrace 0009)
				.bind( await hashOf( code ), userId, clientId, redirectUri, scope, codeChallenge, now, now + CODE_TTL, cleanName( clientName ) ),
		] );
	} catch ( error ) {
		throw databaseError( error );
	}
	return code;
};

/**
* Výměna kódu: kód se smaže (jednorázový) a zkontroluje se, že patří této aplikaci, adrese pro návrat a ověřovateli PKCE.
*
* @returns {Promise<Object>} řádek kódu { user_id, client_id, scope, … } – vyhodí IndieAuthError invalid_grant
*/
export const redeemCode = async function ( /** @type {Object} */ db, /** @type {URLSearchParams} */ form, /** @type {Number} */ now = nowSeconds() )
{

	/** @type {String} */
	const code = form.get( 'code' ) ?? '';

	/** @type {String} */
	const verifier = form.get( 'code_verifier' ) ?? '';

	if ( !SECRET_PATTERN.test( code ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Neplatný autorizační kód.' );
	}
	if ( !PKCE_PATTERN.test( verifier ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Chybí nebo je neplatný code_verifier (PKCE).' );
	}

	/** @type {Object|null} */
	let row;

	try {
		row = await db.prepare( 'DELETE FROM indieauth_codes WHERE code_hash = ?1 RETURNING user_id, client_id, client_name, redirect_uri, scope, code_challenge, expires_at' ).bind( await hashOf( code ) ).first(); // [2026-12-16] + client_name
	} catch ( error ) {
		throw databaseError( error );
	}
	if ( !row || Number( row.expires_at ) <= now ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Autorizační kód neexistuje, už byl použit, nebo vypršel.' );
	}
	if ( row.client_id !== clientIdOf( form.get( 'client_id' ) )?.href || row.redirect_uri !== redirectUriOf( form.get( 'redirect_uri' ) )?.href ) { // uložené jsou v kanonickém tvaru (URL.href)
		throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Kód byl vydán pro jinou aplikaci nebo jinou adresu pro návrat.' );
	}
	if ( await hashOf( verifier ) !== row.code_challenge ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'code_verifier nesouhlasí s code_challenge (PKCE).' );
	}
	return row;
};

/**
* Vydá přístupový a obnovovací token jednoho povolení (grant). Starší tokeny téhož povolení (obnovení) smaže.
* [2026-12-16] clientName a grantedAt (kdy autor aplikaci povolil) jdou do přehledu aplikací – obnovení je přenese.
*
* @returns {Promise<Object>} { accessToken, refreshToken, expiresIn, grantId }
*/
export const issueTokens = async function ( /** @type {Object} */ db, /** @type {Object} */ { userId, clientId, scope, grantId = randomBase64Url( 16 ), clientName = '', grantedAt = null }, /** @type {Number} */ now = nowSeconds() )
{

	/** @type {String} */
	const accessToken = randomBase64Url( 32 );

	/** @type {String} */
	const refreshToken = randomBase64Url( 32 );

	/** @type {String} */
	const insert = 'INSERT INTO indieauth_tokens ( token_hash, kind, grant_id, user_id, client_id, scope, created_at, expires_at, client_name, granted_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 )'; // [2026-12-16] + client_name, granted_at (migrace 0009)

	/** @type {String} */
	const name = cleanName( clientName );

	/** @type {Number} */
	const granted = Number.isSafeInteger( grantedAt ) && grantedAt > 0 ? grantedAt : now;

	try {
		await db.batch( [
			db.prepare( 'DELETE FROM indieauth_tokens WHERE grant_id = ?1 OR expires_at <= ?2' ).bind( grantId, now ),
			db.prepare( insert ).bind( await hashOf( accessToken ), TOKEN_KINDS.ACCESS, grantId, userId, clientId, scope, now, now + ACCESS_TOKEN_TTL, name, granted ),
			db.prepare( insert ).bind( await hashOf( refreshToken ), TOKEN_KINDS.REFRESH, grantId, userId, clientId, scope, now, now + REFRESH_TOKEN_TTL, name, granted ),
		] );
	} catch ( error ) {
		throw databaseError( error );
	}
	return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL, grantId };
};

/**
* Platný token daného druhu s účtem, který ještě existuje.
*
* @returns {Promise<Object|null>} { grantId, userId, clientId, scope, createdAt, expiresAt, lastUsedAt, clientName, grantedAt }
*/
export const findToken = async function ( /** @type {Object} */ db, /** @type {String} */ token, /** @type {String} */ kind, /** @type {Number} */ now = nowSeconds() )
{
	if ( typeof token !== 'string' || !SECRET_PATTERN.test( token ) ) {
		return null;
	}

	/** @type {Object|null} */
	let row;

	try {
		row = await db.prepare(
			'SELECT t.token_hash, t.grant_id, t.user_id, t.client_id, t.scope, t.created_at, t.expires_at, t.last_used_at, t.client_name, t.granted_at FROM indieauth_tokens AS t JOIN users AS u ON u.id = t.user_id WHERE t.token_hash = ?1 AND t.kind = ?2 AND t.expires_at > ?3' // [2026-12-16] + client_name, granted_at
		).bind( await hashOf( token ), kind, now ).first();
	} catch ( error ) {
		throw databaseError( error );
	}
	return row ? {
		tokenHash: String( row.token_hash ),
		grantId: String( row.grant_id ),
		userId: String( row.user_id ),
		clientId: String( row.client_id ),
		scope: String( row.scope ),
		createdAt: Number( row.created_at ),
		expiresAt: Number( row.expires_at ),
		lastUsedAt: Number( row.last_used_at ?? 0 ),
		clientName: String( row.client_name ?? '' ),
		grantedAt: row.granted_at === null || row.granted_at === undefined ? null : Number( row.granted_at ),
	} : null;
};

/** @returns {Object} [2026-12-16] řádek povolení z listGrants() → položka přehledu aplikací */
export const grantOf = function ( /** @type {Object} */ row )
{

	/** @type {Function} */
	const time = ( /** @type {*} */ value ) => value === null || value === undefined || !Number.isSafeInteger( Number( value ) ) ? null : Number( value );

	/** @type {URL|null} */
	const client = clientIdOf( row.client_id );

	return {
		id: String( row.grant_id ),
		userId: String( row.user_id ),
		clientId: String( row.client_id ),
		clientName: cleanName( String( row.client_name ?? '' ) ),
		clientHost: client?.host ?? '',
		scopes: [ ...new Set( String( row.scope ?? '' ).split( ' ' ).filter( Boolean ).map( ( scope ) => scope.split( ':' )[ 0 ] ) ) ], // [2026-12-16] podrobná oprávnění aplikací pro Mastodon (read:statuses…) jen jako read
		grantedAt: time( row.granted_at ) ?? time( row.created_at ), // tokeny před migrací 0009: čas vydání posledního tokenu
		refreshedAt: time( row.created_at ),
		lastUsedAt: time( row.last_used_at ),
		expiresAt: time( row.expires_at ),
	};
};

/**
* [2026-12-16] Povolené aplikace (platná povolení – aspoň jeden token nevypršel) od nejnověji povolené. userId = jen jeho,
* null = všech účtů (stránka Uživatelé z Cloudflare D1, functions/_lib/users.js). Tokeny jednoho povolení mají stejnou
* aplikaci a oprávnění (issueTokens() starší smaže).
*
* @returns {Promise<Object[]>} grantOf() – vyhodí IndieAuthError (databáze)
*/
export const listGrants = async function ( /** @type {Object} */ db, /** @type {String|null} */ userId, /** @type {Number} */ now = nowSeconds(), /** @type {Number} */ limit = GRANTS_LIMIT )
{

	/** @type {Object} */
	let result;

	try {
		result = await db.prepare(
			'SELECT grant_id, MAX( user_id ) AS user_id, MAX( client_id ) AS client_id, MAX( client_name ) AS client_name, MAX( scope ) AS scope, MIN( granted_at ) AS granted_at, MAX( created_at ) AS created_at, MAX( last_used_at ) AS last_used_at, MAX( expires_at ) AS expires_at'
			+ ' FROM indieauth_tokens WHERE expires_at > ?1' + ( userId === null ? '' : ' AND user_id = ?3' )
			+ ' GROUP BY grant_id ORDER BY MIN( COALESCE( granted_at, created_at ) ) DESC, grant_id LIMIT ?2'
		).bind( ...userId === null ? [ now, limit ] : [ now, limit, userId ] ).all();
	} catch ( error ) {
		throw databaseError( error );
	}
	return ( Array.isArray( result?.results ) ? result.results : [] ).map( grantOf );
};

/**
* [2026-12-16] Odvolá povolení účtu (všechny jeho tokeny – aplikace se musí přihlásit znovu).
*
* @returns {Promise<Boolean>} false = takové povolení účet nemá
*/
export const revokeGrant = async function ( /** @type {Object} */ db, /** @type {String} */ grantId, /** @type {String} */ userId )
{
	if ( typeof grantId !== 'string' || !GRANT_ID_PATTERN.test( grantId ) || typeof userId !== 'string' || userId === '' ) {
		return false;
	}

	/** @type {Object} */
	let result;

	try {
		result = await db.prepare( 'DELETE FROM indieauth_tokens WHERE grant_id = ?1 AND user_id = ?2' ).bind( grantId, userId ).run();
	} catch ( error ) {
		throw databaseError( error );
	}
	return Number( result?.meta?.changes ?? 0 ) > 0;
};

/** Odvolá celé povolení (přístupový i obnovovací token) podle tokenu kteréhokoli druhu; neznámý token nevadí */
export const revokeToken = async function ( /** @type {Object} */ db, /** @type {String} */ token )
{
	if ( typeof token !== 'string' || !SECRET_PATTERN.test( token ) ) {
		return;
	}
	try {
		await db.prepare( 'DELETE FROM indieauth_tokens WHERE grant_id IN ( SELECT grant_id FROM indieauth_tokens WHERE token_hash = ?1 )' ).bind( await hashOf( token ) ).run();
	} catch ( error ) {
		throw databaseError( error );
	}
};

/** @returns {String|null} token z hlavičky Authorization: Bearer … */
export const bearerOf = function ( /** @type {Request} */ request )
{

	/** @type {RegExpExecArray|null} */
	const match = /^Bearer\s+(\S+)\s*$/i.exec( request.headers.get( 'Authorization' ) ?? '' );

	return match ? match[ 1 ] : null;
};

/**
* Ověří přístupový token pro Micropub: platný, účet existuje a smí publikovat (AUTHORS_VARIABLE). Čas posledního použití
* zapíše nejvýš jednou za LAST_USED_INTERVAL.
*
* @returns {Promise<Object|null>} údaje tokenu + scopes (Set); null = neplatný
*/
export const authenticateAccessToken = async function ( /** @type {Object} */ db, /** @type {Object} */ config, /** @type {String} */ token, /** @type {Number} */ now = nowSeconds() )
{

	/** @type {Object|null} */
	const found = await findToken( db, token, TOKEN_KINDS.ACCESS, now );

	if ( !found || !config.authors.has( found.userId ) ) {
		return null;
	}
	if ( now - found.lastUsedAt >= LAST_USED_INTERVAL ) {
		await db.prepare( 'UPDATE indieauth_tokens SET last_used_at = ?1 WHERE token_hash = ?2' ).bind( now, found.tokenHash ).run().catch( ( error ) => console.error( error ) );
	}
	return { ...found, scopes: new Set( found.scope.split( ' ' ).filter( Boolean ) ) };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Požadavky

/**
* Tělo application/x-www-form-urlencoded (token, odvolání, výměna kódu).
*
* @returns {Promise<URLSearchParams>} – vyhodí IndieAuthError
*/
export const readForm = async function ( /** @type {Request} */ request )
{
	if ( ( request.headers.get( 'Content-Type' ) ?? '' ).split( ';' )[ 0 ].trim().toLowerCase() !== 'application/x-www-form-urlencoded' ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být application/x-www-form-urlencoded.' );
	}

	/** @type {String|null} */
	const body = await limitedBody( request, MAX_FORM_BYTES );

	if ( body === null ) {
		throw new IndieAuthError( 413, ERRORS.INVALID_REQUEST, `Tělo požadavku je větší než ${ MAX_FORM_BYTES } bajtů.` );
	}
	return new URLSearchParams( body );
};

/** @returns {Object} údaje profilu pro oprávnění profile (název a adresa webu) */
const profileOf = ( /** @type {Object} */ config ) => ( { name: config.siteName, url: config.me } );

/** @type {Object} CORS – token a metadata čtou i aplikace běžící v prohlížeči (bez cookies) */
const PUBLIC_CORS = Object.freeze( { 'Access-Control-Allow-Origin': '*' } );

/** POST PATHS.TOKEN – kód → tokeny, obnovovací token → nové tokeny, action=revoke (starší odvolání) */
const handleToken = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Number} */ now )
{

	/** @type {URLSearchParams} */
	const form = await readForm( request );

	if ( form.get( 'action' ) === 'revoke' ) {
		await revokeToken( env.DB, form.get( 'token' ) ?? '' );
		return jsonResponse( {}, 200, PUBLIC_CORS );
	}

	/** @type {String} */
	const grantType = form.get( 'grant_type' ) ?? '';

	if ( grantType === 'authorization_code' ) {

		/** @type {Object} */
		const row = await redeemCode( env.DB, form, now );

		if ( row.scope === '' ) { // specifikace: kód bez scope přístupový token nedostane (jen identita – výměna na authorize)
			throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Kód byl vydán bez oprávnění (scope) – přístupový token nedostane. Ověření identity se vyměňuje na authorization_endpoint.' );
		}
		if ( !config.authors.has( String( row.user_id ) ) ) {
			throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Účet, který aplikaci povolil, už na webu publikovat nesmí.' );
		}

		/** @type {Object} */
		const tokens = await issueTokens( env.DB, { userId: String( row.user_id ), clientId: String( row.client_id ), scope: String( row.scope ), clientName: String( row.client_name ?? '' ) }, now ); // [2026-12-16] + název aplikace

		return jsonResponse( {
			access_token: tokens.accessToken,
			token_type: 'Bearer',
			scope: String( row.scope ),
			me: config.me,
			expires_in: tokens.expiresIn,
			refresh_token: tokens.refreshToken,
			...String( row.scope ).split( ' ' ).includes( SCOPES.PROFILE ) ? { profile: profileOf( config ) } : {},
		}, 200, PUBLIC_CORS );
	}
	if ( grantType === 'refresh_token' ) {

		/** @type {Object|null} */
		const found = await findToken( env.DB, form.get( 'refresh_token' ) ?? '', TOKEN_KINDS.REFRESH, now );

		if ( !found || found.clientId !== clientIdOf( form.get( 'client_id' ) )?.href ) {
			throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Obnovovací token neexistuje, vypršel, nebo patří jiné aplikaci.' );
		}
		if ( !config.authors.has( found.userId ) ) {
			await revokeToken( env.DB, form.get( 'refresh_token' ) ?? '' );
			throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Účet, který aplikaci povolil, už na webu publikovat nesmí.' );
		}

		/** @type {String[]} */
		const granted = found.scope.split( ' ' ).filter( Boolean );

		/** @type {Object} */
		const wanted = scopesOf( form.get( 'scope' ) ?? '' );

		if ( wanted.requested.some( ( scope ) => !granted.includes( scope ) ) ) {
			throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Obnovení nesmí žádat víc oprávnění, než aplikace dostala.' );
		}

		/** @type {String} */
		const scope = wanted.requested.length ? wanted.requested.join( ' ' ) : found.scope;

		/** @type {Object} */
		const tokens = await issueTokens( env.DB, { userId: found.userId, clientId: found.clientId, scope, grantId: found.grantId, clientName: found.clientName, grantedAt: found.grantedAt }, now ); // [2026-12-16] název a čas povolení zůstanou

		return jsonResponse( {
			access_token: tokens.accessToken,
			token_type: 'Bearer',
			scope,
			me: config.me,
			expires_in: tokens.expiresIn,
			refresh_token: tokens.refreshToken,
			...scope.split( ' ' ).includes( SCOPES.PROFILE ) ? { profile: profileOf( config ) } : {},
		}, 200, PUBLIC_CORS );
	}
	throw new IndieAuthError( 400, ERRORS.UNSUPPORTED_GRANT_TYPE, 'grant_type musí být authorization_code nebo refresh_token.' );
};

/** POST PATHS.INTROSPECT – údaje o tokenu jen pro toho, kdo ho má (stejný token v hlavičce Authorization) */
const handleIntrospect = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Number} */ now )
{

	/** @type {URLSearchParams} */
	const form = await readForm( request );

	/** @type {String} */
	const token = form.get( 'token' ) ?? '';

	if ( token === '' || bearerOf( request ) !== token ) {
		throw new IndieAuthError( 401, ERRORS.INVALID_TOKEN, 'Údaje o tokenu dostane jen ten, kdo ho pošle i v hlavičce Authorization: Bearer.', { 'WWW-Authenticate': 'Bearer' } );
	}

	/** @type {Object|null} */
	const found = await findToken( env.DB, token, TOKEN_KINDS.ACCESS, now );

	if ( !found || !config.authors.has( found.userId ) ) {
		return jsonResponse( { active: false } );
	}
	return jsonResponse( { active: true, me: config.me, client_id: found.clientId, scope: found.scope, exp: found.expiresAt, iat: found.createdAt } );
};

/** POST PATHS.AUTHORIZE – výměna kódu jen za identitu (aplikace token nepotřebuje) */
const handleProfileRedemption = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Number} */ now )
{

	/** @type {URLSearchParams} */
	const form = await readForm( request );

	if ( ( form.get( 'grant_type' ) ?? 'authorization_code' ) !== 'authorization_code' ) {
		throw new IndieAuthError( 400, ERRORS.UNSUPPORTED_GRANT_TYPE, 'grant_type musí být authorization_code.' );
	}

	/** @type {Object} */
	const row = await redeemCode( env.DB, form, now );

	if ( !config.authors.has( String( row.user_id ) ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_GRANT, 'Účet, který aplikaci povolil, už na webu publikovat nesmí.' );
	}
	return jsonResponse( {
		me: config.me,
		...String( row.scope ).split( ' ' ).includes( SCOPES.PROFILE ) ? { profile: profileOf( config ) } : {},
	}, 200, PUBLIC_CORS );
};

/**
* POST PATHS.CONSENT – stránka souhlasu (js/modules/indieauth-authorize.mjs). Tělo JSON { action, query } (query = dotaz
* z adresy stránky). Jen ze stejné adresy (Origin) s cookie relace přihlášení přístupovým klíčem.
*   check   → { user, author, request: { clientId, clientHost, redirectUri, scopes }, client?, verified? } (údaje aplikace
*             se stahují jen pro přihlášeného autora)
*   approve → { redirect } s kódem (scopes = oprávnění vybraná na stránce, podmnožina žádaných a podporovaných)
*   deny    → { redirect } s error=access_denied
*
* @param {Object} options fetch (pro testy)
*/
const handleConsent = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Number} */ now, /** @type {Object} */ options )
{
	if ( request.headers.get( 'Origin' ) !== new URL( request.url ).origin ) {
		throw new IndieAuthError( 403, ERRORS.FORBIDDEN_ORIGIN, 'Stránku souhlasu jde použít jen z adresy tohoto webu.' );
	}
	if ( !( request.headers.get( 'Content-Type' ) ?? '' ).toLowerCase().startsWith( 'application/json' ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být application/json.' );
	}

	/** @type {String|null} */
	const text = await limitedBody( request, MAX_FORM_BYTES );

	/** @type {*} */
	let body = null;

	try {
		body = text === null ? null : JSON.parse( text );
	} catch {
		body = null;
	}
	if ( !body || typeof body !== 'object' || typeof body.query !== 'string' || ![ 'check', 'approve', 'deny' ].includes( body.action ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být { action: check | approve | deny, query }.' );
	}

	/** @type {Object} */
	const authorization = authorizationRequestOf( new URLSearchParams( body.query ) );

	/** @type {String[]} oprávnění, která jde povolit (create a draft dohromady nedávají smysl – create je víc) */
	const grantable = authorization.scopes.supported;

	/** @type {Object} */
	const summary = {
		clientId: authorization.clientId.href,
		clientHost: authorization.clientId.host,
		redirectUri: authorization.redirectUri.href,
		redirectHost: authorization.redirectUri.host || authorization.redirectUri.protocol,
		scopes: { requested: authorization.scopes.requested, grantable, unsupported: authorization.scopes.unsupported },
	};

	/** @type {Object|null} */
	let session;

	try {
		session = await getSession( request, env );
	} catch ( error ) {
		throw databaseError( error );
	}
	if ( !session ) {
		if ( body.action !== 'check' ) {
			throw new IndieAuthError( 401, ERRORS.UNAUTHENTICATED, 'Nejste přihlášeni nebo přihlášení vypršelo.' );
		}
		return jsonResponse( { user: null, author: false, request: summary } );
	}

	/** @type {Object} */
	const user = { id: session.user.id, displayName: session.user.displayName };

	/** @type {Boolean} */
	const author = config.authors.has( session.user.id );

	if ( !author ) {
		if ( body.action !== 'check' ) {
			throw new IndieAuthError( 403, ERRORS.NOT_AUTHOR, 'Tento účet na webu publikovat nesmí.' );
		}
		return jsonResponse( { user, author, request: summary } );
	}

	/** @type {Object} [2026-12-16] i při povolení s údaji aplikace (název do přehledu povolených aplikací), při odmítnutí ne */
	const verification = await verifyRedirect( authorization, options, body.action !== 'deny' );

	if ( body.action === 'check' ) {
		return jsonResponse( { user, author, request: summary, client: verification.client, verified: verification.verified, me: config.me } );
	}
	if ( body.action === 'deny' ) {
		return jsonResponse( { redirect: redirectWith( authorization.redirectUri, { error: ERRORS.ACCESS_DENIED, state: authorization.state, iss: config.issuer } ) } );
	}

	/** @type {String[]} */
	const chosen = Array.isArray( body.scopes ) ? [ ...new Set( body.scopes.filter( ( scope ) => typeof scope === 'string' ) ) ] : [];

	if ( chosen.some( ( scope ) => !grantable.includes( scope ) ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Povolit jde jen oprávnění, o která aplikace žádá a která web umí.' );
	}

	/** @type {String} */
	const code = await createCode( env.DB, {
		userId: session.user.id,
		clientId: authorization.clientId.href,
		clientName: String( verification.client?.name ?? '' ), // [2026-12-16]
		redirectUri: authorization.redirectUri.href,
		scope: chosen.filter( ( scope ) => !( scope === SCOPES.DRAFT && chosen.includes( SCOPES.CREATE ) ) ).join( ' ' ),
		codeChallenge: authorization.codeChallenge,
	}, now );

	return jsonResponse( { redirect: redirectWith( authorization.redirectUri, { code, state: authorization.state, iss: config.issuer } ) } );
};

/**
* [2026-12-16] Nastavení přehledu povolených aplikací: kromě aplikací Micropubu jsou v něm i aplikace pro Mastodon
* (functions/_lib/mastodon-oauth.js), takže funguje, i když je zapnuté jen jedno z toho.
*
* @returns {Object} config s authors z obojího – vyhodí IndieAuthError
*/
const grantsGate = function ( /** @type {Request} */ request, /** @type {Object} */ env )
{

	/** @type {Object|null} */
	const clients = clientsConfigOf( env );

	if ( !clients ) {
		return gate( request, env );
	}
	if ( !isOwnHost( clients, request ) ) {
		throw new IndieAuthError( 403, ERRORS.WRONG_HOST, `Přehled aplikací funguje jen na adrese ${ clients.origin }/.` );
	}
	return { ...clients, authors: new Set( [ ...configOf( env )?.authors ?? [], ...clients.users ] ) };
};

/**
* [2026-12-16] POST PATHS.GRANTS – povolené aplikace přihlášeného (profil ve widgetu přihlašování, js/modules/passkey-login.mjs).
* Jako stránka souhlasu: jen ze stejné adresy (Origin) s cookie relace přihlášení. Tělo JSON:
*   { action: 'list' }                → { author, grants: [ grantOf() bez userId ] }
*   { action: 'revoke', grant: ID }   → totéž po odvolání (cizí nebo neznámé povolení = 404)
* POST i pro výpis: prohlížeč u GET ze stejné adresy hlavičku Origin neposílá.
*/
const handleGrants = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ config, /** @type {Number} */ now )
{
	if ( request.headers.get( 'Origin' ) !== new URL( request.url ).origin ) {
		throw new IndieAuthError( 403, ERRORS.FORBIDDEN_ORIGIN, 'Přehled aplikací jde použít jen z adresy tohoto webu.' );
	}
	if ( !( request.headers.get( 'Content-Type' ) ?? '' ).toLowerCase().startsWith( 'application/json' ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být application/json.' );
	}

	/** @type {String|null} */
	const text = await limitedBody( request, MAX_FORM_BYTES );

	/** @type {*} */
	let body = null;

	try {
		body = text === null ? null : JSON.parse( text );
	} catch {
		body = null;
	}
	if ( !body || typeof body !== 'object' || ![ 'list', 'revoke' ].includes( body.action ) || ( body.action === 'revoke' && ( typeof body.grant !== 'string' || !GRANT_ID_PATTERN.test( body.grant ) ) ) ) {
		throw new IndieAuthError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být { action: list } nebo { action: revoke, grant }.' );
	}

	/** @type {Object|null} */
	let session;

	try {
		session = await getSession( request, env );
	} catch ( error ) {
		throw databaseError( error );
	}
	if ( !session ) {
		throw new IndieAuthError( 401, ERRORS.UNAUTHENTICATED, 'Nejste přihlášeni nebo přihlášení vypršelo.' );
	}
	if ( body.action === 'revoke' && !await revokeGrant( env.DB, body.grant, session.user.id ) ) {
		throw new IndieAuthError( 404, ERRORS.NOT_FOUND, 'Takovou povolenou aplikaci váš účet nemá (možná už je odvolaná).' );
	}
	return jsonResponse( {
		author: config.authors.has( session.user.id ),
		grants: ( await listGrants( env.DB, session.user.id, now ) ).map( ( { userId, ...grant } ) => grant ),
	} );
};

/**
* Pages Function pro /api/indieauth/* (functions/api/indieauth/[[route]].js).
*
* @param {Object} options pro testy: now (sekundy), fetch (stažení údajů aplikace)
* @returns {Promise<Response>}
*/
export const handleIndieAuthRequest = async function ( { request, env, params }, /** @type {Object} */ options = {} )
{

	/** @type {String} */
	const route = [ params?.route ?? [] ].flat().filter( Boolean ).join( '/' );

	/** @type {Boolean} veřejné trasy pro aplikace (token, metadata…) – CORS pro všechny bez cookies; [2026-12-16] grants jen pro web (jako consent) */
	const isPublic = route !== 'consent' && route !== 'grants';

	if ( request.method === 'OPTIONS' ) {
		return new Response( null, { status: 204, headers: isPublic ? {
			...PUBLIC_CORS,
			'Access-Control-Allow-Methods': 'GET, POST',
			'Access-Control-Allow-Headers': 'Authorization, Content-Type',
			'Access-Control-Max-Age': '600',
		} : {} } );
	}
	try {

		/** @type {Object} */
		const config = route === 'grants' ? grantsGate( request, env ) : gate( request, env );

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		/** @type {String} */
		const key = request.method + ' ' + route;

		if ( key === 'GET metadata' || key === 'HEAD metadata' ) {
			return jsonResponse( metadataOf( config ), 200, { ...PUBLIC_CORS, 'Cache-Control': 'public, max-age=300' } );
		}
		if ( key === 'GET authorize' ) { // žádost aplikace → statická stránka souhlasu se stejným dotazem
			return new Response( null, { status: 302, headers: { Location: config.consentPage + new URL( request.url ).search, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } } );
		}

		/** @type {Object<String, Function>} */
		const handlers = {
			'POST authorize': handleProfileRedemption,
			'POST token': handleToken,
			'POST revoke': async () => {
				await revokeToken( env.DB, ( await readForm( request ) ).get( 'token' ) ?? '' );
				return jsonResponse( {}, 200, PUBLIC_CORS );
			},
			'POST introspect': handleIntrospect,
			'POST consent': handleConsent,
			'POST grants': handleGrants, // [2026-12-16]
		};

		if ( !handlers[ key ] ) {

			/** @type {String[]} */
			const allowed = [ ...[ 'metadata', 'authorize' ].includes( route ) ? [ 'GET' ] : [], ...Object.keys( handlers ).filter( ( name ) => name.endsWith( ' ' + route ) ).map( ( name ) => name.split( ' ' )[ 0 ] ) ];

			throw allowed.length
				? new IndieAuthError( 405, ERRORS.METHOD, 'Metoda není povolená.', { Allow: allowed.join( ', ' ) } )
				: new IndieAuthError( 404, ERRORS.NOT_FOUND, 'Neznámá adresa IndieAuth.' );
		}
		if ( !env.DB || typeof env.DB.prepare !== 'function' ) {
			throw new IndieAuthError( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
		}
		return await handlers[ key ]( request, env, config, now, options );
	} catch ( error ) {
		if ( error instanceof IndieAuthError ) {
			return errorResponse( error, isPublic ? PUBLIC_CORS : {} );
		}
		console.error( error );
		return errorResponse( new IndieAuthError( 500, ERRORS.SERVER_ERROR, 'Chyba serveru.' ), isPublic ? PUBLIC_CORS : {} );
	}
};
