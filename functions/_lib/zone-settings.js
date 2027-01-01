/**
* [2026-11-27] Nastavení zóny Cloudflare z WordPressu – nástroj „Nastavení Cloudflare“ (Nástroje → Nastavení Cloudflare,
* šablona domdocument-template: admin-tools/nastaveni-cloudflare.php, js/modules/admin-tool-cloudflare-settings.mjs).
* Trasa /api/zone-settings je functions/api/zone-settings.js, logika je tady (kvůli testům v .site-checks/zone-settings.test.mjs).
*
*   GET   stav vybraných voleb (SETTINGS) ve všech zónách vlastních domén projektu Pages; [2026-12-09] s ?activity=<zóna>
*         místo stavu poslední zprávy Email Routing zóny (readEmailActivity()); [2026-12-18] s ?insights=<zóna> skeny
*         a nálezy Security Insights zóny (readSecurityInsights()),
*   POST  jedna změna. CO změnit, říká jen token WordPressu – údaj change = { zone, setting, value }; tělo požadavku se
*         nečte. WordPress token vydá jen administrátorovi a jen pro volbu a hodnotu ze svého seznamu, tady se obojí ověří
*         znovu (SETTINGS) a zóna musí patřit vlastní doméně projektu (stejně jako u /api/dashboard/traffic).
*
* Proč přes Pages Function: WordPress (PHP) během požadavku nic nestahuje a API Cloudflare z prohlížeče volat nejde (nemá
* CORS, token by byl ve stránce). Tajný API token s právem zápisu zná jen Cloudflare – tajná proměnná API_TOKEN_SECRET,
* záměrně jiná než DASHBOARD_API_TOKEN (ten smí jen číst). Bez ní nástroj nic neukáže ani nezmění. Oprávnění tokenu:
* functions/README.md, „Nastavení zóny z WordPressu“.
*
* Token WordPressu: stejný klíč, tvar a ověření jako u /api/dashboard (functions/_lib/dashboard.js), jen scope = TOKEN_SCOPE
* (token pro nástěnku tu neplatí a naopak). Token pro změnu má navíc change a jti (id záznamu v historii změn ve WordPressu)
* a platí nejvýš CHANGE_TOKEN_MAX_TTL (WordPress dává 2 minuty). Během platnosti by šel poslat znovu – provede jen tutéž
* změnu, kterou administrátor potvrdil.
*
* Pingbacky Cloudflare jako volbu nemá. Nástroj je filtruje vlastními pravidly WAF (CUSTOM_RULES) ve fázi
* http_request_firewall_custom zóny: pravidlo pozná podle ref, při prvním zapnutí ho založí, pak ho jen zapíná a vypíná
* (vypnuté zůstane v zóně, jde ho upravit i v administraci Cloudflare – úpravu výrazu nástroj nepřepíše). Bezplatný tarif
* má 5 vlastních pravidel na zónu, každé z nich jedno zabere.
*
* Úroveň zabezpečení (security_level): Cloudflare od března 2025 hodnoty low / medium / high nepoužívá (skóre hrozby je vždy
* 0), volba slouží už jen k zapnutí režimu „Pod útokem“ (under_attack). Vypnutí = jiná hodnota; off je jen pro Enterprise,
* proto ji SETTINGS nepovolují. Kterou hodnotu vrátit, posílá WordPress (podle historie změn, jinak medium).
*
* [2026-12-04] API statického webu (skupina „API a adresa .pages.dev“ v nástroji):
* - api_rate_limit: pravidlo omezení počtu požadavků (rate limiting, RATE_LIMIT_RULE) ve fázi RATE_LIMIT_PHASE zóny. Hodnota
*   volby je celé nastavení v jednom textu (parseRateLimit()), nástroj pravidlo pozná podle ref. Zóna s jiným pravidlem
*   a plným limitem tarifu: WordPress smí v tokenu poslat change.replace = ID cizího pravidla, které se smaže (administrátor
*   to potvrdil v okně s popisem a výrazem pravidla).
* - pages_dev_redirect: přesměrování <projekt>.pages.dev (i adres nasazení <hash>.<projekt>.pages.dev) na vlastní doménu
*   webu – Bulk Redirects účtu: seznam přesměrování (redirectListName()) a pravidlo ve fázi REDIRECT_PHASE účtu. Pravidla
*   zóny na .pages.dev neplatí, takže bez přesměrování jde API webu volat mimo rate limiting a režim Pod útokem. Cíl posílá
*   WordPress v tokenu (údaj site, i v tokenu pro čtení) a musí to být vlastní doména projektu. Pravidlo vynechá cesty
*   ADMIN_API_PATHS: nástroje WordPressu volají API na .pages.dev (funguje i s režimem Pod útokem) a předběžný dotaz CORS
*   přesměrování nenásleduje. Token potřebuje navíc oprávnění účtu Account Filter Lists a Bulk URL Redirects (Edit).
*   [2026-12-09] Pravidlo založené dřív, než do ADMIN_API_PATHS přibyla další cesta, ji přesměrovává dál (nasazení výraz
*   v Cloudflare nezmění) – stav ukáže missingPaths a zapnutí (tlačítko Opravit přesměrování) výraz přepíše na aktuální.
*
* [2026-12-08] Bezpečnostní hlavičky pro celou zónu (skupina „Bezpečnostní hlavičky“ v nástroji):
* - strict_transport_security: volba zóny security_header (HSTS v SSL/TLS → Edge Certificates), hodnota volby = hodnota
*   hlavičky (max-age=…; includeSubDomains; preload, parseHsts()). Změna pošle i ostatní pole (nosniff) se stávající hodnotou.
* - frame_ancestors a permissions_policy: pravidla HEADER_RULES ve fázi HEADERS_PHASE zóny (Transform Rules → Response
*   Header), hodnota volby = hodnota hlavičky (u frame-ancestors seznam zdrojů za názvem direktivy). frame-ancestors je
*   vlastní politika Content-Security-Policy přidaná operací add – prohlížeč platí ji i politiku webu (nonce
*   z functions/_middleware.js), operace set by politiku webu přepsala. Výraz pravidla je true = všechny požadavky zóny.
*   Token potřebuje navíc oprávnění zóny Transform Rules (Edit).
*
* [2026-12-09] E-mail na doméně – Cloudflare Email Routing (skupina „E-mail na doméně“ v nástroji, návod „E-mail na vlastní
* doméně“ ve WordPressu). API ověřené 9. 12. 2026 (developers.cloudflare.com/api/resources/email_routing):
* - email_routing: GET /zones/{zóna}/email/routing (enabled, status), zapnutí POST …/email/routing/dns (Cloudflare přidá
*   a zamkne záznamy MX a SPF), vypnutí DELETE …/email/routing/dns (záznamy MX odebere – pošta přestane chodit),
* - email_subaddressing: PATCH /zones/{zóna}/email/routing { support_subaddress } (adresa+cokoli@ jde na pravidlo adresy),
* - email_catch_all: GET a PUT …/email/routing/rules/catch_all – hodnota volby off / drop / forward <cílová adresa>,
* - email_rules: vlastní adresy (pravidla …/email/routing/rules) – nová: forward <adresa> <cíl> / drop <adresa>, existující
*   (ID pravidla v change.target): on / off / delete / drop / forward <cíl> (parseEmailValue()),
* - email_destinations: cílové adresy účtu (/accounts/{účet}/email/routing/addresses) – add <adresa> / delete (ID
*   v change.target). Ověřit adresu musí její majitel odkazem z e-mailu od Cloudflare, nástroj ji jen přidá,
* - email_dns: jen ke čtení – záznamy DNS, které Email Routing potřebuje (GET …/email/routing/dns); veřejné DNS ověřuje
*   modul ve WordPressu (DNS over HTTPS), DMARC jen ukáže,
* - email_activity: poslední zprávy z GraphQL (dataset emailRoutingAdaptive, oprávnění Zone → Analytics → Read) – jen na
*   vyžádání: GET ?activity=<zóna> (readEmailActivity()), nikam se neukládají.
* Token potřebuje navíc Zone → Email Routing Rules → Edit, Account → Email Routing Addresses → Edit a Zone → Analytics → Read
* (Zone Settings → Edit už má). Adresy a předměty zpráv jdou jen do prohlížeče administrátora – historie změn ve WordPressu
* cílové adresy maskuje (databáze WordPressu jde do gitu).
*
* [2026-12-18] Bezpečnostní přehled – Cloudflare Security Insights (skupina „Bezpečnostní přehled“ v nástroji). API ověřené
* 18. 12. 2026 (developers.cloudflare.com/api/resources/security_center, /security/security-insights/how-it-works):
* - security_scan: POST /zones/{zóna}/security-center/insights/scans spustí sken na vyžádání – celé zóny (tělo {}), nebo
*   jednoho typu nálezů ({ issue_type }, SECURITY_ISSUE_TYPES). Cloudflare dovolí SECURITY_SCAN_QUOTA skenů účtu za 24 hodin
*   (zóny i účet dohromady), sken trvá minuty – nástroj pak stav načítá znovu sám,
* - security_insights: jen ke čtení – nálezy zóny (GET …/security-center/insights?dismissed=false), stav skenů a kvóta
*   (GET …/insights/scans). Načte je nástroj zvlášť: GET ?insights=<zóna> (readSecurityInsights()), nikam se neukládají –
*   nálezy popisují slabá místa zóny a databáze WordPressu jde do gitu.
* Token potřebuje navíc Zone → Security Center Insights → Edit (Read stačí jen na čtení).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně.
*/

import {
	ERRORS,
	HttpError,
	SectionError,
	cloudflareApi,
	graphql,
	isoTime,
	json,
	section,
	shortText,
	stringOf,
	verifySignedToken,
	wordpressClaims,
} from './dashboard.js';
import { zoneSummary, zonesFromDomains } from './dashboard-traffic.js';

/** @type {String} \VARS\CLOUDFLARE_SETTINGS::TOKEN_SCOPE */
export const TOKEN_SCOPE = 'ddt-zone-settings';

/** @type {Number} s – nejdelší platnost tokenu pro změnu (WordPress dává \VARS\CLOUDFLARE_SETTINGS::CHANGE_TOKEN_TTL) */
export const CHANGE_TOKEN_MAX_TTL = 300;

/** @type {String} \VARS\CLOUDFLARE_SETTINGS::API_TOKEN_SECRET – tajná proměnná projektu Pages */
export const API_TOKEN_SECRET = 'ZONE_SETTINGS_API_TOKEN';

/** @type {String} fáze vlastních pravidel WAF zóny */
export const CUSTOM_RULES_PHASE = 'http_request_firewall_custom';

/** @type {String} [2026-12-04] fáze pravidel omezení počtu požadavků (rate limiting) zóny */
export const RATE_LIMIT_PHASE = 'http_ratelimit';

/** @type {String} [2026-12-04] fáze Bulk Redirects – vstupní sada pravidel účtu */
export const REDIRECT_PHASE = 'http_request_redirect';

/** @type {String} [2026-12-08] fáze úprav hlaviček odpovědi (Transform Rules → Response Header) zóny */
export const HEADERS_PHASE = 'http_response_headers_transform';

/** @type {String} */
export const ON = 'on';

/** @type {String} */
export const OFF = 'off';

/** @type {String[]} */
const ON_OFF = Object.freeze( [ ON, OFF ] );

/** @type {Object<String, String>} kódy chyb navíc k ERRORS z dashboard.js (texty: \FUNCTIONS\CLOUDFLARE_SETTINGS\getTexts()) */
export const ZONE_ERRORS = Object.freeze( {
	TOKEN_MISSING: 'zone-token-missing', // chybí tajná proměnná API_TOKEN_SECRET
	NO_CHANGE: 'no-change', // POST s tokenem bez platného údaje change
	NOT_ALLOWED: 'not-allowed', // volba nebo hodnota, kterou SETTINGS nedovolují
	FOREIGN_ZONE: 'foreign-zone', // zóna nepatří žádné vlastní doméně projektu
	UNAVAILABLE: 'unavailable', // zóna volbu nevrátila (tarif ji nemá, Cloudflare ji zrušil)
	RULE_LIMIT: 'rule-limit', // [2026-12-04] tarif zóny další pravidlo rate limiting nedovolí (a není co nahradit)
	RULE_GONE: 'rule-gone', // [2026-12-04] pravidlo, které měl nástroj nahradit, v zóně už není
	NO_SITE: 'no-site', // [2026-12-04] token nemá adresu webu (site) mezi vlastními doménami projektu – přesměrování .pages.dev nejde zapnout
	OPERATION_FAILED: 'operation-failed', // [2026-12-04] Cloudflare zápis do seznamu přesměrování nedokončil
	EMAIL_DOMAIN: 'email-domain', // [2026-12-09] vlastní adresa není na doméně zóny
	EMAIL_EXISTS: 'email-exists', // [2026-12-09] pravidlo pro adresu už v zóně je
	EMAIL_NOT_VERIFIED: 'email-not-verified', // [2026-12-09] cílová adresa ještě není ověřená (chyba API 2054)
	BAD_ZONE: 'bad-zone', // [2026-12-09] GET ?activity= bez platného ID zóny; [2026-12-18] i ?insights=
	SCAN_QUOTA: 'scan-quota', // [2026-12-18] Cloudflare další sken na vyžádání nedovolí (SECURITY_SCAN_QUOTA za 24 hodin)
} );

/** @type {Object<String, String>} jak se volba čte a mění */
export const KINDS = Object.freeze( {
	ZONE_SETTING: 'zone-setting', // GET /zones/{zóna}/settings, PATCH /zones/{zóna}/settings/{id} { value } – oprávnění Zone Settings
	BOT_MANAGEMENT: 'bot-management', // GET a PUT /zones/{zóna}/bot_management – oprávnění Bot Management
	CUSTOM_RULE: 'custom-rule', // vlastní pravidlo WAF (CUSTOM_RULES) – oprávnění Zone WAF
	PURGE: 'purge', // POST /zones/{zóna}/purge_cache { purge_everything } – oprávnění Cache Purge
	RATE_LIMIT: 'rate-limit', // [2026-12-04] pravidlo RATE_LIMIT_RULE ve fázi RATE_LIMIT_PHASE zóny – oprávnění Zone WAF
	PAGES_REDIRECT: 'pages-redirect', // [2026-12-04] Bulk Redirects účtu (PAGES_REDIRECT) – oprávnění Account Filter Lists a Bulk URL Redirects
	HSTS: 'hsts', // [2026-12-08] volba zóny HSTS_SETTING (objekt strict_transport_security) – oprávnění Zone Settings
	RESPONSE_HEADER: 'response-header', // [2026-12-08] pravidlo HEADER_RULES ve fázi HEADERS_PHASE zóny – oprávnění Transform Rules
	EMAIL_ROUTING: 'email-routing', // [2026-12-09] Email Routing zóny zapnout / vypnout – oprávnění Zone Settings
	EMAIL_SUBADDRESS: 'email-subaddress', // [2026-12-09] subaddressing (support_subaddress) – oprávnění Zone Settings
	EMAIL_CATCH_ALL: 'email-catch-all', // [2026-12-09] pravidlo catch-all zóny – oprávnění Email Routing Rules
	EMAIL_RULE: 'email-rule', // [2026-12-09] vlastní adresy (pravidla Email Routing) – oprávnění Email Routing Rules
	EMAIL_DESTINATION: 'email-destination', // [2026-12-09] cílové adresy účtu – oprávnění Email Routing Addresses (účet)
	EMAIL_DNS: 'email-dns', // [2026-12-09] jen ke čtení: záznamy DNS pro Email Routing – oprávnění Zone Settings
	EMAIL_ACTIVITY: 'email-activity', // [2026-12-09] jen ke čtení, zvlášť přes GET ?activity= – oprávnění Analytics
	SECURITY_SCAN: 'security-scan', // [2026-12-18] sken Security Insights na vyžádání – oprávnění Security Center Insights (Edit)
	SECURITY_INSIGHTS: 'security-insights', // [2026-12-18] jen ke čtení, zvlášť přes GET ?insights= – oprávnění Security Center Insights
} );

