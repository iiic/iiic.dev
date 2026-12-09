/**
* [2026-12-08] Nastavení oznámení o přijatých souborech z administrace WordPressu – /api/upload-notify (trasa
* functions/api/upload-notify.js). Šablona domdocument-template: volby „Oznámit vlastníkovi webu nový soubor“
* a „Oznámení e-mailem: …“ v sekci „Statický web – přijímání souborů (Cloudflare R2)“, PHP \FUNCTIONS\FILE_UPLOAD_NOTIFY,
* modul js/modules/admin-upload-notify.mjs. Oznámení samotná posílá functions/_lib/upload-notify.js.
*
* Proč přes API a ne exportem do wrangler.toml: e-mail příjemce, adresa webhooku (je to přístupový údaj) a odběry
* notifikací do repozitáře statického webu nepatří. WordPress (PHP) během požadavku nic nestahuje, nastavení proto posílá
* prohlížeč administrátora s krátkodobým tokenem podepsaným WordPressem (stejný klíč a tvar jako /api/dashboard, jen scope
* TOKEN_SCOPE). Volá se na <projekt>.pages.dev jako ostatní API administrace (ADMIN_API_PATHS ve functions/_lib/zone-settings.js).
*
*   GET                          → stav: nastavení v D1, jestli je tajná proměnná s tokenem pro e-mail, veřejný klíč VAPID
*                                   (vytvoří ho, když ještě není), prohlížeče s notifikacemi, poslední oznámení, fronta
*   PUT  { method, email, sender, siteName, siteUrl, filesUrl, iconUrl, webhookUrl? }
*                                → uloží nastavení (webhookUrl jen když je v těle: '' = smazat); ID účtu Cloudflare
*                                   z tokenu WordPressu → stav
*   POST { action: 'subscribe', subscription: { endpoint, keys: { p256dh, auth } }, label } → přidá prohlížeč → stav
*   POST { action: 'unsubscribe', id }                    → odebere prohlížeč → stav
*   POST { action: 'test', subscription? }                → pošle zkušební oznámení uloženým způsobem (s ID prohlížeče
*                                   vždy notifikaci jen do něj) → { test, status }
*
* Odpověď JSON s CORS pro všechny (bez cookies – bez platného tokenu nic nevydá ani nezmění). Chyba: { error, message }.
* Adresa webhooku se nevrací celá (webhookHint()), soukromý klíč VAPID vůbec.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/upload-notify.test.mjs. Popis: functions/README.md,
* „Oznámení o nových souborech“.
*/

import {
	ERRORS as DASHBOARD_ERRORS,
	HttpError,
	isoTime,
	json,
	verifySignedToken,
	wordpressClaims,
} from './dashboard.js';
import { fromBase64Url } from './webauthn.js';
import {
	EMAIL_PATTERN,
	EMAIL_TOKEN_VARIABLE,
	MAX_SUBSCRIPTIONS,
	METHODS,
	buildMessage,
	deliver,
	errorText,
	forgetSettings,
	hasDatabase,
	parseWebhookUrl,
	readSettings,
	readSubscriptions,
	subscriptionIdOf,
	vapidKeys,
	webhookHint,
} from './upload-notify.js';

/** @type {String} \VARS\FILE_UPLOAD_NOTIFY::TOKEN_SCOPE */
export const TOKEN_SCOPE = 'ddt-upload-notify';

/** @type {Number} tvar odpovědi – modul ve WordPressu (admin-upload-notify.mjs) jiný odmítne */
export const RESPONSE_VERSION = 1;

/** @type {Number} bajtů – největší tělo požadavku */
export const MAX_BODY_BYTES = 16384;

/** @type {Object<String, String>} kódy chyb – texty má modul ve WordPressu */
export const ERRORS = Object.freeze( {
	...DASHBOARD_ERRORS,
	INVALID_REQUEST: 'invalid-request', // 400 – neplatné tělo nebo hodnota (message říká která)
	TOO_MANY_SUBSCRIPTIONS: 'too-many-subscriptions', // 409 – víc než MAX_SUBSCRIPTIONS prohlížečů
} );

/** @type {Object<String, String>} */
const CORS_PREFLIGHT = Object.freeze( {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, PUT, POST',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type',
	'Access-Control-Max-Age': '600',
} );

/** @type {Number} znaků textových hodnot (název webu, popis prohlížeče) */
const TEXT_LIMIT = 200;

/** @type {Number} znaků adres */
const URL_LIMIT = 2000;

/** @returns {Number} */
const nowSeconds = () => Math.floor( Date.now() / 1000 );

/** @returns {HttpError} 400 s popisem hodnoty */
const invalid = ( /** @type {String} */ message ) => new HttpError( 400, ERRORS.INVALID_REQUEST, message );

