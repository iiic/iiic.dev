/*! Service worker statického webu. Soubor vytváří export „Vygenerovat statické soubory“ šablony domdocument-template z nastavení ve WordPressu (Nástroje → Service worker statického webu), ruční změny další export přepíše. */
const DDT_SERVICE_WORKER = {
    "mode": "on",
    "prefix": "ddt-sw-",
    "bypass": [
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
                "https://vedator.org/*",
                "https://vedator.space/*",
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
* - Stránky (navigace) neobsluhuje nikdy: HTML statického webu může nést nonce Content-Security-Policy a uložená kopie
*   by ho zopakovala. Neobsluhuje ani POST a jiné metody, požadavky s hlavičkou Range (audio, video) nebo Authorization,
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

	const deleteOwnCaches = async ( /** @type {Set.<String>} */ keep = new Set() ) =>
	{
		const names = await caches.keys();
		await Promise.all( names.filter( ( name ) => name.startsWith( PREFIX ) && !keep.has( name ) ).map( ( name ) => caches.delete( name ) ) );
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
		if ( typeof event.addRoutes === 'function' ) {
			event.waitUntil( Promise.resolve().then( () => event.addRoutes( routes() ) ).catch( () => // neznámá podmínka nebo vzor – aspoň navigace
				Promise.resolve().then( () => event.addRoutes( { condition: { requestMode: 'navigate' }, source: 'network' } ) ).catch( () => null )
			) );
		}
		self.skipWaiting(); // nový worker hned (staré kopie s jiným obsahem odhalí kontrola SRI a čas uložení)
	} );

	self.addEventListener( 'activate', ( /** @type {ExtendableEvent} */ event ) =>
	{
		event.waitUntil( ( async () =>
		{
			await deleteOwnCaches( new Set( [ NO_CORS_CACHE, ...rules.flatMap( ( rule ) => [ rule.cache, rule.timeCache ] ) ] ) );
			await self.clients.claim();
		} )() );
	} );

	self.addEventListener( 'fetch', ( /** @type {FetchEvent} */ event ) =>
	{
		const request = event.request;
		if ( request.method !== 'GET' || request.mode === 'navigate' || request.cache === 'no-store' || request.headers.has( 'range' ) || request.headers.has( 'authorization' ) ) {
			return;
		}
		if ( request.cache === 'only-if-cached' && request.mode !== 'same-origin' ) {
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
		if ( !rule || !STRATEGIES[ rule.strategy ] ) {
			return;
		}
		const strategy = UNCACHEABLE_DESTINATIONS.includes( request.destination ) ? STRATEGY_NETWORK_ONLY : rule.strategy; // styly a skripty jen ze sítě (SRI)
		if ( strategy === STRATEGY_NETWORK_ONLY && rule.credentials !== CREDENTIALS_OMIT ) {
			return; // není co změnit – požadavek nechat prohlížeči
		}
		// Chyba strategie (síť nedostupná a kopie není, mezipaměť nedostupná – Firefox v soukromém okně…): ještě jednou požadavek
		// beze změny, jako by worker nebyl. Bez připojení selže hned a stránka dostane stejnou chybu jako bez workeru.
		event.respondWith( STRATEGIES[ strategy ]( event, request, url, rule ).catch( () => fetch( request ) ) );
	} );
} )( DDT_SERVICE_WORKER );
