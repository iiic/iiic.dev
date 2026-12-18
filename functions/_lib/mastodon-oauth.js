/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – přihlášení aplikace (OAuth 2 podle Mastodonu; popis celku v mastodon.js):
*
*   POST /api/v1/apps      registrace aplikace → client_id, client_secret (kdokoli, do D1 se nic nezapisuje)
*   GET  /oauth/authorize  → 302 na stránku povolení aplikace na statickém webu (CONSENT_PAGE_PATH, stejná jako pro Micropub)
*   POST /oauth/consent    stránka povolení: { action: check | approve | deny, query } – jen z webu a s přihlášením
*                          přístupovým klíčem (js/modules/indieauth-authorize.mjs)
*   POST /oauth/token      výměna kódu za token
*   POST /oauth/revoke     odhlášení aplikace
* Údaje pro aplikace, které si adresy zjišťují samy, jsou ve statickém souboru /.well-known/oauth-authorization-server.
*
* Aplikace se registruje sama před přihlášením, takže registrace nic neukládá: client_id nese její údaje (název, web, adresy
* pro návrat, oprávnění, náhodné číslo) a podpis HMAC, client_secret je HMAC z client_id. Klíč HMAC se odvozuje ze soukromého
* klíče účtu (ACTIVITYPUB_PRIVATE_KEY) – po jeho výměně se aplikace musí přihlásit znovu, vydané tokeny platí dál.
*
* Kódy a tokeny jsou v tabulkách IndieAuth (functions/_lib/indieauth.js), token má vlastní druh TOKEN_KIND: k Micropubu ho
* použít nejde a opačně. Povolenou aplikaci je tak vidět (a jde odvolat) ve widgetu přihlašování a na stránce Uživatelé
* z Cloudflare D1.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs.
*/

import { PRIVATE_KEY_SECRET } from './activitypub.js';
import { tokenMatches } from './activitypub-delivery.js';
import { CONSENT_PAGE_PATH, bearerOf, cleanName, createCode, databaseError, errorResponse as consentError, findToken, hashOf, jsonResponse as consentJson, limitedBody, redirectUriOf, redirectWith, revokeToken } from './indieauth.js';
import { ApiError, Parameters, errorResponse, json, open, preflightResponse, readParameters } from './mastodon.js';
import { vapidPublicKey } from './mastodon-notify.js';
import { getSession } from './session.js';
import { randomBase64Url, toBase64Url } from './webauthn.js';

/** @type {String} druh tokenu v indieauth_tokens.kind */
export const TOKEN_KIND = 'mastodon';

/** @type {String} parametr, kterým se žádost aplikace pro Mastodon na stránce povolení pozná od Micropubu (\VARS\MASTODON_API::FLOW_PARAMETER) */
export const FLOW_PARAMETER = 'ddt_flow';

/** @type {String} \VARS\MASTODON_API::FLOW */
export const FLOW = 'mastodon';

/** @type {String[]} oprávnění, která API umí; podrobná (read:statuses…) patří pod read a write (\VARS\MASTODON_API::SCOPES) */
export const SCOPES = Object.freeze( [ 'read', 'write', 'follow', 'profile', 'push' ] );

/** @type {Number} s – platnost tokenu od posledního použití (Mastodon tokeny nechává platit navždy) */
export const TOKEN_TTL = 365 * 86400;

/** @type {Number} s – jak často se u tokenu zapíše použití */
const LAST_USED_INTERVAL = 3600;

/** @type {Number} adres pro návrat jedné aplikace */
const MAX_REDIRECT_URIS = 10;

/** @type {Number} znaků client_id (je v adrese stránky povolení) */
const MAX_CLIENT_ID_LENGTH = 4000;

/** @type {Number} bajtů těla požadavku stránky povolení */
const MAX_CONSENT_BYTES = 16 * 1024;

/** @returns {Promise<String>} HMAC-SHA256 v base64url klíčem odvozeným ze soukromého klíče účtu */
const macOf = async function ( /** @type {Object} */ context, /** @type {String} */ purpose, /** @type {String} */ text )
{

	/** @type {String} */
	const secret = String( context.env[ PRIVATE_KEY_SECRET ] ?? '' ).trim();

	if ( secret === '' ) {
		throw new ApiError( 503, `Chybí tajná proměnná ${ PRIVATE_KEY_SECRET } projektu Pages.`, 'server_error' );
	}

	/** @type {TextEncoder} */
	const encoder = new TextEncoder();

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', await crypto.subtle.digest( 'SHA-256', encoder.encode( `ddt-mastodon-${ purpose }\n${ secret }` ) ), { name: 'HMAC', hash: 'SHA-256' }, false, [ 'sign' ] );

	return toBase64Url( new Uint8Array( await crypto.subtle.sign( 'HMAC', key, encoder.encode( text ) ) ) );
};