/**
* Pravidla WAF, která nástroj spravuje (klíč = volba v SETTINGS). Výrazy v jazyce pravidel Cloudflare, funkce dostupné
* na všech tarifech (contains).
*
* @type {Object<String, Object>}
*/
export const CUSTOM_RULES = Object.freeze( {
	// Pingback DDoS: útočník pošle tisícům webů s WordPressem pingback s adresou oběti a každý z nich pak adresu stáhne,
	// aby odkaz ověřil – s hlavičkou User-Agent „WordPress/…; …; verifying pingback from <IP>“ (wp-includes/class-wp-xmlrpc-server.php).
	block_pingback_verification: Object.freeze( {
		ref: 'ddt-block-pingback-verification',
		description: 'DDT: blokovat ověřování pingbacků (pingback DDoS) – Nástroje → Nastavení Cloudflare ve WordPressu',
		expression: '(http.user_agent contains "verifying pingback from")',
		action: 'block',
	} ),
	// Příjem pingbacků (XML-RPC pingback.ping) a trackbacků; xmlrpc.php je i cíl hádání hesel (system.multicall).
	block_xmlrpc: Object.freeze( {
		ref: 'ddt-block-xmlrpc',
		description: 'DDT: blokovat xmlrpc.php a wp-trackback.php (příjem pingbacků a trackbacků) – Nástroje → Nastavení Cloudflare ve WordPressu',
		expression: '(http.request.uri.path contains "/xmlrpc.php") or (http.request.uri.path contains "/wp-trackback.php")',
		action: 'block',
	} ),
} );

/**
* [2026-12-04] Pravidlo omezení počtu požadavků na API webu (volba api_rate_limit). Akce je vždy block: výzvu (challenge)
* volání API z JavaScriptu nevyřeší a tarify Free, Pro a Business ji u rate limiting jen škrtí (mitigation_timeout 0). Bez
* vlastní odpovědi – Cloudflare vrátí HTTP 429 a moduly webu ji poznají podle stavu (chyba „rate-limited“). Počítá se podle
* cf.colo.id + ip.src (jediná charakteristika na Free a Pro) a všechny požadavky, i z mezipaměti (requests_to_origin Free
* a Pro nemají – výchozí hodnota false = počítat vše).
*
* @type {Object}
*/
export const RATE_LIMIT_RULE = Object.freeze( {
	ref: 'ddt-api-rate-limit',
	description: 'DDT: omezení počtu požadavků na API webu – Nástroje → Nastavení Cloudflare ve WordPressu',
	action: 'block',
	characteristics: Object.freeze( [ 'cf.colo.id', 'ip.src' ] ),
} );

/** @type {Object<String, String>} [2026-12-04] cesty pravidla → podmínka výrazu (jen pole Path – tarif Free jiná nemá; starts_with bez omezení tarifu) */
export const RATE_LIMIT_PATHS = Object.freeze( {
	api: '(starts_with(http.request.uri.path, "/api/"))', // celé API (na vlastní doméně i nástroje WordPressu – ty ale volají .pages.dev)
	upload: '(http.request.uri.path eq "/api/upload")', // přijímání souborů (functions/api/upload.js)
	auth: '(starts_with(http.request.uri.path, "/api/auth/"))', // přihlašování passkey (functions/api/auth/[[route]].js)
} );

/** @type {String[][]} [2026-12-04] povolené kombinace cest v pořadí hodnoty (api zahrnuje ostatní) */
export const RATE_LIMIT_PATH_SETS = Object.freeze( [ Object.freeze( [ 'api' ] ), Object.freeze( [ 'upload', 'auth' ] ), Object.freeze( [ 'upload' ] ), Object.freeze( [ 'auth' ] ) ] );

/** @type {Number[]} [2026-12-04] s – období počítání, která API Cloudflare přijímá (period) */
export const RATE_LIMIT_PERIODS = Object.freeze( [ 10, 60, 120, 300, 600, 3600 ] );

/** @type {Number[]} [2026-12-04] s – doba blokace po překročení (mitigation_timeout) */
export const RATE_LIMIT_TIMEOUTS = Object.freeze( [ 10, 60, 120, 300, 600, 3600, 86400 ] );

/** @type {Number} [2026-12-04] nejvíc požadavků za období, které nástroj dovolí nastavit */
export const RATE_LIMIT_MAX_REQUESTS = 100000;

/** @type {String} [2026-12-04] hodnota volby pro pravidlo upravené v administraci Cloudflare (výraz, akce, čísla mimo seznamy nástroje) */
export const RATE_LIMIT_CUSTOM = 'custom';

/**
* [2026-12-04] Limity tarifů pro rate limiting (plan.legacy_id zóny → počet pravidel, období, doby blokace) podle
* developers.cloudflare.com/waf/rate-limiting-rules/ (Availability, ověřeno 4. 12. 2026): Free 1 pravidlo, 10 s, 10 s;
* Pro 2, do 1 min, do 1 h; Business 5, do 10 min, do 1 dne; Enterprise podle smlouvy (rules null = nástroj počet nehlídá).
*
* @type {Object<String, Object>}
*/
export const RATE_LIMIT_PLANS = Object.freeze( {
	free: Object.freeze( { rules: 1, periods: Object.freeze( [ 10 ] ), timeouts: Object.freeze( [ 10 ] ) } ),
	pro: Object.freeze( { rules: 2, periods: Object.freeze( [ 10, 60 ] ), timeouts: Object.freeze( [ 10, 60, 120, 300, 600, 3600 ] ) } ),
	business: Object.freeze( { rules: 5, periods: Object.freeze( [ 10, 60, 120, 300, 600 ] ), timeouts: RATE_LIMIT_TIMEOUTS } ),
	enterprise: Object.freeze( { rules: null, periods: RATE_LIMIT_PERIODS, timeouts: RATE_LIMIT_TIMEOUTS } ),
} );

/**
* [2026-12-04] Přesměrování <projekt>.pages.dev na vlastní doménu webu (volba pages_dev_redirect): seznam Bulk Redirects
* účtu s jedinou položkou (redirectItem()) a pravidlo s ref ve fázi REDIRECT_PHASE účtu (redirectExpression()).
*
* @type {Object}
*/
export const PAGES_REDIRECT = Object.freeze( {
	ref: 'ddt-pages-dev-redirect',
	description: 'DDT: přesměrování .pages.dev na vlastní doménu webu – Nástroje → Nastavení Cloudflare ve WordPressu',
	listPrefix: 'ddt_pages_', // + název projektu (redirectListName())
	listDescription: 'DDT: přesměrování .pages.dev projektu Cloudflare Pages na vlastní doménu – spravuje ho WordPress (Nástroje → Nastavení Cloudflare)',
	statusCode: 301,
} );

/**
* @type {String[]} [2026-12-04] API pro nástroje WordPressu (functions/api/ kromě upload a auth) – volají ho na .pages.dev,
* přesměrování je vynechá. Test zone-settings.test.mjs hlídá, že seznam odpovídá souborům ve functions/api/.
*/
export const ADMIN_API_PATHS = Object.freeze( [ '/api/activitypub-comments', '/api/dashboard', '/api/dashboard/activitypub', '/api/dashboard/bing-webmaster', '/api/dashboard/browser-reports', '/api/dashboard/github', '/api/dashboard/internet-archive', '/api/dashboard/orders', '/api/dashboard/pagespeed', '/api/dashboard/polls', '/api/dashboard/referrers', '/api/dashboard/safe-browsing', '/api/dashboard/search-console', '/api/dashboard/security', '/api/dashboard/traffic', '/api/dashboard/uploads', '/api/indexnow', '/api/mentions', '/api/micropub/queue', '/api/upload-notify', '/api/users', '/api/websub/queue', '/api/zone-settings' ] ); // [2026-12-22] + /api/indexnow (tlačítko IndexNow ve výpisu příspěvků – stavový kód odpovědi vyhledávače); [2026-12-08] + /api/upload-notify (oznámení o přijatých souborech); [2026-12-10] + /api/activitypub-comments a /api/dashboard/activitypub (komentáře a počty fediverza ve WordPressu); [2026-12-11] + /api/mentions (zmínky z jiných webů pro WordPress – veřejné /api/webmention a /api/pingback ne: přijímají jen na vlastní doméně); [2026-12-11] + /api/micropub/queue (příspěvky z aplikací pro export WordPressu – veřejné /api/micropub, /api/micropub/media* a /api/indieauth/* ne: aplikace je volají na vlastní doméně); [2026-12-16] + /api/websub/queue (novinky zpřátelených webů pro WordPress – /api/websub/<id> a /api/websub/renew ne: hub a workflow je volají na vlastní doméně); [2026-12-18] + /api/dashboard/security (provoz podle zdroje a bezpečnostní události pro stránku Analytická data); [2026-12-19] + /api/dashboard/search-console (Google Search Console pro stránku Analytická data a nástroj ve WordPressu); [2026-12-22] + /api/dashboard/pagespeed (rychlost webu – Core Web Vitals a měření PageSpeed Insights pro nástroj Rychlost webu a stránku Analytická data); [2026-12-23] + /api/dashboard/internet-archive (stav archivace a kontrola mrtvých odkazů pro nástroj Internet Archive – veřejné /api/internet-archive ne: workflow ho volá na vlastní doméně); [2026-12-23] + /api/dashboard/safe-browsing (Google Safe Browsing pro nástroj Safe Browsing a kontrolu odkazů v editoru – veřejné /api/safe-browsing ne: tls-check ho volá na vlastní doméně); [2026-12-23] + /api/dashboard/browser-reports (hlášení prohlížečů pro nástroj Hlášení prohlížečů – veřejné /api/browser-reports ne: prohlížeče ho volají na vlastní doméně); [2026-12-23] + /api/dashboard/bing-webmaster (Bing Webmaster Tools pro stránku Analytická data a nástroj ve WordPressu); [2026-12-23] + /api/dashboard/polls (výsledky a vynulování anket pro stránku ankety ve WordPressu – veřejné /api/polls ne: hlasuje se jen na vlastní doméně); [2026-12-23] + /api/dashboard/orders (objednávky e-shopu pro WordPress – veřejné /api/orders ne: objednává se jen na vlastní doméně); [2026-12-31] + /api/dashboard/uploads (přijaté soubory a jejich odkazy pro nástroj Přijaté soubory – /R2/… ne: soubory se vydávají jen na vlastní doméně)

/** @type {String} [2026-12-04] doména adres projektů Cloudflare Pages */
export const PAGES_DEV_SUFFIX = '.pages.dev';

/** @type {Object} [2026-12-04] čekání na zápis do seznamu přesměrování (asynchronní operace API) – v testech se mění */
export const OPERATION_POLL = { attempts: 12, delay: 500 };

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-08] Bezpečnostní hlavičky: HSTS (volba zóny) a pravidla Transform Rules pro frame-ancestors a Permissions-Policy.
// Stejná pravidla hodnot má WordPress (\VARS\CLOUDFLARE_SETTINGS::HSTS_…, FRAME_SOURCE_REGEX, PERMISSIONS_MEMBER_REGEX).

/** @type {String} volba zóny s HSTS (value.strict_transport_security = { enabled, max_age, include_subdomains, preload, nosniff }) */
export const HSTS_SETTING = 'security_header';

/** @type {Number[]} s – doby max-age, které nabízí administrace Cloudflare (0 = prohlížeče HSTS zapomenou, 1–6 a 12 měsíců) */
export const HSTS_MAX_AGES = Object.freeze( [ 0, 2592000, 5184000, 7776000, 10368000, 12960000, 15552000, 31536000 ] );

/** @type {Number} s – nejkratší max-age pro preload (podmínka seznamu hstspreload.org, jinak preload nejde) */
export const HSTS_PRELOAD_MIN_AGE = 31536000;

/** @type {RegExp} hodnota volby strict_transport_security = hodnota hlavičky */
const HSTS_PATTERN = /^max-age=(0|[1-9]\d{0,8})(; includeSubDomains)?(; preload)?$/;

/** @type {Number} znaků hodnoty hlavičky z pravidla (frame-ancestors bez názvu direktivy, Permissions-Policy) */
export const HEADER_VALUE_MAX_LENGTH = 1024;

/** @type {String} hodnota volby pro pravidlo upravené v administraci Cloudflare (výraz, operace, jiné hlavičky, hodnota mimo pravidla) */
export const HEADER_CUSTOM = 'custom';

/** @type {String} výraz pravidel hlaviček – všechny požadavky zóny („All incoming requests“) */
export const HEADER_RULE_EXPRESSION = 'true';

/**
* Jeden zdroj direktivy frame-ancestors: 'self', schéma (https:) nebo adresa ([schéma://]hostitel[:port][/cesta], hostitel
* s tečkou, *.doména, * nebo localhost). 'none' smí být jen samo (parseFrameAncestors()). Holé self, none nebo off by byly
* názvy hostitelů bez tečky – ty pravidlo odmítne. \VARS\CLOUDFLARE_SETTINGS::FRAME_SOURCE_REGEX
*
* @type {RegExp}
*/
const FRAME_SOURCE_PATTERN = /^(?:'self'|[a-z][a-z0-9+-]*:|(?:[a-z][a-z0-9+-]*:\/\/)?(?:\*|localhost|(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(?:\d{1,5}|\*))?(?:\/[A-Za-z0-9._~!$&()*+=:@%\/-]*)?)$/i;

/**
* Jedna položka Permissions-Policy: funkce=* nebo funkce=(…) se self a původy v uvozovkách, oddělenými jednou mezerou;
* () = nikdo. \VARS\CLOUDFLARE_SETTINGS::PERMISSIONS_MEMBER_REGEX
*
* @type {RegExp}
*/
const PERMISSIONS_MEMBER_PATTERN = /^([a-z][a-z0-9-]*)=(?:\*|\((?:(?:self|"https?:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?")(?: (?:self|"https?:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?"))*)?\))$/;

/** @returns {?Object} hodnota volby strict_transport_security → { maxAge, includeSubdomains, preload }, nebo null (jen doby HSTS_MAX_AGES, preload jen s includeSubDomains a aspoň rokem) */
export const parseHsts = function ( /** @type {*} */ value )
{

	/** @type {RegExpExecArray|null} */
	const match = HSTS_PATTERN.exec( stringOf( value ) );

	if ( !match ) {
		return null;
	}

	/** @type {Object} */
	const config = { maxAge: Number( match[ 1 ] ), includeSubdomains: Boolean( match[ 2 ] ), preload: Boolean( match[ 3 ] ) };

	return HSTS_MAX_AGES.includes( config.maxAge ) && ( !config.preload || ( config.includeSubdomains && config.maxAge >= HSTS_PRELOAD_MIN_AGE ) ) ? config : null;
};

/** @returns {String} nastavení → hodnota hlavičky Strict-Transport-Security */
export const hstsValue = ( /** @type {Object} */ config ) => `max-age=${ config.maxAge }${ config.includeSubdomains ? '; includeSubDomains' : '' }${ config.preload ? '; preload' : '' }`;

/** @returns {Object} objekt strict_transport_security z API → { maxAge, includeSubdomains, preload } (i u vypnutého – formulář ho předvyplní) */
export const hstsConfigOf = ( /** @type {*} */ sts ) => ( {
	maxAge: Number.isInteger( sts?.max_age ) && sts.max_age >= 0 ? sts.max_age : 0,
	includeSubdomains: sts?.include_subdomains === true,
	preload: sts?.preload === true,
} );

/** @returns {String} objekt strict_transport_security z API → hodnota volby (OFF = Cloudflare hlavičku neposílá) */
export const hstsValueOf = ( /** @type {*} */ sts ) => sts?.enabled === true ? hstsValue( hstsConfigOf( sts ) ) : OFF;

/** @returns {?String} seznam zdrojů frame-ancestors (oddělených jednou mezerou, bez opakování) → týž text, nebo null */
export const parseFrameAncestors = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = stringOf( value );

	if ( text === '\'none\'' ) {
		return text;
	}
	if ( text === '' || text.length > HEADER_VALUE_MAX_LENGTH ) {
		return null;
	}

	/** @type {String[]} */
	const sources = text.split( ' ' );

	return sources.every( ( source ) => FRAME_SOURCE_PATTERN.test( source ) ) && new Set( sources.map( ( source ) => source.toLowerCase() ) ).size === sources.length ? text : null;
};

/** @returns {?String} hodnota Permissions-Policy (položky oddělené „, “, každá funkce jednou) → týž text, nebo null */
export const parsePermissionsPolicy = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = stringOf( value );

	if ( text === '' || text.length > HEADER_VALUE_MAX_LENGTH ) {
		return null;
	}

	/** @type {String[]} */
	const features = [];

	for ( const member of text.split( ', ' ) ) {

		/** @type {RegExpExecArray|null} */
		const match = PERMISSIONS_MEMBER_PATTERN.exec( member );

		if ( !match ) {
			return null;
		}
		features.push( match[ 1 ] );
	}
	return new Set( features ).size === features.length ? text : null;
};

