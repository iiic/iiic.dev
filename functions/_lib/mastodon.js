/**
* [2026-12-16] Fediverzum z aplikací pro Mastodon – společný základ: zapnutí, účet, čtení parametrů, odpovědi a chyby.
*
* Účet webu ve fediverzu (@jméno@doména, functions/_lib/activitypub.js) do 16. 12. 2026 jen vysílal články. Tahle část z něj
* dělá účet, kterým jde fediverzum i číst: v běžné aplikaci pro Mastodon (Tusky, Elk, Phanpy…) se jako server zadá doména webu
* a Functions odpovídají jako server Mastodonu. Účet je jeden (ten, který vysílá články) a přihlásit se do něj smí jen účty
* přístupových klíčů z USERS_VARIABLE.
*
*   mastodon.js              tenhle soubor
*   mastodon-html.js         čištění cizího HTML, text poznámky → HTML
*   mastodon-store.js        účty a příspěvky v D1, stahování z jiných serverů, úklid
*   mastodon-inbox.js        co se schránkou přijatou aktivitou (volá ji activitypub-inbox.js)
*   mastodon-actions.js      sledování, oblíbení, sdílení, poznámky a jejich úpravy – odchozí aktivity; /api/activitypub/notes/<číslo>
*   mastodon-entities.js     řádky D1 → objekty API (Status, Account…)
*   mastodon-oauth.js        /api/v1/apps a /oauth/* – registrace aplikace, povolení, token
*   mastodon-api.js          /api/v1/* a /api/v2/*
*   [2026-12-17] druhý krok (migrace 0012):
*   mastodon-media.js        obrázky, videa a zvuk v R2, odstranění polohy a dalších metadat; /api/activitypub/media/<soubor>
*   mastodon-notify.js       oznámení a jejich push do telefonu a prohlížeče
*   mastodon-polls.js        ankety – vlastní i hlasování v cizích
*   mastodon-relations.js    blokování, ztlumení, blokované servery, poznámky k účtům, nahlášení
*   mastodon-collections.js  seznamy, filtry, soukromé konverzace
*   mastodon-schedule.js     zveřejnění příspěvku, naplánované příspěvky a konec anket
*   [2026-12-17] třetí krok (migrace 0013):
*   mastodon-quotes.js       citace příspěvků a souhlas s nimi; /api/activitypub/quotes/<číslo>
*   mastodon-move.js         přestěhované účty (aktivita Move)
*   mastodon-profile.js      veřejný přehled příspěvků na webu (/fediverzum/)
*
* Proměnné projektu Cloudflare Pages: USERS_VARIABLE ([vars] ve wrangler.toml, zapisuje export z WordPressu – ID účtů
* z tabulky users oddělená mezerou; bez ní všechny trasy 404) a proměnné fediverza z activitypub.js. Konstanty odpovídají
* \VARS\MASTODON_API ve functions.php šablony.
*
* Limity bezplatného tarifu (50 podrequestů, 50 dotazů D1, ~10 ms CPU na volání): víc řádků se čte i zapisuje jedním
* příkazem přes json_each(), cizí dokumenty se zkouší nejdřív bez podpisu (podpis RSA stojí asi 1 ms).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-api.test.mjs. Popis: functions/README.md,
* „Přihlášení z aplikací pro Mastodon“.
*/

import { configOf, limitedBytes, nowSeconds, privateKeyOf } from './activitypub.js';

/** @type {String} účty přístupových klíčů (D1 users.id), které se smí přihlásit (\VARS\MASTODON_API::USERS_VARIABLE) */
export const USERS_VARIABLE = 'MASTODON_API_USERS';

/** @type {Object<String, String>} cesty od kořene webu (\VARS\MASTODON_API) */
export const PATHS = Object.freeze( {
	NOTES: 'api/activitypub/notes', // poznámky a sdílení z aplikace: /<číslo>
	FOLLOWING: 'api/activitypub/following', // kolekce sledovaných (jen počet) – v profilu místo statické following.json
	BLANK_IMAGE: 'api/v1/blank.png', // průhledný obrázek pro účty bez avataru a záhlaví (aplikace adresu obrázku vyžadují)
	AUTHORIZE: 'oauth/authorize',
	CONSENT: 'oauth/consent', // volá ho stránka povolení aplikace
	TOKEN: 'oauth/token',
	REVOKE: 'oauth/revoke',
	APPS: 'api/v1/apps',
	MEDIA: 'api/activitypub/media', // [2026-12-17] soubory nahrané z aplikace: /<uuid>.<přípona>
	FEATURED: 'api/activitypub/featured', // [2026-12-17] kolekce připnutých příspěvků (featured v profilu)
	QUOTES: 'api/activitypub/quotes', // [2026-12-17] schválené citace vlastních příspěvků: /<číslo>
	PROFILE: 'fediverzum', // [2026-12-17] stránka webu s přehledem příspěvků (\VARS\MASTODON_API::PROFILE_PATH)
} );

