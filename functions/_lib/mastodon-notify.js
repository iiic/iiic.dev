/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – oznámení a jejich posílání do telefonu a prohlížeče (push; popis celku
* v mastodon.js).
*
* Oznámení zapisuje schránka (mastodon-inbox.js), konec ankety mastodon-schedule.js. Nové oznámení se hned po odpovědi pošle
* všem aplikacím, které si o push řekly (POST /api/v1/push/subscription): aplikace dá webu adresu služby push svého prohlížeče
* nebo telefonu a klíče, web zprávu zašifruje tak, že ji přečte jen ona, a podepíše ji klíčem VAPID.
*
* - Klíče VAPID si web vytvoří při prvním použití. Veřejný vydává při registraci aplikace (vapid_key) a v /api/v2/instance,
*   soukromý je v ap_state zašifrovaný klíčem odvozeným z tajné proměnné ACTIVITYPUB_PRIVATE_KEY. Po výměně klíče účtu vzniknou
*   nové a odběry se smažou – aplikace se musí přihlásit znovu.
* - Aplikace v oznámení čekají svůj přístupový token (podle něj poznají účet a stáhnou si zbytek). Web si z tokenů nechává jen
*   otisky, proto je token u odběru zašifrovaný stejným klíčem jako soukromý klíč VAPID.
* - Šifrování: aes128gcm (RFC 8291), když o něj aplikace řekne (subscription[standard]) nebo když jiné nejde (Apple), jinak
*   starší návrh aesgcm, který posílá i Mastodon – mobilní aplikace zprávu dešifrují samy a umí jen ten.
* - Odběr, který služba push odmítne (4xx kromě 408 a 429), se smaže. Po odhlášení aplikace zmizí taky (odběr patří k tokenu).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-more.test.mjs.
*/

import { PRIVATE_KEY_SECRET, cleanUrl } from './activitypub.js';
import { bearerOf } from './indieauth.js';
import { ApiError, json } from './mastodon.js';
import { plainText } from './mastodon-html.js';
import { findAccounts, findPosts, ownAccount, shownSql } from './mastodon-store.js';
import { encryptPushPayload, hkdf, vapidToken } from './upload-notify.js';
import { fromBase64Url, toBase64Url } from './webauthn.js';

/** @type {Object} druhy oznámení (stejné hodnoty jako v API Mastodonu) */
export const NOTIFICATIONS = Object.freeze( {
	MENTION: 'mention',
	FAVOURITE: 'favourite',
	REBLOG: 'reblog',
	FOLLOW: 'follow',
	STATUS: 'status', // nový příspěvek účtu, u kterého je zapnutý zvonek
	POLL: 'poll', // skončila anketa – vlastní, nebo cizí, ve které účet hlasoval
	UPDATE: 'update', // autor upravil příspěvek, který účet sdílí
	QUOTE: 'quote', // [2026-12-17] někdo cituje příspěvek nebo článek webu
	QUOTED_UPDATE: 'quoted_update', // [2026-12-17] autor upravil příspěvek, který účet cituje
} );

/** @type {Function[]} titulek oznámení podle druhu – přítomný čas, ať není potřeba rod */
const TITLES = Object.freeze( {
	mention: ( name ) => `${ name } vás zmiňuje`,
	favourite: ( name ) => `${ name } má váš příspěvek v oblíbených`,
	reblog: ( name ) => `${ name } sdílí váš příspěvek`,
	follow: ( name ) => `${ name } vás začíná sledovat`,
	status: ( name ) => `${ name } má nový příspěvek`,
	poll: () => 'Anketa skončila',
	update: ( name ) => `${ name } upravuje příspěvek, který sdílíte`,
	quote: ( name ) => `${ name } cituje váš příspěvek`,
	quoted_update: ( name ) => `${ name } upravuje příspěvek, který citujete`,
} );

/** @type {String[]} od koho chce aplikace push (policy) */
const POLICIES = [ 'all', 'followed', 'follower', 'none' ];

/** @type {Number} odběrů, kterým se oznámení pošle (limit požadavků na jedno volání) */
const MAX_SUBSCRIPTIONS = 10;

/** @type {Number} s – jak dlouho služba push oznámení drží, když je telefon vypnutý (Mastodon totéž) */
const TTL_SECONDS = 48 * 3600;

/** @type {String} klíč ap_state s klíči VAPID */
const VAPID_STATE = 'push:vapid';

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení v D1

