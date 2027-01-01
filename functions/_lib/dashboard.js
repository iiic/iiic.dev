/**
* [2026-11-27] Údaje z Cloudflare pro widget „Cloudflare“ na nástěnce WordPressu (šablona domdocument-template:
* dashboard-widgets/cloudflare.php, js/modules/admin-dashboard-cloudflare.mjs). Trasa GET /api/dashboard je
* functions/api/dashboard.js, logika je tady (kvůli testům v .site-checks/dashboard-api.test.mjs).
*
* Proč přes Pages Function: WordPress (PHP) během požadavku nic nestahuje, nástěnku plní prohlížeč. API Cloudflare
* (api.cloudflare.com) ale prohlížeč volat nesmí (nemá CORS) a API token by byl ve stránce. Tajný API token jen pro čtení
* proto zná jen Cloudflare (tajná proměnná DASHBOARD_API_TOKEN) a prohlížeč administrátora sem pošle krátkodobý token
* podepsaný WordPressem. Funkce ho ověří veřejným klíčem WORDPRESS_PUBLIC_KEY (proměnná ve wrangler.toml, zapisuje ji
* export z WordPressu – soukromý klíč WordPress odvozuje ze salt ve wp-config.php a nikam ho neposílá).
*
* Odpověď (JSON, CORS pro všechny – bez cookies, bez platného tokenu nic nevydá):
*   settings    nastavení na Cloudflare bez tajných hodnot: vazba DB, SSO_PRIVATE_KEY (i [2026-12-02] jeho veřejná část
*               ssoPublicKey), ALLOWED_ORIGINS, RP_ID, RP_NAME, token
*   variables   [2026-12-02] přehled proměnných a tajných klíčů (readVariables()): u každé jestli ji má běžící nasazení
*               (env), jestli je v nastavení projektu (Settings → Variables and Secrets, API projektu – u tajných jen název
*               a typ) a z toho stav (nasazená / čeká na nové nasazení / změněná / odebraná / chybí), u tajných hodnot jen
*               začátek a konec, délka a otisk SHA-256 (secretFacts()), u běžných celá hodnota. Platnost tokenů ověří
*               Cloudflare (tokens/verify – stav a vypršení) a GitHub (jeden dotaz na provoz repozitáře), klíč SSO jeho
*               veřejnou částí, kterou modul nástěnky porovná s klíčem v nastavení WordPressu.
*   database    přes vazbu DB (bez API tokenu): velikost, počet účtů, přístupových klíčů a platných relací, poslední migrace
*   cloudflare  přes API Cloudflare s DASHBOARD_API_TOKEN:
*     project      projekt Pages (produkční větev, aktuální produkční a poslední nasazení), domains (vlastní domény a stav),
*     deployments  posledních DEPLOYMENTS_LIMIT nasazení s commity,
*     usage        čerpání od půlnoci UTC (tehdy se denní limity bezplatného tarifu nulují): požadavky Pages Functions
*                  a Workers, řádky D1 čtené a zapsané, velikost databází,
*     errors       chyby za posledních ERROR_DAYS dní (nebo kolik dovolí tarif): Pages Functions podle stavu, D1 podle
*                  textu chyby – počet a poslední výskyt,
*     r2           [2026-12-08] úložiště R2 celého účtu (readR2Analytics(), vlastní dotaz GraphQL): uložený objem po bucketech
*                  (největší za 24 hodin), operace třídy A a B od začátku měsíce v UTC (bezplatný objem R2 je měsíční)
*                  a neúspěšné operace za ERROR_DAYS dní.
*   r2          [2026-12-08] bucket přijímaných souborů přes vazbu UPLOADS (bez API tokenu, readBucket()): počet souborů,
*               velikost, poslední nahrání a kolik souborů přibylo za RECENT_DAYS dní. Názvy souborů v odpovědi nejsou –
*               odpověď ukládá WordPress do databáze (a ta jde do gitu); soubory jsou v administraci Cloudflare.
*   uploadQuota [2026-12-08] kvóta přijímání souborů (readUploadQuota(), počítadla v D1 – functions/_lib/upload-quota.js):
*               limity z proměnných běžícího nasazení, obsah bucketu podle počítadla, přijato, operace a odmítnuté soubory
*               za měsíc, rozpracovaná nahrávání a kolik do limitů zbývá; null = nasazení nemá vazbu UPLOADS.
* Část, která selže (chybí oprávnění tokenu, projekt neexistuje…), má místo dat { error: { code, message } } – ostatní
* části se vrátí i tak.
*
* Token WordPressu (JWT, EdDSA): { iss, aud = origin této funkce, scope = TOKEN_SCOPE, sub, iat, exp (nejvýš TOKEN_MAX_TTL),
* account, project, database, repository } – účet, projekt, databázi a [2026-11-27] repozitář na GitHubu bere funkce
* z tokenu (WordPress je má v nastavení a token podepsal). Podepisuje ho \FUNCTIONS\ANALYTICS\createToken() ve
* functions.php šablony ([2026-11-27] dříve \FUNCTIONS\DASHBOARD\createCloudflareToken() – načítání a ukládání údajů
* z Cloudflare a GitHubu má teď na starost stránka Analytická data, widgety na nástěnce berou údaje od ní).
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Údaje pro nástěnku WordPressu“.
*/

import { fromBase64Url } from './webauthn.js';
import { SsoKeyError, importSsoPrivateKey } from './sso-token.js';
// [2026-12-08] kvóta přijímání souborů – počítadla v D1 (modul bez dalších importů, relace a upload.js do API nástěnky netahá)
import {
	MONTHLY_BYTES_VARIABLE as QUOTA_MONTHLY_BYTES_VARIABLE,
	MONTHLY_OPERATIONS_VARIABLE as QUOTA_MONTHLY_OPERATIONS_VARIABLE,
	STORAGE_VARIABLE as QUOTA_STORAGE_VARIABLE,
	limitsOf as quotaLimitsOf,
	readUsage as readQuotaUsage,
	recordOperations as recordQuotaOperations,
	remainingOf as quotaRemainingOf,
} from './upload-quota.js';
// [2026-12-22] kontrola obsahu GOOGLE_SEARCH_CONSOLE_KEY v přehledu proměnných (modul bez importů – dashboard-search-console.js importuje tento soubor)
import { KEY_SECRET as GOOGLE_KEY_SECRET, checkServiceAccountKey } from './google-service-account.js';

/** @type {String} \VARS\ANALYTICS::TOKEN_SCOPE (do 27. 11. 2026 \VARS\DASHBOARD_WIDGET::CLOUDFLARE_TOKEN_SCOPE) */
export const TOKEN_SCOPE = 'ddt-dashboard';

/** @type {String} */
export const TOKEN_ALGORITHM = 'EdDSA';

/** @type {Number} s – nejdelší platnost tokenu (WordPress dává \VARS\ANALYTICS::TOKEN_TTL) */
export const TOKEN_MAX_TTL = 600;

/** @type {Number} s – rozdíl hodin WordPressu a Cloudflare */
export const CLOCK_LEEWAY = 60;

/** @type {Number} dní, za které se počítají chyby (tarif může dovolit méně – uzel settings GraphQL API) */
export const ERROR_DAYS = 7;

/** @type {Number} nasazení ve výpisu */
export const DEPLOYMENTS_LIMIT = 10;

/** @type {Number} s – jak dlouho si instance funkce pamatuje údaje z API Cloudflare (ochrana limitu 300 dotazů GraphQL za 5 minut) */
export const CACHE_SECONDS = 60;

/** @type {Number} s – jak dlouho si instance pamatuje, co tarif u datových sad GraphQL dovolí */
const SETTINGS_CACHE_SECONDS = 3600;

/** @type {String} */
const API_BASE = 'https://api.cloudflare.com/client/v4';

/** @type {Number} ms */
const REQUEST_TIMEOUT = 10000;

/** @type {Number} skupin v odpovědi GraphQL (skripty, databáze, stavy, texty chyb) */
const GROUP_LIMIT = 100;

/** @type {Number} minut s chybou, ze kterých se hledá poslední výskyt (seřazené od nejnovější) */
const LAST_OCCURRENCE_LIMIT = 200;

/** @type {Number} znaků textu chyby nebo zprávy commitu */
const TEXT_LENGTH = 300;

/** @type {Object<String, String>} */
export const ERRORS = Object.freeze( { // kódy chyb – stejné klíče má modul nástěnky v textech (\FUNCTIONS\DASHBOARD\getCloudflareTexts())
	UNAUTHENTICATED: 'unauthenticated',
	INVALID_TOKEN: 'invalid-token',
	EXPIRED_TOKEN: 'expired-token',
	METHOD_NOT_ALLOWED: 'method-not-allowed',
	SERVER_MISCONFIGURED: 'server-misconfigured',
	SERVER_ERROR: 'server-error',
	// chyby jedné části odpovědi
	TOKEN_MISSING: 'token-missing', // chybí DASHBOARD_API_TOKEN
	NOT_CONFIGURED: 'not-configured', // WordPress neposlal účet / projekt / databázi
	CLOUDFLARE_API: 'cloudflare-api', // API Cloudflare odpovědělo chybou (oprávnění, neexistující projekt…)
	GRAPHQL: 'graphql',
	DISABLED: 'disabled', // datová sada GraphQL na tomto účtu není
	DATABASE: 'database', // dotaz do D1 přes vazbu selhal
	BUCKET: 'bucket', // [2026-12-08] výpis bucketu R2 přes vazbu UPLOADS selhal
	NOT_MIGRATED: 'not-migrated', // [2026-12-08] tabulky kvóty v D1 chybí – migrace 0002 ještě neproběhla
	TIMEOUT: 'timeout',
	NO_ZONE: 'no-zone', // [2026-11-27] /api/dashboard/traffic: projekt nemá vlastní doménu v zóně Cloudflare (functions/_lib/dashboard-traffic.js)
	ZONE_ACCESS: 'zone-access', // token nemá přístup k zóně (oprávnění Zone → Analytics → Read)
	// [2026-11-27] /api/dashboard/referrers a /api/dashboard/github (stránka Analytická data ve WordPressu)
	FIELDS: 'fields', // tarif zóny nedovolí pole potřebná pro odkazující weby (uzel settings, availableFields)
	NO_SITE: 'no-site', // Web Analytics nemá web pro vlastní domény projektu
	GITHUB_TOKEN_MISSING: 'github-token-missing', // chybí tajná proměnná DASHBOARD_GITHUB_TOKEN
	NO_REPOSITORY: 'no-repository', // WordPress neposlal repozitář statického webu na GitHubu
	GITHUB_API: 'github-api', // API GitHubu odpovědělo chybou (oprávnění tokenu, neexistující repozitář…)
	// [2026-12-19] /api/dashboard/search-console (Google Search Console, functions/_lib/dashboard-search-console.js)
	GOOGLE_KEY_MISSING: 'google-key-missing', // chybí tajná proměnná GOOGLE_SEARCH_CONSOLE_KEY
	GOOGLE_KEY_INVALID: 'google-key-invalid', // GOOGLE_SEARCH_CONSOLE_KEY není klíč servisního účtu Google (JSON)
	GOOGLE_AUTH: 'google-auth', // Google klíč odmítl (výměna JWT za přístupový token)
	GOOGLE_API: 'google-api', // API Search Console odpovědělo chybou
	GOOGLE_API_DISABLED: 'google-api-disabled', // Google Search Console API není v projektu Google Cloud zapnuté
	NO_PROPERTY: 'no-property', // WordPress neposlal vlastnost Search Console
	PROPERTY_ACCESS: 'property-access', // servisní účet není uživatelem vlastnosti (HTTP 403)
	NO_ACTION: 'no-action', // POST s tokenem bez platného údaje action
} );

/** @type {Object<String, String>} datové sady GraphQL Analytics API (účet) */
export const DATASETS = Object.freeze( {
	PAGES: 'pagesFunctionsInvocationsAdaptiveGroups',
	WORKERS: 'workersInvocationsAdaptive',
	D1: 'd1AnalyticsAdaptiveGroups',
	D1_STORAGE: 'd1StorageAdaptiveGroups',
	D1_QUERIES: 'd1QueriesAdaptiveGroups',
} );

/**
* @type {Object<String, String>} [2026-12-08] datové sady GraphQL Analytics API pro R2 (účet) – mají vlastní dotaz
* (readR2Analytics()), aby chyba v nich nezastavila čerpání Pages a D1. Pole podle developers.cloudflare.com/r2/platform/
* metrics-analytics/ (ověřeno 8. 12. 2026).
*/
export const R2_DATASETS = Object.freeze( {
	OPERATIONS: 'r2OperationsAdaptiveGroups',
	STORAGE: 'r2StorageAdaptiveGroups',
} );

/** @type {Object<String, String>} stav SSO_PRIVATE_KEY v settings */
export const KEY_STATES = Object.freeze( {
	OK: 'ok',
	MISSING: 'missing',
	INVALID: 'invalid',
} );

/** @type {RegExp} ID účtu Cloudflare */
const ACCOUNT_PATTERN = /^[0-9a-f]{32}$/;

/** @type {RegExp} \VARS\STATIC_EXPORT::CLOUDFLARE_PROJECT_PATTERN */
const PROJECT_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/;

