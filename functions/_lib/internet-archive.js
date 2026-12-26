/**
* [2026-12-23] Internet Archive (Wayback Machine) pro statický web (šablona domdocument-template) – dvě věci:
*
* 1. Archivace po nasazení (Save Page Now 2): POST /api/internet-archive (functions/api/internet-archive.js) volá workflow
*    .github/workflows/internet-archive.yml skriptem .site-checks/internet-archive-save.mjs. Jedno volání:
*    - synchronizace (syncPages()): přečte internet-archive/pages.json z právě nasazeného webu (env.ASSETS; zapisuje ho export,
*      \FUNCTIONS\INTERNET_ARCHIVE\exportManifest()) a porovná ho s tabulkou ia_pages: nová stránka a stránka s jinou verzí
*      (čas úpravy) jde do fronty, stránka, která v seznamu není, se zapomene. Úplně první běh se zapnutou volbou „jen nové
*      a upravené“ (options.existing = false) stávající stránky jen zapíše (skipped) – po zapnutí volby „i dosavadní obsah“
*      se zařadí do fronty. Otisk zpracovaného seznamu se pamatuje, další volání tabulku stránek nečte.
*    - stav rozběhnutých úloh (checkPending()): jeden dotaz na /save/status pro nejvýš STATUS_BATCH úloh; hotová = done
*      s časem kopie v archivu, chyba = znovu s odkladem (RETRY_BASE_SECONDS × 2^pokus) nebo konec (FINAL_ERRORS,
*      MAX_ATTEMPTS). Úloha bez výsledku po PENDING_TIMEOUT se bere jako nepovedený pokus (archiv stav drží asi hodinu).
*    - odeslání (submitNext()): nejvýš jedna stránka za SUBMIT_INTERVAL_SECONDS (archiv dovolí přihlášenému účtu 7 zachycení
*      za minutu) – místo si volání zamkne v ia_state, takže ani souběžná volání limit nepřekročí. Nejdřív naposledy upravené
*      stránky, dosavadní obsah po nich. Odmítnuté klíče, limit účtu a nedostupný archiv zastaví odesílání (stop), stránka se
*      vrátí do fronty bez započítaného pokusu; limit a výpadek navíc odloží další odeslání (paused_until).
*    Bez tokenu (jako /api/webmention-send): Function archivuje jen to, co uvádí nasazený seznam z exportu, a každou verzi
*    stránky jednou – cizí volání nemůže poslat nic navíc, jen udělá dřív práci workflow. Běží jen na hlavní adrese webu
*    (origin ze seznamu), na *.pages.dev ne.
*
* 2. Pro WordPress (nástroj Nástroje → Internet Archive, js/modules/admin-tool-internet-archive.mjs): /api/dashboard/
*    internet-archive (functions/api/dashboard/internet-archive.js) s tokenem podepsaným WordPressem (scope TOKEN_SCOPE,
*    nejvýš TOKEN_MAX_TTL, údaj ACTION_CLAIM):
*    GET   (action status) stav klíčů a účtu archive.org (/save/status/user), seznamu na nasazeném webu a archivace v D1
*          (počty, posledních RECENT_LIMIT výsledků, vzdané stránky) – buildStatus().
*    POST  (action check) kontrola nejvýš CHECK_BATCH vnějších odkazů z článků: tělo { links: [ { url, timestamp } ] } musí mít
*          otisk SHA-256 z údaje tokenu (WordPress ho podepsal – token nejde použít pro jiné adresy). Odkaz se stáhne
*          (GET, přesměrování ručně, nejvýš MAX_REDIRECTS), mrtvý (404, 410, nedostupný server) a nejistý (401, 403, 429, 5xx,
*          vypršení) dostane nejbližší kopii z Wayback Availability API k času timestamp (RRRRMMDD – kdy článek odkaz
*          dostal) – checkLinks().
*
* Klíče: tajné proměnné projektu Pages ACCESS_KEY_SECRET a SECRET_KEY_SECRET (archive.org → účet → S3 API keys,
* https://archive.org/account/s3.php), hlavička Authorization: LOW přístupový:tajný. WordPress je nezná a do databáze
* WordPressu (ta jde do gitu) se nedostanou.
*
* Limity bezplatného tarifu (Workers Free: 50 podrequestů – i přesměrování –, 50 dotazů D1 a ~10 ms CPU na volání): jeden
* dotaz na stav, jedno odeslání a pár příkazů D1 na volání; kontrola odkazů nejvýš 6 × (1 + MAX_REDIRECTS + 2) = 36
* podrequestů.
*
* API (ověřeno 23. 12. 2026): Save Page Now 2 – docs.google.com/document/d/1Nsv52MvSjbLb2PCpHlat0gkzw0EvtSgpKHu4mk0MnrA,
* Wayback Availability JSON API – archive.org/help/wayback_api.php.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Konstanty odpovídají \VARS\INTERNET_ARCHIVE ve functions.php šablony.
* Testy: .site-checks/internet-archive.test.mjs. Popis: functions/README.md, „Internet Archive (archivace a mrtvé odkazy)“.
*/

import { ERRORS as DASHBOARD_ERRORS, HttpError, json, verifySignedToken, wordpressClaims } from './dashboard.js';
import { limitedText, nowSeconds, urlOf } from './mentions.js';
import { isPublicHost } from './webmention-send.js';

/** @type {String} seznam stránek z exportu (\VARS\INTERNET_ARCHIVE::MANIFEST_FILE) */
export const MANIFEST_FILE = 'internet-archive/pages.json';

/** @type {Number} verze seznamu, kterou Function zná (\VARS\INTERNET_ARCHIVE::MANIFEST_VERSION) */
export const MANIFEST_VERSION = 1;

/** @type {String} trasa archivace (\VARS\INTERNET_ARCHIVE::SAVE_PATH) */
export const SAVE_PATH = 'api/internet-archive';

/** @type {Number} verze odpovědí (\VARS\INTERNET_ARCHIVE::RESPONSE_VERSION) */
export const RESPONSE_VERSION = 1;

/** @type {String} tajná proměnná: přístupový klíč S3 API archive.org (\VARS\INTERNET_ARCHIVE::ACCESS_KEY_SECRET) */
export const ACCESS_KEY_SECRET = 'INTERNET_ARCHIVE_ACCESS_KEY';

/** @type {String} tajná proměnná: tajný klíč S3 API archive.org (\VARS\INTERNET_ARCHIVE::SECRET_KEY_SECRET) */
export const SECRET_KEY_SECRET = 'INTERNET_ARCHIVE_SECRET_KEY';

/** @type {String} scope tokenu WordPressu (\VARS\INTERNET_ARCHIVE::TOKEN_SCOPE) – token nástěnky tu neplatí a naopak */
export const TOKEN_SCOPE = 'ddt-internet-archive';

/** @type {Number} s – nejdelší přijatá platnost tokenu (\VARS\INTERNET_ARCHIVE::TOKEN_TTL) */
export const TOKEN_MAX_TTL = 120;

/** @type {String} údaj tokenu: { action, sha256?, count? } (\VARS\INTERNET_ARCHIVE::ACTION_CLAIM) */
export const ACTION_CLAIM = 'internetArchive';

/** @type {Object} akce tokenu (\VARS\INTERNET_ARCHIVE::ACTION_…) */
export const ACTIONS = Object.freeze( {
	STATUS: 'status',
	CHECK: 'check',
} );

/** @type {String} */
export const SAVE_URL = 'https://web.archive.org/save';

/** @type {String} */
export const STATUS_URL = 'https://web.archive.org/save/status';

/** @type {String} stav účtu: { available, processing } */
export const USER_STATUS_URL = 'https://web.archive.org/save/status/user';