/** @returns {Object} příkaz D1: oznámení; stejné source podruhé nic neudělá, nové vrátí svoje číslo (announce()) */
export const notificationStatement = ( /** @type {Object} */ context, /** @type {String} */ type, /** @type {String} */ source, /** @type {String} */ actor, /** @type {String} */ post = '' ) => context.db.prepare(
	'INSERT OR IGNORE INTO ap_notifications ( source, type, actor, post, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5 ) RETURNING id AS notification'
).bind( source, type, actor, post, context.now );

/** @returns {String} podmínka SQL: oznámení n se má ukázat (není smazané, od zablokovaného či ztlumeného účtu ani ze ztlumeného vlákna) */
export const visibleNotificationSql = ( /** @type {Object} */ context ) => `n.dismissed = 0 AND ${ shownSql( context, 'n.actor', true ) } AND NOT EXISTS ( SELECT 1 FROM ap_posts quiet WHERE quiet.uri = n.post AND n.post != '' AND quiet.muted = 1 )`;

/** Nová oznámení z výsledků db.batch() pošle na pozadí do aplikací */
export const announce = function ( /** @type {Object} */ context, /** @type {Object[]} */ results )
{

	/** @type {Number[]} */
	const ids = results.flatMap( ( result ) => result.results ?? [] ).map( ( row ) => Number( row.notification ) ).filter( Boolean );

	if ( ids.length ) {
		context.background( push( context, ids ) );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Klíče

/** @returns {Promise<CryptoKey>} klíč k šifrování údajů v D1, odvozený ze soukromého klíče účtu */
const sealingKey = async function ( /** @type {Object} */ context )
{

	/** @type {String} */
	const secret = String( context.env[ PRIVATE_KEY_SECRET ] ?? '' ).trim();

	if ( secret === '' ) {
		throw new ApiError( 503, `Chybí tajná proměnná ${ PRIVATE_KEY_SECRET } projektu Pages.`, 'server_error' );
	}
	return crypto.subtle.importKey( 'raw', await crypto.subtle.digest( 'SHA-256', new TextEncoder().encode( `ddt-mastodon-seal\n${ secret }` ) ), 'AES-GCM', false, [ 'encrypt', 'decrypt' ] );
};

/** @returns {Promise<String>} zašifrovaný text: iv.šifra (base64url) */
const seal = async function ( /** @type {Object} */ context, /** @type {String} */ text )
{

	/** @type {Uint8Array} */
	const iv = crypto.getRandomValues( new Uint8Array( 12 ) );

	return `${ toBase64Url( iv ) }.${ toBase64Url( await crypto.subtle.encrypt( { name: 'AES-GCM', iv }, await sealingKey( context ), new TextEncoder().encode( text ) ) ) }`;
};

/** @returns {Promise<String|null>} původní text, null = zašifrovaný jiným klíčem (klíč účtu se mezitím změnil) */
const unseal = async function ( /** @type {Object} */ context, /** @type {String} */ sealed )
{
	const [ iv, data = '' ] = sealed.split( '.' );

	/** @type {CryptoKey} */
	const key = await sealingKey( context );

	try {
		return new TextDecoder().decode( await crypto.subtle.decrypt( { name: 'AES-GCM', iv: fromBase64Url( iv ) }, key, fromBase64Url( data ) ) );
	} catch {
		return null;
	}
};

/** @returns {Promise<Object>} klíče VAPID { publicKey (base64url), privateJwk (JSON) } – poprvé a po změně klíče účtu nové */
const vapidOf = async function ( /** @type {Object} */ context )
{
	const { db, now } = context;

	/** @returns {Promise<Object|null>} */
	const read = async () => JSON.parse( ( await db.prepare( 'SELECT value FROM ap_state WHERE key = ?1' ).bind( VAPID_STATE ).first() )?.value ?? 'null' );

	/** @type {Object|null} */
	let stored = await read();

	/** @type {String|null} */
	let privateJwk = stored ? await unseal( context, stored.sealed ) : null;

	if ( privateJwk === null ) {

		/** @type {CryptoKeyPair} */
		const keys = await crypto.subtle.generateKey( { name: 'ECDSA', namedCurve: 'P-256' }, true, [ 'sign', 'verify' ] );

		await db.batch( [
			...stored ? [
				db.prepare( "DELETE FROM ap_state WHERE key = ?1 AND value ->> 'publicKey' = ?2" ).bind( VAPID_STATE, stored.publicKey ),
				db.prepare( 'DELETE FROM ap_push' ), // odběry patří ke starému klíči
			] : [],
			db.prepare( 'INSERT OR IGNORE INTO ap_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( VAPID_STATE, JSON.stringify( {
				publicKey: toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) ),
				sealed: await seal( context, JSON.stringify( await crypto.subtle.exportKey( 'jwk', keys.privateKey ) ) ),
			} ), now ),
		] );
		stored = await read(); // souběžný požadavek mohl být rychlejší – platí jeho klíče
		privateJwk = await unseal( context, stored.sealed );
	}
	return { publicKey: stored.publicKey, privateJwk };
};