/** @returns {String[]} oprávnění z parametru bez opakování */
const scopesOf = ( /** @type {String} */ value ) => [ ...new Set( value.split( /[\s+]+/ ).filter( ( scope ) => /^[a-z:_]{1,64}$/.test( scope ) ) ) ].slice( 0, 60 );

/** @returns {Boolean} umí API oprávnění? */
const isSupported = ( /** @type {String} */ scope ) => SCOPES.includes( scope.split( ':' )[ 0 ] );

/** @returns {Response} POST /api/v1/apps */
export const handleAppsRequest = async function ( /** @type {Object} */ context, /** @type {Parameters} */ parameters )
{

	/** @type {String} */
	const name = cleanName( parameters.get( 'client_name' ) );

	/** @type {String[]} adresy pro návrat; urn:ietf:wg:oauth:2.0:oob (opsání kódu) web neumí */
	const redirectUris = [ ...new Set( parameters.all( 'redirect_uris' ).flatMap( ( value ) => value.split( /\s+/ ) ).filter( ( uri ) => !uri.startsWith( 'urn:' ) && redirectUriOf( uri ) ) ) ].slice( 0, MAX_REDIRECT_URIS );

	if ( name === '' || !redirectUris.length ) {
		throw new ApiError( 422, name === '' ? 'Chybí název aplikace (client_name).' : 'Aplikace nemá použitelnou adresu pro návrat (redirect_uris) – opsání kódu web neumí.' );
	}

	/** @type {String[]} */
	const scopes = scopesOf( parameters.get( 'scopes' ) || 'read' );

	/** @type {String} */
	const website = /^https?:$/.test( redirectUriOf( parameters.get( 'website' ) )?.protocol ?? '' ) ? parameters.get( 'website' ) : '';

	/** @type {String} */
	const payload = toBase64Url( new TextEncoder().encode( JSON.stringify( { n: name, w: website, r: redirectUris, s: scopes.join( ' ' ), i: randomBase64Url( 9 ) } ) ) );

	/** @type {String} */
	const clientId = `${ payload }.${ ( await macOf( context, 'client', payload ) ).slice( 0, 22 ) }`;

	if ( clientId.length > MAX_CLIENT_ID_LENGTH ) {
		throw new ApiError( 422, 'Údaje aplikace jsou moc dlouhé.' );
	}
	return json( {
		id: ( await hashOf( clientId ) ).slice( 0, 16 ),
		name,
		website: website || null,
		scopes,
		redirect_uri: redirectUris.join( '\n' ),
		redirect_uris: redirectUris,
		client_id: clientId,
		client_secret: await macOf( context, 'secret', clientId ),
		client_secret_expires_at: 0,
		vapid_key: await vapidPublicKey( context ), // [2026-12-17] aplikace si s ním povolí oznámení
	} );
};

/** @returns {Promise<Object>} údaje aplikace z client_id { name, website, redirectUris, scopes } – vyhodí ApiError invalid_client */
const clientOf = async function ( /** @type {Object} */ context, /** @type {String} */ clientId )
{
	const [ payload, mac, ...rest ] = clientId.split( '.' );

	if ( clientId.length <= MAX_CLIENT_ID_LENGTH && mac !== undefined && !rest.length && await tokenMatches( mac, ( await macOf( context, 'client', payload ) ).slice( 0, 22 ) ) ) {

		/** @type {Object} podepsané údaje z handleAppsRequest() */
		const data = JSON.parse( new TextDecoder().decode( Uint8Array.from( atob( payload.replaceAll( '-', '+' ).replaceAll( '_', '/' ) ), ( character ) => character.charCodeAt( 0 ) ) ) );

		return { name: data.n, website: data.w, redirectUris: data.r, scopes: data.s.split( ' ' ) };
	}
	throw new ApiError( 401, 'Aplikaci tenhle web nezná (nebo se mezitím změnil klíč účtu) – přihlaste ji znovu.', 'invalid_client' );
};

