/**
* [2026-12-16] WebSub (W3C, www.w3.org/TR/websub/, dříve PubSubHubbub) – odběr novinek zpřátelených webů pro WordPress, který
* běží na počítači autora a není pořád zapnutý (šablona domdocument-template + plugin Zpřátelené weby). Hub potřebuje
* veřejnou a stále dostupnou adresu – tou je statický web na Cloudflare. Novinky tu počkají v D1, než si je WordPress vyzvedne:
*
*   GET  /api/websub/<id>     hub ověřuje odběr (hub.mode=subscribe / unsubscribe → odpověď = hub.challenge), nebo oznamuje,
*                             že ho odmítl (hub.mode=denied)
*   POST /api/websub/<id>     hub doručuje novinku (celý feed nebo jen nové položky) podepsanou hlavičkou X-Hub-Signature
*   POST /api/websub/queue    WordPress (token podepsaný WordPressem, TOKEN_SCOPE): { subscriptions: [ { topic, hub } ],
*                             acknowledge: [ id ] } → stav odběrů a doručené novinky; GET = totéž beze změn
*   POST /api/websub/renew    workflow .github/workflows/websub-renewal.yml: obnoví odběry, kterým se blíží konec platnosti
*
* Odběr: WordPress pošle úplný seznam feedů s huby. Nový feed dostane náhodné <id> a tajný klíč a Function požádá hub
* o odběr (requestDue()). Hub žádost ověří dotazem na /api/websub/<id>. Odběr vždy platí jen omezenou dobu (lease – hub ji
* určí, YouTube nejvýš 10 dní), proto se v polovině obnovuje: při synchronizaci s WordPressem a – když WordPress neběží –
* z workflow. Když se WordPress neozve STALE_SECONDS, odběry se přestanou obnovovat a samy skončí. Feed, který WordPress
* v seznamu už nemá, se u hubu odhlásí.
*
* Doručení: tělo s platným podpisem (HMAC s tajným klíčem odběru) se uloží do websub_deliveries, bez platného podpisu se
* podle specifikace zahodí (hub dostane 2xx, chyba se zapíše k odběru). Tělo větší než MAX_STORED_BYTES se neukládá celé –
* zůstane jen záznam s body = NULL, tedy „načti celý feed“. Stejný záznam vznikne, když odběr začne nebo když byl přerušený
* (novinky z té doby hub znovu nepošle). Nevyzvednuté novinky jednoho odběru omezuje MAX_PENDING a MAX_PENDING_BYTES, nejstarší
* ustoupí – WordPress chybějící doplní z feedu (stránkováním).
*
* Vyzvednutí: odpověď queue má nejvýš BATCH_ITEMS novinek (BATCH_BYTES), nejstarší první. WordPress je zpracuje a jejich ID
* pošle v acknowledge dalšího volání – teprve pak se smažou, přerušený import tedy o nic nepřijde.
*
* Nastavení: proměnná WEBSUB_ORIGIN (hlavní adresa webu, wrangler.toml – zapisuje ji export se zapnutou volbou „Přijímat novinky
* zpřátelených webů (WebSub)“). Bez ní všechny trasy odpovídají 404. Databáze: migrations/0010_ddt_websub.sql.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Novinky zpřátelených webů (WebSub)“.
* Testy: .site-checks/websub.test.mjs.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, isoTime, json, verifySignedToken } from './dashboard.js';
import { nowSeconds, urlOf } from './mentions.js';
import { randomBase64Url } from './webauthn.js';
import { isPublicHost } from './webmention-send.js';

/** @type {String} hlavní adresa webu (\VARS\WEBSUB::ORIGIN_VARIABLE ve functions.php šablony) */
export const ORIGIN_VARIABLE = 'WEBSUB_ORIGIN';

/** @type {String} cesta Functions – za ní je <id> odběru, queue, nebo renew */
export const API_PATH = 'api/websub';

/** @type {String} \VARS\WEBSUB::TOKEN_SCOPE */
export const TOKEN_SCOPE = 'ddt-websub';

/** @type {Number} \VARS\WEBSUB::RESPONSE_VERSION */
export const RESPONSE_VERSION = 1;

/** @type {RegExp} <id> odběru: 32 náhodných bajtů v base64url */
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** @type {Number} odběrů celkem (každý jsou dva až tři požadavky na hub za týden) */
export const MAX_SUBSCRIPTIONS = 50;

/** @type {Number} žádostí hubům na jedno volání (bezplatný tarif dovolí 50 odchozích požadavků) */
export const MAX_REQUESTS = 20;

/** @type {Number} s – o jak dlouhý odběr se žádá (10 dní, nejvíc, co dá hub YouTube); skutečnou délku určí hub */
export const LEASE_SECONDS = 864000;

/** @type {Number} s – nejdelší odběr, se kterým se počítá (delší se obnoví dřív) */
export const MAX_LEASE_SECONDS = 31536000;

/** @type {Number[]} s – odstup dalších žádostí, dokud hub odběr neověří (poslední platí i pro další pokusy) */
export const RETRY_DELAYS = Object.freeze( [ 600, 3600, 21600, 86400 ] );