/** @type {String} verze Mastodonu, se kterou je API srovnatelné – podle ní aplikace zapínají funkce; [2026-12-17] dřív 4.2.0 (bez citací a /api/v2/notifications) */
export const API_VERSION = '4.5.0 (compatible; domdocument-template)';

/** @type {Number} [2026-12-17] totéž jako číslo (api_versions.mastodon v /api/v2/instance): od 2 seskupená oznámení, od 7 citace; 8 (nová úprava profilu) web neumí */
export const API_LEVEL = 7;

/** @type {Number} znaků poznámky */
export const MAX_CHARACTERS = 5000;

/** @type {Number} bajtů těla požadavku (poznámka se zmínkami má jednotky kB; soubory čte mastodon-media.js samo) */
const MAX_BODY_BYTES = 128 * 1024;

/** @type {RegExp} ID účtu v tabulce users */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** @type {Object} CORS – aplikace v prohlížeči (Elk, Phanpy) běží na jiné doméně; token je v hlavičce, cookies se neposílají */
export const CORS_HEADERS = Object.freeze( {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Expose-Headers': 'Link',
} );

/** @type {Object} odpověď na předběžný dotaz CORS */
const PREFLIGHT_HEADERS = Object.freeze( {
	...CORS_HEADERS,
	'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key',
	'Access-Control-Max-Age': '86400',
} );

/** chyba API: stav HTTP a text, který aplikace ukáže uživateli; code = kód OAuth (invalid_grant…) */
export class ApiError extends Error {

	constructor ( /** @type {Number} */ status, /** @type {String} */ message, /** @type {String} */ code = '' )
	{
		super( message );
		this.status = status;
		this.code = code;
	}

}

/** @returns {Response} JSON s hlavičkami CORS */
export const json = ( /** @type {*} */ data, /** @type {Number} */ status = 200, /** @type {Object} */ headers = {} ) => new Response( JSON.stringify( data ), {
	status,
	headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...headers },
} );

/** @returns {Response} */
export const preflightResponse = () => new Response( null, { status: 204, headers: PREFLIGHT_HEADERS } );

/** @returns {Boolean} [2026-12-17] chyba D1: tabulka nebo sloupec ještě není (migrace neproběhla)? */
export const isMigrationMissing = ( /** @type {*} */ error ) => /no such (?:table|column)|has no column named/i.test( String( error?.message ?? error ) );

/** @returns {Response} chyba jako u Mastodonu: { error } nebo (OAuth) { error: kód, error_description } */
export const errorResponse = function ( /** @type {*} */ error )
{
	if ( Number.isInteger( error?.status ) && typeof error.code === 'string' ) { // ApiError nebo IndieAuthError (tokeny, databáze)
		return json( error.code !== '' ? { error: error.code, error_description: error.message } : { error: error.message }, error.status );
	}
	console.error( error );
	return isMigrationMissing( error )
		? json( { error: 'Tabulky pro aplikace v D1 chybí nebo jsou staré – migrace 0011_ddt_mastodon_api.sql až 0013_ddt_mastodon_quotes.sql ještě neproběhly (spustí je příští nasazení).' }, 503 )
		: json( { error: 'Chyba serveru.' }, 500 );
};

/**
* Nastavení účtu pro aplikace.
*
* @returns {Object|null} configOf() z activitypub.js + { users (Set), siteName, notesPrefix, mediaPrefix, quotesPrefix, following, featured }; null = vypnuto
*/
export const clientsConfigOf = function ( /** @type {Object} */ env )
{

	/** @type {Object|null} */
	const config = configOf( env );

	/** @type {Set<String>} */
	const users = new Set( String( env?.[ USERS_VARIABLE ] ?? '' ).split( /[\s,]+/ ).filter( ( id ) => USER_ID_PATTERN.test( id ) ) );

	return config && users.size ? {
		...config,
		users,
		siteName: String( env?.RP_NAME ?? '' ).trim() || config.host,
		notesPrefix: `${ config.origin }/${ PATHS.NOTES }/`,
		mediaPrefix: `${ config.origin }/${ PATHS.MEDIA }/`,
		quotesPrefix: `${ config.origin }/${ PATHS.QUOTES }/`,
		following: `${ config.origin }/${ PATHS.FOLLOWING }`,
		featured: `${ config.origin }/${ PATHS.FEATURED }`,
	} : null;
};