/** @type {String} */
export const AVAILABILITY_URL = 'https://archive.org/wayback/available';

/** @type {RegExp} adresa kopie ve Wayback Machine (jen ta se vrací WordPressu a jen ji WordPress dosadí do článku) */
export const WAYBACK_COPY_PATTERN = /^https:\/\/web\.archive\.org\/web\/(\d{14})\/(https?:\/\/.+)$/;

/** @type {Number} s mezi dvěma odesláními (archiv dovolí přihlášenému účtu 7 zachycení za minutu) */
export const SUBMIT_INTERVAL_SECONDS = 10;

/** @type {Number} úloh na jeden dotaz na stav (odpověď s vloženými soubory stránky má desítky kB na úlohu) */
export const STATUS_BATCH = 5;

/** @type {Number} s – úloha bez výsledku tak dlouho po odeslání = nepovedený pokus (archiv stav úlohy drží asi hodinu) */
export const PENDING_TIMEOUT = 3600;

/** @type {Number} pokusů o jednu verzi stránky, pak konec (s odklady 1, 2 a 4 hodiny) */
export const MAX_ATTEMPTS = 4;

/** @type {Number} s – první odklad po chybě (další dvojnásobné) */
export const RETRY_BASE_SECONDS = 3600;

/** @type {Number} s – nejdelší odklad */
export const RETRY_MAX_SECONDS = 86400;

/** @type {Object} s – odklad dalšího odeslání po chybě, která se týká celého účtu nebo archivu */
export const PAUSES = Object.freeze( {
	SESSION: 120, // error:user-session-limit – účtu běží moc úloh najednou
	RATE: 600, // HTTP 429
	UNAVAILABLE: 600, // archiv neodpovídá, 5xx
	QUOTA: 21600, // denní limity účtu (zachycení, objem dat)
} );

/** @type {Number} změněných stránek na jedno volání (první běh zapíše všechny) */
export const MAX_CHANGES = 500;

/** @type {Number} výsledků v ia_log (starší se mažou) */
export const LOG_LIMIT = 500;

/** @type {Number} výsledků v odpovědi GET pro WordPress */
export const RECENT_LIMIT = 30;

/** @type {Number} vzdaných stránek v odpovědi GET pro WordPress */
export const FAILED_LIMIT = 20;

/** @type {Number} odkazů na jednu kontrolu (\VARS\INTERNET_ARCHIVE::CHECK_BATCH) */
export const CHECK_BATCH = 6;

/** @type {Number} přesměrování, která kontrola odkazu sleduje */
export const MAX_REDIRECTS = 3;

/** @type {Number} ms na jeden požadavek kontroly odkazu */
export const CHECK_TIMEOUT_MS = 10000;

/** @type {Number} ms na požadavek do archivu */
export const FETCH_TIMEOUT_MS = 20000;

/** @type {Number} bajtů těla kontroly odkazů */
const MAX_CHECK_BODY_BYTES = 32 * 1024;

/** @type {Number} bajtů seznamu z webu (deset tisíc stránek je kolem 1 MB) */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** @type {Number} bajtů odpovědi archivu */
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** @type {Number} bajtů JSON v jednom hromadném příkazu D1 (víc = další příkaz) */
const STATEMENT_JSON_BYTES = 256 * 1024;

/** @type {Number} znaků popisu výsledku a chyby */
const DETAIL_LIMIT = 300;

/** @type {String} */
const USER_AGENT = 'domdocument-template-internet-archive';

/** @type {String} User-Agent kontroly odkazů (některé weby neznámé programy odmítají – výsledek je pak „nejistý“) */
export const LINK_USER_AGENT = 'Mozilla/5.0 (compatible; domdocument-template-linkcheck)';

/** @type {String} */
const LINK_ACCEPT = 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8';

/** @type {Object} stav stránky v ia_pages */
export const STATES = Object.freeze( {
	QUEUED: 'queued',
	PENDING: 'pending',
	DONE: 'done',
	FAILED: 'failed',
	SKIPPED: 'skipped',
} );

/** @type {Object} výsledky v ia_log a v odpovědi */
export const RESULTS = Object.freeze( {
	SAVED: 'saved',
	RETRY: 'retry',
	FAILED: 'failed',
} );

/** @type {Object} klíče ia_state */
export const STATE = Object.freeze( {
	INITIALIZED: 'initialized',
	MANIFEST_HASH: 'manifest_hash',
	LAST_SYNC: 'last_sync_at',
	LAST_SUBMIT: 'last_submit_at',
	PAUSED_UNTIL: 'paused_until',
	PAUSE_REASON: 'pause_reason',
} );

/** @type {Object} výsledek kontroly odkazu (\VARS\INTERNET_ARCHIVE::LINK_…) */
export const LINK_STATES = Object.freeze( {
	OK: 'ok',
	DEAD: 'dead', // 404, 410, server neexistuje nebo nepřijímá spojení
	UNCERTAIN: 'uncertain', // server kontrolu odmítl (401, 403, 429), chyba serveru, vypršení, smyčka přesměrování
	SKIPPED: 'skipped', // neplatná adresa nebo adresa mimo veřejný internet
} );

/** @type {Object} kódy chyb (texty má WordPress, \FUNCTIONS\INTERNET_ARCHIVE\getTexts()) */
export const ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured', // nasazený web nemá MANIFEST_FILE – archivace ve WordPressu vypnutá
	METHOD: 'method-not-allowed',
	WRONG_HOST: 'wrong-host',
	MANIFEST: 'manifest', // seznam je neplatný nebo příliš velký
	DATABASE: 'database', // D1 nedostupná nebo bez migrace 0014
	SERVER_MISCONFIGURED: 'server-misconfigured', // chybí vazba DB nebo ASSETS
	KEYS_MISSING: 'internet-archive-keys-missing',
	KEYS_FORMAT: 'internet-archive-keys-format',
	KEYS_INVALID: 'internet-archive-keys-invalid', // archive.org klíče odmítl
	RATE_LIMITED: 'internet-archive-rate-limited',
	QUOTA: 'internet-archive-quota',
	UNAVAILABLE: 'internet-archive-unavailable',
	NO_ACTION: 'no-action',
	BODY: 'invalid-body',
} );

/** @type {Set<String>} chyby úlohy, které se neopakují (stránka nejde zachytit, ani když se zkusí znovu) */
export const FINAL_ERRORS = new Set( [
	'error:bad-request',
	'error:blocked',
	'error:blocked-url',
	'error:filesize-limit',
	'error:ftp-access-denied',
	'error:http-version-not-supported',
	'error:invalid-url-syntax',
	'error:method-not-allowed',
	'error:network-authentication-required',
	'error:no-access',
	'error:not-found',
	'error:not-implemented',
	'error:too-many-redirects',
	'error:unauthorized', // ve stavu úlohy: stránka chce přihlášení (při odeslání by to byly klíče – submitNext())
] );

/** @type {Set<String>} chyby limitu celého účtu – odeslání se odloží o PAUSES.QUOTA */
export const QUOTA_ERRORS = new Set( [ 'error:bandwidth-limit-exceeded', 'error:max-daily-bandwidth', 'error:max-daily-bandwidth-from-ip', 'error:blocked-client-ip' ] );

/** @type {Set<String>} adresy lokálního vývoje (wrangler pages dev) */
const LOCAL_HOSTNAMES = new Set( [ 'localhost', '127.0.0.1', '[::1]' ] );

// -----------------------------------------------------------------------------------------------------------------------------
// Pomocné