/** @returns {Promise<Object>} ověřená žádost o přihlášení { clientId, client, redirectUri (URL), state, codeChallenge, scopes, unsupported } */
const authorizationOf = async function ( /** @type {Object} */ context, /** @type {URLSearchParams} */ query )
{

	/** @type {String} */
	const clientId = query.get( 'client_id' ) ?? '';

	/** @type {Object} */
	const client = await clientOf( context, clientId );

	/** @type {String} */
	const redirect = query.get( 'redirect_uri' ) ?? '';

	if ( !client.redirectUris.includes( redirect ) ) {
		throw new ApiError( 400, 'Adresa pro návrat (redirect_uri) není mezi adresami, které aplikace zaregistrovala.', 'invalid_request' );
	}
	if ( query.get( 'response_type' ) !== 'code' ) {
		throw new ApiError( 400, 'Parametr response_type musí být „code“.', 'invalid_request' );
	}

	/** @type {String[]} */
	const requested = scopesOf( query.get( 'scope' ) || 'read' );

	if ( requested.some( ( scope ) => !client.scopes.includes( scope ) && !client.scopes.includes( scope.split( ':' )[ 0 ] ) ) ) {
		throw new ApiError( 400, 'Aplikace žádá o oprávnění, která při registraci neuvedla.', 'invalid_scope' );
	}

	/** @type {String} */
	const codeChallenge = query.get( 'code_challenge' ) ?? '';

	if ( codeChallenge !== '' && ( query.get( 'code_challenge_method' ) !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test( codeChallenge ) ) ) {
		throw new ApiError( 400, 'PKCE web umí jen s metodou S256.', 'invalid_request' );
	}
	return {
		clientId,
		client,
		redirectUri: redirectUriOf( redirect ),
		redirect,
		state: ( query.get( 'state' ) ?? '' ).slice( 0, 2000 ),
		codeChallenge,
		scopes: requested.filter( isSupported ),
		unsupported: requested.filter( ( scope ) => !isSupported( scope ) ),
	};
};

/** @returns {Response} GET /oauth/authorize → stránka povolení aplikace */
const handleAuthorize = function ( /** @type {Object} */ context, /** @type {Request} */ request )
{

	/** @type {URL} */
	const page = new URL( `/${ CONSENT_PAGE_PATH }/`, new URL( request.url ).origin );

	page.search = new URL( request.url ).search;
	page.searchParams.set( FLOW_PARAMETER, FLOW );
	return new Response( null, { status: 302, headers: { Location: page.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } } );
};