/**
* Pravidla hlaviček, která nástroj spravuje (klíč = volba v SETTINGS): hlavička, operace (add přidá další hlavičku stejného
* názvu, set ji nahradí), text před hodnotou volby a kontrola hodnoty. Pravidlo nástroj pozná podle ref, při prvním
* zapnutí ho založí, úprava přepíše celé pravidlo, vypnutí ho jen vypne (v zóně zůstane).
*
* @type {Object<String, Object>}
*/
export const HEADER_RULES = Object.freeze( {
	frame_ancestors: Object.freeze( {
		ref: 'ddt-header-frame-ancestors',
		description: 'DDT: hlavička Content-Security-Policy frame-ancestors – Nástroje → Nastavení Cloudflare ve WordPressu',
		header: 'Content-Security-Policy',
		operation: 'add', // vlastní politika vedle politiky webu (nonce) – set by ji přepsal
		prefix: 'frame-ancestors ',
		parse: parseFrameAncestors,
	} ),
	permissions_policy: Object.freeze( {
		ref: 'ddt-header-permissions-policy',
		description: 'DDT: hlavička Permissions-Policy – Nástroje → Nastavení Cloudflare ve WordPressu',
		header: 'Permissions-Policy',
		operation: 'set',
		prefix: '',
		parse: parsePermissionsPolicy,
	} ),
} );

/** @returns {Object} pravidlo hlavičky pro hodnotu volby (tělo POST / PATCH) */
export const headerRule = function ( /** @type {String} */ id, /** @type {String} */ value )
{

	/** @type {Object} */
	const definition = HEADER_RULES[ id ];

	return {
		ref: definition.ref,
		description: definition.description,
		expression: HEADER_RULE_EXPRESSION,
		action: 'rewrite',
		action_parameters: { headers: { [ definition.header ]: { operation: definition.operation, value: definition.prefix + value } } },
		enabled: true,
	};
};

/** @returns {?Object} úprava hlavičky name v pravidle ({ operation, value }), název bez ohledu na velikost písmen */
const headerChangeOf = function ( /** @type {*} */ rule, /** @type {String} */ name )
{

	/** @type {*} */
	const headers = rule?.action_parameters?.headers;

	if ( !headers || typeof headers !== 'object' ) {
		return null;
	}

	/** @type {String|undefined} */
	const key = Object.keys( headers ).find( ( header ) => header.toLowerCase() === name.toLowerCase() );

	return key !== undefined && headers[ key ] && typeof headers[ key ] === 'object' ? headers[ key ] : null;
};

/**
* Pravidlo nástroje ze zóny → stav volby: value (OFF = není nebo je vypnuté, HEADER_CUSTOM = upravené v administraci
* Cloudflare), config (hodnota hlavičky podle pravidel nástroje, i u vypnutého – formulář ji předvyplní), raw (hodnota
* hlavičky v pravidle, jak je).
*
* @returns {Object} { value, config, raw, customized }
*/
export const headerStateOf = function ( /** @type {String} */ id, /** @type {*} */ rule )
{
	if ( !rule ) {
		return { value: OFF, config: null, raw: null, customized: false };
	}

	/** @type {Object} */
	const definition = HEADER_RULES[ id ];

	/** @type {?Object} */
	const change = headerChangeOf( rule, definition.header );

	/** @type {?String} */
	const raw = typeof change?.value === 'string' ? change.value : null;

	/** @type {?String} */
	const config = raw !== null && raw.startsWith( definition.prefix ) ? definition.parse( raw.slice( definition.prefix.length ) ) : null;

	/** @type {Boolean} */
	const customized = rule.action !== 'rewrite'
		|| rule.expression !== HEADER_RULE_EXPRESSION
		|| Object.keys( rule.action_parameters?.headers ?? {} ).length !== 1
		|| change?.operation !== definition.operation
		|| config === null;

	return { value: rule.enabled === false ? OFF : ( customized ? HEADER_CUSTOM : config ), config, raw, customized };
};

/** @returns {Object} cizí pravidlo zóny, které mění stejnou hlavičku (pro informaci v nástroji) */
const foreignHeaderRule = ( /** @type {Object} */ rule, /** @type {String} */ name ) => ( {
	id: stringOf( rule?.id ),
	description: shortText( rule?.description ),
	operation: stringOf( headerChangeOf( rule, name )?.operation ),
	enabled: rule?.enabled !== false,
} );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-09] E-mail na doméně – Cloudflare Email Routing

/** @type {String} akce pravidla: přeposlat na cílovou adresu */
export const EMAIL_FORWARD = 'forward';

/** @type {String} akce pravidla: zahodit */
export const EMAIL_DROP = 'drop';

/** @type {String} akce pravidla: Email Worker (nástroj ho jen ukáže) */
export const EMAIL_WORKER = 'worker';

/** @type {String} hodnota volby email_destinations: přidat cílovou adresu */
export const EMAIL_ADD = 'add';

/** @type {String} hodnota volby: smazat pravidlo nebo cílovou adresu (ID v change.target) */
export const EMAIL_DELETE = 'delete';

/** @type {String} \VARS\CLOUDFLARE_SETTINGS::EMAIL_CUSTOM – catch-all nebo pravidlo, které nástroj neumí nastavit (Worker, víc akcí nebo cílů) */
export const EMAIL_CUSTOM = 'custom';

/** @type {Number} položek na stránku seznamu pravidel a cílových adres (API dovolí nejvýš 50) */
export const EMAIL_PER_PAGE = 50;

/** @type {Number} nejvýš stránek seznamu – víc položek nástroj neukáže (truncated) */
export const EMAIL_MAX_PAGES = 5;

/** @type {Number} dní zpět v aktivitě Email Routing (Cloudflare ji drží 31 dní) */
export const EMAIL_ACTIVITY_DAYS = 7;

/** @type {Number} nejvýš zpráv v aktivitě */
export const EMAIL_ACTIVITY_LIMIT = 50;

/** @type {String} předpona názvu pravidla, které nástroj založí (v administraci Cloudflare je vidět, odkud je) */
export const EMAIL_RULE_PREFIX = 'DDT: ';

/** @type {Number} \VARS\CLOUDFLARE_SETTINGS::EMAIL_MAX_LENGTH */
export const EMAIL_MAX_LENGTH = 254;

/** @type {RegExp} e-mailová adresa malými písmeny (\VARS\CLOUDFLARE_SETTINGS::EMAIL_REGEX) */
const EMAIL_PATTERN = /^[a-z0-9._%+-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** @type {RegExp} část vlastní adresy před @ (\VARS\CLOUDFLARE_SETTINGS::EMAIL_LOCAL_REGEX) – bez + (to odděluje subaddressing) */
const EMAIL_LOCAL_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

/** @type {RegExp} ID pravidla Email Routing nebo cílové adresy (\VARS\CLOUDFLARE_SETTINGS::EMAIL_ID_PATTERN) */
const EMAIL_ID_PATTERN = /^[0-9A-Za-z]{1,32}$/;

/** @type {Object<Number, Object>} chyby API Email Routing (errors[].code), které nástroj vysvětlí po svém */
const EMAIL_API_ERRORS = Object.freeze( {
	2054: Object.freeze( { code: ZONE_ERRORS.EMAIL_NOT_VERIFIED, message: 'Cílová adresa ještě není ověřená – její majitel musí kliknout na odkaz v e-mailu od Cloudflare (seznam cílových adres ukazuje stav).' } ),
} );

/** @returns {Boolean} e-mailová adresa (cílová adresa – kdekoli) */
const isEmail = ( /** @type {*} */ text ) => typeof text === 'string' && text.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test( text );

/** @returns {Boolean} vlastní adresa: jako isEmail(), část před @ jen podle EMAIL_LOCAL_PATTERN (doménu zóny ověří až změna) */
const isOwnAddress = ( /** @type {*} */ text ) => isEmail( text ) && EMAIL_LOCAL_PATTERN.test( text.slice( 0, text.lastIndexOf( '@' ) ) );

/**
* Hodnota volby e-mailu → { action, address?, destination? }, nebo null (neplatná). target = change.target ('' = nová
* položka). Stejná pravidla má WordPress (\FUNCTIONS\CLOUDFLARE_SETTINGS\parseEmailValue()) – při změně upravit obě.
*
* @returns {?Object}
*/
export const parseEmailValue = function ( /** @type {String} */ kind, /** @type {*} */ value, /** @type {String} */ target = '' )
{

	/** @type {String[]} */
	const parts = typeof value === 'string' ? value.split( ' ' ) : [];

	const [ action, first, second ] = parts;

	switch ( kind ) {
		case KINDS.EMAIL_CATCH_ALL:
			if ( target !== '' ) {
				return null;
			}
			if ( parts.length === 1 && ( action === OFF || action === EMAIL_DROP ) ) {
				return { action };
			}
			return parts.length === 2 && action === EMAIL_FORWARD && isEmail( first ) ? { action, destination: first } : null;
		case KINDS.EMAIL_RULE:
			if ( target === '' ) {
				if ( parts.length === 2 && action === EMAIL_DROP && isOwnAddress( first ) ) {
					return { action, address: first };
				}
				return parts.length === 3 && action === EMAIL_FORWARD && isOwnAddress( first ) && isEmail( second ) ? { action, address: first, destination: second } : null;
			}
			if ( parts.length === 1 && [ ON, OFF, EMAIL_DROP, EMAIL_DELETE ].includes( action ) ) {
				return { action };
			}
			return parts.length === 2 && action === EMAIL_FORWARD && isEmail( first ) ? { action, destination: first } : null;
		case KINDS.EMAIL_DESTINATION:
			if ( target === '' ) {
				return parts.length === 2 && action === EMAIL_ADD && isEmail( first ) ? { action, destination: first } : null;
			}
			return parts.length === 1 && action === EMAIL_DELETE ? { action } : null;
	}
	return null;
};

/** @returns {Object} { action (EMAIL_FORWARD / EMAIL_DROP / EMAIL_WORKER / EMAIL_CUSTOM), destinations } – akce pravidla Email Routing */
export const emailActionOf = function ( /** @type {*} */ rule )
{

	/** @type {Array} */
	const actions = Array.isArray( rule?.actions ) ? rule.actions : [];

	/** @type {*} */
	const action = actions.length === 1 ? actions[ 0 ] : null;

	/** @type {String[]} */
	const values = Array.isArray( action?.value ) ? action.value.filter( ( item ) => typeof item === 'string' ).map( ( item ) => item.toLowerCase() ) : [];

	switch ( action?.type ) {
		case EMAIL_FORWARD:
			return { action: values.length ? EMAIL_FORWARD : EMAIL_CUSTOM, destinations: values };
		case EMAIL_DROP:
			return { action: EMAIL_DROP, destinations: [] };
		case EMAIL_WORKER:
			return { action: EMAIL_WORKER, destinations: values }; // název Workeru
	}
	return { action: EMAIL_CUSTOM, destinations: [] };
};

/** @returns {String} akce pravidla jako hodnota volby: forward <cíl> / drop / custom (víc cílů, Worker) – pro hodnotu před změnou a po ní */
export const emailActionValue = function ( /** @type {*} */ rule )
{
	const { action, destinations } = emailActionOf( rule );

	if ( action === EMAIL_FORWARD && destinations.length === 1 ) {
		return `${ EMAIL_FORWARD } ${ destinations[ 0 ] }`;
	}
	return action === EMAIL_DROP ? EMAIL_DROP : EMAIL_CUSTOM;
};

/** @returns {String} hodnota volby email_catch_all z pravidla catch-all: off (vypnutý), drop, forward <cíl>, nebo custom */
export const catchAllValueOf = ( /** @type {*} */ rule ) => rule?.enabled === true ? emailActionValue( rule ) : OFF;

/** @returns {Boolean} pravidlo catch-all (matcher all) – seznam vlastních adres ho vynechá */
const isCatchAll = ( /** @type {*} */ rule ) => Array.isArray( rule?.matchers ) && rule.matchers.some( ( matcher ) => matcher?.type === 'all' );

/** @returns {Object} pravidlo Email Routing → položka seznamu vlastních adres (address null = jiné podmínky než jedna adresa) */
export const emailRuleOf = function ( /** @type {*} */ rule )
{

	/** @type {*} */
	const matcher = Array.isArray( rule?.matchers ) && rule.matchers.length === 1 ? rule.matchers[ 0 ] : null;

	return {
		id: stringOf( rule?.id ) || stringOf( rule?.tag ),
		address: matcher?.type === 'literal' && matcher.field === 'to' && stringOf( matcher.value ) !== '' ? matcher.value.toLowerCase() : null,
		...emailActionOf( rule ),
		enabled: rule?.enabled !== false,
		name: shortText( rule?.name ),
	};
};

/** @returns {Object} cílová adresa účtu → { id, email, verified (čas ověření, null = čeká), created } */
const destinationOf = ( /** @type {*} */ item ) => ( {
	id: stringOf( item?.id ) || stringOf( item?.tag ),
	email: stringOf( item?.email ).toLowerCase(),
	verified: stringOf( item?.verified ) || null,
	created: stringOf( item?.created ) || null,
} );

/** @returns {Object} záznam DNS, který Email Routing potřebuje */
const emailRecordOf = ( /** @type {*} */ record ) => ( {
	type: stringOf( record?.type ),
	name: stringOf( record?.name ),
	content: stringOf( record?.content ).slice( 0, 2048 ), // klíč DKIM má kolem 400 znaků
	priority: Number.isInteger( record?.priority ) ? record.priority : null,
	ttl: Number.isInteger( record?.ttl ) ? record.ttl : null,
} );

/**
* Všechny položky seznamu API Cloudflare po stránkách EMAIL_PER_PAGE, nejvýš EMAIL_MAX_PAGES (pak truncated).
*
* @returns {Promise<Object>} { items, truncated }
*/
export const readList = async function ( /** @type {String} */ token, /** @type {String} */ path )
{

	/** @type {Array} */
	const items = [];

	for ( let page = 1; page <= EMAIL_MAX_PAGES; page++ ) {

		/** @type {*} */
		const result = await cloudflareApi( token, `${ path }?page=${ page }&per_page=${ EMAIL_PER_PAGE }` );

		/** @type {Array} */
		const batch = Array.isArray( result ) ? result : [];

		items.push( ...batch );
		if ( batch.length < EMAIL_PER_PAGE ) {
			return { items, truncated: false };
		}
	}
	return { items, truncated: true };
};

/** @returns {Promise<Object>} { items, truncated } – cílové adresy účtu (stejné pro všechny zóny) */
const readDestinations = ( /** @type {String} */ token, /** @type {String} */ account ) => readList( token, `/accounts/${ account }/email/routing/addresses` );

/** @returns {Promise<Object>} { settings, dns, rules, catchAll } – Email Routing zóny (každá část může být { error }) */
const readEmail = async function ( /** @type {String} */ token, /** @type {String} */ zone )
{

	/** @type {String} */
	const base = `/zones/${ zone }/email/routing`;

	const [ settings, dns, rules, catchAll ] = await Promise.all( [
		section( async () => ( { config: await cloudflareApi( token, base ) } ) ),
		section( async () => ( { records: await cloudflareApi( token, base + '/dns' ) } ) ),
		section( () => readList( token, base + '/rules' ) ),
		section( async () => ( { rule: await cloudflareApi( token, base + '/rules/catch_all' ) } ) ),
	] );

	return { settings, dns, rules, catchAll };
};

/**
* Stav voleb e-mailu jedné zóny (část shapeValues()). email = readEmail() + destinations (readDestinations()), bez něj
* (undefined) volby nejde zjistit.
*
* @returns {Object} stav volby, nebo { error }
*/
const emailState = function ( /** @type {String} */ id, /** @type {String} */ kind, /** @type {?Object} */ email )
{

	/** @type {Object} */
	const base = { value: '', editable: true, modifiedOn: null, timeRemaining: null };

	/** @type {Object|undefined} část odpovědi, ze které volba je */
	const part = email ? {
		[ KINDS.EMAIL_ROUTING ]: email.settings,
		[ KINDS.EMAIL_SUBADDRESS ]: email.settings,
		[ KINDS.EMAIL_CATCH_ALL ]: email.catchAll,
		[ KINDS.EMAIL_RULE ]: email.rules,
		[ KINDS.EMAIL_DESTINATION ]: email.destinations,
		[ KINDS.EMAIL_DNS ]: email.dns,
		[ KINDS.EMAIL_ACTIVITY ]: {},
	}[ kind ] : undefined;

	if ( !part ) {
		return unavailable( id );
	}
	if ( part.error ) {
		return { error: part.error };
	}

	/** @type {String} doména zóny podle Email Routing (vlastní adresy jen na ní) */
	const domain = stringOf( email.settings?.config?.name ).toLowerCase() || null;

	switch ( kind ) {
		case KINDS.EMAIL_ROUTING:
			return {
				...base,
				value: part.config?.enabled === true ? ON : OFF,
				modifiedOn: stringOf( part.config?.modified ) || null,
				status: stringOf( part.config?.status ) || null, // ready / unconfigured / misconfigured / misconfigured/locked / unlocked
				domain,
			};
		case KINDS.EMAIL_SUBADDRESS:
			return { ...base, value: part.config?.support_subaddress === true ? ON : OFF };
		case KINDS.EMAIL_CATCH_ALL:
			return { ...base, value: catchAllValueOf( part.rule ), ...emailActionOf( part.rule ), enabled: part.rule?.enabled === true };
		case KINDS.EMAIL_RULE:
			return { ...base, domain, items: part.items.filter( ( rule ) => !isCatchAll( rule ) ).map( emailRuleOf ), truncated: part.truncated };
		case KINDS.EMAIL_DESTINATION:
			return { ...base, items: part.items.map( destinationOf ), truncated: part.truncated };
		case KINDS.EMAIL_DNS:
			return { ...base, editable: false, domain, records: ( Array.isArray( part.records ) ? part.records : [] ).map( emailRecordOf ) };
	}
	return { ...base, editable: false }; // EMAIL_ACTIVITY: zprávy načte nástroj zvlášť (GET ?activity=)
};

/** @type {String[]} druhy voleb e-mailu */
const EMAIL_KINDS = Object.freeze( [ KINDS.EMAIL_ROUTING, KINDS.EMAIL_SUBADDRESS, KINDS.EMAIL_CATCH_ALL, KINDS.EMAIL_RULE, KINDS.EMAIL_DESTINATION, KINDS.EMAIL_DNS, KINDS.EMAIL_ACTIVITY ] );

/** @type {String[]} druhy voleb e-mailu, jejichž hodnotu ověří parseEmailValue() */
const EMAIL_VALUE_KINDS = Object.freeze( [ KINDS.EMAIL_CATCH_ALL, KINDS.EMAIL_RULE, KINDS.EMAIL_DESTINATION ] );

/** @type {String[]} druhy voleb, u kterých změna míří na jednu položku seznamu (change.target) */
const TARGET_KINDS = Object.freeze( [ KINDS.EMAIL_RULE, KINDS.EMAIL_DESTINATION ] );

/** @type {String} [2026-12-18] hodnota volby security_scan: sken celé zóny (tělo {}); jinak typ nálezů ze SECURITY_ISSUE_TYPES */
export const SECURITY_SCAN_FULL = 'full';

/** @type {String[]} [2026-12-18] typy nálezů Security Insights (issue_type v API) – sken jen jednoho typu */
export const SECURITY_ISSUE_TYPES = Object.freeze( [ 'compliance_violation', 'email_security', 'exposed_infrastructure', 'insecure_configuration', 'weak_authentication', 'configuration_suggestion' ] );

/** @type {String[]} [2026-12-18] závažnost nálezu od nejvyšší (severity v API) – pořadí výpisu */
export const SECURITY_SEVERITIES = Object.freeze( [ 'Critical', 'Moderate', 'Low' ] );

/** @type {Number} [2026-12-18] skenů na vyžádání za 24 hodin na účet (zóny i účet dohromady) – jen do textů, hlídá Cloudflare */
export const SECURITY_SCAN_QUOTA = 5;

/** @type {Number} [2026-12-18] nejvýš nálezů v odpovědi GET ?insights= (per_page, API dovolí 1000) */
export const SECURITY_INSIGHTS_LIMIT = 200;

/** @type {String[]} [2026-12-18] servery, na které smí vést odkaz „jak opravit“ nálezu (resolve_link) – jiné nástroj zahodí */
export const RESOLVE_LINK_HOSTS = Object.freeze( [ 'dash.cloudflare.com', 'developers.cloudflare.com', 'www.cloudflare.com' ] );

/**
* Volby, které nástroj čte a mění: id → { kind, values (povolené hodnoty změny – prázdné = jen ke čtení), field (bot
* management), number (hodnota je v API číslo), boolean (v API true / false, tady on / off) }. Stejný seznam s popisky má
* WordPress (\FUNCTIONS\CLOUDFLARE_SETTINGS\getDefinitions()) – při změně upravit oba. Hodnoty podle API Cloudflare
* (Zone settings, Bot Management), ověřeno 27. 11. 2026.
*
* @type {Object<String, Object>}
*/
export const SETTINGS = Object.freeze( {
	security_level: Object.freeze( { kind: KINDS.ZONE_SETTING, values: Object.freeze( [ 'essentially_off', 'low', 'medium', 'high', 'under_attack' ] ) } ),
	browser_check: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	challenge_ttl: Object.freeze( { kind: KINDS.ZONE_SETTING, values: Object.freeze( [ '300', '900', '1800', '2700', '3600', '7200', '10800', '14400', '28800', '57600', '86400', '604800', '2592000', '31536000' ] ), number: true } ),
	bot_fight_mode: Object.freeze( { kind: KINDS.BOT_MANAGEMENT, field: 'fight_mode', values: ON_OFF, boolean: true } ),
	ai_bots_protection: Object.freeze( { kind: KINDS.BOT_MANAGEMENT, field: 'ai_bots_protection', values: Object.freeze( [ 'block', 'disabled', 'only_on_ad_pages' ] ) } ),
	crawler_protection: Object.freeze( { kind: KINDS.BOT_MANAGEMENT, field: 'crawler_protection', values: Object.freeze( [ 'enabled', 'disabled' ] ) } ),
	block_pingback_verification: Object.freeze( { kind: KINDS.CUSTOM_RULE, values: ON_OFF } ),
	block_xmlrpc: Object.freeze( { kind: KINDS.CUSTOM_RULE, values: ON_OFF } ),
	api_rate_limit: Object.freeze( { kind: KINDS.RATE_LIMIT, values: Object.freeze( [ OFF ] ) } ), // [2026-12-04] + každá hodnota, kterou přijme parseRateLimit()
	pages_dev_redirect: Object.freeze( { kind: KINDS.PAGES_REDIRECT, values: ON_OFF } ), // [2026-12-04]
	development_mode: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	always_online: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	purge_cache: Object.freeze( { kind: KINDS.PURGE, values: Object.freeze( [ 'everything' ] ) } ),
	ssl: Object.freeze( { kind: KINDS.ZONE_SETTING, values: Object.freeze( [] ) } ), // jen ke čtení – špatná hodnota web shodí (chyba 525 / 526, nekonečné přesměrování)
	always_use_https: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	automatic_https_rewrites: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	min_tls_version: Object.freeze( { kind: KINDS.ZONE_SETTING, values: Object.freeze( [ '1.0', '1.1', '1.2', '1.3' ] ) } ),
	strict_transport_security: Object.freeze( { kind: KINDS.HSTS, values: Object.freeze( [ OFF ] ) } ), // [2026-12-08] + každá hodnota, kterou přijme parseHsts()
	frame_ancestors: Object.freeze( { kind: KINDS.RESPONSE_HEADER, values: Object.freeze( [ OFF ] ) } ), // [2026-12-08] + každá hodnota, kterou přijme parseFrameAncestors()
	permissions_policy: Object.freeze( { kind: KINDS.RESPONSE_HEADER, values: Object.freeze( [ OFF ] ) } ), // [2026-12-08] + každá hodnota, kterou přijme parsePermissionsPolicy()
	email_obfuscation: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	rocket_loader: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	hotlink_protection: Object.freeze( { kind: KINDS.ZONE_SETTING, values: ON_OFF } ),
	email_routing: Object.freeze( { kind: KINDS.EMAIL_ROUTING, values: ON_OFF } ), // [2026-12-09] e-mail na doméně (Email Routing)
	email_destinations: Object.freeze( { kind: KINDS.EMAIL_DESTINATION, values: Object.freeze( [] ) } ), // + každá hodnota, kterou přijme parseEmailValue()
	email_rules: Object.freeze( { kind: KINDS.EMAIL_RULE, values: Object.freeze( [] ) } ), // + parseEmailValue()
	email_catch_all: Object.freeze( { kind: KINDS.EMAIL_CATCH_ALL, values: Object.freeze( [] ) } ), // + parseEmailValue()
	email_subaddressing: Object.freeze( { kind: KINDS.EMAIL_SUBADDRESS, values: ON_OFF } ),
	email_dns: Object.freeze( { kind: KINDS.EMAIL_DNS, values: Object.freeze( [] ) } ), // jen ke čtení
	email_activity: Object.freeze( { kind: KINDS.EMAIL_ACTIVITY, values: Object.freeze( [] ) } ), // jen ke čtení (GET ?activity=)
	security_scan: Object.freeze( { kind: KINDS.SECURITY_SCAN, values: Object.freeze( [ SECURITY_SCAN_FULL, ...SECURITY_ISSUE_TYPES ] ) } ), // [2026-12-18] Security Insights: spustit sken
	security_insights: Object.freeze( { kind: KINDS.SECURITY_INSIGHTS, values: Object.freeze( [] ) } ), // [2026-12-18] jen ke čtení (GET ?insights=)
} );

/** @type {String[]} pole nastavení bot managementu na bezplatném tarifu (Bot Fight Mode), která se při změně pošlou se stávající hodnotou */
export const BOT_MANAGEMENT_FIELDS = Object.freeze( [ 'fight_mode', 'enable_js', 'ai_bots_protection', 'crawler_protection', 'is_robots_txt_managed', 'cf_robots_variant' ] );

/** @type {RegExp} ID zóny */
const ZONE_PATTERN = /^[0-9a-f]{32}$/;

/** @type {RegExp} id záznamu v historii změn ve WordPressu */
const JTI_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** @type {RegExp} [2026-12-04] ID pravidla v sadě pravidel Cloudflare */
const RULE_ID_PATTERN = /^[0-9a-f]{32}$/;

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

/** @returns {Boolean} */
const hasSetting = ( /** @type {String} */ id ) => Object.hasOwn( SETTINGS, id );

/** @returns {Object} volby fetch() pro požadavek s tělem JSON */
const jsonRequest = function ( /** @type {String} */ method, /** @type {Object} */ body )
{
	return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify( body ) };
};