/** @returns {String} jednořádkový text bez řídicích znaků, nejvýš TEXT_LIMIT znaků */
const plainText = function ( /** @type {*} */ value, /** @type {String} */ name )
{
	if ( typeof value !== 'string' ) {
		throw invalid( `Hodnota ${ name } musí být text.` );
	}

	/** @type {String} */
	const text = value.replace( /[\p{Cc}\p{Cf}]+/gu, ' ' ).replace( /\s+/gu, ' ' ).trim();

	return [ ...text ].length > TEXT_LIMIT ? [ ...text ].slice( 0, TEXT_LIMIT ).join( '' ) : text;
};

/** @returns {String} '' nebo adresa http(s):// (https: true = jen https://) */
const urlValue = function ( /** @type {*} */ value, /** @type {String} */ name, /** @type {Boolean} */ httpsOnly = false )
{
	if ( value === '' || value === undefined || value === null ) {
		return '';
	}
	try {

		/** @type {URL} */
		const url = new URL( String( value ) );

		if ( ( url.protocol === 'https:' || ( !httpsOnly && url.protocol === 'http:' ) ) && url.username === '' && url.password === '' && url.href.length <= URL_LIMIT ) {
			return url.href;
		}
	} catch {
		// níže
	}
	throw invalid( `${ name } musí být adresa ${ httpsOnly ? 'https://' : 'http(s)://' } (nejvýš ${ URL_LIMIT } znaků).` );
};

/** @returns {String} '' nebo e-mail */
const emailValue = function ( /** @type {*} */ value, /** @type {String} */ name )
{

	/** @type {String} */
	const email = typeof value === 'string' ? value.trim() : '';

	if ( email !== '' && !EMAIL_PATTERN.test( email ) ) {
		throw invalid( `${ name } není platná e-mailová adresa.` );
	}
	return email;
};

/** @returns {Promise<Object>} tělo požadavku jako objekt JSON */
const bodyOf = async function ( /** @type {Request} */ request )
{

	/** @type {Number} */
	const length = Number( request.headers.get( 'Content-Length' ) ?? '0' );

	if ( length > MAX_BODY_BYTES ) {
		throw invalid( `Tělo požadavku je větší než ${ MAX_BODY_BYTES } bajtů.` );
	}

	/** @type {String} */
	const text = await request.text();

	if ( new TextEncoder().encode( text ).length > MAX_BODY_BYTES ) {
		throw invalid( `Tělo požadavku je větší než ${ MAX_BODY_BYTES } bajtů.` );
	}

	/** @type {*} */
	let data;

	try {
		data = JSON.parse( text );
	} catch {
		throw invalid( 'Tělo požadavku není JSON.' );
	}
	if ( !data || typeof data !== 'object' || Array.isArray( data ) ) {
		throw invalid( 'Tělo požadavku musí být objekt JSON.' );
	}
	return data;
};

/** @returns {Promise<*>} výsledek, chybějící tabulky (migrace 0003) = NOT_MIGRATED, jiná chyba D1 = DATABASE */
const withDatabase = async function ( /** @type {Function} */ callback )
{
	try {
		return await callback();
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			throw error;
		}
		console.error( error );
		if ( /no such table/i.test( String( error?.message ?? error ) ) ) {
			throw new HttpError( 503, ERRORS.NOT_MIGRATED, 'Tabulky oznámení v D1 chybí – migrace 0003_ddt_upload_notify.sql ještě neproběhla (spustí ji workflow při nasazení).' );
		}
		throw new HttpError( 503, ERRORS.DATABASE, 'Databáze D1 neodpověděla: ' + errorText( error?.message ?? error ) );
	}
};