/** @type {RegExp} \VARS\STATIC_EXPORT::UUID_PATTERN */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** @type {RegExp} [2026-11-27] repozitář na GitHubu „uživatel/název“ (\FUNCTIONS\ANALYTICS\getGithubRepository() ve WordPressu) */
const REPOSITORY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/** @type {String} [2026-12-02] REST API GitHubu – ověření DASHBOARD_GITHUB_TOKEN (checkGithubToken()); functions/_lib/dashboard-github.js bere adresu, verzi i User-Agent odtud */
export const GITHUB_API_BASE = 'https://api.github.com';

/** @type {String} verze REST API GitHubu (hlavička X-GitHub-Api-Version) */
export const GITHUB_API_VERSION = '2022-11-28';

/** @type {String} GitHub požadavek bez hlavičky User-Agent odmítne */
export const GITHUB_USER_AGENT = 'ddt-dashboard (domdocument-template)';

/** @type {Object<String, String>} [2026-12-02] druh proměnné v přehledu variables */
export const VARIABLE_KINDS = Object.freeze( {
	SECRET: 'secret', // tajná (Settings → Variables and Secrets → Secret): v odpovědi jen začátek a konec, délka a otisk
	PLAIN: 'plain', // běžná, není tajná (wrangler.toml, Text): v odpovědi celá
	BINDING: 'binding', // vazba na službu Cloudflare (D1, KV, R2…)
} );

/** @type {Object<String, String>} [2026-12-02] proměnná v běžícím nasazení proti nastavení projektu (produkce) */
export const VARIABLE_SYNC = Object.freeze( {
	DEPLOYED: 'deployed', // běžící nasazení ji má (nastavení projektu taky, nebo je z wrangler.toml, nebo ho nejde přečíst)
	PENDING: 'pending', // v nastavení projektu je, běžící nasazení ji nemá – projeví se po novém nasazení
	CHANGED: 'changed', // běžná proměnná má v nastavení jinou hodnotu než v běžícím nasazení – projeví se po novém nasazení
	REMOVED: 'removed', // běžící nasazení ji má, v nastavení projektu už není – s příštím nasazením zmizí
	MISSING: 'missing', // není ani v běžícím nasazení, ani v nastavení projektu (nebo nastavení nejde přečíst)
} );

/** @type {Object<String, String>} [2026-12-02] k čemu proměnná je (texty má modul nástěnky) */
export const VARIABLE_USES = Object.freeze( {
	DATABASE: 'database', // API přihlašování přístupovými klíči (D1)
	DASHBOARD: 'dashboard', // nástěnka a stránka Analytická data ve WordPressu
	GITHUB: 'github', // provoz repozitáře na GitHubu (stránka Analytická data)
	ZONE: 'zone', // nástroj Nastavení Cloudflare ve WordPressu (functions/_lib/zone-settings.js)
	LOGIN: 'login', // přihlášení do WordPressu přístupovým klíčem (SSO)
	PASSKEYS: 'passkeys', // přístupové klíče (WebAuthn)
	SECURITY: 'security', // [2026-12-04] Content-Security-Policy s nonce pro stránky webu (functions/_lib/csp-nonce.js)
	UPLOADS: 'uploads', // [2026-12-04] přijímání souborů přetažením na stránku do R2 (functions/_lib/upload.js)
	CANONICAL: 'canonical', // [2026-12-04] hlavní adresy, na kterých API přijímá zápisy (functions/_lib/canonical-origin.js)
	NOTIFY: 'notify', // [2026-12-08] oznámení vlastníkovi webu o přijatých souborech e-mailem (functions/_lib/upload-notify.js)
	ACTIVITYPUB: 'activitypub', // [2026-12-10] účet webu ve fediverzu (functions/_lib/activitypub.js)
	SEARCH_CONSOLE: 'search-console', // [2026-12-19] Google Search Console (functions/_lib/dashboard-search-console.js)
	PAGESPEED: 'pagespeed', // [2026-12-22] rychlost webu – PageSpeed Insights a Chrome UX Report (functions/_lib/dashboard-pagespeed.js); [2026-12-23] a Google Safe Browsing (functions/_lib/safe-browsing.js)
	INTERNET_ARCHIVE: 'internet-archive', // [2026-12-23] archivace v Internet Archive a mrtvé odkazy (functions/_lib/internet-archive.js)
	BING_WEBMASTER: 'bing-webmaster', // [2026-12-23] Bing Webmaster Tools (functions/_lib/bing-webmaster.js)
	OTHER: 'other', // proměnná, kterou šablona nezná
} );

/**
* @type {Object[]} [2026-12-02] známé proměnné v pořadí přehledu: name, kind, use, toml = zapisuje ji export z WordPressu do
* wrangler.toml (v nastavení projektu být nemusí), preview = u tajné hodnoty ukázat začátek a konec (SSO_PRIVATE_KEY je JSON
* a začátek by mohl být ze soukromé části – ukáže se jen jeho veřejná část)
*/
export const VARIABLES = Object.freeze( [
	{ name: 'DB', kind: VARIABLE_KINDS.BINDING, use: VARIABLE_USES.DATABASE, toml: true },
	{ name: 'WORDPRESS_PUBLIC_KEY', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.DASHBOARD, toml: true },
	{ name: 'DASHBOARD_API_TOKEN', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.DASHBOARD, toml: false, preview: true },
	{ name: 'DASHBOARD_GITHUB_TOKEN', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.GITHUB, toml: false, preview: true },
	{ name: 'ZONE_SETTINGS_API_TOKEN', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.ZONE, toml: false, preview: true }, // API_TOKEN_SECRET ve functions/_lib/zone-settings.js (import by byl kruhový)
	{ name: 'SSO_PRIVATE_KEY', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.LOGIN, toml: false, preview: false },
	{ name: 'ALLOWED_ORIGINS', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.LOGIN, toml: false },
	{ name: 'RP_ID', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.PASSKEYS, toml: false },
	{ name: 'RP_NAME', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.PASSKEYS, toml: true },
	// [2026-12-04] zapisuje export jen se zapnutou volbou „Content-Security-Policy s nonce“ (MODE_VARIABLE a HASHES_VARIABLE
	// ve functions/_lib/csp-nonce.js – import by do API nástěnky zbytečně tahal middleware)
	{ name: 'CSP_NONCE', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.SECURITY, toml: true },
	{ name: 'CSP_SCRIPT_ATTRIBUTE_HASHES', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.SECURITY, toml: true },
	{ name: 'BROWSER_REPORTS_ORIGIN', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.SECURITY, toml: true }, // [2026-12-23] příjem hlášení prohlížečů (ORIGIN_VARIABLE ve functions/_lib/browser-reports.js – import by do API nástěnky tahal příjem hlášení)
	// [2026-12-04] zapisuje export jen se zapnutým přijímáním souborů (BUCKET_BINDING, ACCESS_VARIABLE a MAX_BYTES_VARIABLE
	// ve functions/_lib/upload.js – import by do API nástěnky zbytečně tahal i relace)
	{ name: 'UPLOADS', kind: VARIABLE_KINDS.BINDING, use: VARIABLE_USES.UPLOADS, toml: true },
	{ name: 'UPLOAD_ACCESS', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.UPLOADS, toml: true },
	{ name: 'UPLOAD_MAX_BYTES', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.UPLOADS, toml: true },
	{ name: 'UPLOAD_LINKS_ORIGIN', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.UPLOADS, toml: true }, // [2026-12-31] tajné odkazy na přijaté soubory (ORIGIN_VARIABLE ve functions/_lib/upload-links.js), jen se zapnutou volbou
	// [2026-12-08] kvóta přijímání souborů (functions/_lib/upload-quota.js), export je zapisuje spolu s ostatními
	{ name: QUOTA_STORAGE_VARIABLE, kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.UPLOADS, toml: true },
	{ name: QUOTA_MONTHLY_BYTES_VARIABLE, kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.UPLOADS, toml: true },
	{ name: QUOTA_MONTHLY_OPERATIONS_VARIABLE, kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.UPLOADS, toml: true },
	// [2026-12-04] zapisuje export s hostingem „web i API na Cloudflare Pages“ nebo s API na vlastní adrese (CANONICAL_ORIGINS_VARIABLE
	// ve functions/_lib/canonical-origin.js)
	{ name: 'CANONICAL_ORIGINS', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.CANONICAL, toml: true },
	// [2026-12-08] API token pro Cloudflare Email Sending – oznámení o přijatých souborech e-mailem (EMAIL_TOKEN_VARIABLE
	// ve functions/_lib/upload-notify.js); tajná proměnná, export ji nezapisuje
	{ name: 'EMAIL_SENDING_API_TOKEN', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.NOTIFY, toml: false, preview: true },
	// [2026-12-10] fediverzum (ACTOR_VARIABLE, PRIVATE_KEY_SECRET a DELIVERY_TOKEN_SECRET ve functions/_lib/activitypub.js): profil zapisuje
	// export jen se zapnutou volbou, soukromý klíč je PEM – začátek by byl jen hlavička, ukáže se jen otisk
	{ name: 'ACTIVITYPUB_ACTOR', kind: VARIABLE_KINDS.PLAIN, use: VARIABLE_USES.ACTIVITYPUB, toml: true },
	{ name: 'ACTIVITYPUB_PRIVATE_KEY', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.ACTIVITYPUB, toml: false, preview: false },
	{ name: 'ACTIVITYPUB_DELIVERY_TOKEN', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.ACTIVITYPUB, toml: false, preview: true },
	// [2026-12-19] klíč servisního účtu Google pro Search Console ([2026-12-22] KEY_SECRET ve functions/_lib/google-service-account.js);
	// JSON – začátek by byl jen {"type", ukáže se jen otisk
	{ name: GOOGLE_KEY_SECRET, kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.SEARCH_CONSOLE, toml: false, preview: false }, // [2026-12-22] check = checkServiceAccountKey() (rozbor obsahu bez jeho částí)
	// [2026-12-22] API key Googlu pro PageSpeed Insights a Chrome UX Report (KEY_SECRET ve functions/_lib/dashboard-pagespeed.js – import
	// by byl kruhový), [2026-12-23] i pro Google Safe Browsing (functions/_lib/safe-browsing.js); začátek klíče je vždy „AIza“, ukáže se
	// začátek a konec jako u tokenů
	{ name: 'GOOGLE_API_KEY', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.PAGESPEED, toml: false, preview: true },
	{ name: 'INTERNET_ARCHIVE_ACCESS_KEY', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.INTERNET_ARCHIVE, toml: false, preview: true }, // [2026-12-23]
	{ name: 'INTERNET_ARCHIVE_SECRET_KEY', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.INTERNET_ARCHIVE, toml: false, preview: true }, // [2026-12-23]
	{ name: 'BING_WEBMASTER_API_KEY', kind: VARIABLE_KINDS.SECRET, use: VARIABLE_USES.BING_WEBMASTER, toml: false, preview: true }, // [2026-12-23] KEY_SECRET ve functions/_lib/bing-webmaster.js (import by do API nástěnky tahal Bing)
] );

/** @type {RegExp} [2026-12-02] vazby a proměnné, které přidává Cloudflare samo (ASSETS = statické soubory webu) – v přehledu nejsou */
const PLATFORM_VARIABLE_PATTERN = /^(?:ASSETS|CF_PAGES(?:_[A-Z_]+)?)$/;

/** @type {Object<String, String>} [2026-12-02] klíč v deployment_configs projektu Pages → druh vazby */
const CONFIG_BINDINGS = Object.freeze( {
	d1_databases: 'd1',
	kv_namespaces: 'kv',
	r2_buckets: 'r2',
	services: 'service',
	durable_object_namespaces: 'durable-object',
	queue_producers: 'queue',
	analytics_engine_datasets: 'analytics-engine',
	ai_bindings: 'ai',
	vectorize_bindings: 'vectorize',
	hyperdrive_bindings: 'hyperdrive',
	browsers: 'browser',
	mtls_certificates: 'mtls',
} );

/** @type {Number} [2026-12-02] znaků – kratší tajné hodnoty nemají v odpovědi začátek, konec ani otisk (šly by uhodnout) */
const SECRET_PREVIEW_MIN_LENGTH = 20;

/** @type {Number} znaků tajné hodnoty na začátku a na konci (nejvýš šestina délky z každé strany) */
const SECRET_PREVIEW_CHARS = 4;

/** @type {Number} šestnáctkových znaků otisku SHA-256 */
const FINGERPRINT_LENGTH = 12;

/** @type {RegExp} veřejná předpona tokenu (github_pat_, ghp_…) – ukáže se celá, nepočítá se do tajné části */
const TOKEN_PREFIX_PATTERN = /^[a-z]{2,10}_(?:[a-z]{2,4}_)?/;

/** @type {Number} znaků hodnoty běžné proměnné v odpovědi */
const PLAIN_VALUE_LENGTH = 1000;

/** @type {Number} s – GitHub u fine-grained tokenů občas pošle místo data vypršení aktuální čas (go-github #3708): datum tak blízko „teď“ se nebere */
const GITHUB_EXPIRATION_LEEWAY = 300;

