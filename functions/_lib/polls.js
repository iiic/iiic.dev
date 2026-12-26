/**
* [2026-12-23] Ankety – hlasování ze statického webu i z webu WordPressu (šablona domdocument-template: blok a widget
* „Anketa“, js/modules/poll.mjs, \FUNCTIONS\POLLS). Trasy jsou functions/api/polls.js (hlasování, veřejné)
* a functions/api/dashboard/polls.js (výsledky a jednotlivé hlasy pro WordPress, s tokenem), logika je tady (kvůli testům
* v .site-checks/polls.test.mjs). Popis: functions/README.md, „Ankety“.
*
* Definice ankety: stránka s anketou nese JWT podepsaný WordPressem (EdDSA, klíč WORDPRESS_PUBLIC_KEY jako u tokenů
* nástěnky, scope DEFINITION_SCOPE, bez platnosti) s UUID ankety, revizí, ID odpovědí a nastavením (jedna / více odpovědí,
* ověření hlasu, ukládání, ukončení). Funkce si nejnovější přijatou definici uloží do D1 (poll_definitions) – starší
* definice ze staré stránky tak nastavení nevrátí. Hlas patří k anketě, ne ke stránce: stejná anketa vložená do více článků
* a do widgetu má jedny výsledky a jeden hlas na člověka.
*
* POST /api/polls  (application/json, nejvýš MAX_BODY_BYTES)
*   { action: 'status', definition, [fingerprint], [voter] }  → výsledky a jestli návštěvník už hlasoval
*   { action: 'vote', definition, answers: [ ID ], [fingerprint], [voter] } → hlas; odpověď jako status
*   Odpověď: { version, poll, closed, ballots, votes: { ID odpovědi: hlasů }, voted, loggedIn, canVote, [user] }
*     voted: true / false, null = nejde zjistit (otisk prohlížeče se při status neposlal)
*     loggedIn: jen ověření login – true / false, jinak null; user = jméno přihlášeného
*   Chyba: { error: kód z ERRORS, message } – modul ankety podle kódu ukáže přeložený text (\FUNCTIONS\POLLS\getTexts()).
*
* Ověření hlasu (nastavení ankety):
*   ip           IP adresa z hlavičky CF-Connecting-IP; IPv6 jen prvních 64 bitů (jedno připojení má celou síť /64)
*   fingerprint  otisk prohlížeče: SHA-256 (64 hex znaků), který spočítá modul ankety až po kliknutí na Hlasovat
*   login        účet z D1 (cookie relace přihlášení přístupovým klíčem, functions/_lib/session.js), na webu
*                WordPressu krátkodobý token VOTER_SCOPE od WordPressu (uživatel propojený s účtem z D1 hlasuje jako
*                ten účet – jeden hlas na statickém webu i ve WordPressu)
* Do D1 jde jen HMAC-SHA256 (náhodný klíč v poll_state) z ověření, ankety a hodnoty – žádná IP adresa ani otisk.
*
* Ukládání (nastavení ankety): totals = jen součty odpovědí a počet hlasujících; records = navíc každý hlas zvlášť (čas,
* odpovědi; s ověřením login i účet a jméno). Přepnutí records → totals jednotlivé hlasy smaže.
*
* Ochrana: hlasuje se jen na hlavní adrese webu (CANONICAL_ORIGINS, functions/_lib/canonical-origin.js – na *.pages.dev
* neplatí pravidla zóny), hlavička Origin musí být adresa webu, API, ALLOWED_ORIGINS nebo WordPressu, který definici
* podepsal (cizí stránka za návštěvníka nezahlasuje); těla jen application/json.
*
* GET  /api/dashboard/polls  (token WordPressu ADMIN_SCOPE, údaj poll = jedna anketa i s jednotlivými hlasy, '' = souhrn všech)
* POST /api/dashboard/polls  { action: 'reset', poll } (token RESET_SCOPE pro tutéž anketu) – vynuluje hlasy ankety
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import { HttpError, isoTime, shortText, verifySignedToken, wordpressClaims } from './dashboard.js';
import { WRONG_HOST, canonicalOriginsOf, isCanonicalRequest, wrongHostMessage } from './canonical-origin.js';
import { getSession } from './session.js';
import { fromBase64Url, randomBase64Url, toBase64Url } from './webauthn.js';

/** @type {String} scope definice ankety podepsané WordPressem (\VARS\POLLS::DEFINITION_SCOPE) */
export const DEFINITION_SCOPE = 'ddt-poll';

/** @type {String} scope tokenu hlasujícího přihlášeného do WordPressu (\VARS\POLLS::VOTER_SCOPE) */
export const VOTER_SCOPE = 'ddt-poll-voter';

/** @type {String} scope tokenu WordPressu pro výsledky a jednotlivé hlasy (\VARS\POLLS::ADMIN_SCOPE) */
export const ADMIN_SCOPE = 'ddt-polls';

/** @type {String} scope tokenu WordPressu pro vynulování hlasů jedné ankety (\VARS\POLLS::RESET_SCOPE) */
export const RESET_SCOPE = 'ddt-polls-reset';

/** @type {Number} tvar definice (\VARS\POLLS::DEFINITION_VERSION) – jiný funkce odmítne */
export const DEFINITION_VERSION = 1;

/** @type {Number} tvar odpovědí (\VARS\POLLS::RESPONSE_VERSION) – modul ankety a stránka ankety ve WordPressu jiný odmítnou */
export const RESPONSE_VERSION = 1;

/** @type {Object<String, String>} \POSSIBILITIES\POLL_STORAGE */
export const STORAGE = Object.freeze( {
	RECORDS: 'records',
	TOTALS: 'totals',
} );

