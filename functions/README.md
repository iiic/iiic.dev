# API přihlašování přístupovými klíči (Cloudflare Pages Functions + D1)

Přihlašování bez hesla přes přístupové klíče (WebAuthn, passkeys) pro widget „Přihlášení přístupovým klíčem (i na
statickém webu)“ šablony domdocument-template. **Jeden účet všude:** účty a přístupové klíče jsou jen v databázi
Cloudflare D1. Na statickém webu je widget volá z prohlížeče. Do WordPressu se propojený účet přihlásí přes přihlašovací
stránku statického webu a podepsaný token (viz „Přihlášení do WordPressu“ níže).

| Soubor | Co dělá |
|---|---|
| `functions/api/auth/[[route]].js` | API na adrese `/api/auth/*` – registrace, přihlášení, odhlášení, profil, přístupové klíče, token pro WordPress (seznam adres je na začátku souboru) |
| `functions/_lib/webauthn.js` | ověření odpovědí WebAuthn bez knihoven (CBOR, klíče COSE, podpisy EdDSA / ES256 / RS256 přes Web Crypto) |
| `functions/_lib/sso-token.js` | token pro WordPress: JWT s podpisem EdDSA (Ed25519), klíč z tajné proměnné `SSO_PRIVATE_KEY` |
| `migrations/0001_ddt_auth.sql` | schéma databáze D1: `users`, `credentials`, `challenges`, `sessions` |
| `prihlaseni-pristupovym-klicem/index.html` | přihlašovací stránka a stránka účtu – sem WordPress posílá přihlášení (vytváří ji export) |
| `wrangler.toml` | projekt Cloudflare Pages a databáze D1 – **vytváří ho export** z nastavení WordPressu |
| `.site-checks/webauthn.test.mjs`, `sso-token.test.mjs` | testy API (spouští je `check-site.php`, tedy hook před commitem i workflow) |
| `.site-checks/sso-keygen.mjs` | vytvoří klíč pro tokeny WordPressu (soukromý pro Cloudflare, veřejný pro WordPress) |
| `functions/api/dashboard.js`, `functions/_lib/dashboard.js` | [2026-11-27] `GET /api/dashboard` – údaje z Cloudflare pro widget „Cloudflare“ na nástěnce WordPressu (sekce „Údaje pro nástěnku WordPressu“ níže) |
| `.site-checks/dashboard-api.test.mjs` | [2026-11-27] testy `/api/dashboard` (token WordPressu, CORS, odpověď s podvrženým API Cloudflare) |
| `functions/api/dashboard/traffic.js`, `functions/_lib/dashboard-traffic.js` | [2026-11-27] `GET /api/dashboard/traffic` – HTTP provoz zóny vlastní domény pro widget „Cloudflare – provoz zóny“ (sekce „Údaje pro nástěnku WordPressu“ níže) |
| `.site-checks/dashboard-traffic.test.mjs` | [2026-11-27] testy `/api/dashboard/traffic` (zóny podle domén, rozsahy podle tarifu, součty, bezpečnostní události) |
| `functions/api/dashboard/referrers.js`, `functions/_lib/dashboard-referrers.js` | [2026-11-27] `GET /api/dashboard/referrers` – odkazující weby (HTTP požadavky zóny a Web Analytics) pro stránku Analytická data ve WordPressu |
| `functions/api/dashboard/github.js`, `functions/_lib/dashboard-github.js` | [2026-11-27] `GET /api/dashboard/github` – provoz repozitáře na GitHubu (tajná proměnná `DASHBOARD_GITHUB_TOKEN`) pro stránku Analytická data |
| `.site-checks/dashboard-referrers.test.mjs`, `.site-checks/dashboard-github.test.mjs` | [2026-11-27] testy obou tras (podvržené API Cloudflare a GitHubu) |
| `functions/api/dashboard/security.js`, `functions/_lib/dashboard-security.js` | [2026-12-18] `GET /api/dashboard/security` – provoz zóny podle zdroje (IP adresy, zařízení, systémy, prohlížeče, metody, země, verze HTTP), bezpečnostní události s podrobnostmi a zobrazení stránek podle cesty pro stránku Analytická data |
| `.site-checks/dashboard-security.test.mjs` | [2026-12-18] testy `/api/dashboard/security` (pole podle tarifu, součty po dnech, osobní údaje jen v `personal`, opakování dotazu bez nedovolených polí, zobrazení stránek podle cesty, podvržené API Cloudflare) |
| `functions/api/dashboard/search-console.js`, `functions/_lib/dashboard-search-console.js` | [2026-12-19] `GET` a `POST /api/dashboard/search-console` – Google Search Console (vyhledávání po dnech, žebříčky, vlastnosti, sitemapy, kontrola adresy) pro WordPress (tajná proměnná `GOOGLE_SEARCH_CONSOLE_KEY`, sekce „Google Search Console“ níže) |
| `functions/_lib/google-service-account.js` | [2026-12-22] klíč servisního účtu Google z `GOOGLE_SEARCH_CONSOLE_KEY`: rozbor s přesným popisem chyby (čemu vložená hodnota odpovídá, bez kousku hodnoty) a načtení soukromého klíče – pro `/api/dashboard/search-console` i přehled proměnných v `/api/dashboard` |
| `functions/api/dashboard/pagespeed.js`, `functions/_lib/dashboard-pagespeed.js` | [2026-12-22] `GET` a `POST /api/dashboard/pagespeed` – rychlost webu pro WordPress: Core Web Vitals návštěvníků z Chrome UX Report (celý web po týdnech, měřené stránky) a měření PageSpeed Insights jedné stránky (tajná proměnná `GOOGLE_API_KEY`, sekce „Rychlost webu (PageSpeed Insights a CrUX)“ níže) |
| `.site-checks/dashboard-search-console.test.mjs` | [2026-12-19] testy `/api/dashboard/search-console` (klíč servisního účtu, podpis RS256, dny podle tichomořského času, chyby, paměť instance, akce jen s tokenem pro akci; podvržené API Googlu; [2026-12-22] rozbor chybně vloženého klíče) |
| `functions/api/zone-settings.js`, `functions/_lib/zone-settings.js` | [2026-11-27] `GET` a `POST /api/zone-settings` – stav a změny voleb zóny Cloudflare pro nástroj „Nastavení Cloudflare“ ve WordPressu (sekce „Nastavení zóny z WordPressu“ níže) |
| `.site-checks/zone-settings.test.mjs` | [2026-11-27] testy `/api/zone-settings` (token, povolené volby, zóna projektu, pravidla WAF, bot management, podvržené API Cloudflare; [2026-12-08] bezpečnostní hlavičky) |
| `functions/api/users.js`, `functions/_lib/users.js` | [2026-12-02] `GET /api/users` – účty z D1 s přístupovými klíči pro stránku Uživatelé → Uživatelé z Cloudflare D1 ve WordPressu (sekce „Účty z D1 ve WordPressu“ níže) |
| `.site-checks/users-api.test.mjs` | [2026-12-02] testy `/api/users` (token jen pro tuto trasu, CORS, chyby databáze, výpis nad skutečným schématem z `migrations/` v `node:sqlite`, žádné veřejné klíče ani otisky v odpovědi) |
| `functions/_middleware.js`, `functions/_lib/csp-nonce.js` | [2026-12-04] Content-Security-Policy s nonce pro stránky webu (sekce „Content-Security-Policy s nonce“ níže). `_middleware.js` **vytváří export** jen se zapnutou volbou |
| `.github/cloudflare-routes.json` | [2026-12-04] kdy se spouští Pages Functions (stránky a API, ne obrázky, styly a skripty) – **vytváří ho export** se zapnutou volbou, workflow ho při nasazení zkopíruje do kořene webu jako `_routes.json` |
| `.site-checks/csp-nonce.test.mjs` | [2026-12-04] testy middlewaru (nonce u prvků, politika, hlavičky, mezipaměť, co projde beze změny) |
| `functions/api/upload.js`, `functions/_lib/upload.js` | [2026-12-04] `GET` a `POST /api/upload` – soubory přetažené na stránku do bucketu R2 (sekce „Přijímání souborů do R2“ níže) |
| `functions/_lib/session.js` | [2026-12-04] relace přihlášení (cookie a dotaz do D1) – sdílí ji API přihlašování a přijímání souborů |
| `.site-checks/file-upload.test.mjs` | [2026-12-04] testy `/api/upload` (vypnuté přijímání, Origin, velikost, „jen přihlášení“ nad schématem z `migrations/`, uložení do R2, čištění názvu) |
| `functions/_lib/upload-quota.js`, `migrations/0002_ddt_upload_quota.sql` | [2026-12-08] kvóta přijímání souborů – uložená data v bucketu, přijatá data a operace R2 třídy A za měsíc, počítadla v D1 (sekce „Přijímání souborů do R2“, část „Kvóta“ níže) |
| `.site-checks/upload-quota.test.mjs`, `.site-checks/d1-memory.mjs` | [2026-12-08] testy kvóty (limity, přepočet bucketu, souběžná nahrávání, nový měsíc, nedostupná D1) a sdílená D1 pro testy – SQLite v paměti (`node:sqlite`) se schématem ze všech `migrations/*.sql` |
| `functions/R2/[[path]].js`, `functions/_lib/upload-links.js`, `functions/api/dashboard/uploads.js`, `functions/_lib/upload-links-admin.js`, `migrations/0019_ddt_upload_links.sql` | [2026-12-31] tajné odkazy na přijaté soubory: `/R2/<token>/<název souboru>` vydá soubor z R2 každému, kdo adresu zná, `/api/dashboard/uploads` je seznam souborů a správa odkazů pro WordPress (sekce „Odkazy na přijaté soubory“ níže) |
| `.site-checks/upload-links.test.mjs` | [2026-12-31] testy odkazů (tajná adresa, typy a hlavičky, části souboru, 304, zrušení a výměna, vypnutí, stránkování, token pro WordPress, tajné adresy mimo statistiky a hlášení) |
| `functions/api/activitypub/inbox.js`, `followers.js`, `deliver.js`, `functions/_lib/activitypub.js`, `activitypub-inbox.js`, `activitypub-delivery.js`, `http-signature.js` | [2026-12-10] fediverzum (ActivityPub): schránka účtu webu, počet sledujících, rozesílání článků sledujícím a podpisy HTTP (sekce „Fediverzum (ActivityPub)“ níže) |
| `migrations/0004_ddt_activitypub.sql` | [2026-12-10] sledující, klíče cizích účtů, stav rozeslaných článků, fronta doručování a reakce z fediverza (odpovědi, oblíbení, sdílení) |
| `.site-checks/activitypub.test.mjs` | [2026-12-10] testy fediverza (podpisy i proti `node:crypto`, schránka, rozesílání nad schématem z `migrations/`, skript workflow, API pro WordPress) |
| `functions/api/activitypub-comments.js`, `functions/api/dashboard/activitypub.js`, `functions/_lib/activitypub-admin.js` | [2026-12-10] odpovědi z fediverza pro komentáře WordPressu a počty pro widget „Fediverzum“ na nástěnce (sekce „Fediverzum (ActivityPub)“, část „Pro WordPress: komentáře a nástěnka“ níže) |
| `functions/api/v1/[[route]].js`, `functions/api/v2/[[route]].js`, `functions/oauth/[[route]].js`, `functions/api/activitypub/notes/[id].js`, `following.js`, `functions/_lib/mastodon*.js`, `migrations/0011_ddt_mastodon_api.sql` | [2026-12-16] účet webu ve fediverzu v aplikacích pro Mastodon (sekce „Přihlášení z aplikací pro Mastodon“ níže) |
| `functions/api/activitypub/media/[file].js`, `featured.js`, `functions/_lib/mastodon-media.js`, `mastodon-notify.js`, `mastodon-polls.js`, `mastodon-schedule.js`, `mastodon-relations.js`, `mastodon-collections.js`, `migrations/0012_ddt_mastodon_more.sql` | [2026-12-17] k témuž: přílohy v R2, push, ankety, plánování, blokování a ztlumení, seznamy, filtry a konverzace |
| `functions/api/activitypub/quotes/[id].js`, `functions/fediverzum/[[path]].js`, `functions/_lib/mastodon-quotes.js`, `mastodon-move.js`, `mastodon-profile.js`, `migrations/0013_ddt_mastodon_quotes.sql` | [2026-12-17] k témuž: citace příspěvků a souhlas s nimi, přestěhované účty, veřejný přehled příspěvků `/fediverzum/` |
| `.site-checks/mastodon-quotes.test.mjs` | [2026-12-17] jejich testy |
| `.site-checks/mastodon-more.test.mjs`, `.site-checks/mastodon-fixture.mjs` | [2026-12-17] jejich testy a společné zázemí obou testů (web, vzdálené účty, podvržená síť a služba push, bucket R2 v paměti, hlídání limitů) |
| `.site-checks/mastodon-api.test.mjs` | [2026-12-16] testy přihlášení z aplikací pro Mastodon (OAuth, sledování, domovská osa, příspěvky, oznámení, úklid nad schématem z `migrations/`, limity D1 a podrequestů) |
| `.site-checks/activitypub-keygen.mjs` | [2026-12-10] klíče RSA účtu webu (veřejný pro WordPress, soukromý pro Cloudflare) a token rozesílání |
| `.site-checks/activitypub-deliver.mjs`, `.github/workflows/activitypub-delivery.yml` | [2026-12-10] rozesílání po nasazení a každé 2 hodiny – **export je dává jen se zapnutým fediverzem** |
| `migrations/0007_ddt_micropub_updates.sql` | [2026-12-15] Micropub fáze 2: příspěvky pro `q=source` a úpravy (`micropub_sources`), fronta úprav, smazání a obnovení pro WordPress (`micropub_actions`), revize stavu (sekce „Publikování z aplikací“ níže) |
| `functions/api/webmention-send.js`, `functions/_lib/webmention-send.js`, `migrations/0008_ddt_webmention_send.sql` | [2026-12-15] odesílání zmínek (Webmention) z článků statického webu – stav článků, fronta, výsledky (sekce „Odesílání zmínek (Webmention)“ níže) |
| `.site-checks/webmention-send.test.mjs` | [2026-12-15] testy odesílání zmínek (hledání adresy pro zmínky, synchronizace seznamu nad schématem z `migrations/`, fronta, skript workflow) |
| `.site-checks/webmention-send.mjs`, `.github/workflows/webmention-sending.yml` | [2026-12-15] odesílání po nasazení a každých 6 hodin – **export je dává jen se zapnutým odesíláním zmínek** |
| `functions/api/internet-archive.js`, `functions/api/dashboard/internet-archive.js`, `functions/_lib/internet-archive.js`, `migrations/0014_ddt_internet_archive.sql` | [2026-12-23] archivace nových a upravených stránek do Internet Archive po nasazení a kontrola odkazů na jiné weby s kopiemi z Wayback Machine pro WordPress (tajné proměnné `INTERNET_ARCHIVE_ACCESS_KEY` a `INTERNET_ARCHIVE_SECRET_KEY`, sekce „Internet Archive“ níže) |
| `.site-checks/internet-archive.test.mjs` | [2026-12-23] testy archivace a kontroly odkazů (klíče, seznam, fronta v D1 nad schématem z `migrations/`, tempo, chyby účtu, skript workflow, Availability API, token s otiskem těla; podvržený archiv a weby) |
| `functions/api/safe-browsing.js`, `functions/api/dashboard/safe-browsing.js`, `functions/_lib/safe-browsing.js` | [2026-12-23] Google Safe Browsing (API v5, do Googlu jen začátky otisků adres): vlastní web ze sitemapy po částech pro `.site-checks/tls-check.mjs` a adresy od WordPressu (odkazy v článcích a komentářích, článek po uložení) s tokenem (tajná proměnná `GOOGLE_API_KEY`, sekce „Google Safe Browsing“ níže) |
| `.site-checks/safe-browsing.test.mjs` | [2026-12-23] testy Safe Browsing (normalizace adres podle příkladů Googlu, výrazy a otisky, dotazy a jejich mezipaměť, `CANARY` / `FRAME_ONLY`, chyby klíče, token s otiskem těla, sitemapa a části s Cache API; podvržený Google) |
| `functions/api/browser-reports.js`, `functions/api/dashboard/browser-reports.js`, `functions/_lib/browser-reports.js`, `migrations/0015_ddt_browser_reports.sql` | [2026-12-23] hlášení prohlížečů návštěvníků (Reporting API, `report-uri` Content-Security-Policy, Network Error Logging) – příjem do D1 jen jako souhrnné počty za den bez IP adres a přehled pro WordPress (proměnná `BROWSER_REPORTS_ORIGIN`, sekce „Hlášení prohlížečů (Reporting API)“ níže) |
| `.site-checks/browser-reports.test.mjs` | [2026-12-23] testy hlášení prohlížečů (oba tvary hlášení, co se neuloží, stavové kódy, sčítání nad schématem z `migrations/`, denní limity a úklid, token pro WordPress) |
| `functions/api/dashboard/bing-webmaster.js`, `functions/_lib/bing-webmaster.js` | [2026-12-23] `GET` a `POST /api/dashboard/bing-webmaster` – Bing Webmaster Tools (prokliky a zobrazení po dnech, procházení a index, dotazy a stránky, sitemapy, chyby procházení; přidání a ověření webu, sitemapy, stav adresy) pro WordPress (tajná proměnná `BING_WEBMASTER_API_KEY`, sekce „Bing Webmaster Tools“ níže) |
| `.site-checks/bing-webmaster.test.mjs` | [2026-12-23] testy `/api/dashboard/bing-webmaster` (rozbor API klíče bez kousku hodnoty, web z tokenu, data `/Date(…)/`, dny, procházení, žebříčky po týdnech, chyby procházení, chyby API Bingu, web mimo účet a neověřený, akce jen s tokenem pro akci; podvržené API Bingu) |
| `functions/api/orders.js`, `functions/api/dashboard/orders.js`, `functions/_lib/orders.js`, `orders-admin.js`, `shop-email.js`, `migrations/0017_ddt_orders.sql` | [2026-12-23] objednávky e-shopu: objednání, stránka objednávky a odstoupení od smlouvy pro zákazníka, přehled a změny pro WordPress, e-maily přes Cloudflare, Resend nebo Brevo (sekce „Objednávky e-shopu“ níže) |
| `.site-checks/orders.test.mjs` | [2026-12-23] testy objednávek (ceny z katalogu, DPH, doprava a platby, opakované odeslání, číslování, limity, stav, odstoupení, e-maily, token pro WordPress, mazání osobních údajů) |
| `.site-checks/internet-archive-save.mjs`, `.github/workflows/internet-archive.yml` | [2026-12-23] archivace po nasazení a jednou denně – **export je dává jen se zapnutou archivací** |
| `migrations/0009_ddt_indieauth_apps.sql` | [2026-12-16] přehled povolených aplikací: název aplikace u kódů a tokenů, čas povolení (sekce „Publikování z aplikací“, část „Povolené aplikace“ níže) |
| `functions/api/websub/[id].js`, `queue.js`, `renew.js`, `functions/_lib/websub.js`, `migrations/0010_ddt_websub.sql` | [2026-12-16] novinky zpřátelených webů od hubů WebSub – adresy pro huby, fronta pro WordPress, obnovení odběrů (sekce „Novinky zpřátelených webů (WebSub)“ níže) |
| `.site-checks/websub.test.mjs` | [2026-12-16] testy příjmu novinek (odběr, ověření, podpis, limity, vyzvednutí, obnovení a odhlášení nad schématem z `migrations/`) |
| `.site-checks/websub-renew.mjs`, `.github/workflows/websub-renewal.yml` | [2026-12-16] obnovení odběrů dvakrát denně – **export je dává jen se zapnutým příjmem novinek** |

Složky `functions/` a `migrations/` i soubory `.gitignore` a `wrangler.toml` pochází ze šablony
(`static-export/repository/`, `wrangler.toml` z nastavení), každý export je přepíše – měnit je ve WordPressu.

## Jednorázové nastavení

Potřeba je účet na Cloudflare (stačí bezplatný tarif) a Node.js 22.19+. Příkazy v kořeni tohoto repozitáře:

1. Přihlášení nástroje wrangler k účtu: `npx wrangler@4.177.0 login` (otevře prohlížeč).
2. Databáze: `npx wrangler@4.177.0 d1 create ddt-auth` – vypíše `database_id` (UUID).
3. Projekt Pages: `npx wrangler@4.177.0 pages project create <název> --production-branch main` (název = malá
   písmena, číslice a pomlčky; web pak běží i na `https://<název>.pages.dev`). Produkční větev musí být výchozí větev
   tohoto repozitáře.
   [2026-12-04] Projekt založený v dashboardu přes **Connect to Git** (`wrangler pages project list` ukáže „Git Provider:
   Yes“) nasazuje Cloudflare při každém pushi sám, vedle workflow: i když kontroly neprojdou, bez `_routes.json`
   (Pages Functions pak běží u každého požadavku) a se soubory nástrojů na webu (`wrangler.toml`, `.github/`,
   `.site-checks/`). V projektu Pages → Settings → Build → Branch control vypněte automatické nasazení produkční větve
   a náhledy nastavte na None – nasazovat bude jen workflow po kontrolách.
4. Ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce „Statický export – hosting“:
   **Hosting statického webu** = jedna z možností „GitHub + Cloudflare“ ([2026-11-25]; s „Jen GitHub“ export složky
   `functions/` a `migrations/` do repozitáře vůbec nedá), **Cloudflare Pages: název projektu** a **Cloudflare D1: ID
   databáze**, uložit a spustit export („Vygenerovat statické soubory“). Export vytvoří `wrangler.toml`
   a `.github/hosting.env` a workflow začne nasazovat na Cloudflare.
5. Na GitHubu v tomto repozitáři: Settings → Secrets and variables → Actions → **Secrets**:
   - `CLOUDFLARE_ACCOUNT_ID` – ID účtu (dash.cloudflare.com, pravý panel přehledu účtu, nebo `npx wrangler whoami`),
   - `CLOUDFLARE_API_TOKEN` – token z My Profile → API Tokens → Create Token → Custom token s oprávněními
     **Account → Cloudflare Pages → Edit** a **Account → D1 → Edit** ([2026-12-04] s přijímáním souborů do R2 navíc
     **Account → Workers R2 Storage → Edit** – workflow založí bucket, sekce „Přijímání souborů do R2“).
6. Vlastní doména: v projektu Pages → Custom domains přidat doménu webu (DNS záznam vytvoří Cloudflare, je-li doména
   u něj, jinak CNAME na `<název>.pages.dev`).
7. Když web poběží celý na Cloudflare Pages (hosting „web i API na Cloudflare Pages“), workflow na GitHub Pages
   nenasazuje ([2026-11-25] dříve to vypínala proměnná repozitáře `DDT_GITHUB_PAGES`, už se nečte). V Settings → Pages
   repozitáře GitHub Pages zrušit, jinak tam zůstane poslední zveřejněná verze.
8. Přihlášení do WordPressu – viz další sekce.

Workflow (`.github/workflows/site-checks.yml`) po úspěšných kontrolách na výchozí větvi spustí migrace databáze
(`wrangler d1 migrations apply DB --remote`, hotové přeskočí) a nasadí web: soubory z commitu bez nástrojů repozitáře
a funkce ze složky `functions/`. Bez tajných hodnot nebo bez ID databáze skončí úloha chybou s popisem.

**API jinde než web:** web může zůstat na GitHub Pages a API běžet jen na Cloudflare, např. na `auth.example.cz` (vlastní
doména projektu Pages, stejná doména jako web – jinak prohlížeč cookie relace nepošle). Pak ve WordPressu zvolit hosting
„GitHub + Cloudflare – web na GitHub Pages, API na Cloudflare Pages“ ([2026-11-25]; workflow pak nasazuje na obojí),
vyplnit „Přihlášení přístupovým klíčem: adresa API“ (`https://auth.example.cz/api/auth/` – s tímto hostingem povinně
celou adresou) a v projektu Pages nastavit proměnné `RP_ID=example.cz` a `ALLOWED_ORIGINS=https://example.cz` (viz níže).

## Přihlášení do WordPressu (jeden účet všude)

Přístupové klíče patří doméně statického webu. WordPress (např. na `http://localhost`) je sám ověřit nemůže, proto se
přihlašuje přes statický web:

1. Ve WordPressu tlačítko **Přihlásit se přístupovým klíčem** (přihlašovací stránka, widget, profil) přesměruje na
   `<statický web>/prihlaseni-pristupovym-klicem/?return=…&state=…`.
2. Tam se uživatel přihlásí přístupovým klíčem (nebo pokračuje, když už přihlášený je). Stránka si vyžádá token
   (`POST /api/auth/sso/token`) a vrátí se s ním do WordPressu.
3. WordPress ověří podpis tokenu veřejným klíčem (bez spojení s API), příjemce, platnost (2 minuty) a jednorázový
   `state` z cookie a přihlásí účet WordPressu propojený s tímto účtem z D1.

Účet WordPressu se s účtem z D1 propojí v profilu WordPressu (tlačítko **Propojit s účtem z …**), nebo ho spáruje
správce na stránce **Uživatelé → Uživatelé z Cloudflare D1** ([2026-12-02], sekce „Účty z D1 ve WordPressu“). Nepropojený účet
z D1 dostane ve WordPressu nový účet s výchozí rolí jen se zapnutou registrací (Nastavení → Obecné → Kdokoli se může
zaregistrovat), jinak hlášku. Hesla WordPressu fungují dál.

