/*! Service worker statického webu. Soubor vytváří export „Vygenerovat statické soubory“ šablony domdocument-template z nastavení ve WordPressu (Nástroje → Service worker statického webu), ruční změny další export přepíše. */
const DDT_SERVICE_WORKER = {
    "mode": "on",
    "prefix": "ddt-sw-",
    "bypass": [
        "R2/",
        "api/",
        "fediverzum/",
        "oauth/"
    ],
    "rules": [
        {
            "patterns": [
                "https://bitcoinovejkanal.cz/*",
                "https://dobrevedet.cz/*",
                "https://i*.wp.com/*",
                "https://i*.ytimg.com/*",
                "https://php.vrana.cz/*",
                "https://vedator.org/*",
                "https://vedator.space/*",
                "https://www.michalspacek.cz/*",
                "https://www.patecnici.net/*",
                "https://www.youtube.com/*"
            ],
            "destinations": [
                "image",
                "font",
                "style"
            ],
            "strategy": "cache-first",
            "maxAge": 604800,
            "maxEntries": 200,
            "credentials": "omit",
            "opaque": true,
            "cache": "ddt-sw-18044681-f202aa63"
        }
    ]
};
/*
* [2026-12-18] Service worker statického webu (šablona domdocument-template, README „Service worker statického webu“).
*
* Soubor je jen šablona: statický export z něj a z pravidel v Nástroje → Service worker statického webu
* (\FUNCTIONS\SERVICE_WORKER\workerContent()) složí soubor sw.js v kořeni statického webu – na jeho začátek dá konstantu
* DDT_SERVICE_WORKER s nastavením (workerConfig()). Na web se tento soubor nekopíruje (složka static-export/ šablony se
* do statického webu nedostane), jen jeho obsah uvnitř sw.js. Stránky worker registrují modulem
* js/modules/service-worker-register.mjs.
*
* Co dělá:
* - Obsluhuje jen požadavky, na které pasuje některé pravidlo (vzor adresy + druh požadavku). Platí POSLEDNÍ pasující
*   pravidlo (jako u souboru _headers v Nástroje → Cache statického webu). Ostatní požadavky nechá prohlížeči.
* - Stránky (navigace) pravidla neobsluhují nikdy: HTML statického webu může nést nonce Content-Security-Policy a uložená
*   kopie by ho zopakovala (výjimkou je offline provoz níže – kopii uloženou návštěvníkem vrátí jen místo chyby sítě).
*   Neobsluhuje ani POST a jiné metody, požadavky s hlavičkou Range (audio, video) nebo Authorization,
*   požadavky s cache: 'no-store' a cesty Pages Functions (API) na vlastní doméně (DDT_SERVICE_WORKER.bypass).
* - Strategie pravidla: cache-first (uložená kopie, dokud nevyprší, a pak teprve síť), stale-while-revalidate (uložená
*   kopie hned a na pozadí nová ze sítě), network-first (síť, při výpadku uložená kopie), network-only (jen síť – pravidlo
*   jen mění požadavek, třeba vynechá cookies).
* - Uložená kopie se pozná podle času uložení (vlastní mezipaměť <cache>-time, Cache API čas nemá) a nejvýš maxEntries
*   kopií na pravidlo (nejstarší se mažou). Chybové odpovědi (4xx, 5xx, 206) se neukládají – třeba náhled smazaného videa
*   na YouTube vrací 404 s náhradním obrázkem.
* - Styly, skripty a jiné soubory, které stránky ověřují přes SRI (atribut integrity), worker NIKDY neukládá – jen jim upraví
*   požadavek (třeba bez cookies), strategie pravidla se pro ně nepoužije (UNCACHEABLE_DESTINATIONS). Chrome 159 workeru
*   integritu požadavku z <link rel="stylesheet" integrity> nepředá (request.integrity je prázdné, ověřeno 18. 12. 2026),
*   takže by worker nepoznal, že se soubor na webu změnil a stránka čeká nový hash – prohlížeč by uloženou starou kopii
*   zablokoval a stránka by zůstala bez stylu. U požadavku, který integritu nese (fetch() s volbou integrity), worker
*   uloženou kopii, která jí neodpovídá, nepoužije.
* - credentials: 'omit' – požadavek bez cookies a jiných přihlašovacích údajů. U obrázků z cizích webů (požadavek
*   no-cors) worker zároveň zkusí CORS: odpověď pak jde přečíst a uložit se smí jen úspěšná. Web, který CORS nepovolí,
*   si worker na den zapamatuje (mezipaměť <prefix>no-cors) a dál jeho soubory stahuje jako prohlížeč – neprůhledné
*   odpovědi (stav neznámý) ukládá, jen když to pravidlo dovolí (opaque).
* - Statické směrování (InstallEvent.addRoutes(), Chrome a Edge 123+): navigace a požadavky mimo vzory pravidel jdou
*   rovnou do sítě a worker se kvůli nim vůbec nespouští. Ostatní prohlížeče worker spustí a on požadavek hned pustí dál.
* - Při aktivaci smaže mezipaměti s prefixem, které žádné pravidlo nepoužívá (smazané nebo změněné vzory).
* - Režim „uninstall“ (Nástroje → Service worker statického webu → Odinstalovat): worker smaže své mezipaměti a odregistruje
*   se. Prohlížeč worker sám nesmaže, ani když soubor sw.js ze serveru zmizí (aktualizace s chybou 404 nechá starý).
*
* [2026-12-22] Offline provoz stránek (config.offline – volba „Offline provoz článků a stránek“ v Nástroje → Service worker
* statického webu, README „Offline provoz stránek“). Kopii stránky ukládá sama stránka: přepínač ve widgetu „Offline provoz
* stránky“ (js/modules/offline-mode.mjs) stáhne HTML stránky a všechny její soubory (styly, skripty, písma, obrázky) do
* vlastní mezipaměti <index>-<čas>-<náhodné> a zapíše záznam do mezipaměti index (klíč = adresa stránky bez ? a # + ?<název
* mezipaměti kopie>, hledá se s ignoreSearch; každé uložení má nový klíč – Chrome 159 nedovolí znovu zapsat jednou použitý
* klíč mezipaměti, ani po jeho smazání). Worker kopie jen vrací:
* - Navigace: se zapnutým offline provozem jdou přes worker (s navigation preload, takže se kvůli spouštění workeru
*   nečeká). Ze sítě vždy, uložená kopie jen místo chyby sítě nebo odpovědi 5xx – a jen u uložené stránky. Okno, kterému
*   worker kopii vrátil, si pamatuje (offlineClients; po restartu workeru se mu okno připomene zprávou).
* - Soubory: oknu s uloženou kopií stránky a prohlížeči bez připojení (navigator.onLine) nejdřív z kopie té stránky, pak
*   z ostatních kopií (u obrázků i jiná velikost ze srcset) a teprve pak ze sítě. Kopie stránky a jejích souborů vznikají
*   naráz, takže styly a skripty v nich odpovídají hashům SRI v uloženém HTML (na rozdíl od pravidel, která je neukládají).
*   Online stránka ze sítě kopie nikdy nedostane. Selže-li strategie pravidla, zkusí se kopie taky.
* - Statické směrování: s offline provozem jdou rovnou do sítě jen cesty Pages Functions (API), všechno ostatní musí
*   projít workerem (bez připojení by jinak stránka z kopie zůstala bez stylů).
* - Zpráva { type: OFFLINE_MESSAGE } od stránky: odpověď { offline: zapnuto?, served: čas uložení kopie, kterou worker
*   tomuto oknu vrátil, nebo null } přes MessagePort; action 'served' = okno se připomíná po restartu workeru.
* Bez offline provozu worker mezipaměti kopií při aktivaci smaže (bez workeru by je nikdo nepoužil).
*/
( ( config ) => {
	'use strict';

	const PREFIX = config.prefix; // začátek názvu všech mezipamětí workeru (caches.keys())
	const TIME_SUFFIX = '-time'; // mezipaměť s časem uložení kopií pravidla: <cache pravidla> + TIME_SUFFIX
	const NO_CORS_CACHE = PREFIX + 'no-cors'; // weby, které CORS nepovolily: <origin>/ → čas, do kdy to platí (ms)
	const NO_CORS_TTL = 86400 * 1000; // jak dlouho si to pamatovat (pak to worker zkusí znovu)
	const STRATEGY_CACHE_FIRST = 'cache-first';
	const STRATEGY_STALE_WHILE_REVALIDATE = 'stale-while-revalidate';
	const STRATEGY_NETWORK_FIRST = 'network-first';
	const STRATEGY_NETWORK_ONLY = 'network-only';
	const CREDENTIALS_OMIT = 'omit';
	// druhy požadavků (Request.destination), které worker neukládá – stránky je ověřují přes SRI a Chrome workeru integritu
	// nepředá (viz úvod); stejný seznam je v \VARS\SERVICE_WORKER::UNCACHEABLE_DESTINATIONS
	const UNCACHEABLE_DESTINATIONS = [ 'style', 'script', 'worker', 'sharedworker', 'audioworklet', 'paintworklet', 'json' ];
	const INTEGRITY_ALGORITHMS = { sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' }; // od nejslabšího (SRI použije jen nejsilnější uvedený)
	// [2026-12-22] offline provoz stránek: { index: název mezipaměti se záznamy uložených stránek } nebo null (vypnuto)
	const OFFLINE = config.offline && typeof config.offline.index === 'string' ? config.offline : null;
	const OFFLINE_INDEX = OFFLINE ? OFFLINE.index : '';
	const OFFLINE_PREFIX = OFFLINE_INDEX + '-'; // mezipaměti uložených stránek: <index>-<čas base36>-<náhodné> (zakládá je modul stránky)
	const OFFLINE_MESSAGE = 'ddt-offline'; // typ zpráv mezi stránkou a workerem (stejný řetězec je v js/modules/offline-mode.mjs)
	const isOfflineCache = ( /** @type {String} */ name ) => Boolean( OFFLINE ) && ( name === OFFLINE_INDEX || name.startsWith( OFFLINE_PREFIX ) );

	const deleteOwnCaches = async ( /** @type {Set.<String>} */ keep = new Set() ) =>
	{
		const names = await caches.keys();
		await Promise.all( names.filter( ( name ) => name.startsWith( PREFIX ) && !keep.has( name ) && !isOfflineCache( name ) ).map( ( name ) => caches.delete( name ) ) );
	};

	// -------------------------------------------------------------------------------------------------------------------------
	// Odinstalace: smazat mezipaměti, odregistrovat se, nic neobsluhovat
	if ( config.mode === 'uninstall' ) {
		self.addEventListener( 'install', () =>
		{
			self.skipWaiting();
		} );
		self.addEventListener( 'activate', ( /** @type {ExtendableEvent} */ event ) =>
		{
			event.waitUntil( ( async () =>
			{
				await deleteOwnCaches();
				await self.registration.unregister();
			} )() );
		} );
		return;
	}

	// -------------------------------------------------------------------------------------------------------------------------
	// Pravidla: vzory adres → regulární výrazy. Vzor od lomítka je cesta od kořene webu (rozsahu workeru), jinak celá adresa
	// https://…; „*“ = cokoli (i lomítka a tečky). Porovnává se s adresou bez parametrů za „?“ (origin + pathname).
	const scopeBase = self.registration.scope.replace( /\/$/, '' ); // https://iiic.dev, https://uzivatel.github.io/repozitar
	const ORIGIN = self.location.origin;
	const expand = ( /** @type {String} */ pattern ) => pattern.startsWith( '/' ) ? scopeBase + pattern : pattern;
	const escapeRegExp = ( /** @type {String} */ text ) => text.replace( /[.*+?^${}()|[\]\\/]/g, '\\$&' );
	const globToRegExp = ( /** @type {String} */ glob ) => new RegExp( '^' + glob.split( '*' ).map( escapeRegExp ).join( '.*' ) + '$', 's' );
	const rules = ( config.rules || [] ).map( ( rule ) =>
	{
		const globs = rule.patterns.map( expand );
		return Object.assign( {}, rule, {
			globs,
			regExps: globs.map( globToRegExp ),
			timeCache: rule.cache + TIME_SUFFIX,
		} );
	} );
	const bypass = ( config.bypass || [] ).map( ( path ) => scopeBase + '/' + path ); // cesty Pages Functions (API) – nikdy neobsluhovat

	const ruleFor = ( /** @type {Request} */ request, /** @type {URL} */ url ) =>
	{
		const target = url.origin + url.pathname;
		for ( let index = rules.length - 1; index >= 0; index-- ) { // platí poslední pasující pravidlo
			const rule = rules[ index ];
			if ( rule.destinations.length && !rule.destinations.includes( request.destination ) ) {
				continue;
			}
			if ( rule.regExps.some( ( regExp ) => regExp.test( target ) ) ) {
				return rule;
			}
		}
		return null;
	};

	// -------------------------------------------------------------------------------------------------------------------------
	// Uložené kopie

	const keyOf = ( /** @type {Request} */ request ) => request.url.split( '#' )[ 0 ];

	const base64Of = ( /** @type {ArrayBuffer} */ buffer ) =>
	{
		let binary = '';
		for ( const byte of new Uint8Array( buffer ) ) {
			binary += String.fromCharCode( byte );
		}
		return btoa( binary );
	};
	const normalizedBase64 = ( /** @type {String} */ value ) => value.replace( /-/g, '+' ).replace( /_/g, '/' ).replace( /=+$/, '' );

	/** @returns {Promise.<Boolean>} odpovídá tělo odpovědi atributu integrity? (jako prohlížeč: jen hashe nejsilnějšího uvedeného algoritmu) */
	const matchesIntegrity = async ( /** @type {Response} */ response, /** @type {String} */ integrity ) =>
	{
		const hashes = integrity.split( /\s+/ ).map( ( token ) => /^(sha256|sha384|sha512)-([A-Za-z0-9+/_-]+={0,2})(?:\?.*)?$/.exec( token ) ).filter( Boolean );
		if ( !hashes.length ) {
			return true; // žádný známý algoritmus – prohlížeč soubor taky pustí
		}
		const names = Object.keys( INTEGRITY_ALGORITHMS );
		const strongest = hashes.reduce( ( best, [ , name ] ) => names.indexOf( name ) > names.indexOf( best ) ? name : best, hashes[ 0 ][ 1 ] );
		const digest = base64Of( await crypto.subtle.digest( INTEGRITY_ALGORITHMS[ strongest ], await response.clone().arrayBuffer() ) );
		return hashes.some( ( [ , name, value ] ) => name === strongest && normalizedBase64( value ) === normalizedBase64( digest ) );
	};

	/** @returns {Promise.<?{response: Response, fresh: Boolean}>} uložená kopie a jestli ještě nevypršela; null = není, nebo neprojde SRI */
	const lookup = async ( /** @type {Object} */ rule, /** @type {Request} */ request, /** @type {String} */ key ) =>
	{
		const cache = await caches.open( rule.cache );
		const response = await cache.match( key, { ignoreVary: true } );
		if ( !response ) {
			return null;
		}
		if ( request.integrity && ( response.type === 'opaque' || !( await matchesIntegrity( response, request.integrity ) ) ) ) {
			return null; // soubor se na webu změnil (stránka má nový hash) – starou kopii by prohlížeč zablokoval
		}
		const time = await ( await caches.open( rule.timeCache ) ).match( key );
		const stored = time ? Number( await time.text() ) : NaN;
		const age = Number.isFinite( stored ) ? ( Date.now() - stored ) / 1000 : Infinity;
		return { response, fresh: age >= 0 && age <= rule.maxAge };
	};

	const trim = async ( /** @type {Object} */ rule, /** @type {Cache} */ cache, /** @type {Cache} */ times ) =>
	{
		const keys = await cache.keys(); // v pořadí uložení (znovu uložená kopie jde na konec)
		const excess = keys.length - rule.maxEntries;
		if ( excess > 0 ) {
			await Promise.all( keys.slice( 0, excess ).flatMap( ( request ) => [ cache.delete( request, { ignoreVary: true } ), times.delete( request.url ) ] ) );
		}
	};

	const store = async ( /** @type {Object} */ rule, /** @type {String} */ key, /** @type {Response} */ response ) =>
	{
		try {
			const [ cache, times ] = await Promise.all( [ caches.open( rule.cache ), caches.open( rule.timeCache ) ] );
			await cache.put( key, response );
			await times.put( key, new Response( String( Date.now() ) ) );
			await trim( rule, cache, times );
		} catch ( error ) {
			if ( error && error.name === 'QuotaExceededError' ) { // místo pro web došlo – kopie pravidla zahodit, ať prohlížeč nemaže jiná data webu
				await Promise.all( [ caches.delete( rule.cache ), caches.delete( rule.timeCache ) ] ).catch( () => null );
			}
		}
	};

	/** @returns {Boolean} smí se odpověď uložit? */
	const cacheable = ( /** @type {Response} */ response, /** @type {Object} */ rule ) =>
	{
		if ( response.type === 'opaque' ) {
			return rule.opaque; // stav ani hlavičky nejdou přečíst
		}
		if ( !response.ok || response.status === 206 || response.type === 'opaqueredirect' ) {
			return false;
		}
		return !/(?:^|,)\s*no-store\s*(?:,|$)/i.test( response.headers.get( 'cache-control' ) || '' );
	};

	// -------------------------------------------------------------------------------------------------------------------------
	// Síť: požadavek podle pravidla (bez cookies, u cizích obrázků přes CORS)

	const noCorsOrigins = new Map(); // origin → do kdy (ms) CORS nezkoušet
	let noCorsLoaded = null;
	const loadNoCorsOrigins = () =>
	{
		noCorsLoaded = noCorsLoaded || ( async () =>
		{
			const cache = await caches.open( NO_CORS_CACHE );
			for ( const request of await cache.keys() ) {
				const until = Number( await ( await cache.match( request ) ).text() );
				if ( until > Date.now() ) {
					noCorsOrigins.set( new URL( request.url ).origin, until );
				} else {
					await cache.delete( request );
				}
			}
		} )().catch( () => null );
		return noCorsLoaded;
	};
	const rememberNoCors = async ( /** @type {String} */ origin ) =>
	{
		const until = Date.now() + NO_CORS_TTL;
		noCorsOrigins.set( origin, until );
		try {
			await ( await caches.open( NO_CORS_CACHE ) ).put( origin + '/', new Response( String( until ) ) );
		} catch {
			// jen paměť do konce běhu workeru
		}
	};

	// Request z požadavku stránky se změnami. Konstruktor Request s neprázdným init nastaví odkazujícího (referrer) na worker,
	// proto se referrer i referrerPolicy přenáší výslovně (obrázky widgetu Zpřátelené weby mají referrerpolicy="no-referrer").
	const outgoing = ( /** @type {Request} */ request, /** @type {Object} */ init ) => new Request( request, Object.assign( {}, init, {
		referrer: request.referrer,
		referrerPolicy: request.referrerPolicy,
	} ) );

	const network = async ( /** @type {FetchEvent} */ event, /** @type {Request} */ request, /** @type {URL} */ url, /** @type {Object} */ rule ) =>
	{
		if ( rule.credentials !== CREDENTIALS_OMIT ) {
			return fetch( request ); // požadavek beze změny
		}
		const init = { credentials: CREDENTIALS_OMIT };
		if ( url.origin !== ORIGIN && request.mode === 'no-cors' ) {
			await loadNoCorsOrigins();
			const until = noCorsOrigins.get( url.origin );
			if ( !until || until <= Date.now() ) {
				try {
					return await fetch( outgoing( request, Object.assign( { mode: 'cors' }, init ) ) );
				} catch ( corsError ) {
					const response = await fetch( outgoing( request, init ) ); // bez připojení selže i tohle – chyba jde dál (strategie použije uloženou kopii)
					event.waitUntil( rememberNoCors( url.origin ) );
					return response;
				}
			}
		}
		return fetch( outgoing( request, init ) );
	};

	const fetchAndStore = async ( /** @type {FetchEvent} */ event, /** @type {Request} */ request, /** @type {URL} */ url, /** @type {Object} */ rule, /** @type {String} */ key ) =>
	{
		const response = await network( event, request, url, rule );
		if ( rule.strategy !== STRATEGY_NETWORK_ONLY && cacheable( response, rule ) ) {
			event.waitUntil( store( rule, key, response.clone() ) );
		}
		return response;
	};

	const failed = ( /** @type {Response} */ response ) => response.type !== 'opaque' && !response.ok; // chyba serveru (u neprůhledné odpovědi nejde poznat)

	// -------------------------------------------------------------------------------------------------------------------------
	// Strategie

	const STRATEGIES = {
		[ STRATEGY_CACHE_FIRST ]: async ( event, request, url, rule ) =>
		{
			const key = keyOf( request );
			const cached = await lookup( rule, request, key );
			if ( cached && cached.fresh ) {
				return cached.response; // na server nejde nic, ani podmíněný požadavek
			}
			let response;
			try {
				response = await fetchAndStore( event, request, url, rule, key );
			} catch ( error ) {
				if ( cached ) {
					return cached.response; // bez připojení raději prošlá kopie
				}
				throw error;
			}
			return cached && failed( response ) ? cached.response : response;
		},
		[ STRATEGY_STALE_WHILE_REVALIDATE ]: async ( event, request, url, rule ) =>
		{
			const key = keyOf( request );
			const cached = await lookup( rule, request, key );
			if ( cached && cached.fresh ) {
				event.waitUntil( fetchAndStore( event, request, url, rule, key ).catch( () => null ) );
				return cached.response;
			}
			let response;
			try {
				response = await fetchAndStore( event, request, url, rule, key );
			} catch ( error ) {
				if ( cached ) {
					return cached.response;
				}
				throw error;
			}
			return cached && failed( response ) ? cached.response : response;
		},
		[ STRATEGY_NETWORK_FIRST ]: async ( event, request, url, rule ) =>
		{
			const key = keyOf( request );
			let response;
			try {
				response = await fetchAndStore( event, request, url, rule, key );
			} catch ( error ) {
				const cached = await lookup( rule, request, key );
				if ( cached && cached.fresh ) {
					return cached.response;
				}
				throw error;
			}
			if ( failed( response ) ) {
				const cached = await lookup( rule, request, key );
				if ( cached && cached.fresh ) {
					return cached.response;
				}
			}
			return response;
		},
		[ STRATEGY_NETWORK_ONLY ]: ( event, request, url, rule ) => network( event, request, url, rule ),
	};

	// -------------------------------------------------------------------------------------------------------------------------
	// [2026-12-22] Offline provoz stránek: kopie stránek a jejich souborů, které uložil modul stránky (js/modules/offline-mode.mjs)

	const offlineClients = new Map(); // Client.id okna → čas uložení kopie (ms), kterou mu worker vrátil místo stránky ze sítě

	/** @returns {Array.<String>} klíče, pod kterými může být stránka v indexu: adresa bez ? a #, i s lomítkem na konci a bez index.html */
	const pageKeysOf = ( /** @type {String} */ address ) =>
	{
		const url = new URL( address );
		const key = url.origin + url.pathname;
		const keys = [ key ];
		if ( url.pathname.endsWith( '/index.html' ) ) {
			keys.push( key.slice( 0, -'index.html'.length ) );
		} else if ( !url.pathname.endsWith( '/' ) && !/\.[^/]*$/.test( url.pathname ) ) {
			keys.push( key + '/' );
		}
		return keys;
	};

	/** @returns {Boolean} vypadá záznam indexu použitelně? */
	const validEntry = ( entry ) => Boolean( entry ) && typeof entry.url === 'string' && typeof entry.cache === 'string' && entry.cache.startsWith( OFFLINE_PREFIX );

	/**
	* Záznamy z indexu: u každé stránky jen nejnovější, nejnovější stránky první. Klíč záznamu je adresa stránky
	* + ?<mezipaměť kopie> (každé uložení má nový klíč – Chrome 159 nedovolí znovu zapsat jednou použitý klíč mezipaměti,
	* ani po jeho smazání), proto hledání s ignoreSearch.
	* @returns {Promise.<Array.<Object>>}
	*/
	const readOfflineIndex = async ( /** @type {?String} */ key = null ) =>
	{
		if ( !( await caches.has( OFFLINE_INDEX ) ) ) { // caches.open() by chybějící mezipaměť založil
			return [];
		}
		const index = await caches.open( OFFLINE_INDEX );
		const responses = key === null ? await index.matchAll() : await index.matchAll( key, { ignoreSearch: true } );
		const newest = new Map();
		for ( const response of responses ) {
			const entry = await response.json().catch( () => null );
			if ( validEntry( entry ) && ( entry.savedAt || 0 ) >= ( newest.get( entry.url )?.savedAt || 0 ) ) {
				newest.set( entry.url, entry );
			}
		}
		return [ ...newest.values() ].sort( ( a, b ) => ( b.savedAt || 0 ) - ( a.savedAt || 0 ) );
	};

	/** @returns {Promise.<?Object>} záznam uložené stránky z indexu, nebo null */
	const offlineEntry = async ( /** @type {String} */ address ) =>
	{
		for ( const key of pageKeysOf( address ) ) {
			const [ entry ] = await readOfflineIndex( key );
			if ( entry ) {
				return entry;
			}
		}
		return null;
	};

	/** @returns {Promise.<Array.<Object>>} záznamy všech uložených stránek */
	const offlineEntries = () => readOfflineIndex();

	/** @returns {Promise.<?{entry: Object, response: Response}>} uložená kopie stránky (navigace), nebo null */
	const offlinePage = async ( /** @type {String} */ address ) =>
	{
		const entry = await offlineEntry( address );
		const response = entry ? await caches.match( entry.url, { cacheName: entry.cache } ) : null;
		return response ? { entry, response } : null;
	};

	/**
	* Soubor z uložených kopií stránek: nejdřív z kopie stránky, která o něj žádá (okno event.clientId), pak z ostatních
	* (novější dřív). U obrázku, který v kopiích není, i jiná velikost téhož obrázku (srcset – prohlížeč bez připojení může
	* mít jinou šířku okna než při ukládání; skupiny adres jsou v záznamu, entry.images).
	* @returns {Promise.<?Response>}
	*/
	const offlineResource = async ( /** @type {FetchEvent} */ event, /** @type {Request} */ request ) =>
	{
		const entries = await offlineEntries();
		if ( !entries.length ) {
			return null;
		}
		const client = event.clientId ? await self.clients.get( event.clientId ) : null;
		const ownKeys = client ? pageKeysOf( client.url ) : [];
		entries.sort( ( a, b ) => Number( ownKeys.includes( b.url ) ) - Number( ownKeys.includes( a.url ) ) || ( b.savedAt || 0 ) - ( a.savedAt || 0 ) );
		const key = keyOf( request );
		const candidates = [ key ];
		if ( request.destination === 'image' ) {
			for ( const entry of entries ) {
				for ( const group of Array.isArray( entry.images ) ? entry.images : [] ) {
					if ( Array.isArray( group ) && group.includes( key ) ) {
						candidates.push( ...group.filter( ( candidate ) => typeof candidate === 'string' && !candidates.includes( candidate ) ) );
					}
				}
			}
		}
		for ( const candidate of candidates ) {
			for ( const entry of entries ) {
				const response = await caches.match( candidate, { cacheName: entry.cache, ignoreVary: true } );
				if ( response && ( !request.integrity || ( response.type !== 'opaque' && await matchesIntegrity( response, request.integrity ) ) ) ) {
					return response;
				}
			}
		}
		return null;
	};

	/** @returns {Boolean} brát soubory nejdřív z uložených kopií? (okno s kopií stránky, nebo prohlížeč bez připojení) */
	const offlineFirst = ( /** @type {FetchEvent} */ event ) => Boolean( OFFLINE ) && ( offlineClients.has( event.clientId ) || self.navigator.onLine === false );

	/**
	* [2026-12-24] Přednačítá prohlížeč stránku jen dopředu (Speculation Rules, prefetch)? Okno ještě neexistuje, takže
	* resultingClientId je prázdné a worker by si nezapamatoval, že v něm bude uložená kopie – stránka by neukázala její datum.
	* @returns {Boolean}
	*/
	const isPrefetch = ( /** @type {FetchEvent} */ event ) => !event.resultingClientId && ( event.request.headers.get( 'Sec-Purpose' ) || '' ).startsWith( 'prefetch' );

	/**
	* Stránka ze sítě; uložená kopie jen místo chyby sítě nebo serveru (5xx). Přednačtení kopii nedostane nikdy: skončí
	* neúspěchem a po kliknutí prohlížeč stránku otevře běžnou navigací, která už kopii dostane i s datem.
	* @returns {Promise.<Response>}
	*/
	const navigationResponse = async ( /** @type {FetchEvent} */ event ) =>
	{
		const request = event.request;
		let response = null;
		let failure = null;
		try {
			response = ( await event.preloadResponse ) || await fetch( request );
		} catch ( error ) {
			failure = error;
		}
		if ( response && response.status < 500 ) {
			return response;
		}
		const saved = isPrefetch( event ) ? null : await offlinePage( request.url ).catch( () => null ); // [2026-12-24]
		if ( saved ) {
			if ( event.resultingClientId ) {
				offlineClients.set( event.resultingClientId, Number( saved.entry.savedAt ) || 0 );
			}
			return saved.response;
		}
		if ( response ) {
			return response;
		}
		throw failure;
	};

	// -------------------------------------------------------------------------------------------------------------------------
	// Statické směrování (Chrome, Edge): co nepasuje na žádný vzor, jde do sítě bez spuštění workeru

	const escapeUrlPattern = ( /** @type {String} */ text ) => text.replace( /[\\:{}()+?]/g, '\\$&' ); // „*“ zůstává zástupným znakem
	const urlPatternOf = ( /** @type {String} */ glob ) => // vzor URLPattern, na který pasuje aspoň všechno, na co pasuje glob; null = nejde převést
	{
		const parts = /^(https?):\/\/([^/]+)(\/.*)$/s.exec( glob );
		if ( !parts ) {
			return null;
		}
		const [ , protocol, authority, pathname ] = parts;
		const port = /^(.*):(\d+)$/.exec( authority );
		try {
			return new URLPattern( Object.assign(
				{ protocol, hostname: escapeUrlPattern( port ? port[ 1 ] : authority ), pathname: escapeUrlPattern( pathname ) },
				port ? { port: port[ 2 ] } : {}
			) );
		} catch {
			return null;
		}
	};
	const routes = () => // pravidla směrování; když některý vzor nejde převést, jen navigace (jinak by jeho požadavky worker nedostal)
	{
		if ( OFFLINE ) { // [2026-12-22] navigace i soubory musí jít přes worker (uložené kopie při výpadku) – rovnou do sítě jen API
			if ( typeof URLPattern !== 'function' ) {
				return [];
			}
			return bypass.map( ( prefix ) => urlPatternOf( prefix + '*' ) ).filter( Boolean ).map( ( pattern ) => ( { condition: { urlPattern: pattern }, source: 'network' } ) );
		}
		const navigation = [ { condition: { requestMode: 'navigate' }, source: 'network' } ];
		if ( typeof URLPattern !== 'function' ) {
			return navigation;
		}
		const handled = [];
		for ( const glob of rules.flatMap( ( rule ) => rule.globs ) ) {
			const pattern = urlPatternOf( glob );
			if ( !pattern ) {
				return navigation;
			}
			handled.push( { condition: { urlPattern: pattern }, source: 'fetch-event' } );
		}
		return [ ...navigation, ...handled, { condition: { urlPattern: new URLPattern( {} ) }, source: 'network' } ];
	};

	// -------------------------------------------------------------------------------------------------------------------------
	// Události

	self.addEventListener( 'install', ( /** @type {InstallEvent} */ event ) =>
	{
		const routeList = typeof event.addRoutes === 'function' ? routes() : [];
		if ( routeList.length ) {
			event.waitUntil( Promise.resolve().then( () => event.addRoutes( routeList ) ).catch( () => // neznámá podmínka nebo vzor – aspoň navigace (s offline provozem nic: navigace musí jít přes worker)
				OFFLINE ? null : Promise.resolve().then( () => event.addRoutes( { condition: { requestMode: 'navigate' }, source: 'network' } ) ).catch( () => null )
			) );
		}
		self.skipWaiting(); // nový worker hned (staré kopie s jiným obsahem odhalí kontrola SRI a čas uložení)
	} );

	self.addEventListener( 'activate', ( /** @type {ExtendableEvent} */ event ) =>
	{
		event.waitUntil( ( async () =>
		{
			await deleteOwnCaches( new Set( [ NO_CORS_CACHE, ...rules.flatMap( ( rule ) => [ rule.cache, rule.timeCache ] ) ] ) ); // kopie stránek smaže jen bez offline provozu (isOfflineCache())
			if ( self.registration.navigationPreload ) { // [2026-12-22] s offline provozem jdou navigace přes worker – síť se nemusí dívat, až se worker spustí
				await ( OFFLINE ? self.registration.navigationPreload.enable() : self.registration.navigationPreload.disable() ).catch( () => null );
			}
			await self.clients.claim();
		} )() );
	} );

	self.addEventListener( 'message', ( /** @type {ExtendableMessageEvent} */ event ) => // [2026-12-22] dotaz stránky na offline provoz (js/modules/offline-mode.mjs)
	{
		const data = event.data;
		if ( !data || data.type !== OFFLINE_MESSAGE ) {
			return;
		}
		const id = event.source && typeof event.source.id === 'string' ? event.source.id : '';
		if ( OFFLINE && id && data.action === 'served' && Number.isFinite( data.savedAt ) ) {
			offlineClients.set( id, data.savedAt ); // okno s uloženou kopií se připomíná (worker mezitím mohl skončit a mapu ztratit)
		}
		const port = event.ports && event.ports[ 0 ];
		if ( port ) {
			port.postMessage( { type: OFFLINE_MESSAGE, offline: Boolean( OFFLINE ), served: id && offlineClients.has( id ) ? offlineClients.get( id ) : null } );
		}
	} );

	self.addEventListener( 'fetch', ( /** @type {FetchEvent} */ event ) =>
	{
		const request = event.request;
		if ( request.method !== 'GET' || request.headers.has( 'range' ) || request.headers.has( 'authorization' ) ) {
			return;
		}
		if ( request.mode === 'navigate' ) {
			if ( OFFLINE ) { // [2026-12-22] stránka ze sítě, při výpadku uložená kopie (jen uložené stránky, jinak chyba jako bez workeru)
				event.respondWith( navigationResponse( event ) );
			}
			return;
		}
		if ( request.cache === 'no-store' || ( request.cache === 'only-if-cached' && request.mode !== 'same-origin' ) ) {
			return;
		}
		let url;
		try {
			url = new URL( request.url );
		} catch {
			return;
		}
		if ( ( url.protocol !== 'https:' && url.protocol !== 'http:' ) || ( url.origin === ORIGIN && bypass.some( ( prefix ) => url.href.startsWith( prefix ) ) ) ) {
			return;
		}
		const rule = ruleFor( request, url );
		const strategy = rule && STRATEGIES[ rule.strategy ] ? ( UNCACHEABLE_DESTINATIONS.includes( request.destination ) ? STRATEGY_NETWORK_ONLY : rule.strategy ) : null; // styly a skripty jen ze sítě (SRI)
		const handle = strategy && !( strategy === STRATEGY_NETWORK_ONLY && rule.credentials !== CREDENTIALS_OMIT ) // network-only bez vynechání cookies = není co změnit
			? () => STRATEGIES[ strategy ]( event, request, url, rule )
			: null;
		if ( offlineFirst( event ) ) { // [2026-12-22] okno s uloženou kopií stránky nebo bez připojení: soubor z kopie (odpovídá SRI v uloženém HTML), pak pravidlo nebo síť
			event.respondWith( offlineResource( event, request ).catch( () => null ).then( ( saved ) => saved || ( handle ? handle() : fetch( request ) ) ).catch( () => fetch( request ) ) );
			return;
		}
		if ( !handle ) {
			return; // požadavek nechat prohlížeči
		}
		// Chyba strategie (síť nedostupná a kopie není, mezipaměť nedostupná – Firefox v soukromém okně…): uložená kopie
		// stránky, je-li offline provoz [2026-12-22], jinak ještě jednou požadavek beze změny, jako by worker nebyl. Bez
		// připojení selže hned a stránka dostane stejnou chybu jako bez workeru.
		event.respondWith( handle().catch( async () => ( OFFLINE ? await offlineResource( event, request ).catch( () => null ) : null ) || fetch( request ) ) );
	} );
} )( DDT_SERVICE_WORKER );