/** @returns {String} hodnota z API → hodnota nástroje (on / off, číslo jako text) */
export const valueOf = function ( /** @type {Object} */ definition, /** @type {*} */ raw )
{
	if ( definition.boolean ) {
		return raw === true ? ON : OFF;
	}
	return typeof raw === 'string' || typeof raw === 'number' ? String( raw ) : '';
};

/** @returns {*} hodnota nástroje → hodnota pro API */
export const apiValueOf = function ( /** @type {Object} */ definition, /** @type {String} */ value )
{
	if ( definition.boolean ) {
		return value === ON;
	}
	return definition.number ? Number( value ) : value;
};

/** @returns {Object} volba zóny z REST /zones/{zóna}/settings → stav pro nástroj */
const settingState = function ( /** @type {Object} */ definition, /** @type {*} */ item )
{
	return {
		value: valueOf( definition, item?.value ),
		editable: item?.editable !== false && definition.values.length > 0,
		modifiedOn: stringOf( item?.modified_on ) || null,
		timeRemaining: Number.isFinite( item?.time_remaining ) ? item.time_remaining : null, // development_mode: s do automatického vypnutí
	};
};

/** @returns {Object} { error } – zóna volbu nevrátila */
const unavailable = ( /** @type {String} */ id ) => ( { error: { code: ZONE_ERRORS.UNAVAILABLE, message: `Zóna volbu ${ id } nevrátila – tarif zóny ji nemá, nebo ji Cloudflare zrušil.` } } );

/**
* Vstupní sada pravidel fáze zóny nebo účtu ($base = /zones/{zóna} nebo /accounts/{účet}). Bez pravidel ve fázi ji
* Cloudflare nemá (404) – pak { id: '', rules: [] }. [2026-12-04] obecná (dřív jen readCustomRules()).
*
* @returns {Promise<Object>} { id, rules }
*/
export const readRuleset = async function ( /** @type {String} */ token, /** @type {String} */ base, /** @type {String} */ phase )
{
	try {

		/** @type {*} */
		const ruleset = await cloudflareApi( token, `${ base }/rulesets/phases/${ phase }/entrypoint` );

		return { id: stringOf( ruleset?.id ), rules: Array.isArray( ruleset?.rules ) ? ruleset.rules : [] };
	} catch ( error ) {
		if ( error instanceof SectionError && error.details?.status === 404 ) {
			return { id: '', rules: [] };
		}
		throw error;
	}
};

/** @returns {Promise<Object>} { id, rules } – vstupní sada fáze CUSTOM_RULES_PHASE zóny */
export const readCustomRules = ( /** @type {String} */ token, /** @type {String} */ zone ) => readRuleset( token, `/zones/${ zone }`, CUSTOM_RULES_PHASE );

/** @returns {Object} tělo PATCH pravidla sady: pole pravidla ze zóny (úprava potřebuje celé pravidlo) a změny z changes */
const ruleBody = function ( /** @type {Object} */ existing, /** @type {Object} */ changes )
{

	/** @type {Object} */
	const body = { ...changes };

	for ( const field of [ 'action', 'expression', 'description', 'ref', 'action_parameters', 'logging', 'ratelimit' ] ) {
		if ( existing[ field ] !== undefined && !Object.hasOwn( body, field ) ) {
			body[ field ] = existing[ field ];
		}
	}
	return body;
};