Nastavení (jednou):

1. Klíč: `node .site-checks/sso-keygen.mjs` – vypíše soukromý a veřejný klíč.
2. Soukromý klíč na Cloudflare: `npx wrangler@4.177.0 pages secret put SSO_PRIVATE_KEY --project-name <název>` a vložit
   vypsaný řádek `{"kty":"OKP",…,"d":…}`. Nikam jinam ho neukládat.
3. Adresu WordPressu povolit v proměnné `ALLOWED_ORIGINS` projektu Pages (Settings → Variables and Secrets), např.
   `http://localhost` – jen z těchto adres smí API vydat token.
4. Ve WordPressu (Nastavení → Samostatné části a volby šablony):
   - **Přihlášení přístupovým klíčem: veřejný klíč API (JWK)** – vypsaný veřejný klíč, nebo obsah adresy
     `<statický web>/api/auth/sso/public-key`,
   - **Přihlášení přístupovým klíčem: web pro přihlášení do WordPressu** – prázdné = Adresa statického webu.
5. Ve WordPressu v profilu **Propojit s účtem z …**.

## Lokální vývoj

```sh
npx wrangler@4.177.0 d1 migrations apply DB --local      # lokální databáze ve složce .wrangler/ (git ji ignoruje)
npx wrangler@4.177.0 pages dev .                          # web s API na http://localhost:8788/
```

Soubor `.dev.vars` v kořeni repozitáře (git ho ignoruje) s proměnnými pro `pages dev`:

```
SSO_PRIVATE_KEY='{"kty":"OKP","crv":"Ed25519","d":"…","x":"…"}'
ALLOWED_ORIGINS=http://localhost
```

Přístupové klíče fungují na `http://localhost:8788/`, ne na `http://127.0.0.1:8788/` (IP adresa nemůže být RP ID).
Pro přihlášení do lokálního WordPressu (`http://localhost/wordpress/`) vyplnit ve WordPressu „web pro přihlášení
do WordPressu“ = `http://localhost:8788/` a veřejný klíč z `.dev.vars` (výstup `sso-keygen.mjs`).

Databáze: `npx wrangler@4.177.0 d1 execute DB --local --command "SELECT id, display_name FROM users"` (s `--remote`
na Cloudflare).

## Nastavení API (proměnné prostředí)

V projektu Pages (Settings → Variables and Secrets), v sekci `[vars]` souboru `wrangler.toml` (tu vytváří export, ruční
změny přepíše) nebo lokálně v `.dev.vars`:

