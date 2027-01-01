/**
* [2026-12-08] Oznámení vlastníkovi webu o přijatých souborech (šablona domdocument-template, volba „Oznámit vlastníkovi
* webu nový soubor“ v sekci „Statický web – přijímání souborů (Cloudflare R2)“, \FUNCTIONS\FILE_UPLOAD_NOTIFY). Když
* /api/upload (functions/_lib/upload.js) uloží soubor do R2, pošle se oznámení jedním ze způsobů METHODS:
*
*   email    e-mail přes REST API Cloudflare Email Sending (POST /accounts/{účet}/email/sending/send). Pages Functions
*            vazbu send_email nemají, proto REST s tajnou proměnnou EMAIL_TOKEN_VARIABLE (API token s oprávněním Account →
*            Email Sending → Edit). Příjemce musí být ověřená cílová adresa účtu (Email Routing → Destination addresses)
*            – na tarifu Workers Free jinam poslat nejde, na ověřené adresy je odesílání zdarma na každém tarifu.
*            Odesílatel musí být na doméně zapnuté v Email Sending (Onboard Domain).
*   push     notifikace prohlížeče (Web Push, RFC 8030 + RFC 8291 + VAPID RFC 8292) do prohlížečů, ve kterých ji vlastník
*            povolil v administraci WordPressu (odběry v tabulce upload_notify_subscriptions). Přijde, i když žádná
*            stránka není otevřená (stačí běžící prohlížeč). Klíče VAPID si funkce vytvoří sama (vapidKeys()).
*   webhook  POST na adresu webhooku; tvar těla podle služby (webhookFormatOf()): Discord, Slack, Google Chat, Telegram,
*            ntfy.sh, jinak obecný JSON (Home Assistant, n8n, Make, Mattermost…).
*
* Nastavení (způsob, příjemce, webhook, odběry) je v D1 (migrace 0003_ddt_upload_notify.sql), posílá ho WordPress přes
* /api/upload-notify (functions/_lib/upload-notify-admin.js) – do wrangler.toml ani do repozitáře statického webu nejde.
*
* Jedno oznámení za dávku: každý přijatý soubor se zapíše do fronty (upload_notify_queue) a po DEBOUNCE_SECONDS
* (context.waitUntil – odpověď návštěvníkovi to nezdrží) se zkusí odeslat. Odešle jen ten požadavek, po jehož souboru už
* žádný další nepřišel a žádný se nenahrává – soubory puštěné najednou tak dají jedno oznámení. Při nepřetržitém
* nahrávání se oznámení pošle nejpozději po MAX_WAIT_SECONDS od nejstaršího čekajícího souboru (zahlcení oznámení nezastaví).
* Odesílá vždy jen jeden požadavek (zámek flushing_until). Nepovedené oznámení se zkusí znovu s dalším souborem, nejdéle
* KEEP_SECONDS. Chyby se zapíšou do upload_notify (WordPress je ukáže) a do logu funkce – nahrávání nikdy nezastaví.
*
* Názvy souborů jsou od návštěvníků: v e-mailu jsou escapované jako HTML, v Discordu a Slacku bez formátování a zmínek.
*
* [2026-12-31] Se zapnutou volbou „Veřejné odkazy na přijaté soubory“ je u každého souboru i jeho tajná adresa (functions/
* _lib/upload-links.js) – v e-mailu, ve zprávě i v JSON webhooku (files[].url). Klik na notifikaci jediného souboru otevře
* rovnou soubor, u víc souborů nástroj Přijaté soubory ve WordPressu (sloupec links_url – jeho adresu sem zapíše první
* otevření nástroje, functions/_lib/upload-links-admin.js). Do služeb s omezenou délkou zprávy se místo useknuté adresy
* vypíše méně souborů (fitMessage()).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/upload-notify.test.mjs. Popis: functions/README.md,
* „Oznámení o nových souborech“.
*/

import { fromBase64Url, toBase64Url } from './webauthn.js';
// [2026-12-31] tajné odkazy na přijaté soubory
import { readLinks } from './upload-links.js';

/** @type {Object<String, String>} způsob oznámení (\POSSIBILITIES\FILE_UPLOAD_NOTIFY) */
export const METHODS = Object.freeze( {
	NONE: 'none',
	EMAIL: 'email',
	PUSH: 'push',
	WEBHOOK: 'webhook',
} );

/** @type {String} tajná proměnná s API tokenem Cloudflare pro Email Sending (\VARS\FILE_UPLOAD_NOTIFY::EMAIL_TOKEN_VARIABLE) */
export const EMAIL_TOKEN_VARIABLE = 'EMAIL_SENDING_API_TOKEN';

/** @type {String} REST API Cloudflare Email Sending ({account} = ID účtu) */
export const EMAIL_API = 'https://api.cloudflare.com/client/v4/accounts/{account}/email/sending/send';

/** @type {Number} s – ticho po posledním souboru, než odejde oznámení za celou dávku */
export const DEBOUNCE_SECONDS = 8;

/** @type {Number} s – nejdéle čeká soubor na oznámení, i když se pořád nahrávají další */
export const MAX_WAIT_SECONDS = 120;

/** @type {Number} s – rozpracované nahrávání starší než tohle spadlo (100 MB při 1 Mbit/s trvá ~14 min) */
export const STALE_UPLOAD_SECONDS = 1800;

/** @type {Number} s – zámek odesílání (požadavek, který spadl, ho neuvolní) */
export const LOCK_SECONDS = 60;

/** @type {Number} s – soubory z nepovedených oznámení se zkouší poslat znovu nejdéle takhle dlouho */
export const KEEP_SECONDS = 86400;

/** @type {Number} s – jak dlouho si funkce pamatuje nastavení (aby nahrávání s vypnutým oznámením nečetlo D1) */
export const SETTINGS_CACHE_SECONDS = 30;

/** @type {Number} nejvíc prohlížečů s notifikacemi */
export const MAX_SUBSCRIPTIONS = 20;

/** @type {Number} souborů vypsaných jménem v jednom oznámení (ostatní jen počtem) */
export const LISTED_FILES = 10;

/** @type {Number} ms – nejdelší čekání na službu, které se oznámení posílá */
export const SEND_TIMEOUT_MS = 10000;

/** @type {Number} s – jak dlouho služba push notifikaci drží, když je prohlížeč vypnutý (hlavička TTL) */
export const PUSH_TTL_SECONDS = 86400;

/** @type {String} hlavička Topic: nedoručená notifikace se nahradí novější (jen znaky base64url, nejvýš 32) */
export const PUSH_TOPIC = 'ddt-upload';

/** @type {String} tag notifikace v prohlížeči (novější nahradí starší) – stejný má js/upload-notify-sw.js */
export const PUSH_TAG = 'ddt-upload';

/** @type {Number} bajtů – velikost záznamu aes128gcm (celá zpráva je jeden záznam) */
export const PUSH_RECORD_SIZE = 4096;

/** @type {Number} bajtů – nejvíc textu notifikace (JSON); služby push musí přijmout aspoň 4096 bajtů těla */
export const PUSH_MAX_PAYLOAD = 3000;

/** @type {Number} s – platnost tokenu VAPID (nejvýš 24 h) */
export const VAPID_EXPIRATION_SECONDS = 12 * 3600;

/** @type {Object<String, String>} tvar těla webhooku podle služby */
export const WEBHOOK_FORMATS = Object.freeze( {
	DISCORD: 'discord',
	SLACK: 'slack',
	GOOGLE_CHAT: 'google-chat',
	TELEGRAM: 'telegram',
	NTFY: 'ntfy',
	JSON: 'json',
} );