/**
* Stav pro WordPress.
*
* @returns {Promise<Object>}
*/
export const buildStatus = async function ( /** @type {Object} */ env, /** @type {Number} */ time = nowSeconds() )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Object} */
	const settings = await readSettings( db );

	/** @type {Object} */
	const keys = await vapidKeys( db, settings );

	/** @type {Object[]} */
	const subscriptions = await readSubscriptions( db );

	/** @type {Object|null} */
	const queue = await db.prepare( 'SELECT SUM( CASE WHEN finished_at IS NOT NULL THEN 1 ELSE 0 END ) AS waiting, SUM( CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END ) AS uploading, MIN( finished_at ) AS oldest FROM upload_notify_queue' ).first();

	/** @type {Object|null} */
	const webhook = settings.webhookUrl === '' ? null : parseWebhookUrl( settings.webhookUrl );

	/** @type {Function} */
	const hostOf = ( /** @type {String} */ endpoint ) => {
		try {
			return new URL( endpoint ).host;
		} catch {
			return '';
		}
	};

	return {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		settings: {
			method: settings.method,
			email: settings.email,
			sender: settings.sender,
			webhook: webhook ? { hint: webhookHint( settings.webhookUrl ), format: webhook.format } : null,
			siteName: settings.siteName,
			siteUrl: settings.siteUrl,
			filesUrl: settings.filesUrl,
			iconUrl: settings.iconUrl,
			account: settings.account,
			updatedAt: settings.updatedAt || null,
			updatedBy: settings.updatedBy,
		},
		emailToken: { variable: EMAIL_TOKEN_VARIABLE, present: typeof env[ EMAIL_TOKEN_VARIABLE ] === 'string' && env[ EMAIL_TOKEN_VARIABLE ].trim() !== '' },
		push: {
			publicKey: keys.publicKey,
			limit: MAX_SUBSCRIPTIONS,
			subscriptions: subscriptions.map( ( item ) => ( {
				id: String( item.id ),
				label: String( item.label ?? '' ),
				host: hostOf( String( item.endpoint ?? '' ) ),
				createdAt: Number( item.created_at ) || null,
				lastSuccessAt: Number( item.last_success_at ) || null,
				lastError: String( item.last_error ?? '' ),
				lastErrorAt: Number( item.last_error_at ) || null,
			} ) ),
		},
		state: {
			lastAttemptAt: settings.state.lastAttemptAt || null,
			lastSentAt: settings.state.lastSentAt || null,
			lastMethod: settings.state.lastMethod,
			lastError: settings.state.lastError,
			sentCount: settings.state.sentCount,
			failedCount: settings.state.failedCount,
			waiting: Number( queue?.waiting ) || 0, // uložené soubory, o kterých oznámení ještě neodešlo
			uploading: Number( queue?.uploading ) || 0,
			oldestWaitingAt: Number( queue?.oldest ) || null,
		},
	};
};

/** PUT – uloží nastavení z WordPressu */
const saveSettings = async function ( /** @type {Object} */ env, /** @type {Object} */ data, /** @type {Object} */ claims, /** @type {Number} */ time )
{

	/** @type {String} */
	const method = typeof data.method === 'string' ? data.method : '';

	if ( !Object.values( METHODS ).includes( method ) ) {
		throw invalid( `Neznámý způsob oznámení „${ errorText( method ) }“.` );
	}

	/** @type {String} */
	const email = emailValue( data.email ?? '', 'E-mail příjemce' );

	/** @type {String} */
	const sender = emailValue( data.sender ?? '', 'E-mail odesílatele' );

	if ( method === METHODS.EMAIL && ( email === '' || sender === '' ) ) {
		throw invalid( 'Oznámení e-mailem potřebuje e-mail příjemce i odesílatele.' );
	}

	/** @type {Array} */
	const values = [
		method,
		email,
		sender,
		claims.account,
		plainText( data.siteName ?? '', 'siteName' ),
		urlValue( data.siteUrl, 'Adresa webu' ),
		urlValue( data.filesUrl, 'Adresa souborů', true ),
		urlValue( data.iconUrl, 'Adresa ikonky' ),
		time,
		errorText( `${ claims.issuer } #${ claims.subject }` ),
	];

	/** @type {String} */
	let webhookSql = '';

	if ( Object.hasOwn( data, 'webhookUrl' ) ) {

		/** @type {String} */
		const webhookUrl = typeof data.webhookUrl === 'string' ? data.webhookUrl.trim() : '';

		if ( webhookUrl !== '' && !parseWebhookUrl( webhookUrl ) ) {
			throw invalid( 'Adresa webhooku musí být https:// bez jména a hesla (Telegram s parametrem chat_id, ntfy.sh s názvem tématu).' );
		}
		values.push( webhookUrl === '' ? '' : parseWebhookUrl( webhookUrl ).url.href );
		webhookSql = ', webhook_url = ?11';
	}

	/** @type {Object} */
	const db = env.DB;

	await db.batch( [
		db.prepare( `UPDATE upload_notify SET method = ?1, email = ?2, sender = ?3, account = ?4, site_name = ?5, site_url = ?6, files_url = ?7, icon_url = ?8,
			updated_at = ?9, updated_by = ?10${ webhookSql } WHERE id = 1` ).bind( ...values ),
		// vypnutá oznámení: fronta už nikomu nepatří (s jiným způsobem čekající soubory odejdou novým způsobem)
		db.prepare( `DELETE FROM upload_notify_queue WHERE ?1 = '${ METHODS.NONE }'` ).bind( method ),
	] );
	forgetSettings( db );
};