/** @type {Number} s – odstup žádosti po odmítnutí hubem */
export const DENIED_DELAY = 86400;

/** @type {Number} žádostí o odhlášení, pak se odběr smaže i bez potvrzení (hub ho nejpozději po vypršení zahodí sám) */
export const MAX_UNSUBSCRIBE_ATTEMPTS = 3;

/** @type {Number} s – po tak dlouhé době bez synchronizace s WordPressem se odběry přestanou obnovovat */
export const STALE_SECONDS = 180 * 86400;

/** @type {Number} bajtů doručeného těla, které se ještě přečte a ověří (větší = 413) */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** @type {Number} bajtů těla, které se uloží (base64 je o třetinu delší a řádek D1 smí mít 2 MB) */
export const MAX_STORED_BYTES = 1000 * 1000;

/** @type {Number} nevyzvednutých novinek jednoho odběru */
export const MAX_PENDING = 200;

/** @type {Number} znaků (base64) nevyzvednutých novinek jednoho odběru – 50 odběrů se tak vejde do 500 MB bezplatné D1 */
export const MAX_PENDING_BYTES = 6 * 1000 * 1000;

/** @type {Number} novinek v jedné odpovědi pro WordPress */
export const BATCH_ITEMS = 50;

/** @type {Number} znaků (base64) v jedné odpovědi pro WordPress – první novinka se pošle vždy */
export const BATCH_BYTES = 4 * 1000 * 1000;

/** @type {Number} bajtů požadavku WordPressu */
export const MAX_REQUEST_BYTES = 256 * 1024;

/** @type {Number} potvrzených ID v jednom požadavku */
const MAX_ACKNOWLEDGED = 500;

/** @type {Number} ms na odpověď hubu */
export const FETCH_TIMEOUT_MS = 10000;

/** @type {Number} znaků hodnoty hub.challenge, kterou Function vrátí */
const MAX_CHALLENGE_LENGTH = 2000;

/** @type {Number} znaků popisu chyby */
const DETAIL_LIMIT = 300;

/** @type {Object} klíče websub_state */
export const STATE = Object.freeze( {
	LAST_SYNC: 'last_sync_at',
	LAST_RENEW: 'last_renew_at',
} );

/** @type {Object} stav odběru v odpovědi pro WordPress (plugin \FriendlySites\WebSub::STATE_…) */
export const SUBSCRIPTION_STATES = Object.freeze( {
	ACTIVE: 'active', // hub odběr ověřil a ještě platí
	PENDING: 'pending', // žádost odeslaná, hub ji zatím neověřil
	DENIED: 'denied', // hub odběr odmítl
	FAILED: 'failed', // hub žádost nepřijal (error)
	REJECTED: 'rejected', // Function feed neodebírá (neplatná adresa, příliš mnoho odběrů)
} );

/** @type {Object} kódy chyb navíc k ERRORS ve functions/_lib/dashboard.js */
export const ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured',
	INVALID_REQUEST: 'invalid-request',
	NOT_MIGRATED: 'not-migrated',
	WRONG_HOST: 'wrong-host',
} );

/** @type {Object<String, String>} algoritmy X-Hub-Signature podle specifikace → Web Crypto */
const SIGNATURE_HASHES = Object.freeze( {
	sha1: 'SHA-1', // hub YouTube (Google) podepisuje jen takhle
	sha256: 'SHA-256',
	sha384: 'SHA-384',
	sha512: 'SHA-512',
} );

/** @type {Set<String>} adresy lokálního vývoje (wrangler pages dev) */
const LOCAL_HOSTNAMES = new Set( [ 'localhost', '127.0.0.1', '[::1]' ] );

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @returns {String} text na jeden řádek, nejvýš DETAIL_LIMIT znaků */
const detailOf = ( /** @type {*} */ value ) => String( value?.message ?? value ?? '' ).replace( /\s+/g, ' ' ).trim().slice( 0, DETAIL_LIMIT );

/** @returns {Number} sekund do další žádosti hubu po žádosti attempts (1 = první) */
export const retryDelay = ( /** @type {Number} */ attempts ) => RETRY_DELAYS[ Math.min( Math.max( 1, attempts ), RETRY_DELAYS.length ) - 1 ];

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení, adresy a podpis

/**
* Nastavení z proměnných projektu.
*
* @returns {Object|null} { origin, host, local }; null = odběr novinek vypnutý (nebo neplatná adresa)
*/
export const configOf = function ( /** @type {Object} */ env )
{

	/** @type {URL|null} */
	const url = urlOf( String( env?.[ ORIGIN_VARIABLE ] ?? '' ) );

	if ( !url || url.pathname !== '/' || url.search !== '' ) {
		return null;
	}

	/** @type {Boolean} */
	const local = LOCAL_HOSTNAMES.has( url.hostname );

	return url.protocol === 'https:' || local ? { origin: url.origin, host: url.host, local } : null;
};