/**
* Přidá pravidlo do vstupní sady fáze: na konec existující sady (ostatní pravidla zůstanou), nebo sadu založí s tímto jediným.
*
* @returns {Promise<void>}
*/
const addRule = async function ( /** @type {String} */ token, /** @type {String} */ base, /** @type {String} */ phase, /** @type {String} */ rulesetId, /** @type {Object} */ rule )
{
	if ( rulesetId !== '' ) {
		await cloudflareApi( token, `${ base }/rulesets/${ rulesetId }/rules`, jsonRequest( 'POST', rule ) );
	} else {
		await cloudflareApi( token, `${ base }/rulesets/phases/${ phase }/entrypoint`, jsonRequest( 'PUT', { rules: [ rule ] } ) );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-04] Rate limiting API webu

/** @type {RegExp} hodnota volby api_rate_limit: cesty;počet;období;blokace (např. upload,auth;20;10;10) */
const RATE_LIMIT_PATTERN = /^([a-z]+(?:,[a-z]+)*);([1-9]\d{0,5});(\d{1,5});(\d{1,5})$/;

/**
* Hodnota volby api_rate_limit → nastavení, nebo null (neplatná). Jen kombinace cest z RATE_LIMIT_PATH_SETS, období
* a doby blokace ze seznamů API – co dovolí tarif zóny, hlídá až applyRateLimit().
*
* @returns {?Object} { paths, requests, period, timeout }
*/
export const parseRateLimit = function ( /** @type {*} */ value )
{

	/** @type {RegExpExecArray|null} */
	const match = RATE_LIMIT_PATTERN.exec( stringOf( value ) );

	if ( !match ) {
		return null;
	}

	/** @type {String[]} */
	const paths = match[ 1 ].split( ',' );

	/** @type {String[]|undefined} */
	const set = RATE_LIMIT_PATH_SETS.find( ( item ) => item.length === paths.length && item.every( ( path, index ) => path === paths[ index ] ) );

	/** @type {Object} */
	const config = { paths: set, requests: Number( match[ 2 ] ), period: Number( match[ 3 ] ), timeout: Number( match[ 4 ] ) };

	return set && config.requests <= RATE_LIMIT_MAX_REQUESTS && RATE_LIMIT_PERIODS.includes( config.period ) && RATE_LIMIT_TIMEOUTS.includes( config.timeout ) ? config : null;
};

/** @returns {String} nastavení → hodnota volby api_rate_limit */
export const rateLimitValue = ( /** @type {Object} */ config ) => `${ config.paths.join( ',' ) };${ config.requests };${ config.period };${ config.timeout }`;

/** @returns {String} výraz pravidla pro kombinaci cest */
export const rateLimitExpression = ( /** @type {String[]} */ paths ) => paths.map( ( path ) => RATE_LIMIT_PATHS[ path ] ).join( ' or ' );

/** @returns {Object} pravidlo rate limiting pro nastavení (tělo POST / PATCH) */
export const rateLimitRule = function ( /** @type {Object} */ config )
{
	return {
		ref: RATE_LIMIT_RULE.ref,
		description: RATE_LIMIT_RULE.description,
		expression: rateLimitExpression( config.paths ),
		action: RATE_LIMIT_RULE.action,
		ratelimit: {
			characteristics: [ ...RATE_LIMIT_RULE.characteristics ],
			period: config.period,
			requests_per_period: config.requests,
			mitigation_timeout: config.timeout,
		},
		enabled: true,
	};
};

/**
* Pravidlo nástroje ze zóny → nastavení (pro předvyplnění formuláře, i u vypnutého) a jestli ho někdo upravil v administraci
* Cloudflare tak, že ho nástroj neumí popsat (výraz, akce, charakteristiky, čísla mimo seznamy).
*
* @returns {Object} { config: { paths ([] = výraz nástroj nezná), requests, period, timeout } | null, customized }
*/
export const rateLimitConfigOf = function ( /** @type {*} */ rule )
{
	if ( !rule ) {
		return { config: null, customized: false };
	}

	/** @type {*} */
	const limit = rule.ratelimit ?? {};

	/** @type {String[]} */
	const paths = RATE_LIMIT_PATH_SETS.find( ( set ) => rateLimitExpression( set ) === rule.expression ) ?? [];

	/** @type {Function} */
	const integer = ( /** @type {*} */ number ) => Number.isInteger( number ) ? number : null;

	/** @type {Object} */
	const config = { paths: [ ...paths ], requests: integer( limit.requests_per_period ), period: integer( limit.period ), timeout: integer( limit.mitigation_timeout ) };

	/** @type {String[]} */
	const characteristics = Array.isArray( limit.characteristics ) ? limit.characteristics.map( String ).sort() : [];

	/** @type {Boolean} */
	const customized = paths.length === 0
		|| rule.action !== RATE_LIMIT_RULE.action
		|| characteristics.join( ' ' ) !== [ ...RATE_LIMIT_RULE.characteristics ].sort().join( ' ' )
		|| parseRateLimit( rateLimitValue( config ) ) === null;

	return { config, customized };
};

/** @returns {String} hodnota volby api_rate_limit podle pravidla v zóně (OFF = není nebo je vypnuté) */
export const rateLimitValueOf = function ( /** @type {*} */ rule )
{
	if ( !rule || rule.enabled === false ) {
		return OFF;
	}

	/** @type {Object} */
	const { config, customized } = rateLimitConfigOf( rule );

	return customized ? RATE_LIMIT_CUSTOM : rateLimitValue( config );
};

/** @returns {Object} limity tarifu zóny pro rate limiting: { plan (legacy_id, null = neznámý), rules (null = nehlídá se), periods, timeouts } */
export const rateLimitLimits = function ( /** @type {*} */ planId )
{

	/** @type {String} */
	const plan = stringOf( planId ).toLowerCase();

	/** @type {Object} neznámý tarif (token nevidí zónu): všechny hodnoty – co tarif nedovolí, odmítne Cloudflare */
	const limits = Object.hasOwn( RATE_LIMIT_PLANS, plan ) ? RATE_LIMIT_PLANS[ plan ] : { rules: null, periods: RATE_LIMIT_PERIODS, timeouts: RATE_LIMIT_TIMEOUTS };

	return { plan: plan === '' ? null : plan, rules: limits.rules, periods: [ ...limits.periods ], timeouts: [ ...limits.timeouts ] };
};

/** @returns {Object} cizí pravidlo rate limiting zóny pro nástroj (popis, výraz – administrátor ho může nechat nahradit) */
const foreignRule = ( /** @type {Object} */ rule ) => ( { id: stringOf( rule?.id ), description: shortText( rule?.description ), expression: shortText( rule?.expression ), enabled: rule?.enabled !== false } );

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-04] Přesměrování <projekt>.pages.dev na vlastní doménu

/** @type {RegExp} doména webu z tokenu (údaj site): malá písmena, aspoň jedna tečka, punycode */
const SITE_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** @returns {String} doména webu z tokenu WordPressu, '' = žádná nebo neplatná */
export const siteOf = function ( /** @type {Object} */ payload )
{

	/** @type {String} */
	const site = stringOf( payload?.site ).toLowerCase();

	return SITE_PATTERN.test( site ) && !site.endsWith( PAGES_DEV_SUFFIX ) ? site : '';
};

/** @returns {String} název seznamu Bulk Redirects pro projekt (jen a–z, 0–9 a _, nejvýš 50 znaků) */
export const redirectListName = ( /** @type {String} */ project ) => ( PAGES_REDIRECT.listPrefix + project.toLowerCase().replace( /[^a-z0-9]/g, '_' ) ).slice( 0, 50 );

/** @returns {String} výraz pravidla: adresy ze seznamu kromě API pro nástroje WordPressu */
export const redirectExpression = ( /** @type {String} */ listName ) => `(http.request.full_uri in $${ listName }) and not (http.request.uri.path in {${ ADMIN_API_PATHS.map( ( path ) => `"${ path }"` ).join( ' ' ) }})`;

/**
* [2026-12-09] Cesty ADMIN_API_PATHS, které výraz pravidla nevynechává – pravidlo z doby, kdy cesta v seznamu ještě nebyla
* (nasazení výraz v Cloudflare nezmění), nebo výraz upravený v administraci Cloudflare. Nástroje WordPressu na ně pak
* z .pages.dev nedostanou odpověď (předběžný dotaz CORS přesměrování nenásleduje).
*
* @returns {String[]}
*/
export const redirectMissingPaths = ( /** @type {*} */ rule ) => rule ? ADMIN_API_PATHS.filter( ( path ) => !stringOf( rule.expression ).includes( `"${ path }"` ) ) : [];

/** @returns {Object} pravidlo přesměrování (tělo POST) */
export const redirectRule = ( /** @type {String} */ listName ) => ( {
	ref: PAGES_REDIRECT.ref,
	description: PAGES_REDIRECT.description,
	expression: redirectExpression( listName ),
	action: 'redirect',
	action_parameters: { from_list: { name: listName, key: 'http.request.full_uri' } },
	enabled: true,
} );

/**
* Položka seznamu: <projekt>.pages.dev i subdomény (adresy nasazení), všechny cesty, se zachováním cesty a dotazu. Bez
* schématu = http i https. Stejné volby jako návod Cloudflare „Redirecting *.pages.dev to a custom domain“.
*
* @returns {Object}
*/
export const redirectItem = ( /** @type {String} */ project, /** @type {String} */ site ) => ( {
	redirect: {
		source_url: `${ project }${ PAGES_DEV_SUFFIX }/`,
		target_url: `https://${ site }/`,
		status_code: PAGES_REDIRECT.statusCode,
		include_subdomains: true,
		subpath_matching: true,
		preserve_path_suffix: true,
		preserve_query_string: true,
	},
} );

/** @returns {String} doména ze zdrojové adresy položky (bez schématu i se schématem) */
const sourceHost = function ( /** @type {*} */ url )
{
	try {
		return new URL( /^https?:\/\//i.test( stringOf( url ) ) ? stringOf( url ) : 'https://' + stringOf( url ) ).hostname;
	} catch {
		return '';
	}
};

/** @returns {Boolean} položka v seznamu je stejná jako redirectItem() (jinak se přepíše) */
const sameRedirect = function ( /** @type {*} */ current, /** @type {Object} */ wanted )
{
	return Boolean( current ) && sourceHost( current.source_url ) === sourceHost( wanted.source_url ) && stringOf( current.target_url ).replace( /\/?$/, '/' ) === wanted.target_url
		&& [ 'status_code', 'include_subdomains', 'subpath_matching', 'preserve_path_suffix', 'preserve_query_string' ].every( ( field ) => current[ field ] === wanted[ field ] );
};

/**
* Stav přesměrování projektu v účtu: seznam (podle názvu), položka pro <projekt>.pages.dev, pravidlo (podle ref).
*
* @returns {Promise<Object>} { listName, list: { id } | null, item: { source_url, target_url, … } | null, rulesetId, rule | null }
*/
export const readPagesRedirect = async function ( /** @type {String} */ token, /** @type {Object} */ claims )
{

	/** @type {String} */
	const base = `/accounts/${ claims.account }`;

	/** @type {String} */
	const listName = redirectListName( claims.project );

	/** @type {Array} */
	const [ lists, ruleset ] = await Promise.all( [ cloudflareApi( token, `${ base }/rules/lists` ), readRuleset( token, base, REDIRECT_PHASE ) ] );

	/** @type {*} */
	const list = ( Array.isArray( lists ) ? lists : [] ).find( ( item ) => item?.name === listName && item?.kind === 'redirect' ) ?? null;

	/** @type {*} */
	const items = list ? await cloudflareApi( token, `${ base }/rules/lists/${ stringOf( list.id ) }/items` ) : [];

	/** @type {String} */
	const source = claims.project + PAGES_DEV_SUFFIX;

	return {
		listName,
		list: list ? { id: stringOf( list.id ) } : null,
		item: ( Array.isArray( items ) ? items : [] ).map( ( item ) => item?.redirect ).find( ( redirect ) => redirect && sourceHost( redirect.source_url ) === source ) ?? null,
		rulesetId: ruleset.id,
		rule: ruleset.rules.find( ( rule ) => rule?.ref === PAGES_REDIRECT.ref ) ?? null,
	};
};

/** @returns {String} ON = pravidlo je zapnuté a seznam má položku pro .pages.dev */
const redirectValueOf = ( /** @type {Object} */ state ) => state.rule && state.rule.enabled !== false && state.item ? ON : OFF;

/**
* Čeká na dokončení zápisu do seznamu (POST/PUT položek je asynchronní – vrátí operation_id). Nedokončený po
* OPERATION_POLL = { pending: true } (pravidlo se zapne i tak, položka do seznamu za chvíli dojde).
*
* @returns {Promise<Object>} { pending }
*/
const waitForOperation = async function ( /** @type {String} */ token, /** @type {String} */ base, /** @type {*} */ operation )
{

	/** @type {String} */
	const id = stringOf( operation?.operation_id );

	if ( id === '' ) {
		return { pending: false };
	}
	for ( let attempt = 0; attempt < OPERATION_POLL.attempts; attempt++ ) {
		if ( attempt > 0 ) {
			await new Promise( ( resolve ) => setTimeout( resolve, OPERATION_POLL.delay ) );
		}

		/** @type {*} */
		const status = await cloudflareApi( token, `${ base }/rules/lists/bulk_operations/${ id }` );

		if ( status?.status === 'completed' ) {
			return { pending: false };
		}
		if ( status?.status === 'failed' ) {
			throw new HttpError( 502, ZONE_ERRORS.OPERATION_FAILED, `Cloudflare zápis do seznamu přesměrování nedokončil: ${ shortText( status?.error ) || 'bez popisu chyby' }.` );
		}
	}
	return { pending: true };
};

/**
* Stav voleb jedné zóny z odpovědí API (každá část může být { error }). Vyčleněné kvůli testům.
*
* @returns {Object<String, Object>} id volby → { value, editable, modifiedOn, timeRemaining, … }, nebo { error }
*/
export const shapeValues = function ( /** @type {Object} */ parts )
{
	const { settings, bots, rules } = parts;

	/** @type {Object} [2026-12-04] pravidla rate limiting zóny, tarif zóny (plan.legacy_id) a přesměrování .pages.dev (stav účtu, stejný pro všechny zóny) */
	const { rateLimits = { id: '', rules: [] }, plan = null, redirect = null, site = '', project = '' } = parts;

	/** @type {Object} [2026-12-08] pravidla úprav hlaviček odpovědi zóny (fáze HEADERS_PHASE) */
	const { headers = { id: '', rules: [] } } = parts;

	/** @type {?Object} [2026-12-09] Email Routing zóny (readEmail()) a cílové adresy účtu – bez nich volby e-mailu nejde zjistit */
	const { email = null } = parts;

	/** @type {Map<String, Object>} */
	const settingsById = new Map( ( Array.isArray( settings?.items ) ? settings.items : [] ).map( ( item ) => [ stringOf( item?.id ), item ] ) );

	/** @type {Object<String, Object>} */
	const values = {};

	for ( const [ id, definition ] of Object.entries( SETTINGS ) ) {
		switch ( definition.kind ) {
			case KINDS.ZONE_SETTING:
				values[ id ] = settings.error ? { error: settings.error } : ( settingsById.has( id ) ? settingState( definition, settingsById.get( id ) ) : unavailable( id ) );
				break;
			case KINDS.BOT_MANAGEMENT:
				if ( bots.error ) {
					values[ id ] = { error: bots.error };
				} else if ( bots.config?.[ definition.field ] === undefined ) {
					values[ id ] = unavailable( id );
				} else {
					values[ id ] = { value: valueOf( definition, bots.config[ definition.field ] ), editable: true, modifiedOn: null, timeRemaining: null };
				}
				break;
			case KINDS.CUSTOM_RULE: {
				if ( rules.error ) {
					values[ id ] = { error: rules.error };
					break;
				}

				/** @type {Object|undefined} */
				const rule = rules.rules.find( ( item ) => item?.ref === CUSTOM_RULES[ id ].ref );

				values[ id ] = {
					value: rule && rule.enabled !== false ? ON : OFF,
					editable: true,
					modifiedOn: stringOf( rule?.last_updated ) || null,
					timeRemaining: null,
					exists: Boolean( rule ), // pravidlo v zóně je (zapnuté nebo vypnuté); bez něj ho zapnutí založí
					customized: Boolean( rule ) && rule.expression !== CUSTOM_RULES[ id ].expression, // výraz někdo upravil v administraci Cloudflare
				};
				break;
			}
			case KINDS.PURGE:
				values[ id ] = { value: '', editable: true, modifiedOn: null, timeRemaining: null }; // akce, ne stav
				break;
			case KINDS.RATE_LIMIT: { // [2026-12-04]
				if ( rateLimits.error ) {
					values[ id ] = { error: rateLimits.error };
					break;
				}

				/** @type {Object|undefined} */
				const rule = rateLimits.rules.find( ( item ) => item?.ref === RATE_LIMIT_RULE.ref );

				/** @type {Object} */
				const { config, customized } = rateLimitConfigOf( rule );

				values[ id ] = {
					value: rateLimitValueOf( rule ),
					editable: true,
					modifiedOn: stringOf( rule?.last_updated ) || null,
					timeRemaining: null,
					exists: Boolean( rule ),
					customized,
					config, // i u vypnutého pravidla – formulář ho předvyplní
					limits: rateLimitLimits( plan ),
					total: rateLimits.rules.length, // všechna pravidla fáze (i vypnutá) – tarif je počítá do limitu
					others: rateLimits.rules.filter( ( item ) => item?.ref !== RATE_LIMIT_RULE.ref ).map( foreignRule ),
				};
				break;
			}
			case KINDS.PAGES_REDIRECT: { // [2026-12-04]
				if ( !redirect ) {
					values[ id ] = unavailable( id );
					break;
				}
				if ( redirect.error ) {
					values[ id ] = { error: redirect.error };
					break;
				}

				/** @type {Object|null} */
				const wanted = site !== '' ? redirectItem( project, site ).redirect : null;

				values[ id ] = {
					value: redirectValueOf( redirect ),
					editable: site !== '', // bez adresy webu v tokenu není kam přesměrovat
					modifiedOn: stringOf( redirect.rule?.last_updated ) || null,
					timeRemaining: null,
					exists: Boolean( redirect.rule ),
					customized: Boolean( redirect.rule ) && redirect.rule.expression !== redirectExpression( redirect.listName ),
					missingPaths: redirectMissingPaths( redirect.rule ), // [2026-12-09] API pro WordPress, které pravidlo přesměrovává – zapnutí výraz přepíše
					source: project + PAGES_DEV_SUFFIX,
					target: stringOf( redirect.item?.target_url ) || null, // kam seznam teď přesměrovává
					expectedTarget: wanted?.target_url ?? null, // kam má (adresa webu z WordPressu)
					outdated: Boolean( redirect.item && wanted ) && !sameRedirect( redirect.item, wanted ), // položka se liší – zapnutí ji přepíše
				};
				break;
			}
			case KINDS.HSTS: { // [2026-12-08]
				if ( settings.error ) {
					values[ id ] = { error: settings.error };
					break;
				}

				/** @type {*} */
				const item = settingsById.get( HSTS_SETTING );

				/** @type {*} */
				const sts = item?.value?.strict_transport_security;

				if ( !sts || typeof sts !== 'object' ) {
					values[ id ] = unavailable( HSTS_SETTING );
					break;
				}
				values[ id ] = {
					value: hstsValueOf( sts ),
					editable: item.editable !== false,
					modifiedOn: stringOf( item.modified_on ) || null,
					timeRemaining: null,
					config: hstsConfigOf( sts ), // i u vypnutého – formulář ho předvyplní
					nosniff: sts.nosniff === true, // X-Content-Type-Options: nosniff – stejná volba zóny, změna ho zachová
				};
				break;
			}
			case KINDS.RESPONSE_HEADER: { // [2026-12-08]
				if ( headers.error ) {
					values[ id ] = { error: headers.error };
					break;
				}

				/** @type {Object} */
				const definition = HEADER_RULES[ id ];

				/** @type {Object|undefined} */
				const rule = headers.rules.find( ( item ) => item?.ref === definition.ref );

				/** @type {Object} */
				const state = headerStateOf( id, rule );

				values[ id ] = {
					value: state.value,
					editable: true,
					modifiedOn: stringOf( rule?.last_updated ) || null,
					timeRemaining: null,
					exists: Boolean( rule ),
					customized: state.customized,
					config: state.config,
					raw: state.customized && state.raw !== null ? shortText( state.raw ) : null, // hodnota upraveného pravidla – nástroj ji ukáže
					others: headers.rules.filter( ( item ) => item?.ref !== definition.ref && headerChangeOf( item, definition.header ) !== null ).map( ( item ) => foreignHeaderRule( item, definition.header ) ),
				};
				break;
			}
			case KINDS.SECURITY_SCAN: // [2026-12-18] stav skenů a nálezy načte nástroj zvlášť (GET ?insights=) – tady jen, že volba je
			case KINDS.SECURITY_INSIGHTS:
				values[ id ] = { value: '', editable: definition.kind === KINDS.SECURITY_SCAN, modifiedOn: null, timeRemaining: null };
				break;
			default:
				if ( EMAIL_KINDS.includes( definition.kind ) ) { // [2026-12-09]
					values[ id ] = emailState( id, definition.kind, email );
				}
		}
	}
	return values;
};

/**
* @returns {Promise<Object>} zóna se stavem voleb; redirect = stav přesměrování .pages.dev (readPagesRedirect(), společný
* pro všechny zóny), claims.site a claims.project pro jeho popis; [2026-12-09] destinations = cílové adresy Email Routing
* účtu (readDestinations(), také společné)
*/
const readZone = async function ( /** @type {String} */ token, /** @type {Object} */ zone, /** @type {?Object} */ redirect = null, /** @type {Object} */ claims = {}, /** @type {?Object} */ destinations = null )
{
	const [ details, settings, bots, rules, rateLimits, headers, email ] = await Promise.all( [
		section( async () => {

			/** @type {*} */
			const data = await cloudflareApi( token, `/zones/${ zone.id }` );

			return { ...zoneSummary( data ), planId: stringOf( data?.plan?.legacy_id ) || null }; // [2026-12-04] tarif pro limity rate limiting
		} ),
		section( async () => ( { items: await cloudflareApi( token, `/zones/${ zone.id }/settings` ) } ) ),
		section( async () => ( { config: await cloudflareApi( token, `/zones/${ zone.id }/bot_management` ) } ) ),
		section( () => readCustomRules( token, zone.id ) ),
		section( () => readRuleset( token, `/zones/${ zone.id }`, RATE_LIMIT_PHASE ) ), // [2026-12-04]
		section( () => readRuleset( token, `/zones/${ zone.id }`, HEADERS_PHASE ) ), // [2026-12-08] pravidla hlaviček
		readEmail( token, zone.id ), // [2026-12-09] Email Routing (části mají chyby samy)
	] );

	return {
		id: zone.id,
		domains: zone.domains,
		...( details.error ? { name: null, status: null, paused: false, plan: null, planId: null, detailsError: details.error } : details ),
		values: shapeValues( { settings, bots, rules, rateLimits, headers, plan: details.error ? null : details.planId, redirect, site: stringOf( claims.site ), project: stringOf( claims.project ), email: { ...email, destinations: destinations ?? unavailable( 'email_destinations' ) } } ),
		customRules: rules.error ? { error: rules.error } : { total: rules.rules.length }, // bezplatný tarif: 5 pravidel na zónu
	};
};

/** @returns {String[]} všechny vlastní domény projektu (v zónách účtu i mimo ně) */
const projectDomains = ( /** @type {Object} */ found ) => [ ...found.zones.flatMap( ( zone ) => zone.domains ), ...found.external ].map( ( domain ) => domain.toLowerCase() );

/** @returns {Promise<Object>} { zones: [{ id, domains }], external, skipped } – vlastní domény projektu Pages a jejich zóny */
const findZones = function ( /** @type {String} */ token, /** @type {Object} */ claims )
{
	return cloudflareApi( token, `/accounts/${ claims.account }/pages/projects/${ claims.project }/domains` ).then( zonesFromDomains );
};

/**
* GET: stav voleb ve všech zónách vlastních domén projektu. Žádná paměť – nástroj má ukazovat stav po poslední změně.
*
* @returns {Promise<Object>} { version, generatedAt, target, settings: { apiToken }, cloudflare: { zones: { items, external, skipped } } | { error } }
*/
export const buildZoneSettingsReport = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time = now() )
{

	/** @type {String} */
	const token = String( env[ API_TOKEN_SECRET ] ?? '' ).trim();

	/** @type {Object} */
	const report = {
		version: 1,
		generatedAt: isoTime( time ),
		target: { account: claims.account, project: claims.project },
		settings: { apiToken: token !== '' },
	};

	if ( token === '' ) {
		report.cloudflare = { error: { code: ZONE_ERRORS.TOKEN_MISSING, message: `Chybí tajná proměnná ${ API_TOKEN_SECRET } (API token s právem měnit nastavení zóny).` } };
		return report;
	}
	if ( claims.account === '' || claims.project === '' ) {
		report.cloudflare = { error: { code: ERRORS.NOT_CONFIGURED, message: 'WordPress nemá vyplněné ID účtu Cloudflare nebo název projektu Pages – zónu API hledá podle vlastních domén projektu.' } };
		return report;
	}

	/** @type {Object} */
	const found = await section( () => findZones( token, claims ) );

	if ( found.error ) {
		report.cloudflare = { error: found.error };
		return report;
	}
	if ( !found.zones.length ) {
		report.cloudflare = { error: { code: ERRORS.NO_ZONE, message: 'Projekt nemá vlastní doménu v zóně Cloudflare.', domains: found.external } };
		return report;
	}

	/** @type {String} [2026-12-04] cíl přesměrování .pages.dev – jen vlastní doména projektu */
	const site = projectDomains( found ).includes( claims.site ) ? claims.site : '';

	/** @type {Object[]} [2026-12-04] stav účtu: jednou pro všechny zóny; [2026-12-09] + cílové adresy Email Routing */
	const [ redirect, destinations ] = await Promise.all( [ section( () => readPagesRedirect( token, claims ) ), section( () => readDestinations( token, claims.account ) ) ] );

	report.cloudflare = {
		zones: {
			items: await Promise.all( found.zones.map( ( zone ) => readZone( token, zone, redirect, { ...claims, site }, destinations ) ) ),
			external: found.external,
			skipped: found.skipped,
		},
	};
	return report;
};

