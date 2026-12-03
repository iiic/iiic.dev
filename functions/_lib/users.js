/**
* [2026-12-02] Účty z databáze D1 pro WordPress – stránka Uživatelé → Uživatelé z Cloudflare D1 (šablona
* domdocument-template: admin-pages/uzivatele-z-cloudflare-d1.php, js/modules/admin-d1-users.mjs, \FUNCTIONS\D1_USERS).
* Trasa GET /api/users je functions/api/users.js, logika je tady (kvůli testům v .site-checks/users-api.test.mjs).
*
* Proč přes Pages Function: účty a přístupové klíče jsou jen v D1 (API přihlašování, functions/api/auth/[[route]].js).
* WordPress (PHP) během požadavku nic nestahuje, seznam načítá prohlížeč administrátora. Databázi čte funkce přes vazbu DB
* (bez API tokenu Cloudflare), prohlížeč jí posílá krátkodobý token podepsaný WordPressem.
*
* Odpověď (JSON, CORS pro všechny – bez cookies, bez platného tokenu nic nevydá):
*   version      tvar odpovědi (RESPONSE_VERSION)
*   generatedAt  čas sestavení (ISO 8601)
*   totals       { users, passkeys, sessions } – počty v celé databázi (sessions = platné relace na webu)
*   limit        nejvýš tolik účtů vrací users (USERS_LIMIT)
*   truncated    true = účtů je víc, users jsou jen ty nejnovější
*   users        od nejnovějšího: { id, displayName, createdAt, lastUsedAt, sessions, passkeys: [ { id, algorithm,
*                transports, backupEligible, backedUp, createdAt, lastUsedAt } ] } – časy unixové v sekundách, null = nikdy;
*                lastUsedAt účtu = poslední přihlášení kterýmkoli jeho klíčem, sessions = jeho platné relace
* Veřejné klíče, výzvy ani hashe relací odpověď nemá: WordPressu stačí poznat účet a jeho přístupové klíče.
*
* Token WordPressu: stejný klíč, tvar a ověření jako u /api/dashboard (functions/_lib/dashboard.js), jen scope = TOKEN_SCOPE
* (token nástěnky ani nástroje Nastavení Cloudflare tu neplatí a naopak). WordPress ho vydá jen uživateli, který smí vidět
* seznam uživatelů (oprávnění list_users).
*
* Funkce do D1 nic nezapisuje. Párování účtů z D1 s účty WordPressu je jen ve WordPressu (metadata uživatele
* ddtPasskeyUserId = id účtu z D1) – stejně jako propojení z profilu přes přihlášení přístupovým klíčem.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Účty z D1 ve WordPressu“.
*/

import {
	ERRORS,
	HttpError,
	isoTime,
	json,
	shortText,
	stringOf,
	verifySignedToken,
	wordpressClaims,
} from './dashboard.js';

/** @type {String} \VARS\D1_USERS::TOKEN_SCOPE */
export const TOKEN_SCOPE = 'ddt-users';

/** @type {Number} tvar odpovědi – modul ve WordPressu (admin-d1-users.mjs) jiný odmítne */
export const RESPONSE_VERSION = 1;

/** @type {Number} nejvíc účtů v odpovědi (nejnovější); \VARS\D1_USERS::API_USERS_LIMIT */
export const USERS_LIMIT = 500;

/** @type {Number} nejvíc přenosů (transports) u jednoho klíče – víc jich WebAuthn nezná */
const TRANSPORTS_LIMIT = 10;

/** @type {RegExp} přenos klíče (usb, nfc, ble, smart-card, hybrid, internal…) */
const TRANSPORT_PATTERN = /^[a-z][a-z-]{0,19}$/;

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

/** @returns {Number|null} celé číslo z databáze, null = prázdné / neplatné */
const timeOf = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const number = Number( value );

	return value === null || value === undefined || !Number.isInteger( number ) ? null : number;
};

/** @returns {String[]} JSON pole přenosů ze sloupce credentials.transports (neplatný JSON = žádné) */
export const transportsOf = function ( /** @type {*} */ value )
{

	/** @type {*} */
	let transports = [];

	try {
		transports = JSON.parse( String( value ?? '[]' ) );
	} catch {
		transports = [];
	}
	return Array.isArray( transports ) ? [ ...new Set( transports.filter( ( /** @type {*} */ item ) => typeof item === 'string' && TRANSPORT_PATTERN.test( item ) ) ) ].slice( 0, TRANSPORTS_LIMIT ) : [];
};

/** @returns {Object} přístupový klíč pro WordPress (bez veřejného klíče a počítadla podpisů) */
export const passkeyOf = function ( /** @type {Object} */ row )
{
	return {
		id: stringOf( row.id ),
		algorithm: timeOf( row.algorithm ), // COSE: -8 EdDSA, -7 ES256, -257 RS256 (popisky dává WordPress)
		transports: transportsOf( row.transports ),
		backupEligible: Boolean( row.backup_eligible ), // synchronizovaný klíč (správce hesel, iCloud, Google…)
		backedUp: Boolean( row.backed_up ),
		createdAt: timeOf( row.created_at ),
		lastUsedAt: timeOf( row.last_used_at ),
	};
};