/** @returns {Promise<Response>} POST /oauth/consent – stejný protokol jako /api/indieauth/consent (handleConsent() v indieauth.js) */
const handleConsent = async function ( /** @type {Object} */ context, /** @type {Request} */ request )
{
	if ( request.headers.get( 'Origin' ) !== new URL( request.url ).origin ) {
		throw new ApiError( 403, 'Stránku povolení jde použít jen z adresy tohoto webu.', 'forbidden-origin' );
	}
	if ( !( request.headers.get( 'Content-Type' ) ?? '' ).toLowerCase().startsWith( 'application/json' ) ) {
		throw new ApiError( 400, 'Tělo požadavku musí být application/json.', 'invalid_request' );
	}

	/** @type {*} */
	let body = null;

	try {
		body = JSON.parse( await limitedBody( request, MAX_CONSENT_BYTES ) ?? '' );
	} catch {
		body = null;
	}
	if ( typeof body?.query !== 'string' || ![ 'check', 'approve', 'deny' ].includes( body.action ) ) {
		throw new ApiError( 400, 'Tělo požadavku musí být { action: check | approve | deny, query }.', 'invalid_request' );
	}

	/** @type {Object} */
	const authorization = await authorizationOf( context, new URLSearchParams( body.query ) );

	/** @type {String} kam se prohlížeč vrátí – název a web si aplikace dává sama, jen tahle adresa je spolehlivá */
	const redirectHost = authorization.redirectUri.host || authorization.redirectUri.protocol;

	/** @type {Object} */
	const summary = {
		clientId: authorization.client.website,
		clientHost: redirectHost,
		redirectUri: authorization.redirect,
		redirectHost,
		scopes: { requested: [ ...authorization.scopes, ...authorization.unsupported ], grantable: [ ...new Set( authorization.scopes.map( ( scope ) => scope.split( ':' )[ 0 ] ) ) ], unsupported: authorization.unsupported },
	};

	/** @type {Object|null} */
	let session;

	try {
		session = await getSession( request, context.env );
	} catch ( error ) {
		throw databaseError( error );
	}

	/** @type {Object|null} */
	const user = session ? { id: session.user.id, displayName: session.user.displayName } : null;

	/** @type {Boolean} */
	const author = user !== null && context.config.users.has( user.id );

	if ( body.action === 'check' ) {
		return consentJson( author
			? { user, author, request: summary, client: { id: authorization.client.website, name: authorization.client.name, uri: authorization.client.website }, verified: true, me: `${ context.config.origin }/` }
			: { user, author, request: summary } );
	}
	if ( !author ) {
		throw user === null ? new ApiError( 401, 'Nejste přihlášeni nebo přihlášení vypršelo.', 'unauthenticated' ) : new ApiError( 403, 'S tímto přihlášením se účet webu ve fediverzu používat nedá.', 'not-author' );
	}

	/** @type {Object} */
	const state = authorization.state !== '' ? { state: authorization.state } : {};

	if ( body.action === 'deny' ) {
		return consentJson( { redirect: redirectWith( authorization.redirectUri, { error: 'access_denied', error_description: 'Povolení bylo zamítnuto.', ...state } ) } );
	}
	if ( !authorization.scopes.length ) {
		throw new ApiError( 400, 'Aplikace nežádá o žádné oprávnění, které web umí.', 'invalid_scope' );
	}

	/** @type {String} */
	const code = await createCode( context.db, {
		userId: user.id,
		clientId: `${ TOKEN_KIND }:${ await hashOf( authorization.clientId ) }`,
		clientName: authorization.client.name,
		redirectUri: authorization.redirect,
		scope: authorization.scopes.join( ' ' ),
		codeChallenge: authorization.codeChallenge,
	}, context.now );

	return consentJson( { redirect: redirectWith( authorization.redirectUri, { code, ...state } ) } );
};

/** @returns {Promise<Object>} { clientId, client, trusted (poslal správné client_secret) } z těla nebo z Authorization: Basic */
const requestClientOf = async function ( /** @type {Object} */ context, /** @type {Request} */ request, /** @type {Parameters} */ parameters )
{

	/** @type {String} */
	let clientId = parameters.get( 'client_id' );

	/** @type {String} */
	let secret = parameters.get( 'client_secret' );

	/** @type {RegExpExecArray|null} */
	const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec( request.headers.get( 'Authorization' ) ?? '' );

	if ( basic && clientId === '' ) {
		try {
			[ clientId, secret = '' ] = atob( basic[ 1 ] ).split( ':' ).map( decodeURIComponent );
		} catch {
			clientId = '';
		}
	}

	/** @type {Object} */
	const client = await clientOf( context, clientId );

	if ( secret !== '' && !await tokenMatches( secret, await macOf( context, 'secret', clientId ) ) ) {
		throw new ApiError( 401, 'client_secret nesedí.', 'invalid_client' );
	}
	return { clientId, client, trusted: secret !== '' };
};