/**
* Údaj change z tokenu WordPressu: { zone, setting, value } a jti. [2026-12-04] + replace (rate limiting), [2026-12-09]
* + target: ID pravidla Email Routing nebo cílové adresy, které změna mění.
*
* @returns {Object} { zone, setting, value, replace?, target?, jti }
*/
export const changeOf = function ( /** @type {Object} */ payload )
{

	/** @type {*} */
	const change = payload?.change;

	if ( !change || typeof change !== 'object' || Array.isArray( change ) || !ZONE_PATTERN.test( stringOf( change.zone ) ) || stringOf( change.setting ) === '' || typeof change.value !== 'string' ) {
		throw new HttpError( 400, ZONE_ERRORS.NO_CHANGE, 'Token WordPressu neříká, co změnit (údaj change).' );
	}
	if ( change.replace !== undefined && !RULE_ID_PATTERN.test( stringOf( change.replace ) ) ) { // [2026-12-04] ID pravidla rate limiting, které změna nahradí
		throw new HttpError( 400, ZONE_ERRORS.NO_CHANGE, 'Token WordPressu má neplatné ID pravidla k nahrazení (údaj change.replace).' );
	}
	if ( change.target !== undefined && !EMAIL_ID_PATTERN.test( stringOf( change.target ) ) ) { // [2026-12-09]
		throw new HttpError( 400, ZONE_ERRORS.NO_CHANGE, 'Token WordPressu má neplatné ID položky (údaj change.target).' );
	}
	if ( !Number.isInteger( payload.iat ) || !Number.isInteger( payload.exp ) || payload.exp - payload.iat > CHANGE_TOKEN_MAX_TTL ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu pro změnu má příliš dlouhou platnost.' );
	}
	return {
		zone: change.zone,
		setting: change.setting,
		value: change.value,
		...( change.replace !== undefined ? { replace: change.replace } : {} ),
		...( change.target !== undefined ? { target: change.target } : {} ),
		jti: JTI_PATTERN.test( stringOf( payload.jti ) ) ? payload.jti : '',
	};
};

/**
* [2026-12-04] Změna je povolená: volba ze SETTINGS a hodnota z jejích values (api_rate_limit i každá platná podle
* parseRateLimit()); replace jen u zapnutí rate limiting. [2026-12-08] Hlavičky: i každá hodnota podle parseHsts(),
* resp. kontroly pravidla v HEADER_RULES (jen v přesném tvaru, jak ho skládá WordPress). [2026-12-09] E-mail: hodnoty
* podle parseEmailValue(), target jen u vlastních adres a cílových adres.
*
* @returns {Boolean}
*/
export const isAllowedChange = function ( /** @type {Object} */ change )
{
	if ( !hasSetting( change.setting ) ) {
		return false;
	}

	/** @type {Object} */
	const definition = SETTINGS[ change.setting ];

	/** @type {Boolean} */
	const valueAllowed = definition.values.includes( change.value )
		|| ( definition.kind === KINDS.RATE_LIMIT && parseRateLimit( change.value ) !== null )
		|| ( definition.kind === KINDS.HSTS && parseHsts( change.value ) !== null )
		|| ( definition.kind === KINDS.RESPONSE_HEADER && HEADER_RULES[ change.setting ].parse( change.value ) === change.value )
		|| ( EMAIL_VALUE_KINDS.includes( definition.kind ) && parseEmailValue( definition.kind, change.value, change.target ?? '' ) !== null ); // [2026-12-09]

	return valueAllowed
		&& ( change.replace === undefined || ( definition.kind === KINDS.RATE_LIMIT && change.value !== OFF ) )
		&& ( change.target === undefined || TARGET_KINDS.includes( definition.kind ) ); // [2026-12-09]
};

/**
* [2026-12-04] Rate limiting API webu: zapne / upraví / vypne pravidlo RATE_LIMIT_RULE zóny. Vypnuté pravidlo v zóně
* zůstane (jako pravidla WAF), tarif ho ale počítá do limitu. Nové pravidlo se přidá jen do volného místa podle tarifu,
* nebo místo cizího pravidla replace (smaže se – administrátor to potvrdil; jeho popis a výraz vrátí výsledek).
*
* @returns {Promise<Object>} { before, after, replaced: { id, description, expression } | null, created }
*/
const applyRateLimit = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {String} */ value, /** @type {String} */ replace = '' )
{

	/** @type {String} */
	const base = `/zones/${ zone }`;

	/** @type {?Object} */
	const config = value === OFF ? null : parseRateLimit( value );

	/** @type {Array} tarif jen pro zapnutí; když ho token nevidí, hlídá limity Cloudflare */
	const [ ruleset, details ] = await Promise.all( [ readRuleset( token, base, RATE_LIMIT_PHASE ), config ? section( () => cloudflareApi( token, base ) ) : null ] );

	/** @type {Object|undefined} */
	const existing = ruleset.rules.find( ( item ) => item?.ref === RATE_LIMIT_RULE.ref );

	/** @type {String} */
	const before = rateLimitValueOf( existing );

	/** @type {Function} */
	const rulePath = ( /** @type {*} */ id ) => `${ base }/rulesets/${ ruleset.id }/rules/${ stringOf( id ) }`;

	if ( !config ) {
		if ( existing && existing.enabled !== false ) {
			await cloudflareApi( token, rulePath( existing.id ), jsonRequest( 'PATCH', ruleBody( existing, { enabled: false } ) ) );
		}
		return { before, after: OFF, replaced: null, created: false };
	}

	/** @type {Object} */
	const limits = rateLimitLimits( details && !details.error ? details.plan?.legacy_id : null );

	if ( limits.plan !== null && ( !limits.periods.includes( config.period ) || !limits.timeouts.includes( config.timeout ) ) ) {
		throw new HttpError( 400, ZONE_ERRORS.NOT_ALLOWED, `Tarif zóny (${ limits.plan }) dovolí období ${ limits.periods.join( ', ' ) } s a blokaci ${ limits.timeouts.join( ', ' ) } s.` );
	}

	/** @type {Object} */
	const rule = rateLimitRule( config );

	if ( existing ) { // úprava celého pravidla – i výraz upravený v administraci Cloudflare nahradí nastavení z nástroje
		await cloudflareApi( token, rulePath( existing.id ), jsonRequest( 'PATCH', rule ) );
		return { before, after: value, replaced: null, created: false };
	}

	/** @type {?Object} */
	let replaced = null;

	if ( replace !== '' ) {

		/** @type {Object|undefined} */
		const foreign = ruleset.rules.find( ( item ) => stringOf( item?.id ) === replace );

		if ( !foreign ) {
			throw new HttpError( 409, ZONE_ERRORS.RULE_GONE, 'Pravidlo, které měl nástroj nahradit, v zóně už není – načtěte stav znovu.' );
		}
		await cloudflareApi( token, rulePath( foreign.id ), { method: 'DELETE' } );
		replaced = foreignRule( foreign );
	} else if ( limits.rules !== null && ruleset.rules.length >= limits.rules ) {
		throw new HttpError( 409, ZONE_ERRORS.RULE_LIMIT, `Tarif zóny (${ limits.plan }) dovolí ${ limits.rules } pravidel rate limiting a všechna jsou obsazená – vyberte pravidlo, které nástroj nahradí, nebo některé smažte v administraci Cloudflare.` );
	}
	try {
		await addRule( token, base, RATE_LIMIT_PHASE, ruleset.id, rule );
	} catch ( error ) {
		if ( replaced && error instanceof SectionError ) { // cizí pravidlo už je smazané – ať o něm administrátor ví
			throw new SectionError( error.code, `${ error.message } Nahrazované pravidlo „${ replaced.description || replaced.id }“ (${ replaced.expression }) už je smazané.`, error.details );
		}
		throw error;
	}
	return { before, after: value, replaced, created: true };
};

/**
* [2026-12-04] Přesměrování .pages.dev: zapnutí založí seznam (když není), zapíše do něj položku pro <projekt>.pages.dev
* (přepíše celý seznam – je jen pro tento projekt) a zapne / založí pravidlo; vypnutí jen vypne pravidlo (seznam zůstane).
* Výraz pravidla upravený v administraci Cloudflare zůstane – [2026-12-09] kromě výrazu, který nevynechává všechny
* ADMIN_API_PATHS (redirectMissingPaths()): ten zapnutí přepíše na redirectExpression() (expressionUpdated: true).
*
* @returns {Promise<Object>} { before, after, created, pending, target, expressionUpdated }
*/
const applyPagesRedirect = async function ( /** @type {String} */ token, /** @type {Object} */ claims, /** @type {String} */ value )
{

	/** @type {String} */
	const base = `/accounts/${ claims.account }`;

	/** @type {Object} */
	const state = await readPagesRedirect( token, claims );

	/** @type {String} */
	const before = redirectValueOf( state );

	/** @type {Function} */
	const rulePath = ( /** @type {*} */ id ) => `${ base }/rulesets/${ state.rulesetId }/rules/${ stringOf( id ) }`;

	if ( value === OFF ) {
		if ( state.rule && state.rule.enabled !== false ) {
			await cloudflareApi( token, rulePath( state.rule.id ), jsonRequest( 'PATCH', ruleBody( state.rule, { enabled: false } ) ) );
		}
		return { before, after: OFF, created: false, pending: false, target: stringOf( state.item?.target_url ) || null };
	}

	/** @type {Object} */
	const item = redirectItem( claims.project, claims.site );

	/** @type {String} */
	let listId = state.list?.id ?? '';

	if ( listId === '' ) {

		/** @type {*} */
		const created = await cloudflareApi( token, `${ base }/rules/lists`, jsonRequest( 'POST', { name: state.listName, kind: 'redirect', description: PAGES_REDIRECT.listDescription } ) );

		listId = stringOf( created?.id );
	}

	/** @type {Object} */
	let operation = { pending: false };

	if ( !sameRedirect( state.item, item.redirect ) ) {
		operation = await waitForOperation( token, base, await cloudflareApi( token, `${ base }/rules/lists/${ listId }/items`, jsonRequest( 'PUT', [ item ] ) ) );
	}
	/** @type {Boolean} */
	const expressionUpdated = redirectMissingPaths( state.rule ).length > 0; // [2026-12-09] starší výraz bez nové cesty API

	if ( state.rule ) {
		if ( state.rule.enabled === false || expressionUpdated ) {
			await cloudflareApi( token, rulePath( state.rule.id ), jsonRequest( 'PATCH', ruleBody( state.rule, { enabled: true, ...( expressionUpdated ? { expression: redirectExpression( state.listName ) } : {} ) } ) ) );
		}
	} else {
		await addRule( token, base, REDIRECT_PHASE, state.rulesetId, redirectRule( state.listName ) );
	}
	return { before, after: ON, created: !state.rule, pending: operation.pending, target: item.redirect.target_url, expressionUpdated };
};