/** @type {Object<String, String>} \POSSIBILITIES\POLL_VERIFICATION */
export const VERIFICATION = Object.freeze( {
	IP: 'ip',
	FINGERPRINT: 'fingerprint',
	LOGIN: 'login',
} );

/** @type {Object<String, String>} hodnoty action v těle POST */
export const ACTIONS = Object.freeze( {
	STATUS: 'status',
	VOTE: 'vote',
	RESET: 'reset',
} );

/** @type {Object<String, String>} kódy chyb – stejné klíče mají texty modulu ankety (\FUNCTIONS\POLLS\getTexts()) a stránky ankety */
export const ERRORS = Object.freeze( {
	METHOD_NOT_ALLOWED: 'method-not-allowed',
	UNSUPPORTED_MEDIA_TYPE: 'unsupported-media-type',
	PAYLOAD_TOO_LARGE: 'payload-too-large',
	INVALID_REQUEST: 'invalid-request',
	INVALID_DEFINITION: 'invalid-definition', // definice není podepsaná WordPressem (nebo jiným – změna salt, jiný web)
	FORBIDDEN_ORIGIN: 'forbidden-origin',
	WRONG_HOST, // hlasování na *.pages.dev nebo adrese nasazení
	CLOSED: 'closed',
	ALREADY_VOTED: 'already-voted',
	INVALID_ANSWERS: 'invalid-answers',
	TOO_MANY_ANSWERS: 'too-many-answers',
	LOGIN_REQUIRED: 'login-required',
	FINGERPRINT_REQUIRED: 'fingerprint-required',
	NO_IP: 'no-ip',
	NOT_MIGRATED: 'not-migrated', // tabulky anket v D1 chybí – migrace 0016 ještě neproběhla
	DATABASE: 'database',
	UNAUTHENTICATED: 'unauthenticated',
	INVALID_TOKEN: 'invalid-token',
	EXPIRED_TOKEN: 'expired-token',
	NOT_FOUND: 'not-found',
	SERVER_MISCONFIGURED: 'server-misconfigured',
	SERVER_ERROR: 'server-error',
} );

/** @type {RegExp} UUID ankety (\VARS\POLLS::KEY_PATTERN) */
export const POLL_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** @type {RegExp} ID odpovědi (\VARS\POLLS::ANSWER_ID_PREFIX + pořadové číslo) */
export const ANSWER_ID_PATTERN = /^a[1-9][0-9]{0,5}$/;

/** @type {RegExp} otisk prohlížeče od modulu ankety: SHA-256 v hex */
export const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

/** @type {RegExp} účet hlasujícího v tokenu WordPressu (d1:<id účtu z D1> / wp:<id uživatele WordPressu>) */
export const VOTER_REF_PATTERN = /^(?:d1|wp):[A-Za-z0-9_-]{1,64}$/;

/** @type {Number} nejvíc odpovědí v definici (\VARS\POLLS::ANSWERS_LIMIT) */
export const ANSWERS_LIMIT = 50;

/** @type {Number} B – tělo POST (definice + odpovědi + token) */
export const MAX_BODY_BYTES = 8192;

/** @type {Number} nejvíc jednotlivých hlasů v odpovědi pro WordPress (nejnovější) */
export const RECORDS_LIMIT = 1000;

/** @type {Number} nejvíc anket v souhrnu pro WordPress */
export const POLLS_LIMIT = 500;

/** @type {Number} znaků jména hlasujícího */
const NAME_LENGTH = 100;

/** @type {String} název klíče HMAC v poll_state */
export const SECRET_NAME = 'voter-secret';

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {TextDecoder} */
const textDecoder = new TextDecoder( 'utf-8', { fatal: true } );

/** @type {WeakMap<Object, CryptoKey>} klíč HMAC podle databáze (instance funkce si ho pamatuje, dokud běží) */
const secretKeys = new WeakMap();

/** @returns {HttpError} chyba hlasování, ke které odpověď přidá i výsledky ankety (už hlasoval, ukončená anketa) */
const errorWithResults = function ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ results )
{

	/** @type {HttpError} */
	const error = new HttpError( status, code, message );

	error.results = results;
	return error;
};

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

/** @returns {String} origin adresy http(s), '' = neplatná */
const originOf = function ( /** @type {*} */ value )
{
	try {

		/** @type {URL} */
		const url = new URL( String( value ) );

		return [ 'http:', 'https:' ].includes( url.protocol ) ? url.origin : '';
	} catch {
		return '';
	}
};

/** @returns {Boolean} chybí tabulky anket (migrace 0016)? */
const isMissingTable = function ( /** @type {*} */ error )
{
	return /no such table/i.test( String( error?.message ?? error ) );
};