/** @returns {Boolean} přišel požadavek na hlavní adresu webu? (hub a workflow nikam jinam nechodí) */
const isOwnHost = ( /** @type {URL} */ url, /** @type {Object} */ config ) => url.host === config.host || LOCAL_HOSTNAMES.has( url.hostname );

/** @returns {String} adresa, na kterou hub doručuje (hub.callback) */
export const callbackOf = ( /** @type {Object} */ config, /** @type {String} */ id ) => `${ config.origin }/${ API_PATH }/${ id }`;

/**
* Feed a hub, které WordPress chce odebírat. Hub musí být na https (posílá se mu tajný klíč) a žádná z adres nesmí být tento
* web ani privátní síť – lokální vývoj (wrangler pages dev) má výjimku.
*
* @returns {Object} { topic, hub, error } (error = '' → v pořádku)
*/
export const wantedOf = function ( /** @type {*} */ item, /** @type {Object} */ config )
{

	/** @type {String} adresa feedu se posílá přesně tak, jak ji má WordPress – hub porovnává text */
	const topic = typeof item?.topic === 'string' ? item.topic.trim() : '';

	/** @type {String} */
	const hub = typeof item?.hub === 'string' ? item.hub.trim() : '';

	/** @type {URL|null} */
	const topicUrl = urlOf( topic );

	/** @type {URL|null} */
	const hubUrl = urlOf( hub );

	if ( !topicUrl || ( !config.local && ( topicUrl.host === config.host || !isPublicHost( topicUrl.hostname ) ) ) ) {
		return { topic: topic.slice( 0, DETAIL_LIMIT ), hub, error: 'Adresa feedu není platná veřejná adresa.' };
	}
	if ( !hubUrl || ( !config.local && ( hubUrl.protocol !== 'https:' || hubUrl.host === config.host || !isPublicHost( hubUrl.hostname ) ) ) ) {
		return { topic, hub, error: 'Adresa hubu není platná veřejná adresa https.' };
	}
	return { topic, hub: hubUrl.href, error: '' };
};

/**
* Podpis doručeného těla: X-Hub-Signature: <algoritmus>=<HMAC v hex>. Porovnává Web Crypto (v konstantním čase).
*
* @returns {Promise<Boolean>}
*/
export const isSigned = async function ( /** @type {Uint8Array} */ body, /** @type {String|null} */ header, /** @type {String} */ secret )
{

	/** @type {RegExpMatchArray|null} */
	const match = String( header ?? '' ).trim().match( /^(sha1|sha256|sha384|sha512)=((?:[0-9a-f]{2})+)$/i );

	if ( !match ) {
		return false;
	}

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', textEncoder.encode( secret ), { name: 'HMAC', hash: SIGNATURE_HASHES[ match[ 1 ].toLowerCase() ] }, false, [ 'verify' ] );

	return crypto.subtle.verify( 'HMAC', key, Uint8Array.from( match[ 2 ].match( /../g ), ( pair ) => parseInt( pair, 16 ) ), body );
};

/**
* Tělo požadavku do limitu bajtů.
*
* @returns {Promise<Uint8Array|null>} null = větší než limit
*/
export const limitedBytes = async function ( /** @type {Request} */ request, /** @type {Number} */ limit )
{
	if ( Number( request.headers.get( 'Content-Length' ) ?? '0' ) > limit ) {
		await request.body?.cancel().catch( () => {} );
		return null;
	}
	if ( !request.body ) {
		return new Uint8Array( 0 );
	}

	/** @type {ReadableStreamDefaultReader} */
	const reader = request.body.getReader();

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

/** @returns {String} base64 (po částech – fromCharCode má omezený počet parametrů) */
export const toBase64 = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {String} */
	let text = '';

	for ( let index = 0; index < bytes.length; index += 8192 ) {
		text += String.fromCharCode( ...bytes.subarray( index, index + 8192 ) );
	}
	return btoa( text );
};

/** @returns {Promise<String>} SHA-256 v hex */
const hashOf = async ( /** @type {Uint8Array} */ bytes ) => Array.from( new Uint8Array( await crypto.subtle.digest( 'SHA-256', bytes ) ), ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );

// -----------------------------------------------------------------------------------------------------------------------------
// Odběry

/** @returns {String} stav odběru (SUBSCRIPTION_STATES) */
export const stateOf = function ( /** @type {Object} */ row, /** @type {Number} */ now )
{
	if ( row.expires_at > now ) {
		return SUBSCRIPTION_STATES.ACTIVE;
	}
	if ( row.denied_at > 0 ) {
		return SUBSCRIPTION_STATES.DENIED;
	}
	return row.last_error === '' ? SUBSCRIPTION_STATES.PENDING : SUBSCRIPTION_STATES.FAILED;
};

/** @returns {Object} odběr v odpovědi pro WordPress (bez <id> a tajného klíče) */
export const subscriptionOf = ( /** @type {Object} */ row, /** @type {Number} */ now ) => ( {
	topic: row.topic,
	hub: row.hub,
	state: stateOf( row, now ),
	verifiedAt: row.verified_at > 0 ? isoTime( row.verified_at ) : '',
	expiresAt: row.expires_at > 0 ? isoTime( row.expires_at ) : '',
	requestedAt: row.requested_at > 0 ? isoTime( row.requested_at ) : '',
	lastDeliveryAt: row.last_delivery_at > 0 ? isoTime( row.last_delivery_at ) : '',
	deliveries: row.deliveries,
	dropped: row.dropped,
	error: row.last_error,
} );