/** @type {RegExp} RP_ID: doména bez schématu, portu a cesty */
const RP_ID_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** @type {Object<String, String>} */
const CORS_HEADERS = Object.freeze( {
	'Access-Control-Allow-Origin': '*', // bez cookies (credentials: 'omit') – údaje vydá jen platný token WordPressu
} );

/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {TextDecoder} */
const textDecoder = new TextDecoder( 'utf-8', { fatal: true } );

/**
* Chyba celé odpovědi (HTTP stav a kód pro modul nástěnky).
*/
export class HttpError extends Error {

	constructor ( /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ headers = {} )
	{
		super( message );
		this.status = status;
		this.code = code;
		this.headers = headers;
	}

}

/**
* Chyba jedné části odpovědi (vrací se jako { error: { code, message, … } }).
*/
export class SectionError extends Error {

	constructor ( /** @type {String} */ code, /** @type {String} */ message, /** @type {Object} */ details = {} )
	{
		super( message );
		this.code = code;
		this.details = details;
	}

}

/** @type {Function} */
const now = function ()
{
	return Math.floor( Date.now() / 1000 );
};

/** @returns {String} čas ISO 8601 bez milisekund (typ Time v GraphQL API) */
export const isoTime = function ( /** @type {Number} */ seconds )
{
	return new Date( seconds * 1000 ).toISOString().replace( /\.\d{3}Z$/, 'Z' );
};

/** @returns {String} první řádek textu, zkrácený */
export const shortText = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const text = String( value ?? '' ).split( /\r?\n/, 1 )[ 0 ].trim();

	return text.length > TEXT_LENGTH ? text.slice( 0, TEXT_LENGTH - 1 ) + '…' : text;
};

/** @returns {String} */
export const stringOf = function ( /** @type {*} */ value )
{
	return typeof value === 'string' ? value : '';
};

/** @returns {Number} */
export const numberOf = function ( /** @type {*} */ value )
{

	/** @type {Number} */
	const number = Number( value );

	return Number.isFinite( number ) ? number : 0;
};

/** @type {Function} */
export const json = function ( /** @type {Object} */ data, /** @type {Number} */ status = 200, /** @type {Object} */ headers = {} )
{
	return new Response( JSON.stringify( data ), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			...CORS_HEADERS,
			...headers,
		},
	} );
};

/** @returns {Object} { error: { code, message, … } } části odpovědi */
const sectionError = function ( /** @type {Error} */ error )
{
	if ( error instanceof SectionError ) {
		return { error: { code: error.code, message: error.message, ...error.details } };
	}
	console.error( error );
	return { error: { code: ERRORS.SERVER_ERROR, message: shortText( error?.message ?? error ) } };
};

/** @returns {Promise<Object>} výsledek funkce, nebo { error } (chyba jedné části nezastaví ostatní) */
export const section = async function ( /** @type {Function} */ callback )
{
	try {
		return await callback();
	} catch ( error ) {
		return sectionError( error );
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Token WordPressu

/**
* Ověří token WordPressu (JWT s podpisem EdDSA) veřejným klíčem WORDPRESS_PUBLIC_KEY (32 bajtů Ed25519 v base64url).
*
* @returns {Promise<Object>} { account, project, database, subject, issuer } – prázdný řetězec = WordPress hodnotu nemá
*/
export const verifyWordpressToken = async function ( /** @type {String} */ token, /** @type {String|undefined} */ publicKey, /** @type {String} */ audience, /** @type {Number} */ time = now() )
{
	return wordpressClaims( await verifySignedToken( token, publicKey, audience, time, TOKEN_SCOPE ) );
};

/**
* [2026-11-27] Ověřené údaje tokenu → { account, project, database, repository, subject, issuer } (prázdný řetězec =
* WordPress hodnotu nemá; neplatná hodnota = token se odmítne). Vyčleněné z verifyWordpressToken() pro tokeny s jiným
* scope (functions/_lib/zone-settings.js – změny nastavení zóny).
*
* @returns {Object}
*/
export const wordpressClaims = function ( /** @type {Object} */ claims )
{

	/** @type {Function} */
	const valueOf = ( /** @type {String} */ name, /** @type {RegExp} */ pattern ) => {

		/** @type {String} */
		const value = stringOf( claims[ name ] );

		if ( value !== '' && !pattern.test( value ) ) {
			throw new HttpError( 401, ERRORS.INVALID_TOKEN, `Token WordPressu má neplatnou hodnotu ${ name }.` );
		}
		return value;
	};

	return {
		account: valueOf( 'account', ACCOUNT_PATTERN ),
		project: valueOf( 'project', PROJECT_PATTERN ),
		database: valueOf( 'database', UUID_PATTERN ),
		repository: valueOf( 'repository', REPOSITORY_PATTERN ), // [2026-11-27] /api/dashboard/github; starší WordPress ho neposílá ('')
		subject: shortText( claims.sub ),
		issuer: shortText( claims.iss ),
	};
};

/**
* [2026-11-27] Ověří podpis, příjemce (aud), scope a dobu platnosti tokenu WordPressu a vrátí všechny jeho údaje (claims).
* Vyčleněné z verifyWordpressToken() – functions/_lib/zone-settings.js ověřuje tokeny se scope pro změny nastavení zóny
* a čte z nich i údaj change.
*
* @returns {Promise<Object>} údaje tokenu (JSON objekt)
*/
export const verifySignedToken = async function ( /** @type {String} */ token, /** @type {String|undefined} */ publicKey, /** @type {String} */ audience, /** @type {Number} */ time, /** @type {String} */ scope )
{

	/** @type {String} */
	const keyText = String( publicKey ?? '' ).trim();

	if ( keyText === '' ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'Chybí proměnná WORDPRESS_PUBLIC_KEY – zapisuje ji do wrangler.toml export z WordPressu. Spusťte export a nasaďte ho (functions/README.md, „Údaje pro nástěnku WordPressu“).' );
	}

	/** @type {Uint8Array|null} */
	let rawKey = null;

	try {
		rawKey = fromBase64Url( keyText );
	} catch {
		rawKey = null;
	}
	if ( !rawKey || rawKey.length !== 32 ) {
		throw new HttpError( 500, ERRORS.SERVER_MISCONFIGURED, 'WORDPRESS_PUBLIC_KEY není veřejný klíč Ed25519 (32 bajtů v base64url) – ve wrangler.toml ho zapisuje export z WordPressu.' );
	}

	/** @type {String[]} */
	const parts = String( token ?? '' ).split( '.' );

	if ( parts.length !== 3 ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu nemá tvar JWT.' );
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
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu nejde přečíst.' );
	}
	if ( !header || header.alg !== TOKEN_ALGORITHM ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu nemá podpis EdDSA.' );
	}

	/** @type {CryptoKey} */
	const key = await crypto.subtle.importKey( 'raw', rawKey, { name: 'Ed25519' }, false, [ 'verify' ] );

	if ( signature.length !== 64 || !await crypto.subtle.verify( { name: 'Ed25519' }, key, signature, textEncoder.encode( parts[ 0 ] + '.' + parts[ 1 ] ) ) ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Podpis tokenu nesouhlasí s WORDPRESS_PUBLIC_KEY. Klíč ve wrangler.toml je z jiného WordPressu, nebo se od posledního exportu změnily salt ve wp-config.php – spusťte export a nasaďte ho.' );
	}
	if ( !claims || typeof claims !== 'object' || Array.isArray( claims ) || claims.scope !== scope ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, scope === TOKEN_SCOPE ? 'Token WordPressu není pro nástěnku.' : 'Token WordPressu není pro toto API.' );
	}
	if ( claims.aud !== audience ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, `Token WordPressu je pro ${ String( claims.aud ) }, ne pro ${ audience }.` );
	}
	if ( !Number.isInteger( claims.iat ) || !Number.isInteger( claims.exp ) || claims.exp - claims.iat > TOKEN_MAX_TTL || claims.iat > time + CLOCK_LEEWAY ) {
		throw new HttpError( 401, ERRORS.INVALID_TOKEN, 'Token WordPressu má neplatnou dobu platnosti – zkontrolujte hodiny počítače s WordPressem.' );
	}
	if ( claims.exp < time - CLOCK_LEEWAY ) {
		throw new HttpError( 401, ERRORS.EXPIRED_TOKEN, 'Platnost tokenu WordPressu vypršela.' );
	}
	return claims;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Nastavení a databáze (bez API tokenu)

/** @returns {Promise<Object>} nastavení na Cloudflare bez tajných hodnot */
export const readSettings = async function ( /** @type {Object} */ env )
{

	/** @type {String} */
	let ssoPrivateKey = KEY_STATES.OK;

	/** @type {String|null} */
	let ssoMessage = null;

	/** @type {String|null} [2026-12-02] veřejná část klíče (x z JWK) – modul nástěnky ji porovná s veřejným klíčem v nastavení WordPressu */
	let ssoPublicKey = null;

	try {
		ssoPublicKey = stringOf( ( await importSsoPrivateKey( env.SSO_PRIVATE_KEY ) ).publicJwk.x ) || null;
	} catch ( error ) {
		if ( !( error instanceof SsoKeyError ) ) {
			throw error;
		}
		ssoPrivateKey = env.SSO_PRIVATE_KEY ? KEY_STATES.INVALID : KEY_STATES.MISSING;
		ssoMessage = error.message;
	}
	return {
		database: Boolean( env.DB ),
		ssoPrivateKey,
		ssoMessage,
		ssoPublicKey,
		allowedOrigins: String( env.ALLOWED_ORIGINS ?? '' ).split( /[\s,]+/ ).filter( Boolean ),
		rpId: env.RP_ID ? String( env.RP_ID ) : null,
		rpName: env.RP_NAME ? String( env.RP_NAME ) : null,
		apiToken: String( env.DASHBOARD_API_TOKEN ?? '' ).trim() !== '',
	};
};

