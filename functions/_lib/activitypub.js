/**
* [2026-12-10] Fediverzum (ActivityPub) – společný základ Functions účtu webu: proměnné projektu, adresy, odpovědi
* a stahování cizích dokumentů (profily účtů) podepsaným GET. Používají ho functions/_lib/activitypub-inbox.js (schránka),
* activitypub-delivery.js (rozesílání) a functions/api/activitypub/followers.js.
*
* Jak to celé funguje: účet webu (@jméno@doména) má profil, články (Article), outbox a WebFinger jako statické soubory
* z exportu WordPressu (šablona domdocument-template, sekce „Statický web – fediverzum (ActivityPub)“, \FUNCTIONS\ACTIVITYPUB).
* Functions obsluhují jen to, co statický web neumí: schránku pro příchozí aktivity (sledování, odpovědi, oblíbení,
* sdílení), počet sledujících a rozesílání nových, upravených a smazaných článků sledujícím (volá ho workflow
* .github/workflows/activitypub-delivery.yml po nasazení). Data jsou v D1 (migrations/0004_ddt_activitypub.sql).
*
* Proměnné projektu Cloudflare Pages:
*   ACTIVITYPUB_ACTOR           [vars] ve wrangler.toml (zapisuje export): adresa profilu = ID účtu; bez ní Functions
*                               fediverza odpoví 404 (fediverzum ve WordPressu vypnuté)
*   ACTIVITYPUB_PRIVATE_KEY     tajná: soukromý klíč RSA (PKCS#8 PEM) k veřejnému klíči v profilu – podpisy HTTP
*   ACTIVITYPUB_DELIVERY_TOKEN  tajná: token, kterým se workflow prokazuje při volání rozesílání (stejný je v tajemstvích
*                               repozitáře na GitHubu)
* Konstanty odpovídají \VARS\ACTIVITYPUB v šabloně.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/activitypub.test.mjs. Popis: functions/README.md,
* „Fediverzum (ActivityPub)“.
*/

import { MAX_PEM_LENGTH, importPrivateKey, signedFetch } from './http-signature.js';

/** @type {String} proměnná s adresou profilu (\VARS\ACTIVITYPUB::ACTOR_VARIABLE) */
export const ACTOR_VARIABLE = 'ACTIVITYPUB_ACTOR';

/** @type {String} tajná proměnná se soukromým klíčem (\VARS\ACTIVITYPUB::PRIVATE_KEY_SECRET) */
export const PRIVATE_KEY_SECRET = 'ACTIVITYPUB_PRIVATE_KEY';

/** @type {String} tajná proměnná s tokenem rozesílání (\VARS\ACTIVITYPUB::DELIVERY_TOKEN_SECRET) */
export const DELIVERY_TOKEN_SECRET = 'ACTIVITYPUB_DELIVERY_TOKEN';

/** @type {String} cesty od kořene webu (\VARS\ACTIVITYPUB) */
export const DIRECTORY = 'activitypub';
export const ACTOR_FILE = DIRECTORY + '/actor.json';
export const DELIVERY_FILE = DIRECTORY + '/delivery.json';
export const OBJECTS_DIRECTORY = DIRECTORY + '/objects';
export const INBOX_PATH = 'api/activitypub/inbox';
export const FOLLOWERS_PATH = 'api/activitypub/followers';
export const DELIVER_PATH = 'api/activitypub/deliver';
export const KEY_ID_FRAGMENT = '#main-key';

/** @type {String} typ obsahu ActivityPub – Mastodon jiný nepřijme (\VARS\ACTIVITYPUB::CONTENT_TYPE) */
export const CONTENT_TYPE = 'application/activity+json';

/** @type {String} hlavička Accept při stahování cizích dokumentů */
export const ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';

/** @type {String} */
export const CONTEXT = 'https://www.w3.org/ns/activitystreams';

/** @type {String} */
export const SECURITY_CONTEXT = 'https://w3id.org/security/v1';

/** @type {String} veřejné (\VARS\ACTIVITYPUB::PUBLIC_AUDIENCE) */
export const PUBLIC_AUDIENCE = 'https://www.w3.org/ns/activitystreams#Public';

/** @type {Number} bajtů staženého dokumentu (profil účtu má jednotky kB, s dlouhým popisem desítky) */
export const MAX_DOCUMENT_BYTES = 512 * 1024;

/** @type {Number} bajtů souboru z webu (delivery.json se stovkami článků má desítky kB) */
const MAX_ASSET_BYTES = 2 * 1024 * 1024;