/** @returns {Promise<String>} veřejný klíč VAPID pro aplikace */
export const vapidPublicKey = async ( /** @type {Object} */ context ) => ( await vapidOf( context ) ).publicKey;

// -----------------------------------------------------------------------------------------------------------------------------
// Šifrování

/** @returns {Uint8Array} */
const joined = ( /** @type {Array} */ ...parts ) => Uint8Array.from( parts.flatMap( ( part ) => typeof part === 'string' ? [ ...new TextEncoder().encode( part ) ] : [ ...part ] ) );

/**
* Zašifruje zprávu starším způsobem (draft-ietf-webpush-encryption-04, kódování aesgcm).
*
* @param {String} p256dh veřejný klíč odběru (base64url, 65 bajtů P-256)
* @param {String} auth tajemství odběru (base64url)
* @param {Object} fixed pro testy: { salt, keyPair } – jinak náhodné
* @returns {Promise<Object>} { body, salt, publicKey } – salt a veřejný klíč patří do hlaviček Encryption a Crypto-Key
*/
export const encryptLegacy = async function ( /** @type {Uint8Array} */ plaintext, p256dh, auth, fixed = {} )
{

	/** @type {Uint8Array} */
	const receiver = fromBase64Url( p256dh );

	/** @type {Uint8Array} */
	const salt = fixed.salt ?? crypto.getRandomValues( new Uint8Array( 16 ) );

	/** @type {CryptoKeyPair} */
	const keyPair = fixed.keyPair ?? await crypto.subtle.generateKey( { name: 'ECDH', namedCurve: 'P-256' }, true, [ 'deriveBits' ] );

	/** @type {Uint8Array} */
	const sender = new Uint8Array( await crypto.subtle.exportKey( 'raw', keyPair.publicKey ) );

	/** @type {CryptoKey} */
	const receiverKey = await crypto.subtle.importKey( 'raw', receiver, { name: 'ECDH', namedCurve: 'P-256' }, false, [] );

	/** @type {Uint8Array} */
	const shared = new Uint8Array( await crypto.subtle.deriveBits( { name: 'ECDH', public: receiverKey }, keyPair.privateKey, 256 ) );

	/** @type {Uint8Array} */
	const inputKey = await hkdf( fromBase64Url( auth ), shared, joined( 'Content-Encoding: auth\0' ), 32 );

	/** @type {Uint8Array} oba veřejné klíče s délkou (2 bajty) */
	const keys = joined( 'P-256\0', [ 0, receiver.length ], receiver, [ 0, sender.length ], sender );

	/** @type {CryptoKey} */
	const contentKey = await crypto.subtle.importKey( 'raw', await hkdf( salt, inputKey, joined( 'Content-Encoding: aesgcm\0', keys ), 16 ), 'AES-GCM', false, [ 'encrypt' ] );

	/** @type {Uint8Array} */
	const iv = await hkdf( salt, inputKey, joined( 'Content-Encoding: nonce\0', keys ), 12 );

	return {
		body: new Uint8Array( await crypto.subtle.encrypt( { name: 'AES-GCM', iv }, contentKey, joined( [ 0, 0 ], plaintext ) ) ), // 2 bajty = délka výplně
		salt: toBase64Url( salt ),
		publicKey: toBase64Url( sender ),
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odeslání

/** @returns {String} text do délky, delší s výpustkou */
const shortened = ( /** @type {String} */ text, /** @type {Number} */ length ) => [ ...text ].length > length ? [ ...text ].slice( 0, length - 1 ).join( '' ).trimEnd() + '…' : text;

/** @returns {Promise<Response>} zpráva pro jeden odběr */
const send = async function ( /** @type {Object} */ context, /** @type {Object} */ subscription, /** @type {Object} */ message, /** @type {Object} */ vapid, /** @type {Map<String, String>} */ tokens )
{

	/** @type {String} */
	const audience = new URL( subscription.endpoint ).origin;

	if ( !tokens.has( audience ) ) {
		tokens.set( audience, await vapidToken( vapid.privateJwk, audience, context.config.origin, context.now ) );
	}

	/** @type {Uint8Array} */
	const plaintext = new TextEncoder().encode( JSON.stringify( message ) );

	/** @type {Object} */
	const headers = { 'Content-Type': 'application/octet-stream', TTL: String( TTL_SECONDS ), Urgency: 'normal' };

	/** @type {Uint8Array} */
	let body;

	if ( Number( subscription.standard ) === 1 || /(?:^|\.)push\.apple\.com$/.test( new URL( subscription.endpoint ).hostname ) ) {
		body = await encryptPushPayload( plaintext, subscription.p256dh, subscription.auth );
		Object.assign( headers, { 'Content-Encoding': 'aes128gcm', Authorization: `vapid t=${ tokens.get( audience ) }, k=${ vapid.publicKey }` } );
	} else {

		/** @type {Object} */
		const encrypted = await encryptLegacy( plaintext, subscription.p256dh, subscription.auth );

		body = encrypted.body;
		Object.assign( headers, {
			'Content-Encoding': 'aesgcm',
			Encryption: `salt=${ encrypted.salt }`,
			'Crypto-Key': `dh=${ encrypted.publicKey };p256ecdsa=${ vapid.publicKey }`,
			Authorization: `WebPush ${ tokens.get( audience ) }`,
		} );
	}
	return context.fetch( subscription.endpoint, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout( 8000 ) } );
};

/** @returns {Promise<void>} pošle oznámení (čísla z ap_notifications) do aplikací, které je chtějí */
export const push = async function ( /** @type {Object} */ context, /** @type {Number[]} */ ids )
{
	const { db, now } = context;

	/** @type {Object[][]} */
	const [ subscriptions, rows ] = ( await db.batch( [
		db.prepare( "SELECT s.* FROM ap_push s JOIN indieauth_tokens t ON t.token_hash = s.token_hash WHERE t.expires_at > ?1 AND s.policy != 'none' ORDER BY s.id DESC LIMIT ?2" ).bind( now, MAX_SUBSCRIPTIONS ),
		db.prepare(
			'SELECT n.*, EXISTS ( SELECT 1 FROM ap_followers WHERE actor = n.actor ) AS follower, EXISTS ( SELECT 1 FROM ap_following WHERE actor = n.actor ) AS followed '
			+ `FROM ap_notifications n WHERE n.id IN ( SELECT value FROM json_each( ?1 ) ) AND ${ visibleNotificationSql( context ) }`
		).bind( JSON.stringify( ids ) ),
	] ) ).map( ( result ) => result.results );

	if ( !subscriptions.length || !rows.length ) {
		return;
	}

	/** @type {Map<String, Object>} */
	const accounts = await findAccounts( context, rows.map( ( row ) => row.actor ) );

	/** @type {Map<String, Object>} */
	const posts = await findPosts( context, rows.map( ( row ) => row.post ) );

	/** @type {Object} */
	const vapid = await vapidOf( context );

	/** @type {Map<String, String>} tokeny VAPID podle služby push */
	const tokens = new Map();

	/** @type {Number} */
	let budget = MAX_SUBSCRIPTIONS;

	for ( const row of rows ) {

		/** @type {Object|undefined} */
		const account = row.actor === context.config.actorId ? await ownAccount( context ) : accounts.get( row.actor );

		/** @type {Object|undefined} */
		const data = posts.get( row.post )?.data;

		if ( !account ) {
			continue;
		}
		for ( const subscription of subscriptions ) {
			if ( !subscription.alerts.split( ' ' ).includes( row.type ) || ( subscription.policy === 'followed' && !Number( row.followed ) ) || ( subscription.policy === 'follower' && !Number( row.follower ) ) || --budget < 0 ) {
				continue;
			}
			try {

				/** @type {String|null} */
				const accessToken = await unseal( context, subscription.token );

				/** @type {Response|null} */
				const response = accessToken === null ? null : await send( context, subscription, {
					access_token: accessToken,
					preferred_locale: 'cs',
					notification_id: Number( row.id ),
					notification_type: row.type,
					icon: account.profile.avatar || ( await ownAccount( context ) ).profile.avatar,
					title: shortened( ( TITLES[ row.type ] ?? TITLES.mention )( account.profile.name || account.username ), 120 ),
					body: shortened( data ? data.summary || plainText( data.content ) : plainText( account.profile.note ), 140 ),
				}, vapid, tokens );

				await response?.body?.cancel().catch( () => {} );
				if ( response === null || ( response.status >= 400 && response.status < 500 && ![ 408, 429 ].includes( response.status ) ) ) {
					console.warn( `Push: odběr ${ subscription.id } už neplatí (${ response?.status ?? 'jiný klíč účtu' }) – smazaný.` );
					await db.prepare( 'DELETE FROM ap_push WHERE id = ?1' ).bind( subscription.id ).run();
				} else if ( !response.ok ) {
					throw new Error( `služba push odpověděla ${ response.status }` );
				} else if ( Number( subscription.failures ) > 0 ) {
					await db.prepare( "UPDATE ap_push SET failures = 0, last_error = '' WHERE id = ?1" ).bind( subscription.id ).run();
				}
			} catch ( error ) {
				console.warn( `Push (${ new URL( subscription.endpoint ).host }): ${ error?.message ?? error }` );
				await db.prepare( 'UPDATE ap_push SET failures = failures + 1, last_error = ?2 WHERE id = ?1' ).bind( subscription.id, String( error?.message ?? error ).slice( 0, 300 ) ).run();
			}
		}
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/v1/push/subscription

/** @returns {Promise<Response>} WebPushSubscription přihlášené aplikace – vyhodí 404, když žádný odběr nemá */
const subscriptionResponse = async function ( /** @type {Object} */ { context, token } )
{

	/** @type {Object|null} */
	const row = await context.db.prepare( 'SELECT * FROM ap_push WHERE token_hash = ?1' ).bind( token.tokenHash ).first();

	if ( !row ) {
		throw new ApiError( 404, 'Record not found' );
	}

	/** @type {String[]} */
	const alerts = row.alerts.split( ' ' );

	return json( {
		id: Number( row.id ),
		endpoint: row.endpoint,
		standard: Number( row.standard ) === 1,
		policy: row.policy,
		alerts: Object.fromEntries( [ ...Object.values( NOTIFICATIONS ), 'follow_request' ].map( ( type ) => [ type, alerts.includes( type ) ] ) ),
		server_key: await vapidPublicKey( context ),
	} );
};

/** @returns {String} zapnuté druhy oznámení z parametrů data[alerts][…] (aplikace posílá všechny najednou) */
const alertsOf = ( /** @type {Parameters} */ parameters ) => Object.values( NOTIFICATIONS ).filter( ( type ) => parameters.flag( `data[alerts][${ type }]` ) ).join( ' ' );

/** @returns {String} */
const policyOf = function ( /** @type {Parameters} */ parameters )
{

	/** @type {String} Mastodon bere data[policy], dokumentace i policy */
	const policy = parameters.get( 'data[policy]' ) || parameters.get( 'policy' );

	return POLICIES.includes( policy ) ? policy : 'all';
};

/** @returns {Promise<Response>} GET, POST, PUT a DELETE v1/push/subscription */
export const handlePushSubscription = async function ( /** @type {Object} */ state )
{
	const { context, request, parameters, token } = state;
	const { db, now } = context;

	if ( request.method === 'DELETE' ) {
		await db.prepare( 'DELETE FROM ap_push WHERE token_hash = ?1' ).bind( token.tokenHash ).run();
		return json( {} );
	}
	if ( request.method === 'PUT' ) {
		await db.prepare( 'UPDATE ap_push SET alerts = ?2, policy = ?3 WHERE token_hash = ?1' ).bind( token.tokenHash, alertsOf( parameters ), policyOf( parameters ) ).run();
	}
	if ( request.method === 'POST' ) {

		/** @type {String} */
		const endpoint = cleanUrl( parameters.get( 'subscription[endpoint]' ) );

		/** @returns {String} klíč v base64url bez výplně */
		const key = ( /** @type {String} */ name ) => parameters.get( `subscription[keys][${ name }]` ).replaceAll( '+', '-' ).replaceAll( '/', '_' ).replace( /=+$/, '' );

		if ( endpoint === '' || !/^B[A-Za-z0-9_-]{86}$/.test( key( 'p256dh' ) ) || !/^[A-Za-z0-9_-]{22}$/.test( key( 'auth' ) ) ) {
			throw new ApiError( 422, 'Odběr oznámení nemá platnou adresu nebo klíče.' );
		}
		await vapidOf( context ); // po změně klíče účtu by jinak nový odběr smazalo až první oznámení
		await db.batch( [
			db.prepare( 'DELETE FROM ap_push WHERE token_hash = ?1 OR endpoint = ?2' ).bind( token.tokenHash, endpoint ),
			db.prepare( 'INSERT INTO ap_push ( token_hash, endpoint, p256dh, auth, standard, alerts, policy, token, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 )' )
				.bind( token.tokenHash, endpoint, key( 'p256dh' ), key( 'auth' ), parameters.flag( 'subscription[standard]' ) ? 1 : 0, alertsOf( parameters ), policyOf( parameters ), await seal( context, bearerOf( request ) ?? '' ), now ),
		] );
	}
	return subscriptionResponse( state );
};