/** @returns {Promise<Object>} databáze přes vazbu DB: velikost, počty, poslední migrace */
export const readDatabase = async function ( /** @type {Object} */ env, /** @type {Number} */ time = now() )
{
	if ( !env.DB ) {
		return { error: { code: ERRORS.NOT_CONFIGURED, message: 'Chybí vazba DB na databázi D1 (wrangler.toml).' } };
	}
	try {
		const [ users, credentials, sessions ] = await env.DB.batch( [
			env.DB.prepare( 'SELECT COUNT(*) AS count FROM users' ),
			env.DB.prepare( 'SELECT COUNT(*) AS count FROM credentials' ),
			env.DB.prepare( 'SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?' ).bind( time ),
		] );

		/** @type {Object|null} */
		let migration = null;

		try { // tabulku d1_migrations zakládá wrangler při první migraci
			migration = await env.DB.prepare( 'SELECT name, applied_at FROM d1_migrations ORDER BY id DESC LIMIT 1' ).first();
		} catch {
			migration = null;
		}

		/** @type {*} */
		const size = users?.meta?.size_after;

		return {
			sizeBytes: Number.isFinite( size ) ? size : null,
			users: numberOf( users?.results?.[ 0 ]?.count ),
			credentials: numberOf( credentials?.results?.[ 0 ]?.count ),
			sessions: numberOf( sessions?.results?.[ 0 ]?.count ),
			lastMigration: migration ? { name: shortText( migration.name ), appliedAt: stringOf( migration.applied_at ) } : null, // applied_at = 'RRRR-MM-DD HH:MM:SS' v UTC
		};
	} catch ( error ) {
		return { error: { code: ERRORS.DATABASE, message: shortText( error?.message ?? error ) } };
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// API Cloudflare (REST a GraphQL) s DASHBOARD_API_TOKEN

/** @returns {Promise<Object>} odpověď JSON, nebo SectionError s textem chyby od Cloudflare */
const request = async function ( /** @type {String} */ url, /** @type {String} */ token, /** @type {Object} */ options = {} )
{

	/** @type {Response} */
	let response;

	try {
		response = await fetch( url, {
			...options,
			headers: { Authorization: `Bearer ${ token }`, ...( options.headers ?? {} ) },
			signal: AbortSignal.timeout( REQUEST_TIMEOUT ),
		} );
	} catch ( error ) {
		if ( error?.name === 'TimeoutError' ) {
			throw new SectionError( ERRORS.TIMEOUT, `API Cloudflare neodpovědělo do ${ REQUEST_TIMEOUT / 1000 } s.` );
		}
		throw new SectionError( ERRORS.CLOUDFLARE_API, shortText( error?.message ?? error ) );
	}

	/** @type {*} */
	let data = null;

	try {
		data = await response.json();
	} catch {
		data = null;
	}
	return { response, data };
};

/** @returns {Promise<*>} result z odpovědi REST API Cloudflare; [2026-11-27] options = { method, headers, body } fetch() pro změny (functions/_lib/zone-settings.js), bez nich GET */
export const cloudflareApi = async function ( /** @type {String} */ token, /** @type {String} */ path, /** @type {Object} */ options = {} )
{
	const { response, data } = await request( API_BASE + path, token, options );

	if ( !response.ok || !data || data.success !== true ) {

		/** @type {Object} */
		const first = Array.isArray( data?.errors ) ? data.errors[ 0 ] ?? {} : {};

		throw new SectionError( ERRORS.CLOUDFLARE_API, shortText( first.message || `HTTP ${ response.status }` ), { status: response.status, cloudflareCode: Number.isInteger( first.code ) ? first.code : null } );
	}
	return data.result;
};

/** @returns {Promise<Object>} { data, errors } z GraphQL Analytics API (chyba jedné části dotazu nezahodí ostatní) */
export const graphql = async function ( /** @type {String} */ token, /** @type {String} */ query )
{
	const { response, data } = await request( API_BASE + '/graphql', token, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify( { query } ),
	} );

	/** @type {Object[]} */
	const errors = Array.isArray( data?.errors ) ? data.errors : [];

	if ( !data?.data ) {
		throw new SectionError( ERRORS.GRAPHQL, shortText( errors[ 0 ]?.message || `HTTP ${ response.status }` ), { status: response.status } );
	}
	return { data: data.data, errors };
};

/** @returns {Object|null} nasazení Pages zkrácené na to, co nástěnka ukazuje */
export const deploymentSummary = function ( /** @type {*} */ deployment )
{
	if ( !deployment || typeof deployment !== 'object' ) {
		return null;
	}

	/** @type {Object} */
	const metadata = deployment.deployment_trigger?.metadata ?? {};

	return {
		id: stringOf( deployment.id ),
		shortId: stringOf( deployment.short_id ),
		url: stringOf( deployment.url ),
		environment: stringOf( deployment.environment ), // production | preview
		createdOn: stringOf( deployment.created_on ),
		stage: stringOf( deployment.latest_stage?.name ), // queued | initialize | clone_repo | build | deploy
		status: stringOf( deployment.latest_stage?.status ), // success | idle | active | failure | canceled | skipped
		endedOn: stringOf( deployment.latest_stage?.ended_on ) || null,
		trigger: stringOf( deployment.deployment_trigger?.type ), // ad_hoc (wrangler pages deploy) | github:push | deploy_hook
		branch: stringOf( metadata.branch ),
		commitHash: stringOf( metadata.commit_hash ),
		commitMessage: shortText( metadata.commit_message ),
		commitDirty: metadata.commit_dirty === true,
		isSkipped: deployment.is_skipped === true,
	};
};

/** @returns {Object} projekt Pages */
export const projectSummary = function ( /** @type {*} */ project )
{
	return {
		name: stringOf( project?.name ),
		subdomain: stringOf( project?.subdomain ),
		productionBranch: stringOf( project?.production_branch ),
		createdOn: stringOf( project?.created_on ),
		source: stringOf( project?.source?.type ) || null, // github | gitlab = projekt napojený na Git v Cloudflare (sestavuje ho i Cloudflare), null = jen přímé nahrávání (wrangler)
		domains: Array.isArray( project?.domains ) ? project.domains.filter( ( /** @type {*} */ name ) => typeof name === 'string' ) : [],
		canonical: deploymentSummary( project?.canonical_deployment ), // nasazení, které je teď na produkční adrese
		latest: deploymentSummary( project?.latest_deployment ),
	};
};

/** @returns {Object} vlastní doména projektu Pages */
export const domainSummary = function ( /** @type {*} */ domain )
{
	return {
		name: stringOf( domain?.name ),
		status: stringOf( domain?.status ), // initializing | pending | active | deactivated | blocked | error
		error: shortText( domain?.verification_data?.error_message || domain?.validation_data?.error_message || '' ) || null,
	};
};

/** @type {Map<String, Object>} ID účtu a název dotazu → { expires, settings } */
const datasetSettingsCache = new Map();

/**
* @returns {Promise<Object>} datová sada → { enabled, maxDuration, notOlderThan } (s) podle tarifu účtu; [2026-12-08] datasets
* a queryName kvůli R2 (vlastní dotaz – getR2DatasetSettings()), výchozí = DATASETS
*/
const getDatasetSettings = async function ( /** @type {String} */ token, /** @type {String} */ account, /** @type {Number} */ time, /** @type {String[]} */ datasets = Object.values( DATASETS ), /** @type {String} */ queryName = 'DdtDashboardSettings' )
{

	/** @type {String} */
	const cacheKey = account + '\n' + queryName;

	/** @type {Object|undefined} */
	const cached = datasetSettingsCache.get( cacheKey );

	if ( cached && cached.expires > time ) {
		return cached.settings;
	}

	const { data, errors } = await graphql( token, `query ${ queryName } {
		viewer { accounts(filter: { accountTag: ${ JSON.stringify( account ) } }) { settings {
			${ datasets.map( ( /** @type {String} */ name ) => `${ name } { enabled maxDuration notOlderThan }` ).join( '\n' ) }
		} } }
	}` );

	/** @type {Object|undefined} */
	const settings = data?.viewer?.accounts?.[ 0 ]?.settings;

	if ( !settings ) {
		throw new SectionError( ERRORS.GRAPHQL, shortText( errors[ 0 ]?.message || 'Token nemá přístup k údajům účtu (oprávnění Account Analytics → Read pro tento účet).' ) );
	}
	datasetSettingsCache.set( cacheKey, { expires: time + SETTINGS_CACHE_SECONDS, settings } );
	return settings;
};

/**
* Kolik sekund zpět smí dotaz na datovou sadu sahat: chtěný rozsah omezený tarifem (uzel settings GraphQL API:
* maxDuration = nejširší rozsah jednoho dotazu, notOlderThan = nejstarší údaj), nejméně minuta.
*
* @returns {Number} s
*/
export const reachOf = function ( /** @type {Object|undefined} */ limits, /** @type {Number} */ wanted )
{
	return Math.max( 60, Math.min( wanted, numberOf( limits?.maxDuration ) || wanted, numberOf( limits?.notOlderThan ) || wanted ) );
};

/** @returns {Number} začátek dnešního dne v UTC (s) – denní limity bezplatného tarifu se nulují o půlnoci UTC */
export const utcDayStart = function ( /** @type {Number} */ time )
{
	return time - ( time % 86400 );
};

/**
* Čerpání od půlnoci UTC a chyby za posledních ERROR_DAYS dní z GraphQL Analytics API. Dotaz se skládá jen z datových
* sad, které tarif účtu dovolí (getDatasetSettings()), a s rozsahem, který dovolí (maxDuration, notOlderThan).
*
* @returns {Promise<Object>} { usage, errors } – každá položka data, nebo { error }
*/
export const readAnalytics = async function ( /** @type {String} */ token, /** @type {Object} */ claims, /** @type {Number} */ time = now() )
{

	/** @type {Object} */
	const settings = await getDatasetSettings( token, claims.account, time );

	/** @type {Number} */
	const dayStart = utcDayStart( time );

	/** @type {Function} od kdy smí dotaz na datovou sadu sahat (s) */
	const sinceFor = ( /** @type {String} */ dataset, /** @type {Number} */ wanted ) => time - reachOf( settings[ dataset ], wanted );

	/** @type {Function} */
	const enabled = ( /** @type {String} */ dataset ) => settings[ dataset ]?.enabled === true;

	/** @type {String} */
	const nowIso = JSON.stringify( isoTime( time ) );

	/** @type {Number} */
	const errorSeconds = ERROR_DAYS * 86400;

	/** @type {Object<String, String>} alias → část dotazu */
	const parts = {};

	/** @type {Object<String, Number>} od kdy se počítají chyby (s) */
	const errorSince = {};

	if ( enabled( DATASETS.PAGES ) ) {

		/** @type {String} */
		const todayFilter = `{ datetime_geq: ${ JSON.stringify( isoTime( Math.max( dayStart, sinceFor( DATASETS.PAGES, time - dayStart ) ) ) ) }, datetime_leq: ${ nowIso } }`;

		errorSince.pages = sinceFor( DATASETS.PAGES, errorSeconds );

		/** @type {String} */
		const errorFilter = `{ datetime_geq: ${ JSON.stringify( isoTime( errorSince.pages ) ) }, datetime_leq: ${ nowIso }, status_neq: "success" }`;

		parts.pagesToday = `${ DATASETS.PAGES }(limit: ${ GROUP_LIMIT }, filter: ${ todayFilter }) { sum { requests errors } dimensions { scriptName } }`;
		parts.pagesErrorCounts = `${ DATASETS.PAGES }(limit: ${ GROUP_LIMIT }, filter: ${ errorFilter }) { sum { requests } dimensions { status scriptName } }`;
		parts.pagesErrorLast = `${ DATASETS.PAGES }(limit: ${ LAST_OCCURRENCE_LIMIT }, filter: ${ errorFilter }, orderBy: [datetimeMinute_DESC]) { sum { requests } dimensions { status scriptName datetimeMinute } }`;
	}
	if ( enabled( DATASETS.WORKERS ) ) {
		parts.workersToday = `${ DATASETS.WORKERS }(limit: ${ GROUP_LIMIT }, filter: { datetime_geq: ${ JSON.stringify( isoTime( Math.max( dayStart, sinceFor( DATASETS.WORKERS, time - dayStart ) ) ) ) }, datetime_leq: ${ nowIso } }) { sum { requests errors } dimensions { scriptName } }`;
	}
	if ( enabled( DATASETS.D1 ) ) {

		/** @type {String} */
		const today = JSON.stringify( isoTime( dayStart ).slice( 0, 10 ) );

		parts.d1Today = `${ DATASETS.D1 }(limit: ${ GROUP_LIMIT }, filter: { date_geq: ${ today }, date_leq: ${ today } }) { sum { rowsRead rowsWritten readQueries writeQueries } dimensions { databaseId } }`;
	}
	if ( enabled( DATASETS.D1_STORAGE ) ) {
		parts.d1Storage = `${ DATASETS.D1_STORAGE }(limit: ${ GROUP_LIMIT }, filter: { datetime_geq: ${ JSON.stringify( isoTime( sinceFor( DATASETS.D1_STORAGE, 86400 ) ) ) }, datetime_leq: ${ nowIso } }) { max { databaseSizeBytes } dimensions { databaseId } }`;
	}
	if ( enabled( DATASETS.D1_QUERIES ) && claims.database !== '' ) {
		errorSince.d1 = sinceFor( DATASETS.D1_QUERIES, errorSeconds );

		/** @type {String} */
		const errorFilter = `{ databaseId: ${ JSON.stringify( claims.database ) }, datetime_geq: ${ JSON.stringify( isoTime( errorSince.d1 ) ) }, datetime_leq: ${ nowIso }, error_neq: "" }`;

		parts.d1ErrorCounts = `${ DATASETS.D1_QUERIES }(limit: ${ GROUP_LIMIT }, filter: ${ errorFilter }) { count dimensions { error } }`;
		parts.d1ErrorLast = `${ DATASETS.D1_QUERIES }(limit: ${ LAST_OCCURRENCE_LIMIT }, filter: ${ errorFilter }, orderBy: [datetimeMinute_DESC]) { count dimensions { error datetimeMinute } }`;
	}

	/** @type {Object} */
	let result = { data: null, errors: [] };

	if ( Object.keys( parts ).length ) {
		result = await graphql( token, `query DdtDashboard {
			viewer { accounts(filter: { accountTag: ${ JSON.stringify( claims.account ) } }) {
				${ Object.entries( parts ).map( ( [ alias, part ] ) => `${ alias }: ${ part }` ).join( '\n' ) }
			} }
		}` );
	}
	return shapeAnalytics( result, { settings, claims, time, dayStart, errorSince } );
};

/**
* [2026-12-08] Řádky části dotazu GraphQL podle aliasu (vyčleněné ze shapeAnalytics() – používá je i shapeR2()). Chyba části
* má v path alias (viewer, accounts, 0, alias); odpověď bez účtu bere první chybu.
*
* @returns {Object} { rows } nebo { error }
*/
const aliasRows = function ( /** @type {Object} */ result, /** @type {String} */ alias )
{

	/** @type {Object|null} */
	const account = result.data?.viewer?.accounts?.[ 0 ] ?? null;

	/** @type {Object|null} */
	const error = result.errors.find( ( /** @type {Object} */ item ) => Array.isArray( item?.path ) && item.path.includes( alias ) )
		?? ( !account && result.errors.length ? result.errors[ 0 ] : null );

	if ( error || !Array.isArray( account?.[ alias ] ) ) {
		return { error: { code: ERRORS.GRAPHQL, message: shortText( error?.message || 'GraphQL API nevrátilo data.' ) } };
	}
	return { rows: account[ alias ] };
};

/**
* Počty podle klíče a poslední výskyt (řádky last jsou seřazené od nejnovějšího). [2026-12-08] Vyčleněné ze shapeAnalytics()
* kvůli R2; lastOf = čas řádku (výchozí dimenze datetimeMinute, R2 má datetime).
*
* @returns {Object} { total, items: [{ …describe(), count, last }] } – od posledního výskytu
*/
const occurrences = function ( /** @type {Object[]} */ counts, /** @type {Object[]} */ last, /** @type {Function} */ keyOf, /** @type {Function} */ countOf, /** @type {Function} */ describe, /** @type {Function} */ lastOf = ( /** @type {Object} */ row ) => row?.dimensions?.datetimeMinute )
{

	/** @type {Map<String, Object>} */
	const items = new Map();

	for ( const row of counts ) {

		/** @type {String} */
		const key = keyOf( row );

		/** @type {Object} */
		const item = items.get( key ) ?? { ...describe( row ), count: 0, last: null };

		item.count += countOf( row );
		items.set( key, item );
	}
	for ( const row of last ) {

		/** @type {Object|undefined} */
		const item = items.get( keyOf( row ) );

		if ( item && item.last === null ) {
			item.last = stringOf( lastOf( row ) ) || null;
		}
	}

	/** @type {Object[]} */
	const list = [ ...items.values() ].filter( ( item ) => item.count > 0 ).sort( ( a, b ) => String( b.last ?? '' ).localeCompare( String( a.last ?? '' ) ) || b.count - a.count );

	return {
		total: list.reduce( ( total, item ) => total + item.count, 0 ),
		items: list,
	};
};

/**
* Odpověď GraphQL → { usage, errors } pro nástěnku. Vyčleněné kvůli testům.
*
* @returns {Object}
*/
export const shapeAnalytics = function ( /** @type {Object} */ result, /** @type {Object} */ context )
{
	const { settings, claims, time, dayStart, errorSince } = context;

	/** @type {Function} řádky aliasu, nebo { error } */
	const rowsOf = ( /** @type {String} */ alias, /** @type {String} */ dataset ) => {
		if ( settings[ dataset ]?.enabled !== true ) {
			return { error: { code: ERRORS.DISABLED, message: `Datová sada ${ dataset } není na tomto účtu dostupná.` } };
		}
		return aliasRows( result, alias ); // [2026-12-08] dříve errorOf() přímo tady
	};

	/** @type {Function} požadavky a chyby podle skriptu */
	const invocations = ( /** @type {String} */ alias, /** @type {String} */ dataset ) => {
		const { rows, error } = rowsOf( alias, dataset );

		if ( error ) {
			return { error };
		}

		/** @type {Object[]} */
		const scripts = rows.map( ( /** @type {Object} */ row ) => ( {
			name: stringOf( row?.dimensions?.scriptName ),
			requests: numberOf( row?.sum?.requests ),
			errors: numberOf( row?.sum?.errors ),
		} ) ).sort( ( a, b ) => b.requests - a.requests );

		return {
			requests: scripts.reduce( ( total, script ) => total + script.requests, 0 ),
			errors: scripts.reduce( ( total, script ) => total + script.errors, 0 ),
			scripts,
		};
	};

	/** @type {Object} */
	const usage = {
		dayStart: isoTime( dayStart ),
		generatedAt: isoTime( time ),
		pagesFunctions: invocations( 'pagesToday', DATASETS.PAGES ),
		workers: invocations( 'workersToday', DATASETS.WORKERS ),
	};

	// D1 – řádky a dotazy dnes (účet celkem a databáze z nastavení WordPressu)
	{
		const { rows, error } = rowsOf( 'd1Today', DATASETS.D1 );

		if ( error ) {
			usage.d1 = { error };
		} else {

			/** @type {Function} */
			const sums = ( /** @type {Object[]} */ list ) => ( {
				rowsRead: list.reduce( ( total, row ) => total + numberOf( row?.sum?.rowsRead ), 0 ),
				rowsWritten: list.reduce( ( total, row ) => total + numberOf( row?.sum?.rowsWritten ), 0 ),
				readQueries: list.reduce( ( total, row ) => total + numberOf( row?.sum?.readQueries ), 0 ),
				writeQueries: list.reduce( ( total, row ) => total + numberOf( row?.sum?.writeQueries ), 0 ),
			} );

			usage.d1 = {
				...sums( rows ),
				databases: rows.length,
				database: claims.database !== '' ? sums( rows.filter( ( row ) => row?.dimensions?.databaseId === claims.database ) ) : null,
			};
		}
	}

	// D1 – velikost databází (největší za posledních 24 hodin)
	{
		const { rows, error } = rowsOf( 'd1Storage', DATASETS.D1_STORAGE );

		if ( error ) {
			usage.d1Storage = { error };
		} else {

			/** @type {Object|undefined} */
			const own = rows.find( ( row ) => row?.dimensions?.databaseId === claims.database );

			usage.d1Storage = {
				accountBytes: rows.reduce( ( total, row ) => total + numberOf( row?.max?.databaseSizeBytes ), 0 ),
				databaseBytes: own ? numberOf( own.max?.databaseSizeBytes ) : null,
				databases: rows.length,
			};
		}
	}

	/** @type {Object} */
	const errors = { days: ERROR_DAYS }; // [2026-12-08] occurrences() je teď mimo funkci (používá ji i shapeR2())

	{
		const counts = rowsOf( 'pagesErrorCounts', DATASETS.PAGES );
		const last = rowsOf( 'pagesErrorLast', DATASETS.PAGES );

		errors.pagesFunctions = counts.error ? { error: counts.error } : {
			since: isoTime( errorSince.pages ?? time ),
			...occurrences(
				counts.rows,
				last.rows ?? [],
				( row ) => stringOf( row?.dimensions?.status ) + '\n' + stringOf( row?.dimensions?.scriptName ),
				( row ) => numberOf( row?.sum?.requests ),
				( row ) => ( { status: stringOf( row?.dimensions?.status ), scriptName: stringOf( row?.dimensions?.scriptName ) } ),
			),
		};
	}
	if ( claims.database === '' ) {
		errors.d1 = { error: { code: ERRORS.NOT_CONFIGURED, message: 'WordPress nemá vyplněné ID databáze D1.' } };
	} else {
		const counts = rowsOf( 'd1ErrorCounts', DATASETS.D1_QUERIES );
		const last = rowsOf( 'd1ErrorLast', DATASETS.D1_QUERIES );

		errors.d1 = counts.error ? { error: counts.error } : {
			since: isoTime( errorSince.d1 ?? time ),
			...occurrences(
				counts.rows,
				last.rows ?? [],
				( row ) => stringOf( row?.dimensions?.error ),
				( row ) => numberOf( row?.count ),
				( row ) => ( { error: shortText( row?.dimensions?.error ) } ),
			),
		};
	}
	return { usage, errors };
};

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-08] Úložiště R2 – přijímání souborů přetažením na stránku (functions/_lib/upload.js). Bucket přes vazbu UPLOADS
// (bez API tokenu) a R2 celého účtu z GraphQL Analytics API (s DASHBOARD_API_TOKEN, oprávnění Account Analytics → Read).