/** @returns {Promise<Response>} POST /oauth/token */
const handleToken = async function ( /** @type {Object} */ context, /** @type {Request} */ request, /** @type {Parameters} */ parameters )
{
	const { db, now } = context;

	if ( parameters.get( 'grant_type' ) !== 'authorization_code' ) {
		throw new ApiError( 400, 'grant_type musí být authorization_code.', 'unsupported_grant_type' );
	}
	const { clientId, client, trusted } = await requestClientOf( context, request, parameters );

	/** @type {Object|null} kód platí jednou – smaže se, i když výměna neprojde */
	const row = await db.prepare( 'DELETE FROM indieauth_codes WHERE code_hash = ?1 RETURNING user_id, client_id, client_name, redirect_uri, scope, code_challenge, expires_at' ).bind( await hashOf( parameters.get( 'code' ) ) ).first();

	if ( !row || Number( row.expires_at ) <= now || row.client_id !== `${ TOKEN_KIND }:${ await hashOf( clientId ) }` || row.redirect_uri !== parameters.get( 'redirect_uri' ) ) {
		throw new ApiError( 400, 'Přihlašovací kód neexistuje, už byl použit, vypršel, nebo patří jiné aplikaci či adrese pro návrat.', 'invalid_grant' );
	}
	if ( row.code_challenge !== '' ? await hashOf( parameters.get( 'code_verifier' ) ) !== row.code_challenge : !trusted ) {
		throw row.code_challenge !== '' ? new ApiError( 400, 'code_verifier nesouhlasí s code_challenge (PKCE).', 'invalid_grant' ) : new ApiError( 401, 'Chybí client_secret.', 'invalid_client' );
	}
	if ( !context.config.users.has( String( row.user_id ) ) ) {
		throw new ApiError( 400, 'Účet, který aplikaci povolil, už účet webu používat nesmí.', 'invalid_grant' );
	}

	/** @type {String} */
	const token = randomBase64Url( 32 );

	await db.batch( [
		db.prepare( 'DELETE FROM indieauth_tokens WHERE expires_at <= ?1' ).bind( now ),
		db.prepare( 'INSERT INTO indieauth_tokens ( token_hash, kind, grant_id, user_id, client_id, scope, created_at, expires_at, client_name, granted_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?7 )' )
			.bind( await hashOf( token ), TOKEN_KIND, randomBase64Url( 16 ), row.user_id, client.website || row.redirect_uri, row.scope, now, now + TOKEN_TTL, row.client_name ),
	] );
	return json( { access_token: token, token_type: 'Bearer', scope: row.scope, created_at: now } );
};

/**
* Ověří token aplikace a oprávnění.
*
* @param {String} scope potřebné podrobné oprávnění (read:statuses); stačí i obecné (read), u sledování starší follow
* @returns {Promise<Object>} údaje tokenu z findToken() – vyhodí ApiError
*/
export const authenticate = async function ( /** @type {Object} */ context, /** @type {Request} */ request, scope )
{

	/** @type {Object|null} */
	const token = await findToken( context.db, bearerOf( request ) ?? '', TOKEN_KIND, context.now );

	if ( !token || !context.config.users.has( token.userId ) ) {
		throw new ApiError( 401, 'The access token is invalid' ); // text Mastodonu – aplikace podle něj poznají odhlášení
	}

	/** @type {Set<String>} */
	const scopes = new Set( token.scope.split( ' ' ) );

	if ( !scopes.has( scope ) && !scopes.has( scope.split( ':' )[ 0 ] ) && !( scopes.has( 'follow' ) && /:(?:follows|blocks|mutes)$/.test( scope ) ) && !( scopes.has( 'profile' ) && scope === 'read:accounts' ) ) {
		throw new ApiError( 403, 'This action is outside the authorized scopes' );
	}
	if ( context.now - token.lastUsedAt >= LAST_USED_INTERVAL ) {
		context.background( context.db.prepare( 'UPDATE indieauth_tokens SET last_used_at = ?1, expires_at = ?2 WHERE token_hash = ?3' ).bind( context.now, context.now + TOKEN_TTL, token.tokenHash ).run() );
	}
	return token;
};

/**
* /oauth/*
*
* @param {Object} event kontext Pages Function ({ request, env, params: { route: [ … ] }, waitUntil })
* @param {Object} options pro testy: now, fetch, waitUntil
* @returns {Promise<Response>}
*/
export const handleOauthRequest = async function ( event, /** @type {Object} */ options = {} )
{
	const { request, params } = event;

	/** @type {String} */
	const route = [ params?.route ?? [] ].flat().join( '/' );

	/** @type {Boolean} */
	const consent = route === 'consent';

	if ( request.method === 'OPTIONS' && !consent ) {
		return preflightResponse();
	}
	try {

		/** @type {Object} */
		const context = open( event, options );

		if ( route === 'authorize' && request.method === 'GET' ) {
			return handleAuthorize( context, request );
		}
		if ( consent && request.method === 'POST' ) {
			return await handleConsent( context, request );
		}
		if ( route === 'token' && request.method === 'POST' ) {
			return await handleToken( context, request, await readParameters( request ) );
		}
		if ( route === 'revoke' && request.method === 'POST' ) {
			await revokeToken( context.db, ( await readParameters( request ) ).get( 'token' ) );
			return json( {} );
		}
		throw new ApiError( 404, 'Record not found' );
	} catch ( error ) {
		return consent && Number.isInteger( error?.status ) && typeof error.code === 'string' ? consentError( error ) : errorResponse( error );
	}
};