/** @returns {HttpError} chyba databáze (bez migrace srozumitelná) */
const databaseError = function ( /** @type {*} */ error )
{
	if ( error instanceof HttpError ) {
		return error;
	}
	return isMissingTable( error )
		? new HttpError( 500, ERRORS.NOT_MIGRATED, 'Tabulky anket v D1 chybí – spusťte migraci (npx wrangler d1 migrations apply DB --remote, functions/README.md „Ankety“).' )
		: new HttpError( 500, ERRORS.DATABASE, shortText( error?.message ?? error ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Definice ankety

/**
* Podpis JWT (EdDSA) klíčem WORDPRESS_PUBLIC_KEY bez kontroly platnosti – definice ankety je ve statické stránce a platí,
* dokud ji WordPress nenahradí novější revizí.
*
* @returns {Promise<Object>} údaje (claims) – vyhodí HttpError
*/
export const verifyUnexpiringToken = async function ( /** @type {String} */ token, /** @type {String|undefined} */ publicKey )
{

	/** @type {Uint8Array|null} */
	let rawKey = null;

	try {
		rawKey = fromBase64Url( String( publicKey ?? '' ).trim() );
	} catch {
		rawKey = null;
	}
	if ( !rawKey || rawKey.length !== 32 ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí proměnná WORDPRESS_PUBLIC_KEY (veřejný klíč Ed25519) – zapisuje ji do wrangler.toml export z WordPressu.' );
	}

	/** @type {String[]} */
	const parts = String( token ?? '' ).split( '.' );

	if ( parts.length !== 3 || parts.some( ( /** @type {String} */ part ) => part === '' ) ) {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Definice ankety nemá tvar JWT.' );
	}

	/** @type {*} */
	let header;

	/** @type {*} */
	let claims;

	/** @type {Uint8Array} */
	let signature;

	try {
		header = JSON.parse( textDecoder.decode( fromBase64Url( parts[ 0 ] ) ) );
		claims = JSON.parse( textDecoder.decode( fromBase64Url( parts[ 1 ] ) ) );
		signature = fromBase64Url( parts[ 2 ] );
	} catch {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Definice ankety nejde přečíst.' );
	}
	if ( !header || header.alg !== 'EdDSA' ) {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Definice ankety nemá podpis EdDSA.' );
	}

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', rawKey, { name: 'Ed25519' }, false, [ 'verify' ] );

	if ( signature.length !== 64 || !await crypto.subtle.verify( { name: 'Ed25519' }, key, signature, textEncoder.encode( parts[ 0 ] + '.' + parts[ 1 ] ) ) ) {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Podpis definice ankety nesouhlasí s WORDPRESS_PUBLIC_KEY – stránka je z jiného WordPressu, nebo se od posledního exportu změnily salt ve wp-config.php (spusťte export a nasaďte ho).' );
	}
	if ( !claims || typeof claims !== 'object' || Array.isArray( claims ) ) {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Definice ankety nemá údaje.' );
	}
	return claims;
};

/**
* Ověřená a zkontrolovaná definice ankety.
*
* @returns {Promise<Object>} { poll, revision, answers, multiple, max, verification, storage, closed, issuer }
*/
export const verifyDefinition = async function ( /** @type {String} */ token, /** @type {String|undefined} */ publicKey )
{

	/** @type {Object} */
	const claims = await verifyUnexpiringToken( token, publicKey );

	/** @type {Function} */
	const invalid = ( /** @type {String} */ what ) => new HttpError( 400, ERRORS.INVALID_DEFINITION, `Definice ankety má neplatnou hodnotu ${ what }.` );

	if ( claims.scope !== DEFINITION_SCOPE ) {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Podepsaný údaj není definice ankety.' );
	}
	if ( claims.v !== DEFINITION_VERSION ) {
		throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Definice ankety je z jiné verze šablony – spusťte export a nasaďte ho.' );
	}
	if ( typeof claims.poll !== 'string' || !POLL_KEY_PATTERN.test( claims.poll ) ) {
		throw invalid( 'poll' );
	}
	if ( !Number.isSafeInteger( claims.rev ) || claims.rev < 1 ) {
		throw invalid( 'rev' );
	}
	if ( !Array.isArray( claims.answers ) || claims.answers.length < 1 || claims.answers.length > ANSWERS_LIMIT
		|| claims.answers.some( ( /** @type {*} */ answer ) => typeof answer !== 'string' || !ANSWER_ID_PATTERN.test( answer ) )
		|| new Set( claims.answers ).size !== claims.answers.length ) {
		throw invalid( 'answers' );
	}
	if ( typeof claims.multiple !== 'boolean' ) {
		throw invalid( 'multiple' );
	}
	if ( !Number.isInteger( claims.max ) || claims.max < 0 || claims.max > claims.answers.length ) {
		throw invalid( 'max' );
	}
	if ( !Object.values( VERIFICATION ).includes( claims.verification ) ) {
		throw invalid( 'verification' );
	}
	if ( !Object.values( STORAGE ).includes( claims.storage ) ) {
		throw invalid( 'storage' );
	}
	if ( typeof claims.closed !== 'boolean' ) {
		throw invalid( 'closed' );
	}
	return {
		poll: claims.poll,
		revision: claims.rev,
		answers: [ ...claims.answers ],
		multiple: claims.multiple,
		max: claims.max,
		verification: claims.verification,
		storage: claims.storage,
		closed: claims.closed,
		issuer: originOf( claims.iss ),
	};
};

/** @returns {Object} definice z řádku poll_definitions */
export const definitionOfRow = function ( /** @type {Object} */ row )
{

	/** @type {*} */
	let answers = [];

	try {
		answers = JSON.parse( String( row.answers ?? '[]' ) );
	} catch {
		answers = [];
	}
	return {
		poll: String( row.poll ),
		revision: Number( row.revision ) || 0,
		answers: Array.isArray( answers ) ? answers.filter( ( /** @type {*} */ answer ) => typeof answer === 'string' && ANSWER_ID_PATTERN.test( answer ) ) : [],
		multiple: Boolean( row.multiple ),
		max: Number( row.max_answers ) || 0,
		verification: String( row.verification ),
		storage: String( row.storage ),
		closed: Boolean( row.closed ),
		issuer: String( row.issuer ?? '' ),
		ballots: Number( row.ballots ) || 0,
		createdAt: Number( row.created_at ) || 0,
		updatedAt: Number( row.updated_at ) || 0,
	};
};

/**
* Uloží definici, je-li novější než uložená (nebo první), a vrátí platnou – tu z D1, když je novější než ze stránky.
* Přepnutí ukládání records → totals smaže jednotlivé hlasy, změna ověření smaže záznamy, kdo hlasoval (jiné ověření =
* jiné hodnoty, staré by se už nikdy neshodovaly).
*
* @returns {Promise<Object>} definice s ballots
*/
export const storeDefinition = async function ( /** @type {Object} */ db, /** @type {Object} */ definition, /** @type {Number} */ time = now() )
{
	try {

		/** @type {Object|null} */
		let row = await db.prepare( 'SELECT * FROM poll_definitions WHERE poll = ?' ).bind( definition.poll ).first();

		if ( !row ) {
			await db.prepare( 'INSERT INTO poll_definitions ( poll, revision, storage, verification, multiple, max_answers, answers, closed, ballots, issuer, created_at, updated_at ) VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ? ) ON CONFLICT ( poll ) DO NOTHING' )
				.bind( definition.poll, definition.revision, definition.storage, definition.verification, definition.multiple ? 1 : 0, definition.max, JSON.stringify( definition.answers ), definition.closed ? 1 : 0, definition.issuer, time, time ).run();
			row = await db.prepare( 'SELECT * FROM poll_definitions WHERE poll = ?' ).bind( definition.poll ).first(); // souběžný první hlas: platí řádek, který vznikl dřív
			if ( !row ) {
				throw new Error( 'Definice ankety se neuložila.' );
			}
		}

		/** @type {Object} */
		const stored = definitionOfRow( row );

		if ( definition.revision <= stored.revision ) {
			return stored;
		}

		/** @type {Array} */
		const statements = [
			db.prepare( 'UPDATE poll_definitions SET revision = ?, storage = ?, verification = ?, multiple = ?, max_answers = ?, answers = ?, closed = ?, issuer = ?, updated_at = ? WHERE poll = ? AND revision < ?' )
				.bind( definition.revision, definition.storage, definition.verification, definition.multiple ? 1 : 0, definition.max, JSON.stringify( definition.answers ), definition.closed ? 1 : 0, definition.issuer, time, definition.poll, definition.revision ),
		];

		if ( stored.storage === STORAGE.RECORDS && definition.storage === STORAGE.TOTALS ) {
			statements.push( db.prepare( 'DELETE FROM poll_votes WHERE poll = ?' ).bind( definition.poll ) );
		}
		if ( stored.verification !== definition.verification ) {
			statements.push( db.prepare( 'DELETE FROM poll_voters WHERE poll = ?' ).bind( definition.poll ) );
		}
		await db.batch( statements );
		return { ...definition, ballots: stored.ballots, createdAt: stored.createdAt, updatedAt: time };
	} catch ( error ) {
		throw databaseError( error );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Hlasující

/**
* Hodnota IP adresy pro ověření: IPv4 celá, IPv6 prvních 64 bitů (síť /64 – jedno připojení jich má víc než dost),
* IPv4 zapsaná v IPv6 (::ffff:1.2.3.4) jako IPv4.
*
* @returns {String} '' = neplatná adresa
*/
export const ipKeyOf = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = String( value ?? '' ).trim().toLowerCase();

	/** @type {RegExpExecArray|null} */
	const ipv4 = /^(?:::ffff:)?((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})$/.exec( text );

	if ( ipv4 ) {
		return ipv4[ 1 ];
	}
	if ( !/^[0-9a-f:]+$/.test( text ) || text.length > 39 || ( text.match( /::/g ) ?? [] ).length > 1 ) {
		return '';
	}

	/** @type {String[]} */
	const [ head, tail ] = text.includes( '::' ) ? text.split( '::' ) : [ text, null ];

	/** @type {String[]} */
	const front = head === '' ? [] : head.split( ':' );

	/** @type {String[]} */
	const back = tail === null || tail === '' ? [] : tail.split( ':' );

	/** @type {Number} */
	const missing = 8 - front.length - back.length;

	if ( tail === null ? front.length !== 8 : missing < 1 ) {
		return '';
	}

	/** @type {String[]} */
	const groups = [ ...front, ...Array( tail === null ? 0 : missing ).fill( '0' ), ...back ];

	if ( groups.some( ( /** @type {String} */ group ) => !/^[0-9a-f]{1,4}$/.test( group ) ) ) {
		return '';
	}
	return groups.slice( 0, 4 ).map( ( /** @type {String} */ group ) => group.padStart( 4, '0' ) ).join( ':' ) + '::/64';
};

/** @returns {Promise<CryptoKey>} klíč HMAC z poll_state (první použití ho náhodně vytvoří) */
export const voterKey = async function ( /** @type {Object} */ db )
{
	if ( secretKeys.has( db ) ) {
		return secretKeys.get( db );
	}

	/** @type {String|null} */
	let secret;

	try {
		secret = await db.prepare( 'SELECT value FROM poll_state WHERE name = ?' ).bind( SECRET_NAME ).first( 'value' );
		if ( !secret ) {
			await db.prepare( 'INSERT INTO poll_state ( name, value ) VALUES ( ?, ? ) ON CONFLICT ( name ) DO NOTHING' ).bind( SECRET_NAME, randomBase64Url( 32 ) ).run();
			secret = await db.prepare( 'SELECT value FROM poll_state WHERE name = ?' ).bind( SECRET_NAME ).first( 'value' ); // souběžně vytvořený klíč vyhraje ten první
		}
	} catch ( error ) {
		throw databaseError( error );
	}
	if ( !secret ) {
		throw new HttpError( 500, ERRORS.DATABASE, 'Klíč anket se do D1 neuložil.' );
	}

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', fromBase64Url( secret ), { name: 'HMAC', hash: 'SHA-256' }, false, [ 'sign' ] );

	secretKeys.set( db, key );
	return key;
};

/** @returns {Promise<String>} HMAC-SHA256( klíč, ověření \n anketa \n hodnota ) v base64url */
export const voterHash = async function ( /** @type {Object} */ db, /** @type {String} */ verification, /** @type {String} */ poll, /** @type {String} */ value )
{
	return toBase64Url( await crypto.subtle.sign( 'HMAC', await voterKey( db ), textEncoder.encode( verification + '\n' + poll + '\n' + value ) ) );
};

/**
* Kdo hlasuje podle ověření ankety.
*
* @returns {Promise<Object>} { value: hodnota pro HMAC ('' = nejde zjistit), loggedIn: Boolean|null, userRef, userName }
*/
export const identifyVoter = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ definition, /** @type {Object} */ body, /** @type {Number} */ time = now() )
{
	if ( definition.verification === VERIFICATION.IP ) {

		/** @type {String} */
		const value = ipKeyOf( request.headers.get( 'CF-Connecting-IP' ) );

		return { value, loggedIn: null, userRef: '', userName: '' };
	}
	if ( definition.verification === VERIFICATION.FINGERPRINT ) {
		return { value: typeof body.fingerprint === 'string' && FINGERPRINT_PATTERN.test( body.fingerprint ) ? body.fingerprint : '', loggedIn: null, userRef: '', userName: '' };
	}

	/** @type {Object|null} */
	let session = null;

	try {
		session = env.DB ? await getSession( request, env ) : null;
	} catch {
		session = null; // bez tabulek přihlašování (migrace 0001) jako nepřihlášený
	}
	if ( session?.user?.id ) {

		/** @type {String} */
		const userRef = 'd1:' + String( session.user.id );

		return { value: userRef, loggedIn: true, userRef, userName: shortText( session.user.displayName ).slice( 0, NAME_LENGTH ) };
	}
	if ( typeof body.voter === 'string' && body.voter !== '' ) {

		/** @type {Object} */
		const claims = await verifySignedToken( body.voter, env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, VOTER_SCOPE );

		if ( claims.poll !== definition.poll || typeof claims.voter !== 'string' || !VOTER_REF_PATTERN.test( claims.voter ) ) {
			throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu platí pro jinou anketu nebo nemá účet.' );
		}
		return { value: claims.voter, loggedIn: true, userRef: claims.voter, userName: shortText( claims.name ).slice( 0, NAME_LENGTH ) };
	}
	return { value: '', loggedIn: false, userRef: '', userName: '' };
};

// -----------------------------------------------------------------------------------------------------------------------------
// Výsledky a hlasování

/** @returns {Promise<Object>} { ballots, votes: { ID: hlasů } } – jen odpovědi z definice */
export const readResults = async function ( /** @type {Object} */ db, /** @type {Object} */ definition )
{

	/** @type {Array} */
	let results;

	try {
		results = await db.batch( [
			db.prepare( 'SELECT answer, votes FROM poll_totals WHERE poll = ?' ).bind( definition.poll ),
			db.prepare( 'SELECT ballots FROM poll_definitions WHERE poll = ?' ).bind( definition.poll ),
		] );
	} catch ( error ) {
		throw databaseError( error );
	}

	/** @type {Map<String, Number>} */
	const totals = new Map( ( results[ 0 ]?.results ?? [] ).map( ( /** @type {Object} */ row ) => [ String( row.answer ), Number( row.votes ) || 0 ] ) );

	return {
		ballots: Number( results[ 1 ]?.results?.[ 0 ]?.ballots ) || 0,
		votes: Object.fromEntries( definition.answers.map( ( /** @type {String} */ answer ) => [ answer, totals.get( answer ) ?? 0 ] ) ),
	};
};

/** @returns {Promise<Boolean>} hlasoval už? */
export const hasVoted = async function ( /** @type {Object} */ db, /** @type {String} */ poll, /** @type {String} */ voter )
{
	try {
		return Boolean( await db.prepare( 'SELECT 1 AS found FROM poll_voters WHERE poll = ? AND voter = ?' ).bind( poll, voter ).first( 'found' ) );
	} catch ( error ) {
		throw databaseError( error );
	}
};

/**
* Zkontroluje vybrané odpovědi podle definice.
*
* @returns {String[]} ID odpovědí v pořadí ankety – vyhodí HttpError
*/
export const checkAnswers = function ( /** @type {Object} */ definition, /** @type {*} */ answers )
{
	if ( !Array.isArray( answers ) || answers.length === 0 || answers.length > ANSWERS_LIMIT || answers.some( ( /** @type {*} */ answer ) => typeof answer !== 'string' ) ) {
		throw new HttpError( 400, ERRORS.INVALID_ANSWERS, 'Vyberte aspoň jednu odpověď.' );
	}

	/** @type {Set<String>} */
	const chosen = new Set( answers );

	if ( chosen.size !== answers.length || answers.some( ( /** @type {String} */ answer ) => !definition.answers.includes( answer ) ) ) {
		throw new HttpError( 400, ERRORS.INVALID_ANSWERS, 'Odpověď v anketě není (stránka je možná starší než anketa – načtěte ji znovu).' );
	}

	/** @type {Number} */
	const limit = definition.multiple ? ( definition.max || definition.answers.length ) : 1;

	if ( chosen.size > limit ) {
		throw new HttpError( 400, ERRORS.TOO_MANY_ANSWERS, `V anketě jde vybrat nejvýš ${ limit } ${ limit === 1 ? 'odpověď' : 'odpovědi' }.` );
	}
	return definition.answers.filter( ( /** @type {String} */ answer ) => chosen.has( answer ) );
};

/**
* Zapíše hlas: nejdřív záznam, kdo hlasoval (primární klíč – souběžný druhý hlas neprojde), pak součty, počet hlasujících
* a u ukládání records jednotlivý hlas. Když se součty nezapíšou, záznam hlasujícího se smaže (může hlasovat znovu).
*
* @returns {Promise<Boolean>} false = už hlasoval
*/
export const castVote = async function ( /** @type {Object} */ db, /** @type {Object} */ definition, /** @type {String} */ voter, /** @type {String[]} */ answers, /** @type {Object} */ identity, /** @type {Number} */ time = now() )
{

	/** @type {Object} */
	let inserted;

	try {
		inserted = await db.prepare( 'INSERT INTO poll_voters ( poll, voter ) VALUES ( ?, ? ) ON CONFLICT DO NOTHING' ).bind( definition.poll, voter ).run();
	} catch ( error ) {
		throw databaseError( error );
	}
	if ( !Number( inserted?.meta?.changes ) ) {
		return false;
	}

	/** @type {Array} */
	const statements = answers.map( ( /** @type {String} */ answer ) => db.prepare( 'INSERT INTO poll_totals ( poll, answer, votes ) VALUES ( ?, ?, 1 ) ON CONFLICT ( poll, answer ) DO UPDATE SET votes = votes + 1' ).bind( definition.poll, answer ) );

	statements.push( db.prepare( 'UPDATE poll_definitions SET ballots = ballots + 1 WHERE poll = ?' ).bind( definition.poll ) );
	if ( definition.storage === STORAGE.RECORDS ) {

		/** @type {Boolean} */
		const login = definition.verification === VERIFICATION.LOGIN;

		statements.push( db.prepare( 'INSERT INTO poll_votes ( poll, answers, verification, user_ref, user_name, created_at ) VALUES ( ?, ?, ?, ?, ?, ? )' )
			.bind( definition.poll, JSON.stringify( answers ), definition.verification, login ? identity.userRef : '', login ? identity.userName : '', time ) );
	}
	try {
		await db.batch( statements );
	} catch ( error ) {
		await db.prepare( 'DELETE FROM poll_voters WHERE poll = ? AND voter = ?' ).bind( definition.poll, voter ).run().catch( () => null );
		throw databaseError( error );
	}
	return true;
};

/**
* Stav ankety pro návštěvníka (action status), nebo hlas (action vote).
*
* @returns {Promise<Object>} odpověď (viz popis souboru) – vyhodí HttpError
*/
export const handlePollAction = async function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ body, /** @type {Number} */ time = now() )
{
	if ( !env.DB ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu, viz functions/README.md).' );
	}

	/** @type {Object} */
	const definition = await storeDefinition( env.DB, await verifyDefinition( body.definition, env.WORDPRESS_PUBLIC_KEY ), time );

	/** @type {Boolean} */
	const voting = body.action === ACTIONS.VOTE;

	if ( voting ) {
		checkOrigin( request, env, definition );
		if ( !isCanonicalRequest( request, env ) ) {
			throw new HttpError( 403, ERRORS.WRONG_HOST, wrongHostMessage( env ) );
		}
		if ( definition.closed ) {
			throw errorWithResults( 409, ERRORS.CLOSED, 'Hlasování v anketě je ukončené.', await response( env.DB, definition, { voted: null, loggedIn: null } ) );
		}
	}

	/** @type {Object} */
	const identity = await identifyVoter( request, env, definition, body, time );

	/** @type {String} */
	const voter = identity.value === '' ? '' : await voterHash( env.DB, definition.verification, definition.poll, identity.value );

	/** @type {Object} */
	const state = { voted: voter === '' ? null : await hasVoted( env.DB, definition.poll, voter ), loggedIn: identity.loggedIn, userName: identity.userName };

	if ( !voting ) {
		return response( env.DB, definition, state );
	}
	if ( voter === '' ) {
		if ( definition.verification === VERIFICATION.LOGIN ) {
			throw new HttpError( 401, ERRORS.LOGIN_REQUIRED, 'V této anketě mohou hlasovat jen přihlášení.' );
		}
		if ( definition.verification === VERIFICATION.FINGERPRINT ) {
			throw new HttpError( 400, ERRORS.FINGERPRINT_REQUIRED, 'Chybí otisk prohlížeče (hlasuje se jen se zapnutým JavaScriptem).' );
		}
		throw new HttpError( 400, ERRORS.NO_IP, 'IP adresa hlasujícího není známá.' );
	}
	if ( state.voted ) {
		throw errorWithResults( 409, ERRORS.ALREADY_VOTED, 'V této anketě už jste hlasovali.', await response( env.DB, definition, state ) );
	}

	/** @type {String[]} */
	const answers = checkAnswers( definition, body.answers );

	if ( !await castVote( env.DB, definition, voter, answers, identity, time ) ) {
		throw errorWithResults( 409, ERRORS.ALREADY_VOTED, 'V této anketě už jste hlasovali.', await response( env.DB, definition, { ...state, voted: true } ) );
	}
	return response( env.DB, definition, { ...state, voted: true } );
};

/** @returns {Promise<Object>} odpověď s výsledky */
const response = async function ( /** @type {Object} */ db, /** @type {Object} */ definition, /** @type {Object} */ state )
{

	/** @type {Object} */
	const results = await readResults( db, definition );

	/** @type {Boolean} */
	const canVote = !definition.closed && state.voted !== true && state.loggedIn !== false;

	return {
		version: RESPONSE_VERSION,
		poll: definition.poll,
		revision: definition.revision,
		closed: definition.closed,
		ballots: results.ballots,
		votes: results.votes,
		voted: state.voted,
		loggedIn: state.loggedIn,
		canVote,
		...state.loggedIn && state.userName ? { user: state.userName } : {},
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Požadavek /api/polls

/** @returns {Set<String>} adresy, ze kterých smí stránky API volat s cookies (adresa API, CANONICAL_ORIGINS, ALLOWED_ORIGINS) */
export const trustedOrigins = function ( /** @type {Request} */ request, /** @type {Object} */ env )
{
	return new Set( [
		new URL( request.url ).origin,
		...canonicalOriginsOf( env ),
		...String( env?.ALLOWED_ORIGINS ?? '' ).split( /[\s,]+/ ).map( originOf ).filter( Boolean ),
	] );
};

/** Hlas jen z adresy webu, API, ALLOWED_ORIGINS nebo WordPressu, který definici podepsal – vyhodí HttpError. */
export const checkOrigin = function ( /** @type {Request} */ request, /** @type {Object} */ env, /** @type {Object} */ definition )
{

	/** @type {String|null} */
	const origin = request.headers.get( 'Origin' );

	if ( !origin || !( trustedOrigins( request, env ).has( origin ) || ( definition.issuer !== '' && origin === definition.issuer ) ) ) {
		throw new HttpError( 403, ERRORS.FORBIDDEN_ORIGIN, `Ze stránek na adrese ${ origin ?? '(bez hlavičky Origin)' } se v anketách hlasovat nedá.` );
	}
};

/** @returns {Object} hlavičky CORS: adresa stránky (cookies jen z důvěryhodných adres), jinak nic */
export const corsHeaders = function ( /** @type {Request} */ request, /** @type {Object} */ env )
{

	/** @type {String|null} */
	const origin = request.headers.get( 'Origin' );

	if ( !origin || origin === new URL( request.url ).origin ) {
		return {};
	}
	return {
		'Access-Control-Allow-Origin': origin, // přečíst výsledky smí každý – hlasovat jen povolené adresy (checkOrigin())
		...trustedOrigins( request, env ).has( origin ) ? { 'Access-Control-Allow-Credentials': 'true' } : {},
		Vary: 'Origin',
	};
};

/** @returns {Response} JSON bez ukládání do mezipaměti */
const jsonResponse = function ( /** @type {Object} */ data, /** @type {Number} */ status, /** @type {Object} */ headers )
{
	return new Response( JSON.stringify( data ), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
	} );
};

/** @returns {Promise<Object>} tělo POST jako JSON objekt – vyhodí HttpError */
const readJsonBody = async function ( /** @type {Request} */ request )
{
	if ( !( request.headers.get( 'Content-Type' ) ?? '' ).toLowerCase().startsWith( 'application/json' ) ) {
		throw new HttpError( 415, ERRORS.UNSUPPORTED_MEDIA_TYPE, 'Tělo požadavku musí být application/json.' );
	}

	/** @type {String} */
	const text = await request.text();

	if ( textEncoder.encode( text ).length > MAX_BODY_BYTES ) {
		throw new HttpError( 413, ERRORS.PAYLOAD_TOO_LARGE, 'Tělo požadavku je příliš velké.' );
	}

	/** @type {*} */
	let body = null;

	try {
		body = JSON.parse( text );
	} catch {
		body = null;
	}
	if ( !body || typeof body !== 'object' || Array.isArray( body ) ) {
		throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být JSON objekt.' );
	}
	return body;
};

/**
* Pages Function pro /api/polls (functions/api/polls.js).
*
* @returns {Promise<Response>}
*/
export const handlePollsRequest = async function ( /** @type {EventContext} */ context )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const cors = corsHeaders( request, context.env );

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' },
			} );
		}
		if ( request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'POST, OPTIONS' } );
		}

		/** @type {Object} */
		const body = await readJsonBody( request );

		if ( body.action !== ACTIONS.STATUS && body.action !== ACTIONS.VOTE ) {
			throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí mít action status nebo vote.' );
		}
		if ( typeof body.definition !== 'string' || body.definition === '' ) {
			throw new HttpError( 400, ERRORS.INVALID_DEFINITION, 'Chybí definice ankety.' );
		}
		return jsonResponse( await handlePollAction( request, context.env, body ), 200, cors );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return jsonResponse( { error: error.code, message: error.message, ...error.results ? { results: error.results } : {} }, error.status, { ...cors, ...error.headers } );
		}
		console.error( error );
		return jsonResponse( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500, cors );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Pro WordPress: /api/dashboard/polls