/** @type {String} vazba na bucket R2 – BUCKET_BINDING ve functions/_lib/upload.js (import by do API nástěnky zbytečně tahal i relace) */
export const R2_BINDING = 'UPLOADS';

/** @type {Number} stránek výpisu bucketu přes vazbu (po BUCKET_LIST_LIMIT objektech) – každá je operace třídy A; víc souborů = „nejméně“ */
export const BUCKET_LIST_PAGES = 5;

/** @type {Number} objektů na stránku výpisu (nejvíc, co R2 dovolí) */
const BUCKET_LIST_LIMIT = 1000;

/** @type {Number} dní, za které se počítají nově nahrané soubory */
export const RECENT_DAYS = 7;

/** @type {Number} s – nejširší rozsah jednoho dotazu na datové sady R2 (31 dní, developers.cloudflare.com/r2/platform/metrics-analytics/) */
export const R2_MAX_RANGE = 31 * 86400;

/** @type {Object<String, String>} třída operace R2 podle účtování (bezplatně měsíčně: 1 milion třídy A, 10 milionů třídy B) */
export const R2_CLASSES = Object.freeze( {
	A: 'classA',
	B: 'classB',
	FREE: 'free', // mazání – nepočítá se
	OTHER: 'other', // operace, kterou ceník nezná (Cloudflare přidal novou) – modul ji vypíše zvlášť
} );

/** @type {Map<String, String>} actionType → třída (developers.cloudflare.com/r2/pricing/, ověřeno 8. 12. 2026) */
const R2_OPERATION_CLASSES = new Map( [
	...[ 'ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload',
		'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption',
		'PutBucketCors', 'PutBucketLifecycleConfiguration' ].map( ( name ) => [ name, R2_CLASSES.A ] ),
	...[ 'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors',
		'GetBucketLifecycleConfiguration' ].map( ( name ) => [ name, R2_CLASSES.B ] ),
	...[ 'DeleteObject', 'DeleteBucket', 'AbortMultipartUpload' ].map( ( name ) => [ name, R2_CLASSES.FREE ] ),
] );

/** @returns {String} třída operace R2 (R2_CLASSES) */
export const r2ClassOf = function ( /** @type {*} */ actionType )
{
	return R2_OPERATION_CLASSES.get( stringOf( actionType ) ) ?? R2_CLASSES.OTHER;
};

/** @returns {Number} začátek měsíce v UTC (s) – bezplatný objem R2 je měsíční */
export const utcMonthStart = function ( /** @type {Number} */ time )
{

	/** @type {Date} */
	const date = new Date( time * 1000 );

	return Date.UTC( date.getUTCFullYear(), date.getUTCMonth(), 1 ) / 1000;
};

/** @type {Map<String, Object>} vazba → { expires, cachedAt, result } – výpis bucketu (CACHE_SECONDS; výpis je placená operace třídy A) */
const bucketCache = new Map();

/**
* Bucket přijímaných souborů přes vazbu UPLOADS: počet souborů, velikost, poslední nahrání a soubory za RECENT_DAYS dní.
* Vypíše nejvýš BUCKET_LIST_PAGES stránek – u většího bucketu complete: false a počty „nejméně“ (poslední nahrání
* a nové soubory pak nejdou říct: výpis jde podle klíče, ne podle času). Názvy souborů se nevracejí.
*
* @returns {Promise<Object>} { objects, bytes, newest, recent, recentDays, complete, listedAt } nebo { error }
*/
export const readBucket = async function ( /** @type {Object} */ env, /** @type {Number} */ time = now() )
{

	/** @type {*} */
	const bucket = env?.[ R2_BINDING ];

	if ( !bucket || typeof bucket.list !== 'function' ) {
		return { error: { code: ERRORS.NOT_CONFIGURED, message: `Běžící nasazení nemá vazbu ${ R2_BINDING } na bucket R2 – přijímání souborů je ve WordPressu vypnuté, nebo export se zapnutým přijímáním ještě není nasazený.` } };
	}

	/** @type {Object|undefined} */
	const cached = bucketCache.get( R2_BINDING );

	if ( cached && cached.expires > time ) {
		return cached.result;
	}
	try {

		/** @type {Number} ms */
		const recentSince = ( time - RECENT_DAYS * 86400 ) * 1000;

		let objects = 0;
		let bytes = 0;
		let newest = 0;
		let recent = 0;
		let pages = 0;

		/** @type {String|null} */
		let cursor = null;

		do {

			/** @type {*} */
			const page = await bucket.list( cursor ? { limit: BUCKET_LIST_LIMIT, cursor } : { limit: BUCKET_LIST_LIMIT } );

			for ( const object of Array.isArray( page?.objects ) ? page.objects : [] ) {

				/** @type {Number} */
				const uploaded = object?.uploaded instanceof Date ? object.uploaded.getTime() : Date.parse( stringOf( object?.uploaded ) );

				objects++;
				bytes += numberOf( object?.size );
				if ( Number.isFinite( uploaded ) ) {
					newest = Math.max( newest, uploaded );
					recent += uploaded >= recentSince ? 1 : 0;
				}
			}
			pages++;
			cursor = page?.truncated === true && typeof page.cursor === 'string' && page.cursor !== '' ? page.cursor : null;
		} while ( cursor !== null && pages < BUCKET_LIST_PAGES );

		/** @type {Boolean} */
		const complete = cursor === null;

		/** @type {Object} */
		const result = {
			objects,
			bytes,
			newest: complete && newest > 0 ? isoTime( Math.floor( newest / 1000 ) ) : null,
			recent: complete ? recent : null,
			recentDays: RECENT_DAYS,
			complete,
			listedAt: isoTime( time ),
		};

		bucketCache.set( R2_BINDING, { expires: time + CACHE_SECONDS, result } );
		if ( env.DB && typeof env.DB.batch === 'function' ) { // [2026-12-08] stránky výpisu jsou operace třídy A – do měsíčního počítadla kvóty
			await recordQuotaOperations( env.DB, time, pages ).catch( () => null ); // bez tabulek kvóty (migrace 0002) nic
		}
		return result;
	} catch ( error ) {
		return { error: { code: ERRORS.BUCKET, message: shortText( error?.message ?? error ) } };
	}
};

/**
* [2026-12-08] Kvóta přijímání souborů: počítadla z D1 (functions/_lib/upload-quota.js) a limity z proměnných běžícího nasazení.
* Žádné názvy souborů – jen čísla.
*
* @returns {Promise<Object|null>} null = nasazení nemá vazbu UPLOADS (přijímání vypnuté); { limits, error } = počítadla nejde
* přečíst (NOT_MIGRATED – migrace 0002 neproběhla)
*/
export const readUploadQuota = async function ( /** @type {Object} */ env, /** @type {Number} */ time = now() )
{
	if ( !env?.[ R2_BINDING ] ) {
		return null;
	}

	/** @type {Object} */
	const limits = quotaLimitsOf( env );

	if ( !env.DB || typeof env.DB.batch !== 'function' ) {
		return { limits, error: { code: ERRORS.NOT_CONFIGURED, message: 'Chybí vazba DB na databázi D1 – počítadla kvóty jsou v ní a bez nich web soubory nepřijme.' } };
	}
	try {

		/** @type {Object} */
		const usage = await readQuotaUsage( env.DB, time );

		return {
			limits,
			month: usage.month,
			storage: { ...usage.storage, countedAt: usage.storage.countedAt > 0 ? isoTime( usage.storage.countedAt ) : null },
			monthly: usage.monthly,
			reserved: usage.reserved,
			remaining: quotaRemainingOf( limits, usage ),
		};
	} catch ( error ) {

		/** @type {String} */
		const message = shortText( error?.message ?? error );

		return { limits, error: { code: /no such table/i.test( message ) ? ERRORS.NOT_MIGRATED : ERRORS.DATABASE, message } };
	}
};