/** @returns {Object} příkaz D1: hodnota stavu */
const stateStatement = ( /** @type {Object} */ db, /** @type {String} */ key, /** @type {Number} */ now ) => db.prepare(
	'INSERT INTO websub_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( key ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
).bind( key, String( now ), now );

/**
* Porovná odběry v D1 se seznamem z WordPressu: nové založí, feed s jiným hubem přihlásí znovu, chybějící označí k odhlášení
* (i s novinkami, které si WordPress nevyzvedl). Hubům nic neposílá – to dělá requestDue().
*
* @param {Object[]} items [ { topic, hub } ] z požadavku
* @returns {Promise<Object[]>} feedy, které Function neodebírá: [ { topic, hub, state: rejected, error } ]
*/
export const syncSubscriptions = async function ( /** @type {Object} */ db, /** @type {Object} */ config, /** @type {Object[]} */ items, /** @type {Number} */ now )
{

	/** @type {Map<String, String>} topic → hub */
	const wanted = new Map();

	/** @type {Object[]} */
	const rejected = [];

	for ( const item of items ) {
		const { topic, hub, error } = wantedOf( item, config );
		if ( error === '' && ( wanted.has( topic ) || wanted.size < MAX_SUBSCRIPTIONS ) ) {
			wanted.set( topic, hub );
		} else {
			rejected.push( { topic, hub, state: SUBSCRIPTION_STATES.REJECTED, error: error || `Odebírat jde nejvýš ${ MAX_SUBSCRIPTIONS } feedů.` } );
		}
	}

	/** @type {Map<String, Object>} */
	const rows = new Map( ( await db.prepare( 'SELECT id, topic, hub, wanted FROM websub_subscriptions' ).all() ).results.map( ( row ) => [ row.topic, row ] ) );

	/** @type {Object[]} */
	const statements = [ stateStatement( db, STATE.LAST_SYNC, now ) ];

	for ( const [ topic, hub ] of wanted ) {

		/** @type {Object|undefined} */
		const row = rows.get( topic );

		if ( !row ) {
			statements.push( db.prepare( 'INSERT OR IGNORE INTO websub_subscriptions ( id, topic, hub, secret, created_at, next_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?5 )' )
				.bind( randomBase64Url(), topic, hub, randomBase64Url(), now ) );
		} else if ( row.hub !== hub || !row.wanted ) {
			statements.push( db.prepare( "UPDATE websub_subscriptions SET hub = ?2, wanted = 1, next_at = ?3, attempts = 0, expires_at = 0, denied_at = 0, last_error = '' WHERE id = ?1" )
				.bind( row.id, hub, now ) );
		}
	}
	for ( const [ topic, row ] of rows ) {
		if ( row.wanted && !wanted.has( topic ) ) {
			statements.push( db.prepare( 'UPDATE websub_subscriptions SET wanted = 0, next_at = ?2, attempts = 0 WHERE id = ?1' ).bind( row.id, now ) );
		}
	}
	// novinky nechtěných odběrů (i ty, které hub doručil souběžně s odhlášením)
	statements.push( db.prepare( 'DELETE FROM websub_deliveries WHERE subscription_id NOT IN ( SELECT id FROM websub_subscriptions WHERE wanted = 1 )' ) );
	await db.batch( statements );
	return rejected;
};

/**
* Pošle hubům žádosti, které jsou na řadě: přihlášení nových odběrů, obnovení (v polovině platnosti), opakování po chybě
* a odhlášení nechtěných. Odstup dalšího pokusu se zapisuje před žádostí – hub smí odběr ověřit ještě během ní a ověření
* (verifySubscription()) zapíše vlastní čas. Souběžné volání tutéž žádost nepošle (podmínka na next_at).
*
* @param {Object} options { now, fetch }
* @returns {Promise<Object>} { requested, failed, removed } – kolik žádostí odešlo, kolik jich hub nepřijal, kolik odběrů zmizelo
*/
export const requestDue = async function ( /** @type {Object} */ db, /** @type {Object} */ config, { now, fetch: fetchImpl } )
{

	/** @type {Object} odhlašované odběry, které hub nezná (neověřené, vypršelé), nebo je nepotvrdil */
	const cleanup = await db.prepare( 'DELETE FROM websub_subscriptions WHERE wanted = 0 AND ( expires_at <= ?1 OR ( attempts >= ?2 AND next_at <= ?1 ) )' ).bind( now, MAX_UNSUBSCRIBE_ATTEMPTS ).run();

	/** @type {Object[]} */
	const due = ( await db.prepare( 'SELECT id, topic, hub, secret, wanted, attempts, next_at FROM websub_subscriptions WHERE next_at <= ?1 ORDER BY next_at, created_at LIMIT ?2' ).bind( now, MAX_REQUESTS ).all() ).results;

	/** @type {Object} */
	const result = { requested: 0, failed: 0, removed: Number( cleanup.meta?.changes ?? 0 ) };

	if ( !due.length ) {
		return result;
	}

	/** @type {Object[]} */
	const claims = await db.batch( due.map( ( row ) => db.prepare( "UPDATE websub_subscriptions SET requested_at = ?2, attempts = attempts + 1, next_at = ?3, last_error = '' WHERE id = ?1 AND next_at = ?4" )
		.bind( row.id, now, now + retryDelay( row.attempts + 1 ), row.next_at ) ) );

	/** @type {Object[]} */
	const errors = [];

	await Promise.all( due.filter( ( row, index ) => Number( claims[ index ]?.meta?.changes ?? 0 ) === 1 ).map( async ( row ) => {
		result.requested++;

		/** @type {String} */
		const error = await askHub( row, config, fetchImpl );

		if ( error !== '' ) {
			result.failed++;
			errors.push( db.prepare( 'UPDATE websub_subscriptions SET last_error = ?2 WHERE id = ?1' ).bind( row.id, error ) );
		}
	} ) );
	if ( errors.length ) {
		await db.batch( errors );
	}
	return result;
};