/**
* Účty z D1 (nejnovější, nejvýš limit) s jejich přístupovými klíči a počtem platných relací. Čtyři dotazy v jedné dávce
* (env.DB.batch – jedna cesta do databáze).
*
* @returns {Promise<Object>} { totals, limit, truncated, users }
*/
export const readUsers = async function ( /** @type {Object} */ env, /** @type {Number} */ time = now(), /** @type {Number} */ limit = USERS_LIMIT )
{
	if ( !env.DB ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí vazba DB na databázi D1 (wrangler.toml – vytváří ho export z WordPressu, viz functions/README.md).' );
	}

	/** @type {String} stejné pořadí v dotazu na účty i na jejich klíče (rowid: účty založené v téže sekundě) */
	const listed = 'SELECT id FROM users ORDER BY created_at DESC, rowid DESC LIMIT ?';

	/** @type {Array} */
	let results;

	try {
		results = await env.DB.batch( [
			env.DB.prepare( 'SELECT id, display_name, created_at FROM users ORDER BY created_at DESC, rowid DESC LIMIT ?' ).bind( limit + 1 ), // o jeden víc: pozná se, že jich je víc
			env.DB.prepare( 'SELECT id, user_id, algorithm, transports, backup_eligible, backed_up, created_at, last_used_at FROM credentials WHERE user_id IN ( ' + listed + ' ) ORDER BY rowid' ).bind( limit ), // pořadí přidání (created_at má jen sekundy)
			env.DB.prepare( 'SELECT user_id, COUNT(*) AS count FROM sessions WHERE expires_at > ? GROUP BY user_id' ).bind( time ),
			env.DB.prepare( 'SELECT ( SELECT COUNT(*) FROM users ) AS users, ( SELECT COUNT(*) FROM credentials ) AS passkeys, ( SELECT COUNT(*) FROM sessions WHERE expires_at > ? ) AS sessions' ).bind( time ),
		] );
	} catch ( error ) {
		throw new HttpError( 500, ERRORS.DATABASE, shortText( error?.message ?? error ) );
	}

	const [ userRows, credentialRows, sessionRows, totalRows ] = results.map( ( /** @type {Object} */ result ) => Array.isArray( result?.results ) ? result.results : [] );

	/** @type {Map<String, Object[]>} */
	const passkeys = new Map();

	for ( const row of credentialRows ) {
		passkeys.set( stringOf( row.user_id ), [ ...( passkeys.get( stringOf( row.user_id ) ) ?? [] ), passkeyOf( row ) ] );
	}

	/** @type {Map<String, Number>} */
	const sessions = new Map( sessionRows.map( ( /** @type {Object} */ row ) => [ stringOf( row.user_id ), Number( row.count ) || 0 ] ) );

	/** @type {Object} */
	const totals = totalRows[ 0 ] ?? {};

	return {
		totals: {
			users: Number( totals.users ) || 0,
			passkeys: Number( totals.passkeys ) || 0,
			sessions: Number( totals.sessions ) || 0,
		},
		limit,
		truncated: userRows.length > limit,
		users: userRows.slice( 0, limit ).map( ( /** @type {Object} */ row ) => {

			/** @type {Object[]} */
			const userPasskeys = passkeys.get( stringOf( row.id ) ) ?? [];

			/** @type {Number[]} */
			const used = userPasskeys.map( ( /** @type {Object} */ passkey ) => passkey.lastUsedAt ).filter( ( /** @type {Number|null} */ value ) => value !== null );

			return {
				id: stringOf( row.id ),
				displayName: stringOf( row.display_name ),
				createdAt: timeOf( row.created_at ),
				lastUsedAt: used.length ? Math.max( ...used ) : null,
				sessions: sessions.get( stringOf( row.id ) ) ?? 0,
				passkeys: userPasskeys,
			};
		} ),
	};
};

/** @returns {Promise<Object>} celá odpověď GET /api/users */
export const buildUsersReport = async function ( /** @type {Object} */ env, /** @type {Number} */ time = now(), /** @type {Number} */ limit = USERS_LIMIT )
{
	return {
		version: RESPONSE_VERSION,
		generatedAt: isoTime( time ),
		...await readUsers( env, time, limit ),
	};
};

/**
* Pages Function pro /api/users (functions/api/users.js): předběžný dotaz CORS, jen GET, token WordPressu se scope
* TOKEN_SCOPE v hlavičce Authorization.
*
* @returns {Promise<Response>}
*/
export const handleUsersRequest = async function ( /** @type {EventContext} */ context )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) { // předběžný dotaz CORS (hlavička Authorization)
			return new Response( null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'GET',
					'Access-Control-Allow-Headers': 'Authorization',
					'Access-Control-Max-Age': '600',
				},
			} );
		}
		if ( request.method !== 'GET' ) {
			throw new HttpError( 405, ERRORS.METHOD_NOT_ALLOWED, 'Metoda není povolená.', { Allow: 'GET, OPTIONS' } );
		}

		/** @type {RegExpExecArray|null} */
		const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec( request.headers.get( 'Authorization' ) ?? '' );

		if ( !match ) {
			throw new HttpError( 401, ERRORS.UNAUTHENTICATED, 'Chybí token WordPressu (hlavička Authorization).' );
		}

		/** @type {Number} */
		const time = now();

		wordpressClaims( await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, TOKEN_SCOPE ) ); // údaje tokenu (účet, projekt…) funkce nepotřebuje, jen je ověří
		return json( await buildUsersReport( context.env, time ) );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