/** @type {String} událost v obecném JSON webhooku */
export const WEBHOOK_EVENT = 'ddt.upload.files';

/** @type {Number} znaků zprávy v Discordu (víc služba odmítne) */
const DISCORD_LIMIT = 2000;

/** @type {Number} znaků zprávy v Telegramu */
const TELEGRAM_LIMIT = 4096;

/** @type {Number} [2026-12-31] bajtů zprávy v ntfy (delší by přišla jako příloha, nebo by ji služba odmítla) */
const NTFY_LIMIT = 4096;

/** @type {Number} znaků chyby uložené v D1 */
const ERROR_LENGTH = 300;

/** @type {RegExp} e-mailová adresa (bez komentářů a uvozovek – stačí pro adresu vlastníka a odesílatele) */
export const EMAIL_PATTERN = /^(?=.{3,254}$)[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/** @type {Object<String, String>} chyby oznámení (texty v administraci WordPressu podle kódu) */
export const NOTIFY_ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'notify-not-configured', // chybí příjemce, odesílatel, účet, webhook nebo odběry
	EMAIL_TOKEN_MISSING: 'email-token-missing', // chybí EMAIL_TOKEN_VARIABLE
	EMAIL_API: 'email-api', // API Email Sending odpovědělo chybou (code = číslo chyby Cloudflare)
	WEBHOOK: 'webhook', // webhook odpověděl chybou
	PUSH: 'push', // žádný prohlížeč notifikaci nepřijal
	NETWORK: 'network', // služba neodpověděla
} );

/**
* @type {Object<Number, String>} chyby REST API Email Sending (developers.cloudflare.com/email-service/api/send-emails/rest-api/,
* ověřeno 8. 12. 2026) → co s tím
*/
export const EMAIL_API_HINTS = Object.freeze( {
	10101: 'Token v EMAIL_SENDING_API_TOKEN je neplatný nebo zrušený.',
	10102: 'Token v EMAIL_SENDING_API_TOKEN nemá oprávnění Account → Email Sending → Edit.',
	10103: 'EMAIL_SENDING_API_TOKEN není API token (Create Token), ale jiný druh klíče.',
	10105: 'Účet nemá Email Sending (Compute → Email Service → Email Sending).',
	10203: 'Odesílání e-mailů je pro doménu nebo účet vypnuté.',
	10204: 'Doména odesílatele není zapnutá v Email Sending (Onboard Domain).',
	10205: 'Příjemce nebo odesílatel je na seznamu potlačených adres (suppression list).',
	10206: 'Nastavení domény v Email Sending ještě probíhá – zkuste to později.',
	10207: 'Email Sending je na účtu pozastavené.',
	10208: 'Příjemce není ověřená cílová adresa účtu (Email Routing → Destination addresses) – na tarifu Workers Free jinam poslat nejde.',
	10004: 'Cloudflare omezil počet e-mailů – zkuste to později.',
	10001: 'Cloudflare odmítl tvar e-mailu.',
} );

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {WeakMap<Object, Object>} vazba DB → { expires, settings } (SETTINGS_CACHE_SECONDS) */
const settingsCache = new WeakMap();

/** @returns {Number} */
const nowSeconds = () => Math.floor( Date.now() / 1000 );

/** @returns {Promise<void>} */
const wait = ( /** @type {Number} */ milliseconds ) => new Promise( ( resolve ) => setTimeout( resolve, milliseconds ) );

/** @returns {Boolean} vazba D1 je k dispozici */
export const hasDatabase = ( /** @type {Object} */ env ) => Boolean( env?.DB ) && typeof env.DB.prepare === 'function';

/** @returns {String} text zkrácený na délku (znaky, ne bajty) */
const truncate = function ( /** @type {String} */ text, /** @type {Number} */ length )
{

	/** @type {String[]} */
	const characters = [ ...text ];

	return characters.length > length ? characters.slice( 0, length - 1 ).join( '' ) + '…' : text;
};

/** @returns {String} první řádek chyby, zkrácený (do D1 a odpovědi) */
export const errorText = function ( /** @type {*} */ value )
{
	return truncate( String( value ?? '' ).split( /\r?\n/, 1 )[ 0 ].trim(), ERROR_LENGTH );
};

/** @returns {Error} chyba s kódem z NOTIFY_ERRORS */
const notifyError = function ( /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ details = {} )
{

	/** @type {Error} */
	const error = new Error( message );

	error.code = code;
	error.details = details;
	return error;
};