/**
* Žádost hubu o odběr nebo odhlášení (specifikace 5.1).
*
* @returns {Promise<String>} popis chyby, '' = hub žádost přijal (odběr pak ověří na /api/websub/<id>)
*/
const askHub = async function ( /** @type {Object} */ row, /** @type {Object} */ config, /** @type {Function} */ fetchImpl )
{

	/** @type {URLSearchParams} */
	const form = new URLSearchParams( {
		'hub.mode': row.wanted ? 'subscribe' : 'unsubscribe',
		'hub.topic': row.topic,
		'hub.callback': callbackOf( config, row.id ),
		'hub.verify': 'async', // PubSubHubbub 0.3 (hub YouTube); WebSub pole nezná a hub ho přeskočí
	} );

	if ( row.wanted ) {
		form.set( 'hub.lease_seconds', String( LEASE_SECONDS ) );
		form.set( 'hub.secret', row.secret );
	}
	try {

		/** @type {Response} */
		const response = await fetchImpl( row.hub, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'ddt-websub (domdocument-template)' },
			body: form.toString(),
			signal: AbortSignal.timeout( FETCH_TIMEOUT_MS ),
		} );

		/** @type {String} */
		const text = response.ok ? '' : detailOf( ( await response.text().catch( () => '' ) ).slice( 0, 2000 ).replace( /<[^>]*>/g, ' ' ) );

		if ( response.status === 202 || response.status === 204 ) { // 204 = starší huby: odběr ověřily hned
			await response.body?.cancel().catch( () => {} );
			return '';
		}
		await response.body?.cancel().catch( () => {} );
		return detailOf( `Hub odpověděl ${ response.status } místo 202${ text === '' ? '.' : ': ' + text }` );
	} catch ( error ) {
		return detailOf( error?.name === 'TimeoutError' ? `Hub neodpověděl do ${ FETCH_TIMEOUT_MS / 1000 } s.` : `Hub neodpověděl: ${ error?.message ?? error }` );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Hub: ověření odběru a doručení novinky

/** @returns {Response} odpověď hubu – prostý text, který prohlížeč nikdy nevykreslí jako stránku */
const textResponse = ( /** @type {String|null} */ text, /** @type {Number} */ status = 200, /** @type {Object} */ headers = {} ) => new Response( text, {
	status,
	headers: {
		'Content-Type': 'text/plain; charset=utf-8',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		'X-Robots-Tag': 'noindex',
		...headers,
	},
} );

/**
* Hub ověřuje žádost (specifikace 5.3), nebo hlásí odmítnutí (5.2).
*
* @returns {Promise<Response>}
*/
const verifySubscription = async function ( /** @type {Object} */ db, /** @type {String} */ id, /** @type {URLSearchParams} */ parameters, /** @type {Number} */ now )
{

	/** @type {String} */
	const mode = parameters.get( 'hub.mode' ) ?? '';

	/** @type {String} */
	const challenge = parameters.get( 'hub.challenge' ) ?? '';

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT id, topic, wanted, expires_at FROM websub_subscriptions WHERE id = ?1' ).bind( id ).first();

	if ( mode === 'denied' ) {
		if ( row && row.topic === parameters.get( 'hub.topic' ) ) {
			await db.prepare( 'UPDATE websub_subscriptions SET denied_at = ?2, expires_at = 0, next_at = ?3, last_error = ?4 WHERE id = ?1' )
				.bind( id, now, now + DENIED_DELAY, detailOf( 'Hub odběr odmítl' + ( parameters.get( 'hub.reason' ) ? ': ' + parameters.get( 'hub.reason' ) : '.' ) ) ).run();
		}
		return textResponse( '' );
	}
	if ( challenge === '' || challenge.length > MAX_CHALLENGE_LENGTH ) {
		return textResponse( 'Not found', 404 );
	}
	if ( mode === 'unsubscribe' ) {
		if ( row?.wanted ) {
			return textResponse( 'Not found', 404 ); // odběr trvá – odhlášení si Function nevyžádala
		}
		if ( row ) {
			await db.prepare( 'DELETE FROM websub_subscriptions WHERE id = ?1' ).bind( id ).run();
		}
		return textResponse( challenge ); // i odběr, který Function nezná (smazaná databáze) – ať ho hub zahodí
	}
	if ( mode !== 'subscribe' || !row?.wanted || row.topic !== parameters.get( 'hub.topic' ) ) {
		return textResponse( 'Not found', 404 );
	}

	/** @type {Number} */
	const leaseValue = Number( parameters.get( 'hub.lease_seconds' ) ?? '' );

	/** @type {Number} */
	const lease = Number.isInteger( leaseValue ) && leaseValue > 0 ? Math.min( leaseValue, MAX_LEASE_SECONDS ) : LEASE_SECONDS;

	/** @type {Object[]} */
	const statements = [
		db.prepare( "UPDATE websub_subscriptions SET verified_at = ?2, expires_at = ?3, next_at = ?4, attempts = 0, denied_at = 0, last_error = '' WHERE id = ?1" )
			.bind( id, now, now + lease, now + Math.max( RETRY_DELAYS[ 0 ], Math.floor( lease / 2 ) ) ),
	];

	if ( row.expires_at <= now ) {
		// nový nebo přerušený odběr – co vyšlo předtím, hub nepošle: WordPress má načíst celý feed (body = NULL)
		statements.push( db.prepare( 'INSERT OR IGNORE INTO websub_deliveries ( subscription_id, received_at, hash ) VALUES ( ?1, ?2, ?3 )' ).bind( id, now, 'verified-' + now ) );
	}
	await db.batch( statements );
	return textResponse( challenge );
};

/**
* Hub doručuje novinku (specifikace 7).
*
* @returns {Promise<Response>}
*/
const receiveDelivery = async function ( /** @type {Object} */ db, /** @type {String} */ id, /** @type {Request} */ request, /** @type {Number} */ now )
{

	/** @type {Object|null} */
	const row = await db.prepare( 'SELECT id, secret, wanted FROM websub_subscriptions WHERE id = ?1' ).bind( id ).first();

	if ( !row?.wanted ) {
		await request.body?.cancel().catch( () => {} );
		return textResponse( 'Gone', 410 ); // odběr už není – hub má přestat doručovat
	}

	/** @type {Uint8Array|null} */
	const body = await limitedBytes( request, MAX_BODY_BYTES );

	/** @returns {Promise<Object>} */
	const failed = ( /** @type {String} */ error ) => db.prepare( 'UPDATE websub_subscriptions SET last_error = ?2 WHERE id = ?1' ).bind( id, error ).run();

	if ( body === null ) {
		await failed( `Hub doručil víc než ${ MAX_BODY_BYTES } bajtů – novinka se nepřijala.` );
		return textResponse( 'Content too large', 413 );
	}
	if ( !await isSigned( body, request.headers.get( 'X-Hub-Signature' ), row.secret ) ) {
		await failed( 'Doručená novinka neměla platný podpis (X-Hub-Signature) – zahodila se.' );
		return textResponse( null, 204 ); // specifikace 7.1.1: obsah zahodit, odpověď smí být 2xx
	}

	/** @type {String|null} */
	const stored = body.length > 0 && body.length <= MAX_STORED_BYTES ? toBase64( body ) : null;

	await db.batch( [
		db.prepare( 'INSERT OR IGNORE INTO websub_deliveries ( subscription_id, received_at, content_type, body, stored, hash ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6 )' )
			.bind( id, now, ( request.headers.get( 'Content-Type' ) ?? '' ).slice( 0, 200 ), stored, stored?.length ?? 0, await hashOf( body ) ),
		db.prepare( "UPDATE websub_subscriptions SET deliveries = deliveries + 1, last_delivery_at = ?2, last_error = '' WHERE id = ?1" ).bind( id, now ),
	] );

	/** @type {Object} nejnovější novinky do limitu počtu a místa, starší ustoupí */
	const dropped = await db.prepare( `DELETE FROM websub_deliveries WHERE subscription_id = ?1 AND id NOT IN (
		SELECT id FROM (
			SELECT id, ROW_NUMBER() OVER ( ORDER BY id DESC ) AS position, SUM( stored ) OVER ( ORDER BY id DESC ) AS total FROM websub_deliveries WHERE subscription_id = ?1
		) WHERE position = 1 OR ( position <= ?2 AND total <= ?3 )
	)` ).bind( id, MAX_PENDING, MAX_PENDING_BYTES ).run();

	if ( Number( dropped.meta?.changes ?? 0 ) > 0 ) {
		await db.prepare( 'UPDATE websub_subscriptions SET dropped = dropped + ?2 WHERE id = ?1' ).bind( id, Number( dropped.meta.changes ) ).run();
	}
	return textResponse( null, 204 );
};

/**
* Pages Function pro /api/websub/<id> (functions/api/websub/[id].js) – volá ji hub, jen na hlavní adrese webu.
*
* @param {Object} options pro testy: now (sekundy)
* @returns {Promise<Response>}
*/
export const handleCallbackRequest = async function ( { request, env, params }, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const config = configOf( env ?? {} );

	/** @type {URL} */
	const url = new URL( request.url );

	/** @type {String} */
	const id = String( params?.id ?? '' );

	if ( !config || !isOwnHost( url, config ) || !ID_PATTERN.test( id ) ) {
		return textResponse( 'Not found', 404 );
	}
	if ( request.method !== 'GET' && request.method !== 'POST' ) {
		return textResponse( 'Method not allowed', 405, { Allow: 'GET, POST' } );
	}
	try {

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		return request.method === 'GET'
			? await verifySubscription( env.DB, id, url.searchParams, now )
			: await receiveDelivery( env.DB, id, request, now );
	} catch ( error ) {
		console.error( error );
		return textResponse( 'Service unavailable', 503, { 'Retry-After': '600' } ); // hub to zkusí znovu
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// WordPress: seznam odběrů a vyzvednutí novinek

/** @returns {HttpError} chyba databáze pro odpověď */
const databaseError = function ( /** @type {*} */ error )
{
	console.error( error );
	return /no such table/i.test( String( error?.message ?? error ) )
		? new HttpError( 503, ERRORS.NOT_MIGRATED, 'Tabulky pro WebSub v D1 chybí – migrace 0010_ddt_websub.sql ještě neproběhla (spustí ji workflow při nasazení).' )
		: new HttpError( 503, DASHBOARD_ERRORS.DATABASE, 'Databáze D1 neodpověděla: ' + detailOf( error ) );
};

/**
* Nevyzvednuté novinky, nejstarší první (BATCH_ITEMS, BATCH_BYTES – první vždy).
*
* @returns {Promise<Object>} { items: [ { id, topic, receivedAt, contentType, body } ], more }
*/
export const readDeliveries = async function ( /** @type {Object} */ db )
{

	/** @type {Object[]} nejdřív velikosti, ať se těla nečtou zbytečně */
	const sizes = ( await db.prepare( 'SELECT id, stored FROM websub_deliveries ORDER BY id LIMIT ?1' ).bind( BATCH_ITEMS + 1 ).all() ).results;

	/** @type {Number} */
	let count = 0;

	/** @type {Number} */
	let total = 0;

	while ( count < Math.min( sizes.length, BATCH_ITEMS ) && ( count === 0 || total + sizes[ count ].stored <= BATCH_BYTES ) ) {
		total += sizes[ count ].stored;
		count++;
	}
	if ( count === 0 ) {
		return { items: [], more: false };
	}

	/** @type {Object[]} */
	const rows = ( await db.prepare( 'SELECT deliveries.id, topic, received_at, content_type, body FROM websub_deliveries AS deliveries JOIN websub_subscriptions AS subscriptions ON subscriptions.id = subscription_id WHERE deliveries.id <= ?1 ORDER BY deliveries.id' )
		.bind( sizes[ count - 1 ].id ).all() ).results;

	return {
		items: rows.map( ( row ) => ( { id: row.id, topic: row.topic, receivedAt: isoTime( row.received_at ), contentType: row.content_type, body: row.body } ) ),
		more: sizes.length > count,
	};
};

/**
* Pages Function pro /api/websub/queue (functions/api/websub/queue.js) – jen s tokenem podepsaným WordPressem. Volá ji proces na
* pozadí WordPressu (\FUNCTIONS\WEBSUB\exchange()) na *.pages.dev.
*
* @param {Object} options pro testy: now (sekundy), fetch (žádosti hubům)
* @returns {Promise<Response>}
*/
export const handleQueueRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	try {
		if ( request.method !== 'GET' && request.method !== 'POST' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST' } );
		}

		/** @type {RegExpMatchArray|null} */
		const bearer = ( request.headers.get( 'Authorization' ) ?? '' ).match( /^Bearer\s+(\S+)$/i );

		if ( !bearer ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		await verifySignedToken( bearer[ 1 ], env?.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, now, TOKEN_SCOPE );

		/** @type {Object|null} */
		const config = configOf( env ?? {} );

		if ( !config ) {
			throw new HttpError( 404, ERRORS.NOT_CONFIGURED, 'Odběr novinek (WebSub) na webu není zapnutý – nasazení nemá proměnnou WEBSUB_ORIGIN (zapíše ji export se zapnutou volbou „Přijímat novinky zpřátelených webů (WebSub)“).' );
		}
		if ( !env.DB ) {
			throw new HttpError( 500, DASHBOARD_ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu).' );
		}

		/** @type {Object} */
		let data = {};

		if ( request.method === 'POST' ) {

			/** @type {Uint8Array|null} */
			const body = await limitedBytes( request, MAX_REQUEST_BYTES );

			try {
				data = body === null ? null : JSON.parse( new TextDecoder().decode( body ) );
			} catch {
				data = null;
			}
			if ( !data || typeof data !== 'object' || Array.isArray( data )
				|| ( data.subscriptions !== undefined && !Array.isArray( data.subscriptions ) )
				|| ( data.acknowledge !== undefined && ( !Array.isArray( data.acknowledge ) || data.acknowledge.length > MAX_ACKNOWLEDGED || !data.acknowledge.every( Number.isSafeInteger ) ) ) ) {
				throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Požadavek nemá tvar { subscriptions: [ { topic, hub } ], acknowledge: [ id ] }.' );
			}
		}

		/** @type {Object[]} */
		let rejected = [];

		/** @type {Object} */
		let deliveries;

		/** @type {Object[]} */
		let rows;

		try {
			if ( data.acknowledge?.length ) {
				await env.DB.prepare( 'DELETE FROM websub_deliveries WHERE id IN ( SELECT value FROM json_each( ?1 ) )' ).bind( JSON.stringify( data.acknowledge ) ).run();
			}
			if ( data.subscriptions ) {
				rejected = await syncSubscriptions( env.DB, config, data.subscriptions, now );
				await requestDue( env.DB, config, { now, fetch: options.fetch ?? fetch } );
			}
			deliveries = await readDeliveries( env.DB );
			rows = ( await env.DB.prepare( 'SELECT * FROM websub_subscriptions WHERE wanted = 1 ORDER BY topic' ).all() ).results;
		} catch ( error ) {
			throw databaseError( error );
		}
		return json( {
			version: RESPONSE_VERSION,
			generatedAt: isoTime( now ),
			origin: config.origin,
			subscriptions: [ ...rows.map( ( row ) => subscriptionOf( row, now ) ), ...rejected ],
			...deliveries,
		} );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Workflow: obnovení odběrů

/**
* Pages Function pro POST /api/websub/renew (functions/api/websub/renew.js) – volá ji workflow .github/workflows/websub-renewal.yml.
* Tajemství nepotřebuje: hubům pošle jen žádosti, které jsou podle D1 na řadě, opakované volání nic neudělá a odpověď má
* jen počty (žádné adresy feedů).
*
* @param {Object} options pro testy: now (sekundy), fetch (žádosti hubům)
* @returns {Promise<Response>}
*/
export const handleRenewRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{

	/** @returns {Response} */
	const respond = ( /** @type {Object} */ data, /** @type {Number} */ status = 200, /** @type {Object} */ headers = {} ) => new Response( JSON.stringify( data ), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', ...headers },
	} );

	if ( request.method !== 'POST' ) {
		return respond( { error: DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, message: 'Obnovení odběrů se spouští požadavkem POST.' }, 405, { Allow: 'POST' } );
	}

	/** @type {Object|null} */
	const config = configOf( env ?? {} );

	if ( !config ) {
		return respond( { error: ERRORS.NOT_CONFIGURED, message: 'Odběr novinek (WebSub) na webu není zapnutý – nasazení nemá proměnnou WEBSUB_ORIGIN.' }, 404 );
	}
	if ( !isOwnHost( new URL( request.url ), config ) ) {
		return respond( { error: ERRORS.WRONG_HOST, message: `Obnovení odběrů běží jen na adrese ${ config.origin }/${ API_PATH }/renew.` }, 403 );
	}
	if ( !env.DB ) {
		return respond( { error: DASHBOARD_ERRORS.SERVER_MISCONFIGURED, message: 'Chybí vazba DB na databázi D1 ve wrangler.toml.' }, 500 );
	}
	try {

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		/** @type {Number} */
		const lastSync = Number( await env.DB.prepare( 'SELECT value FROM websub_state WHERE key = ?1' ).bind( STATE.LAST_SYNC ).first( 'value' ) ?? 0 );

		/** @type {Boolean} */
		const stale = lastSync < now - STALE_SECONDS;

		/** @type {Object} */
		const result = stale ? { requested: 0, failed: 0, removed: 0 } : await requestDue( env.DB, config, { now, fetch: options.fetch ?? fetch } );

		/** @type {Object|null} */
		const counts = ( await env.DB.batch( [
			env.DB.prepare( 'SELECT COUNT(*) AS wanted, SUM( expires_at > ?1 ) AS active, SUM( next_at <= ?1 ) AS due, ( SELECT COUNT(*) FROM websub_deliveries ) AS pending FROM websub_subscriptions WHERE wanted = 1' ).bind( now ),
			stateStatement( env.DB, STATE.LAST_RENEW, now ),
		] ) )[ 0 ].results[ 0 ];

		return respond( {
			version: RESPONSE_VERSION,
			stale,
			lastSyncAt: lastSync > 0 ? isoTime( lastSync ) : '',
			subscriptions: Number( counts?.wanted ?? 0 ),
			active: Number( counts?.active ?? 0 ),
			...result,
			remaining: stale ? 0 : Number( counts?.due ?? 0 ),
			pending: Number( counts?.pending ?? 0 ),
		} );
	} catch ( error ) {

		/** @type {HttpError} */
		const failure = databaseError( error );

		return respond( { error: failure.code, message: failure.message }, failure.status );
	}
};