/**
* Kontext jednoho požadavku, který dostávají všechny části.
*
* @param {Object} options pro testy: now (sekundy), fetch, waitUntil( promise )
* @returns {Object|null} { env, db, config, now, fetch, budget, own, privateKey() (Promise), background( promise ) }; null = vypnuto
*/
export const createContext = function ( /** @type {Object} */ { env, waitUntil }, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const config = clientsConfigOf( env );

	if ( !config ) {
		return null;
	}

	/** @type {Promise<CryptoKey|null>|null} */
	let key = null;

	/** @type {Function|undefined} */
	const later = options.waitUntil ?? waitUntil;

	return {
		env,
		db: env.DB,
		config,
		now: options.now ?? nowSeconds(),
		fetch: ( /** @type {Array} */ ...parameters ) => ( options.fetch ?? fetch )( ...parameters ), // obal: workerd globální fetch volaný jako metoda objektu odmítne (Illegal invocation)
		budget: 40, // požadavků na jiné servery (limit 50 na volání, zbytek na doručování)
		own: null, // ownAccount() z mastodon-store.js – čte se nejvýš jednou
		filters: null, // activeFilters() z mastodon-collections.js – totéž
		quotesResolved: false, // [2026-12-17] loadQuotes() z mastodon-quotes.js už ověřování citací na pozadí spustilo
		privateKey: () => key ??= privateKeyOf( env ),
		background: ( /** @type {Promise} */ promise ) => {

			/** @type {Promise} práce po odeslání odpovědi – chyba se jen zapíše do protokolu */
			const guarded = promise.catch( ( error ) => console.error( error ) );

			later?.( guarded );
		},
	};
};

/**
* Společný začátek tras: zapnuto, adresa účtu (ne *.pages.dev), databáze.
*
* @returns {Object} kontext z createContext() – vyhodí ApiError
*/
export const open = function ( /** @type {Object} */ event, /** @type {Object} */ options = {} )
{

	/** @type {Object|null} */
	const context = createContext( event, options );

	if ( !context ) {
		throw new ApiError( 404, 'Přihlašování aplikací pro Mastodon na tomto webu není zapnuté.' );
	}

	/** @type {URL} */
	const url = new URL( event.request.url );

	if ( url.host !== context.config.host && url.hostname !== 'localhost' ) {
		throw new ApiError( 403, `API účtu je jen na adrese ${ context.config.origin }.` );
	}
	if ( !context.db || typeof context.db.batch !== 'function' ) {
		throw new ApiError( 503, 'Chybí vazba databáze D1 (DB) ve wrangler.toml.' );
	}
	return context;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Parametry požadavku

/** @returns {Number|null} číslo záznamu z adresy nebo parametru (v JS přesné – do 2^53), null = neplatné */
export const recordId = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const number = /^\d{1,16}$/.test( String( value ?? '' ) ) ? Number( value ) : NaN;

	return Number.isSafeInteger( number ) ? number : null;
};

/** @returns {Boolean} hodnota parametru znamená ano? */
export const isTrue = ( /** @type {*} */ value ) => [ 'true', '1', 'on', 't' ].includes( String( value ).toLowerCase() );

/**
* Parametry z adresy a těla (formulář, multipart i JSON) pod stejnými jmény: pole bez [] na konci (media_ids[] = media_ids),
* vnořené hodnoty jako ve formuláři (home[last_read_id]). [2026-12-17] Pole objektů (keywords_attributes, media_attributes)
* vrací records() – z formuláře jméno[][klíč] i jméno[0][klíč], z JSON totéž.
*/
export class Parameters {

	#values = new Map();

	/** @type {Array[]} [ jméno, hodnota ] v pořadí, v jakém přišly */
	#entries = [];

	add ( /** @type {String} */ name, /** @type {*} */ value )
	{

		/** @type {String} */
		const key = name.replace( /\[\]$/, '' );

		if ( !this.#values.has( key ) ) {
			this.#values.set( key, [] );
		}
		this.#values.get( key ).push( String( value ) );
		this.#entries.push( [ key, String( value ) ] );
	}