/** @returns {Object} jednotlivý hlas pro WordPress */
const recordOf = function ( /** @type {Object} */ row )
{

	/** @type {*} */
	let answers = [];

	try {
		answers = JSON.parse( String( row.answers ?? '[]' ) );
	} catch {
		answers = [];
	}
	return {
		id: Number( row.id ) || 0,
		answers: Array.isArray( answers ) ? answers.filter( ( /** @type {*} */ answer ) => typeof answer === 'string' ) : [],
		verification: String( row.verification ?? '' ),
		user: String( row.user_ref ?? '' ),
		userName: String( row.user_name ?? '' ),
		createdAt: Number( row.created_at ) || 0,
	};
};

/**
* Výsledky pro WordPress: jedna anketa i s jednotlivými hlasy (nejnovější RECORDS_LIMIT), nebo souhrn všech anket.
*
* @returns {Promise<Object>}
*/
export const buildAdminReport = async function ( /** @type {Object} */ db, /** @type {String} */ poll, /** @type {Number} */ time = now() )
{
	try {

		/** @type {Object[]} */
		const rows = poll === ''
			? ( await db.prepare( 'SELECT * FROM poll_definitions ORDER BY updated_at DESC LIMIT ?' ).bind( POLLS_LIMIT ).all() ).results ?? []
			: ( await db.prepare( 'SELECT * FROM poll_definitions WHERE poll = ?' ).bind( poll ).all() ).results ?? [];

		/** @type {Object[]} */
		const polls = [];

		for ( const row of rows ) {

			/** @type {Object} */
			const definition = definitionOfRow( row );

			/** @type {Object} */
			const results = await readResults( db, definition );

			/** @type {Object} */
			const item = {
				poll: definition.poll,
				revision: definition.revision,
				storage: definition.storage,
				verification: definition.verification,
				multiple: definition.multiple,
				max: definition.max,
				closed: definition.closed,
				answers: definition.answers,
				ballots: results.ballots,
				votes: results.votes,
				createdAt: definition.createdAt,
				updatedAt: definition.updatedAt,
			};

			if ( poll !== '' ) {

				/** @type {Array} */
				const [ list, count ] = await db.batch( [
					db.prepare( 'SELECT id, answers, verification, user_ref, user_name, created_at FROM poll_votes WHERE poll = ? ORDER BY id DESC LIMIT ?' ).bind( poll, RECORDS_LIMIT ),
					db.prepare( 'SELECT COUNT(*) AS count FROM poll_votes WHERE poll = ?' ).bind( poll ),
				] );

				item.records = ( list?.results ?? [] ).map( recordOf );
				item.recordsTotal = Number( count?.results?.[ 0 ]?.count ) || 0;
			}
			polls.push( item );
		}
		return { version: RESPONSE_VERSION, generatedAt: isoTime( time ), recordsLimit: RECORDS_LIMIT, polls };
	} catch ( error ) {
		throw databaseError( error );
	}
};