/** @returns {String} text zkrácený na DETAIL_LIMIT znaků, bez zalomení */
const detailOf = ( /** @type {*} */ value ) => String( value?.message ?? value ?? '' ).replace( /\s+/g, ' ' ).trim().slice( 0, DETAIL_LIMIT );

/** @returns {Number} s odkladu po pokusu attempts (1 = první nepovedený) */
export const retryDelay = ( /** @type {Number} */ attempts ) => Math.min( RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.max( 0, attempts - 1 ) );

/** @returns {Promise<String>} otisk SHA-256 textu (hex) */
export const sha256Hex = async ( /** @type {String} */ text ) => [ ...new Uint8Array( await crypto.subtle.digest( 'SHA-256', new TextEncoder().encode( text ) ) ) ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );

/** @returns {Object} příkaz D1: hodnota stavu */
const stateStatement = ( /** @type {Object} */ db, /** @type {String} */ key, /** @type {String} */ value, /** @type {Number} */ now ) => db.prepare(
	'INSERT INTO ia_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( key ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
).bind( key, value, now );

/** @returns {Promise<Map<String, String>>} ia_state */
const readState = async ( /** @type {Object} */ db ) => new Map( ( await db.prepare( 'SELECT key, value FROM ia_state' ).all() ).results.map( ( row ) => [ row.key, row.value ] ) );

/** @returns {Boolean} chybí tabulky (migrace neproběhla)? */
const isMissingTable = ( /** @type {*} */ error ) => /no such table/i.test( String( error?.message ?? error ) );

/**
* Hromadné příkazy přes json_each(): položky rozdělené tak, aby JSON jednoho příkazu měl nejvýš STATEMENT_JSON_BYTES.
*
* @returns {Object[]} příkazy
*/
const bulkStatements = function ( /** @type {Object} */ db, /** @type {String} */ sql, /** @type {Array} */ items, /** @type {Array} */ extra = [] )
{

	/** @type {Object[]} */
	const statements = [];

	/** @type {Array} */
	let chunk = [];

	/** @type {Number} */
	let size = 0;

	for ( const item of items ) {

		/** @type {Number} */
		const itemSize = JSON.stringify( item ).length + 1;

		if ( chunk.length && size + itemSize > STATEMENT_JSON_BYTES ) {
			statements.push( db.prepare( sql ).bind( JSON.stringify( chunk ), ...extra ) );
			chunk = [];
			size = 0;
		}
		chunk.push( item );
		size += itemSize;
	}
	if ( chunk.length ) {
		statements.push( db.prepare( sql ).bind( JSON.stringify( chunk ), ...extra ) );
	}
	return statements;
};

/**
* Klíče archive.org z tajných proměnných. Chyby, které jdou poznat bez archivu: chybějící proměnná, dvojtečka (do jedné
* proměnné se vložila dvojice „přístupový:tajný“), mezery a jiné znaky, které klíč nemá, stejná hodnota v obou.
*
* @returns {Object} { ok, access (je ACCESS_KEY_SECRET), secret (je SECRET_KEY_SECRET), authorization ('' = nejde), code, message }
*/
export const keysOf = function ( /** @type {Object} */ env )
{

	/** @type {String} */
	const access = String( env?.[ ACCESS_KEY_SECRET ] ?? '' ).trim();

	/** @type {String} */
	const secret = String( env?.[ SECRET_KEY_SECRET ] ?? '' ).trim();

	/** @type {Object} */
	const result = { ok: false, access: access !== '', secret: secret !== '', authorization: '', code: '', message: '' };

	/** @type {String[]} */
	const missing = [ ...( access === '' ? [ ACCESS_KEY_SECRET ] : [] ), ...( secret === '' ? [ SECRET_KEY_SECRET ] : [] ) ];

	if ( missing.length ) {
		return { ...result, code: ERRORS.KEYS_MISSING, message: `V projektu Pages chybí tajná proměnná ${ missing.join( ' a ' ) } (klíče S3 API z https://archive.org/account/s3.php).` };
	}
	for ( const [ name, value ] of [ [ ACCESS_KEY_SECRET, access ], [ SECRET_KEY_SECRET, secret ] ] ) {
		if ( value.includes( ':' ) ) {
			return { ...result, code: ERRORS.KEYS_FORMAT, message: `${ name } obsahuje dvojtečku – patří do ní jen jeden klíč (${ name === ACCESS_KEY_SECRET ? '„Your S3 access key“' : '„Your S3 secret key“' }), ne dvojice „přístupový:tajný“.` };
		}
		if ( !/^[\x21-\x7e]{1,200}$/.test( value ) ) {
			return { ...result, code: ERRORS.KEYS_FORMAT, message: `${ name } obsahuje mezery nebo znaky, které klíč archive.org nemá – zkopírujte ho znovu z https://archive.org/account/s3.php.` };
		}
	}
	if ( access === secret ) {
		return { ...result, code: ERRORS.KEYS_FORMAT, message: `${ ACCESS_KEY_SECRET } a ${ SECRET_KEY_SECRET } mají stejnou hodnotu – do první patří „Your S3 access key“, do druhé „Your S3 secret key“.` };
	}
	return { ...result, ok: true, authorization: `LOW ${ access }:${ secret }` };
};

/**
* Požadavek do archivu: JSON odpověď (Accept: application/json), formulář v těle u POST.
*
* @returns {Promise<Object>} { status (0 = bez odpovědi), data (JSON nebo null), detail (text chyby) }
*/
const archiveRequest = async function ( /** @type {String} */ url, { method = 'GET', form = null, authorization = '', fetch: fetchImpl = fetch, timeout = FETCH_TIMEOUT_MS } = {} )
{

	/** @type {Object} */
	const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT };

	if ( authorization !== '' ) {
		headers.Authorization = authorization;
	}
	if ( form ) {
		headers[ 'Content-Type' ] = 'application/x-www-form-urlencoded';
	}

	/** @type {Response} */
	let response;

	try {
		response = await fetchImpl( url, { method, headers, body: form ? new URLSearchParams( form ).toString() : undefined, signal: AbortSignal.timeout( timeout ) } );
	} catch ( error ) {
		return { status: 0, data: null, detail: error?.name === 'TimeoutError' ? `archiv neodpověděl do ${ timeout / 1000 } s` : `archiv nedostupný (${ detailOf( error ) })` };
	}

	/** @type {String} */
	const text = await limitedText( response, MAX_RESPONSE_BYTES, true ) ?? '';

	/** @type {*} */
	let data = null;

	try {
		data = JSON.parse( text );
	} catch {
		data = null;
	}
	return { status: response.status, data, detail: data !== null ? detailOf( data?.message ?? '' ) : detailOf( text.replace( /<[^<>]*>/g, ' ' ) ) };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Seznam z exportu