/** @type {Number} znaků adresy (ID účtu, schránky…) */
export const MAX_URL_LENGTH = 2000;

/** @type {Object} viditelnost odpovědi v ap_interactions.visibility */
export const VISIBILITY = Object.freeze( {
	PUBLIC: 'public', // Public v to – veřejná
	UNLISTED: 'unlisted', // Public jen v cc – veřejná, ale mimo veřejné časové osy
	PRIVATE: 'private', // jen sledujícím autora nebo zmíněným – na web nepatří
} );

/** @type {Set<String>} podoby veřejného adresáta (zkrácené tvary JSON-LD) */
export const PUBLIC_IDS = new Set( [ PUBLIC_AUDIENCE, 'as:Public', 'Public' ] );

/** @type {String} kód chyby: fediverzum na webu vypnuté nebo neúplně nastavené */
export const NOT_CONFIGURED = 'not-configured';

/** @returns {Number} */
export const nowSeconds = () => Math.floor( Date.now() / 1000 );

/** @returns {String} '' nebo adresa https:// bez přihlašovacích údajů a (bez keepFragment) bez fragmentu; http:// jen localhost – vývoj */
export const cleanUrl = function ( /** @type {*} */ value, /** @type {Boolean} */ keepFragment = false )
{
	if ( typeof value !== 'string' || value.length > MAX_URL_LENGTH ) {
		return '';
	}
	try {

		/** @type {URL} */
		const url = new URL( value );

		if ( url.username !== '' || url.password !== '' || ( url.protocol !== 'https:' && !( url.protocol === 'http:' && url.hostname === 'localhost' ) ) ) {
			return '';
		}
		if ( !keepFragment ) {
			url.hash = '';
		}
		return url.href;
	} catch {
		return '';
	}
};

/** @returns {String} origin adresy, '' = neplatná */
export const originOf = function ( /** @type {String} */ value )
{
	try {
		return new URL( value ).origin;
	} catch {
		return '';
	}
};

/** @returns {String} ID (řetězec nebo { id }) */
export const idOf = ( /** @type {*} */ value ) => typeof value === 'string' ? value : typeof value?.id === 'string' ? value.id : '';

/** @returns {String[]} hodnota nebo pole hodnot jako pole řetězců ID */
export const idsOf = ( /** @type {*} */ value ) => ( Array.isArray( value ) ? value : value === undefined || value === null ? [] : [ value ] ).map( idOf ).filter( Boolean );

/** @returns {String[]} typy objektu (type je řetězec nebo pole) */
export const typesOf = ( /** @type {*} */ object ) => ( Array.isArray( object?.type ) ? object.type : [ object?.type ] ).filter( ( type ) => typeof type === 'string' );

/** @returns {String} viditelnost podle adresátů */
export const visibilityOf = function ( /** @type {Object} */ object )
{
	if ( idsOf( object?.to ).some( ( id ) => PUBLIC_IDS.has( id ) ) ) {
		return VISIBILITY.PUBLIC;
	}
	return idsOf( object?.cc ).some( ( id ) => PUBLIC_IDS.has( id ) ) ? VISIBILITY.UNLISTED : VISIBILITY.PRIVATE;
};

/**
* Nastavení účtu webu z proměnných projektu.
*
* @returns {Object|null} { actorId, origin, host, keyId, inbox, followers, objectsPrefix }; null = fediverzum vypnuté
*/
export const configOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const actorId = cleanUrl( String( env?.[ ACTOR_VARIABLE ] ?? '' ).trim() );

	if ( actorId === '' ) {
		return null;
	}

	/** @type {URL} */
	const url = new URL( actorId );

	return {
		actorId,
		origin: url.origin,
		host: url.host,
		keyId: actorId + KEY_ID_FRAGMENT,
		inbox: new URL( '/' + INBOX_PATH, url ).href,
		followers: new URL( '/' + FOLLOWERS_PATH, url ).href,
		objectsPrefix: new URL( '/' + OBJECTS_DIRECTORY + '/', url ).href,
		userAgent: `domdocument-template-activitypub (+${ url.origin }/)`,
	};
};

/** @returns {Boolean} je ID objekt článku webu? (activitypub/objects/<ID>.json) */
export const isOwnObject = ( /** @type {Object} */ config, /** @type {String} */ id ) => typeof id === 'string' && id.startsWith( config.objectsPrefix ) && /^[1-9]\d{0,18}\.json$/.test( id.slice( config.objectsPrefix.length ) );