/** @returns {Uint8Array} spojené bajty */
const concat = function ( /** @type {...Uint8Array} */ ...parts )
{

	/** @type {Uint8Array} */
	const result = new Uint8Array( parts.reduce( ( sum, part ) => sum + part.length, 0 ) );

	let offset = 0;

	for ( const part of parts ) {
		result.set( part, offset );
		offset += part.length;
	}
	return result;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení v D1

/** @returns {Object} řádek upload_notify → nastavení */
export const settingsOf = function ( /** @type {Object|null} */ row )
{

	/** @type {Function} */
	const text = ( /** @type {String} */ name ) => typeof row?.[ name ] === 'string' ? row[ name ] : '';

	/** @type {Function} */
	const number = ( /** @type {String} */ name ) => Number.isFinite( Number( row?.[ name ] ) ) ? Number( row[ name ] ) : 0;

	return {
		method: Object.values( METHODS ).includes( row?.method ) ? row.method : METHODS.NONE,
		email: text( 'email' ),
		sender: text( 'sender' ),
		webhookUrl: text( 'webhook_url' ),
		account: text( 'account' ),
		siteName: text( 'site_name' ),
		siteUrl: text( 'site_url' ),
		filesUrl: text( 'files_url' ),
		iconUrl: text( 'icon_url' ),
		linksUrl: text( 'links_url' ), // [2026-12-31] nástroj Přijaté soubory ve WordPressu ('' = ještě ho nikdo neotevřel, nebo neproběhla migrace 0019)
		vapidPublic: text( 'vapid_public' ),
		vapidPrivate: text( 'vapid_private' ),
		updatedAt: number( 'updated_at' ),
		updatedBy: text( 'updated_by' ),
		state: {
			flushingUntil: number( 'flushing_until' ),
			lastAttemptAt: number( 'last_attempt_at' ),
			lastSentAt: number( 'last_sent_at' ),
			lastMethod: text( 'last_method' ),
			lastError: text( 'last_error' ),
			sentCount: number( 'sent_count' ),
			failedCount: number( 'failed_count' ),
		},
	};
};

/** @returns {Promise<Object>} nastavení přímo z D1 (bez migrace 0003 vyhodí chybu „no such table“) */
export const readSettings = async function ( /** @type {Object} */ db )
{
	return settingsOf( await db.prepare( 'SELECT * FROM upload_notify WHERE id = 1' ).first() );
};

/** Zapomene uložené nastavení (po změně z WordPressu) */
export const forgetSettings = ( /** @type {Object} */ db ) => settingsCache.delete( db );

/**
* Nastavení pro nahrávání: nejvýš SETTINGS_CACHE_SECONDS staré. Chyba (D1, chybějící migrace) = null a další pokus až po
* SETTINGS_CACHE_SECONDS – nahrávání tím nezdržuje.
*
* @returns {Promise<Object|null>}
*/
const cachedSettings = async function ( /** @type {Object} */ db, /** @type {Number} */ time )
{

	/** @type {Object|undefined} */
	const cached = settingsCache.get( db );

	if ( cached && cached.expires > time ) {
		return cached.settings;
	}

	/** @type {Object|null} */
	let settings = null;

	try {
		settings = await readSettings( db );
	} catch ( error ) {
		console.error( 'Oznámení o souborech: nastavení nejde přečíst (migrace 0003?)', error );
	}
	settingsCache.set( db, { expires: time + SETTINGS_CACHE_SECONDS, settings } );
	return settings;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Fronta souborů (volá /api/upload)

/**
* Začátek nahrávání (po kontrole kvóty, před zápisem do R2): s vypnutým oznámením nic, jinak řádek ve frontě – dokud se
* nahrává, oznámení za předchozí soubory čeká.
*
* @returns {Promise<Object|null>} { id } pro finishUpload() / abortUpload(), null = oznámení se neposílá
*/
export const trackUpload = async function ( /** @type {Object} */ env, /** @type {Object} */ { id, time } )
{
	if ( !hasDatabase( env ) ) {
		return null;
	}

	/** @type {Object|null} */
	const settings = await cachedSettings( env.DB, time );

	if ( !settings || settings.method === METHODS.NONE ) {
		return null;
	}
	try {
		await env.DB.prepare( 'INSERT INTO upload_notify_queue ( id, started_at ) VALUES ( ?1, ?2 )' ).bind( id, time ).run();
		return { id };
	} catch ( error ) {
		console.error( 'Oznámení o souborech: soubor nejde zapsat do fronty', error );
		return null;
	}
};

/**
* Soubor je uložený: zapíše ho do fronty a po DEBOUNCE_SECONDS zkusí poslat oznámení (běží v context.waitUntil()).
*
* @param {Object} file { name, size, contentType, userName, key }
* @param {Object} options { now() → s, sleep( ms ), fetch, debounce } – pro testy
* @returns {Promise<Object>} výsledek flushQueue()
*/
export const finishUpload = async function ( /** @type {Object} */ env, /** @type {Object} */ tracking, /** @type {Object} */ file, /** @type {Object} */ options = {} )
{

	/** @type {Function} */
	const now = options.now ?? nowSeconds;

	try {
		await env.DB.prepare( 'UPDATE upload_notify_queue SET finished_at = ?2, name = ?3, size = ?4, content_type = ?5, user_name = ?6, object_key = ?7 WHERE id = ?1' )
			.bind( tracking.id, now(), String( file.name ?? '' ), Math.max( 0, Math.floor( Number( file.size ) || 0 ) ), String( file.contentType ?? '' ), String( file.userName ?? '' ), String( file.key ?? '' ) )
			.run();
	} catch ( error ) {
		console.error( 'Oznámení o souborech: uložený soubor nejde zapsat do fronty', error );
		return { sent: false, reason: 'queue-error' };
	}
	return flushLater( env, options );
};

/** Soubor se neuložil: z fronty pryč (oznámení za ostatní už nemusí čekat) a zkusí se poslat oznámení za předchozí */
export const abortUpload = async function ( /** @type {Object} */ env, /** @type {Object} */ tracking, /** @type {Object} */ options = {} )
{
	try {
		await env.DB.prepare( 'DELETE FROM upload_notify_queue WHERE id = ?1' ).bind( tracking.id ).run();
	} catch ( error ) {
		console.error( 'Oznámení o souborech: neuložený soubor nejde smazat z fronty', error );
	}
	return flushLater( env, options );
};

/** @returns {Promise<Object>} po DEBOUNCE_SECONDS flushQueue() */
export const flushLater = async function ( /** @type {Object} */ env, /** @type {Object} */ options = {} )
{
	await ( options.sleep ?? wait )( ( options.debounce ?? DEBOUNCE_SECONDS ) * 1000 );
	try {
		return await flushQueue( env, { now: options.now?.() ?? nowSeconds(), fetch: options.fetch } );
	} catch ( error ) {
		console.error( 'Oznámení o souborech: odeslání selhalo', error );
		return { sent: false, reason: 'error', error: errorText( error?.message ?? error ) };
	}
};

/**
* Pošle jedno oznámení za všechny uložené soubory ve frontě – jen když od posledního souboru uplynulo DEBOUNCE_SECONDS a žádný
* se nenahrává, nebo nejstarší čeká déle než MAX_WAIT_SECONDS. Současně posílá jen jeden požadavek (zámek). Soubory
* z úspěšného oznámení z fronty zmizí, z nepovedeného se vrátí (další pokus s dalším souborem), po KEEP_SECONDS zmizí taky.
*
* @param {Object} options { now (s), fetch }
* @returns {Promise<Object>} { sent, reason, result }
*/
export const flushQueue = async function ( /** @type {Object} */ env, /** @type {Object} */ options = {} )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Number} */
	const time = options.now ?? nowSeconds();

	/** @type {Object} */
	const claim = await db.prepare( `UPDATE upload_notify SET flushing_until = ?2
		WHERE id = 1 AND flushing_until <= ?1 AND method <> 'none'
		AND EXISTS ( SELECT 1 FROM upload_notify_queue WHERE finished_at IS NOT NULL AND batch IS NULL )
		AND ( (
			NOT EXISTS ( SELECT 1 FROM upload_notify_queue WHERE finished_at IS NULL AND started_at > ?3 )
			AND NOT EXISTS ( SELECT 1 FROM upload_notify_queue WHERE finished_at > ?4 )
		) OR ( SELECT MIN( finished_at ) FROM upload_notify_queue WHERE finished_at IS NOT NULL AND batch IS NULL ) <= ?5 )` )
		.bind( time, time + LOCK_SECONDS, time - STALE_UPLOAD_SECONDS, time - DEBOUNCE_SECONDS, time - MAX_WAIT_SECONDS )
		.run();

	if ( Number( claim?.meta?.changes ) !== 1 ) {
		return { sent: false, reason: 'waiting' }; // posílá jiný požadavek, nic nečeká, nebo se ještě nahrává
	}

	/** @type {String} */
	const batch = String( time ) + '-' + crypto.randomUUID();

	/** @type {Object} */
	let result = { ok: false };

	try {
		await db.batch( [
			db.prepare( 'UPDATE upload_notify_queue SET batch = ?1 WHERE finished_at IS NOT NULL AND batch IS NULL' ).bind( batch ),
			db.prepare( 'DELETE FROM upload_notify_queue WHERE finished_at IS NULL AND started_at <= ?1' ).bind( time - STALE_UPLOAD_SECONDS ), // spadlá nahrávání
		] );

		/** @type {Object} */
		const summary = await db.prepare( 'SELECT COUNT(*) AS files, COALESCE( SUM( size ), 0 ) AS bytes, MIN( finished_at ) AS first FROM upload_notify_queue WHERE batch = ?1' ).bind( batch ).first();

		/** @type {Object[]} */
		const files = ( await db.prepare( 'SELECT name, size, content_type, user_name, finished_at, object_key FROM upload_notify_queue WHERE batch = ?1 ORDER BY finished_at, id LIMIT ?2' ).bind( batch, LISTED_FILES ).all() ).results ?? [];

		/** @type {Map<String, Object>} [2026-12-31] tajné odkazy na soubory; nejde-li je přečíst, odejde oznámení bez nich */
		const links = await readLinks( env, files.map( ( row ) => String( row.object_key ?? '' ) ) ).catch( ( error ) =>
		{
			console.error( 'Oznámení o souborech: odkazy nejdou přečíst (migrace 0019?)', error );
			return new Map();
		} );

		/** @type {Object} */
		const settings = await readSettings( db );

		/** @type {Object} */
		const message = buildMessage( settings, {
			count: Number( summary?.files ) || 0,
			bytes: Number( summary?.bytes ) || 0,
			files: files.map( ( row ) => ( { name: String( row.name ?? '' ), size: Number( row.size ) || 0, contentType: String( row.content_type ?? '' ), userName: String( row.user_name ?? '' ), uploadedAt: Number( row.finished_at ) || 0, url: links.get( String( row.object_key ) )?.url ?? '' } ) ),
		} );

		result = await deliver( env, settings, message, { fetch: options.fetch, time } );

		/** @type {Boolean} */
		const drop = result.ok || ( Number( summary?.first ) || time ) <= time - KEEP_SECONDS;

		await db.batch( [
			drop
				? db.prepare( 'DELETE FROM upload_notify_queue WHERE batch = ?1' ).bind( batch )
				: db.prepare( 'UPDATE upload_notify_queue SET batch = NULL WHERE batch = ?1' ).bind( batch ),
			recordAttempt( db, settings.method, result, time ),
		] );
	} catch ( error ) {
		console.error( 'Oznámení o souborech: odeslání selhalo', error );
		await db.batch( [
			db.prepare( 'UPDATE upload_notify_queue SET batch = NULL WHERE batch = ?1' ).bind( batch ),
			db.prepare( 'UPDATE upload_notify SET flushing_until = 0, last_attempt_at = ?1, last_error = ?2, failed_count = failed_count + 1 WHERE id = 1' ).bind( time, errorText( error?.message ?? error ) ),
		] ).catch( ( databaseError ) => console.error( databaseError ) );
		return { sent: false, reason: 'error', error: errorText( error?.message ?? error ) };
	}
	return { sent: result.ok, reason: result.ok ? 'sent' : 'failed', result };
};