/**
* Seznam z exportu: { version, origin, options: { outlinks, existing }, pages: [ { url, version } ] }. Stránky mimo web, bez
* verze a opakované se vynechají.
*
* @returns {Object} { origin, host, outlinks, existing, pages: Map( url → version ) } – vyhodí chybu
*/
export const manifestOf = function ( /** @type {String} */ text )
{

	/** @type {*} */
	let data = null;

	try {
		data = JSON.parse( text );
	} catch {
		// níže
	}

	/** @type {URL|null} */
	let origin = null;

	try {
		origin = new URL( data?.origin );
	} catch {
		// níže
	}
	if ( data?.version !== MANIFEST_VERSION || !origin || origin.origin !== data.origin || !data.options || typeof data.options !== 'object' || !Array.isArray( data.pages ) ) {
		throw new Error( `${ MANIFEST_FILE } má neznámou verzi nebo tvar – web je potřeba znovu exportovat.` );
	}

	/** @type {Map<String, String>} */
	const pages = new Map();

	for ( const item of data.pages ) {

		/** @type {URL|null} */
		const url = urlOf( item?.url );

		if ( !url || url.origin !== origin.origin || typeof item.version !== 'string' || item.version === '' || item.version.length > 100 || pages.has( url.href ) ) {
			continue;
		}
		pages.set( url.href, item.version );
	}
	return { origin: origin.origin, host: origin.host, outlinks: data.options.outlinks === true, existing: data.options.existing === true, pages };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Synchronizace se seznamem z exportu

/**
* Porovná seznam z exportu s ia_pages a změny zařadí do fronty.
*
* @param {Object} options { manifest (manifestOf()), hash (otisk textu seznamu), now, maxChanges }
* @returns {Promise<Object>} { added, changed, requeued, removed, skipped, initialized, pending, unchanged }
*/
export const syncPages = async function ( /** @type {Object} */ db, { manifest, hash, now = nowSeconds(), maxChanges = MAX_CHANGES } )
{

	/** @type {Object} */
	const summary = { added: 0, changed: 0, requeued: 0, removed: 0, skipped: 0, initialized: false, pending: 0, unchanged: false };

	/** @type {Map<String, String>} */
	const state = await readState( db );

	if ( hash !== '' && state.get( STATE.MANIFEST_HASH ) === hash ) {
		summary.unchanged = true; // seznam už je celý zpracovaný – tabulka stránek se nečte
		return summary;
	}

	/** @type {Map<String, Object>} */
	const known = new Map( ( await db.prepare( 'SELECT url, version, state FROM ia_pages' ).all() ).results.map( ( row ) => [ row.url, row ] ) );

	/** @type {Boolean} první běh – bez archivace dosavadního obsahu stávající stránky jen zapsat */
	const initializing = !state.has( STATE.INITIALIZED );

	/** @type {Object[]} změny v pořadí seznamu, smazané stránky nakonec */
	const changes = [];

	for ( const [ url, version ] of manifest.pages ) {

		/** @type {Object|undefined} */
		const row = known.get( url );

		if ( !row ) {
			changes.push( { kind: initializing && !manifest.existing ? 'skipped' : 'added', url, version } );
		} else if ( row.version !== version ) {
			changes.push( { kind: 'changed', url, version } ); // i zapsaná stávající stránka – upravená se archivuje
		} else if ( row.state === STATES.SKIPPED && manifest.existing ) {
			changes.push( { kind: 'requeued', url, version } ); // volba „i dosavadní obsah“ zapnutá později
		}
	}
	for ( const url of known.keys() ) {
		if ( !manifest.pages.has( url ) ) {
			changes.push( { kind: 'removed', url } );
		}
	}

	/** @type {Object[]} první běh zapíše všechno, jinak nejvýš maxChanges */
	const batch = initializing ? changes : changes.slice( 0, maxChanges );

	/** @type {Object[]} */
	const statements = [];

	for ( const [ kinds, pageState ] of [ [ [ 'added', 'changed', 'requeued' ], STATES.QUEUED ], [ [ 'skipped' ], STATES.SKIPPED ] ] ) {
		statements.push( ...bulkStatements(
			db,
			'INSERT INTO ia_pages ( url, version, state, job_id, attempts, next_at, detail, updated_at ) SELECT json_extract( value, \'$.u\' ), json_extract( value, \'$.v\' ), ?2, \'\', 0, ?3, \'\', ?3 FROM json_each( ?1 ) WHERE true ON CONFLICT ( url ) DO UPDATE SET version = excluded.version, state = excluded.state, job_id = \'\', attempts = 0, next_at = excluded.next_at, detail = \'\', updated_at = excluded.updated_at',
			batch.filter( ( change ) => kinds.includes( change.kind ) ).map( ( change ) => ( { u: change.url, v: change.version } ) ),
			[ pageState, now ]
		) );
	}
	statements.push( ...bulkStatements( db, 'DELETE FROM ia_pages WHERE url IN ( SELECT value FROM json_each( ?1 ) )', batch.filter( ( change ) => change.kind === 'removed' ).map( ( change ) => change.url ) ) );
	if ( initializing ) {
		statements.push( db.prepare( 'INSERT OR IGNORE INTO ia_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 )' ).bind( STATE.INITIALIZED, String( now ), now ) );
	}
	summary.pending = changes.length - batch.length;
	if ( summary.pending === 0 && hash !== '' ) {
		statements.push( stateStatement( db, STATE.MANIFEST_HASH, hash, now ) );
	}
	statements.push( stateStatement( db, STATE.LAST_SYNC, String( now ), now ) );
	await db.batch( statements );

	summary.initialized = initializing;
	for ( const change of batch ) {
		summary[ change.kind ]++;
	}
	return summary;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Stav rozběhnutých úloh

/**
* Zeptá se archivu na stav nejstarších rozběhnutých úloh a zapíše výsledky.
*
* @param {Object} options { authorization, now, fetch, limit }
* @returns {Promise<Object>} { saved, retry, failed, waiting, results: [ { url, result, capturedAt, detail, attempts } ] }
*/
export const checkPending = async function ( /** @type {Object} */ db, { authorization, now = nowSeconds(), fetch: fetchImpl = fetch, limit = STATUS_BATCH } )
{

	/** @type {Object} */
	const summary = { saved: 0, retry: 0, failed: 0, waiting: 0, results: [] };

	/** @type {Object[]} */
	const { results: rows } = await db.prepare( 'SELECT url, version, job_id, attempts, submitted_at FROM ia_pages WHERE state = ?1 ORDER BY submitted_at, url LIMIT ?2' ).bind( STATES.PENDING, limit ).all();

	if ( !rows.length ) {
		return summary;
	}

	/** @type {Function} úloha bez výsledku příliš dlouho (nebo volání skončilo dřív, než archiv úlohu založil) */
	const isLost = ( row ) => row.job_id === '' ? row.submitted_at < now - 120 : row.submitted_at < now - PENDING_TIMEOUT;

	/** @type {Object[]} */
	const asked = rows.filter( ( row ) => row.job_id !== '' && !isLost( row ) );

	/** @type {Map<String, Object>} */
	const statuses = new Map();

	if ( asked.length ) {

		/** @type {Object} */
		const reply = await archiveRequest( STATUS_URL, { method: 'POST', form: { job_ids: asked.map( ( row ) => row.job_id ).join( ',' ) }, authorization, fetch: fetchImpl } );

		for ( const item of Array.isArray( reply.data ) ? reply.data : ( reply.data && typeof reply.data === 'object' ? [ reply.data ] : [] ) ) {
			if ( typeof item?.job_id === 'string' ) {
				statuses.set( item.job_id, item );
			}
		}
	}

	/** @type {Object[]} */
	const statements = [];

	/** @type {Object[]} */
	const logged = [];

	for ( const row of rows ) {

		/** @type {Object|undefined} */
		const status = statuses.get( row.job_id );

		/** @type {Object|null} */
		let outcome = null;

		if ( isLost( row ) ) {
			outcome = { final: false, detail: 'Výsledek úlohy Save Page Now se nepodařilo zjistit (archiv stav drží asi hodinu).' };
		} else if ( status?.status === 'success' ) {

			/** @type {String} */
			const capturedAt = /^\d{14}$/.test( String( status.timestamp ?? '' ) ) ? String( status.timestamp ) : '';

			statements.push( db.prepare( 'UPDATE ia_pages SET state = ?2, job_id = \'\', archived_version = version, captured_at = ?3, detail = \'\', updated_at = ?4 WHERE url = ?1 AND job_id = ?5' ).bind( row.url, STATES.DONE, capturedAt, now, row.job_id ) );
			logged.push( { u: row.url, r: RESULTS.SAVED, c: capturedAt, d: '' } );
			summary.saved++;
			summary.results.push( { url: row.url, result: RESULTS.SAVED, capturedAt, detail: '', attempts: row.attempts } );
			continue;
		} else if ( status?.status === 'error' ) {

			/** @type {String} */
			const code = String( status.status_ext ?? '' );

			outcome = { final: FINAL_ERRORS.has( code ), detail: detailOf( [ code, detailOf( status.message ?? '' ) ].filter( ( part ) => part !== '' ).join( ': ' ) ) || 'chyba archivu' };
		} else {
			summary.waiting++; // zatím běží (nebo archiv odpověď nedal – zkusí se příště)
			continue;
		}

		/** @type {Boolean} */
		const giveUp = outcome.final || row.attempts >= MAX_ATTEMPTS;

		/** @type {String} */
		const result = giveUp ? RESULTS.FAILED : RESULTS.RETRY;

		statements.push( giveUp
			? db.prepare( 'UPDATE ia_pages SET state = ?2, job_id = \'\', detail = ?3, updated_at = ?4 WHERE url = ?1 AND state = ?5 AND job_id = ?6' ).bind( row.url, STATES.FAILED, outcome.detail, now, STATES.PENDING, row.job_id )
			: db.prepare( 'UPDATE ia_pages SET state = ?2, job_id = \'\', next_at = ?3, detail = ?4, updated_at = ?5 WHERE url = ?1 AND state = ?6 AND job_id = ?7' ).bind( row.url, STATES.QUEUED, now + retryDelay( row.attempts ), outcome.detail, now, STATES.PENDING, row.job_id ) );
		logged.push( { u: row.url, r: result, c: '', d: outcome.detail } );
		summary[ result === RESULTS.FAILED ? 'failed' : 'retry' ]++;
		summary.results.push( { url: row.url, result, capturedAt: '', detail: outcome.detail, attempts: row.attempts } );
	}
	if ( logged.length ) {
		statements.push( ...logStatements( db, logged, now ) );
	}
	if ( statements.length ) {
		await db.batch( statements );
	}
	return summary;
};

/** @returns {Object[]} příkazy D1: výsledky do ia_log a smazání starších než LOG_LIMIT */
const logStatements = ( /** @type {Object} */ db, /** @type {Object[]} */ logged, /** @type {Number} */ now ) => [
	...bulkStatements(
		db,
		'INSERT INTO ia_log ( url, result, captured_at, detail, created_at ) SELECT json_extract( value, \'$.u\' ), json_extract( value, \'$.r\' ), json_extract( value, \'$.c\' ), json_extract( value, \'$.d\' ), ?2 FROM json_each( ?1 )',
		logged,
		[ now ]
	),
	db.prepare( 'DELETE FROM ia_log WHERE id <= ( SELECT id FROM ia_log ORDER BY id DESC LIMIT 1 OFFSET ?1 )' ).bind( LOG_LIMIT ),
];

// -----------------------------------------------------------------------------------------------------------------------------
// Odeslání do Save Page Now

/**
* Pošle do archivu jednu stránku z fronty, když je na řadě (nejvýš jedna za SUBMIT_INTERVAL_SECONDS).
*
* @param {Object} options { authorization, outlinks (archivovat i odkazované stránky), now, fetch }
* @returns {Promise<Object>} { submitted: { url, jobId, message } | null, failure: { url, result, detail } | null, stop: kód
*   chyby ('' = pokračovat), detail, wait (s do dalšího možného odeslání) }
*/
export const submitNext = async function ( /** @type {Object} */ db, { authorization, outlinks = false, now = nowSeconds(), fetch: fetchImpl = fetch } )
{

	/** @type {Object} */
	const outcome = { submitted: null, failure: null, stop: '', detail: '', wait: 0 };

	/** @type {Map<String, String>} */
	const state = await readState( db );

	/** @type {Number} */
	const pausedUntil = Number( state.get( STATE.PAUSED_UNTIL ) ?? 0 );

	if ( pausedUntil > now ) {
		return { ...outcome, stop: state.get( STATE.PAUSE_REASON ) || ERRORS.RATE_LIMITED, detail: `Archivace je odložená do ${ new Date( pausedUntil * 1000 ).toISOString() } (předchozí odpověď archivu).`, wait: pausedUntil - now };
	}

	/** @type {Object|null} */
	const due = await db.prepare( 'SELECT COUNT(*) AS due FROM ia_pages WHERE state = ?1 AND next_at <= ?2' ).bind( STATES.QUEUED, now ).first();

	if ( !Number( due?.due ?? 0 ) ) {
		return outcome;
	}

	/** @type {Object|null} místo pro odeslání – jen když od posledního uplynulo SUBMIT_INTERVAL_SECONDS (i při souběžných voláních) */
	const slot = await db.prepare(
		'INSERT INTO ia_state ( key, value, updated_at ) VALUES ( ?1, ?2, ?3 ) ON CONFLICT ( key ) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE CAST( ia_state.value AS INTEGER ) <= ?3 - ?4 RETURNING value'
	).bind( STATE.LAST_SUBMIT, String( now ), now, SUBMIT_INTERVAL_SECONDS ).first();

	if ( !slot ) {
		return { ...outcome, wait: Math.max( 1, Number( state.get( STATE.LAST_SUBMIT ) ?? now ) + SUBMIT_INTERVAL_SECONDS - now ) };
	}

	/** @type {Object|null} stránka zamčená pro toto volání (nejdřív naposledy změněné) */
	const page = await db.prepare(
		'UPDATE ia_pages SET state = ?2, job_id = \'\', attempts = attempts + 1, submitted_at = ?1, updated_at = ?1 WHERE url = ( SELECT url FROM ia_pages WHERE state = ?3 AND next_at <= ?1 ORDER BY updated_at DESC, url LIMIT 1 ) RETURNING url, version, attempts'
	).bind( now, STATES.PENDING, STATES.QUEUED ).first();

	if ( !page ) {
		return { ...outcome, wait: SUBMIT_INTERVAL_SECONDS };
	}

	/** @type {Object} */
	const form = { url: page.url, skip_first_archive: '1' };

	if ( outlinks ) {
		form.capture_outlinks = '1';
	}

	/** @type {Object} */
	const reply = await archiveRequest( SAVE_URL, { method: 'POST', form, authorization, fetch: fetchImpl } );

	/** @type {*} */
	const data = reply.data;

	if ( reply.status >= 200 && reply.status < 300 && typeof data?.job_id === 'string' && data.job_id !== '' && data.job_id.length <= 200 ) {

		/** @type {String} „The same snapshot had been made …“ a podobné */
		const message = detailOf( data.message ?? '' );

		await db.prepare( 'UPDATE ia_pages SET job_id = ?2, detail = ?3 WHERE url = ?1 AND state = ?4 AND submitted_at = ?5' ).bind( page.url, data.job_id, message, STATES.PENDING, now ).run();
		return { ...outcome, submitted: { url: page.url, jobId: data.job_id, message }, wait: SUBMIT_INTERVAL_SECONDS };
	}

	/** @type {String} */
	const code = typeof data?.status_ext === 'string' ? data.status_ext : '';

	/** @type {String} */
	const detail = detailOf( [ code, reply.detail || ( reply.status ? `HTTP ${ reply.status }` : '' ) ].filter( ( part ) => part !== '' ).join( ': ' ) ) || 'neznámá odpověď archivu';

	/** @type {Object|null} chyba celého účtu nebo archivu: [ kód, odklad ] – stránka se vrátí do fronty bez započítaného pokusu */
	const general = reply.status === 401 || reply.status === 403 || code === 'error:unauthorized' ? [ ERRORS.KEYS_INVALID, 0 ]
		: code === 'error:user-session-limit' ? [ ERRORS.RATE_LIMITED, PAUSES.SESSION ]
		: reply.status === 429 ? [ ERRORS.RATE_LIMITED, PAUSES.RATE ]
		: QUOTA_ERRORS.has( code ) ? [ ERRORS.QUOTA, PAUSES.QUOTA ]
		: reply.status === 0 || reply.status >= 500 || data === null ? [ ERRORS.UNAVAILABLE, PAUSES.UNAVAILABLE ]
		: null;

	if ( general ) {

		/** @type {Object[]} */
		const statements = [ db.prepare( 'UPDATE ia_pages SET state = ?2, attempts = MAX( 0, attempts - 1 ), next_at = ?3, detail = ?4 WHERE url = ?1 AND state = ?5 AND submitted_at = ?3' ).bind( page.url, STATES.QUEUED, now, detail, STATES.PENDING ) ];

		if ( general[ 1 ] > 0 ) {
			statements.push( stateStatement( db, STATE.PAUSED_UNTIL, String( now + general[ 1 ] ), now ), stateStatement( db, STATE.PAUSE_REASON, general[ 0 ], now ) );
		}
		await db.batch( statements );
		return { ...outcome, stop: general[ 0 ], detail, wait: general[ 1 ] };
	}

	/** @type {Boolean} stránka tento den archivovaná víckrát, než archiv dovolí – zítra znovu, pokus se nepočítá */
	const daily = code === 'error:too-many-daily-captures';

	/** @type {Boolean} */
	const giveUp = !daily && ( FINAL_ERRORS.has( code ) || page.attempts >= MAX_ATTEMPTS );

	/** @type {String} */
	const result = giveUp ? RESULTS.FAILED : RESULTS.RETRY;

	await db.batch( [
		giveUp
			? db.prepare( 'UPDATE ia_pages SET state = ?2, detail = ?3, updated_at = ?4 WHERE url = ?1 AND state = ?5' ).bind( page.url, STATES.FAILED, detail, now, STATES.PENDING )
			: db.prepare( 'UPDATE ia_pages SET state = ?2, attempts = attempts - ?6, next_at = ?3, detail = ?4, updated_at = ?5 WHERE url = ?1 AND state = ?7' ).bind( page.url, STATES.QUEUED, now + ( daily ? RETRY_MAX_SECONDS : retryDelay( page.attempts ) ), detail, now, daily ? 1 : 0, STATES.PENDING ),
		...logStatements( db, [ { u: page.url, r: result, c: '', d: detail } ], now ),
	] );
	return { ...outcome, failure: { url: page.url, result, detail }, wait: SUBMIT_INTERVAL_SECONDS };
};

// -----------------------------------------------------------------------------------------------------------------------------
// POST /api/internet-archive (workflow)

/** @returns {Response} chyba { error, message } */
const errorResponse = ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ headers = {} ) => json( { error: code, message }, status, headers );

/**
* Seznam z nasazeného webu.
*
* @returns {Promise<Object>} { text, manifest } nebo { error: Response }
*/
const deployedManifest = async function ( /** @type {Object} */ env, /** @type {String} */ origin )
{

	/** @type {Response} */
	const asset = await env.ASSETS.fetch( new URL( '/' + MANIFEST_FILE, origin ).href );

	if ( !asset.ok ) {
		await asset.body?.cancel().catch( () => {} );
		return { error: errorResponse( 404, ERRORS.NOT_CONFIGURED, `Archivace je vypnutá – nasazený web nemá ${ MANIFEST_FILE } (vytváří ho export se zapnutou volbou „Archivovat po nasazení“ v nástroji Internet Archive).` ) };
	}

	/** @type {String|null} */
	const text = await limitedText( asset, MAX_MANIFEST_BYTES );

	try {
		if ( text === null ) {
			throw new Error( `${ MANIFEST_FILE } je větší než ${ MAX_MANIFEST_BYTES } bajtů.` );
		}
		return { text, manifest: manifestOf( text ) };
	} catch ( error ) {
		return { error: errorResponse( 503, ERRORS.MANIFEST, detailOf( error ) ) };
	}
};

/**
* @returns {Promise<Object>} počty stránek podle stavu { due (ve frontě na teď), later (odložené), pending, done, failed, skipped }
*/
const countPages = async function ( /** @type {Object} */ db, /** @type {Number} */ now )
{

	/** @type {Object} */
	const counts = { due: 0, later: 0, pending: 0, done: 0, failed: 0, skipped: 0 };

	for ( const row of ( await db.prepare( 'SELECT state, next_at <= ?1 AS due, COUNT(*) AS count FROM ia_pages GROUP BY state, next_at <= ?1' ).bind( now ).all() ).results ) {
		if ( row.state === STATES.QUEUED ) {
			counts[ Number( row.due ) ? 'due' : 'later' ] += Number( row.count );
		} else if ( Object.hasOwn( counts, row.state ) ) {
			counts[ row.state ] += Number( row.count );
		}
	}
	return counts;
};

/**
* @param {Object} context kontext Pages Function ({ request, env })
* @param {Object} options pro testy: now (sekundy), fetch (odchozí požadavky)
* @returns {Promise<Response>} 200 { version, origin, outlinks, sync, syncError, checked, submitted, failure, stop, detail,
*   wait, counts }; chyba { error, message }
*/
export const handleSaveRequest = async function ( { request, env }, /** @type {Object} */ options = {} )
{
	if ( request.method !== 'POST' ) {
		return errorResponse( 405, ERRORS.METHOD, 'Archivace se spouští požadavkem POST.', { Allow: 'POST' } );
	}
	if ( typeof env.ASSETS?.fetch !== 'function' || typeof env.DB?.batch !== 'function' ) {
		return errorResponse( 503, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba databáze D1 (DB) ve wrangler.toml nebo statické soubory webu (ASSETS).' );
	}

	/** @type {URL} */
	const url = new URL( request.url );

	/** @type {Object} */
	const deployed = await deployedManifest( env, url.origin );

	if ( deployed.error ) {
		return deployed.error;
	}

	/** @type {Object} */
	const { manifest, text } = deployed;

	if ( url.host !== manifest.host && !LOCAL_HOSTNAMES.has( url.hostname ) ) {
		return errorResponse( 403, ERRORS.WRONG_HOST, `Archivace běží jen na adrese ${ manifest.origin }/${ SAVE_PATH }.` );
	}

	/** @type {Object} */
	const keys = keysOf( env );

	if ( !keys.ok ) {
		return errorResponse( 503, keys.code, keys.message + ' Tajné proměnné dostane funkce až s novým nasazením.' );
	}

	/** @type {Number} */
	const now = options.now ?? nowSeconds();

	/** @type {Function} */
	const fetchImpl = options.fetch ?? fetch;

	/** @type {Object} */
	const body = { version: RESPONSE_VERSION, origin: manifest.origin, outlinks: manifest.outlinks, sync: null, syncError: '', checked: null, submitted: null, failure: null, stop: '', detail: '', wait: 0, counts: null };

	try {
		try {
			body.sync = await syncPages( env.DB, { manifest, hash: await sha256Hex( text ), now } );
		} catch ( error ) {
			if ( isMissingTable( error ) ) {
				throw error;
			}
			body.syncError = detailOf( error ); // fronta se zpracuje i tak
		}
		body.checked = await checkPending( env.DB, { authorization: keys.authorization, now, fetch: fetchImpl } );
		Object.assign( body, await submitNext( env.DB, { authorization: keys.authorization, outlinks: manifest.outlinks, now, fetch: fetchImpl } ) );
		body.counts = await countPages( env.DB, now );
	} catch ( error ) {
		console.error( error );
		return errorResponse( 503, ERRORS.DATABASE, isMissingTable( error )
			? 'Tabulky archivace v D1 chybí – migrace 0014_ddt_internet_archive.sql ještě neproběhla (spustí ji workflow při nasazení).'
			: 'Databáze D1 neodpověděla: ' + detailOf( error ) );
	}
	return json( body );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Kontrola odkazů a Wayback Availability API

/** @returns {String} adresa kopie ve tvaru https://web.archive.org/web/<čas>/<adresa> ('' = jiná adresa) */
export const waybackCopyOf = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = String( value ?? '' ).replace( /^http:\/\/web\.archive\.org\//, 'https://web.archive.org/' );

	return text.length <= 4000 && WAYBACK_COPY_PATTERN.test( text ) && !/[\s"'<>\\]/.test( text ) ? text : '';
};

/**
* Nejbližší kopie stránky v archivu (Wayback Availability API) k času timestamp (1–14 číslic, '' = nejnovější). Jen kopie se
* stavem 2xx – když nejbližší k času je chybová, zkusí ještě nejnovější.
*
* @returns {Promise<Object>} { archive: { url, timestamp } | null, error: '' nebo popis }
*/
export const findArchivedCopy = async function ( /** @type {String} */ url, { timestamp = '', fetch: fetchImpl = fetch } = {} )
{

	/** @type {String} */
	let error = '';

	for ( const time of timestamp !== '' ? [ timestamp, '' ] : [ '' ] ) {

		/** @type {URLSearchParams} */
		const query = new URLSearchParams( { url } );

		if ( time !== '' ) {
			query.set( 'timestamp', time );
		}

		/** @type {Object} */
		const reply = await archiveRequest( `${ AVAILABILITY_URL }?${ query }`, { fetch: fetchImpl, timeout: CHECK_TIMEOUT_MS } );

		if ( reply.status !== 200 || reply.data === null ) {
			error = reply.status === 0 ? reply.detail : `archiv odpověděl HTTP ${ reply.status }`;
			break;
		}

		/** @type {*} */
		const closest = reply.data?.archived_snapshots?.closest;

		/** @type {String} */
		const copy = closest?.available === true && /^2\d\d$/.test( String( closest.status ?? '' ) ) ? waybackCopyOf( closest.url ) : '';

		if ( copy !== '' ) {
			return { archive: { url: copy, timestamp: WAYBACK_COPY_PATTERN.exec( copy )[ 1 ] }, error: '' };
		}
		if ( !closest ) {
			break; // archiv stránku nemá vůbec
		}
	}
	return { archive: null, error };
};

/**
* Zkontroluje jeden vnější odkaz: GET (tělo se nečte), přesměrování ručně (nejvýš MAX_REDIRECTS, jen na veřejné adresy).
* Mrtvý a nejistý odkaz dostane kopii z archivu (findArchivedCopy()).
*
* @returns {Promise<Object>} { url, state (LINK_STATES), code, status (HTTP, 0 = bez odpovědi), finalUrl ('' = bez
*   přesměrování), archive: { url, timestamp } | null, archiveError }
*/
export const checkLink = async function ( /** @type {String} */ url, { timestamp = '', fetch: fetchImpl = fetch } = {} )
{

	/** @type {URL|null} */
	const parsed = urlOf( url );

	/** @type {Object} */
	const result = { url: String( url ), state: LINK_STATES.SKIPPED, code: 'invalid-url', status: 0, finalUrl: '', archive: null, archiveError: '' };

	if ( !parsed || ![ 'http:', 'https:' ].includes( parsed.protocol ) || parsed.username !== '' || parsed.password !== '' || !isPublicHost( parsed.hostname ) ) {
		return result;
	}

	/** @type {String} */
	let current = parsed.href;

	/** @type {String} */
	let code = '';

	/** @type {Number} */
	let status = 0;

	for ( let redirects = 0; ; redirects++ ) {

		/** @type {Response} */
		let response;

		try {
			response = await fetchImpl( current, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': LINK_USER_AGENT, Accept: LINK_ACCEPT }, signal: AbortSignal.timeout( CHECK_TIMEOUT_MS ) } );
		} catch ( error ) {
			status = 0;
			code = error?.name === 'TimeoutError' ? 'timeout' : 'unreachable';
			break;
		}
		response.body?.cancel().catch( () => {} ); // tělo se nečte (bez await – zrušení nečeká na druhou větev rozdvojeného těla)
		status = response.status;

		/** @type {String|null} */
		const location = status >= 300 && status < 400 ? response.headers.get( 'Location' ) : null;

		if ( location === null ) {
			break;
		}

		/** @type {URL|null} */
		let next = null;

		try {
			next = new URL( location, current );
		} catch {
			next = null;
		}
		if ( !next || ![ 'http:', 'https:' ].includes( next.protocol ) || !isPublicHost( next.hostname ) ) {
			code = 'bad-redirect';
			break;
		}
		if ( redirects >= MAX_REDIRECTS ) {
			code = 'redirects';
			break;
		}
		current = next.href;
	}

	result.status = status;
	result.finalUrl = current !== parsed.href ? current : '';
	if ( code === '' && status >= 200 && status < 300 ) {
		return { ...result, state: LINK_STATES.OK, code: '' };
	}
	if ( code === '' ) {
		code = status === 404 ? 'not-found'
			: status === 410 ? 'gone'
			: status === 530 ? 'dns' // Cloudflare: doména cíle neexistuje (chyba 1016)
			: status === 401 || status === 403 ? 'forbidden'
			: status === 429 ? 'rate-limited'
			: status >= 500 ? 'server-error'
			: 'http';
	}

	/** @type {Boolean} */
	const dead = [ 'not-found', 'gone', 'dns', 'unreachable' ].includes( code );

	/** @type {Object} */
	const copy = await findArchivedCopy( parsed.href, { timestamp, fetch: fetchImpl } );

	return { ...result, state: dead ? LINK_STATES.DEAD : LINK_STATES.UNCERTAIN, code, archive: copy.archive, archiveError: copy.error };
};

/**
* Tělo kontroly odkazů: { links: [ { url, timestamp } ] } – nejvýš CHECK_BATCH, timestamp 0–14 číslic.
*
* @returns {Object[]} [ { url, timestamp } ] – vyhodí HttpError
*/
export const linksOf = function ( /** @type {String} */ text )
{

	/** @type {*} */
	let data = null;

	try {
		data = JSON.parse( text );
	} catch {
		data = null;
	}
	if ( !Array.isArray( data?.links ) || data.links.length === 0 || data.links.length > CHECK_BATCH ) {
		throw new HttpError( 400, ERRORS.BODY, `Tělo požadavku nemá 1–${ CHECK_BATCH } odkazů ke kontrole.` );
	}
	return data.links.map( ( item ) => ( {
		url: typeof item?.url === 'string' ? item.url : '',
		timestamp: typeof item?.timestamp === 'string' && /^\d{0,14}$/.test( item.timestamp ) ? item.timestamp : '',
	} ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// GET stav pro WordPress

/**
* Stav klíčů, účtu, seznamu na nasazeném webu a archivace v D1. Každá část, která selže, má { error: { code, message } }.
*
* @param {Object} options { now, fetch, origin (adresa, na které Function běží – pro ASSETS) }
* @returns {Promise<Object>} { version, keys: { ok, access, secret, error }, account: { available, processing } | { error }
*   | null, manifest: { deployed, origin, pages, outlinks, existing } | { error }, archive: { initialized, lastSync,
*   lastSubmit, pausedUntil, pauseReason, counts, recent: [ { url, result, capturedAt, detail, at } ], failed: [ { url,
*   detail, attempts, at } ] } | { error } }
*/
export const buildStatus = async function ( /** @type {Object} */ env, { now = nowSeconds(), fetch: fetchImpl = fetch, origin } )
{

	/** @type {Object} */
	const keys = keysOf( env );

	/** @type {Object} */
	const status = {
		version: RESPONSE_VERSION,
		keys: { ok: keys.ok, access: keys.access, secret: keys.secret, error: keys.ok ? null : { code: keys.code, message: keys.message } },
		account: null,
		manifest: null,
		archive: null,
	};

	/** @type {Promise[]} */
	const parts = [];

	if ( keys.ok ) {
		parts.push( ( async () => {

			/** @type {Object} */
			const reply = await archiveRequest( `${ USER_STATUS_URL }?_t=${ now }`, { authorization: keys.authorization, fetch: fetchImpl } );

			if ( reply.status === 200 && Number.isFinite( reply.data?.available ) ) {
				status.account = { available: Number( reply.data.available ), processing: Number( reply.data.processing ?? 0 ) };
			} else if ( reply.status === 401 || reply.status === 403 || ( reply.status === 200 && /log(?:ged)? ?in|unauthori[sz]ed|credential|s3/i.test( reply.detail ) ) ) {
				status.account = { error: { code: ERRORS.KEYS_INVALID, message: `archive.org klíče odmítl (${ reply.detail || `HTTP ${ reply.status }` }) – zkopírujte je znovu z https://archive.org/account/s3.php.`, status: reply.status } };
			} else {
				status.account = { error: { code: ERRORS.UNAVAILABLE, message: `Archiv stav účtu nevydal (${ reply.detail || `HTTP ${ reply.status }` }).`, status: reply.status } };
			}
		} )() );
	}
	parts.push( ( async () => {
		if ( typeof env.ASSETS?.fetch !== 'function' ) {
			status.manifest = { error: { code: ERRORS.SERVER_MISCONFIGURED, message: 'Function nemá statické soubory webu (ASSETS).' } };
			return;
		}

		/** @type {Object} */
		const deployed = await deployedManifest( env, origin );

		if ( deployed.error ) {

			/** @type {Object} */
			const data = await deployed.error.json();

			status.manifest = data.error === ERRORS.NOT_CONFIGURED ? { deployed: false } : { error: { code: data.error, message: data.message } };
			return;
		}
		status.manifest = { deployed: true, origin: deployed.manifest.origin, pages: deployed.manifest.pages.size, outlinks: deployed.manifest.outlinks, existing: deployed.manifest.existing };
	} )() );
	parts.push( ( async () => {
		if ( typeof env.DB?.prepare !== 'function' ) {
			status.archive = { error: { code: ERRORS.SERVER_MISCONFIGURED, message: 'Chybí vazba databáze D1 (DB) ve wrangler.toml.' } };
			return;
		}
		try {

			/** @type {Map<String, String>} */
			const state = await readState( env.DB );

			/** @type {Function} */
			const time = ( key ) => Number( state.get( key ) ?? 0 ) || 0;

			status.archive = {
				initialized: time( STATE.INITIALIZED ),
				lastSync: time( STATE.LAST_SYNC ),
				lastSubmit: time( STATE.LAST_SUBMIT ),
				pausedUntil: time( STATE.PAUSED_UNTIL ) > now ? time( STATE.PAUSED_UNTIL ) : 0,
				pauseReason: time( STATE.PAUSED_UNTIL ) > now ? String( state.get( STATE.PAUSE_REASON ) ?? '' ) : '',
				counts: await countPages( env.DB, now ),
				recent: ( await env.DB.prepare( 'SELECT url, result, captured_at, detail, created_at FROM ia_log ORDER BY id DESC LIMIT ?1' ).bind( RECENT_LIMIT ).all() ).results.map( ( row ) => ( { url: row.url, result: row.result, capturedAt: row.captured_at, detail: row.detail, at: row.created_at } ) ),
				failed: ( await env.DB.prepare( 'SELECT url, detail, attempts, updated_at FROM ia_pages WHERE state = ?1 ORDER BY updated_at DESC, url LIMIT ?2' ).bind( STATES.FAILED, FAILED_LIMIT ).all() ).results.map( ( row ) => ( { url: row.url, detail: row.detail, attempts: row.attempts, at: row.updated_at } ) ),
			};
		} catch ( error ) {
			status.archive = { error: isMissingTable( error )
				? { code: ERRORS.DATABASE, message: 'Tabulky archivace v D1 chybí – migrace 0014_ddt_internet_archive.sql proběhne s dalším nasazením.' }
				: { code: ERRORS.DATABASE, message: 'Databáze D1 neodpověděla: ' + detailOf( error ) } };
		}
	} )() );
	await Promise.all( parts );
	return status;
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/dashboard/internet-archive (WordPress)

/**
* Pages Function pro /api/dashboard/internet-archive: předběžný dotaz CORS, GET (stav, akce status) a POST (kontrola
* odkazů, akce check). Token se scope TOKEN_SCOPE, nejvýš TOKEN_MAX_TTL. CORS pro všechny – bez cookies.
*
* @param {Object} options pro testy: now (sekundy), fetch (odchozí požadavky)
* @returns {Promise<Response>}
*/
export const handleDashboardRequest = async function ( /** @type {EventContext} */ context, /** @type {Object} */ options = {} )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'GET, POST',
					'Access-Control-Allow-Headers': 'Authorization, Content-Type',
					'Access-Control-Max-Age': '600',
				},
			} );
		}
		if ( request.method !== 'GET' && request.method !== 'POST' ) {
			throw new HttpError( 405, DASHBOARD_ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const now = options.now ?? nowSeconds();

		/** @type {String} */
		const origin = new URL( request.url ).origin;

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, origin, now, TOKEN_SCOPE );

		wordpressClaims( payload ); // ověří ostatní údaje tokenu (účet, projekt…), i když je funkce nepotřebuje
		if ( payload.exp - payload.iat > TOKEN_MAX_TTL ) {
			throw new HttpError( 401, DASHBOARD_ERRORS.INVALID_TOKEN, 'Token WordPressu pro Internet Archive má příliš dlouhou platnost.' );
		}

		/** @type {*} */
		const claim = payload[ ACTION_CLAIM ];

		/** @type {Function} */
		const fetchImpl = options.fetch ?? fetch;

		if ( request.method === 'GET' ) {
			if ( claim?.action !== ACTIONS.STATUS ) {
				throw new HttpError( 400, ERRORS.NO_ACTION, 'Token WordPressu není pro stav archivace.' );
			}
			return json( await buildStatus( context.env, { now, fetch: fetchImpl, origin } ) );
		}
		if ( claim?.action !== ACTIONS.CHECK || typeof claim.sha256 !== 'string' ) {
			throw new HttpError( 400, ERRORS.NO_ACTION, 'Token WordPressu není pro kontrolu odkazů.' );
		}

		/** @type {String|null} */
		const text = await limitedText( request, MAX_CHECK_BODY_BYTES );

		if ( text === null || await sha256Hex( text ) !== claim.sha256 ) {
			throw new HttpError( 400, ERRORS.BODY, 'Odkazy v požadavku nejsou ty, pro které WordPress vydal token.' );
		}

		/** @type {Object[]} */
		const results = await Promise.all( linksOf( text ).map( ( link ) => checkLink( link.url, { timestamp: link.timestamp, fetch: fetchImpl } ) ) );

		return json( { version: RESPONSE_VERSION, results } );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: DASHBOARD_ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