/** @returns {Promise<CryptoKey|null>} soukromý klíč webu, null = tajná proměnná chybí */
export const privateKeyOf = async function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const pem = String( env?.[ PRIVATE_KEY_SECRET ] ?? '' );

	return pem.trim() === '' ? null : importPrivateKey( pem );
};

/** @returns {Response} JSON (ActivityPub nebo obyčejný) */
export const jsonResponse = function ( /** @type {*} */ data, /** @type {Number} */ status = 200, /** @type {Object} */ extraHeaders = {}, /** @type {String} */ contentType = 'application/json' )
{
	return new Response( JSON.stringify( data ), {
		status,
		headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store', ...extraHeaders },
	} );
};

/** @returns {Response} chyba { error, message } */
export const errorResponse = ( /** @type {Number} */ status, /** @type {String} */ error, /** @type {String} */ message, /** @type {Object} */ extraHeaders = {} ) => jsonResponse( { error, message }, status, extraHeaders );

/** @returns {Response} 404 – fediverzum vypnuté (stejná odpověď jako neexistující adresa) */
export const notConfiguredResponse = () => errorResponse( 404, NOT_CONFIGURED, 'Fediverzum (ActivityPub) není na tomto webu zapnuté.' );

/** @returns {Promise<Uint8Array|null>} tělo požadavku nebo odpovědi do limitu bajtů, null = větší */
export const limitedBytes = async function ( /** @type {Request|Response} */ message, /** @type {Number} */ limit )
{

	/** @type {Number} */
	const declared = Number( message.headers.get( 'Content-Length' ) ?? '0' );

	if ( declared > limit ) {
		await message.body?.cancel().catch( () => {} );
		return null;
	}
	if ( !message.body ) {
		return new Uint8Array( 0 );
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
	return bytes;
};

/** @returns {Promise<String|null>} text do limitu bajtů, null = větší */
export const limitedText = async function ( /** @type {Request|Response} */ message, /** @type {Number} */ limit )
{

	/** @type {Uint8Array|null} */
	const bytes = await limitedBytes( message, limit );

	return bytes === null ? null : new TextDecoder().decode( bytes );
};

/** @returns {Promise<Object>} soubor JSON z nasazeného webu (env.ASSETS); vyhodí chybu */
export const assetJson = async function ( /** @type {Object} */ env, /** @type {Object} */ config, /** @type {String} */ path )
{
	if ( typeof env.ASSETS?.fetch !== 'function' ) {
		throw new Error( 'vazba ASSETS (statické soubory webu) chybí' );
	}

	/** @type {Response} */
	const response = await env.ASSETS.fetch( new URL( path, config.origin + '/' ).href );

	if ( !response.ok ) {
		throw new Error( `${ path }: HTTP ${ response.status }` );
	}

	/** @type {String|null} */
	const text = await limitedText( response, MAX_ASSET_BYTES );

	if ( text === null ) {
		throw new Error( `${ path }: soubor je větší než ${ MAX_ASSET_BYTES } bajtů` );
	}
	return JSON.parse( text );
};

/**
* Stáhne dokument ActivityPub (profil účtu, klíč) podepsaným GET – servery s „authorized fetch“ jinak neodpoví.
* Přesměrování sleduje nejvýš jednou (každý krok podepsaný zvlášť).
*
* @param {Object} options { config, privateKey, fetch, now (Date) }
* @returns {Promise<Object>} dokument; vyhodí chybu (kód HTTP v error.status, 410 = smazaný účet)
*/
export const fetchDocument = async function ( /** @type {String} */ url, { config, privateKey, fetch: fetchImpl = fetch, now = new Date() } )
{

	/** @type {String} */
	let target = cleanUrl( url );

	for ( let hop = 0; hop < 2 && target !== ''; hop++ ) {

		/** @type {Response} */
		const response = privateKey
			? await signedFetch( { url: target, keyId: config.keyId, privateKey, now, accept: ACCEPT, userAgent: config.userAgent, fetch: fetchImpl } )
			: await fetchImpl( target, { headers: { Accept: ACCEPT, 'User-Agent': config.userAgent }, redirect: 'manual', signal: AbortSignal.timeout( 10000 ) } );

		if ( [ 301, 302, 303, 307, 308 ].includes( response.status ) && hop === 0 ) {
			target = cleanUrl( new URL( response.headers.get( 'Location' ) ?? '', target ).href );
			continue;
		}
		if ( !response.ok ) {

			/** @type {Error} */
			const error = new Error( `${ target } odpověděl ${ response.status }` );

			error.status = response.status;
			throw error;
		}

		/** @type {String|null} */
		const text = await limitedText( response, MAX_DOCUMENT_BYTES );

		if ( text === null ) {
			throw new Error( `${ target }: dokument je větší než ${ MAX_DOCUMENT_BYTES } bajtů` );
		}

		/** @type {*} */
		const document = JSON.parse( text );

		if ( !document || typeof document !== 'object' || Array.isArray( document ) ) {
			throw new Error( `${ target }: odpověď není objekt JSON` );
		}
		if ( originOf( idOf( document ) ) !== originOf( target ) ) { // dokument z cizí domény se za jiný vydávat nesmí (Mastodon totéž)
			throw new Error( `${ target }: ID dokumentu je z jiné domény` );
		}
		return document;
	}
	throw new Error( `${ url }: neplatná adresa nebo příliš přesměrování` );
};

/**
* Údaje cizího účtu z jeho profilu.
*
* @returns {Object|null} { id, keyId, publicKey, inbox, sharedInbox, handle, name, url, icon }; null = není to účet s klíčem
*/
export const actorFacts = function ( /** @type {Object} */ document, /** @type {String} */ keyId = '' )
{

	/** @type {String} */
	const id = cleanUrl( idOf( document ) );

	/** @type {String} */
	const inbox = cleanUrl( document?.inbox );

	/** @type {Object[]} */
	const keys = ( Array.isArray( document?.publicKey ) ? document.publicKey : [ document?.publicKey ] ).filter( ( key ) => key && typeof key === 'object' && typeof key.publicKeyPem === 'string' && key.publicKeyPem.length <= MAX_PEM_LENGTH );

	/** @type {Object|undefined} */
	const key = keys.find( ( item ) => item.id === keyId ) ?? ( keyId === '' ? keys[ 0 ] : undefined );

	if ( id === '' || inbox === '' || !key || ( key.owner !== undefined && idOf( key.owner ) !== id ) ) {
		return null;
	}

	/** @type {String} */
	const username = typeof document.preferredUsername === 'string' ? document.preferredUsername.slice( 0, 100 ) : '';

	/** @type {*} */
	const icon = Array.isArray( document.icon ) ? document.icon[ 0 ] : document.icon;

	/** @type {*} */
	const url = Array.isArray( document.url ) ? document.url[ 0 ] : document.url;

	return {
		id,
		keyId: typeof key.id === 'string' ? key.id : keyId,
		publicKey: key.publicKeyPem,
		inbox,
		sharedInbox: cleanUrl( document.endpoints?.sharedInbox ),
		handle: username !== '' ? `@${ username }@${ new URL( id ).host }` : '',
		name: typeof document.name === 'string' ? document.name.slice( 0, 200 ) : '',
		url: cleanUrl( typeof url === 'string' ? url : url?.href ?? '' ),
		icon: cleanUrl( typeof icon === 'string' ? icon : icon?.url ?? '' ),
	};
};

/**
* /api/activitypub/followers – kolekce sledujících. Seznam účtů web nevydává (soukromí sledujících), jen počet:
* { @context, id, type: OrderedCollection, totalItems }. Mastodon z něj ukazuje počet sledujících v profilu.
*
* @returns {Promise<Response>}
*/
export const handleFollowersRequest = async function ( { request, env } )
{

	/** @type {Object|null} */
	const config = configOf( env );

	if ( !config ) {
		return notConfiguredResponse();
	}
	if ( request.method !== 'GET' && request.method !== 'HEAD' ) {
		return errorResponse( 405, 'method-not-allowed', 'Kolekce sledujících se čte požadavkem GET.', { Allow: 'GET, HEAD' } );
	}

	/** @type {Number} */
	let total = 0;

	try {
		total = Number( ( await env.DB.prepare( 'SELECT COUNT(*) AS total FROM ap_followers' ).first() )?.total ?? 0 );
	} catch ( error ) {
		console.error( error );
		return errorResponse( 503, 'database', 'Databáze D1 neodpověděla (nebo ještě neproběhla migrace 0004_ddt_activitypub.sql).' );
	}
	return jsonResponse( { '@context': CONTEXT, id: config.followers, type: 'OrderedCollection', totalItems: total }, 200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' }, CONTENT_TYPE );
};