/** @returns {Promise<Object>} co tarif u datových sad R2 dovolí; když to nejde zjistit, {} (dotaz zkusí rozsah R2_MAX_RANGE) */
const getR2DatasetSettings = async function ( /** @type {String} */ token, /** @type {String} */ account, /** @type {Number} */ time )
{
	try {
		return await getDatasetSettings( token, account, time, Object.values( R2_DATASETS ), 'DdtDashboardR2Settings' );
	} catch ( error ) {
		if ( !( error instanceof SectionError ) ) {
			throw error;
		}
		return {};
	}
};

/**
* R2 celého účtu z GraphQL Analytics API – vlastní dotaz, aby neznámé pole nebo chybějící datová sada nezastavily čerpání
* Pages a D1 (chyba ověření schématu GraphQL zahodí celý dotaz).
*
* @returns {Promise<Object>} shapeR2()
*/
export const readR2Analytics = async function ( /** @type {String} */ token, /** @type {Object} */ claims, /** @type {Number} */ time = now() )
{

	/** @type {Object} */
	const settings = await getR2DatasetSettings( token, claims.account, time );

	/** @type {Number} */
	const monthStart = utcMonthStart( time );

	/** @type {String} */
	const nowIso = JSON.stringify( isoTime( time ) );

	/** @type {Function} sada, o které tarif neví nic, se zkusí */
	const enabled = ( /** @type {String} */ dataset ) => settings[ dataset ]?.enabled !== false;

	/** @type {Function} od kdy smí dotaz na datovou sadu sahat (s) */
	const sinceFor = ( /** @type {String} */ dataset, /** @type {Number} */ wanted ) => time - reachOf( settings[ dataset ], Math.min( wanted, R2_MAX_RANGE ) );

	/** @type {Object<String, String>} alias → část dotazu */
	const parts = {};

	/** @type {Object<String, Number>} */
	const since = {};

	if ( enabled( R2_DATASETS.OPERATIONS ) ) {
		since.operations = Math.max( monthStart, sinceFor( R2_DATASETS.OPERATIONS, time - monthStart ) );
		since.errors = sinceFor( R2_DATASETS.OPERATIONS, ERROR_DAYS * 86400 );

		/** @type {String} */
		const errorFilter = `{ datetime_geq: ${ JSON.stringify( isoTime( since.errors ) ) }, datetime_leq: ${ nowIso }, actionStatus_neq: "success" }`;

		parts.r2Operations = `${ R2_DATASETS.OPERATIONS }(limit: ${ GROUP_LIMIT }, filter: { datetime_geq: ${ JSON.stringify( isoTime( since.operations ) ) }, datetime_leq: ${ nowIso } }) { sum { requests } dimensions { actionType bucketName } }`;
		parts.r2ErrorCounts = `${ R2_DATASETS.OPERATIONS }(limit: ${ GROUP_LIMIT }, filter: ${ errorFilter }) { sum { requests } dimensions { actionType actionStatus bucketName } }`;
		parts.r2ErrorLast = `${ R2_DATASETS.OPERATIONS }(limit: ${ LAST_OCCURRENCE_LIMIT }, filter: ${ errorFilter }, orderBy: [datetime_DESC]) { sum { requests } dimensions { actionType actionStatus bucketName datetime } }`;
	}
	if ( enabled( R2_DATASETS.STORAGE ) ) {
		since.storage = sinceFor( R2_DATASETS.STORAGE, 86400 ); // největší objem za 24 hodin (GB-měsíc = průměr denních maxim)
		parts.r2Storage = `${ R2_DATASETS.STORAGE }(limit: ${ GROUP_LIMIT }, filter: { datetime_geq: ${ JSON.stringify( isoTime( since.storage ) ) }, datetime_leq: ${ nowIso } }) { max { objectCount payloadSize metadataSize } dimensions { bucketName } }`;
	}

	/** @type {Object} */
	let result = { data: null, errors: [] };

	if ( Object.keys( parts ).length ) {
		result = await graphql( token, `query DdtDashboardR2 {
			viewer { accounts(filter: { accountTag: ${ JSON.stringify( claims.account ) } }) {
				${ Object.entries( parts ).map( ( [ alias, part ] ) => `${ alias }: ${ part }` ).join( '\n' ) }
			} }
		}` );
	}
	return shapeR2( result, { settings, time, monthStart, since } );
};

/**
* Odpověď GraphQL pro R2 → { monthStart, storage, operations, errors } (každá část data, nebo { error }). Vyčleněné kvůli testům.
*
* @returns {Object}
*/
export const shapeR2 = function ( /** @type {Object} */ result, /** @type {Object} */ context )
{
	const { settings, time, monthStart, since } = context;

	/** @type {Function} řádky aliasu, nebo { error } */
	const rowsOf = ( /** @type {String} */ alias, /** @type {String} */ dataset ) => settings[ dataset ]?.enabled === false
		? { error: { code: ERRORS.DISABLED, message: `Datová sada ${ dataset } není na tomto účtu dostupná.` } }
		: aliasRows( result, alias );

	/** @type {Object} */
	const r2 = { monthStart: isoTime( monthStart ) };

	// uložený objem po bucketech
	{
		const { rows, error } = rowsOf( 'r2Storage', R2_DATASETS.STORAGE );

		if ( error ) {
			r2.storage = { error };
		} else {

			/** @type {Object[]} */
			const buckets = rows.map( ( row ) => ( {
				name: shortText( row?.dimensions?.bucketName ),
				objects: numberOf( row?.max?.objectCount ),
				bytes: numberOf( row?.max?.payloadSize ) + numberOf( row?.max?.metadataSize ),
			} ) ).sort( ( a, b ) => b.bytes - a.bytes || a.name.localeCompare( b.name ) );

			r2.storage = {
				since: isoTime( since.storage ?? time ),
				objects: buckets.reduce( ( total, bucket ) => total + bucket.objects, 0 ),
				bytes: buckets.reduce( ( total, bucket ) => total + bucket.bytes, 0 ),
				buckets,
			};
		}
	}

	// operace od začátku měsíce podle třídy, účet celkem a po bucketech
	{
		const { rows, error } = rowsOf( 'r2Operations', R2_DATASETS.OPERATIONS );

		if ( error ) {
			r2.operations = { error };
		} else {

			/** @type {Function} */
			const empty = () => ( { [ R2_CLASSES.A ]: 0, [ R2_CLASSES.B ]: 0, [ R2_CLASSES.FREE ]: 0, [ R2_CLASSES.OTHER ]: 0 } );

			/** @type {Object} */
			const totals = empty();

			/** @type {Map<String, Object>} */
			const buckets = new Map();

			/** @type {Set<String>} */
			const otherTypes = new Set();

			for ( const row of rows ) {

				/** @type {String} */
				const type = r2ClassOf( row?.dimensions?.actionType );

				/** @type {String} */
				const name = shortText( row?.dimensions?.bucketName );

				/** @type {Number} */
				const requests = numberOf( row?.sum?.requests );

				/** @type {Object} */
				const bucket = buckets.get( name ) ?? { name, ...empty() };

				totals[ type ] += requests;
				bucket[ type ] += requests;
				buckets.set( name, bucket );
				if ( type === R2_CLASSES.OTHER && requests > 0 ) {
					otherTypes.add( shortText( row?.dimensions?.actionType ) );
				}
			}
			r2.operations = {
				since: isoTime( since.operations ?? monthStart ),
				complete: ( since.operations ?? monthStart ) <= monthStart, // tarif dovolí celý měsíc
				...totals,
				otherTypes: [ ...otherTypes ].sort(),
				buckets: [ ...buckets.values() ].sort( ( a, b ) => b[ R2_CLASSES.A ] + b[ R2_CLASSES.B ] - a[ R2_CLASSES.A ] - a[ R2_CLASSES.B ] || a.name.localeCompare( b.name ) ),
			};
		}
	}

	// neúspěšné operace za ERROR_DAYS dní (userError = chyba požadavku, internalError = chyba R2)
	{
		const counts = rowsOf( 'r2ErrorCounts', R2_DATASETS.OPERATIONS );
		const last = rowsOf( 'r2ErrorLast', R2_DATASETS.OPERATIONS );

		/** @type {Function} */
		const keyOf = ( /** @type {Object} */ row ) => [ row?.dimensions?.actionType, row?.dimensions?.actionStatus, row?.dimensions?.bucketName ].map( stringOf ).join( '\n' );

		r2.errors = counts.error ? { error: counts.error } : {
			days: ERROR_DAYS,
			since: isoTime( since.errors ?? time ),
			...occurrences(
				counts.rows,
				last.rows ?? [],
				keyOf,
				( row ) => numberOf( row?.sum?.requests ),
				( row ) => ( { actionType: shortText( row?.dimensions?.actionType ), actionStatus: shortText( row?.dimensions?.actionStatus ), bucketName: shortText( row?.dimensions?.bucketName ) } ),
				( row ) => row?.dimensions?.datetime,
			),
		};
	}
	return r2;
};

// -----------------------------------------------------------------------------------------------------------------------------
// [2026-12-02] Proměnné a tajné klíče (variables)

/** @returns {Object} objekt z JSONu, jinak prázdný (null, pole, text) */
const mapOf = function ( /** @type {*} */ value )
{
	return value && typeof value === 'object' && !Array.isArray( value ) ? value : {};
};