/**
* [2026-12-08] HSTS: PATCH volby security_header s celým objektem strict_transport_security – ostatní pole (nosniff) se
* stávající hodnotou. Vypnutí jen vypne posílání hlavičky (max-age a příznaky zůstanou pro další zapnutí).
*
* @returns {Promise<Object>} { before, after, modifiedOn }
*/
const applyHsts = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {String} */ value )
{

	/** @type {String} */
	const path = `/zones/${ zone }/settings/${ HSTS_SETTING }`;

	/** @type {*} */
	const current = await cloudflareApi( token, path );

	/** @type {*} */
	const sts = current?.value?.strict_transport_security;

	/** @type {?Object} */
	const config = value === OFF ? null : parseHsts( value );

	/** @type {Object} */
	const kept = hstsConfigOf( sts );

	/** @type {Object} */
	const wanted = {
		enabled: config !== null,
		max_age: ( config ?? kept ).maxAge,
		include_subdomains: ( config ?? kept ).includeSubdomains,
		preload: ( config ?? kept ).preload,
		nosniff: sts?.nosniff === true,
	};

	/** @type {*} */
	const updated = await cloudflareApi( token, path, jsonRequest( 'PATCH', { value: { strict_transport_security: wanted } } ) );

	return {
		before: hstsValueOf( sts ),
		after: hstsValueOf( updated?.value?.strict_transport_security ?? wanted ),
		modifiedOn: stringOf( updated?.modified_on ) || null,
	};
};

/**
* [2026-12-08] Hlavička z HEADER_RULES: zapnutí / změna hodnoty založí pravidlo (na konec sady fáze, nebo novou sadu) nebo
* přepíše celé existující (i upravené v administraci Cloudflare), vypnutí ho jen vypne.
*
* @returns {Promise<Object>} { before, after, created }
*/
const applyHeaderRule = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {String} */ id, /** @type {String} */ value )
{

	/** @type {String} */
	const base = `/zones/${ zone }`;

	/** @type {Object} */
	const ruleset = await readRuleset( token, base, HEADERS_PHASE );

	/** @type {Object|undefined} */
	const existing = ruleset.rules.find( ( item ) => item?.ref === HEADER_RULES[ id ].ref );

	/** @type {String} */
	const before = headerStateOf( id, existing ).value;

	/** @type {Function} */
	const rulePath = ( /** @type {*} */ ruleId ) => `${ base }/rulesets/${ ruleset.id }/rules/${ stringOf( ruleId ) }`;

	if ( value === OFF ) {
		if ( existing && existing.enabled !== false ) {
			await cloudflareApi( token, rulePath( existing.id ), jsonRequest( 'PATCH', ruleBody( existing, { enabled: false } ) ) );
		}
		return { before, after: OFF, created: false };
	}
	if ( existing ) {
		await cloudflareApi( token, rulePath( existing.id ), jsonRequest( 'PATCH', headerRule( id, value ) ) );
		return { before, after: value, created: false };
	}
	await addRule( token, base, HEADERS_PHASE, ruleset.id, headerRule( id, value ) );
	return { before, after: value, created: true };
};

/** @returns {Array} [2026-12-09] akce pravidla Email Routing pro změnu (parseEmailValue()) */
const emailActions = ( /** @type {Object} */ parsed ) => parsed.action === EMAIL_FORWARD ? [ { type: EMAIL_FORWARD, value: [ parsed.destination ] } ] : [ { type: EMAIL_DROP } ];

/** @returns {Object} [2026-12-09] tělo PUT pravidla Email Routing: pole ze zóny (úprava potřebuje celé pravidlo) a změny z changes */
const emailRuleBody = function ( /** @type {*} */ existing, /** @type {Object} */ changes )
{

	/** @type {Object} */
	const body = {};

	for ( const field of [ 'actions', 'matchers', 'enabled', 'name', 'priority' ] ) {
		if ( existing?.[ field ] !== undefined && existing[ field ] !== null ) {
			body[ field ] = existing[ field ];
		}
	}
	return { ...body, ...changes };
};

/**
* [2026-12-09] Změna e-mailu (Email Routing) – hodnota už ověřená v isAllowedChange(). Vlastní adresa musí být na doméně
* zóny (podle Email Routing) a nesmí v zóně už být. Chybu API 2054 (cílová adresa není ověřená) vrátí s vysvětlením.
*
* @returns {Promise<Object>} { before, after, created }
*/
const applyEmail = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {String} */ id, /** @type {String} */ value, /** @type {String} */ target, /** @type {Object} */ claims )
{

	/** @type {String} */
	const kind = SETTINGS[ id ].kind;

	/** @type {?Object} */
	const parsed = parseEmailValue( kind, value, target );

	/** @type {String} */
	const base = `/zones/${ zone }/email/routing`;

	try {
		switch ( kind ) {
			case KINDS.EMAIL_ROUTING: {

				/** @type {*} */
				const current = await cloudflareApi( token, base );

				/** @type {String} */
				const before = current?.enabled === true ? ON : OFF;

				if ( before === value ) {
					return { before, after: value, created: false };
				}
				if ( value === ON ) { // Cloudflare přidá a zamkne záznamy MX a SPF (a DKIM)

					/** @type {*} */
					const updated = await cloudflareApi( token, base + '/dns', jsonRequest( 'POST', {} ) );

					return { before, after: updated?.enabled === false ? OFF : ON, created: false };
				}
				await cloudflareApi( token, base + '/dns', { method: 'DELETE' } ); // odebere i záznamy MX – pošta pro doménu přestane chodit
				return { before, after: OFF, created: false };
			}
			case KINDS.EMAIL_SUBADDRESS: {

				/** @type {*} */
				const current = await cloudflareApi( token, base );

				/** @type {*} */
				const updated = await cloudflareApi( token, base, jsonRequest( 'PATCH', { support_subaddress: value === ON } ) );

				return { before: current?.support_subaddress === true ? ON : OFF, after: typeof updated?.support_subaddress === 'boolean' ? ( updated.support_subaddress ? ON : OFF ) : value, created: false };
			}
			case KINDS.EMAIL_CATCH_ALL: {

				/** @type {String} */
				const path = base + '/rules/catch_all';

				/** @type {*} */
				const current = await cloudflareApi( token, path );

				/** @type {Boolean} vypnutí nechá akci, jak je (i Worker) – catch-all jen přestane platit */
				const keep = parsed.action === OFF && Array.isArray( current?.actions ) && current.actions.length > 0;

				/** @type {Object} */
				const body = {
					actions: keep ? current.actions : emailActions( parsed ),
					matchers: [ { type: 'all' } ],
					enabled: parsed.action !== OFF,
					...( stringOf( current?.name ) !== '' ? { name: current.name } : {} ),
				};

				/** @type {*} */
				const updated = await cloudflareApi( token, path, jsonRequest( 'PUT', body ) );

				return { before: catchAllValueOf( current ), after: catchAllValueOf( updated && typeof updated === 'object' ? updated : body ), created: false };
			}
			case KINDS.EMAIL_RULE: {
				if ( target === '' ) {
					const [ settings, rules ] = await Promise.all( [ cloudflareApi( token, base ), readList( token, base + '/rules' ) ] );

					/** @type {String} */
					const domain = stringOf( settings?.name ).toLowerCase();

					if ( domain === '' || !parsed.address.endsWith( '@' + domain ) ) {
						throw new HttpError( 400, ZONE_ERRORS.EMAIL_DOMAIN, `Adresa ${ parsed.address } není na doméně zóny (${ domain || 'Email Routing doménu nevrátil' }).` );
					}
					if ( rules.items.some( ( rule ) => !isCatchAll( rule ) && emailRuleOf( rule ).address === parsed.address ) ) {
						throw new HttpError( 400, ZONE_ERRORS.EMAIL_EXISTS, `Pro adresu ${ parsed.address } už v zóně pravidlo je – upravte to.` );
					}
					await cloudflareApi( token, base + '/rules', jsonRequest( 'POST', {
						actions: emailActions( parsed ),
						matchers: [ { type: 'literal', field: 'to', value: parsed.address } ],
						enabled: true,
						name: EMAIL_RULE_PREFIX + parsed.address,
					} ) );
					return { before: '', after: value, created: true };
				}

				/** @type {String} */
				const path = `${ base }/rules/${ target }`;

				/** @type {*} */
				const current = await cloudflareApi( token, path );

				if ( isCatchAll( current ) ) {
					throw new HttpError( 400, ZONE_ERRORS.NOT_ALLOWED, 'Catch-all se mění volbou Catch-all, ne jako vlastní adresa.' );
				}

				/** @type {Boolean} */
				const toggle = parsed.action === ON || parsed.action === OFF;

				if ( parsed.action === EMAIL_DELETE ) {
					await cloudflareApi( token, path, { method: 'DELETE' } );
					return { before: emailActionValue( current ), after: EMAIL_DELETE, created: false };
				}

				/** @type {*} */
				const updated = await cloudflareApi( token, path, jsonRequest( 'PUT', emailRuleBody( current, toggle ? { enabled: parsed.action === ON } : { actions: emailActions( parsed ) } ) ) );

				/** @type {Object} */
				const result = updated && typeof updated === 'object' ? updated : {};

				return toggle
					? { before: current?.enabled === false ? OFF : ON, after: ( result.enabled ?? parsed.action === ON ) === false ? OFF : ON, created: false }
					: { before: emailActionValue( current ), after: result.actions ? emailActionValue( result ) : value, created: false };
			}
			case KINDS.EMAIL_DESTINATION: {

				/** @type {String} cílové adresy patří účtu, ne zóně */
				const path = `/accounts/${ claims.account }/email/routing/addresses`;

				if ( target === '' ) {
					await cloudflareApi( token, path, jsonRequest( 'POST', { email: parsed.destination } ) ); // Cloudflare pošle na adresu e-mail s odkazem k ověření
					return { before: '', after: value, created: true };
				}

				/** @type {*} */
				const current = await cloudflareApi( token, `${ path }/${ target }` );

				await cloudflareApi( token, `${ path }/${ target }`, { method: 'DELETE' } );
				return { before: stringOf( current?.email ) !== '' ? `${ EMAIL_ADD } ${ current.email.toLowerCase() }` : '', after: EMAIL_DELETE, created: false };
			}
		}
	} catch ( error ) {

		/** @type {Object|undefined} */
		const known = error instanceof SectionError ? EMAIL_API_ERRORS[ error.details?.cloudflareCode ] : undefined;

		if ( known ) {
			throw new HttpError( 400, known.code, known.message );
		}
		throw error;
	}
	throw new HttpError( 400, ZONE_ERRORS.NOT_ALLOWED, `Volbu ${ id } nástroj neumí změnit.` );
};

/** @returns {String} [2026-12-09] dotaz GraphQL na poslední zprávy Email Routing zóny (zóna ověřená ZONE_PATTERN, časy z isoTime()) */
export const emailActivityQuery = ( /** @type {String} */ zone, /** @type {String} */ start, /** @type {String} */ end ) => `{viewer{zones(filter:{zoneTag:"${ zone }"}){emailRoutingAdaptive(filter:{datetime_geq:"${ start }",datetime_leq:"${ end }"},limit:${ EMAIL_ACTIVITY_LIMIT },orderBy:[datetime_DESC]){datetime from to subject status action ruleMatched errorDetail spf dkim dmarc isSpam}}}}`;

/** @returns {Object} [2026-12-09] zpráva z datasetu emailRoutingAdaptive → položka aktivity */
const emailMessageOf = ( /** @type {*} */ row ) => ( {
	datetime: stringOf( row?.datetime ),
	from: shortText( row?.from ),
	to: shortText( row?.to ),
	subject: shortText( row?.subject ),
	status: stringOf( row?.status ),
	action: stringOf( row?.action ),
	ruleMatched: stringOf( row?.ruleMatched ),
	errorDetail: shortText( row?.errorDetail ),
	spf: stringOf( row?.spf ),
	dkim: stringOf( row?.dkim ),
	dmarc: stringOf( row?.dmarc ),
	isSpam: row?.isSpam === true || row?.isSpam === 1,
} );

/**
* [2026-12-18] Společný začátek čtení jedné zóny na vyžádání (GET ?activity=, ?insights=): platné ID zóny, tajný API token,
* účet a projekt z tokenu WordPressu a zóna, která patří vlastní doméně projektu. Vyčleněné z readEmailActivity().
*
* @returns {Promise<String>} API token (tajná proměnná API_TOKEN_SECRET)
*/
const projectZoneToken = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {String} */ zone, /** @type {String} */ parameter )
{
	if ( !ZONE_PATTERN.test( zone ) ) {
		throw new HttpError( 400, ZONE_ERRORS.BAD_ZONE, `Neplatné ID zóny (parametr ${ parameter }).` );
	}

	/** @type {String} */
	const token = String( env[ API_TOKEN_SECRET ] ?? '' ).trim();

	if ( token === '' ) {
		throw new HttpError( 500, ZONE_ERRORS.TOKEN_MISSING, `Chybí tajná proměnná ${ API_TOKEN_SECRET } (API token s právem měnit nastavení zóny).` );
	}
	if ( claims.account === '' || claims.project === '' ) {
		throw new HttpError( 400, ERRORS.NOT_CONFIGURED, 'WordPress nemá vyplněné ID účtu Cloudflare nebo název projektu Pages.' );
	}

	/** @type {Object} */
	const found = await section( () => findZones( token, claims ) );

	if ( found.error ) {
		throw new HttpError( 502, found.error.code, found.error.message );
	}
	if ( !found.zones.some( ( item ) => item.id === zone ) ) {
		throw new HttpError( 403, ZONE_ERRORS.FOREIGN_ZONE, 'Zóna nepatří žádné vlastní doméně projektu Pages – nástroj čte jen zóny webu.' );
	}
	return token;
};

/**
* [2026-12-18] Odkaz „jak opravit“ u nálezu (resolve_link): jen https na serverech RESOLVE_LINK_HOSTS, cesta bez serveru
* míří do administrace Cloudflare. Cokoli jiného (jiný server, javascript:, údaje v adrese) = null – odkaz z API jde
* do stránky ve WordPressu.
*
* @returns {?String}
*/
export const resolveLinkOf = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = stringOf( value ).trim();

	if ( text === '' ) {
		return null;
	}
	try {

		/** @type {URL} */
		const url = new URL( text, 'https://dash.cloudflare.com/' );

		return url.protocol === 'https:' && RESOLVE_LINK_HOSTS.includes( url.hostname ) && url.username === '' && url.password === '' && url.port === '' ? url.href : null;
	} catch {
		return null;
	}
};

/** @returns {Number|null} počet ze odpovědi API (celé číslo od 0), jinak null */
const countOf = ( /** @type {*} */ value ) => Number.isInteger( value ) && value >= 0 ? value : null;

/** @returns {Number} čas z ISO 8601 pro řazení (neplatný = 0) */
const timeOf = ( /** @type {?String} */ value ) => Date.parse( value ?? '' ) || 0;

/**
* [2026-12-18] Odpověď GET …/security-center/insights/scans → { quota: { available, used }, items: [{ id, startedAt, status }] }
* (nejnovější sken první; status in_progress / completed).
*
* @returns {Object}
*/
export const securityScansOf = function ( /** @type {*} */ result )
{
	return {
		quota: { available: countOf( result?.quota?.available ), used: countOf( result?.quota?.used ) },
		items: ( Array.isArray( result?.scans ) ? result.scans : [] )
			.map( ( scan ) => ( { id: shortText( scan?.scan_id ), startedAt: stringOf( scan?.started_at ) || null, status: stringOf( scan?.status ) } ) )
			.sort( ( first, second ) => timeOf( second.startedAt ) - timeOf( first.startedAt ) ),
	};
};