| Proměnná | Výchozí | Význam |
|---|---|---|
| `RP_ID` | doména, na které API běží | doména, ke které patří přístupové klíče (musí být doménou stránky nebo její nadřazenou doménou). Změna = staré klíče přestanou fungovat |
| `RP_NAME` | `RP_ID` | název webu v dialogu přístupových klíčů (export ho vyplní názvem webu z WordPressu) |
| `ALLOWED_ORIGINS` | – | další adresy (origin, oddělené čárkou), které smí API volat s cookie relace a do kterých smí API vydat token pro přihlášení (web WordPressu). Adresa, na které API běží, je povolená vždy |
| `SSO_PRIVATE_KEY` | – | **tajná** proměnná: soukromý klíč Ed25519 (JWK) pro tokeny WordPressu. Bez něj přihlášení do WordPressu nejde, zbytek API funguje |
| `DASHBOARD_API_TOKEN` | – | [2026-11-27] **tajná** proměnná: API token Cloudflare jen pro čtení pro `/api/dashboard` a `/api/dashboard/traffic` (sekce níže). Bez něj vrací `/api/dashboard` jen nastavení a databázi, `/api/dashboard/traffic` jen chybu |
| `WORDPRESS_PUBLIC_KEY` | – | [2026-11-27] veřejný klíč Ed25519 WordPressu (base64url), kterým `/api/dashboard` (a [2026-12-02] `/api/users`) ověřuje tokeny. **Zapisuje ho export** do `[vars]` ve `wrangler.toml` |
| `ZONE_SETTINGS_API_TOKEN` | – | [2026-11-27] **tajná** proměnná: API token Cloudflare **s právem zápisu** pro `/api/zone-settings` (sekce „Nastavení zóny z WordPressu“). Bez něj nástroj ve WordPressu nic neukáže ani nezmění |
| `GOOGLE_SEARCH_CONSOLE_KEY` | – | [2026-12-19] **tajná** proměnná: klíč servisního účtu Google (celý soubor JSON z Google Cloud, nebo jeho base64) pro `/api/dashboard/search-console` (sekce „Google Search Console“). Bez něj nástroj a část Vyhledávání Google ve WordPressu ukážou jen postup |
| `GOOGLE_API_KEY` | – | [2026-12-22] **tajná** proměnná: API key Googlu omezený na PageSpeed Insights API a Chrome UX Report API (bez omezení na weby a IP adresy) pro `/api/dashboard/pagespeed` (sekce „Rychlost webu (PageSpeed Insights a CrUX)“). Bez něj Core Web Vitals návštěvníků nejdou a PageSpeed Insights měří jen se sdíleným limitem Googlu. [2026-12-23] Týž klíč používá `/api/safe-browsing` a `/api/dashboard/safe-browsing` – v projektu zapnout i Safe Browsing API a přidat ho do omezení klíče (sekce „Google Safe Browsing“) |
| `INTERNET_ARCHIVE_ACCESS_KEY` | – | [2026-12-23] **tajná** proměnná: „Your S3 access key“ účtu archive.org (https://archive.org/account/s3.php) pro archivaci po nasazení `/api/internet-archive` (sekce „Internet Archive“). Bez něj archivace nejde, kontrola odkazů ano |
| `INTERNET_ARCHIVE_SECRET_KEY` | – | [2026-12-23] **tajná** proměnná: „Your S3 secret key“ téhož účtu archive.org. Do každé proměnné patří jen jeden klíč, ne dvojice „access:secret“ |
| `CSP_NONCE` | – | [2026-12-04] `report-only` (hlavička `Content-Security-Policy-Report-Only`) nebo `enforce` (`Content-Security-Policy`); jiná hodnota = middleware nic nedělá. **Zapisuje ho export** z volby „Content-Security-Policy s nonce“ (sekce níže) |
| `CSP_SCRIPT_ATTRIBUTE_HASHES` | – | [2026-12-04] hashe (`sha256-…`, oddělené mezerou, nejvýš 100) obsahu atributů `on…="…"` ze stránek webu pro `'unsafe-hashes'`. **Zapisuje ho export** – spočítá je ze všech stránek |
| `CSP_NONCE_SKIP` | – | [2027-01-01] adresy stránek oddělené mezerou, které middleware pošle beze změny, bez nonce (`/slip39/`). Politiku mají v `_headers`. **Zapisuje ho export** podle Nástroje → WAICT (sekce níže) |
| `UPLOAD_ACCESS` | – | [2026-12-04] kdo smí přetažením na stránku posílat soubory do R2: `signed-in` (jen přihlášení přístupovým klíčem) nebo `anyone`; jiná hodnota = přijímání vypnuté. **Zapisuje ho export** (sekce „Přijímání souborů do R2“) |
| `UPLOAD_MAX_BYTES` | 100000000 | [2026-12-04] největší přijatý soubor v bajtech, nejvýš 100 000 000 (limit těla požadavku Cloudflare). **Zapisuje ho export** |
| `UPLOADS` | – | [2026-12-04] vazba na bucket R2 (`[[r2_buckets]]` ve `wrangler.toml`) pro přijaté soubory. **Zapisuje ji export** |
| `UPLOAD_QUOTA_STORAGE_BYTES` | 10000000000 | [2026-12-08] kvóta: nejvýš tolik bajtů smí být v bucketu `UPLOADS` (bezplatný objem R2 = 10 GB); `0` = bez limitu, chybějící nebo neplatná hodnota = výchozí. **Zapisuje ji export** (sekce „Přijímání souborů do R2“, část „Kvóta“) |
| `UPLOAD_QUOTA_MONTHLY_BYTES` | 0 | [2026-12-08] kvóta: nejvýš tolik bajtů přijme API za kalendářní měsíc (UTC); `0` = bez limitu (R2 přenos neúčtuje). **Zapisuje ji export** |
| `UPLOAD_QUOTA_MONTHLY_OPERATIONS` | 1000000 | [2026-12-08] kvóta: nejvýš tolik operací R2 třídy A (zápisy souborů, stránky výpisu bucketu) za kalendářní měsíc (bezplatný objem R2); `0` = bez limitu. **Zapisuje ji export** |
| `UPLOAD_LINKS_ORIGIN` | – | [2026-12-31] hlavní adresa webu (`https://<doména>`), na které přijaté soubory dostávají tajné odkazy `/R2/…`; bez ní nové odkazy nevznikají a dřívější odpoví 404. **Zapisuje ji export** se zapnutou volbou „Veřejné odkazy na přijaté soubory“ (sekce „Odkazy na přijaté soubory“) |
| `CANONICAL_ORIGINS` | – | [2026-12-04] hlavní adresy (origin, oddělené mezerou nebo čárkou), na kterých API přijme soubory (`/api/upload`) a zápisy přihlašování (`/api/auth/*`). Jinde (`*.pages.dev`, adresy nasazení – tam neplatí pravidla zóny) odpoví 403 `wrong-host`, `localhost` projde. Prázdná = bez pojistky. **Zapisuje ji export** (adresa webu s hostingem „GitHub + Cloudflare“ a adresa API vyplněná celou adresou, nikdy `*.pages.dev`; `functions/_lib/canonical-origin.js`) |
| `ACTIVITYPUB_ACTOR` | – | [2026-12-10] adresa profilu účtu webu ve fediverzu (`https://<doména>/activitypub/actor.json`, zároveň ID účtu); bez ní Functions fediverza odpoví 404. **Zapisuje ji export** se zapnutou volbou „Účet webu ve fediverzu“ (sekce „Fediverzum (ActivityPub)“) |
| `ACTIVITYPUB_PRIVATE_KEY` | – | [2026-12-10] **tajná** proměnná: soukromý klíč RSA (PKCS#8 PEM, i na jednom řádku s `\n`) k veřejnému klíči v profilu – podpisy HTTP. Vytvoří ho `.site-checks/activitypub-keygen.mjs` |
| `ACTIVITYPUB_DELIVERY_TOKEN` | – | [2026-12-10] **tajná** proměnná: token, kterým workflow volá `/api/activitypub/deliver`; stejná hodnota je v tajemstvích repozitáře na GitHubu |
| `MASTODON_API_USERS` | – | [2026-12-16] ID účtů přístupových klíčů (D1 `users.id`, oddělená mezerou), které se smí přihlásit z aplikací pro Mastodon; bez ní trasy `/api/v1/*`, `/api/v2/*` a `/oauth/*` odpoví 404. **Zapisuje ji export** se zapnutou volbou „Fediverzum: přihlášení z aplikací pro Mastodon“ (sekce „Přihlášení z aplikací pro Mastodon“) |
| `WEBSUB_ORIGIN` | – | [2026-12-16] hlavní adresa webu (`https://<doména>`), na kterou huby WebSub doručují novinky zpřátelených webů; bez ní trasy `/api/websub/*` odpoví 404. **Zapisuje ji export** se zapnutou volbou „Přijímat novinky zpřátelených webů (WebSub)“ (sekce „Novinky zpřátelených webů (WebSub)“) |
| `BROWSER_REPORTS_ORIGIN` | – | [2026-12-23] hlavní adresa webu (`https://<doména>`), ze které funkce přijímá hlášení prohlížečů (jen stránky s tímto originem); bez ní `/api/browser-reports` odpoví 404 a Content-Security-Policy nemá `report-uri` ani `report-to`. **Zapisuje ji export** se zapnutou volbou „Přijímat hlášení“ v nástroji Hlášení prohlížečů (sekce „Hlášení prohlížečů (Reporting API)“) |
| `BING_WEBMASTER_API_KEY` | – | [2026-12-23] **tajná** proměnná: API klíč Bing Webmaster Tools (Settings → API Access → API Key; jeden na uživatele, platí pro všechny jeho weby) pro `/api/dashboard/bing-webmaster` (sekce „Bing Webmaster Tools“). Bez něj nástroj a část Vyhledávání Bing ve WordPressu ukážou jen postup |
| `SHOP_EMAIL_API_KEY` | – | [2026-12-23] **tajná** proměnná: API klíč služby Resend nebo Brevo pro e-maily o objednávkách (sekce „Objednávky e-shopu“). S Cloudflare Email Sending se místo ní použije `EMAIL_SENDING_API_TOKEN`. Bez klíče objednávky fungují, e-maily neodejdou |
| `SHIPMALL_LOGIN`, `SHIPMALL_PASSWORD` | – | [2026-12-24] **tajné** proměnné: přihlášení k API skladové služby Shipmall (sekce „Expedice objednávek“). Bez nich objednávky čekají ve frontě a web prodává dál |

## Údaje pro nástěnku WordPressu – [2026-11-27]

`GET /api/dashboard` (`functions/api/dashboard.js`, logika `functions/_lib/dashboard.js`) dává widgetu **Cloudflare** na
nástěnce WordPressu souhrn: nastavení na Cloudflare (bez tajných hodnot), databázi D1 přes vazbu `DB` (velikost, počty
účtů, klíčů a relací, poslední migrace), projekt Pages s posledními nasazeními a jejich commity, čerpání limitů
bezplatného tarifu od půlnoci UTC (požadavky Pages Functions a Workers, řádky D1, úložiště) a chyby za posledních 7 dní
(Pages Functions podle stavu, D1 podle textu chyby – počet a poslední výskyt).

- API Cloudflare (`api.cloudflare.com`) z prohlížeče volat nejde (nemá CORS) a WordPress během požadavku nic nestahuje.
  API token proto zná jen tato funkce a prohlížeč administrátora jí posílá token podepsaný WordPressem (JWT EdDSA,
  platnost 5 minut, `aud` = adresa funkce, `scope` = `ddt-dashboard`, v údajích účet, projekt a databáze z nastavení
  WordPressu). Soukromý klíč WordPress odvozuje ze salt ve `wp-config.php`, veřejný zapisuje export do `wrangler.toml`.
- Odpověď má `Access-Control-Allow-Origin: *` – bez cookies, bez platného tokenu vrátí jen chybu.
- Část, která selže (chybí oprávnění, projekt neexistuje, datová sada není na tarifu), má místo dat
  `{ error: { code, message } }`, ostatní části se vrátí. Údaje z API Cloudflare si instance funkce pamatuje 1 minutu.
- Rozsah dotazů GraphQL Analytics API bere funkce z uzlu `settings` (co tarif účtu dovolí).
- [2026-12-02] Část `variables` – přehled proměnných a tajných klíčů (`readVariables()`): pro každou proměnnou
  z katalogu `VARIABLES` (a každou další, kterou projekt má) jestli ji vidí běžící nasazení (`env`) a jak je uložená
  v nastavení projektu (`deployment_configs.production/preview` z API projektu Pages – typ, u vazeb ID; hodnoty
  běžných proměnných jen k porovnání). Stav `sync`: `deployed`, `pending` (čeká na nové nasazení), `changed`,
  `removed`, `missing`. **Tajné hodnoty nikdy celé:** jen délka, první a poslední 4 znaky (nejvýš šestina délky
  z každé strany, veřejná předpona tokenu celá) a otisk – prvních 12 znaků hex SHA-256 (`secretFacts()`), to vše
  jen u hodnot od 20 znaků; z `SSO_PRIVATE_KEY` jen veřejná část `x`. Celé jen známé běžné proměnné
  (`WORDPRESS_PUBLIC_KEY`, `ALLOWED_ORIGINS`, `RP_ID`, `RP_NAME`), neznámé se berou jako tajné. Odpověď ukládá
  WordPress do databáze, a ta jde do gitu – proto ne víc.
- [2026-12-02] Kontroly v `variables`: `DASHBOARD_API_TOKEN` a `ZONE_SETTINGS_API_TOKEN` přes
  `GET /user/tokens/verify` (u tokenu účtu `/accounts/{účet}/tokens/verify`) – platnost a `expires_on`, nic nemění;
  `DASHBOARD_GITHUB_TOKEN` přes `GET /repos/{r}/traffic/clones` (bez repozitáře `/rate_limit`) – přijetí, přístup
  k repozitáři, `GitHub-Authentication-Token-Expiration` (datum do 5 minut od „teď“ se bere jako nespolehlivé),
  zbývající limit. `DB` proti ID databáze v tokenu WordPressu, `ALLOWED_ORIGINS` rozložené jako v API přihlašování
  (`new URL().origin`), `RP_ID` jestli je doména. Výsledky kontrol tokenů si instance pamatuje 1 minutu. Do `settings`
  přibyl `ssoPublicKey` (veřejná část `SSO_PRIVATE_KEY`, nebo `null`) – WordPress ho porovná s klíčem v nastavení
  přihlášení.
- [2026-12-08] **Úložiště R2** (přijímání souborů, sekce „Přijímání souborů do R2“ níže) ve dvou částech:
  - `r2` – bucket přes vazbu `UPLOADS` bez API tokenu (`readBucket()`): počet souborů, velikost, čas posledního
    nahrání a kolik souborů přibylo za 7 dní. Výpis jde po 1 000 objektech, nejvýš 5 stránek (každá je operace
    třídy A); u většího bucketu `complete: false` – počty jsou „nejméně“ a poslední nahrání `null` (výpis jde podle
    klíče, ne podle času). Bez vazby (přijímání vypnuté) `{ error: { code: 'not-configured' } }`, selhaný výpis
    `bucket`. **Názvy souborů v odpovědi nejsou** – odpověď ukládá WordPress do databáze (a ta jde do gitu).
    Instance si výsledek pamatuje 1 minutu.
  - `cloudflare.r2` – R2 celého účtu z GraphQL Analytics API (`readR2Analytics()`, oprávnění Account Analytics → Read):
    uložený objem po bucketech (`r2StorageAdaptiveGroups`, největší za 24 hodin – Cloudflare účtuje průměr denních
    maxim), operace od začátku měsíce v UTC podle třídy A / B / zdarma (`r2OperationsAdaptiveGroups`, třídy podle
    ceníku R2; neznámý typ operace jde do `other` a jeho název do `otherTypes`) a neúspěšné operace za 7 dní
    (`actionStatus_neq: "success"` – `userError` / `internalError`, počet a poslední výskyt). Bezplatný objem R2 je
    měsíční: 10 GB-měsíc, 1 milion operací třídy A a 10 milionů třídy B. **Vlastní dotaz GraphQL** (ne součást
    dotazu na Pages a D1): chyba ověření schématu zahodí celý dotaz, takže neznámé pole by jinak vzalo i čerpání Pages
    a D1. Rozsah bere z uzlu `settings` (vlastní dotaz `DdtDashboardR2Settings`; když selže, zkusí 31 dní).
  - V `variables` má vazba `UPLOADS` kontrolu `{ works, error, configuredBucket }` – jestli výpis přes vazbu prošel
    a název bucketu z nastavení projektu (`deployment_configs.production.r2_buckets.UPLOADS.name`); widget ho porovná
    s bucketem v nastavení WordPressu.
  - [2026-12-08] `uploadQuota` – kvóta přijímání souborů (`readUploadQuota()`, sekce „Přijímání souborů do R2“, část
    „Kvóta“): `limits` běžícího nasazení, `month`, `storage` (`bytes`, `objects`, `countedAt`, `complete`), `monthly`
    (`bytes`, `uploads`, `operations`, `rejected`), `reserved` a `remaining` – jen čísla z D1, žádné názvy souborů.
    Bez vazby `UPLOADS` `null`; bez `DB` `{ limits, error: { code: 'not-configured' } }`, bez tabulek (migrace 0002
    neproběhla) chyba `not-migrated`. Stránky, které `r2` při výpisu bucketu projde, se připočtou k operacím měsíce.
    Tři proměnné `UPLOAD_QUOTA_*` jsou v katalogu `VARIABLES`.

`GET /api/dashboard/traffic` (`functions/api/dashboard/traffic.js`, logika `functions/_lib/dashboard-traffic.js`) dává
widgetu **Cloudflare – provoz zóny** HTTP provoz zóny vlastní domény projektu: požadavky, přenesená data a podíl z cache
za posledních 24 hodin a po dnech (7 dní podle UTC, `httpRequests1hGroups` a `httpRequests1dGroups` – přesné součty)
a zablokované hrozby za 7 dní podle akce a ochrany s počtem a posledním výskytem (`firewallEventsAdaptive`; na
bezplatném tarifu vzorky, nejvýš 1 000 nejnovějších událostí na zónu, bez IP adres a cest). Stejný token WordPressu,
stejný `DASHBOARD_API_TOKEN`, stejné CORS. Zónu najde podle vlastních domén projektu (pole `zone_tag`) – provoz na
`.pages.dev` Cloudflare jako provoz zóny nepočítá; víc zón sečte (nejvýš 5). Údaje platí pro celou zónu.
[2026-11-27] Parametr `?days=` (1–31) změní počet dní tabulky po dnech – stránka Analytická data ve WordPressu chce 30.

[2026-11-27] Pro stránku **Analytická data** ve WordPressu (ta údaje ukládá a skládá z nich historii po dnech; widgety
nástěnky je berou od ní) jsou ještě tyto trasy se stejným tokenem WordPressu a CORS:

- `GET /api/dashboard/referrers` (`functions/api/dashboard/referrers.js`, logika `functions/_lib/dashboard-referrers.js`)
  – odkazující weby za posledních 30 dní (celé dny podle UTC, nebo kolik dovolí tarif): z HTTP požadavků zóny
  (`httpRequestsAdaptiveGroups` – jen stránky od návštěvníků s hlavičkou Referer z jiného webu než vlastní domény
  projektu; pole, která tarif nedovolí, podle `settings.availableFields` vynechá) a z Cloudflare Web Analytics
  (`rumPageloadEventsAdaptiveGroups`, bez robotů; web najde v seznamu webů Web Analytics podle zóny nebo hostitele).
  Po dnech a webech, k tomu celé adresy odkazů a cílové stránky. Odpověď si instance pamatuje 5 minut.
- `GET /api/dashboard/github` (`functions/api/dashboard/github.js`, logika `functions/_lib/dashboard-github.js`) –
  provoz repozitáře statického webu na github.com (ne webu na GitHub Pages – ten GitHub nepočítá): zobrazení
  a klonování po dnech za 14 dní, odkud lidé na repozitář přišli, nejnavštěvovanější stránky, hvězdy, forky, sledující.
  Repozitář („uživatel/název“) je v tokenu WordPressu (údaj `repository`), token GitHubu jen v tajné proměnné
  `DASHBOARD_GITHUB_TOKEN`. Odpověď si instance pamatuje 5 minut.
- [2026-12-18] `GET /api/dashboard/security` (`functions/api/dashboard/security.js`, logika
  `functions/_lib/dashboard-security.js`) – jako Security → Analytics a Events v administraci Cloudflare: požadavky zóny
  po dnech podle typu zařízení, operačního systému, prohlížeče, metody HTTP, země a verze HTTP
  (`httpRequestsAdaptiveGroups`), nejčastější zdrojové IP adresy (se zemí a sítí AS) a bezpečnostní události
  s podrobnostmi (`firewallEventsAdaptive`, od nejnovější). Za posledních 30 dní (`?days=` 1–31; události jen tolik,
  kolik dovolí tarif), pole podle `settings.availableFields` zóny, tři samostatné dotazy na zónu (chyba jednoho
  nezastaví ostatní). **IP adresy a události jsou osobní údaje** – jsou v části odpovědi `personal`, kterou WordPress
  jen ukáže a neukládá (jeho databáze jde do gitu). Stačí oprávnění Zone → Analytics → Read. Odpověď si instance
  pamatuje 2 minuty. [2026-12-18] Čtvrtý dotaz na zónu (`DdtSecurityPages`) vrací v části `cloudflare.pages`
  zobrazení stránek podle cesty (`clientRequestPath`) za celý rozsah – jen odpovědi 200, HTML, návštěvníci, vlastní
  domény a bez ověřených robotů, pokud to tarif dovolí (`filters` řekne, co platilo); cesty sečtené přes zóny
  a upravené (`normalizePagePath()`), soubory vynechané, nejčtenějších 300 (`truncated`, `minViews`). WordPress
  z nich ukazuje zobrazení u příspěvků (sloupec ve výpisu, meta box v editoru).

**Nastavení (jednou):**

1. ID účtu do WordPressu: Nastavení → Samostatné části a volby šablony → „Cloudflare: ID účtu“ (`npx
   wrangler@4.177.0 whoami` ho vypíše).
2. API token: My Profile → API Tokens → Create Token → Create Custom Token, oprávnění **Account → Account Analytics →
   Read** a **Account → Cloudflare Pages → Read**, Account Resources = tento účet. (Ne token z GitHubu – ten smí měnit.)
   Pro provoz zóny navíc **Zone → Analytics → Read** (a nepovinně **Zone → Zone → Read** – název a tarif zóny),
   Zone Resources = zóna vlastní domény. Už vytvořený token jde upravit (Edit), jeho hodnota zůstane stejná.
3. Tajná proměnná v projektu Pages: `npx wrangler@4.177.0 pages secret put DASHBOARD_API_TOKEN --project-name <projekt>`
   (nebo Settings → Variables and Secrets → Add → Secret).
4. Export z WordPressu (zapíše `WORDPRESS_PUBLIC_KEY`) a nasazení. Proměnné se projeví až v novém nasazení – i tajná
   proměnná přidaná nebo změněná po posledním nasazení (běžící nasazení ji nevidí, API pak vrací chybu `token-missing`).
   [2026-11-27] Bez nového commitu: GitHub → Actions → „Kontroly a zveřejnění statického webu“ → poslední běh →
   **Re-run all jobs**.
5. [2026-11-27] Nepovinně pro Web Analytics na stránce Analytická data: zapnout Web Analytics pro doménu (Analytics &
   Logs → Web Analytics) a tokenu z bodu 2 přidat **Account → Account Settings → Read** (seznam webů Web Analytics).
6. [2026-11-27] Pro GitHub na stránce Analytická data: na GitHubu Settings → Developer settings → Fine-grained tokens →
   Generate new token, Repository access = jen tento repozitář, Repository permissions → **Administration: Read-only**
   (provoz repozitáře; Metadata: Read-only se přidá samo). Pak
   `npx wrangler@4.177.0 pages secret put DASHBOARD_GITHUB_TOKEN --project-name <projekt>` a nové nasazení.

Podrobně pro začátečníky: WordPress → Vzhled → O šabloně → návod „Údaje z Cloudflare na nástěnce“.

Lokálně: `npx wrangler@4.177.0 pages dev .` – `/api/dashboard` přijme jen token s `aud` = lokální adresa, bez
`DASHBOARD_API_TOKEN` v `.dev.vars` vrátí jen nastavení a lokální databázi.

## Google Search Console – [2026-12-19]

`/api/dashboard/search-console` (`functions/api/dashboard/search-console.js`, logika
`functions/_lib/dashboard-search-console.js`) čte a ovládá Google Search Console pro WordPress: nástroj Nástroje →
Google Search Console a část Vyhledávání Google stránky Analytická data (README šablony, sekce „Google Search
Console“). Přihlašuje se **servisním účtem Google**: z klíče v tajné proměnné `GOOGLE_SEARCH_CONSOLE_KEY` podepíše JWT
(RS256 přes WebCrypto, `iss` = e-mail účtu, `aud` = `https://oauth2.googleapis.com/token`, platnost 1 h) a vymění ho za
přístupový token (OAuth 2.0 JWT bearer). Token si instance pamatuje do vypršení, zvlášť pro čtení (`webmasters.readonly`)
a zápis (`webmasters`). Klíč s jiným typem než `service_account` nebo s cizím `token_uri` odmítne.

- `GET` s tokenem WordPressu (scope `ddt-dashboard`, jako ostatní `/api/dashboard…`; vlastnost v údaji `searchConsole`):
  vlastnosti servisního účtu (`sites.list`), u vybrané vlastnosti Search Analytics (`type: web`, `dataState: all`) po
  dnech za 400 dní (`?days=` 1–490; dny podle **tichomořského času** jako v Search Console, den bez zobrazení = 0 do
  posledního dne s údaji, `firstIncompleteDate`), nejčastější dotazy (50), stránky (50), země (30, alpha-3 → i alpha-2),
  zařízení a vzhled ve výsledcích za 7, 30, 90 a 365 dní a sitemapy. **24 dotazů na API Googlu** (Workers Free dovolí
  50), nejvýš 4 najednou; analytickou část si instance pamatuje 15 minut (jen bez chyb), vlastnosti a sitemapy čte vždy.
  Chyba jedné části nezastaví ostatní (`{ error }` v části).
- `POST` jen s tokenem pro akci (scope `ddt-search-console`, platí nejvýš 2 minuty, vydává ho WordPress
  `admin-ajax.php?action=ddtSearchConsoleToken`): co udělat, je v údaji `action` tokenu (`{ kind, url, language }`),
  tělo požadavku se nečte. `submit-sitemap` a `delete-sitemap` (adresa musí patřit vlastnosti, vrátí nový seznam
  sitemap) a `inspect` (URL Inspection, souhrn výsledku). Chyba Googlu = 502 s kódem.
- Kódy chyb (`ERRORS` v `functions/_lib/dashboard.js`): `google-key-missing`, `google-key-invalid`, `google-auth`,
  `google-api`, `google-api-disabled`, `no-property`, `property-access`, `no-action`.
- [2026-12-22] **Rozbor klíče** (`functions/_lib/google-service-account.js`, bez importů – používá ho i přehled proměnných
  v `functions/_lib/dashboard.js`): u `google-key-invalid` zpráva říká, čemu vložená hodnota odpovídá a co s tím
  (`settings.keyError.problem` = `KEY_PROBLEMS`): jen první řádek „{“ (výzva wrangleru), ID klíče (40 šestnáctkových
  znaků), jedinečné ID nebo e-mail servisního účtu, klíč API (`AIza…`), klient OAuth (`GOCSPX-…`, `client_secret_….json`),
  jen soukromý klíč, název souboru, JSON v uvozovkách, typografické uvozovky, useknutý nebo neplatný JSON (řádek
  a znak chyby), base64 bez JSON, chybějící nebo jiný `type`, chybějící `client_email` / `private_key`, PKCS #1, cizí
  `token_uri`, poškozený soukromý klíč. Zpráva nesmí obsahovat nic z hodnoty (jde s odpovědí do databáze WordPressu
  a do gitu) – jen délku, počet řádků a místo chyby. Přehled proměnných (`GET /api/dashboard`) dává u
  `GOOGLE_SEARCH_CONSOLE_KEY` `check` = `{ valid: true, serviceAccount, projectId }` nebo `{ valid: false, problem,
  message }` (s načtením soukromého klíče přes WebCrypto; jestli klíč přijme Google, se tu nezkouší).

**Nastavení (jednou):**

1. [Google Cloud](https://console.cloud.google.com/projectcreate): nový projekt (bez platebního účtu), v něm
   [Google Search Console API](https://console.cloud.google.com/apis/library/searchconsole.googleapis.com) → Enable.
2. IAM & Admin → [Service accounts](https://console.cloud.google.com/iam-admin/serviceaccounts) → Create service
   account (bez rolí) → Keys → Add key → Create new key → JSON.
3. Search Console → Nastavení → Uživatelé a oprávnění → Přidat uživatele: `client_email` ze souboru klíče, oprávnění
   **Úplné** (sitemapy), nebo **Omezené** (jen čtení).
4. Celý obsah souboru klíče do tajné proměnné `GOOGLE_SEARCH_CONSOLE_KEY`: Settings → Variables and Secrets → Add →
   Secret (vložit obsah souboru, ne jeho název ani ID klíče), nebo wrangler s hodnotou ze stdin – v Git Bash
   `npx wrangler@4.177.0 pages secret put GOOGLE_SEARCH_CONSOLE_KEY --project-name <projekt> < klic.json`, v PowerShellu
   `Get-Content -Raw klic.json | npx wrangler@4.177.0 pages secret put GOOGLE_SEARCH_CONSOLE_KEY --project-name <projekt>`.
   [2026-12-22] **Ne vložením do výzvy „Enter a secret value“** – ta vezme jen první řádek souboru („{“). Funkce
   přijme i soubor zakódovaný do base64 (jeden řádek). Pak nové nasazení (export a push, nebo Re-run all jobs).
5. Ve WordPressu v Nastavení Cloudflare **Opravit přesměrování** – cesta je v `ADMIN_API_PATHS`
   (`functions/_lib/zone-settings.js`), jinak by ji pravidlo přesměrování `*.pages.dev` poslalo na vlastní doménu.

**Ověřovací soubor Google** [2026-12-19] (vlastnost s předponou adresy, metoda Soubor HTML): export dá do kořene webu
`google….html` s řádkem `google-site-verification: google….html` (název z Nástroje → Google Search Console). Cloudflare
Pages adresu `/x.html` přesměruje (308) na `/x`, a to se vypnout nedá; Search Console při hledání souboru přesměrování
nesleduje. Export proto zapíše `_redirects` s pravidlem `/google….html /google… 200` (stav 200 vrátí stejný soubor
bez přesměrování; [pravidla `_redirects` platí, i když soubor existuje](https://developers.cloudflare.com/pages/configuration/redirects/))
a protože se `_redirects` na požadavky obsloužené Pages Functions nepoužije, mají ověřovací soubory v
`.github/cloudflare-routes.json` (→ `_routes.json`, Content-Security-Policy s nonce) vlastní `exclude`. Po nasazení:
`curl -sI https://<doména>/google….html` = `200` bez `Location`. Kontroluje to i `check-site.php`
(`overovaci-soubory-google`). GitHub Pages `_redirects` nedostane (workflow ho jako `_headers` nezveřejní).

## Rychlost webu (PageSpeed Insights a CrUX) – [2026-12-22]

`/api/dashboard/pagespeed` (`functions/api/dashboard/pagespeed.js`, logika `functions/_lib/dashboard-pagespeed.js`) měří
rychlost statického webu pro WordPress: nástroj Nástroje → Rychlost webu, automatické měření na nástěnce a část
Rychlost webu stránky Analytická data (README šablony, sekce „Rychlost webu (PageSpeed Insights a CrUX)“). Google volá
s **API key** z tajné proměnné `GOOGLE_API_KEY` – do stránky ani do databáze WordPressu (jde do gitu) se nedostane.
Co měřit, posílá WordPress jen v podepsaném tokenu: údaj `pageSpeed` = `{ origin, urls (nejvýš 10 stránek téhož webu),
formFactors }`.

- `GET` s tokenem WordPressu (scope `ddt-dashboard`, jako ostatní `/api/dashboard…`): **Core Web Vitals návštěvníků**
  z [Chrome UX Report API](https://developer.chrome.com/docs/crux/api) – celý web za posledních 28 dní a vývoj po
  týdnech ([History API](https://developer.chrome.com/docs/crux/history-api), 40 týdnů), měřené stránky za 28 dní;
  mobil i počítač, 75. percentil a podíly pásem dobré / zlepšit / špatné u LCP, INP, CLS, FCP a TTFB. Nejvýš 24 dotazů
  na API Googlu (4 za web + 2 za stránku), 6 najednou; odpověď si instance pamatuje hodinu (`cachedAt`). Stránka bez dost
  návštěv z Chromu má `{ error: { code: 'crux-no-data' } }`, ostatní části se načtou. Odpověď má i `settings.key`
  (je tajná proměnná nastavená).
- `POST` jen s tokenem pro jedno měření (scope `ddt-pagespeed`, platí nejvýš 2 minuty, vydává ho WordPress
  `admin-ajax.php?action=ddtPageSpeedToken`): [PageSpeed Insights](https://developers.google.com/speed/docs/insights/v5/reference/pagespeedapi/runpagespeed)
  (Lighthouse v laboratoři Googlu) jedné stránky na jednom zařízení. Stránka, zařízení, kategorie a jazyk jsou v údaji
  `run` tokenu, tělo požadavku se nečte. Měření trvá 10–60 s (limit funkce 90 s). Vrátí jen pár kB: skóre kategorií
  0–100, FCP, LCP, TBT, Speed Index, CLS, doporučení s odhadem úspory, nesplněné audity, upozornění Lighthouse
  a hodnocení návštěvníků z odpovědi PSI. Výběr polí (`fields`) odpověď Googlu zmenší (bez snímků stránky); když ho
  Google odmítne, funkce to zkusí bez něj.
- Kódy chyb (`PAGESPEED_ERRORS`): `pagespeed-key-missing` (bez klíče jde jen PageSpeed Insights se sdíleným limitem
  Googlu, CrUX ne), `pagespeed-key-invalid`, `pagespeed-key-blocked` (klíč má omezení na jiná API),
  `pagespeed-key-restricted` (omezení na weby nebo IP adresy), `pagespeed-api-disabled`, `pagespeed-quota`,
  `crux-no-data`, `lighthouse` (stránku se nepodařilo načíst, HTTP 422), `pagespeed-api`, `pagespeed-no-target`,
  `pagespeed-no-run`. Chyba klíče nebo API zastaví celé načtení CrUX, další dotazy už nejdou.

**Nastavení (jednou):**

1. [Google Cloud](https://console.cloud.google.com/projectcreate): projekt (může být stejný jako pro Search Console,
   bez platebního účtu), v něm **Enable** u [PageSpeed Insights API](https://console.cloud.google.com/apis/library/pagespeedonline.googleapis.com)
   a [Chrome UX Report API](https://console.cloud.google.com/apis/library/chromeuxreport.googleapis.com).
2. APIs & Services → [Credentials](https://console.cloud.google.com/apis/credentials) → Create credentials → API key.
   **API restrictions:** Restrict key → jen tato dvě API. **Application restrictions: None** – funkce na Cloudflare
   neposílá Referer a nemá stálou IP adresu, s omezením na weby nebo IP adresy by Google každý dotaz odmítl
   (`pagespeed-key-restricted`).
3. Klíč (`AIza…`) do tajné proměnné `GOOGLE_API_KEY`: Settings → Variables and Secrets → Add → Secret, nebo
   `npx wrangler@4.177.0 pages secret put GOOGLE_API_KEY --project-name <projekt>` (klíč je jeden řádek, výzva ho vezme
   celý). Pak nové nasazení (export a push, nebo Re-run all jobs) – tajné proměnné dostanou jen nová nasazení.
4. Ve WordPressu v Nastavení Cloudflare **Opravit přesměrování** – cesta je v `ADMIN_API_PATHS`
   (`functions/_lib/zone-settings.js`), jinak by ji pravidlo přesměrování `*.pages.dev` poslalo na vlastní doménu.

Limity dotazů projektu ukáže Google Cloud → APIs & Services → u každého API záložka Quotas (bezplatné; automatické
měření i plné „Změřit vše“ jsou hluboko pod nimi). Testy: `.site-checks/dashboard-pagespeed.test.mjs`.

## Internet Archive – [2026-12-23]

Dvě trasy nástroje Nástroje → Internet Archive ve WordPressu (README šablony, sekce „Internet Archive (archivace
a mrtvé odkazy)“), obě v `functions/_lib/internet-archive.js`:

| Trasa | Co dělá |
|---|---|
| `POST /api/internet-archive` | **archivace po nasazení**, volá ji workflow `.github/workflows/internet-archive.yml` (skript `.site-checks/internet-archive-save.mjs`) na vlastní doméně, bez tokenu. Jedno kolo: porovná seznam `internet-archive/pages.json` nasazeného webu (`env.ASSETS`, vytváří ho export se zapnutou volbou) s D1, zeptá se na stav rozběhnutých archivací a do [Save Page Now](https://docs.google.com/document/d/1Nsv52MvSjbLb2PCpHlat0gkzw0EvtSgpKHu4mk0MnrA/edit) pošle nejvýš jednu novou nebo upravenou stránku → `{ version, origin, outlinks, sync, syncError, checked, submitted, failure, stop, detail, wait, counts }`; `wait` = za kolik sekund volat znovu, `stop` = konec běhu (chyba účtu, odložení). Bez seznamu na webu 404 `not-configured`, na jiné adrese než ze seznamu (i `.pages.dev`) 403 `wrong-host`, bez klíčů 503 |
| `GET /api/dashboard/internet-archive` | stav pro WordPress (token se scope `ddt-internet-archive`, údaj `internetArchive.action` = `status`, platnost nejvýš 2 minuty): klíče (nastavené, tvar), účet archive.org (`/save/status/user` – volné a rozběhnuté archivace), nasazený seznam, počty stránek v D1, posledních 30 výsledků a stránky, které archiv nezachytil |
| `POST /api/dashboard/internet-archive` | kontrola nejvýš 6 odkazů na jiné weby (token s akcí `check` a otiskem SHA-256 těla – tělo skládá WordPress, token nejde použít pro jiné adresy): stáhne každý odkaz (nejvýš 3 přesměrování jen na veřejné adresy, 10 s) a k nefunkčním najde kopii přes [Availability API](https://archive.org/help/wayback_api.php) → `{ version, results: [ { url, state (ok / dead / uncertain / skipped), code, status, finalUrl, archive: { url, timestamp } \| null, archiveError } ] }`. Klíče nepotřebuje |

**Tabulky** (`migrations/0014_ddt_internet_archive.sql`): `ia_pages` (stránka, verze ze seznamu, stav `queued` /
`pending` / `done` / `failed` / `skipped`, úloha Save Page Now, pokusy, kdy znovu, archivovaná verze a čas kopie),
`ia_log` (posledních 500 výsledků), `ia_state` (otisk zpracovaného seznamu, čas posledního odeslání, odložení).

**Tempo a chyby:** mezi odesláními aspoň 10 s – rezervace v `ia_state` jedním příkazem `INSERT … ON CONFLICT … WHERE`,
takže ani souběžná volání nepošlou víc (nejvýš 6 za minutu, účet smí 7 a 30 000 denně). Stránku, kterou archiv
nezachytil, zkusí znovu za 1, 2, 4… hodin (nejvýš 24 h, 4 pokusy); konečné chyby (`error:not-found`,
`error:blocked-url`… – `FINAL_ERRORS`) hned. Chyby účtu vrátí stránku do fronty bez započtení pokusu a odloží
odesílání: `error:user-session-limit` 2 min, 429 10 min, nedostupný archiv 10 min, denní limit 6 h; neplatné klíče
(`internet-archive-keys-invalid`) běh zastaví. Úloha bez výsledku po hodině se zkusí znovu. Limity Workers Free
(50 podrequestů, ~10 ms CPU) drží jedno odeslání a jeden dotaz na stav nejvýš 5 úloh za volání.

**Nastavení (jednou):**

1. Účet na [archive.org](https://archive.org/account/signup) (zdarma) → [S3 API keys](https://archive.org/account/s3.php)
   → Generate New Keys, když tam nejsou. Stránka ukáže „Your S3 access key“ a „Your S3 secret key“.
2. Dvě tajné proměnné projektu Pages (Settings → Variables and Secrets → Add → Secret, Production):
   `INTERNET_ARCHIVE_ACCESS_KEY` = access key, `INTERNET_ARCHIVE_SECRET_KEY` = secret key. Nebo
   `npx wrangler@4.177.0 pages secret put INTERNET_ARCHIVE_ACCESS_KEY --project-name <projekt>` (a totéž pro secret
   key). Funkce pozná vloženou dvojici „access:secret“ do jedné proměnné, mezery i prohozené stejné hodnoty
   (`internet-archive-keys-format`).
3. Ve WordPressu Nástroje → Internet Archive → **Archivovat po nasazení: Zapnout**, pak export a push (seznam, workflow,
   migrace 0014 – aplikuje ji „Kontroly a zveřejnění statického webu“). Tajné proměnné dostanou jen nová nasazení.
4. V Nastavení Cloudflare **Opravit přesměrování** – `/api/dashboard/internet-archive` je v `ADMIN_API_PATHS`
   (`functions/_lib/zone-settings.js`). `/api/internet-archive` tam není: volá ji workflow na vlastní doméně.

Klíče dovolují i nahrávat do archive.org pod účtem – nikomu je nedávat. Kontrola odkazů funguje i bez nich.

Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, klíče do `.dev.vars`, `npx wrangler@4.177.0 pages dev .`
a `curl -X POST http://localhost:8788/api/internet-archive` (adresu `localhost` funkce povolí; skript workflow volá jen
`https://` adresu ze seznamu). Testy: `cd .site-checks && node --test internet-archive.test.mjs` (archiv i cizí weby
jsou podvržené).

## Google Safe Browsing – [2026-12-23]

Kontrola adres proti seznamům nebezpečných stránek Googlu (phishing, malware, nežádoucí software) pro nástroj Nástroje →
Safe Browsing ve WordPressu a denní workflow Kontrola certifikátů a TLS (README šablony, sekce „Google Safe Browsing“).
Obě trasy jsou v `functions/_lib/safe-browsing.js`:

| Trasa | Co dělá |
|---|---|
| `POST /api/dashboard/safe-browsing` | pro WordPress: token se scope `ddt-safe-browsing` (platnost nejvýš 2 minuty), údaj `safeBrowsing` = `{ action: 'check', sha256, count }`. Tělo `{ urls: [ … ] }` (nejvýš 100 adres) skládá WordPress a do tokenu dá jeho otisk SHA-256 – token nejde použít pro jiné adresy → `{ version, checked, invalid, expressions, prefixes, requests, cached, matches: [ { url, threats } ] }`. Je v `ADMIN_API_PATHS` |
| `GET /api/safe-browsing?part=N` | veřejná, jediný vstup je číslo části: úvodní stránka a adresy ze sitemapy nasazeného webu (`/wp-sitemap.xml` a dílčí sitemapy z `env.ASSETS`, nejvýš 2 000 adres, origin podle sitemapy – i na `.pages.dev`), část N po 200 adresách → `{ version, origin, sitemap, part, parts, total, checked, invalid, matches, checkedAt }`. Odpověď drží Cache API hodinu (s nálezem nejvýš `cacheDuration` od Googlu), častá volání tedy nezvýší počet dotazů na Google. Volá ji `.site-checks/tls-check.mjs` pro všechny části (nejvýš 10) |

**Jak se adresa kontroluje:** podle [URLs and Hashing](https://developers.google.com/safe-browsing/v4/urls-hashing)
(`canonicalize()` – všech 33 příkladů z dokumentace je v testech; `expressionsOf()` – přípony domény × předpony cesty,
nejvýš 30 výrazů). Z výrazů otisky SHA-256 a jejich **4bajtové začátky** jdou do
[`GET v5/hashes:search`](https://developers.google.com/safe-browsing/reference/rest/v5/hashes/search) (klíč v hlavičce
`X-Goog-Api-Key`, nejvýš 250 začátků v jednom dotazu, 30 dotazů na požadavek). **Adresy Google nedostane.** Google
vrátí celé otisky hrozeb se stejným začátkem a funkce je porovná s otisky výrazů. Odpověď i bez shody platí jen
po `cacheDuration` – tak dlouho si ji instance pamatuje (`prefixCache`). Podrobnosti s atributem `CANARY` (ne
k vymáhání) a `FRAME_ONLY` (jen ve vložených rámcích) se nepočítají; neznámé typy a atributy se zahodí. Lookup API v4
Google označil jako zastaralé, proto v5.

**Limity Workers Free** (~10 ms CPU, 50 podrequestů): normalizace 200 adres a otisky (`crypto.subtle.digest`
souběžně) se do jednoho požadavku vejdou, proto části po 200. Mezipaměť dotazů snižuje podrequesty na Google.

**Chyby** (`ERRORS`, HTTP 503 pro klíč a API, 413 moc adres, jinak 502): `safe-browsing-key-missing`,
`safe-browsing-key-invalid`, `safe-browsing-key-blocked` (klíč má omezení na jiná API),
`safe-browsing-key-restricted` (omezení na weby nebo IP adresy), `safe-browsing-api-disabled`, `safe-browsing-quota`,
`safe-browsing-api`, `safe-browsing-too-many`, `safe-browsing-part` (neplatné číslo části nebo část za koncem webu),
`timeout`.

**Nastavení (jednou):**

1. Klíč je `GOOGLE_API_KEY` z Rychlosti webu (sekce „Rychlost webu (PageSpeed Insights a CrUX)“ výše). V jeho projektu
   Google Cloud **Enable** u [Safe Browsing API](https://console.cloud.google.com/apis/library/safebrowsing.googleapis.com).
2. [Credentials](https://console.cloud.google.com/apis/credentials) → klíč → **API restrictions**: přidat Safe Browsing
   API ke stávajícím. Application restrictions zůstanou **None**.
3. Export a push (nové funkce) a v Nastavení Cloudflare **Opravit přesměrování** (`/api/dashboard/safe-browsing` je
   v `ADMIN_API_PATHS`; `/api/safe-browsing` tam není – volá ji workflow na vlastní doméně).

Safe Browsing API je **jen pro nekomerční použití**; komerční web potřebuje placené
[Web Risk API](https://cloud.google.com/web-risk) (jiné adresy a podmínky – funkce ho nepoužívá).

Lokálně: klíč do `.dev.vars`, `npx wrangler@4.177.0 pages dev .` a `curl http://localhost:8788/api/safe-browsing?part=0`.
Testy: `cd .site-checks && node --test safe-browsing.test.mjs` (Google je podvržený).

## Hlášení prohlížečů (Reporting API) – [2026-12-23]

Prohlížeče návštěvníků hlásí, co na stránkách zablokovala Content-Security-Policy, chyby sítě (Network Error Logging),
zastaralé funkce a zásahy prohlížeče (deprecation, intervention), pády stránky a porušení dalších politik. Ve WordPressu
nástroj Nástroje → Hlášení prohlížečů (README šablony, sekce „Hlášení prohlížečů (Reporting API)“). Obě trasy jsou
ve `functions/_lib/browser-reports.js`:

| Trasa | Co dělá |
|---|---|
| `POST /api/browser-reports` | **příjem**, bez tokenu – posílají ho prohlížeče. Tělo `application/reports+json` (Reporting API: pole `{ type, url, age, user_agent, body }`) nebo `application/csp-report` (`report-uri`: `{ "csp-report": { … } }`, Firefox); `application/json` se přijme v obou tvarech. Nejvýš 64 KiB a 30 hlášení (další se jen spočítají). Odpověď 204 bez těla, CORS `*` (stránky na `*.pages.dev` posílají na hlavní adresu). Chyby: 404 `not-configured` (bez `BROWSER_REPORTS_ORIGIN`), 405, 413 `too-large`, 415 `content-type`, 400 `invalid-reports`, 503 bez vazby `DB`, `not-migrated` nebo `database` |
| `GET /api/dashboard/browser-reports` | pro WordPress: token se scope `ddt-browser-reports` (platnost nejvýš 2 minuty), údaj `browserReports` = `{ action: 'overview', days }` (1–90) → `{ version, action, origin, days, since, limits, perDay, totals, items, truncated }` (počty po dnech, součty podle druhu a zablokováno / jen nahlášeno, nejvýš 300 nejčastějších hlášení), nebo `{ action: 'check', since }` (unixový čas) → `{ version, action, origin, since, groups: [ { type, disposition, kinds, count, lastAt } ], newest }` pro upozornění na nástěnce. Je v `ADMIN_API_PATHS` |

**Hlavičky** (píše je export do `_headers` pro `/*`, jen se zapnutým příjmem):

```
Reporting-Endpoints: default="https://<doména>/api/browser-reports"
Report-To: {"group":"default","max_age":604800,"endpoints":[{"url":"https://<doména>/api/browser-reports"}]}
NEL: {"report_to":"default","max_age":604800,"failure_fraction":1.0}
```

`Reporting-Endpoints` (Reporting API v1) je pro CSP `report-to`, deprecation, intervention, crash a další. NEL zůstal na
starší hlavičce `Report-To` (v0) – [Chrome](https://developer.chrome.com/blog/reporting-api-migration). S NEL vypnutým ve
WordPressu export dá `NEL: {"max_age":0}` (prohlížeč uloženou politiku smaže) a `Report-To` vynechá.
`failure_fraction` = 1 % / 10 % / všechny chyby, úspěšná načtení se nehlásí (`success_fraction` chybí = 0).
Middleware Content-Security-Policy dá `Reporting-Endpoints` stránce i sám, NEL a `Report-To` jen `_headers` – po nasazení
zkontrolovat `curl -sI https://<doména>/` (sekce „Content-Security-Policy s nonce“, `_headers`).

**Co se uloží** (`normalizeReport()`): druh (`type`), cesta stránky bez parametrů (u NEL cesta požadavku), co prohlížeč
zablokoval (`inline` / `eval` / `data`… nebo cesta na webu, u cizích adres jen původ), podrobnost (direktiva CSP, druh
chyby sítě se stavem HTTP, id upozornění, funkce Permissions-Policy…), odkud (cesta skriptu s řádkem, nebo původ),
zablokováno / jen nahlášeno, rodina prohlížeče z User-Agent bez verze a u deprecation / intervention text prohlížeče.
**Neuloží se:** IP adresa, celý User-Agent, parametry a fragmenty adres, `sample`, `referrer`, `age`. Nepočítají se
hlášení ze stránek jiného originu než `BROWSER_REPORTS_ORIGIN`, z rozšíření prohlížeče a NEL `ok`.

[2026-12-31] Porušení WAICT (Nástroje → WAICT) má druh `waict-violation`: podrobnost = kategorie a důvod
(`mode-script no_manifest_match`), co = adresa souboru, zablokováno jen s režimem `enforce`. Firefox Nightly posílá
starší podobu, `integrity-violation` s důvodem (`reason`), a ta se uloží jako stejný druh. `integrity-violation` bez
důvodu je porušení SRI a zůstává zvlášť. Standard je ve vývoji: názvy polí jsou v `TYPES.WAICT` a v `normalizeReport()`.

**Tabulky** (`migrations/0015_ddt_browser_reports.sql`): `br_reports` (den UTC + klíč → `count`, `first_at`, `last_at`,
`note`) a `br_days` (přijato, započteno, nepočítáno, řádků za den). **Limity:** za den nejvýš 10 000 přijatých hlášení
(pak funkce nic nezapisuje) a 1 000 řádků (další hlášení se jen připočtou k existujícím), drží se 90 dní – starší smaže
první hlášení nového dne. Jeden požadavek = nejvýš 35 dotazů D1 (čtení dne, `batch` s nejvýš 30 hlášeními a u prvního
hlášení dne 3 příkazy úklidu, zápis počtů dne) – limit Workers Free je 50 na volání.

**Nastavení (jednou):** ve WordPressu Nástroje → Hlášení prohlížečů → Přijímat hlášení: zapnuto, export a push (migraci
0015 aplikuje workflow „Kontroly a zveřejnění statického webu“), v Nastavení Cloudflare **Opravit přesměrování**
(`/api/dashboard/browser-reports` je v `ADMIN_API_PATHS`; `/api/browser-reports` tam není – posílají na ni prohlížeče
na vlastní doméně). Hlášení CSP přijdou jen s Content-Security-Policy s nonce (sekce níže).

Lokálně: `BROWSER_REPORTS_ORIGIN = "http://localhost:8788"` do `.dev.vars` neprojde (funkce chce `https://`) – zkoušet
přes testy. Testy: `cd .site-checks && node --test browser-reports.test.mjs` (D1 v paměti přes `node:sqlite` – bez něj
se testy nad D1 přeskočí).

## Ankety – [2026-12-23]

Hlasování v anketách z WordPressu (README šablony, sekce „Ankety“) – stejně na statickém webu i na webu WordPressu.
Obě trasy jsou ve `functions/_lib/polls.js`:

| Trasa | Co dělá |
|---|---|
| `POST /api/polls` | **stav a hlas**, bez tokenu – volá ho modul `js/modules/poll.mjs` ze stránky. Tělo JSON (nejvýš 8 KiB): `{ action: 'status' \| 'vote', definition, answers?, fingerprint?, voter? }`. `definition` = JWT EdDSA podepsaný WordPressem (scope `ddt-poll`, bez `exp`; UUID ankety, revize, ID odpovědí, jedna / víc, nejvýše, ověření, ukládání, ukončení, `iss`). Odpověď `{ version, poll, revision, closed, ballots, votes: { ID: počet }, voted, loggedIn, canVote, user? }`. Chyby `{ error, message, results? }` – 409 `already-voted` a `closed` vrací i výsledky; dále 400 `invalid-definition`, `invalid-answers`, `too-many-answers`, `fingerprint-required`, `no-ip`, 401 `login-required` a chyby tokenu, 403 `forbidden-origin` a `wrong-host` (hlas jen z hlavní adresy, ne z `*.pages.dev`), 503 `not-migrated` / `database`. CORS: čtení pro každou stránku, cookies jen pro adresu API, `CANONICAL_ORIGINS` a `ALLOWED_ORIGINS`; hlasovat smí i WordPress z `iss` definice |
| `GET` / `POST /api/dashboard/polls` | pro WordPress: token se scope `ddt-polls` (výsledky) nebo `ddt-polls-reset` (vynulování), údaj `poll` = UUID ankety. GET → `{ version, generatedAt, recordsLimit, polls: [ { poll, revision, storage, verification, multiple, max, closed, answers, ballots, votes, createdAt, updatedAt, records, recordsTotal } ] }` (nejnovějších 1 000 jednotlivých hlasů: `{ id, answers, verification, user, userName, createdAt }`); POST `{ action: 'reset', poll }` smaže součty, jednotlivé hlasy a záznamy „už hlasoval“ (definice zůstane). CORS `*`, je v `ADMIN_API_PATHS` |

**Definice a revize:** API definici ověří veřejným klíčem `WORDPRESS_PUBLIC_KEY` a uloží (`poll_definitions`). Novější
revize nahradí uloženou (přechod na „jen součty“ smaže jednotlivé hlasy, změna ověření smaže záznamy „už hlasoval“),
starší revize (stará stránka) se nepoužije – platí uložená. Odpovědi mimo uloženou definici se nepočítají.

**Ověření hlasu:** `ip` = `CF-Connecting-IP` (IPv4, u IPv6 síť /64), `fingerprint` = 64 znaků hex z prohlížeče,
`login` = relace přihlášení přístupovým klíčem (cookie `__Host-ddt-session` → `d1:<účet>`), nebo token WordPressu
v `voter` (scope `ddt-poll-voter`, `aud` = adresa API, nejvýš 10 minut, údaje `poll`, `voter` = `d1:<účet>` u propojeného
uživatele, jinak `wp:<ID>`, `name`). Uloží se jen HMAC-SHA256 hodnoty s tajným klíčem z `poll_state` (vytvoří ho první
hlas), ne IP, otisk ani účet – ten jen u jednotlivých hlasů s ověřením `login`.

**Tabulky** (`migrations/0016_ddt_polls.sql`): `poll_definitions`, `poll_totals` (anketa + odpověď → počet),
`poll_voters` (anketa + HMAC), `poll_votes` (jednotlivé hlasy, jen s ukládáním `records`), `poll_state`. Hlas = jeden
`INSERT … ON CONFLICT DO NOTHING` do `poll_voters` (souběžné hlasy téhož hlasujícího projde jen jeden) a `batch` se součty.

**Nastavení (jednou):** export a push (migraci 0016 aplikuje workflow), v Nastavení Cloudflare **Opravit přesměrování**
(`/api/dashboard/polls` je v `ADMIN_API_PATHS`; `/api/polls` tam není – hlasuje se jen na vlastní doméně).
Testy: `cd .site-checks && node --test polls.test.mjs` (D1 v paměti přes `node:sqlite`).

## Objednávky e-shopu – [2026-12-23]

Košík a objednávka bez registrace na statickém webu (README šablony, sekce „E-shop: prodej“). Zboží, ceny, doprava, platby
a texty jsou v `shop-catalog.json` v kořeni webu – vytváří ho export a Function ho čte z téhož nasazení (`env.ASSETS`).

| Trasa | Co dělá |
|---|---|
| `POST /api/orders` | **pro zákazníka**, bez tokenu, jen z hlavní adresy webu (`CANONICAL_ORIGINS`) a jejích stránek (`Origin`). Tělo JSON, nejvýš 32 KiB, `action`: `create` (nová objednávka), `status` (stav podle tajného tokenu), `withdraw` (odstoupení od smlouvy) |
| `POST /api/dashboard/orders` | **pro WordPress**: token se scope `ddt-shop-orders`, platnost 5 minut. `action`: `overview`, `detail`, `update`, `resend`, `anonymize`, `delete`, `status`, `settings`, `test-email`. Všechno je POST, aby hledané jméno nebo e-mail nebyly v adrese a v logách |

**`create`:** `{ action, key, items: [ { id, quantity } ], delivery, payment, customer: { name, email, phone, street, city,
postcode, country, billing }, note, terms: true, total, website: '' }` → 201 `{ version, token, number, order, bank }`.
`key` = UUID odeslání: se stejným klíčem podruhé vrátí 200 a tutéž objednávku. `total` = částka v haléřích / centech,
kterou zákazník viděl; ceny z prohlížeče se nepoužijí. `website` je pole skryté lidem, vyplněné = robot (400).

**`status`:** `{ action, token }` → `{ version, order, bank, mailed }`; `mailed` = potvrzení odešlo, nebo (do 2 minut od
objednávky, s nastavenou službou i klíčem) ještě může odejít. **`withdraw`:** `{ action, token, name, email, scope }`.

| Kód chyby | HTTP | Kdy |
|---|---|---|
| `price-changed` | 409 | zákazník viděl jinou částku; nová je v `total` |
| `unavailable` | 409 | zboží už není v prodeji, ID v `products` |
| `invalid-delivery`, `invalid-payment` | 409 | není v nabídce, nevozí do země nebo k sobě nepatří |
| `empty-cart`, `invalid-request`, `terms-required` | 400 | prázdný košík, neplatné tělo, chybí souhlas s podmínkami |
| `invalid-customer` | 400 | chybná pole jsou ve `fields` |
| `too-many-orders` | 429 | víc než 5 objednávek za 10 minut nebo 20 za den z jedné IP adresy |
| `shop-closed` | 503 | nasazený web nemá katalog, nebo je prodej vypnutý (`open: false`) |
| `order-not-found`, `withdrawal-closed` | 404, 409 | neznámý token; odstoupit už nejde |
| `wrong-host`, `forbidden-origin` | 403 | jiná než hlavní adresa webu; stránka z jiného webu |

**Tabulky** (`migrations/0017_ddt_orders.sql`): `shop_orders`, `shop_order_items` (název a cena v době objednávky),
`shop_order_events` (historie bez osobních údajů), `shop_order_series` (poslední číslo řady), `shop_order_attempts`
(omezení počtu; místo IP adresy jen HMAC-SHA256, po dni se maže) a `shop_state` (nastavení e-mailů bez klíčů, klíč HMAC).
**Osobní údaje zákazníků jsou jen v `shop_orders`.** `anonymize` jde u vyřízené nebo zrušené objednávky, `delete` jen
u zrušené; automatické mazání řídí „Smazat osobní údaje“ v Nastavení prodeje. `update` posílá
`updatedAt` naposledy načtené objednávky; když se mezitím změnila, odpoví 409 `order-changed`. Záloha databáze (`wrangler d1 export`)
osobní údaje obsahuje – do repozitáře nepatří.

**E-maily** (`functions/_lib/shop-email.js`) odchází po odpovědi (`waitUntil`). Chyba objednávku nezruší, zapíše se do
historie a potvrzení jde poslat znovu z WordPressu. Služba se vybírá v Nastavení prodeje:

| Služba | Tajná proměnná | Poznámka |
|---|---|---|
| `cloudflare` | `EMAIL_SENDING_API_TOKEN` | Workers Free posílá jen na adresy ověřené v účtu, pro zákazníky je potřeba Workers Paid |
| `resend`, `brevo` | `SHOP_EMAIL_API_KEY` | jeden klíč vybrané služby |
| `none` | – | bez e-mailů, zákazník má jen stránku objednávky |

Doména odesílatele musí být u služby ověřená (SPF, DKIM). Oznámení vlastníkovi má číslo objednávky a zboží, ne údaje
zákazníka; jde na e-mail z Nastavení prodeje a volitelně i cestou oznámení o přijatých souborech.

**Nastavení (jednou):** v E-shop → Nastavení prodeje vyplnit, co chybí, a zapnout prodej; přidat tajnou proměnnou; export
a push (migraci 0017 aplikuje workflow); v Nastavení Cloudflare **Opravit přesměrování** (`/api/dashboard/orders` je
v `ADMIN_API_PATHS`; `/api/orders` tam není – objednává se jen na vlastní doméně); nakonec **Poslat nastavení na
Cloudflare** a **Poslat zkušební e-mail**.
Testy: `cd .site-checks && node --test orders.test.mjs` (D1 v paměti přes `node:sqlite`, podvržené služby e-mailů).

## Expedice objednávek – [2026-12-24]

Předávání objednávek e-shopu skladové službě (README šablony, sekce „E-shop: expedice skladem“). První službou je Shipmall:
SOAP 1.1 podle [WSDL verze 1.27](https://elogist.shipmall.cz/api/soap?wsdl), přihlášení HTTP Basic. Služba sama nic
neoznamuje, ptá se jí web.

| Soubor | Co v něm je |
|---|---|
| `functions/_lib/shop-fulfilment.js` | nastavení, zásoby a výdejní místa v D1; používá ho objednávka, sám nic neposílá |
| `functions/_lib/shop-fulfilment-run.js` | fronta předání, zrušení, synchronizace |
| `functions/_lib/shop-shipmall.js` | jediné místo, které zná API Shipmallu. Další služba = soubor se stejnými operacemi a zápis do `SERVICES` |

| Trasa | Co dělá |
|---|---|
| `POST /api/orders` | navíc `action`: `stock` `{ items: [ ID ] }` → `{ stock: { ID: počet nebo null } }` (nejvýš 50, `null` = neomezeně nebo se nepočítá) a `branches` `{ delivery, search }` → `{ branches, more }` (od dvou znaků, nejvýš 20 míst). `create` přijímá `branch` = ID výdejního místa |
| `POST /api/dashboard/orders` | navíc `action`: `fulfil`, `fulfil-cancel`, `fulfilment-check`, `fulfilment-statuses`, `fulfilment-sync`, `fulfilment-stock`, `fulfilment-products` (parametry v hlavičce `orders-admin.js`) |
| `POST /api/shop-fulfilment` | jeden kousek synchronizace, **bez tokenu**, jen na hlavní adrese webu. Neříká nic o objednávkách; volá ji workflow, dokud odpověď má `more` |

**Kdy se objednávka předá:** doprava má dopravce, je zaplacená nebo na dobírku, není zrušená a vznikla po zapnutí
automatického předávání. Hned po objednávce nebo po označení platby, jinak tlačítkem. Neúspěch se zkouší znovu po 5, 15
a 60 minutách a pak po 2, 4 a 6 hodinách, nejvýš třicetkrát. Když odpověď nepřišla, Function se nejdřív zeptá, jestli
objednávku služba už nemá. Odmítnuté přihlášení zastaví volání na 30 minut, aby se účet nezablokoval; úspěšná kontrola spojení
nebo nové nastavení je hned uvolní.

**Synchronizace** po kouscích, aby se vešla do limitů Cloudflare:

| Co | Jak často |
|---|---|
| předání z fronty | při každém volání, nejvýš 3 objednávky |
| zásoby (jen s volbou „Expedice i sklad“) | změny po 10 minutách, celý sklad jednou za den |
| stavy zásilek | po 15 minutách |
| vybrané dobírky | po 6 hodinách |
| výdejní místa (jen dopravy na výdejní místo) | po 3 dnech |

Spouští ji provoz webu, workflow `.github/workflows/shop-fulfilment.yml` každé dvě hodiny
(`.site-checks/shop-fulfilment-sync.mjs`) a tlačítko ve WordPressu. Naráz běží jen jedna.

**Tabulky** (`migrations/0018_ddt_shop_fulfilment.sql`): `shop_fulfilments` (předání a stav ve skladu), `shop_stock`,
`shop_branches`, `shop_fulfilment_statuses`; stav synchronizace je v `shop_state`. Osobní údaje v nich nejsou.

| Kód chyby | HTTP | Kdy |
|---|---|---|
| `out-of-stock` | 409 | tolik kusů není; volné počty jsou ve `stock` |
| `invalid-branch` | 409 | výdejní místo chybí, zmizelo nebo je v jiné zemi |

**Co popis API neříká** a jak se s tím počítá: kód úspěchu (přijetí = odpověď obsahuje `deliveryOrderStatus`), názvy stavů
(ukládají se, jak přijdou, význam se nastaví ve WordPressu) a hodnota, která objednávku zruší (nastavení „Stav pro zrušení“).

**Nastavení (jednou):** tajné proměnné `SHIPMALL_LOGIN` a `SHIPMALL_PASSWORD`, export a push (migraci 0018 aplikuje workflow),
pak v Nastavení prodeje **Poslat nastavení na Cloudflare** a **Zkontrolovat spojení**. Přihlašovací údaje jdou jen na domény
`shipmall.cz`, `shipmall.eu` a `comgate.cz`.
Testy: `cd .site-checks && node --test fulfilment.test.mjs` (D1 v paměti, napodobenina Shipmallu `shipmall-fixture.mjs`; skutečnou
službu nevolají).

## Bing Webmaster Tools – [2026-12-23]

`/api/dashboard/bing-webmaster` (`functions/api/dashboard/bing-webmaster.js`, logika `functions/_lib/bing-webmaster.js`)
čte a ovládá Bing Webmaster Tools pro WordPress: nástroj Nástroje → Bing Webmaster Tools a část Vyhledávání Bing stránky
Analytická data (README šablony, sekce „Bing Webmaster Tools“). API Bingu
(`https://ssl.bing.com/webmaster/api.svc/json/<Metoda>?apikey=…`, [metody](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi))
chce jen API klíč – je v tajné proměnné `BING_WEBMASTER_API_KEY`, WordPress ani prohlížeč ho nemají. API nemá CORS,
proto Pages Function. Index Bingu používají i DuckDuckGo, Ecosia a Yahoo.

- `GET` s tokenem WordPressu (scope `ddt-dashboard`, jako ostatní `/api/dashboard…`; web v údaji `bingWebmaster`,
  adresa tak, jak je v Bing Webmaster Tools): weby účtu (`GetUserSites` – i ověřovací kód `AuthenticationCode`),
  u ověřeného webu prokliky a zobrazení po dnech (`GetRankAndTrafficStats`), procházení a index po dnech
  (`GetCrawlStats`, 6 měsíců), nejčastější dotazy a stránky za 7, 30, 90 a 365 dní (`GetQueryStats`, `GetPageStats` –
  Bing je počítá po týdnech; 50 položek), sitemapy (`GetFeeds`) a adresy s chybami procházení (`GetCrawlIssues`, 200).
  **7 dotazů na API Bingu** (weby + 6 částí souběžně). Chyba jedné části nezastaví ostatní (`{ error }` v části); web,
  který v účtu není nebo není ověřený, vrátí jen `bing.error` (`bing-site-missing` / `bing-site-unverified`), weby
  účtu a stav webu. Data `/Date(ms-0700)/` převádí na dny tak, jak je počítá Bing.
- `POST` jen s tokenem pro akci (scope `ddt-bing-webmaster`, platí nejvýš 2 minuty, vydává ho WordPress
  `admin-ajax.php?action=ddtBingWebmasterToken`): co udělat, je v údaji `bingAction` tokenu (`{ kind, url }`), tělo
  požadavku se nečte. `add-site` a `verify-site` (jen web z tokenu; vrátí weby účtu, u ověření `verified`),
  `submit-feed` a `remove-feed` (adresa musí patřit webu, vrátí nový seznam sitemap), `url-info` (`GetUrlInfo`;
  adresu, kterou Bing nezná, vrátí jako `{ found: false }`). Nejvýš 2 dotazy na Bing. Chyba Bingu = 502 s kódem.
- Kódy chyb (`ERRORS` v `functions/_lib/bing-webmaster.js`, podle `ErrorCode` Bingu): `bing-key-missing`,
  `bing-key-invalid` (tvar hodnoty – uvozovky, mezery, adresa, jiné znaky, krátká; nebo ErrorCode 3), `bing-throttled`
  (4, 5), `bing-user-blocked` (6), `bing-invalid-url` (7, 8), `bing-site-missing`, `bing-site-unverified`,
  `bing-site-access` (11, 13, 14), `bing-deprecated` (16), `bing-api`, `bing-no-site`, `no-action`. Popis chybně vloženého
  klíče neobsahuje nic z hodnoty (jde s odpovědí do databáze WordPressu a do gitu), jen délku.

**Nastavení (jednou):**

1. [Bing Webmaster Tools](https://www.bing.com/webmasters/) → Settings → API Access → **API Key** → Generate
   ([návod Microsoftu](https://learn.microsoft.com/en-us/bingwebmaster/getting-access)).
2. Klíč do tajné proměnné `BING_WEBMASTER_API_KEY`: Settings → Variables and Secrets → Add → Secret (jen klíč, bez
   uvozovek), nebo `npx wrangler@4.177.0 pages secret put BING_WEBMASTER_API_KEY --project-name <projekt>` (klíč je jeden
   řádek, výzva ho vezme celý). Pak nové nasazení (export a push, nebo Re-run all jobs).
3. Ve WordPressu v Nastavení Cloudflare **Opravit přesměrování** – cesta je v `ADMIN_API_PATHS`
   (`functions/_lib/zone-settings.js`), jinak by ji pravidlo přesměrování `*.pages.dev` poslalo na vlastní doménu.
4. Web do Bingu: import z Google Search Console (Bing ho ověří sám), nebo v nástroji WordPressu **Přidat web do Bingu**
   → **Uložit kód pro BingSiteAuth.xml** → export a push → **Ověřit**.

**Ověřovací soubor `BingSiteAuth.xml`**: export ho dá do kořene webu s kódem z WordPressu (`<?xml version="1.0"?>`,
`<users>`, `<user>KÓD</user>`, `</users>`). Na rozdíl od `google….html` ho Cloudflare Pages nepřesměrovává, takže
`_redirects` nepotřebuje. Soubor musí zůstat i po ověření. `check-site.php` ho kontroluje jako ostatní XML v kořeni.

Testy: `cd .site-checks && node --test bing-webmaster.test.mjs` (API Bingu podvržené přes `fetch`).

## Nastavení zóny z WordPressu – [2026-11-27]

`GET /api/zone-settings` a `POST /api/zone-settings` (`functions/api/zone-settings.js`, logika
`functions/_lib/zone-settings.js`) používá nástroj **Nástroje → Nastavení Cloudflare** ve WordPressu: stav a přepínání
voleb zóny vlastní domény projektu ([2026-12-04] i omezení počtu požadavků na API a přesměrování `.pages.dev`,
[2026-12-08] bezpečnostní hlavičky `Strict-Transport-Security`, `frame-ancestors` a `Permissions-Policy`,
[2026-12-09] e-mail na doméně přes Cloudflare Email Routing, [2026-12-18] sken zabezpečení Security Insights a jeho
nálezy) –
režim Pod útokem, kontrola integrity prohlížeče, platnost ověření, Bot Fight Mode,
blokování AI robotů, AI Labyrinth, vlastní pravidla WAF proti pingbackům (`ddt-block-pingback-verification`: User-Agent
„verifying pingback from“, `ddt-block-xmlrpc`: `/xmlrpc.php` a `/wp-trackback.php`), vývojový režim, Always Online,
vyčištění celé mezipaměti, HTTPS a TLS, Email Address Obfuscation, Rocket Loader, Hotlink Protection. Režim šifrování
SSL/TLS jen čte.

- `GET` s tokenem WordPressu (`scope` = `ddt-zone-settings`, token nástěnky tu neplatí) vrátí stav voleb ve všech
  zónách vlastních domén projektu (zónu najde podle `zone_tag` domény, jako `/api/dashboard/traffic`). Bez paměti.
- `POST` provede **jen změnu z tokenu** (`change = { zone, setting, value }`, tělo požadavku se nečte; token pro změnu
  platí nejvýš 5 minut, WordPress dává 2). Funkce ji ověří proti svému seznamu `SETTINGS` (`security_level` = `off` ani
  `ssl` nedovolí) a zkontroluje, že zóna patří vlastní doméně projektu. Vrátí hodnotu před změnou a po ní.
- Pravidla WAF se při prvním zapnutí založí (sada fáze `http_request_firewall_custom` se vytvoří jen tehdy, když zóna
  žádnou nemá – jinak se pravidlo přidá na konec), pak se jen zapínají a vypínají; výraz upravený v administraci
  Cloudflare zůstane. Bezplatný tarif: 5 vlastních pravidel na zónu.
- Bot management se mění PUT se všemi stávajícími poli bezplatného tarifu (`BOT_MANAGEMENT_FIELDS`).
- [2026-12-04] **Omezení počtu požadavků na API** (`api_rate_limit`, hodnota `cesty;počet;doba;blokace`, např.
  `upload,auth;30;10;10`): jedno pravidlo fáze `http_ratelimit` (`ref` `ddt-api-rate-limit`, akce `block`, počítá
  `ip.src` + `cf.colo.id`). Doby podle tarifu zóny (`RATE_LIMIT_PLANS`, z `plan.legacy_id`). Když tarif nemá volné
  pravidlo, nahradí jen pravidlo z `change.replace` v tokenu, jinak 409 `rule-limit`. Vypnutí = `enabled: false`.
- [2026-12-04] **Přesměrování `.pages.dev`** (`pages_dev_redirect`): Bulk Redirect účtu – seznam `ddt_pages_<projekt>`
  (položka `<projekt>.pages.dev/` → `https://<doména>/`, 301, i subdomény, cesta a dotaz zůstanou) a pravidlo fáze
  `http_request_redirect` účtu (`ref` `ddt-pages-dev-redirect`). Cesty `ADMIN_API_PATHS` (API nástrojů WordPressu,
  které volají `.pages.dev`) výraz vynechá – **nové `functions/api/…` pro WordPress do seznamu přidat**, test to hlídá.
  Cílovou doménu dává token WordPressu (`site`), funkce ji přijme jen jako vlastní doménu projektu.
  [2026-12-09] Výraz už založeného pravidla nasazení nezmění: stav vrací `missingPaths` (cesty `ADMIN_API_PATHS`, které
  výraz nevynechává, `redirectMissingPaths()`) a zapnutí (tlačítko „Opravit přesměrování“) takový výraz přepíše na
  `redirectExpression()` – výsledek má `expressionUpdated: true`. Výraz upravený v Cloudflare, který všechna API
  vynechává, zůstane.
- [2026-12-08] **Bezpečnostní hlavičky** – hodnota volby = hodnota hlavičky, vypnuto = `off`, pravidla upravená
  v administraci Cloudflare = `custom` (jen stav, změnit na `custom` nejde). Stejná pravidla hodnot jako PHP
  (`parseHsts()`, `parseFrameAncestors()`, `parsePermissionsPolicy()`) – při změně upravit obě strany.
  - `strict_transport_security`: volba zóny `security_header` (`max-age=N[; includeSubDomains][; preload]`, doby jen
    z `HSTS_MAX_AGES`, `preload` jen s rokem a `includeSubDomains`). PATCH pošle celý objekt
    `strict_transport_security` – `nosniff` zůstane, vypnutí nechá dobu a příznaky (`enabled: false`).
  - `frame_ancestors` a `permissions_policy`: pravidla fáze `http_response_headers_transform` zóny (`ref`
    `ddt-header-frame-ancestors` a `ddt-header-permissions-policy`, výraz `true` = celá zóna, akce `rewrite`).
    `frame-ancestors` přidá **samostatnou** hlavičku `Content-Security-Policy: frame-ancestors …` (operace `add`, CSP
    webu s nonce z `_middleware.js` zůstane, prohlížeč dodrží obě), `Permissions-Policy` hlavičku nastaví (`set`).
    První zapnutí pravidlo založí (sada fáze se vytvoří, jen když zóna žádnou nemá), změna přepíše celé pravidlo,
    vypnutí = `enabled: false`. Pravidlo jiné než z nástroje (jiný výraz, operace, víc hlaviček) = `custom`; cizí
    pravidla se stejnou hlavičkou funkce jen vypíše (`others`).
  - Pravidla zóny platí pro vlastní doménu webu, **ne** pro `<projekt>.pages.dev`.
- [2026-12-09] **E-mail na doméně** (Cloudflare Email Routing). Stejná pravidla hodnot jako PHP (`parseEmailValue()` –
  při změně upravit obě strany), adresy malými písmeny, slova oddělená jednou mezerou:
  - `email_routing` (`on` / `off`): zapnutí `POST /zones/{zóna}/email/routing/dns` (Cloudflare přidá a zamkne MX, SPF
    a DKIM), vypnutí `DELETE …/dns` (MX zmizí, pošta přestane chodit; pravidla a cílové adresy zůstanou). Stav i se
    `status` (`ready`, `unconfigured`, `misconfigured`…) a doménou z nastavení Email Routing (`domain`).
  - `email_subaddressing` (`on` / `off`): `PATCH /zones/{zóna}/email/routing { support_subaddress }`.
  - `email_catch_all`: `off` / `drop` / `forward <cílová adresa>` – `PUT …/rules/catch_all`. Vypnutí nechá akci
    (`enabled: false`). Worker nebo víc cílů = `custom` (jen stav).
  - `email_rules` (vlastní adresy): nová položka `forward <adresa> <cíl>` / `drop <adresa>` – adresa jen na doméně
    zóny (`email-domain`), bez `+` a jen jednou (`email-exists`), pravidlo s názvem `DDT: <adresa>`. Existující položka
    (ID v `change.target` tokenu): `on` / `off` / `drop` / `delete` / `forward <cíl>` – PUT pošle celé pravidlo.
    Seznam po stránkách `EMAIL_PER_PAGE` (50), nejvýš `EMAIL_MAX_PAGES` (5), pak `truncated: true`; catch-all v něm
    není.
  - `email_destinations` (cílové adresy **účtu**, `/accounts/{účet}/email/routing/addresses`): `add <adresa>` (Cloudflare
    pošle odkaz k ověření, výsledek `created: true`), existující položka `delete`. Neověřená cílová adresa u pravidla =
    chyba 2054 → 400 `email-not-verified`.
  - `email_dns`: jen ke čtení – záznamy z `GET …/email/routing/dns`. Veřejné DNS (MX, SPF, DKIM, DMARC) kontroluje
    prohlížeč sám přes DNS over HTTPS, funkce ne.
  - `email_activity`: jen ke čtení – `GET /api/zone-settings?activity=<zóna>` vrátí místo stavu voleb
    `{ activity: { items, from, to, limit } }`: posledních `EMAIL_ACTIVITY_LIMIT` (50) zpráv za `EMAIL_ACTIVITY_DAYS`
    (7) dní z GraphQL `emailRoutingAdaptive` (odesílatel, adresát, první řádek předmětu, stav, akce, SPF/DKIM/DMARC,
    spam). Zóna musí patřit projektu (`foreign-zone`, neplatné ID = `bad-zone`). Funkce zprávy **neukládá**,
    WordPress je nedostane.
- [2026-12-18] Bezpečnostní přehled – Cloudflare Security Insights (API `…/security-center/insights`, ověřeno
  18. 12. 2026):
  - `security_scan`: změna = spuštění skenu na vyžádání `POST /zones/{zóna}/security-center/insights/scans` – hodnota
    `full` (celá zóna, tělo `{}`) nebo jeden typ nálezů (`SECURITY_ISSUE_TYPES`, tělo `{ issue_type }`). Výsledek
    `{ before: '', after: <hodnota>, scanId }`. Cloudflare dovolí 5 skenů na vyžádání za 24 hodin na účet (zóny
    i účet dohromady); odmítnutí s HTTP 429 vrátí funkce jako `scan-quota`. Sken nic nemění, trvá minuty.
  - `security_insights`: jen ke čtení – `GET /api/zone-settings?insights=<zóna>` vrátí místo stavu voleb
    `{ security: { scans: { quota: { available, used }, items: [ { id, startedAt, status } ] }, insights: { items,
    total, truncated, active, bySeverity }, quota, limit } }` (`scans` i `insights` může být `{ error }`). Nálezy
    jsou ty, které nikdo nearchivoval (`dismissed=false`), nejvýš `SECURITY_INSIGHTS_LIMIT` (200), seřazené: aktivní
    před vyřešenými, od nejzávažnějšího. Odkaz „jak opravit“ (`resolveLink`) jen `https://` na `dash.cloudflare.com`,
    `developers.cloudflare.com` nebo `www.cloudflare.com`, jinak `null`. Zóna musí patřit projektu (`foreign-zone`,
    `bad-zone`). Funkce nálezy **neukládá**, WordPress je dostane jen do stránky nástroje.

Nastavení (jednou):

1. API token: My Profile → API Tokens → Create Token → Custom token (**jiný** než `DASHBOARD_API_TOKEN` – tento smí
   měnit nastavení) s oprávněními **Account → Cloudflare Pages → Read**, **Zone → Zone → Read** (nepovinné – název
   a tarif zóny), **Zone → Zone Settings → Edit**, **Zone → Zone WAF → Edit**, **Zone → Bot Management → Edit**,
   **Zone → Cache Purge → Purge**; [2026-12-04] pro přesměrování `.pages.dev` navíc **Account → Account Filter Lists →
   Edit** a **Account → Bulk URL Redirects → Edit**; [2026-12-08] pro hlavičky `frame-ancestors` a `Permissions-Policy`
   **Zone → Transform Rules → Edit** (HSTS stačí Zone Settings; kdyby Cloudflare hlásil chybu oprávnění i tak, přidat
   **Account → Account Rulesets → Read**); [2026-12-09] pro e-mail na doméně **Zone → Email Routing Rules → Edit**
   (vlastní adresy, catch-all), **Account → Email Routing Addresses → Edit** (cílové adresy) a **Zone → Analytics →
   Read** (poslední zprávy; zapnutí, subaddressing a záznamy DNS stačí Zone Settings); [2026-12-18] pro bezpečnostní
   přehled **Zone → Security Center Insights → Edit** (Read stačí jen na čtení nálezů). Account Resources = váš účet,
   Zone Resources = jen zóna domény webu.
2. `npx wrangler@4.177.0 pages secret put ZONE_SETTINGS_API_TOKEN --project-name <projekt>` a nové nasazení.
3. Ve WordPressu vyplněné ID účtu a projekt (jako pro nástěnku).

Chybějící oprávnění se ukáže jen u voleb, kterých se týká. Podrobně: WordPress → Vzhled → O šabloně → návod „Údaje
z Cloudflare na nástěnce“, krok „Nastavení Cloudflare z WordPressu“.

## Účty z D1 ve WordPressu – [2026-12-02]

`GET /api/users` (`functions/api/users.js`, logika `functions/_lib/users.js`) čte stránka **Uživatelé → Uživatelé
z Cloudflare D1** ve WordPressu: seznam účtů z D1 s přístupovými klíči, aby je správce mohl spárovat s účty WordPressu.

- Jen s tokenem WordPressu (`Authorization: Bearer …`, `scope` = `ddt-users`; tokeny nástěnky ani nastavení zóny tu
  neplatí, platí jen pro adresu projektu v `aud`). WordPress ho vydá jen přihlášenému s oprávněním `list_users`.
- Odpověď: `{ version, generatedAt, totals: { users, passkeys, sessions }, limit, truncated, users: [ { id, displayName,
  createdAt, lastUsedAt, sessions, passkeys: [ { id, algorithm, transports, backupEligible, backedUp, createdAt,
  lastUsedAt } ] } ] }` – nejnovější účty první, nejvýš `USERS_LIMIT` (500), `truncated` = další účty se nevešly.
  **Bez** veřejných klíčů, otisků relací a výzev; `sessions` je jen počet platných relací.
- Čte jen přes vazbu `DB` (žádný API token Cloudflare), do D1 nic nezapisuje. CORS `*` bez cookies – přístup hlídá
  jen token.
- Párování je **jen ve WordPressu** (metadata uživatele `ddtPasskeyUserId`, kdo a kdy spároval v `ddtPasskeyLinkedBy`),
  seznam z D1 se ve WordPressu neukládá.
- [2026-12-16] Každý účet má navíc `grants` – povolené aplikace (IndieAuth): `[ { id, clientId, clientName, clientHost,
  scopes, grantedAt, refreshedAt, lastUsedAt, expiresAt } ]` (`grantOf()` v `functions/_lib/indieauth.js`). Když je
  nejde přečíst (chybí migrace 0006 nebo 0009), mají účty `grants: []` a odpověď navíc `grantsError` s textem chyby –
  seznam účtů funguje dál. `version` zůstala.
- [2026-12-16] `POST /api/users` `{ action: "revoke-grant", grant, user }` odvolá povolenou aplikaci účtu (smaže všechny
  tokeny povolení). Jen s tokenem WordPressu se `scope` = `ddt-users-revoke` a údaji `grant` a `grantUser` stejnými jako
  v těle – token vydá WordPress pro jedno povolení oprávněnému `edit_users`, `ddt-users` tu neplatí a naopak.
  Odpověď `{ version, revoked: true }`, neznámé nebo cizí povolení 404 `not-found`. Tohle je jediný zápis
  do D1 z této trasy.

Nastavení: nic navíc – stačí export a nasazení (`WORDPRESS_PUBLIC_KEY` zapisuje export, vazbu `DB` má projekt pro
přihlašování). Lokálně `npx wrangler@4.177.0 pages dev .` – token s `aud` = lokální adresa.

## Content-Security-Policy s nonce – [2026-12-04]

Volba ve WordPressu: **Nastavení → Samostatné části a volby šablony → Statický export – hosting → „Content-Security-Policy
s nonce“** (Vypnuto / Jen hlásit / Vynucovat). Funguje jen s hostingem „GitHub + Cloudflare, web i API na Cloudflare
Pages“ – stránky musí posílat Cloudflare Pages, GitHub Pages hlavičky nastavit neumí.

Se zapnutou volbou export vytvoří:

- `functions/_middleware.js` – pro každou stránku HTML (GET a HEAD) vygeneruje nový náhodný nonce (128 bitů), přidá ho
  atributem `nonce` ke všem `<script>` (i s `src`, import mapám a speculationrules), `<style>` a `<link>` se stylem nebo
  přednačtením (`stylesheet`, `preload`, `modulepreload`) a pošle hlavičku s politikou. Logika je
  ve `functions/_lib/csp-nonce.js` (HTMLRewriter Cloudflare, stránka se upravuje proudově),
- `.github/cloudflare-routes.json` – workflow ho při nasazení zkopíruje do kořene webu jako `_routes.json`. Function pak
  běží jen pro stránky a API: složky a soubory bez stránek (`/wp-content/*`, `/css/*`, `/js/*`, `sitemap…`, `robots.txt`…)
  jsou vynechané, takže se nepočítají do limitu Pages Functions (na tarifu Free 100 000 požadavků denně – každé
  zobrazení stránky je jeden). Nejvýš 100 pravidel (limit Cloudflare). V repozitáři `_routes.json` není, protože
  `wrangler pages dev` 4.168.0 s vlastním `_routes.json` nefungoval ([2026-12-25] 4.177.0 už ano),
- ve `wrangler.toml` proměnné `CSP_NONCE`, `CSP_SCRIPT_ATTRIBUTE_HASHES` a [2027-01-01] `CSP_NONCE_SKIP` (tabulka výše).

Bez volby (nebo s jiným hostingem) export middleware ani pravidla nevytvoří a ty z minulého exportu smaže.

Politika („strict CSP“ podle [web.dev](https://web.dev/articles/strict-csp)):

```
script-src 'nonce-…' 'strict-dynamic' 'unsafe-hashes' 'sha256-…' https: 'unsafe-inline';
style-src 'self' 'nonce-…'; style-src-attr 'unsafe-inline'; object-src 'none'; base-uri 'self'
```

- Skripty: jen s nonce a to, co samy načtou (`'strict-dynamic'` – moduly přes `import()`, skript komentářové služby).
  `https:` a `'unsafe-inline'` jsou jen pro staré prohlížeče, nové je s nonce ignorují.
- `'unsafe-hashes'` s hashi: šablona má u modulů ověřovaných přes SRI obsluhy `onload` / `onerror` v atributech, na ty
  nonce nepůsobí. Bez hashů by se nespustily moduly, které na výsledek načtení čekají (ověřeno v Chrome: 4 porušení
  a nefunkční dialogy).
- Styly: z vlastního webu, cizí a bloky `<style>` jen s nonce. Atributy `style="…"` v obsahu zůstávají povolené.
  [2026-12-18] Cizí styly šablona už nemá, odkaz na Google Fonts (Rubik) je pryč.
- Bez pluginů (`<object>`, `<embed>`) a bez cizího `<base>`.
- [2026-12-23] S proměnnou `BROWSER_REPORTS_ORIGIN` navíc `report-uri https://<doména>/api/browser-reports; report-to
  default` a hlavička `Reporting-Endpoints: default="…"` u stránky (dá ji middleware sám, nečeká na `_headers`) –
  porušení hlásí prohlížeče na `/api/browser-reports` (sekce „Hlášení prohlížečů (Reporting API)“).

**Mezipaměť:** u stránek Function odebere podmínky požadavku (`If-None-Match`, `If-Modified-Since`, `Range`) a z odpovědi
`ETag` a `Last-Modified` – stránka přijde vždy celá s novým nonce (jinak by se po odpovědi 304 potkalo staré tělo
s novou hlavičkou). Obrázky, styly a skripty se dál ověřují přes `ETag` (304).

**`_headers`** (Nástroje → Cache statického webu): Function stránku nevytváří, jen upraví soubor, který vrátí `next()`,
takže pravidla z `_headers` u stránek platí. [2026-12-26] Ověřeno i na Cloudflare (iiic.dev), po každém nasazení je
kontroluje `.site-checks/live-check.mjs`. Dokumentace Cloudflare říká jen, že `_headers` neplatí pro odpovědi, které Function
vytvoří sama.

[2026-12-26] Z hlavičky `Content-Security-Policy` v `_headers` zůstane stránce jen `frame-ancestors` – kdo ji smí vložit do
rámu. Pošle se jako samostatná politika vedle té s nonce a platí i s „Jen hlásit“. Export ji s hodnotou `'none'` dává
stránkám `/povoleni-aplikace/` a `/prihlaseni-k-odpovedi/` (clickjacking). Ostatní direktivy se zahodí: `script-src` nebo
`default-src` bez nonce by zablokovaly skripty a styly stránky.

**Stránky beze změny – [2027-01-01]:** stránka, u které se kontroluje celé HTML (ve WordPressu Nástroje → WAICT → Pravidla pro
jednotlivé stránky), nonce mít nemůže, protože by se při každém načtení lišila. Export její adresu zapíše do
`CSP_NONCE_SKIP` a do `exclude` v `.github/cloudflare-routes.json` a do `_headers` jí dá politiku s otisky skriptů a stylů:

```
script-src 'self' 'sha256-…' 'sha256-…'; style-src 'self' 'sha256-…'; style-src-attr 'unsafe-inline';
object-src 'none'; base-uri 'self'
```

Spustí se jen kód, který ve stránce byl při exportu, a soubory tohoto webu. Middleware ji pozná podle přesné cesty, proto
jsou adresy s diakritikou v `CSP_NONCE_SKIP` dvakrát (`%C5%99` i `%c5%99`). Stránku bez politiky v `_headers` ohlásí
`check-site.php` jako chybu. Po ruční úpravě takové stránky spusťte export znovu, jinak prohlížeč zablokuje kód, který
v politice není.

**Co politika zablokuje** (s „Vynucovat“; s „Jen hlásit“ prohlížeč jen vypíše porušení do konzole):

- skripty, které do stránky vkládá Cloudflare a nemají nonce: automaticky vložený beacon **Web Analytics**, **Rocket
  Loader**, **Email Address Obfuscation**. Web Analytics s volbou „Vynucovat“ vypnout automatické vkládání nebo vložit
  beacon do šablony ručně. Skript detekce botů (JavaScript Detections) si nonce z hlavičky přečte sám,
- styly `<style>`, které vkládá cizí skript bez nonce (např. některé komentářové služby),
- obsluhy událostí v atributech, které na stránky přidá JavaScript (ty export nespočítá).

Doporučený postup: nejdřív **Jen hlásit**, pár dní projít stránky s otevřenou konzolí prohlížeče (hlášení
„Content-Security-Policy-Report-Only“), potom **Vynucovat**.

Lokálně: `npx wrangler@4.177.0 pages dev .` (bez `_routes.json` běží Function pro všechny požadavky, soubory projdou
beze změny). Testy: `cd .site-checks && node --test csp-nonce.test.mjs`.

## Přijímání souborů do R2 – [2026-12-04]

Volba ve WordPressu: **Nastavení → Samostatné části a volby šablony → Statický web – přijímání souborů (Cloudflare
R2)**: **Přijímat soubory přetažením na stránku** (Vypnuto / Jen přihlášení přístupovým klíčem / Kdokoli),
**Cloudflare R2: název bucketu** (prázdné = `ddt-uploads`) a **Největší přijímaný soubor (MB)** (1–100, výchozí 100).
Funguje jen s hostingem „GitHub + Cloudflare, web i API na Cloudflare Pages“ – stránky a API musí být na stejné adrese
(cookie relace, kontrola hlavičky `Origin`, žádný CORS).

Návštěvník přetáhne soubory kamkoli na stránku (jinak je poslat nejde – tlačítko ani `<input type="file">` web nemá)
a v okně uvidí jejich seznam. Modul `js/modules/file-drop-upload.mjs` (dává ho do stránek export) se pak zeptá
`GET /api/upload`, jestli web soubory přijme, a pošle je jeden po druhém `POST /api/upload?name=<název>` (tělo =
soubor, průběh odesílání v okně). `functions/api/upload.js` (logika ve `functions/_lib/upload.js`) soubor proudově uloží
do R2 – Function ho celý nenačítá do paměti.

Jestli se soubory odešlou hned, nebo až po potvrzení v okně, co návštěvník uvidí po dokončení (nic / okno se souhrnem /
oznámení prohlížeče) a jestli smí poslat víc souborů najednou, určují další volby v téže sekci WordPressu ([2026-12-04]
„Po přetažení souborů“, „Po dokončení nahrávání“, „Více souborů najednou“). Export je zapíše jen do nastavení modulu ve
stránkách – `wrangler.toml` ani API se nemění. API přijímá vždy jeden soubor na požadavek, takže „jen jeden soubor
najednou“ hlídá jen modul; počet požadavků omezí pravidlo Rate limiting zóny ([2026-12-04] nastaví ho nástroj „Nastavení
Cloudflare“ ve WordPressu, sekce „Nastavení zóny z WordPressu“). Soubory API přijme jen na hlavní adrese
(`CANONICAL_ORIGINS`), jinak by šlo omezení obejít přes `*.pages.dev`.

**Proč nejvýš 100 MB:** soubor jde přes Pages Function, a tělo požadavku Cloudflare na tarifech Free a Pro pustí nejvýš
100 MB (Business 200 MB, [limity Workers](https://developers.cloudflare.com/workers/platform/limits/)). Větší soubor
odmítne sám Cloudflare (413) dřív, než Function běží. R2 by jedním požadavkem uložilo až 5 GiB, tak velký soubor by ale
musel jít do R2 přímo (presigned URL) – to šablona nedělá. 1 MB = 1 000 000 bajtů.

Se zapnutou volbou export zapíše do `wrangler.toml`:

```toml
[vars]
UPLOAD_ACCESS = "signed-in"      # nebo "anyone"
UPLOAD_MAX_BYTES = "100000000"
UPLOAD_QUOTA_STORAGE_BYTES = "10000000000"   # [2026-12-08] kvóta, 0 = bez limitu
UPLOAD_QUOTA_MONTHLY_BYTES = "0"
UPLOAD_QUOTA_MONTHLY_OPERATIONS = "1000000"
UPLOAD_LINKS_ORIGIN = "https://example.cz"   # [2026-12-31] jen s volbou „Veřejné odkazy na přijaté soubory“

[[r2_buckets]]
binding = "UPLOADS"
bucket_name = "ddt-uploads"
```

Bez volby nic z toho ve `wrangler.toml` není a `/api/upload` odpoví 404 `upload-disabled`.

**Jednou na Cloudflare:**

1. Zapnout R2 na účtu: dashboard → **R2 Object Storage → Overview** (Cloudflare chce i pro bezplatný objem dokončit
   objednávku R2). Bezplatně měsíčně 10 GB úložiště, 1 milion operací třídy A (každý přijatý soubor je jedna) a 10 milionů
   třídy B ([ceník R2](https://developers.cloudflare.com/r2/pricing/)).
2. Bucket založí workflow při nasazení (krok „Bucket R2 pro přijímané soubory“), když ještě neexistuje. API token
   `CLOUDFLARE_API_TOKEN` k tomu potřebuje navíc oprávnění **Account → Workers R2 Storage → Edit**. Bez něj bucket
   založte ručně: `npx wrangler@4.177.0 r2 bucket create ddt-uploads`.
   [2026-12-04] Token bez jakéhokoli oprávnění k R2 neumí bucket ani přečíst – krok pak jen varuje a nasazení pokračuje
   (`wrangler pages deploy` oprávnění k R2 nepotřebuje), existenci bucketu ověřte v dashboardu.
3. S volbou **Kdokoli**: pravidlo Rate limiting pro cestu `/api/upload` – jinak může kdokoli zaplnit bucket. [2026-12-04]
   Nejsnáz ve WordPressu: Nástroje → Nastavení Cloudflare → „Omezení počtu požadavků na API“ (ručně Security → WAF →
   Rate limiting rules). Tarif Free má jedno pravidlo Rate limiting a jen dobu 10 s.
4. [2026-12-08] Pro kvótu nic: tabulky v D1 založí migrace `0002_ddt_upload_quota.sql`, kterou workflow spustí při
   nasazení (`wrangler d1 migrations apply DB --remote`). Dokud neproběhne, API soubory nepřijme (503 `quota-unavailable`).

**Kvóta – [2026-12-08]** (`functions/_lib/upload-quota.js`). Výchozí limity jsou bezplatný objem R2, takže web bez změny
nastavení za R2 nic nezaplatí – pokud na účtu nejsou jiné buckety (bezplatný objem platí pro celý účet, funkce vidí jen
svůj bucket a své operace; pak limity ve WordPressu snižte):

| Limit | Proměnná | Výchozí | Co se počítá |
|---|---|---|---|
| uložená data | `UPLOAD_QUOTA_STORAGE_BYTES` | 10 GB | celý bucket `UPLOADS`, i soubory nahrané jinak |
| přijatá data za měsíc | `UPLOAD_QUOTA_MONTHLY_BYTES` | bez limitu | součet přijatých souborů v kalendářním měsíci UTC (i smazaných) |
| operace třídy A za měsíc | `UPLOAD_QUOTA_MONTHLY_OPERATIONS` | 1 000 000 | zápis souboru = 1 (i nepovedený), stránka výpisu bucketu = 1 |

R2 neúčtuje přenos dat (příchozí ani odchozí), proto je měsíční limit dat ve výchozím stavu vypnutý – hodí se proti
zahlcení s volbou „Kdokoli“ (nahrávání a mazání dokola uložená data nezvětší).

- **Rezervace.** Po kontrole požadavku (Origin, `Content-Length`, velikost, relace) API zarezervuje místo pro soubor
  jedním příkazem `INSERT … SELECT … WHERE` (uložené + rezervované + `Content-Length` ≤ limit u všech tří limitů) v dávce
  s úklidem prošlých rezervací. D1 příkazy provádí jeden po druhém, takže souběžná nahrávání limit nepřekročí. Po
  uložení do R2 se skutečná velikost připíše k obsahu bucketu i k měsíci (`commitUpload()`), po chybě R2 se místo
  uvolní a operace se započítá (`releaseUpload()`). Rezervace spadlého požadavku platí hodinu.
- **Přepočet bucketu** (`countBucket()`): výpis přes vazbu, nejvýš 20 stránek po 1 000 objektech, se zámkem
  (`counting_until`, 60 s). Před prvním nahráním (počítají se i starší soubory), jednou za den a při plném úložišti
  nejvýš jednou za 5 minut (smazané soubory pak uvolní místo). Zápisy dokončené během výpisu zůstanou připočtené
  (`bytes = výpis + MAX(0, bytes − stav před výpisem)`). Větší bucket se spočítá jen částečně (`complete = 0`) a počítadlo
  se pak nesníží pod dosavadní hodnotu.
- **Raději nepřijmout:** bez vazby `DB`, bez tabulek, s nedostupnou D1, se selhaným nebo právě běžícím prvním přepočtem
  API odpoví 503 `quota-unavailable` (`Retry-After: 60`). Když se uložený soubor nepodaří započítat, návštěvník chybu
  nedostane – srovná to příští přepočet.
- **Odpovědi.** `GET /api/upload` má `quota`: `{ storage, monthlyBytes, monthlyOperations, resetsAt }` – kolik do
  limitů zbývá (`null` = limit vypnutý), `resetsAt` = začátek dalšího měsíce v UTC; bez kvóty `quota: null` (pak se
  D1 vůbec neptá). Odmítnutý soubor: 507 `storage-full`, 429 `monthly-transfer-exceeded` / `monthly-uploads-exceeded`
  s `Retry-After` do začátku dalšího měsíce; tělo chyby má `quota` se zbytkem. Modul na webu podle `quota` soubory,
  které se nevejdou, vůbec neposílá.
- **Počítadla** (`upload_storage`, `upload_months`, `upload_reservations`) obsahují jen čísla – žádné názvy souborů ani
  údaje o návštěvnících. Odmítnuté soubory se počítají po měsících (`rejected`), widget Cloudflare ve WordPressu je ukáže
  (`uploadQuota` v `/api/dashboard`).

**Kde jsou přijaté soubory:** bucket není veřejný a žádná adresa API soubory nevydává. Najdete je v dashboardu (R2 →
bucket → Objects), nebo `npx wrangler@4.177.0 r2 object get ddt-uploads/<klíč> --remote --file <soubor>`. Klíč objektu je
`uploads/<RRRR-MM-DD>/<náhodné ID>/<název souboru>` (datum v UTC) – stejně pojmenované soubory se nepřepíšou. Metadata
objektu: typ obsahu (z prohlížeče, neplatný = `application/octet-stream`), `originalName`, `uploadedAt` a u přihlášeného
`userId` a `userName` (účet z D1). IP adresa ani nic dalšího o návštěvníkovi se neukládá. Staré soubory může mazat
pravidlo životního cyklu bucketu (R2 → bucket → Settings → Object lifecycle rules). [2026-12-31] S volbou „Veřejné odkazy
na přijaté soubory“ je soubor i na tajné adrese `/R2/…` (sekce „Odkazy na přijaté soubory“).

**Ochrana:** POST jen s hlavičkou `Origin` téhož webu, s `Content-Length` (bez ní 411) a velikostí do `UPLOAD_MAX_BYTES`
(413). S „jen přihlášení“ platná relace (cookie `__Host-ddt-session`, `functions/_lib/session.js` – stejná jako u API
přihlašování), jinak 401. Název souboru se vyčistí (jen poslední část cesty, bez řídicích znaků a přepínačů směru textu,
bez teček na začátku, nejvýš 200 znaků s příponou).

| Kód chyby | HTTP | Kdy |
|---|---|---|
| `upload-disabled` | 404 | přijímání je vypnuté (`UPLOAD_ACCESS` chybí) |
| `method-not-allowed` | 405 | jiná metoda než GET, HEAD, POST |
| `forbidden-origin` | 403 | POST bez `Origin` nebo z jiného webu |
| `server-misconfigured` | 500 | chybí vazba `UPLOADS` (s „jen přihlášení“ i `DB`) |
| `length-required` | 411 | bez `Content-Length` |
| `empty-file` | 400 | prázdný soubor |
| `file-too-large` | 413 | větší než `UPLOAD_MAX_BYTES` (odpověď má i `maxBytes`) |
| `unauthenticated` | 401 | „jen přihlášení“ bez platné relace |
| `storage-failed` | 502 | R2 soubor neuložilo |
| `storage-full` | 507 | [2026-12-08] soubor by překročil kvótu uložených dat (odpověď má `quota`) |
| `monthly-transfer-exceeded` | 429 | [2026-12-08] soubor by překročil kvótu přijatých dat za měsíc (`quota`, `Retry-After`) |
| `monthly-uploads-exceeded` | 429 | [2026-12-08] kvóta operací R2 třídy A za měsíc je vyčerpaná (`quota`, `Retry-After`) |
| `quota-unavailable` | 503 | [2026-12-08] kvótu nejde ověřit (D1, migrace, přepočet bucketu; `Retry-After: 60`) |
| `server-error` | 500 | jiná nečekaná chyba |

Lokálně: `npx wrangler@4.177.0 pages dev .` (R2 je pak lokální ve složce `.wrangler/`, soubory: `npx wrangler@4.177.0 r2
object get ddt-uploads/<klíč> --local --file <soubor>`; [2026-12-08] lokální D1 pro kvótu: `npx wrangler@4.177.0 d1
migrations apply DB --local`). Testy: `cd .site-checks && node --test file-upload.test.mjs upload-quota.test.mjs`.

## Oznámení o nových souborech – [2026-12-08]

Volba ve WordPressu ve stejné sekci: **Oznámit vlastníkovi webu nový soubor** – Neoznamovat / E-mailem / Notifikací
v prohlížeči / Webhookem, s e-mailem ještě **Oznámení e-mailem: příjemce** a **odesílatel**. Pod volbami je panel
**Oznámení na Cloudflare**, který nastavení posílá do D1. Logika: `functions/_lib/upload-notify.js` (fronta, text
oznámení, odeslání), `functions/_lib/upload-notify-admin.js` (`/api/upload-notify` pro WordPress), tabulky
v `migrations/0003_ddt_upload_notify.sql`.

**Proč D1 a ne `wrangler.toml`:** e-mail příjemce, adresa webhooku (je v ní přístupový token) a odběry notifikací do
repozitáře statického webu nepatří. WordPress během požadavku nic nestahuje (pravidlo šablony), proto nastavení posílá
prohlížeč administrátora: `GET`/`PUT`/`POST https://<projekt>.pages.dev/api/upload-notify` s tokenem podepsaným
WordPressem (Ed25519, stejný klíč a tvar jako `/api/dashboard`, scope `ddt-upload-notify`, platnost 5 minut). Adresa
webhooku se zpátky vrací jen zkrácená (`webhookHint()`), soukromý klíč VAPID vůbec. Cesta je v `ADMIN_API_PATHS`
(`functions/_lib/zone-settings.js`), takže ji přesměrování `*.pages.dev` → vlastní doména nepřesměruje – pravidlo
založené před 2026-12-08 ale až po „Opravit přesměrování“ v nástroji Nastavení Cloudflare (2026-12-09).

| Způsob | Jak se posílá | Co je potřeba |
|---|---|---|
| `email` | REST API Cloudflare Email Sending (`POST /accounts/{účet}/email/sending/send`) – Pages Functions vazbu `send_email` nemají | tajná proměnná `EMAIL_SENDING_API_TOKEN`, příjemce = ověřená cílová adresa účtu, odesílatel na doméně zapnuté v Email Sending |
| `push` | Web Push (RFC 8030, šifrování RFC 8291, VAPID RFC 8292) do prohlížečů, kde ji vlastník povolil v panelu | nic – klíče VAPID funkce vytvoří sama při prvním `GET` |
| `webhook` | `POST` JSON na adresu webhooku, tvar podle služby | adresa `https://` (bez jména a hesla, nejvýš 2 000 znaků) |

Tvar webhooku se pozná z adresy (`webhookFormatOf()`): **Discord** (`discord.com/api/webhooks/…`, Markdown jen kolem
textů webu, zmínky vypnuté), **Slack** (`hooks.slack.com`), **Google Chat** (`chat.googleapis.com`), **Telegram**
(`api.telegram.org/bot<token>/sendMessage?chat_id=<chat>`), **ntfy** (`ntfy.sh/<téma>` – publikuje JSON na kořen
serveru), jinak obecný JSON pro Home Assistant, n8n, Make, Mattermost…:

```json
{ "event": "ddt.upload.files", "test": false, "site": { "name": "…", "url": "…" }, "title": "…", "text": "…",
  "count": 3, "bytes": 1234567, "files": [ { "name": "…", "size": 123, "contentType": "…", "userName": "…",
  "uploadedAt": "2026-12-08T10:00:00.000Z", "url": "https://example.cz/R2/…" } ], "moreFiles": 0,
  "filesUrl": "https://dash.cloudflare.com/…", "linksUrl": "https://wp.example.cz/wp-admin/tools.php?page=…" }
```

[2026-12-31] `url` je tajný odkaz na soubor a `linksUrl` nástroj Přijaté soubory ve WordPressu, bez nich `null` (sekce
„Odkazy na přijaté soubory“).

**Jedno oznámení za dávku.** `/api/upload` po kontrole kvóty zapíše nahrávání do fronty (`trackUpload()`, s vypnutým
oznámením nic – nastavení si funkce pamatuje 30 s, aby kvůli tomu nečetla D1 při každém souboru), po uložení do R2
doplní název, velikost, typ a jméno účtu (`finishUpload()`, po chybě řádek smaže – `abortUpload()`) a v
`context.waitUntil()` po 8 s zkusí oznámení poslat – odpověď návštěvníkovi to nezdrží. Odešle se, až od posledního
souboru uplynulo 8 s a žádný se nenahrává, nejpozději ale 2 minuty od nejstaršího čekajícího souboru. Posílá vždy jen
jeden požadavek (zámek `flushing_until`, 60 s). Oznámení vypíše nejvýš 10 souborů jménem (ostatní počtem), celkovou
velikost a odkaz na R2 v dashboardu. Nepovedené oznámení se zkusí znovu s dalším souborem, soubory z něj zmizí po 24 h.
Chyba se zapíše do `upload_notify` (`last_error`, počítadla) a panel ve WordPressu ji ukáže – nahrávání oznámení nikdy
nezastaví. Bez migrace 0003 se oznámení prostě neposílají.

**Názvy souborů jsou od návštěvníků:** v e-mailu escapované jako HTML (e-mail má i textovou část), v Discordu a Slacku
bez formátování a zmínek, v Google Chatu bez `<…>`, v Telegramu prostý text.

**Notifikace v prohlížeči.** Panel zaregistruje service worker `js/upload-notify-sw.js` šablony (rozsah jen složka
`/js/` šablony ve WordPressu – žádnou stránku neovládá ani necachuje), přihlásí odběr s veřejným klíčem VAPID z
`/api/upload-notify` a pošle ho (`POST { action: 'subscribe' }`). Nejvýš 20 prohlížečů; odběr, který služba push odmítne
jako neplatný (404/410), funkce smaže sama. Notifikace přijde, i když žádná stránka není otevřená – stačí běžící
prohlížeč; služba push ji drží nejvýš 24 h (`TTL`) a nedoručenou nahradí novější (`Topic`).

**Jednou na Cloudflare** (jen pro e-mail; notifikace a webhook nic nepotřebují):

1. Dashboard → **Compute → Email Service → Email Sending → Onboard Domain**: zapnout doménu odesílatele (výchozí
   odesílatel je `noreply@<doména webu>`). Cloudflare přidá záznamy SPF a DKIM, a když doména nemá DMARC, i
   `p=reject` – zkontrolujte, že tím nepřestanou chodit e-maily odesílané odjinud.
2. **Email Routing → Destination addresses**: přidat a potvrdit adresu příjemce. Na tarifu Workers Free jde e-mail
   jen na ověřené adresy účtu (na ně je odesílání zdarma na každém tarifu, [limity](https://developers.cloudflare.com/email-service/platform/limits/)).
3. API token (My Profile → API Tokens → Create Token → Custom) s oprávněním **Account → Email Sending → Edit** uložit
   do projektu Pages jako tajnou proměnnou `EMAIL_SENDING_API_TOKEN` (Settings → Variables and Secrets, typ Secret)
   a znovu nasadit – tajné proměnné dostanou jen nová nasazení.
4. Tabulky založí migrace `0003_ddt_upload_notify.sql` při nasazení (workflow, `wrangler d1 migrations apply DB
   --remote`).
5. Když je zapnuté přesměrování `*.pages.dev` → vlastní doména (Nástroje → Nastavení Cloudflare), uložte ho znovu –
   výjimka pro `/api/upload-notify` se do pravidla dostane až tím.

Chyby API Email Sending převádí `EMAIL_API_HINTS` na srozumitelný text (např. 10208 = příjemce není ověřená cílová
adresa, 10204 = doména odesílatele není v Email Sending). Widget Cloudflare na nástěnce WordPressu ukazuje
`EMAIL_SENDING_API_TOKEN` v „Proměnné a tajné klíče“ (ověří ho přes `tokens/verify`) a varuje, když chybí a oznámení je
e-mailem.

| Kód chyby `/api/upload-notify` | HTTP | Kdy |
|---|---|---|
| `unauthenticated`, `invalid-token`, `expired-token` | 401 | chybí, neplatný nebo prošlý token WordPressu (jako `/api/dashboard`) |
| `server-misconfigured` | 500 | chybí vazba `DB` |
| `not-migrated` / `database` | 503 | migrace 0003 ještě neproběhla / D1 neodpověděla |
| `invalid-request` | 400 | neplatné tělo nebo hodnota (`message` říká která) |
| `too-many-subscriptions` | 409 | víc než 20 prohlížečů s notifikacemi |

Zkušební oznámení (`POST { action: 'test' }`) jde uloženým způsobem, s ID prohlížeče vždy jen notifikací do něj; do
počítadel ani `last_error` se nezapisuje. Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, pak
`npx wrangler@4.177.0 pages dev .`. Testy: `cd .site-checks && node --test upload-notify.test.mjs` (šifrování push ověřené
příkladem z RFC 8291, D1 jako SQLite v paměti).

## Odkazy na přijaté soubory – [2026-12-31]

Volba ve WordPressu ve stejné sekci: **Veřejné odkazy na přijaté soubory** (výchozí vypnuto). Export pak zapíše do
`wrangler.toml` proměnnou `UPLOAD_LINKS_ORIGIN` a každý přijatý soubor dostane hned po uložení do R2 tajnou adresu
`https://<doména webu>/R2/<token>/<název souboru>`. Otevře ho na ní každý, kdo ji zná, bez přihlášení.

| Trasa | K čemu |
|---|---|
| `GET`, `HEAD /R2/<token>/<název>` | vydá soubor (`functions/_lib/upload-links.js`): celý, část podle `Range` (206, 416), 304 podle `ETag`. Neznámý i zrušený odkaz a smazaný soubor = 404, jiný název v adrese = 302 na správný, `*.pages.dev` = 302 na hlavní adresu, bez D1 nebo R2 = 503 |
| `GET /api/dashboard/uploads?offset=0` | pro WordPress: token se scope `ddt-upload-links` (platnost nejvýš 10 minut) → `{ version, generatedAt, links: { active, origin }, files: [ { key, name, size, contentType, uploadedAt, userName, link: { url, createdAt } } ], offset, pageSize, total, since }` od nejnovějšího souboru; `link` je `null`, když soubor odkaz nemá |
| `POST /api/dashboard/uploads` | pro WordPress se stejným tokenem: `{ action: 'create', key }` vytvoří odkaz, nebo vymění dosavadní za nový, `{ action: 'revoke', key }` ho zruší (soubor zůstane) |

- **Token** je 128 náhodných bitů (32 šestnáctkových znaků), ne otisk souboru – spočítat ho nejde ani tomu, kdo má stejný
  soubor. V D1 (`upload_links`) má soubor nejvýš jeden řádek: výměna odkazu mu změní token, zrušení ho smaže.
- **Odkaz vzniká před odpovědí** `/api/upload` (`linkUploadedFile()`), takže platí hned. Chyba D1 nebo chybějící migrace
  přijetí souboru nezastaví, odkaz pak jde vytvořit ve WordPressu.
- **Odesílatel ho nedostane:** odpověď `/api/upload` ho neobsahuje. Soubory může podle nastavení posílat kdokoli a web by
  se jinak stal anonymním úložištěm. Adresu ukáže nástroj Nástroje → Přijaté soubory a je v oznámení o novém souboru.
- **Soubory jsou od cizích lidí** a vydává je doména, na které běží přihlašování. Prohlížeč proto zobrazí jen obrázky,
  PDF, zvuk, video a prostý text (`INLINE_TYPES`), ostatní včetně HTML a SVG jen stáhne. Každá odpověď má
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy` se `sandbox`, `X-Robots-Tag: noindex, nofollow, noarchive`
  a `Referrer-Policy: no-referrer`. Middleware s nonce (`csp-nonce.js`) odpovědi `/R2/` nemění.
- **Zrušený odkaz přestane platit hned:** `Cache-Control: private, no-cache` – nic nezůstane v síti Cloudflare a prohlížeč
  se vždy zeptá.
- **Vypnutá volba:** všechny odkazy odpoví 404, řádky v D1 zůstanou a po zapnutí platí stejné adresy.
- **Statistiky a hlášení:** tajné adresy se vynechávají z návštěvnosti (`dashboard-referrers.js`), v bezpečnostních
  událostech (`dashboard-security.js`) a hlášeních prohlížečů (`browser-reports.js`) z nich zůstane `/R2/…`.
- **R2:** otevření souboru je operace třídy B (zdarma 10 milionů měsíčně), načtení seznamu ve WordPressu operace třídy A
  na každých 1 000 souborů (do kvóty se počítá). Nad 5 000 souborů seznam ukáže jen posledních 30 dní.

**Jednou na Cloudflare:** migraci `0019_ddt_upload_links.sql` spustí workflow při nasazení. S přesměrováním `*.pages.dev` →
vlastní doména pak v Nastavení Cloudflare **Opravit přesměrování** (`/api/dashboard/uploads` je v `ADMIN_API_PATHS`; `/R2/`
tam není – soubory se vydávají jen na hlavní adrese). Adresu nástroje do oznámení (`upload_notify.links_url`) pošle
WordPress v tokenu, až se nástroj poprvé otevře.

| Kód chyby `/api/dashboard/uploads` | HTTP | Kdy |
|---|---|---|
| `unauthenticated`, `invalid-token`, `expired-token` | 401 | chybí, neplatný nebo prošlý token WordPressu (jako `/api/dashboard`) |
| `not-configured` | 503 | nasazení nemá vazbu `UPLOADS` (přijímání souborů je vypnuté) |
| `not-migrated` / `database` | 503 | migrace 0019 ještě neproběhla / D1 neodpověděla |
| `bucket` | 502 | R2 neodpovědělo |
| `invalid-request` | 400 | neznámá akce nebo neplatný klíč souboru |
| `file-missing` | 404 | soubor už v bucketu není |
| `links-off` | 409 | odkazy jsou v nasazené verzi vypnuté |

Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, pak `npx wrangler@4.177.0 pages dev .` (soubory vydá na
`http://127.0.0.1:8788/R2/…`). Testy: `cd .site-checks && node --test upload-links.test.mjs`.

## Fediverzum (ActivityPub) – [2026-12-10]

Volby ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce **Statický web – fediverzum (ActivityPub)**
(účet zapnout, jméno, typ, nabízet v adresáři, veřejný klíč). Web pak má jeden účet `@jméno@doména` (výchozí jméno `web`),
který jde sledovat z Mastodonu a dalších serverů fediverza; nové články dostanou sledující do časové osy. Mastodon
u typu `Article` ukáže titulek, výňatek a odkaz na web (celý text zůstává na webu).

**Statické soubory z exportu** (bez Functions, `\FUNCTIONS\ACTIVITYPUB` v šabloně): profil `activitypub/actor.json`
(jeho adresa je ID účtu), články `activitypub/objects/<ID příspěvku>.json` (smazaný nebo skrytý článek = `Tombstone`),
`outbox.json` (posledních 20 článků), `following.json`, `nodeinfo.json`, seznam pro rozesílání `delivery.json`,
`/.well-known/webfinger` a `/.well-known/nodeinfo` (nástroj Soubory .well-known je ukazuje v části „Soubory z dalších
nastavení šablony“), bloky v `_headers` s typem `application/activity+json` (Mastodon jiný nepřijme) a CORS, na úvodní
stránce `<link rel="me">` (ověřený odkaz „Web“ v profilu) a `<link rel="alternate">`, u článků
`<meta name="fediverse:creator">` (Mastodon 4.3+ ukáže účet jako autora v náhledu odkazu) a ve `wrangler.toml`
proměnnou `ACTIVITYPUB_ACTOR`. Jen s hostingem „web i API na Cloudflare Pages“ a s webem na `https://` v kořeni domény.

**Functions** (tabulky v `migrations/0004_ddt_activitypub.sql`):

| Trasa | Co dělá |
|---|---|
| `POST /api/activitypub/inbox` | schránka účtu i sdílená schránka: ověří podpis HTTP; Follow → sledující a Accept, Undo, Delete, Update profilu; odpovědi na články, oblíbení a sdílení uloží do `ap_interactions`. Odpověď 202, chyba podpisu 401, chybějící migrace 503 (server zkusí znovu) |
| `GET /api/activitypub/followers` | kolekce sledujících – jen počet (`totalItems`), seznam účtů web nevydává |
| `POST /api/activitypub/deliver` | rozesílání (jen s tokenem `ACTIVITYPUB_DELIVERY_TOKEN`): porovná `delivery.json` nasazeného webu s D1, sledujícím pošle Create / Update / Delete a doručí frontu |
| `GET /api/activitypub-comments` | [2026-12-10] odpovědi z `ap_interactions` pro komentáře WordPressu – jen s tokenem WordPressu (scope `ddt-activitypub-comments`), část „Pro WordPress“ níže |
| `GET /api/dashboard/activitypub` | [2026-12-10] počty pro widget „Fediverzum“ na nástěnce a stránku Analytická data – token nástěnky (scope `ddt-dashboard`) |

### Jednorázové nastavení

1. Klíče: v repozitáři statického webu `node .site-checks/activitypub-keygen.mjs` – vypíše veřejný klíč, soukromý klíč
   a token rozesílání (nikam je neukládá).
2. WordPress: veřejný klíč do **Fediverzum: veřejný klíč (PEM)**, případně jméno účtu, pak zapnout **Účet webu
   ve fediverzu** a uložit. Stav pod volbou řekne, co chybí (hosting, adresa webu, klíč). Soukromý klíč ani token do
   WordPressu nepatří – jeho databáze jde do gitu.
3. Cloudflare Pages: tajné proměnné `ACTIVITYPUB_PRIVATE_KEY` a `ACTIVITYPUB_DELIVERY_TOKEN` (Workers & Pages → projekt →
   Settings → Variables and Secrets → Add, typ Secret, prostředí Production – nebo `npx wrangler@4.177.0 pages secret put …`,
   na výzvu vložit soukromý klíč jako jeden řádek, který keygen vypíše). Tajná proměnná platí až pro další nasazení.
4. GitHub: tajemství repozitáře `ACTIVITYPUB_DELIVERY_TOKEN` se stejnou hodnotou (Settings → Secrets and variables →
   Actions).
5. Export a push: workflow nasadí web i Functions, provede migraci 0004 a po něm workflow **Fediverzum – rozesílání**
   zapíše stav článků (první běh nic neposílá – stávající články by noví sledující dostali všechny najednou).
6. Zkouška: na Mastodonu vyhledat `@jméno@doména` → Sledovat. Zelenou fajfku u odkazu „Web“ Mastodon ověří, když profil
   znovu načte (při změně profilu, jinak do několika dní).

**Ochrana zóny Cloudflare:** výzvy (Bot Fight Mode, režim Pod útokem, Browser Integrity Check, Managed Challenge
z pravidel WAF) servery fediverza nevyřeší – doručování a stahování profilu pak selhává. Bot Fight Mode na tarifu Free jde
jen vypnout (pravidlem ho vynechat nejde), Super Bot Fight Mode (Pro a vyšší) a vlastní pravidla jdou pro
`/api/activitypub/`, `/activitypub/` a `/.well-known/` vynechat pravidlem Skip. Rate limiting z nástroje Nastavení
Cloudflare s cestou „celé API“ počítá i doručování z velkých serverů (posílají z několika adres) – Mastodon po 429
zkusí doručit znovu, s fediverzem je ale lepší volba „přijímání souborů a přihlašování“.

### Jak to funguje

- Podpisy HTTP (`functions/_lib/http-signature.js`): draft-cavage s `rsa-sha256`, hlavička `Digest` (SHA-256), čas
  12 hodin zpět a 1 hodinu dopředu. Profily cizích účtů se stahují podepsaným GET (servery s „authorized fetch“ jinak
  neodpoví), klíč se uloží do `ap_actors` na 7 dní; podpis, který s uloženým klíčem nesedí, profil stáhne znovu
  (výměna klíče). Starší klíče „RSA PUBLIC KEY“ (PKCS#1) projdou také.
- Schránka: Follow se přijímá automaticky (`manuallyApprovesFollowers: false`), Accept jde hned po odpovědi
  (`waitUntil`); nepovede-li se, doručí ho rozesílání. Delete neznámého účtu se přijme bez stahování profilu (servery je
  posílají hromadně a profil už neexistuje). Smazaný účet zmizí ze sledujících i s obsahem svých reakcí.
- Rozesílání: verze článku = čas poslední úpravy (Update jde jen po skutečné úpravě, ne po změně šablony), profil se
  pozná podle otisku `actor.json`. Delete jen pro články, které export uvede jako smazané – článek, který z `delivery.json`
  jen zmizí (pokažený export), se u sledujících nemaže. Jedna aktivita jde na server jednou (sdílená schránka).
  Na jedno volání 5 změn a 5 doručení (bezplatný tarif: 50 podrequestů, 50 dotazů D1 a ~10 ms CPU, podpis RSA stojí asi
  1 ms) – skript workflow volá znovu, dokud fronta není prázdná, nejvýš 40×. Nedoručené se opakuje za 5, 10, 20… minut
  (nejvýš 24 hodin, plánovaný běh každé 2 hodiny) a po 8 pokusech zahodí; odpověď 4xx kromě 401, 408 a 429 hned.
- Reakce (`ap_interactions`): odpovědi na článek nebo na už uloženou odpověď, oblíbení a sdílení článku a jejich
  Update / Delete / Undo. Ukládá se viditelnost (`public` / `unlisted` / `private` – neveřejné na web nepatří) a obsah tak,
  jak přišel (HTML nevyčištěné). [2026-12-10] Do WordPressu je vydává `/api/activitypub-comments` (část „Pro WordPress“
  níže), HTML čistí WordPress.
- Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, tajné hodnoty do `.dev.vars`, pak
  `npx wrangler@4.177.0 pages dev .` – schránka a rozesílání odpovídají jen na doméně účtu nebo na `localhost`. Testy:
  `cd .site-checks && node --test activitypub.test.mjs`.

**Omezení:** změna domény = nový účet (sledující nepřejdou; web umí `Move` jen přijmout – [2026-12-17] za přestěhovaným účtem přejde a sledující
z dřívějšího účtu na jiném serveru převezme, sám se odstěhovat neumí); změna jména účet zachová
(ID je adresa profilu), hledání podle starého jména ale přestane fungovat. Smazaný článek
zveřejněný znovu: Mastodon si smazané ID pamatuje a nový Create nemusí přijmout. Bez přímých zpráv, bez zmínek mimo
vlákna článků, web nikoho nesleduje ([2026-12-16] obojí jde s přihlášením z aplikací pro Mastodon, sekce níže). Podpisy RFC 9421 a klíče Ed25519 zatím ne (Mastodon je serverům, které je
neohlásí, neposílá). Ověřeno testy s podvrženými servery a v `wrangler pages dev` (workerd, lokální D1); se skutečným
Mastodonem a na produkčním Cloudflare zatím ne.

### Pro WordPress: komentáře a nástěnka – [2026-12-10]

Obě trasy volá prohlížeč administrátora (WordPress během požadavku nic nestahuje) s tokenem podepsaným WordPressem
(JWT EdDSA, ověření jako u `/api/dashboard` v `functions/_lib/dashboard.js`), bez cookies a bez Referer. Odpověď má
`Access-Control-Allow-Origin: *` a `Cache-Control: no-store`; bez zapnutého fediverza (`ACTIVITYPUB_ACTOR`) 404, bez
migrace 0004 chyba 500 s textem, že migrace chybí. Cesty jsou v `ADMIN_API_PATHS` (`functions/_lib/zone-settings.js`) – **s přesměrováním `.pages.dev`
založeným před 10. 12. 2026 kliknout v nástroji Nastavení Cloudflare na „Opravit přesměrování“**, jinak je přesměrování
pošle na vlastní doménu a prohlížeč odpověď nedostane.

- `GET /api/activitypub-comments?since=&after=&limit=` – odpovědi (`ap_interactions` typu reply) změněné po kurzoru,
  seřazené podle času poslední změny (přijetí, úprava, smazání) a ID. `limit` 1–50, výchozí 20. Odpověď
  `{ version, generatedAt, actor, items, next: { since, after }, more }` – `next` je kurzor za poslední položkou, `more`
  říká, že je další stránka. Změny z posledních 2 s se ještě nevydávají (`SETTLE_SECONDS` – zápis se stejným časem
  by kurzor přeskočil). Položka: ID odpovědi, článek webu (`object` – i u odpovědi na odpověď), `inReplyTo`,
  viditelnost, autor (ID, `@jméno@server`, jméno, profil, avatar z uloženého profilu), HTML obsah tak, jak přišel,
  `summary` (upozornění na obsah), `sensitive`, jazyk, adresa, `published`, čas změny. **Soukromá nebo smazaná
  odpověď jen s ID** (`visibility: private` / `deleted: true`) – WordPress takový komentář smaže, obsah se nevydá.
- `GET /api/dashboard/activitypub` – jen počty: sledující (celkem, počet serverů, noví za 7 a 30 dní, 20 serverů
  s nejvíc sledujícími – jen domény), reakce celkem (oblíbení, sdílení, veřejné a soukromé odpovědi), 20 objektů
  s nejvíc reakcemi, 30 dní po dnech (sledování, oblíbení, sdílení, odpovědi) a rozesílání (fronta, k odeslání hned,
  opakované, další pokus, 10 nedoručení s počtem pokusů a chybou, první a poslední běh, počet objektů a smazaných).
  V textu chyby se adresy zkrátí na server (`https://server/…`, `withoutPaths()`) – v cestě schránky je jméno účtu.
  Odpověď ukládá WordPress do databáze (a ta jde do gitu), proto žádné účty ani jména sledujících.
- WordPress ze stránky odpovědí dělá komentáře s moderováním (`\FUNCTIONS\ACTIVITYPUB_COMMENTS` ve `functions.php`
  šablony, README šablony „Fediverzum (ActivityPub)“ → „Komentáře z fediverza“), počty ukazuje widget „Fediverzum“.

## Přihlášení z aplikací pro Mastodon – [2026-12-16]

Volba ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce **Statický web – fediverzum (ActivityPub)** →
**Fediverzum: přihlášení z aplikací pro Mastodon**. Účet webu pak jde používat v běžné aplikaci pro Mastodon: jako server se
zadá doména webu a Functions odpovídají jako [API Mastodonu](https://docs.joinmastodon.org/methods/) ([2026-12-17] verze 4.5). Postup
zapnutí, co jde a co ne: README šablony, „Fediverzum (ActivityPub)“ → „Přihlášení z aplikací pro Mastodon“.

Export zapíše `MASTODON_API_USERS` do `wrangler.toml` a `/.well-known/oauth-authorization-server`; potřebné jsou i proměnné
fediverza (`ACTIVITYPUB_ACTOR`, `ACTIVITYPUB_PRIVATE_KEY`). Tabulky `ap_accounts`, `ap_following`, `ap_posts`
a `ap_notifications` vytvoří `migrations/0011_ddt_mastodon_api.sql`, tabulky pro přílohy, úpravy, ankety, plánování, vztahy
k účtům, seznamy, filtry a push [2026-12-17] `0012_ddt_mastodon_more.sql`, sloupce a tabulku pro citace
`0013_ddt_mastodon_quotes.sql`. Bez nich API odpoví chybou s nápovědou a schránka 503, aby to servery zkusily znovu.

| Trasa | Co dělá |
|---|---|
| `POST /api/v1/apps` | registrace aplikace – nic neukládá, údaje nese podepsané `client_id` |
| `GET /oauth/authorize` | přesměruje na stránku povolení `/povoleni-aplikace/` (`ddt_flow=mastodon`) |
| `POST /oauth/consent` | volá ji stránka povolení: jen ze stejné adresy a s relací přihlášení přístupovým klíčem |
| `POST /oauth/token`, `POST /oauth/revoke` | výměna kódu za token (`client_secret` nebo PKCE S256), odhlášení |
| `/api/v1/*`, `/api/v2/*` | API pro aplikace (`ROUTES` v `mastodon-api.js`); co web neumí, odpoví prázdným seznamem (`EMPTY`) nebo chybou 422 s vysvětlením (`UNSUPPORTED`) |
| `GET /api/activitypub/notes/<číslo>` | veřejný příspěvek z aplikace – serverům fediverza JSON, prohlížeči stránka; smazaný 410 |
| `GET /api/activitypub/following` | kolekce sledovaných v profilu účtu – jen počet |
| `GET /api/activitypub/featured` | [2026-12-17] kolekce připnutých příspěvků v profilu účtu |
| `GET /api/activitypub/media/<soubor>` | [2026-12-17] obrázek, video nebo zvuk z R2 (i po částech, `Range`) |
| `GET /api/activitypub/quotes/<číslo>` | [2026-12-17] souhlas s citací vlastního příspěvku nebo článku (`QuoteAuthorization`); odvolaný 404 |
| `GET /fediverzum/` | [2026-12-17] stránka z exportu doplněná o veřejné příspěvky z D1 |

### Jak to funguje

- **Přihlášení:** klíč HMAC pro `client_id` a `client_secret` se odvozuje z `ACTIVITYPUB_PRIVATE_KEY` – po výměně klíče účtu se
  aplikace musí přihlásit znovu, už vydané tokeny platí dál. Kódy a tokeny jsou v tabulkách IndieAuth s druhem `mastodon`
  (k Micropubu je použít nejde), platí rok od posledního použití a jsou v přehledu povolených aplikací
  (`/api/indieauth/grants`, `/api/users`). Seznam `MASTODON_API_USERS` se kontroluje při každém požadavku. Název si aplikace
  dává sama, proto stránka povolení ukazuje hlavně adresu, na kterou prohlížeč po povolení přejde.
- **Příchozí:** schránka aktivitu zpracuje jako dřív a pak ji předá `handleClientActivity()` (`mastodon-inbox.js`): do D1 jdou
  jen příspěvky sledovaných účtů, zmínky webu, odpovědi ve známých vláknech a reakce na vlastní příspěvky. Sdílený
  příspěvek se stáhne z jeho serveru, obsahu vloženému v cizí aktivitě se nevěří. Cizí HTML se čistí při ukládání
  (povolené značky a atributy, `mastodon-html.js`).
- **Odchozí:** akce změní D1 a zařadí aktivitu do fronty `ap_deliveries`. Prvních 8 doručení jde hned po odpovědi, zbytek při
  dalším načtení domovské osy a nejpozději z workflow rozesílání.
- **Limity bezplatného tarifu:** 50 podrequestů a 50 dotazů D1 na volání hlídají testy; víc řádků se čte i píše jedním
  příkazem přes `json_each()`. Profil nebo příspěvek z jiného serveru se zkouší nejdřív bez podpisu, po 401, 403 a 404 s podpisem.
- [2026-12-17] **Přílohy** (`mastodon-media.js`): bucket z vazby `UPLOADS`, klíče `activitypub/<uuid>.<přípona>`, stejná kvóta
  jako `/api/upload`. Typ podle obsahu, obrázek 16 MB, video a zvuk 40 MB (paměť Function je 128 MB a soubor se kvůli metadatům
  drží celý). Z JPEG, PNG, WebP, MP4 a MOV se odstraní metadata s místem pořízení. Nepoužité soubory a soubory smazaných
  příspěvků maže po dni `purgeMedia()`.
- [2026-12-17] **Push** (`mastodon-notify.js`): klíče VAPID si web vytvoří při prvním použití; soukromý je v `ap_state`
  zašifrovaný klíčem odvozeným z `ACTIVITYPUB_PRIVATE_KEY`, stejně jako token aplikace u odběru (aplikace ho v oznámení čeká).
  Nová tajná proměnná není potřeba. Šifrování `aes128gcm` (RFC 8291), pro aplikace, které o něj neřeknou, starší `aesgcm`
  jako Mastodon. Odběr, který služba odmítne (4xx kromě 408 a 429), se smaže. Klíče jsou jiné než u oznámení o nahraných
  souborech.
- [2026-12-17] **Co se má stát později** (naplánovaný příspěvek, konec ankety) je v `ap_scheduled` a provede to `tick()` při
  načtení domovské osy nebo oznámení, při aktivitě ve schránce a z rozesílání – jednu věc na volání, kvůli limitu dotazů
  D1. `/api/activitypub/deliver` je počítá do `remaining`, takže skript workflow volá, dokud něco zbývá.
- [2026-12-17] **Blokování:** aktivity zablokovaných účtů a serverů schránka přijme (202) a zahodí, kromě Undo, Delete a Block
  (`isRefused()`). Ztlumení je jen filtr při čtení (`shownSql()`).
- [2026-12-17] **Ankety:** hlas je v ActivityPubu odpověď s názvem možnosti místo textu; schránka ji proto pozná dřív než
  odpovědi pro komentáře. Počty hlasů ve vlastní anketě se dopočítají v SQL z `ap_poll_votes`.
- [2026-12-17] **Citace** (`mastodon-quotes.js`, návrh [FEP-044f](https://w3id.org/fep/044f)): příspěvek s `quote` se rozešle hned ve
  stavu `pending` a autorovi jde `QuoteRequest`. Po `Accept` si web stáhne `QuoteAuthorization`, ověří ji a příspěvek pošle znovu
  jako `Update` s `quoteAuthorization`. Na cizí `QuoteRequest` odpoví podle `data.quoting` příspěvku (článek kdokoli) a souhlas uloží do
  `ap_quote_grants`. Cizí citace se ukáže, až když je citovaný příspěvek stažený a souhlas ověřený na serveru jeho autora – nejvýš
  3 citace na volání, nejvýš 3 pokusy. Starší druhy (`_misskey_quote`, `quoteUrl`, `quoteUri`) jen u citace sebe.
- [2026-12-17] **Stěhování** (`mastodon-move.js`): `Move` platí, jen když čerstvě stažený nový účet uvádí starý v `alsoKnownAs`. Nedostupný
  server nového účtu = schránka 503 a odesílatel to zkusí znovu. `Move` účtu, se kterým web nic nemá (nesleduje ho, neblokuje,
  neztlumil a nemá k němu poznámku), se přijme a nic nezmění.
- [2026-12-17] **Přehled** (`mastodon-profile.js`): `HTMLRewriter` vloží příspěvky do prvku `data-ddt-fediverse-posts` stránky z exportu.
  Popisky a časové pásmo jsou v hodnotě atributu (JSON). Chyba D1 = stránka z exportu beze změny a `no-store`. Mezipaměť 60 s. S CSP
  s nonce prochází i `functions/_middleware.js`.
- **Úklid** (`purge()`) spouští rozesílání: cizí příspěvky starší než 60 dní, ke kterým nic neváže, a účty, o kterých už nikde
  nic není.
- Trasy odpovídají jen na doméně účtu nebo na `localhost` (na `*.pages.dev` 403).
- **Ochrana zóny:** platí totéž co pro fediverzum výš – výzvy aplikace nevyřeší; pro `/api/v1/`, `/api/v2/` a `/oauth/` je
  potřeba je vynechat a omezení počtu požadavků nenastavovat na celé API.
- Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, `.dev.vars` se soukromým klíčem, `npx wrangler@4.177.0 pages
  dev .` Testy: `cd .site-checks && node --test mastodon-api.test.mjs mastodon-more.test.mjs mastodon-quotes.test.mjs`. **Pozor:** workerd odmítne globální `fetch` volaný jako
  metoda objektu (`context.fetch = fetch`), Node ne – proto obal v `createContext()`.

**Neověřeno** [2026-12-17]: skutečné služby push a doručení úprav, anket, blokování, citací a stěhování na skutečný Mastodon. Přihlášení z několika
aplikací na produkci funguje.

## Zmínky z jiných webů (Webmention a pingback) – [2026-12-11]

Volba ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce **Statický web – zmínky z jiných webů
(Webmention a pingback)** → **Přijímat zmínky z jiných webů (Webmention a pingback)**. Export pak zapíše do `wrangler.toml`
proměnnou `MENTIONS_ORIGIN` (hlavní adresa webu, `https://doména`), do `_headers` pro všechny adresy hlavičky
`Link: <https://doména/api/webmention>; rel="webmention"` a `X-Pingback: https://doména/api/pingback` a článkům
s povolenými pingbacky do `<head>` `<link rel="webmention">` a `<link rel="pingback">`. Bez proměnné odpoví všechny tři
trasy 404. Kód: `functions/_lib/mentions.js`, tabulka `mentions` v `migrations/0005_ddt_mentions.sql` (dvojice zdroj → cíl
je unikátní). Podrobně README šablony, sekce stejného názvu.

| Trasa | Co dělá |
|---|---|
| `POST /api/webmention` | [Webmention](https://www.w3.org/TR/webmention/): formulář `source` + `target` (`application/x-www-form-urlencoded`, nejvýš 8 KiB) → 202 `{ status: "accepted" }`, chyba JSON `{ error, message }` (400, 413, 415, 429, 503). CORS `*` |
| `POST /api/pingback` | [pingback](https://www.hixie.ch/specs/pingback/pingback) přes XML-RPC `pingback.ping( source, target )` (nejvýš 16 KiB, bez DOCTYPE a entit) → `methodResponse`, nebo `fault` s kódem ze specifikace (16, 32, 33, 48 – už zaregistrováno, 49, 50, chyby XML-RPC −32700…). Ne `/xmlrpc.php` – ten blokuje pravidlo WAF `ddt-block-xmlrpc` |
| `GET /api/mentions` | zmínky pro WordPress – jen s tokenem WordPressu (scope `ddt-mentions`), jen na `*.pages.dev` (je v `ADMIN_API_PATHS`) |

**Příjem** (obě veřejné trasy, jen na hlavní adrese nebo `localhost` – na `*.pages.dev` 403, tam neplatí pravidla zóny):
zdroj musí být `http(s)` mimo tento web (bez přihlašovacích údajů, nejvýš 2 000 znaků), cíl adresa tohoto webu (http
i https – uloží se s hlavní adresou). Cíl Function ověří přes `env.ASSETS` (bez požadavku ven): stránka 200 `text/html`
s `<link rel="webmention">` v `<head>` (nejvýš 3 přesměrování v rámci webu) – jinak 400 `target-not-found` /
`target-not-supported`. **Zdroj nestahuje** – to dělá WordPress (úloha na pozadí): Function, která by po každém oznámení
stáhla cizí adresu, by šla zneužít k zahlcení cizích webů. Limity: 30 nových zmínek z jedné domény zdroje za hodinu
(429), 500 nových za 24 hodin celkem (503 s `Retry-After`); opakované oznámení existující dvojice jen posune čas změny
a zvýší počet (WordPress zdroj ověří znovu – úprava nebo smazání podle specifikace Webmention). Pingback stejné dvojice
podruhé = fault 48 (specifikace), Webmention vždy 202. Chybějící migrace → 503 s nápovědou.

**Pro WordPress:** `GET /api/mentions?since=&after=&limit=` (prohlížeč administrátora, token jako u `/api/dashboard`, bez
cookies) – zmínky změněné po kurzoru seřazené podle času změny a ID, `limit` 1–100 (výchozí 50), změny z posledních 2 s
až příště. Odpověď `{ version, generatedAt, origin, items: [ { id, kind, source, target, receivedAt, updatedAt, count } ],
next: { since, after }, more }`. Zmínky v D1 zůstávají (WordPress si pamatuje kurzor). **S přesměrováním `.pages.dev`
založeným před 11. 12. 2026 kliknout v nástroji Nastavení Cloudflare na „Opravit přesměrování“.**

Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, `MENTIONS_ORIGIN=http://localhost:8788` do `.dev.vars`,
pak `npx wrangler@4.177.0 pages dev .` a `curl -i -d source=https://example.org/x -d target=http://localhost:8788/<článek>/
http://localhost:8788/api/webmention`. Testy: `cd .site-checks && node --test mentions.test.mjs`.

## Publikování z aplikací (Micropub a IndieAuth) – [2026-12-11]

Volba ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce **Statický web – publikování z aplikací
(Micropub)** → **Publikovat z aplikací (Micropub a IndieAuth)**. Export pak zapíše do `wrangler.toml` proměnné
`MICROPUB_ORIGIN` (hlavní adresa webu `https://doména` = identita „me“ i vydavatel IndieAuth), `MICROPUB_AUTHORS` (ID
účtů D1 oddělená mezerou – jen ty smí aplikaci povolit, kontroluje se i při každém použití tokenu), `MICROPUB_PERMALINK`
(struktura odkazů WordPressu) a `MICROPUB_TIMEZONE` (`Europe/Prague` nebo `+01:00`) a vazbu `UPLOADS` na bucket R2;
do `_headers` hlavičku `Link` úvodní stránky se čtyřmi službami níže a vytvoří stránku souhlasu `/povoleni-aplikace/`.
Bez `MICROPUB_ORIGIN` odpoví všechny trasy 404. Kód: `functions/_lib/indieauth.js` a `micropub.js`, tabulky
`indieauth_codes`, `indieauth_tokens`, `micropub_posts` a `micropub_media` v `migrations/0006_ddt_micropub.sql` (kódy
a tokeny jen jako SHA-256; [2026-12-16] název aplikace a čas povolení v `0009_ddt_indieauth_apps.sql`). Podrobně README
šablony, sekce stejného názvu.

| Trasa | Co dělá |
|---|---|
| `GET /api/indieauth/metadata` | [metadata IndieAuth](https://indieauth.spec.indieweb.org/#indieauth-server-metadata) (`rel="indieauth-metadata"`): `issuer` = `MICROPUB_ORIGIN/`, adresy služeb, `code_challenge_methods_supported: ["S256"]`, scopes. CORS `*` |
| `GET /api/indieauth/authorize` | žádost aplikace → 302 na `/povoleni-aplikace/` se stejnými parametry (`rel="authorization_endpoint"`) |
| `POST /api/indieauth/authorize` | kód s oprávněním jen `profile` → `{ me, profile }` (přihlášení adresou webu bez tokenu) |
| `POST /api/indieauth/consent` | jen stránka souhlasu (hlavička `Origin` = adresa webu, cookie relace přihlašování): JSON `{ action: check \| approve \| deny, query, scopes }` → kdo je přihlášený, údaje aplikace / `{ redirect }` zpět do aplikace s `code`, `state`, `iss` nebo `error=access_denied` |
| `POST /api/indieauth/token` | `grant_type=authorization_code` (PKCE, `client_id` a `redirect_uri` jako u žádosti, kód 10 minut a jednou) nebo `refresh_token` (vymění oba tokeny, oprávnění jen stejná nebo menší) → `{ access_token, token_type, scope, me, expires_in, refresh_token }` (s oprávněním `profile` i `profile`); starší `action=revoke` taky |
| `POST /api/indieauth/revoke` | odvolá token i celé povolení (přístupový i obnovovací token), vždy 200 |
| `POST /api/indieauth/introspect` | stav tokenu (`active`, `me`, `client_id`, `scope`, `exp`) – jen s tokenem v `Authorization: Bearer` |
| `POST /api/indieauth/grants` | [2026-12-16] povolené aplikace přihlášeného (profil ve widgetu přihlašování): jen ze stejné adresy (`Origin`) s cookie relace, JSON `{ action: list }` → `{ author, grants }`, `{ action: revoke, grant }` → totéž po odvolání (cizí nebo neznámé povolení 404 `not-found`); nepřihlášený 401 `unauthenticated` |
| `GET /api/micropub?q=config` | `{ "media-endpoint", "syndicate-to": [], "post-types", q }` (media endpoint jen s vazbou `UPLOADS`; [2026-12-15] typ `reply`, `q: [config, syndicate-to, source]`); `q=syndicate-to` taky |
| `GET /api/micropub?q=source&url=…` | [2026-12-15] příspěvek k úpravě `{ type: ["h-entry"], properties }`, s `properties[]=…` jen vybrané vlastnosti `{ properties }`. Jen účet z `editors` (jinak 403), smazaný příspěvek 400, neznámý 400 |
| `POST /api/micropub` | nový příspěvek (`h=entry`): `application/x-www-form-urlencoded`, JSON (`type`, `properties`, `content: [{ html }]`, `photo: [{ value, alt }]`) nebo `multipart/form-data` s fotkami (nejvýš 50 MB, vyžaduje `Content-Length`). Oprávnění `create` (nebo `draft` = vždy koncept) → **202** + `Location` (předpovězená adresa). [2026-12-15] `action=update` (JSON `replace` / `add` / `delete`), `delete`, `undelete` → **200** `{ status: accepted \| unchanged, url, message }` |
| `POST /api/micropub/media` | media endpoint: pole `file`, oprávnění `media` nebo `create` → **201** + `Location` |
| `GET /api/micropub/media/<uuid>.<přípona>` | fotka z R2 (`nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, cache na rok) |
| `GET /api/micropub/queue` | příspěvky pro WordPress – jen s tokenem WordPressu (scope `ddt-micropub`), jen na `*.pages.dev` (je v `ADMIN_API_PATHS`); [2026-12-15] `?kind=actions` = úpravy, smazání a obnovení, `POST` = stav příspěvků z WordPressu |

**Token** smí být v hlavičce `Authorization: Bearer` i v poli `access_token` těla (Micropub to vyžaduje), u `GET` i v adrese.
Chyby ve tvaru specifikací: `{ error, error_description }` – `unauthorized` / `invalid_token` 401, `insufficient_scope`
403, `invalid_request` 400, `forbidden` 403, `invalid_grant` 400. Veřejné trasy přijímají jen na hlavní adrese nebo
`localhost`, na `*.pages.dev` 403 `wrong-host` (soubory z R2 na jakékoli adrese).

**Nový příspěvek:** podporované vlastnosti `name`, `content` (text nebo HTML), `summary`, `category` (adresy osob se
vynechají), `photo` (adresa nebo soubor v multipart, nejvýš 10), `published`, `post-status` (`published` / `draft`),
`visibility` (`public` / `private`, [2027-01-02] `unlisted` = zveřejněný článek, na který z webu nevede odkaz), příkazy `mp-slug`, [2026-12-15] `in-reply-to` (jedna adresa,
`{ value }` nebo citace h-cite s `url`), [2026-12-16] `like-of`, `repost-of`, `bookmark-of` stejně (`REACTION_PROPERTIES`;
nejvýš jedna reakce na příspěvek, lajk, sdílení a záložka smí být bez názvu a textu – adresa pak začíná `libi-se`,
`sdileni`, `zalozka`; `q=config` je uvádí v `post-types`). Citace, RSVP, video, audio a check-in → 400
s vysvětlením. Adresa: slug z `mp-slug`, názvu nebo
prvních slov textu (jako `sanitize_title()` WordPressu), rezervovaná slova a čistá čísla dostanou `-1`, obsazená adresa
(v D1 nebo soubor nasazeného webu – `env.ASSETS`) `-2` až `-20`; struktura odkazů s `%post_id%`, `%category%` apod. adresu
předpovědět neumí – `Location` je pak úvodní stránka. Limity: 50 příspěvků za 24 h na účet, 200 celkem (429), 100 fotek
za 24 h na účet; fotky jen JPEG, PNG, GIF, WebP a AVIF podle obsahu (SVG ne), nejvýš 20 MB, kvóta R2 jako u přijímání
souborů (507 / 503).

**Pro WordPress:** `GET /api/micropub/queue?after=&limit=` (export, token jako u `/api/dashboard`) – příspěvky s ID větším
než `after`, `limit` 1–50 (výchozí 20). Odpověď `{ version, generatedAt, origin, items: [ { id, uid, userId, clientId,
path, url, slug, status, published, receivedAt, properties } ], next: { after }, more }`. Příspěvky v D1 zůstávají
(WordPress si pamatuje kurzor a `uid`). **S přesměrováním `.pages.dev` založeným před 11. 12. 2026 kliknout v nástroji
Nastavení Cloudflare na „Opravit přesměrování“.**

**[2026-12-15] Úpravy, smazání a obnovení** (migrace `0007_ddt_micropub_updates.sql`): Function příspěvky z WordPressu
sama nezná – export jí je zapíše (`POST /api/micropub/queue`, tělo nejvýš 4 MiB a 200 příspěvků, vlastnosti jednoho
nejvýš 1 MB): `{ version: 1, revision, appliedAction, reset, sources: [ { url, uid, postId, editors, properties,
deleted } ], removed: [ url… ] }` → `{ version, stored, removed, replayed }`. `revision` je náhodné ID stavu ve WordPressu
– jiné než v D1 (`micropub_state`) = WordPress pošle všechno znovu s `reset: true` (Function nejdřív smaže příspěvky
zapsané WordPressem, nové z aplikací zůstanou). Akce, které WordPress ještě neprovedl (ID nad `appliedAction`), Function po zápisu promítne znovu
(`replayed`), aby je zápis stavu z WordPressu nepřepsal. Nový příspěvek z aplikace Function zapíše do `micropub_sources`
hned při vytvoření.

Úprava z aplikace: oprávnění `update` (zveřejnění konceptu navíc `create` – jinak 403 `insufficient_scope`), `delete`,
`undelete` (nebo `delete`); účet musí být v `editors` příspěvku (403 `forbidden`). Upravit jde `name`, `content`,
`summary`, `category`, `photo`, `in-reply-to`, [2026-12-16] `like-of`, `repost-of`, `bookmark-of` (po úpravě nejvýš
jedna reakce), `post-status` a `visibility` (`UPDATABLE_PROPERTIES`, ostatní 400); `add`
u vlastnosti s jednou hodnotou jen tam, kde hodnota zatím není. Akce jde do `micropub_actions` a hned do
`micropub_sources` (`q=source` ji ukáže); limit 200 akcí za 24 h na účet (429). WordPress si akce stáhne
`GET /api/micropub/queue?kind=actions&after=&limit=` → `{ version, generatedAt, origin, kind: "actions",
sourcesRevision, items: [ { id, url, uid, postId, userId, clientId, action, operations, createdAt } ], next: { after },
more }` a provede je při exportu (README šablony, „Úpravy, smazání a q=source“). Nová cesta pro WordPress není –
„Opravit přesměrování“ není potřeba.

**[2026-12-16] Povolené aplikace** (migrace `0009_ddt_indieauth_apps.sql`): tokeny jednoho souhlasu mají stejné
`grant_id` (obnovení je vymění, povolení zůstane). Stránka souhlasu při povolení zjistí název aplikace (JSON metadata
`client_name`, nebo h-app) a ten jde s kódem do tokenů (`client_name`), `granted_at` = čas souhlasu (obnovení ho přenese).
Přehled (`listGrants()`) = platná povolení seskupená podle `grant_id`, nejnověji povolená první, nejvýš 100 na účet;
povolení před migrací mají název prázdný a čas povolení = vydání posledního tokenu. Odvolání (`revokeGrant()`) smaže
všechny tokeny povolení, jen svého účtu. Používá ho widget přihlašování (`POST /api/indieauth/grants`) a stránka
Uživatelé z Cloudflare D1 ve WordPressu (`POST /api/users`, sekce „Účty z D1 ve WordPressu“). Žádná nová cesta pro
WordPress – „Opravit přesměrování“ není potřeba.

## Odesílání zmínek (Webmention) – [2026-12-15]

Volba ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce **Statický web – zmínky z jiných webů** →
**Odesílat zmínky (Webmention)** (Jen odpovědi / Odpovědi a všechny odkazy na jiné weby v textu článků; [2026-12-16]
„Jen reakce“ / „Reakce a všechny odkazy…“ – i lajky, sdílení a záložky). Export pak
zapíše seznam `webmention/outbox.json` – `{ version: 1, origin, mode, sources: [ { url, version, targets: [ … ] } ] }`
(zveřejněné články statického webu, verze = čas poslední úpravy, cíle = reakce – odpověď, [2026-12-16] lajk, sdílení,
záložka – a podle režimu i odkazy na jiné weby,
seřazené) – a do repozitáře workflow `.github/workflows/webmention-sending.yml` se skriptem
`.site-checks/webmention-send.mjs`. Kód: `functions/_lib/webmention-send.js`, tabulky `wm_sources` (poslední známý
stav článků), `wm_outbox` (fronta, dvojice zdroj → cíl je unikátní), `wm_log` (posledních 1 000 výsledků) a `wm_state`
v `migrations/0008_ddt_webmention_send.sql`. Podrobně README šablony, „Odpovědi a odesílání zmínek (Webmention)“.

| Trasa | Co dělá |
|---|---|
| `POST /api/webmention-send` | jedno kolo: synchronizace seznamu (nejvýš 25 změněných článků) a odeslání nejvýš 5 zmínek → `{ version, mode, sync, syncError, sent, noEndpoint, retry, failed, results, remaining, scheduled }`; `remaining > 0` = volat znovu. Bez seznamu na webu 404 `not-configured`, chybějící migrace 503 s nápovědou. Jen na hlavní adrese webu nebo `localhost` (jinak 403), bez tokenu |

**Synchronizace:** nový článek → zmínka všem cílům; jiná verze → starým i novým cílům (příjemce ověří zdroj znovu
a odebraný odkaz smaže – specifikace 3.1.3); článek, který v seznamu není → starým cílům (dostanou 404 / 410); stejná verze
s jinými cíli (změna režimu) → jen zapsat. **Úplně první běh jen zapíše stav.** Otisk zpracovaného seznamu se pamatuje
(`wm_state`), další volání pak tabulku článků nečtou.

**Odeslání** (specifikace 3.1.2 a 3.1.3): stáhne cíl (nejvýš 1 MB, sleduje přesměrování), adresa pro zmínky z hlavičky
`Link` s `rel="webmention"`, jinak z prvního `<link>` nebo `<a>` s `rel="webmention"` v pořadí dokumentu (bez komentářů
a obsahu `<script>`, `<style>`, `<template>`…); relativní adresa podle adresy cíle po přesměrování, prázdný `href` = cíl
sám, parametry dotazu zůstanou. Pak `POST` `source` + `target` (`application/x-www-form-urlencoded`), 2xx = odesláno.
Cíl bez adresy pro zmínky = `no-endpoint` (konec). Chyba sítě, 408, 429 a 5xx = znovu za 10 min × 2^pokus (nejvýš
24 h, po 6 pokusech konec), jiné 4xx a přesměrování odpovědi na `POST` = konec hned. Adresy na `localhost`, v privátních
sítích, `.local`, `.internal`, `.lan`, `home.arpa` a bez tečky se odmítnou. Položky si volání zamkne na 2 minuty
(`UPDATE … RETURNING`), souběžná volání nic nepošlou dvakrát. Limity Workers Free (50 podrequestů, 50 dotazů D1 a ~10 ms
CPU na volání) drží malé dávky a hromadné příkazy D1 přes `json_each()`.

**Workflow** „Odesílání zmínek (Webmention)“: po úspěšném „Kontroly a zveřejnění statického webu“ počká, až je na webu
stejný `webmention/outbox.json` jako v repozitáři, pak volá trasu (nejvýš 40 kol), dokud `remaining` není 0; souhrn
v běhu workflow. Každých 6 hodin a ručně bez čekání (opakování odložených zmínek). Tajemství nepotřebuje.

Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, `npx wrangler@4.177.0 pages dev .` a `curl -X POST
http://localhost:8788/api/webmention-send` (skript bere adresu webu ze seznamu a jen `https://`). Testy: `cd .site-checks
&& node --test webmention-send.test.mjs`.

Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, do `.dev.vars` `MICROPUB_ORIGIN=http://localhost:8788`
a `MICROPUB_AUTHORS=<ID účtu z tabulky users>`, pak `npx wrangler@4.177.0 pages dev .` a `curl
http://localhost:8788/api/indieauth/metadata`. Aplikace na `127.0.0.1` / `localhost` Function nestahuje (údaje aplikace
na počítači uživatele z Cloudflare nejsou vidět) – adresa pro návrat pak musí být na stejné adrese jako aplikace.
Testy: `cd .site-checks && node --test micropub.test.mjs`.

## IndexNow – [2026-12-22]

Tlačítko **IndexNow** v akcích řádku výpisu příspěvků WordPressu ohlásí adresu příspěvku vyhledávačům a ukáže v oznámení
(Notific), jestli to byl úspěch, a konkrétní stavový kód HTTP, který API IndexNow vrátilo. API IndexNow (api.indexnow.org,
Bing, Naver, Seznam, Yandex) neposílají hlavičky CORS, takže prohlížeč stavový kód sám nepřečte. Adresu proto odešle tahle
Function a vrátí odpověď. Kód: `functions/_lib/indexnow.js`, trasa `functions/api/indexnow.js`. Podrobně README šablony,
„IndexNow s odpovědí v Notific“.

| Trasa | Co dělá |
|---|---|
| `POST /api/indexnow` | token WordPressu (`Authorization: Bearer`, scope `ddt-indexnow`, platnost nejvýš 120 s) s údajem `indexNow` = `{ url, key, keyLocation }` → `GET <API>?url=…&key=…&keyLocation=…` → `{ version, ok, status, statusText, endpoint, location, detail, url, attempts }`. Tělo požadavku se nečte. Chyba tokenu nebo nastavení: 4xx/5xx `{ error, message }`, IndexNow se nevolá |

- **Co odeslat, je jen v tokenu.** WordPress ho vydá jen pro zveřejněný příspěvek veřejného typu, který uživatel smí
  upravovat, a s jeho adresou (na statickém webu, když je vyplněná „Adresa statického webu“). Ukradený token neodešle nic
  jiného než tu jednu adresu po dobu platnosti. Adresy API bere Function jen ze svého seznamu `ENDPOINTS` (stejný jako
  `\POSSIBILITIES\INDEXNOW_ENDPOINTS` ve WordPressu). `keyLocation` musí být na stejném serveru jako adresa.
- **Odpověď:** `ok` = 2xx (200 = přijato, 202 = přijato, klíč se ověří později). `status` je kód posledního API, které
  odpovědělo, `detail` zkrácené `message` (a `details[].message`) z JSON odpovědi nebo prostý text. `status: 0` = žádné API
  neodpovědělo. Neúspěch IndexNow (400, 403, 422, 429…) je pořád odpověď 200 – Function udělala, co měla.
- **Pořadí a opakování:** API v náhodném pořadí. Další se zkusí jen po chybě sítě, vypršení času (8 s), přesměrování
  (nesleduje se, `redirect: manual`) nebo 5xx, nejvýš 3. Odpověď 2xx a 4xx je konečná.
- Trasa je v `ADMIN_API_PATHS` (`functions/_lib/zone-settings.js`): WordPress ji volá na `<projekt>.pages.dev`
  a přesměrování `.pages.dev` z nástroje „Nastavení Cloudflare“ ji vynechává. Pravidlo vytvořené dřív, než trasa
  přibyla, ji nevynechává – nástroj to ukáže a opraví.
- Bez nasazené Function (nebo s hostingem „Jen GitHub“) pošle tlačítko adresu přímo z prohlížeče v režimu `no-cors`
  jako dřív a oznámení řekne, že výsledek není známý a proč.

Testy: `cd .site-checks && node --test indexnow.test.mjs` (API IndexNow je podvržené přes `fetch`).

## Novinky zpřátelených webů (WebSub) – [2026-12-16]

Volba ve WordPressu: Nastavení → Samostatné části a volby šablony → sekce **Statický web – novinky zpřátelených webů
(WebSub)** → **Přijímat novinky zpřátelených webů (WebSub)**. Hub ([WebSub](https://www.w3.org/TR/websub/), dříve
PubSubHubbub) novinku feedu rozešle odběratelům hned po zveřejnění, potřebuje k tomu ale veřejnou a stále dostupnou adresu.
Tou je statický web: Functions novinky uloží do D1 a WordPress na počítači autora si je vyzvedne, až běží. Export zapíše do
`wrangler.toml` proměnnou `WEBSUB_ORIGIN` (hlavní adresa webu `https://doména`) a do repozitáře dá workflow
`.github/workflows/websub-renewal.yml` se skriptem `.site-checks/websub-renew.mjs`. Bez `WEBSUB_ORIGIN` odpoví všechny
trasy 404. Kód: `functions/_lib/websub.js`, tabulky `websub_subscriptions`, `websub_deliveries` a `websub_state`
v `migrations/0010_ddt_websub.sql`. Podrobně README šablony, „Novinky zpřátelených webů (WebSub)“.

| Trasa | Kdo ji volá | Co dělá |
|---|---|---|
| `GET /api/websub/<id>` | hub | ověření odběru: na `hub.mode=subscribe` se správným feedem vrátí `hub.challenge` a zapíše platnost (`hub.lease_seconds`), na `unsubscribe` jen u feedu, který už WordPress nechce; `hub.mode=denied` zapíše odmítnutí. Neznámé `<id>` nebo feed = 404 |
| `POST /api/websub/<id>` | hub | novinka. Uloží se jen s platným podpisem `X-Hub-Signature` (HMAC SHA-1, 256, 384 nebo 512 s tajným klíčem odběru); bez něj odpoví 2xx, ale tělo zahodí a chybu zapíše k odběru (specifikace, 8. kapitola). Stejné tělo podruhé se neuloží |
| `POST /api/websub/queue` | WordPress | token podepsaný WordPressem (scope `ddt-websub`), tělo `{ subscriptions: [ { topic, hub } ], acknowledge: [ id ] }` → `{ version, generatedAt, origin, subscriptions, items, more }`. `subscriptions` je úplný seznam feedů (chybí = beze změny, `[]` = odhlásit vše), `acknowledge` smaže zpracované novinky. `GET` = totéž beze změn |
| `POST /api/websub/renew` | workflow | pošle hubům žádosti, které jsou na řadě, a vrátí počty. Jen na hlavní adrese webu nebo `localhost`, bez tokenu (nic nevyzradí a hubům pošle jen to, co je na řadě) |

`/api/websub/queue` volá WordPress na `https://<projekt>.pages.dev` (na vlastní doméně by token neplatil), proto je
v `ADMIN_API_PATHS` (`functions/_lib/zone-settings.js`) mezi cestami, které se z `.pages.dev` nepřesměrují – **po prvním
nasazení klikněte ve WordPressu v Nástroje → Nastavení Cloudflare na „Opravit přesměrování“**. Huby a workflow používají
vlastní doménu.

**Odběr:** nový feed dostane náhodné `<id>` (32 bajtů – adresu zná jen hub) a tajný klíč, Function pošle hubu žádost
(`hub.mode=subscribe`, `hub.lease_seconds` 10 dní) a hub ji ověří. Platnost určí hub; žádost o prodloužení jde v polovině
platnosti – při synchronizaci s WordPressem, jinak z workflow dvakrát denně. Neověřená žádost se opakuje za
10 minut, 1, 6 a 24 hodin, odmítnutá za 24 hodin. Feed, který WordPress v seznamu už nemá, se u hubu odhlásí. Když se WordPress neozve 180 dní,
odběry se přestanou obnovovat a samy skončí. Nejvýš 50 odběrů a 20 žádostí hubům na jedno volání (Workers Free dovolí 50
odchozích požadavků). Hub musí být na `https` a ani on, ani feed nesmí být v privátní síti nebo na tomto webu.

**Novinky:** nejvýš 200 a 6 MB na odběr, pak ustoupí nejstarší (`dropped` u odběru). Tělo nad 1 MB se neukládá, zůstane
jen záznam s `body: null` = „načti celý feed“; stejný záznam vznikne, když odběr začne nebo když vypršel a začal znovu
(novinky z té doby hub nepošle). WordPress dostane nejvýš 50 novinek a 4 MB najednou, nejstarší první, a smažou se až po
potvrzení v dalším volání – přerušené vyzvednutí o nic nepřijde.

**Když hub odběr nepotvrdí:** chyba je u webu v Příspěvky → Zpřátelené weby. Nejčastěji hub zastaví ochrana domény –
Bot Fight Mode nebo režim „Pod útokem“ po něm chtějí ověření prohlížeče, které stroj nesplní (Security → Events, cesta
`/api/websub/`), nebo omezení počtu požadavků na API.

Lokálně: `npx wrangler@4.177.0 d1 migrations apply DB --local`, do `.dev.vars` `WEBSUB_ORIGIN=http://localhost:8788`,
`npx wrangler@4.177.0 pages dev .` (skutečný hub se na `localhost` nedostane, `http://localhost` je ale povolený i pro hub
– dá se zkoušet s vlastním). Testy: `cd .site-checks && node --test websub.test.mjs`.

## Jak to funguje

- Registrace: widget pošle jméno, API vrátí výzvu a volby pro `navigator.credentials.create()` (klíč uložený
  v autentizátoru – „discoverable“, bez atestace). Odpověď autentizátoru API ověří a v jedné transakci založí účet,
  uloží veřejný klíč a přihlásí.
- Přihlášení: výzva bez seznamu klíčů, prohlížeč nabídne klíče uložené pro tento web. API najde klíč podle ID, ověří
  podpis, počítadlo podpisů a založí relaci.
- Relace: náhodný token v cookie `__Host-ddt-session` (HttpOnly, Secure, SameSite=Strict, 30 dní), v databázi je jen
  jeho SHA-256. Widget si v `localStorage` pamatuje jen jméno, nepřihlášený návštěvník API nevolá.
- Ochrana: požadavky, které mění data, musí mít hlavičku `Origin` z povolených adres; těla jen `application/json`;
  výzvy jsou jednorázové s platností 6 minut; jméno 1–64 znaků bez řídicích znaků. Ověřuje se typ, výzva a původ
  v `clientDataJSON`, hash RP ID, přítomnost uživatele a podpis. Token pro WordPress jen pro adresu
  z `ALLOWED_ORIGINS`, s `state` od WordPressu, platnost 2 minuty.
- Profil: změna jména, seznam přístupových klíčů, přidání klíče z dalšího zařízení, odebrání klíče (ne posledního –
  ukončí i relace přihlášené tímto klíčem), smazání účtu. Signal API prohlížeče (Chrome 132+) pak správci hesel oznámí
  nové jméno, odebrané klíče i smazaný účet. Smazání účtu v D1 propojený účet WordPressu nesmaže.

## Omezení prototypu

- **Bez omezení počtu požadavků v API** – registrace zakládá účty bez omezení. Na produkci zapnout pravidlo Rate
  limiting zóny pro `/api/auth/*` – [2026-12-04] ve WordPressu Nástroje → Nastavení Cloudflare → „Omezení počtu požadavků
  na API“ (ručně Security → WAF). Platí jen na vlastní doméně, proto zápisy přihlašování jen na `CANONICAL_ORIGINS`.
- Bez atestace: server nezjišťuje, jaký autentizátor klíč vytvořil (pro přihlašování na webu to není potřeba).
- Na statickém webu přihlášení nic neodemyká – widget zatím ukazuje jen profil. Další funkce pro přihlášené přidávat
  do API (relaci zjistí `getSession()` z `functions/_lib/session.js` – [2026-12-04] tak to dělá přijímání souborů do R2) a do widgetu.
- Role a oprávnění jsou jen ve WordPressu, API o nich neví.
- Změna schématu databáze = nový soubor `migrations/0002_….sql` ve šabloně, hotové migrace neměnit.