	/** Hodnota z JSON: pole po položkách, objekt jako jméno[klíč] */
	addJson ( /** @type {String} */ name, /** @type {*} */ value, /** @type {Number} */ depth = 0 )
	{
		if ( value === null || value === undefined || depth > 4 ) {
			return;
		}
		if ( Array.isArray( value ) ) {
			value.forEach( ( item, index ) => this.addJson( item && typeof item === 'object' && !Array.isArray( item ) ? `${ name }[${ index }]` : name, item, depth + 1 ) );
		} else if ( typeof value === 'object' ) {
			for ( const [ key, item ] of Object.entries( value ) ) {
				this.addJson( name === '' ? key : `${ name }[${ key }]`, item, depth + 1 );
			}
		} else if ( name !== '' ) {
			this.add( name, value );
		}
	}

	has ( /** @type {String} */ name )
	{
		return this.#values.has( name );
	}

	/** @returns {Boolean} je mezi parametry jméno[…] */
	hasNested ( /** @type {String} */ name )
	{
		return [ ...this.#values.keys() ].some( ( key ) => key.startsWith( name + '[' ) );
	}

	/** @returns {String} poslední hodnota, '' = chybí */
	get ( /** @type {String} */ name )
	{
		return this.#values.get( name )?.at( -1 ) ?? '';
	}

	/** @returns {String[]} */
	all ( /** @type {String} */ name )
	{
		return this.#values.get( name ) ?? [];
	}

	/** @returns {Boolean} */
	flag ( /** @type {String} */ name, /** @type {Boolean} */ fallback = false )
	{
		return this.has( name ) ? isTrue( this.get( name ) ) : fallback;
	}

	/** @returns {Object[]} [2026-12-17] pole objektů; ve formuláři bez čísel (jméno[][klíč]) začíná další objekt klíčem, který už v předchozím je */
	records ( /** @type {String} */ name )
	{

		/** @type {Map<String, Object>} */
		const records = new Map();

		/** @type {Number} */
		let unnumbered = 0;

		for ( const [ key, value ] of this.#entries ) {

			/** @type {RegExpExecArray|null} */
			const match = key.startsWith( name + '[' ) ? /^\[(\d{0,4})\]\[([a-z_]{1,40})\]$/.exec( key.slice( name.length ) ) : null;

			if ( !match ) {
				continue;
			}
			if ( match[ 1 ] === '' && Object.hasOwn( records.get( `-${ unnumbered }` ) ?? {}, match[ 2 ] ) ) {
				unnumbered++;
			}

			/** @type {String} */
			const index = match[ 1 ] === '' ? `-${ unnumbered }` : match[ 1 ];

			records.set( index, { ...records.get( index ), [ match[ 2 ] ]: value } );
		}
		return [ ...records.values() ];
	}

	/** @returns {Number|null} číslo záznamu (max_id…), null = chybí nebo není číslo */
	id ( /** @type {String} */ name )
	{
		return recordId( this.get( name ) );
	}

	/** @returns {Number} celé číslo v mezích 1 až max */
	limit ( /** @type {Number} */ fallback, /** @type {Number} */ max )
	{

		/** @type {Number} */
		const value = Number( this.get( 'limit' ) || fallback );

		return Number.isInteger( value ) && value > 0 ? Math.min( value, max ) : fallback;
	}

}

/** @returns {Promise<Parameters>} parametry z adresy a z těla – vyhodí ApiError */
export const readParameters = async function ( /** @type {Request} */ request )
{

	/** @type {Parameters} */
	const parameters = new Parameters();

	for ( const [ name, value ] of new URL( request.url ).searchParams ) {
		parameters.add( name, value );
	}
	if ( request.method === 'GET' || request.method === 'HEAD' ) {
		return parameters;
	}

	/** @type {Uint8Array|null} */
	const body = await limitedBytes( request, MAX_BODY_BYTES );

	if ( body === null ) {
		throw new ApiError( 413, 'Požadavek je moc velký.' );
	}
	if ( body.length === 0 ) {
		return parameters;
	}

	/** @type {String} */
	const contentType = request.headers.get( 'Content-Type' ) ?? '';

	try {
		if ( /^application\/json\b/i.test( contentType ) ) {
			parameters.addJson( '', JSON.parse( new TextDecoder().decode( body ) ) );
		} else if ( /^multipart\/form-data\b/i.test( contentType ) ) {
			for ( const [ name, value ] of await new Response( body, { headers: { 'Content-Type': contentType } } ).formData() ) {
				if ( typeof value === 'string' ) {
					parameters.add( name, value );
				}
			}
		} else {
			for ( const [ name, value ] of new URLSearchParams( new TextDecoder().decode( body ) ) ) {
				parameters.add( name, value );
			}
		}
	} catch {
		throw new ApiError( 400, 'Tělo požadavku nejde přečíst.' );
	}
	return parameters;
};