/** @returns {Object} [2026-12-18] nález Security Insights zkrácený na to, co nástroj ukazuje (texty z API jen jeden řádek, nejvýš 300 znaků) */
export const securityInsightOf = ( /** @type {*} */ issue ) => ( {
	id: shortText( issue?.id ),
	issueClass: shortText( issue?.issue_class ),
	issueType: stringOf( issue?.issue_type ),
	severity: stringOf( issue?.severity ), // Critical / Moderate / Low
	status: stringOf( issue?.status ), // active / resolved (vyřešený zůstane do dalšího skenu)
	subject: shortText( issue?.subject ),
	resolveText: shortText( issue?.resolve_text ),
	resolveLink: resolveLinkOf( issue?.resolve_link ),
	since: stringOf( issue?.since ) || null,
	timestamp: stringOf( issue?.timestamp ) || null,
	detectionMethod: shortText( issue?.payload?.detection_method ),
	userClassification: stringOf( issue?.user_classification ) || null, // false_positive / accept_risk / other – označil někdo v administraci Cloudflare
	extendedContext: issue?.has_extended_context === true, // podrobnosti jsou jen v administraci Cloudflare
} );

/** @returns {Number} pořadí závažnosti pro řazení (neznámá na konec) */
const severityRank = function ( /** @type {String} */ severity )
{

	/** @type {Number} */
	const index = SECURITY_SEVERITIES.indexOf( severity );

	return index === -1 ? SECURITY_SEVERITIES.length : index;
};

/**
* [2026-12-18] Odpověď GET …/security-center/insights → { items, total, truncated, active, bySeverity }. Pořadí: aktivní
* před vyřešenými, pak od nejzávažnějšího, pak od nejnovějšího. bySeverity = počty aktivních nálezů podle závažnosti.
*
* @returns {Object}
*/
export const securityInsightsOf = function ( /** @type {*} */ result )
{

	/** @type {Array} */
	const issues = Array.isArray( result ) ? result : ( Array.isArray( result?.issues ) ? result.issues : [] );

	/** @type {Object[]} */
	const items = issues.filter( ( issue ) => issue && typeof issue === 'object' ).map( securityInsightOf ).sort( ( first, second ) =>
		Number( first.status === 'resolved' ) - Number( second.status === 'resolved' )
		|| severityRank( first.severity ) - severityRank( second.severity )
		|| timeOf( second.since ) - timeOf( first.since ) );

	/** @type {Object[]} */
	const active = items.filter( ( item ) => item.status !== 'resolved' );

	/** @type {Number} */
	const total = countOf( result?.count ) !== null && result.count >= items.length ? result.count : items.length;

	return {
		items,
		total,
		truncated: total > items.length,
		active: active.length,
		bySeverity: Object.fromEntries( SECURITY_SEVERITIES.map( ( severity ) => [ severity, active.filter( ( item ) => item.severity === severity ).length ] ) ),
	};
};

/**
* [2026-12-18] GET ?insights=<zóna>: stav skenů Security Insights (kvóta, poslední skeny) a nálezy zóny, které nikdo
* nearchivoval. Každá část může být { error } (token bez oprávnění Security Center Insights). Zóna musí patřit vlastní
* doméně projektu. Nic se neukládá – ani tady, ani ve WordPressu (nálezy popisují slabá místa zóny).
*
* @returns {Promise<Object>} { version, generatedAt, security: { scans, insights, quota, limit } }
*/
export const readSecurityInsights = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {String} */ zone, /** @type {Number} */ time = now() )
{

	/** @type {String} */
	const token = await projectZoneToken( env, claims, zone, 'insights' );

	/** @type {String} */
	const base = `/zones/${ zone }/security-center/insights`;

	const [ scans, insights ] = await Promise.all( [
		section( async () => securityScansOf( await cloudflareApi( token, base + '/scans' ) ) ),
		section( async () => securityInsightsOf( await cloudflareApi( token, `${ base }?dismissed=false&per_page=${ SECURITY_INSIGHTS_LIMIT }` ) ) ),
	] );

	return {
		version: 1,
		generatedAt: isoTime( time ),
		security: { scans, insights, quota: SECURITY_SCAN_QUOTA, limit: SECURITY_INSIGHTS_LIMIT },
	};
};

/**
* [2026-12-09] GET ?activity=<zóna>: posledních EMAIL_ACTIVITY_LIMIT zpráv Email Routing za EMAIL_ACTIVITY_DAYS dní (GraphQL,
* oprávnění Zone → Analytics → Read). Zóna musí patřit vlastní doméně projektu. Nic se neukládá – ani tady, ani ve WordPressu.
*
* @returns {Promise<Object>} { version, generatedAt, activity: { items, from, to, limit } | { error } }
*/
export const readEmailActivity = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {String} */ zone, /** @type {Number} */ time = now() )
{

	/** @type {String} */
	const token = await projectZoneToken( env, claims, zone, 'activity' );

	/** @type {String} */
	const start = isoTime( time - EMAIL_ACTIVITY_DAYS * 86400 );

	/** @type {String} */
	const end = isoTime( time );

	return {
		version: 1,
		generatedAt: isoTime( time ),
		activity: await section( async () => {
			const { data, errors } = await graphql( token, emailActivityQuery( zone, start, end ) );

			/** @type {*} */
			const rows = data?.viewer?.zones?.[ 0 ]?.emailRoutingAdaptive;

			if ( !Array.isArray( rows ) ) { // chybí oprávnění Analytics: GraphQL vrátí HTTP 200 s chybou a bez dat zóny
				throw new SectionError( ERRORS.GRAPHQL, shortText( errors[ 0 ]?.message || 'GraphQL nevrátilo aktivitu Email Routing.' ) );
			}
			return { items: rows.map( emailMessageOf ), from: start, to: end, limit: EMAIL_ACTIVITY_LIMIT };
		} ),
	};
};

/**
* Provede změnu jedné volby (už ověřené) a vrátí hodnotu před ní a po ní. [2026-12-04] replace = ID cizího pravidla rate
* limiting k nahrazení, claims = údaje tokenu (účet, projekt a site pro přesměrování .pages.dev). [2026-12-09] target = ID
* pravidla Email Routing nebo cílové adresy ('' = nová položka).
*
* @returns {Promise<Object>} { before, after, modifiedOn, timeRemaining, created } (+ replaced u rate limiting, pending a target u přesměrování)
*/
export const applySetting = async function ( /** @type {String} */ token, /** @type {String} */ zone, /** @type {String} */ id, /** @type {String} */ value, /** @type {String} */ replace = '', /** @type {Object} */ claims = {}, /** @type {String} */ target = '' )
{

	/** @type {Object} */
	const definition = SETTINGS[ id ];

	/** @type {Object} */
	const result = { before: '', after: '', modifiedOn: null, timeRemaining: null, created: false };

	switch ( definition.kind ) {
		case KINDS.ZONE_SETTING: {

			/** @type {String} */
			const path = `/zones/${ zone }/settings/${ id }`;

			/** @type {*} */
			const current = await cloudflareApi( token, path );

			/** @type {*} */
			const updated = await cloudflareApi( token, path, jsonRequest( 'PATCH', { value: apiValueOf( definition, value ) } ) );

			return {
				...result,
				before: valueOf( definition, current?.value ),
				after: valueOf( definition, updated?.value ),
				modifiedOn: stringOf( updated?.modified_on ) || null,
				timeRemaining: Number.isFinite( updated?.time_remaining ) ? updated.time_remaining : null,
			};
		}
		case KINDS.BOT_MANAGEMENT: {

			/** @type {String} */
			const path = `/zones/${ zone }/bot_management`;

			/** @type {*} */
			const current = await cloudflareApi( token, path );

			/** @type {Object} PUT bez polí, která tu nejsou, by je mohl vrátit na výchozí hodnotu – pošlou se stávající */
			const body = {};

			for ( const field of BOT_MANAGEMENT_FIELDS ) {
				if ( current && [ 'boolean', 'string', 'number' ].includes( typeof current[ field ] ) ) {
					body[ field ] = current[ field ];
				}
			}
			body[ definition.field ] = apiValueOf( definition, value );

			/** @type {*} */
			const updated = await cloudflareApi( token, path, jsonRequest( 'PUT', body ) );

			return {
				...result,
				before: valueOf( definition, current?.[ definition.field ] ),
				after: valueOf( definition, updated?.[ definition.field ] ?? body[ definition.field ] ),
			};
		}
		case KINDS.CUSTOM_RULE: {

			/** @type {Object} */
			const rule = CUSTOM_RULES[ id ];

			/** @type {Object} */
			const ruleset = await readCustomRules( token, zone );

			/** @type {Object|undefined} */
			const existing = ruleset.rules.find( ( item ) => item?.ref === rule.ref );

			/** @type {Boolean} */
			const enabled = value === ON;

			/** @type {String} */
			const before = existing && existing.enabled !== false ? ON : OFF;

			if ( existing ) {
				if ( before !== value ) { // úprava pravidla potřebuje celé pravidlo – výraz a akce zůstanou, jak jsou v zóně (i upravené v administraci Cloudflare)

					/** @type {Object} */
					const body = { enabled };

					for ( const field of [ 'action', 'expression', 'description', 'ref', 'action_parameters', 'logging' ] ) {
						if ( existing[ field ] !== undefined ) {
							body[ field ] = existing[ field ];
						}
					}
					await cloudflareApi( token, `/zones/${ zone }/rulesets/${ ruleset.id }/rules/${ stringOf( existing.id ) }`, jsonRequest( 'PATCH', body ) );
				}
				return { ...result, before, after: value };
			}
			if ( !enabled ) { // pravidlo neexistuje – není co vypnout
				return { ...result, before, after: OFF };
			}
			if ( ruleset.id !== '' ) {
				await cloudflareApi( token, `/zones/${ zone }/rulesets/${ ruleset.id }/rules`, jsonRequest( 'POST', { ...rule, enabled: true } ) ); // přidá se na konec, ostatní pravidla zůstanou
			} else {
				await cloudflareApi( token, `/zones/${ zone }/rulesets/phases/${ CUSTOM_RULES_PHASE }/entrypoint`, jsonRequest( 'PUT', { rules: [ { ...rule, enabled: true } ] } ) ); // zóna vlastní pravidla ještě nemá – sada vznikne s tímto jediným
			}
			return { ...result, before, after: ON, created: true };
		}
		case KINDS.PURGE:
			await cloudflareApi( token, `/zones/${ zone }/purge_cache`, jsonRequest( 'POST', { purge_everything: true } ) );
			return { ...result, after: value };
		case KINDS.RATE_LIMIT: // [2026-12-04]
			return { ...result, ...await applyRateLimit( token, zone, value, replace ) };
		case KINDS.PAGES_REDIRECT: // [2026-12-04]
			return { ...result, ...await applyPagesRedirect( token, claims, value ) };
		case KINDS.HSTS: // [2026-12-08]
			return { ...result, ...await applyHsts( token, zone, value ) };
		case KINDS.RESPONSE_HEADER: // [2026-12-08]
			return { ...result, ...await applyHeaderRule( token, zone, id, value ) };
		case KINDS.SECURITY_SCAN: // [2026-12-18] sken Security Insights – Cloudflare ho dokončí za pár minut, stav pak čte GET ?insights=
			try {

				/** @type {*} */
				const started = await cloudflareApi( token, `/zones/${ zone }/security-center/insights/scans`, jsonRequest( 'POST', value === SECURITY_SCAN_FULL ? {} : { issue_type: value } ) );

				return { ...result, after: value, scanId: shortText( started?.scan_id ) || null };
			} catch ( error ) {
				if ( error instanceof SectionError && error.details?.status === 429 ) { // vyčerpaná kvóta skenů na vyžádání
					throw new HttpError( 429, ZONE_ERRORS.SCAN_QUOTA, `Cloudflare další sken teď nedovolí – účet má ${ SECURITY_SCAN_QUOTA } skenů na vyžádání za 24 hodin (${ error.message }).` );
				}
				throw error;
			}
		default:
			if ( EMAIL_KINDS.includes( definition.kind ) ) { // [2026-12-09]
				return { ...result, ...await applyEmail( token, zone, id, value, target, claims ) };
			}
	}
	throw new HttpError( 400, ZONE_ERRORS.NOT_ALLOWED, `Volbu ${ id } nástroj neumí změnit.` );
};

/**
* POST: ověří změnu z tokenu (SETTINGS, zóna projektu) a provede ji.
*
* @returns {Promise<Object>} { version, generatedAt, change: { zone, setting, value, jti }, result: { before, after, … } }
*/
export const applyChange = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Object} */ change, /** @type {Number} */ time = now() )
{
	if ( !isAllowedChange( change ) ) {
		throw new HttpError( 400, ZONE_ERRORS.NOT_ALLOWED, `Volbu ${ shortText( change.setting ) } na hodnotu ${ shortText( change.value ) } nástroj měnit nesmí.` );
	}

	/** @type {String} */
	const token = String( env[ API_TOKEN_SECRET ] ?? '' ).trim();

	if ( token === '' ) {
		throw new HttpError( 500, ZONE_ERRORS.TOKEN_MISSING, `Chybí tajná proměnná ${ API_TOKEN_SECRET } (API token s právem měnit nastavení zóny).` );
	}
	if ( claims.account === '' || claims.project === '' ) {
		throw new HttpError( 400, ERRORS.NOT_CONFIGURED, 'WordPress nemá vyplněné ID účtu Cloudflare nebo název projektu Pages.' );
	}
	try {

		/** @type {Object} */
		const found = await findZones( token, claims );

		if ( !found.zones.some( ( zone ) => zone.id === change.zone ) ) {
			throw new HttpError( 403, ZONE_ERRORS.FOREIGN_ZONE, 'Zóna nepatří žádné vlastní doméně projektu Pages – nástroj mění jen zóny webu.' );
		}
		if ( SETTINGS[ change.setting ].kind === KINDS.PAGES_REDIRECT && change.value === ON && !projectDomains( found ).includes( stringOf( claims.site ) ) ) { // [2026-12-04] přesměrovat jen na vlastní doménu projektu
			throw new HttpError( 400, ZONE_ERRORS.NO_SITE, claims.site ? `Adresa webu ${ claims.site } není vlastní doménou projektu Pages – přesměrování .pages.dev míří jen na ni.` : 'WordPress neposlal adresu webu (údaj site) – přesměrování .pages.dev nemá kam vést.' );
		}
		return {
			version: 1,
			generatedAt: isoTime( time ),
			change,
			result: await applySetting( token, change.zone, change.setting, change.value, change.replace ?? '', claims, change.target ?? '' ),
		};
	} catch ( error ) {
		if ( error instanceof SectionError ) { // API Cloudflare změnu odmítlo (oprávnění tokenu, limit pravidel, tarif…)
			throw new HttpError( 502, error.code, error.message );
		}
		throw error;
	}
};

/**
* Pages Function pro /api/zone-settings (functions/api/zone-settings.js): předběžný dotaz CORS, GET (stav) a POST (změna),
* token WordPressu se scope TOKEN_SCOPE v hlavičce Authorization. CORS pro všechny – bez cookies, bez platného tokenu nic.
*
* @returns {Promise<Response>}
*/
export const handleZoneSettingsRequest = async function ( /** @type {EventContext} */ context )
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
					'Access-Control-Allow-Headers': 'Authorization',
					'Access-Control-Max-Age': '600',
				},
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

		/** @type {Number} */
		const time = now();

		/** @type {Object} */
		const payload = await verifySignedToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin, time, TOKEN_SCOPE );

		/** @type {Object} [2026-12-04] + site: doména webu pro přesměrování .pages.dev ('' = WordPress ji neposlal) */
		const claims = { ...wordpressClaims( payload ), site: siteOf( payload ) };

		if ( request.method === 'GET' ) {

			/** @type {URLSearchParams} */
			const parameters = new URL( request.url ).searchParams;

			/** @type {?String} [2026-12-09] poslední zprávy Email Routing jedné zóny (jen na vyžádání) */
			const activity = parameters.get( 'activity' );

			/** @type {?String} [2026-12-18] skeny a nálezy Security Insights jedné zóny */
			const insights = parameters.get( 'insights' );

			if ( activity !== null ) {
				return json( await readEmailActivity( context.env, claims, activity, time ) );
			}
			return json( insights !== null ? await readSecurityInsights( context.env, claims, insights, time ) : await buildZoneSettingsReport( context.env, claims, time ) );
		}
		return json( await applyChange( context.env, claims, changeOf( payload ), time ) );
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};