/** @returns {Promise<String>} prvních FINGERPRINT_LENGTH šestnáctkových znaků SHA-256 hodnoty (UTF-8) */
export const fingerprintOf = async function ( /** @type {String} */ value )
{

	/** @type {Uint8Array} */
	const digest = new Uint8Array( await crypto.subtle.digest( 'SHA-256', textEncoder.encode( value ) ) );

	return [ ...digest ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' ).slice( 0, FINGERPRINT_LENGTH );
};

/**
* Co jde o tajné hodnotě ukázat, aniž by unikla: délka, otisk SHA-256 (jen u hodnot od SECRET_PREVIEW_MIN_LENGTH znaků –
* krátké by šly z otisku uhodnout) a s preview začátek a konec (veřejná předpona tokenu celá, z tajné části nejvýš
* SECRET_PREVIEW_CHARS znaků z každé strany a nejvýš šestina její délky). Odpověď ukládá WordPress do databáze – a ta jde
* do gitu, proto ne víc.
*
* @returns {Promise<Object>} { length, preview, fingerprint }
*/
export const secretFacts = async function ( /** @type {String} */ value, /** @type {Boolean} */ preview = true )
{

	/** @type {String} */
	const text = String( value ?? '' );

	if ( text.length < SECRET_PREVIEW_MIN_LENGTH ) {
		return { length: text.length, preview: null, fingerprint: null };
	}

	/** @type {String} */
	let prefix = TOKEN_PREFIX_PATTERN.exec( text )?.[ 0 ] ?? '';

	if ( prefix.length * 4 > text.length ) { // dlouhá „předpona“ u krátké hodnoty už může být tajná
		prefix = '';
	}

	/** @type {Number} */
	const shown = Math.min( SECRET_PREVIEW_CHARS, Math.floor( ( text.length - prefix.length ) / 6 ) );

	return {
		length: text.length,
		preview: preview && shown > 0 ? prefix + text.slice( prefix.length, prefix.length + shown ) + '…' + text.slice( text.length - shown ) : null,
		fingerprint: await fingerprintOf( text ),
	};
};

/** @returns {String} druh vazby v env podle jejích metod (D1, KV, R2, služba) */
const bindingTypeOf = function ( /** @type {*} */ value )
{
	if ( typeof value?.prepare === 'function' && typeof value?.batch === 'function' ) {
		return 'd1';
	}
	if ( typeof value?.createMultipartUpload === 'function' ) {
		return 'r2';
	}
	if ( typeof value?.get === 'function' && typeof value?.put === 'function' && typeof value?.list === 'function' ) {
		return 'kv';
	}
	if ( typeof value?.fetch === 'function' ) {
		return 'service';
	}
	return 'other';
};

/**
* Proměnné a vazby z nastavení projektu Pages (deployment_configs.production a .preview z GET /accounts/…/pages/projects/…):
* název → { type: VARIABLE_KINDS, value (jen běžná proměnná – do odpovědi nejde, slouží k porovnání), binding, id }.
* Hodnotu tajné proměnné API nevrací (prázdný řetězec).
*
* @returns {Object} { production, preview } – každé { entries, wrangler } nebo null (prostředí v odpovědi není)
*/
export const projectConfig = function ( /** @type {*} */ project )
{

	/** @type {Object} */
	const environments = {};

	for ( const environment of [ 'production', 'preview' ] ) {

		/** @type {*} */
		const config = project?.deployment_configs?.[ environment ];

		if ( !config || typeof config !== 'object' ) {
			environments[ environment ] = null;
			continue;
		}

		/** @type {Object<String, Object>} */
		const entries = {};

		for ( const [ name, entry ] of Object.entries( mapOf( config.env_vars ) ) ) {
			if ( entry && typeof entry === 'object' ) {
				entries[ name ] = entry.type === 'secret_text'
					? { type: VARIABLE_KINDS.SECRET, value: null }
					: { type: VARIABLE_KINDS.PLAIN, value: typeof entry.value === 'string' ? entry.value : null };
			}
		}
		for ( const [ key, binding ] of Object.entries( CONFIG_BINDINGS ) ) {
			for ( const [ name, entry ] of Object.entries( mapOf( config[ key ] ) ) ) {
				entries[ name ] = { type: VARIABLE_KINDS.BINDING, binding, id: stringOf( entry?.id ) || null };
				if ( binding === 'r2' ) {
					entries[ name ].bucket = shortText( entry?.name ) || null; // [2026-12-08] vazba R2 má místo ID název bucketu ({ name, jurisdiction })
				}
			}
		}
		environments[ environment ] = {
			entries,
			wrangler: stringOf( config.wrangler_config_hash ) !== '', // nasazení s wrangler.toml – vazby a [vars] spravuje soubor
		};
	}
	return environments;
};

/**
* Ověří API token Cloudflare jím samým (GET /user/tokens/verify, token účtu /accounts/{účet}/tokens/verify) – žádné
* oprávnění k tomu nepotřebuje a nic nemění. Hodí se i pro token s právem zápisu (ZONE_SETTINGS_API_TOKEN).
*
* @returns {Promise<Object>} { valid: true, owner (user | account), id, status (active | disabled | expired), expiresOn, notBefore },
*   nebo { valid: false, error } (Cloudflare token odmítlo), nebo { valid: null, error } (ověření nedoběhlo)
*/
export const verifyCloudflareToken = async function ( /** @type {String} */ token, /** @type {String} */ account )
{

	/** @type {Array<Array<String>>} */
	const endpoints = [ [ 'user', '/user/tokens/verify' ] ];

	if ( account !== '' ) {
		endpoints.push( [ 'account', `/accounts/${ account }/tokens/verify` ] );
	}

	/** @type {SectionError|null} */
	let failure = null;

	for ( const [ owner, path ] of endpoints ) {
		try {

			/** @type {*} */
			const result = await cloudflareApi( token, path );

			return {
				valid: true,
				owner,
				id: shortText( result?.id ) || null,
				status: stringOf( result?.status ) || null,
				expiresOn: stringOf( result?.expires_on ) || null,
				notBefore: stringOf( result?.not_before ) || null,
			};
		} catch ( error ) {
			if ( !( error instanceof SectionError ) ) {
				throw error;
			}
			failure ??= error; // token uživatele: chyba z /user/…; token účtu ji má taky, platí až /accounts/…
			if ( error.code === ERRORS.TIMEOUT ) {
				break;
			}
		}
	}
	/** @type {Number} */
	const status = numberOf( failure?.details?.status );

	return {
		valid: status >= 400 && status < 500 && status !== 408 && status !== 429 ? false : null, // jiná chyba (časový limit, 5xx, moc dotazů) o tokenu nic neříká
		error: sectionError( failure ).error,
	};
};

/** @returns {String|null} hlavička GitHub-Authentication-Token-Expiration („2027-01-31 12:00:00 UTC“ nebo „… +0100“) → ISO 8601 */
export const githubExpiration = function ( /** @type {*} */ header )
{

	/** @type {RegExpExecArray|null} */
	const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (?:UTC|([+-])(\d{2}):?(\d{2}))$/.exec( String( header ?? '' ).trim() );

	if ( !match ) {
		return null;
	}

	/** @type {Number} */
	const time = Date.parse( `${ match[ 1 ] }T${ match[ 2 ] }${ match[ 3 ] ? `${ match[ 3 ] }${ match[ 4 ] }:${ match[ 5 ] }` : 'Z' }` );

	return Number.isNaN( time ) ? null : isoTime( Math.floor( time / 1000 ) );
};

/**
* Ověří DASHBOARD_GITHUB_TOKEN jedním dotazem: s repozitářem z tokenu WordPressu na jeho provoz (GET /repos/{r}/traffic/clones
* – potřebuje oprávnění Administration: Read jako /api/dashboard/github), bez něj GET /rate_limit (jen platnost). Datum
* vypršení posílá GitHub v hlavičce GitHub-Authentication-Token-Expiration (token bez vypršení ji nemá).
*
* @returns {Promise<Object>} { valid (true | false | null = nejde říct), access (ok | denied | no-repository | unknown), repository,
*   expiresOn, expirationUnreliable, rateLimit, rateRemaining, acceptedPermissions, status, error? }
*/
export const checkGithubToken = async function ( /** @type {String} */ token, /** @type {String} */ repository, /** @type {Number} */ time = now() )
{

	/** @type {Response} */
	let response;

	try {
		response = await fetch( GITHUB_API_BASE + ( repository !== '' ? `/repos/${ repository }/traffic/clones` : '/rate_limit' ), {
			headers: {
				Accept: 'application/vnd.github+json',
				Authorization: `Bearer ${ token }`,
				'X-GitHub-Api-Version': GITHUB_API_VERSION,
				'User-Agent': GITHUB_USER_AGENT,
			},
			signal: AbortSignal.timeout( REQUEST_TIMEOUT ),
		} );
	} catch ( error ) {
		return {
			valid: null,
			access: 'unknown',
			repository: repository || null,
			error: error?.name === 'TimeoutError'
				? { code: ERRORS.TIMEOUT, message: `API GitHubu neodpovědělo do ${ REQUEST_TIMEOUT / 1000 } s.` }
				: { code: ERRORS.GITHUB_API, message: shortText( error?.message ?? error ) },
		};
	}

	/** @type {*} */
	let data = null;

	try {
		data = await response.json();
	} catch {
		data = null;
	}

	/** @type {String|null} */
	const expiration = githubExpiration( response.headers.get( 'github-authentication-token-expiration' ) );

	/** @type {Boolean} */
	const unreliable = expiration !== null && Math.abs( Date.parse( expiration ) / 1000 - time ) <= GITHUB_EXPIRATION_LEEWAY;

	/** @type {Object} */
	const facts = {
		repository: repository || null,
		expiresOn: unreliable ? null : expiration,
		expirationUnreliable: unreliable,
		rateLimit: response.headers.has( 'x-ratelimit-limit' ) ? numberOf( response.headers.get( 'x-ratelimit-limit' ) ) : null,
		rateRemaining: response.headers.has( 'x-ratelimit-remaining' ) ? numberOf( response.headers.get( 'x-ratelimit-remaining' ) ) : null,
		acceptedPermissions: shortText( response.headers.get( 'x-accepted-github-permissions' ) ) || null, // u 403: co by token potřeboval
		status: response.status,
	};

	if ( response.ok ) {
		return { valid: true, access: repository !== '' ? 'ok' : 'unknown', ...facts };
	}

	/** @type {Object} */
	const error = { code: ERRORS.GITHUB_API, message: shortText( data?.message || `HTTP ${ response.status }` ), status: response.status };

	if ( response.status === 401 ) {
		return { valid: false, access: 'unknown', ...facts, error }; // Bad credentials – vypršel, smazaný nebo chybně zkopírovaný
	}
	if ( response.status === 403 && facts.rateRemaining === 0 ) {
		return { valid: null, access: 'unknown', ...facts, error }; // vyčerpaný limit dotazů – o tokenu nic neříká
	}
	if ( response.status === 403 ) {
		return { valid: true, access: 'denied', ...facts, error }; // token platí, chybí mu oprávnění Administration: Read
	}
	if ( response.status === 404 ) {
		return { valid: true, access: 'no-repository', ...facts, error }; // token platí, ale repozitář nevidí (Repository access)
	}
	return { valid: null, access: 'unknown', ...facts, error };
};

/** @type {Map<String, Object>} [2026-12-02] proměnná, účet a repozitář → { expires, result } – ověření tokenů (CACHE_SECONDS) */
const tokenCheckCache = new Map();

/** @returns {Promise<Object>} výsledek ověření z paměti instance, nebo nový */
const cachedCheck = async function ( /** @type {String} */ key, /** @type {Number} */ time, /** @type {Function} */ callback )
{

	/** @type {Object|undefined} */
	const cached = tokenCheckCache.get( key );

	if ( cached && cached.expires > time ) {
		return cached.result;
	}

	/** @type {Object} */
	const result = await callback();

	tokenCheckCache.set( key, { expires: time + CACHE_SECONDS, result } );
	return result;
};

/**
* Ověří tokeny, které jsou v env (bez DASHBOARD_API_TOKEN – každý se ověřuje sám sebou).
*
* @returns {Promise<Object<String, Object>>} název proměnné → výsledek ověření
*/
export const checkTokens = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time = now() )
{

	/** @type {Object<String, Function>} */
	const checks = {
		DASHBOARD_API_TOKEN: ( /** @type {String} */ token ) => verifyCloudflareToken( token, claims.account ),
		ZONE_SETTINGS_API_TOKEN: ( /** @type {String} */ token ) => verifyCloudflareToken( token, claims.account ),
		EMAIL_SENDING_API_TOKEN: ( /** @type {String} */ token ) => verifyCloudflareToken( token, claims.account ), // [2026-12-08]
		DASHBOARD_GITHUB_TOKEN: ( /** @type {String} */ token ) => checkGithubToken( token, claims.repository ?? '', time ),
	};

	/** @type {Object<String, Object>} */
	const results = {};

	await Promise.all( Object.entries( checks ).map( async ( [ name, check ] ) => {

		/** @type {String} */
		const token = typeof env[ name ] === 'string' ? env[ name ].trim() : '';

		if ( token !== '' ) {
			results[ name ] = await section( () => cachedCheck( [ name, claims.account, claims.repository ?? '' ].join( '\n' ), time, () => check( token ) ) );
		}
	} ) );
	return results;
};

/** @returns {Boolean|null} má token oprávnění pro část odpovědi? (null = nejde říct – část chybí nebo selhala jinak) */
const permissionOf = function ( /** @type {Object|undefined} */ part, /** @type {Function} */ isDenied )
{
	if ( !part || typeof part !== 'object' ) {
		return null;
	}
	if ( !part.error ) {
		return true;
	}
	return isDenied( part.error ) ? false : null;
};

/** @returns {Boolean} chyba REST API Cloudflare kvůli chybějícímu oprávnění tokenu */
const isPermissionError = function ( /** @type {Object} */ error )
{
	return error?.code === ERRORS.CLOUDFLARE_API && ( error.status === 403 || error.cloudflareCode === 10000 || error.cloudflareCode === 9109 );
};

/**
* Kontrola hodnoty proměnné (údaje pro modul nástěnky – ten je porovná s nastavením WordPressu).
*
* @returns {Object|null}
*/
const variableCheck = function ( /** @type {String} */ name, /** @type {*} */ value, /** @type {Object} */ context )
{
	const { claims, settings, database, bucket, cloudflare, tokens, production } = context; // [2026-12-22] + googleKey (jen pro GOOGLE_KEY_SECRET)

	switch ( name ) {
		case R2_BINDING: // [2026-12-08] bucket přijímaných souborů – název porovná modul nástěnky s nastavením WordPressu
			return {
				works: Boolean( bucket ) && !bucket.error, // výpis přes vazbu prošel (readBucket())
				error: bucket?.error && bucket.error.code !== ERRORS.NOT_CONFIGURED ? bucket.error : null,
				configuredBucket: production?.entries?.[ R2_BINDING ]?.type === VARIABLE_KINDS.BINDING ? production.entries[ R2_BINDING ].bucket ?? null : null,
			};
		case 'DB': {

			/** @type {String|null} */
			const configuredId = production?.entries?.DB?.type === VARIABLE_KINDS.BINDING ? production.entries.DB.id : null;

			return {
				works: Boolean( database ) && !database.error, // dotazy přes vazbu prošly (readDatabase())
				configuredId, // ID databáze v nastavení projektu (null = nejde přečíst)
				wordpressId: claims.database || null,
				matches: configuredId && claims.database ? configuredId === claims.database : null,
			};
		}
		case 'WORDPRESS_PUBLIC_KEY':
			return { signature: true }; // bez platného podpisu by funkce neodpověděla
		case 'SSO_PRIVATE_KEY':
			return { state: settings.ssoPrivateKey, message: settings.ssoMessage, publicKey: settings.ssoPublicKey };
		case 'ALLOWED_ORIGINS': {

			/** @type {Function} origin položky jako v API přihlašování (toOrigin() ve functions/api/auth/[[route]].js – cesta se zahodí), null = neplatná */
			const originOf = ( /** @type {String} */ address ) => {
				try {

					/** @type {String} */
					const origin = new URL( address ).origin;

					return origin === 'null' ? null : origin;
				} catch {
					return null;
				}
			};

			return {
				origins: [ ...new Set( settings.allowedOrigins.map( originOf ).filter( Boolean ) ) ], // jak je API chápe
				invalid: settings.allowedOrigins.filter( ( /** @type {String} */ address ) => originOf( address ) === null ), // API je přeskočí
			};
		}
		case 'RP_ID':
			return typeof value === 'string' && value.trim() !== '' ? { valid: RP_ID_PATTERN.test( value.trim() ) } : null;
		case 'DASHBOARD_API_TOKEN':
			return tokens[ name ] ? {
				...tokens[ name ],
				permissions: { // co token umí, podle částí odpovědi, které z API Cloudflare přišly
					pagesRead: permissionOf( cloudflare?.project, isPermissionError ),
					accountAnalyticsRead: permissionOf( cloudflare?.usage, ( /** @type {Object} */ error ) => error.code === ERRORS.GRAPHQL ),
				},
			} : null;
		case 'ZONE_SETTINGS_API_TOKEN':
		case 'EMAIL_SENDING_API_TOKEN': // [2026-12-08]
		case 'DASHBOARD_GITHUB_TOKEN':
			return tokens[ name ] ?? null;
		case GOOGLE_KEY_SECRET: // [2026-12-22] { valid, serviceAccount, projectId } | { valid: false, problem, message } – checkServiceAccountKey()
			return context.googleKey ?? null;
		default:
			return null;
	}
};