/** @returns {Object} příkaz D1: výsledek pokusu do upload_notify a uvolnění zámku (zkušební oznámení se nezapisují) */
export const recordAttempt = function ( /** @type {Object} */ db, /** @type {String} */ method, /** @type {Object} */ result, /** @type {Number} */ time )
{
	return db.prepare( `UPDATE upload_notify SET flushing_until = 0, last_attempt_at = ?1, last_method = ?2,
		last_sent_at = CASE WHEN ?3 THEN ?1 ELSE last_sent_at END, last_error = ?4,
		sent_count = sent_count + ?3, failed_count = failed_count + 1 - ?3
		WHERE id = 1` ).bind( time, method, result.ok ? 1 : 0, result.ok ? '' : errorText( result.error?.message ?? result.error ?? '' ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Text oznámení

/** @returns {String} velikost desítkově s desetinnou čárkou (1 MB = 1 000 000 B, jako limity R2) */
export const sizeText = function ( /** @type {Number} */ bytes )
{
	if ( bytes < 1000 ) {
		return `${ bytes } B`;
	}

	/** @type {Array} */
	const [ divisor, unit ] = bytes < 1e6 ? [ 1e3, 'kB' ] : bytes < 1e9 ? [ 1e6, 'MB' ] : [ 1e9, 'GB' ];

	/** @type {Number} */
	const value = bytes / divisor;

	return ( value < 10 ? value.toFixed( 1 ) : String( Math.round( value ) ) ).replace( '.', ',' ).replace( /,0$/, '' ) + ' ' + unit;
};

/** @returns {String} „1 soubor“, „3 soubory“, „5 souborů“ */
export const filesText = function ( /** @type {Number} */ count )
{
	return `${ count } ${ count === 1 ? 'soubor' : count >= 2 && count <= 4 ? 'soubory' : 'souborů' }`;
};

/** @returns {String} název webu do oznámení (bez něj adresa) */
const siteLabel = ( /** @type {Object} */ settings ) => settings.siteName || settings.siteUrl || 'statický web';

/**
* @param {Function} escape úprava textu od návštěvníka (název souboru, jméno účtu) – pro Discord bez formátování
* @returns {String} řádek souboru v oznámení
*/
export const fileLine = function ( /** @type {Object} */ file, /** @type {Function} */ escape = ( /** @type {String} */ value ) => value )
{
	return `${ escape( file.name ) } (${ sizeText( file.size ) }) – ${ file.userName ? 'poslal(a) ' + escape( file.userName ) : 'nepřihlášený návštěvník' }`;
};

/** @returns {String[]} řádek „… a dalších N souborů“ (prázdné pole, když jsou vypsané všechny) */
const moreLines = ( /** @type {Number} */ more ) => more > 0 ? [ `… a ${ more === 1 ? 'další soubor' : 'dalších ' + filesText( more ) }` ] : [];

/**
* [2026-12-31] Řádky zprávy s odrážkami: soubor a pod ním jeho odkaz, nakonec „… a dalších N souborů“. Zpráva bez souborů
* (objednávka e-shopu – functions/_lib/orders.js) má řádky hotové.
*
* @param {Object} options listed = kolik souborů vypsat (ostatní jen počtem), escape = úprava textu od návštěvníka, link = tvar odkazu
* @returns {String[]}
*/
const bulletLines = function ( /** @type {Object} */ message, /** @type {Object} */ { listed = message.files.length, escape = ( /** @type {String} */ value ) => value, link = ( /** @type {String} */ value ) => value } = {} )
{
	if ( message.files.length === 0 ) {
		return message.lines.map( ( line ) => '• ' + escape( line ) );
	}
	return [
		...message.files.slice( 0, listed ).flatMap( ( file ) => [ '• ' + fileLine( file, escape ), ...( file.url ? [ link( file.url ) ] : [] ) ] ),
		...moreLines( message.more + message.files.length - listed ).map( ( line ) => '• ' + line ),
	];
};

/**
* [2026-12-31] Zpráva pro službu s omezenou délkou: ubírá soubory od konce (započítají se do „… a dalších N souborů“) a teprve
* když to nestačí, text usekne – useknutá adresa odkazu by nefungovala.
*
* @param {Function} build ( počet vypsaných souborů ) → text zprávy
* @param {Function} lengthOf délka textu v jednotkách limitu (výchozí znaky)
* @returns {String}
*/
const fitMessage = function ( /** @type {Object} */ message, /** @type {Number} */ limit, /** @type {Function} */ build, /** @type {Function} */ lengthOf = ( /** @type {String} */ text ) => [ ...text ].length )
{
	for ( let listed = message.files.length; listed > 0; listed-- ) {

		/** @type {String} */
		const text = build( listed );

		if ( lengthOf( text ) <= limit ) {
			return text;
		}
	}
	return truncate( build( 0 ), limit );
};

/**
* Oznámení za dávku souborů (i zkušební: batch.test).
*
* @param {Object} batch { count, bytes, files: [ { name, size, contentType, userName, url ([2026-12-31] tajný odkaz, '' = nemá) } ], test }
* @returns {Object} { title, lines (soubory), intro, outro, text, html, short (tělo notifikace), url, actions ([2026-12-31] tlačítka
* notifikace), count, bytes, files, more, test }
*/
export const buildMessage = function ( /** @type {Object} */ settings, /** @type {Object} */ batch )
{

	/** @type {String} */
	const site = siteLabel( settings );

	/** @type {Boolean} */
	const test = batch.test === true;

	/** @type {Number} */
	const count = test ? 0 : batch.count;

	/** @type {Object[]} */
	const files = test ? [] : batch.files.slice( 0, LISTED_FILES );

	/** @type {Number} */
	const more = Math.max( 0, count - files.length );

	/** @type {String} */
	const title = test
		? `Zkušební oznámení z webu ${ site }`
		: count === 1 ? `Nový soubor na webu ${ site }` : `${ count } ${ count <= 4 ? 'nové soubory' : 'nových souborů' } na webu ${ site }`;

	/** @type {String} */
	const intro = test
		? `Oznámení o nových souborech na webu ${ site } fungují – takhle vám web dá vědět, když mu návštěvník pošle soubor.`
		: count === 1
			? `Web ${ site } přijal soubor:`
			: `Web ${ site } přijal ${ filesText( count ) } (celkem ${ sizeText( batch.bytes ) }):`;

	/** @type {String[]} */
	const lines = [ ...files.map( ( file ) => fileLine( file ) ), ...moreLines( more ) ];

	/** @type {Boolean} [2026-12-31] */
	const linked = files.some( ( file ) => file.url );

	/** @type {String} [2026-12-31] */
	const linksNote = 'Kdo adresu zná, může soubor stáhnout. Odkazy zrušíte ve WordPressu';

	/** @type {String} [2026-12-31] nástroj \VARS\ADMIN_TOOL::RECEIVED_FILES */
	const linksTool = 'Nástroje → Přijaté soubory';

	/** @type {String} */
	const outro = ( linked ? `${ linksNote } (${ linksTool })${ settings.linksUrl ? ': ' + settings.linksUrl : '.' }\n` : '' )
		+ ( settings.filesUrl ? `Soubory najdete v administraci Cloudflare (R2 → bucket → Objects): ${ settings.filesUrl }` : 'Soubory najdete v administraci Cloudflare (R2 → bucket → Objects).' );

	/** @type {String} */
	const footer = `Oznámení poslal web ${ settings.siteUrl || site } – nastavení ve WordPressu: Nastavení → Samostatné části a volby šablony → Statický web – přijímání souborů.`;

	/** @type {Function} */
	const escape = ( /** @type {String} */ value ) => value.replace( /&/g, '&amp;' ).replace( /</g, '&lt;' ).replace( />/g, '&gt;' ).replace( /"/g, '&quot;' );

	/** @type {String} */
	const link = settings.filesUrl ? `<a href="${ escape( settings.filesUrl ) }">${ escape( 'administraci Cloudflare' ) }</a>` : escape( 'administraci Cloudflare' );

	return {
		title,
		intro,
		lines,
		outro,
		text: [ intro, '', ...bulletLines( { files, more, lines } ), ...( lines.length ? [ '' ] : [] ), outro, '', '— ', footer ].join( '\n' ),
		html: '<!DOCTYPE html><html lang="cs"><head><meta charset="utf-8"><title>' + escape( title ) + '</title></head><body>'
			+ `<p>${ escape( intro ) }</p>`
			+ ( lines.length ? '<ul>' + files.map( ( file ) => `<li>${ escape( fileLine( file ) ) }${ file.url ? `<br><a href="${ escape( file.url ) }">${ escape( file.url ) }</a>` : '' }</li>` ).join( '' )
				+ moreLines( more ).map( ( line ) => `<li>${ escape( line ) }</li>` ).join( '' ) + '</ul>' : '' )
			+ ( linked ? `<p>${ escape( linksNote ) } (${ settings.linksUrl ? `<a href="${ escape( settings.linksUrl ) }">${ escape( linksTool ) }</a>` : escape( linksTool ) }).</p>` : '' ) // [2026-12-31]
			+ `<p>Soubory najdete v ${ link } (R2 → bucket → Objects).</p>`
			+ `<p style="color:#666;font-size:smaller">${ escape( footer ) }</p></body></html>`,
		short: test ? intro : truncate( [ count === 1 ? '' : `Celkem ${ sizeText( batch.bytes ) }.`, ...lines ].filter( Boolean ).join( '\n' ), 600 ),
		url: ( count === 1 && files[ 0 ]?.url ) || ( linked && settings.linksUrl ) || settings.filesUrl || settings.siteUrl,
		actions: count === 1 && linked && settings.linksUrl ? [ { title: 'Odkazy ve WordPressu', url: settings.linksUrl } ] : [],
		count,
		bytes: test ? 0 : batch.bytes,
		files,
		more,
		test,
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odeslání

/** @returns {Promise<Response>} fetch s časovým limitem; síťová chyba = NOTIFY_ERRORS.NETWORK */
const send = async function ( /** @type {Function} */ fetchImpl, /** @type {String} */ url, /** @type {Object} */ init, /** @type {String} */ what )
{
	try {
		return await fetchImpl( url, { ...init, signal: AbortSignal.timeout( SEND_TIMEOUT_MS ) } );
	} catch ( error ) {
		throw notifyError( NOTIFY_ERRORS.NETWORK, error?.name === 'TimeoutError' ? `${ what } neodpověděl do ${ SEND_TIMEOUT_MS / 1000 } s.` : `${ what } nejde zavolat: ${ errorText( error?.message ?? error ) }` );
	}
};

/**
* Pošle oznámení zvoleným způsobem.
*
* @param {Object} options { fetch, time, subscription (jen tento odběr) }
* @returns {Promise<Object>} { ok, method, error: { code, message } | null, … podrobnosti způsobu }
*/
export const deliver = async function ( /** @type {Object} */ env, /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {Object} */ options = {} )
{

	/** @type {Object} */
	const context = { fetch: options.fetch ?? fetch, time: options.time ?? nowSeconds(), subscription: options.subscription ?? null };

	try {
		switch ( settings.method ) {
			case METHODS.EMAIL:
				return { ok: true, method: settings.method, error: null, ...await sendEmail( env, settings, message, context ) };
			case METHODS.WEBHOOK:
				return { ok: true, method: settings.method, error: null, ...await sendWebhook( settings, message, context ) };
			case METHODS.PUSH:
				return { method: settings.method, ...await sendPush( env, settings, message, context ) };
			default:
				return { ok: false, method: settings.method, error: { code: NOTIFY_ERRORS.NOT_CONFIGURED, message: 'Oznámení jsou vypnutá.' } };
		}
	} catch ( error ) {
		if ( !error?.code ) {
			console.error( error );
		}
		return { ok: false, method: settings.method, error: { code: error?.code ?? NOTIFY_ERRORS.NETWORK, message: errorText( error?.message ?? error ), ...( error?.details ?? {} ) } };
	}
};

/** E-mail přes REST API Cloudflare Email Sending */
const sendEmail = async function ( /** @type {Object} */ env, /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {Object} */ context )
{

	/** @type {String} */
	const token = typeof env?.[ EMAIL_TOKEN_VARIABLE ] === 'string' ? env[ EMAIL_TOKEN_VARIABLE ].trim() : '';

	if ( token === '' ) {
		throw notifyError( NOTIFY_ERRORS.EMAIL_TOKEN_MISSING, `Chybí tajná proměnná ${ EMAIL_TOKEN_VARIABLE } (API token s oprávněním Account → Email Sending → Edit) v nastavení projektu Cloudflare Pages.` );
	}
	if ( !/^[0-9a-f]{32}$/.test( settings.account ) ) {
		throw notifyError( NOTIFY_ERRORS.NOT_CONFIGURED, 'Chybí ID účtu Cloudflare – vyplňte ve WordPressu „Cloudflare: ID účtu“ a pošlete nastavení oznámení znovu.' );
	}
	if ( !EMAIL_PATTERN.test( settings.email ) || !EMAIL_PATTERN.test( settings.sender ) ) {
		throw notifyError( NOTIFY_ERRORS.NOT_CONFIGURED, 'Chybí e-mail příjemce nebo odesílatele – pošlete nastavení oznámení z WordPressu znovu.' );
	}

	/** @type {Response} */
	const response = await send( context.fetch, EMAIL_API.replace( '{account}', settings.account ), {
		method: 'POST',
		headers: { Authorization: `Bearer ${ token }`, 'Content-Type': 'application/json' },
		body: JSON.stringify( {
			to: settings.email,
			from: { address: settings.sender, name: truncate( siteLabel( settings ), 70 ) },
			subject: truncate( message.title, 200 ),
			text: message.text,
			html: message.html,
		} ),
	}, 'Cloudflare Email Sending' );

	/** @type {*} */
	const data = await response.json().catch( () => null );

	if ( response.ok && data?.success === true ) {
		return { delivered: Array.isArray( data.result?.delivered ) ? data.result.delivered.length : 0, queued: Array.isArray( data.result?.queued ) ? data.result.queued.length : 0 };
	}

	/** @type {Number|null} */
	const code = Number.isInteger( data?.errors?.[ 0 ]?.code ) ? data.errors[ 0 ].code : null;

	throw notifyError( NOTIFY_ERRORS.EMAIL_API,
		( code !== null && EMAIL_API_HINTS[ code ] ) || `Cloudflare Email Sending odpověděl ${ response.status }${ data?.errors?.[ 0 ]?.message ? ': ' + data.errors[ 0 ].message : '' }.`,
		{ status: response.status, apiCode: code } );
};

/**
* @returns {Object|null} { url (URL), format } – adresa webhooku, null = neplatná (jen https://, bez jména a hesla;
* Telegram s parametrem chat_id)
*/
export const parseWebhookUrl = function ( /** @type {String} */ value )
{

	/** @type {URL} */
	let url;

	try {
		url = new URL( String( value ?? '' ).trim() );
	} catch {
		return null;
	}
	if ( url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname === '' || url.href.length > 2000 ) {
		return null;
	}

	/** @type {String} */
	const format = webhookFormatOf( url );

	if ( format === WEBHOOK_FORMATS.TELEGRAM && !/^-?\d{1,20}$|^@[A-Za-z0-9_]{5,32}$/.test( url.searchParams.get( 'chat_id' ) ?? '' ) ) {
		return null;
	}
	if ( format === WEBHOOK_FORMATS.NTFY && !/^\/[A-Za-z0-9_-]{1,64}\/?$/.test( url.pathname ) ) {
		return null;
	}
	return { url, format };
};

/** @returns {String} tvar těla podle služby (WEBHOOK_FORMATS) */
export const webhookFormatOf = function ( /** @type {URL} */ url )
{

	/** @type {String} */
	const host = url.hostname.toLowerCase();

	if ( /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test( host ) && url.pathname.startsWith( '/api/webhooks/' ) ) {
		return WEBHOOK_FORMATS.DISCORD;
	}
	if ( host === 'hooks.slack.com' ) {
		return WEBHOOK_FORMATS.SLACK;
	}
	if ( host === 'chat.googleapis.com' ) {
		return WEBHOOK_FORMATS.GOOGLE_CHAT;
	}
	if ( host === 'api.telegram.org' && /^\/bot[^/]+\/sendMessage$/.test( url.pathname ) ) {
		return WEBHOOK_FORMATS.TELEGRAM;
	}
	if ( host === 'ntfy.sh' ) {
		return WEBHOOK_FORMATS.NTFY;
	}
	return WEBHOOK_FORMATS.JSON;
};

/** @returns {String} adresa webhooku pro výpis: služba a začátek cesty, bez tajné části (token je v cestě nebo v dotazu) */
export const webhookHint = function ( /** @type {String} */ value )
{

	/** @type {Object|null} */
	const parsed = parseWebhookUrl( value );

	if ( !parsed ) {
		return '';
	}

	/** @type {String[]} */
	const segments = parsed.url.pathname.split( '/' ).filter( Boolean );

	return parsed.url.origin + '/' + ( segments.length > 1 ? segments.slice( 0, Math.min( 2, segments.length - 1 ) ).map( ( segment ) => segment.length > 12 ? segment.slice( 0, 4 ) + '…' : segment ).join( '/' ) + '/…' : '…' );
};

/** @returns {String} text bez formátování Discordu (Markdown, odkazy [text](adresa), zmínky <@…>) – názvy souborů jsou od návštěvníků */
export const discordEscape = ( /** @type {String} */ text ) => text.replace( /[\\*_~`|>#[\]()<@]/g, '\\$&' );

/** @returns {String} text bez řídicích sekvencí Slacku (&, <, > – odkazy a zmínky <!channel>) */
export const slackEscape = ( /** @type {String} */ text ) => text.replace( /&/g, '&amp;' ).replace( /</g, '&lt;' ).replace( />/g, '&gt;' );

/** @returns {Object} { url, init } požadavku na webhook ve tvaru služby */
export const webhookRequest = function ( /** @type {Object} */ settings, /** @type {Object} */ message )
{

	/** @type {Object|null} */
	const parsed = parseWebhookUrl( settings.webhookUrl );

	if ( !parsed ) {
		throw notifyError( NOTIFY_ERRORS.NOT_CONFIGURED, 'Adresa webhooku chybí nebo je neplatná – zadejte ji ve WordPressu znovu.' );
	}

	/** @type {Function} prostý text: titulek, úvod, soubory, kde je najít; [2026-12-31] listed = kolik souborů vypsat */
	const plain = ( /** @type {Number|undefined} */ listed = undefined ) => [ message.title, '', message.intro, ...bulletLines( message, { listed } ), '', message.outro ].join( '\n' );

	/** @type {Object} */
	let body;

	/** @type {String} */
	let url = parsed.url.href;

	switch ( parsed.format ) {
		case WEBHOOK_FORMATS.DISCORD: // Markdown jen kolem textů webu, názvy souborů a jména bez formátování; zmínky nikoho neupozorní
			body = {
				content: fitMessage( message, DISCORD_LIMIT, ( listed ) => [ `**${ message.title }**`, message.intro, ...bulletLines( message, { listed, escape: discordEscape, link: ( url ) => `<${ url }>` } ), '', message.outro ].join( '\n' ) ), // <adresa> = bez náhledu
				allowed_mentions: { parse: [] },
			};
			break;
		case WEBHOOK_FORMATS.SLACK:
			body = {
				text: `*${ slackEscape( message.title ) }*\n${ slackEscape( [ message.intro, ...bulletLines( message ), '', message.outro ].join( '\n' ) ) }`,
				unfurl_links: false, // [2026-12-31] bez náhledů – Slack by si soubor z tajné adresy stáhl
				unfurl_media: false,
			};
			break;
		case WEBHOOK_FORMATS.GOOGLE_CHAT:
			body = { text: plain().replace( /</g, '‹' ).replace( />/g, '›' ) }; // <users/all> by zmínil všechny
			break;
		case WEBHOOK_FORMATS.TELEGRAM:
			body = { chat_id: parsed.url.searchParams.get( 'chat_id' ), text: fitMessage( message, TELEGRAM_LIMIT, plain ), disable_web_page_preview: true }; // bez parse_mode = prostý text
			break;
		case WEBHOOK_FORMATS.NTFY: // publikování JSON na kořen serveru (titulek s diakritikou v hlavičce by neprošel)
			url = parsed.url.origin + '/';
			body = { topic: parsed.url.pathname.replace( /\//g, '' ), title: message.title, message: fitMessage( message, NTFY_LIMIT, ( listed ) => [ message.intro, ...bulletLines( message, { listed } ) ].join( '\n' ), ( text ) => textEncoder.encode( text ).length ), tags: [ 'inbox_tray' ], ...( message.url ? { click: message.url } : {} ) };
			break;
		default:
			body = {
				event: message.event ?? WEBHOOK_EVENT, // [2026-12-23] i nová objednávka e-shopu (functions/_lib/orders.js)
				test: message.test,
				site: { name: settings.siteName, url: settings.siteUrl },
				title: message.title,
				text: plain(), // Mattermost, Rocket.Chat a další služby kompatibilní se Slackem čtou text
				count: message.count,
				bytes: message.bytes,
				files: message.files.map( ( file ) => ( { name: file.name, size: file.size, contentType: file.contentType, userName: file.userName, uploadedAt: file.uploadedAt ? new Date( file.uploadedAt * 1000 ).toISOString() : null, url: file.url || null } ) ), // [2026-12-31] url = tajný odkaz na soubor
				moreFiles: message.more,
				filesUrl: settings.filesUrl || null,
				linksUrl: settings.linksUrl || null, // [2026-12-31] nástroj Přijaté soubory ve WordPressu
			};
	}
	return { url, format: parsed.format, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify( body ) } };
};

/** Webhook */
const sendWebhook = async function ( /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {Object} */ context )
{

	/** @type {Object} */
	const request = webhookRequest( settings, message );

	/** @type {Response} */
	const response = await send( context.fetch, request.url, request.init, 'Webhook' );

	if ( !response.ok ) {

		/** @type {String} */
		const detail = errorText( await response.text().catch( () => '' ) );

		throw notifyError( NOTIFY_ERRORS.WEBHOOK, `Webhook (${ request.format }) odpověděl ${ response.status }${ detail ? ': ' + detail : '' }.`, { status: response.status, format: request.format } );
	}
	return { format: request.format, status: response.status };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Notifikace (Web Push)

/** @returns {Promise<Uint8Array>} HKDF-SHA-256 (extract + expand) */
export const hkdf = async function ( /** @type {Uint8Array} */ salt, /** @type {Uint8Array} */ inputKey, /** @type {Uint8Array} */ info, /** @type {Number} */ length )
{

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', inputKey, 'HKDF', false, [ 'deriveBits' ] );

	return new Uint8Array( await crypto.subtle.deriveBits( { name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8 ) );
};

/**
* Zašifruje zprávu pro prohlížeč (RFC 8291, kódování aes128gcm z RFC 8188 – jeden záznam).
*
* @param {Uint8Array} plaintext
* @param {String} p256dh veřejný klíč odběru (base64url, 65 bajtů P-256)
* @param {String} auth tajemství odběru (base64url, 16 bajtů)
* @param {Object} fixed pro testy (příklad z RFC 8291): { salt, keyPair: { privateKey, publicKey } } – jinak náhodné
* @returns {Promise<Uint8Array>} tělo požadavku: záhlaví (salt, velikost záznamu, klíč serveru) + šifrovaný text
*/
export const encryptPushPayload = async function ( /** @type {Uint8Array} */ plaintext, /** @type {String} */ p256dh, /** @type {String} */ auth, /** @type {Object} */ fixed = {} )
{

	/** @type {Uint8Array} */
	const userAgentPublic = fromBase64Url( p256dh );

	/** @type {Uint8Array} */
	const authSecret = fromBase64Url( auth );

	if ( userAgentPublic.length !== 65 || userAgentPublic[ 0 ] !== 4 || authSecret.length !== 16 ) {
		throw new Error( 'Neplatné klíče odběru notifikací.' );
	}
	if ( plaintext.length + 1 + 16 > PUSH_RECORD_SIZE ) {
		throw new Error( 'Notifikace je moc dlouhá.' );
	}

	/** @type {Uint8Array} */
	const salt = fixed.salt ?? crypto.getRandomValues( new Uint8Array( 16 ) );

	/** @type {CryptoKeyPair} */
	const serverKeys = fixed.keyPair ?? await crypto.subtle.generateKey( { name: 'ECDH', namedCurve: 'P-256' }, true, [ 'deriveBits' ] );

	/** @type {Uint8Array} */
	const serverPublic = new Uint8Array( await crypto.subtle.exportKey( 'raw', serverKeys.publicKey ) );

	/** @type {CryptoKey} */
	const userAgentKey = await crypto.subtle.importKey( 'raw', userAgentPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [] );

	/** @type {Uint8Array} */
	const sharedSecret = new Uint8Array( await crypto.subtle.deriveBits( { name: 'ECDH', public: userAgentKey }, serverKeys.privateKey, 256 ) );

	/** @type {Uint8Array} */
	const inputKey = await hkdf( authSecret, sharedSecret, concat( textEncoder.encode( 'WebPush: info\0' ), userAgentPublic, serverPublic ), 32 );

	/** @type {Uint8Array} */
	const contentKey = await hkdf( salt, inputKey, textEncoder.encode( 'Content-Encoding: aes128gcm\0' ), 16 );

	/** @type {Uint8Array} */
	const nonce = await hkdf( salt, inputKey, textEncoder.encode( 'Content-Encoding: nonce\0' ), 12 );

	/** @type {CryptoKey} */
	const aesKey = await crypto.subtle.importKey( 'raw', contentKey, 'AES-GCM', false, [ 'encrypt' ] );

	/** @type {Uint8Array} */
	const ciphertext = new Uint8Array( await crypto.subtle.encrypt( { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, concat( plaintext, new Uint8Array( [ 2 ] ) ) ) ); // 2 = poslední záznam, bez výplně

	/** @type {Uint8Array} */
	const header = new Uint8Array( 21 + serverPublic.length );

	header.set( salt, 0 );
	new DataView( header.buffer ).setUint32( 16, PUSH_RECORD_SIZE );
	header[ 20 ] = serverPublic.length;
	header.set( serverPublic, 21 );
	return concat( header, ciphertext );
};

/**
* Klíče VAPID: z nastavení, jinak nové (ECDSA P-256) – uloží je jen ten požadavek, který je vytvořil první (UPDATE … WHERE
* vapid_public = ''), ostatní si je přečtou.
*
* @returns {Promise<Object>} { publicKey (base64url, 65 bajtů), privateJwk (JSON) }
*/
export const vapidKeys = async function ( /** @type {Object} */ db, /** @type {Object} */ settings )
{
	if ( settings.vapidPublic !== '' && settings.vapidPrivate !== '' ) {
		return { publicKey: settings.vapidPublic, privateJwk: settings.vapidPrivate };
	}

	/** @type {CryptoKeyPair} */
	const keys = await crypto.subtle.generateKey( { name: 'ECDSA', namedCurve: 'P-256' }, true, [ 'sign', 'verify' ] );

	/** @type {String} */
	const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );

	/** @type {String} */
	const privateJwk = JSON.stringify( await crypto.subtle.exportKey( 'jwk', keys.privateKey ) );

	await db.prepare( "UPDATE upload_notify SET vapid_public = ?1, vapid_private = ?2 WHERE id = 1 AND vapid_public = ''" ).bind( publicKey, privateJwk ).run();

	/** @type {Object} */
	const stored = await readSettings( db );

	forgetSettings( db );
	return { publicKey: stored.vapidPublic, privateJwk: stored.vapidPrivate };
};

/** @returns {Promise<String>} token VAPID (JWT ES256) pro službu push na adrese audience */
export const vapidToken = async function ( /** @type {String} */ privateJwk, /** @type {String} */ audience, /** @type {String} */ subject, /** @type {Number} */ time )
{

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'jwk', JSON.parse( privateJwk ), { name: 'ECDSA', namedCurve: 'P-256' }, false, [ 'sign' ] );

	/** @type {Function} */
	const encode = ( /** @type {Object} */ data ) => toBase64Url( textEncoder.encode( JSON.stringify( data ) ) );

	/** @type {String} */
	const input = encode( { typ: 'JWT', alg: 'ES256' } ) + '.' + encode( { aud: audience, exp: time + VAPID_EXPIRATION_SECONDS, sub: subject } );

	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'ECDSA', hash: 'SHA-256' }, key, textEncoder.encode( input ) ) ); // podpis r‖s (64 bajtů) = tvar JWS
};

/** @returns {String} „sub“ tokenu VAPID: adresa webu (https://), jinak e-mail odesílatele / příjemce */
const vapidSubject = function ( /** @type {Object} */ settings )
{
	if ( /^https:\/\/[^/]+/.test( settings.siteUrl ) ) {
		return new URL( settings.siteUrl ).origin;
	}

	/** @type {String} */
	const email = [ settings.sender, settings.email ].find( ( value ) => EMAIL_PATTERN.test( value ) ) ?? '';

	return email ? 'mailto:' + email : 'mailto:webmaster@example.com';
};

/** @returns {Uint8Array} text notifikace (JSON pro js/upload-notify-sw.js), nejvýš PUSH_MAX_PAYLOAD bajtů */
export const pushPayload = function ( /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {Number} */ time )
{

	/** @type {Object} */
	const data = { title: truncate( message.title, 120 ), body: message.short, url: message.url || '', icon: settings.iconUrl || '', tag: message.tag ?? PUSH_TAG, count: message.count, test: message.test, time, ...( message.actions?.length ? { actions: message.actions } : {} ) };

	/** @type {Uint8Array} */
	let bytes = textEncoder.encode( JSON.stringify( data ) );

	while ( bytes.length > PUSH_MAX_PAYLOAD && data.body !== '' ) {

		/** @type {Number} [2026-12-31] 0 = text pryč úplně (s dlouhou adresou souboru by zkracování na „…“ neskončilo) */
		const length = Math.floor( [ ...data.body ].length * 0.8 );

		data.body = length > 0 ? truncate( data.body, length ) : '';
		bytes = textEncoder.encode( JSON.stringify( data ) );
	}
	return bytes;
};

/** @returns {Promise<Object[]>} odběry notifikací (nejvýš MAX_SUBSCRIPTIONS) */
export const readSubscriptions = async function ( /** @type {Object} */ db )
{
	return ( await db.prepare( 'SELECT * FROM upload_notify_subscriptions ORDER BY created_at, id LIMIT ?1' ).bind( MAX_SUBSCRIPTIONS ).all() ).results ?? [];
};

/**
* Notifikace do všech prohlížečů s odběrem (nebo jen do context.subscription). Odběr, který služba push zrušila (404, 410),
* se smaže. Výsledek u každého odběru se zapíše (WordPress ho ukáže u prohlížeče).
*
* @returns {Promise<Object>} { ok (aspoň jeden prohlížeč notifikaci přijal), error, delivered, failed, removed }
*/
const sendPush = async function ( /** @type {Object} */ env, /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {Object} */ context )
{

	/** @type {Object} */
	const db = env.DB;

	/** @type {Object[]} */
	const subscriptions = ( await readSubscriptions( db ) ).filter( ( item ) => context.subscription === null || item.id === context.subscription );

	if ( subscriptions.length === 0 ) {
		throw notifyError( NOTIFY_ERRORS.NOT_CONFIGURED, 'Notifikace nemá povolené žádný prohlížeč – povolte je ve WordPressu u volby „Oznámit vlastníkovi webu nový soubor“.' );
	}

	/** @type {Object} */
	const keys = await vapidKeys( db, settings );

	/** @type {Uint8Array} */
	const payload = pushPayload( settings, message, context.time );

	/** @type {Map<String, String>} token VAPID pro každou službu push (origin adresy odběru) */
	const tokens = new Map();

	/** @type {Object} */
	const counts = { delivered: 0, failed: 0, removed: 0 };

	/** @type {String[]} */
	const errors = [];

	for ( const subscription of subscriptions ) {

		/** @type {String} */
		let problem = '';

		try {

			/** @type {String} */
			const audience = new URL( subscription.endpoint ).origin;

			if ( !tokens.has( audience ) ) {
				tokens.set( audience, await vapidToken( keys.privateJwk, audience, vapidSubject( settings ), context.time ) );
			}

			/** @type {Response} */
			const response = await send( context.fetch, subscription.endpoint, {
				method: 'POST',
				headers: {
					Authorization: `vapid t=${ tokens.get( audience ) }, k=${ keys.publicKey }`,
					'Content-Encoding': 'aes128gcm',
					'Content-Type': 'application/octet-stream',
					TTL: String( PUSH_TTL_SECONDS ),
					Urgency: 'normal',
					Topic: PUSH_TOPIC,
				},
				body: await encryptPushPayload( payload, subscription.p256dh, subscription.auth ),
			}, `Služba push (${ audience })` );

			if ( response.status === 404 || response.status === 410 ) { // odběr už neplatí (prohlížeč notifikace zakázal, odinstaloval…)
				await db.prepare( 'DELETE FROM upload_notify_subscriptions WHERE id = ?1' ).bind( subscription.id ).run();
				counts.removed++;
				errors.push( `${ subscription.label || audience }: odběr už neplatí, smazaný` );
				continue;
			}
			if ( response.ok ) {
				counts.delivered++;
				await db.prepare( "UPDATE upload_notify_subscriptions SET last_success_at = ?2, last_error = '' WHERE id = ?1" ).bind( subscription.id, context.time ).run();
				continue;
			}
			/** @type {String} */
			const detail = errorText( await response.text().catch( () => '' ) );

			problem = `služba push odpověděla ${ response.status }${ detail ? ': ' + detail : '' }`;
		} catch ( error ) {
			problem = errorText( error?.message ?? error );
		}
		counts.failed++;
		errors.push( `${ subscription.label || 'prohlížeč' }: ${ problem }` );
		await db.prepare( 'UPDATE upload_notify_subscriptions SET last_error = ?2, last_error_at = ?3 WHERE id = ?1' ).bind( subscription.id, problem, context.time ).run();
	}
	return {
		ok: counts.delivered > 0,
		error: counts.delivered > 0 ? null : { code: NOTIFY_ERRORS.PUSH, message: errorText( errors.join( '; ' ) ) || 'Notifikaci nepřijal žádný prohlížeč.' },
		...counts,
	};
};

/** @returns {Promise<String>} ID odběru: prvních 32 šestnáctkových znaků SHA-256 adresy (stejně počítá modul ve WordPressu) */
export const subscriptionIdOf = async function ( /** @type {String} */ endpoint )
{
	return [ ...new Uint8Array( await crypto.subtle.digest( 'SHA-256', textEncoder.encode( endpoint ) ) ) ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' ).slice( 0, 32 );
};