/** @returns {Promise<Object>} { version, reset: true, poll } – smaže hlasy ankety (definice zůstane) */
export const resetPoll = async function ( /** @type {Object} */ db, /** @type {String} */ poll, /** @type {Number} */ time = now() )
{
	try {

		/** @type {Array} */
		const results = await db.batch( [
			db.prepare( 'DELETE FROM poll_totals WHERE poll = ?' ).bind( poll ),
			db.prepare( 'DELETE FROM poll_voters WHERE poll = ?' ).bind( poll ),
			db.prepare( 'DELETE FROM poll_votes WHERE poll = ?' ).bind( poll ),
			db.prepare( 'UPDATE poll_definitions SET ballots = 0, updated_at = ? WHERE poll = ?' ).bind( time, poll ),
		] );

		return { version: RESPONSE_VERSION, reset: true, poll, found: Number( results[ 3 ]?.meta?.changes ) > 0 };
	} catch ( error ) {
		throw databaseError( error );
	}
};

/**
* Pages Function pro /api/dashboard/polls (functions/api/dashboard/polls.js): GET výsledky, POST vynulování. Token
* WordPressu v hlavičce Authorization (aud = adresa, na kterou požadavek přišel – <projekt>.pages.dev), CORS bez cookies.
*
* @returns {Promise<Response>}
*/
export const handleAdminRequest = async function ( /** @type {EventContext} */ context )
{

	/** @type {Request} */
	const request = context.request;

	/** @type {Object} */
	const cors = { 'Access-Control-Allow-Origin': '*' };

	try {
		if ( request.method === 'OPTIONS' ) {
			return new Response( null, {
				status: 204,
				headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' },
			} );
		}
		if ( request.method !== 'GET' && request.method !== 'POST' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, POST, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}
		if ( !context.env.DB ) {
			throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu, viz functions/README.md).' );
		}

		/** @type {Number} */
		const time = now();

		/** @type {Object} */
		const claims = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, request.method === 'POST' ? RESET_SCOPE : ADMIN_SCOPE );

		wordpressClaims( claims ); // údaje tokenu (účet, projekt…) funkce nepotřebuje, jen je ověří

		/** @type {String} */
		const poll = typeof claims.poll === 'string' ? claims.poll : '';

		if ( poll !== '' && !POLL_KEY_PATTERN.test( poll ) ) {
			throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu má neplatnou anketu.' );
		}
		if ( request.method === 'GET' ) {
			return jsonResponse( await buildAdminReport( context.env.DB, poll, time ), 200, cors );
		}

		/** @type {Object} */
		const body = await readJsonBody( request );

		if ( body.action !== ACTIONS.RESET || typeof body.poll !== 'string' || !POLL_KEY_PATTERN.test( body.poll ) ) {
			throw new HttpError( 400, ERRORS.INVALID_REQUEST, 'Tělo požadavku musí být { action: reset, poll }.' );
		}
		if ( body.poll !== poll ) {
			throw new HttpError( 403, ERRORS.INVALID_TOKEN, 'Token WordPressu platí pro jinou anketu.' );
		}
		return jsonResponse( await resetPoll( context.env.DB, poll, time ), 200, cors );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return jsonResponse( { error: error.code, message: error.message }, error.status, { ...cors, ...error.headers } );
		}
		console.error( error );
		return jsonResponse( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500, cors );
	}
};