/** POST subscribe – prohlížeč s notifikacemi */
const subscribe = async function ( /** @type {Object} */ env, /** @type {Object} */ data, /** @type {Number} */ time )
{

	/** @type {Object} */
	const subscription = data.subscription && typeof data.subscription === 'object' ? data.subscription : {};

	/** @type {String} */
	const endpoint = urlValue( subscription.endpoint, 'Adresa odběru', true );

	/** @type {String} */
	const p256dh = typeof subscription.keys?.p256dh === 'string' ? subscription.keys.p256dh : '';

	/** @type {String} */
	const auth = typeof subscription.keys?.auth === 'string' ? subscription.keys.auth : '';

	/** @type {Function} */
	const length = ( /** @type {String} */ value ) => {
		try {
			return fromBase64Url( value ).length;
		} catch {
			return -1;
		}
	};

	if ( endpoint === '' || length( p256dh ) !== 65 || fromBase64Url( p256dh )[ 0 ] !== 4 || length( auth ) !== 16 ) {
		throw invalid( 'Odběr notifikací musí mít adresu https:// a klíče p256dh (65 bajtů) a auth (16 bajtů) v base64url.' );
	}

	/** @type {String} */
	const id = await subscriptionIdOf( endpoint );

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const others = Number( await db.prepare( 'SELECT COUNT(*) AS count FROM upload_notify_subscriptions WHERE id <> ?1' ).bind( id ).first( 'count' ) ) || 0;

	if ( others >= MAX_SUBSCRIPTIONS ) {
		throw new HttpError( 409, ERRORS.TOO_MANY_SUBSCRIPTIONS, `Notifikace smí mít nejvýš ${ MAX_SUBSCRIPTIONS } prohlížečů – nejdřív nějaký odeberte.` );
	}
	await db.prepare( `INSERT INTO upload_notify_subscriptions ( id, endpoint, p256dh, auth, label, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6 )
		ON CONFLICT ( id ) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, last_error = '', last_error_at = 0` )
		.bind( id, endpoint, p256dh, auth, plainText( data.label ?? '', 'label' ), time ).run();
};

/**
* Pages Function pro /api/upload-notify (functions/api/upload-notify.js).
*
* @param {Object} options pro testy: now() → s, fetch
* @returns {Promise<Response>}
*/
export const handleNotifyRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const env = context.env ?? {};

	try {
		if ( request.method === 'OPTIONS' ) { // předběžný dotaz CORS (hlavičky Authorization a Content-Type)
			return new Response( null, { status: 204, headers: CORS_PREFLIGHT } );
		}
		if ( ![ 'GET', 'PUT', 'POST' ].includes( request.method ) ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, PUT, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = options.now?.() ?? nowSeconds();

		/** @type {Object} */
		const claims = wordpressClaims( await verifySignedToken( match[ 1 ], env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, TOKEN_SCOPE ) );

		if ( !hasDatabase( env ) || typeof env.DB.batch !== 'function' ) {
			throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml).' );
		}
		if ( request.method === 'GET' ) {
			return json( await withDatabase( () => buildStatus( env, time ) ) );
		}

		/** @type {Object} */
		const data = await bodyOf( request );

		if ( request.method === 'PUT' ) {
			await withDatabase( () => saveSettings( env, data, claims, time ) );
			return json( await withDatabase( () => buildStatus( env, time ) ) );
		}
		switch ( data.action ) {
			case 'subscribe':
				await withDatabase( () => subscribe( env, data, time ) );
				return json( await withDatabase( () => buildStatus( env, time ) ) );
			case 'unsubscribe':
				if ( typeof data.id !== 'string' || !/^[0-9a-f]{32}$/.test( data.id ) ) {
					throw invalid( 'Chybí ID prohlížeče (id).' );
				}
				await withDatabase( () => env.DB.prepare( 'DELETE FROM upload_notify_subscriptions WHERE id = ?1' ).bind( data.id ).run() );
				return json( await withDatabase( () => buildStatus( env, time ) ) );
			case 'test': {

				/** @type {String|null} */
				const subscription = typeof data.subscription === 'string' && /^[0-9a-f]{32}$/.test( data.subscription ) ? data.subscription : null;

				/** @type {Object} */
				const stored = await withDatabase( () => readSettings( env.DB ) );

				/** @type {Object} zkouška jednoho prohlížeče je vždy notifikace, ať je uložený jakýkoli způsob */
				const settings = subscription ? { ...stored, method: METHODS.PUSH } : stored;

				/** @type {Object} */
				const result = await withDatabase( () => deliver( env, settings, buildMessage( settings, { test: true, count: 0, bytes: 0, files: [] } ), { fetch: options.fetch, time, subscription } ) );

				return json( { version: RESPONSE_VERSION, test: result, status: await withDatabase( () => buildStatus( env, time ) ) } );
			}
			default:
				throw invalid( 'Neznámá akce (subscribe, unsubscribe, test).' );
		}
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