/**
* Přehled proměnných a tajných klíčů: známé proměnné (VARIABLES) v jejich pořadí a za nimi ostatní z běžícího nasazení
* i z nastavení projektu podle abecedy. Hodnoty tajných proměnných v odpovědi nejsou (secretFacts()), běžné celé.
*
* @returns {Promise<Object>} { config: { available, error?, preview, wrangler }, items: [{ name, known, kind, use, toml, runtime,
*   configured, sync, check }] }
*/
export const readVariables = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Object} */ context )
{
	const { config = null, tokens = {}, cloudflare = null, settings, database = null, bucket = null } = context; // [2026-12-08] + bucket (readBucket())

	/** @type {Object|null} [2026-12-22] rozbor GOOGLE_SEARCH_CONSOLE_KEY běžícího nasazení (null = chybí, nebo to není text) */
	const googleKey = typeof env?.[ GOOGLE_KEY_SECRET ] === 'string' ? await checkServiceAccountKey( env[ GOOGLE_KEY_SECRET ] ) : null;

	/** @type {Object|null} nastavení produkce (běžící nasazení na <projekt>.pages.dev je produkční) */
	const production = config && !config.error ? config.production : null;

	/** @type {Object|null} */
	const preview = config && !config.error ? config.preview : null;

	/** @type {Set<String>} */
	const known = new Set( VARIABLES.map( ( definition ) => definition.name ) );

	/** @type {String[]} */
	const others = [ ...new Set( [
		...Object.keys( env ?? {} ),
		...Object.keys( production?.entries ?? {} ),
		...Object.keys( preview?.entries ?? {} ),
	] ) ].filter( ( name ) => !known.has( name ) && !PLATFORM_VARIABLE_PATTERN.test( name ) ).sort();

	/** @type {Object[]} */
	const items = [];

	for ( const definition of [ ...VARIABLES, ...others.map( ( name ) => ( { name, kind: null, use: VARIABLE_USES.OTHER, toml: false, preview: true } ) ) ] ) {

		/** @type {*} */
		const value = env?.[ definition.name ];

		/** @type {Object|undefined} */
		const configured = production?.entries?.[ definition.name ];

		/** @type {String} druh: známý, jinak podle nastavení projektu, jinak podle hodnoty (neznámý text = tajný) */
		const kind = definition.kind ?? configured?.type ?? ( value !== undefined && value !== null && typeof value !== 'string' ? VARIABLE_KINDS.BINDING : VARIABLE_KINDS.SECRET );

		/** @type {Object} */
		let runtime = { present: false };

		if ( value !== undefined && value !== null && typeof value !== 'string' ) {
			runtime = { present: true, binding: bindingTypeOf( value ) };
		} else if ( typeof value === 'string' && value.trim() === '' ) {
			runtime = { present: false, empty: true };
		} else if ( typeof value === 'string' && definition.kind === VARIABLE_KINDS.PLAIN ) { // celá hodnota jen u známých běžných proměnných – do neznámé mohl někdo dát token jako Text
			runtime = { present: true, length: value.length, value: value.length > PLAIN_VALUE_LENGTH ? value.slice( 0, PLAIN_VALUE_LENGTH - 1 ) + '…' : value };
		} else if ( typeof value === 'string' ) {
			runtime = { present: true, ...await secretFacts( value, definition.preview !== false ) };
		}

		/** @type {String} */
		let sync = VARIABLE_SYNC.MISSING;

		if ( production === null ) { // nastavení projektu nejde přečíst – jen běžící nasazení
			sync = runtime.present ? VARIABLE_SYNC.DEPLOYED : VARIABLE_SYNC.MISSING;
		} else if ( runtime.present && configured ) {
			sync = kind === VARIABLE_KINDS.PLAIN && !definition.toml && configured.type === VARIABLE_KINDS.PLAIN && configured.value !== null && configured.value !== value
				? VARIABLE_SYNC.CHANGED
				: VARIABLE_SYNC.DEPLOYED;
		} else if ( runtime.present ) {
			sync = definition.toml ? VARIABLE_SYNC.DEPLOYED : VARIABLE_SYNC.REMOVED; // proměnné z wrangler.toml v nastavení projektu být nemusí
		} else if ( configured ) {
			sync = VARIABLE_SYNC.PENDING;
		}

		items.push( {
			name: definition.name,
			known: known.has( definition.name ),
			kind,
			use: definition.use,
			toml: definition.toml === true,
			runtime,
			configured: production === null && preview === null ? null : {
				production: configured?.type ?? null, // jak je uložená: secret | plain | binding (známá tajná uložená jako plain = chyba)
				preview: preview?.entries?.[ definition.name ]?.type ?? null,
				binding: configured?.binding ?? null,
			},
			sync,
			check: variableCheck( definition.name, value, { claims, settings, database, bucket, cloudflare, tokens, production, googleKey } ),
		} );
	}
	return {
		config: config === null
			? { available: false, error: null }
			: config.error
				? { available: false, error: config.error }
				: { available: production !== null, error: null, preview: preview !== null, wrangler: production?.wrangler === true },
		items,
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Odpověď

/** @type {Map<String, Object>} otisk tokenu (účet, projekt, databáze) → { expires, cachedAt, cloudflare, config } */
const reportCache = new Map();

/**
* Celá odpověď pro nástěnku.
*
* @returns {Promise<Object>}
*/
export const buildReport = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time = now() )
{
	const [ settings, database, bucket, uploadQuota ] = await Promise.all( [ readSettings( env ), readDatabase( env, time ), readBucket( env, time ), readUploadQuota( env, time ) ] ); // [2026-12-08] + bucket R2, kvóta

	/** @type {Object} */
	const report = {
		version: 1,
		generatedAt: isoTime( time ),
		target: { account: claims.account, project: claims.project, database: claims.database },
		settings,
		database,
		r2: bucket, // [2026-12-08]
		uploadQuota, // [2026-12-08]
	};

	// [2026-12-02] údaje z API Cloudflare a ověření tokenů souběžně, z obojího pak přehled proměnných
	const [ { cloudflare, config }, tokens ] = await Promise.all( [ readCloudflare( env, claims, time ), checkTokens( env, claims, time ) ] );

	report.cloudflare = cloudflare;
	report.variables = await section( () => readVariables( env, claims, { config, tokens, cloudflare, settings, database, bucket } ) );
	return report;
};

/**
* Údaje z API Cloudflare s DASHBOARD_API_TOKEN (projekt, domény, nasazení, čerpání, chyby) – minutu z paměti instance.
* [2026-12-02] Vyčleněné z buildReport(): vrací i nastavení proměnných projektu (projectConfig()) pro přehled proměnných –
* to do odpovědi nejde (obsahuje hodnoty běžných proměnných k porovnání).
*
* @returns {Promise<Object>} { cloudflare, config } – config: null = nejde přečíst (bez tokenu, účtu, projektu), { error }, nebo projectConfig()
*/
const readCloudflare = async function ( /** @type {Object} */ env, /** @type {Object} */ claims, /** @type {Number} */ time )
{

	/** @type {String} */
	const token = String( env.DASHBOARD_API_TOKEN ?? '' ).trim();

	if ( token === '' ) {
		return { cloudflare: { error: { code: ERRORS.TOKEN_MISSING, message: 'Chybí tajná proměnná DASHBOARD_API_TOKEN (API token jen pro čtení) – bez ní jsou tu jen údaje z databáze.' } }, config: null };
	}
	if ( claims.account === '' ) {
		return { cloudflare: { error: { code: ERRORS.NOT_CONFIGURED, message: 'WordPress nemá vyplněné ID účtu Cloudflare.' } }, config: null };
	}

	/** @type {String} */
	const cacheKey = [ claims.account, claims.project, claims.database ].join( '\n' );

	/** @type {Object|undefined} */
	const cached = reportCache.get( cacheKey );

	if ( cached && cached.expires > time ) {
		return { cloudflare: { ...cached.cloudflare, cachedAt: cached.cachedAt }, config: cached.config };
	}

	/** @type {String} */
	const projectPath = `/accounts/${ claims.account }/pages/projects/${ claims.project }`;

	/** @type {Object} */
	const notConfigured = { error: { code: ERRORS.NOT_CONFIGURED, message: 'WordPress nemá vyplněný název projektu Cloudflare Pages.' } };

	/** @type {Object|null} [2026-12-02] proměnné a vazby z nastavení projektu (ze stejné odpovědi jako projekt) */
	let config = null;

	const [ project, domains, deployments, analytics, r2 ] = await Promise.all( [
		claims.project === '' ? notConfigured : section( async () => {

			/** @type {*} */
			const raw = await cloudflareApi( token, projectPath );

			config = projectConfig( raw );
			return projectSummary( raw );
		} ),
		claims.project === '' ? notConfigured : section( async () => {

			/** @type {*} */
			const list = await cloudflareApi( token, projectPath + '/domains' );

			return { items: Array.isArray( list ) ? list.map( domainSummary ) : [] };
		} ),
		claims.project === '' ? notConfigured : section( async () => {

			/** @type {*} */
			const list = await cloudflareApi( token, `${ projectPath }/deployments?per_page=${ DEPLOYMENTS_LIMIT }` );

			return { items: Array.isArray( list ) ? list.map( deploymentSummary ).filter( Boolean ).slice( 0, DEPLOYMENTS_LIMIT ) : [] };
		} ),
		section( () => readAnalytics( token, claims, time ) ),
		section( () => readR2Analytics( token, claims, time ) ), // [2026-12-08] vlastní dotaz GraphQL
	] );

	/** @type {Object} */
	const cloudflare = {
		project,
		domains,
		deployments,
		usage: analytics.error ? { error: analytics.error } : analytics.usage,
		errors: analytics.error ? { error: analytics.error } : analytics.errors,
		r2, // [2026-12-08]
	};

	if ( project.error ) {
		config = { error: project.error };
	}
	reportCache.set( cacheKey, { expires: time + CACHE_SECONDS, cachedAt: isoTime( time ), cloudflare, config } );
	return { cloudflare, config };
};

/** Vyprázdní paměť instance (testy). */
export const clearCaches = function ()
{
	reportCache.clear();
	datasetSettingsCache.clear();
	tokenCheckCache.clear(); // [2026-12-02]
	bucketCache.clear(); // [2026-12-08]
};

/**
* Společná obsluha tras nástěnky (/api/dashboard, /api/dashboard/traffic, [2026-11-27] /api/dashboard/referrers
* a /api/dashboard/github): předběžný dotaz CORS, jen GET, token WordPressu v hlavičce Authorization. Odpověď sestaví
* build( env, claims, time, url ) – url kvůli parametrům dotazu (?days=).
*
* @returns {Promise<Response>}
*/
export const handleRequest = async function ( /** @type {EventContext} */ context, /** @type {Function} */ build )
{

	/** @type {Request} */
	const request = context.request;

	try {
		if ( request.method === 'OPTIONS' ) { // předběžný dotaz CORS (hlavička Authorization)
			return new Response( null, {
				status: 204,
				headers: {
					...CORS_HEADERS,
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

		/** @type {Object} */
		const claims = await verifyWordpressToken( match[ 1 ], context.env.WORDPRESS_PUBLIC_KEY, new URL( request.url ).origin );

		return json( await build( context.env, claims, now(), new URL( request.url ) ) ); // [2026-11-27] adresa kvůli parametrům (?days= u /api/dashboard/traffic)
	} catch ( error ) {
		if ( error instanceof HttpError ) {
			return json( { error: error.code, message: error.message }, error.status, error.headers );
		}
		console.error( error );
		return json( { error: ERRORS.SERVER_ERROR, message: 'Chyba serveru.' }, 500 );
	}
};

/**
* Pages Function pro /api/dashboard (functions/api/dashboard.js).
*/
export const handleDashboardRequest = function ( /** @type {EventContext} */ context )
{
	return handleRequest( context, buildReport );
};
