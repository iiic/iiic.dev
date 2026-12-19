# Kontroly statického webu

Testy a lintery výstupu exportu „Vygenerovat statické soubory“ (WordPress, šablona domdocument-template). Běží:

- **před každým commitem** v tomto repozitáři (`.githooks/pre-commit`), i před commitem, který dělá export. Když kontroly
  najdou chybu, commit se neprovede a export skončí s hlášením v horní liště WordPressu (celý výpis je v protokolu exportu).
- **na GitHubu** po každém pushi a u pull requestů (`.github/workflows/site-checks.yml`, záložka Actions). Nálezy se
  ukážou i jako anotace u souborů. Push do výchozí větve se po úspěšných kontrolách **zveřejní** – na GitHub Pages,
  na Cloudflare Pages, nebo na obojí podle `.github/hosting.env` (viz níže). Když kontroly najdou chybu, zveřejnění se
  neprovede a na webu zůstane předchozí verze.
- [2026-12-09] **hledání tajných údajů** (hesla, klíče, tokeny) v celé historii repozitáře nástrojem gitleaks
  (`.github/workflows/secret-scan.yml`) – na GitHubu po každém pushi souběžně s kontrolami (zveřejnění čeká i na něj),
  každý den a ručně, před commitem jen s nainstalovaným gitleaks. Podrobnosti v sekci [Tajné údaje](#tajné-údaje--2026-12-09).
- [2026-12-09] **kontrola certifikátů a TLS živého webu** (`.github/workflows/tls-check.yml`, `.site-checks/tls-check.mjs`)
  – na GitHubu každý den, ručně a po změně domény: expirace, zneplatnění, uniklé klíče, protokoly, HSTS, CAA, certifikáty
  domény v Certificate Transparency, registrace domény. Zveřejnění neblokuje. Podrobnosti v sekci
  [Certifikáty a TLS](#certifikáty-a-tls--2026-12-09).
- [2026-12-10] **rozesílání článků sledujícím ve fediverzu** (`.github/workflows/activitypub-delivery.yml`,
  `.site-checks/activitypub-deliver.mjs`) – jen se zapnutým účtem webu ve fediverzu: po nasazení, každé 2 hodiny
  a ručně zavolá `/api/activitypub/deliver`. Popis ve `functions/README.md`, sekce „Fediverzum (ActivityPub)“.
- [2026-12-15] **odesílání zmínek (Webmention)** (`.github/workflows/webmention-sending.yml`,
  `.site-checks/webmention-send.mjs`) – jen se zapnutým odesíláním zmínek: po nasazení, každých 6 hodin a ručně zavolá
  `/api/webmention-send`. Popis ve `functions/README.md`, sekce „Odesílání zmínek (Webmention)“.
- [2026-12-16] **obnovení odběrů novinek (WebSub)** (`.github/workflows/websub-renewal.yml`, `.site-checks/websub-renew.mjs`)
  – jen se zapnutým příjmem novinek zpřátelených webů: dvakrát denně a ručně zavolá `/api/websub/renew`. Popis ve
  `functions/README.md`, sekce „Novinky zpřátelených webů (WebSub)“.
- [2026-12-16] **publikování na Bluesky** (`.github/workflows/bluesky-publishing.yml`, `.site-checks/bluesky-publish.mjs`) – jen se
  zapnutou volbou „Publikovat články na Bluesky“: po nasazení a ručně (i jako zkouška) zapíše na účet záznamy článků
  z `.github/bluesky.json` a o nových článcích pošle příspěvek. Potřebuje tajemství `BLUESKY_APP_PASSWORD` (heslo aplikace
  ze služby, kde účet je: <https://bsky.app/settings/app-passwords> nebo <https://wsocial.eu/settings/app-passwords>),
  bez něj jen upozorní. Popis v README šablony, sekce „Bluesky (AT Protocol)“.

[2026-11-25] **Kam se zveřejňuje** určuje soubor `.github/hosting.env`, který vytváří export z nastavení WordPressu
**Hosting statického webu** (Nastavení → Standalone template parts & options):

| Hosting | `GITHUB_PAGES` | `CLOUDFLARE_PAGES` | Zveřejní |
|---|---|---|---|
| Jen GitHub | `true` | `false` | GitHub Pages – čistě statický web (export do repozitáře nedá `functions/` ani `migrations/`) |
| GitHub + Cloudflare – web i API na Cloudflare Pages | `false` | `true` | Cloudflare Pages – web i API přihlašování (`functions/README.md`) |
| GitHub + Cloudflare – web na GitHub Pages, API na Cloudflare | `true` | `true` | obojí: web na GitHub Pages, API na Cloudflare Pages (vlastní subdoména) |

Bez souboru se zveřejní jen na GitHub Pages. Soubor nahradil proměnnou repozitáře `DDT_GITHUB_PAGES` (už se nečte).
Podle stejného souboru hlídá `check-site.php` limity hostingu (kontrola `velikost`).

Aby zveřejňování na GitHub Pages hlídaly kontroly, musí být v nastavení repozitáře **Settings → Pages → Build and deployment → Source:
„GitHub Actions“**. Při „Deploy from a branch“ zveřejňuje GitHub každý push sám, bez ohledu na kontroly, a zveřejňovací
část workflow skončí chybou. Vlastní doménu (`iiic.dev`) pak GitHub bere z pole **Custom domain** ve stejném nastavení.
Soubor `CNAME` při zveřejnění přes Actions nepoužívá, kontroly z něj ale berou adresu webu. Zveřejní se obsah commitu bez
složek `.github/`, `.githooks/` a `.site-checks/` ([2026-11-25] a bez API přihlašování: `functions/`, `migrations/`,
`wrangler.toml`, `.gitignore`).

[2026-11-25] S hostingem GitHub + Cloudflare workflow po kontrolách nasadí web i s API přihlašování přístupovými klíči
na **Cloudflare Pages** (potřebuje `wrangler.toml`, ten vytváří export) – nastavení a postup jsou ve `functions/README.md`.
S webem jen na Cloudflare Pages vypněte GitHub Pages v nastavení repozitáře (Settings → Pages), jinak tam zůstane
poslední zveřejněná verze.

Složky `.site-checks/`, `.githooks/` a `.github/` ([2026-11-25] i `functions/`, `migrations/` a `.gitignore`) pochází
ze šablony (`static-export/repository/`) a každý export je přepíše. Změny proto dělat ve šabloně. Jediný soubor, který sem patří ručně, je `.site-checks/ignore.txt` (viz níže).
Ten export nevytváří ani nepřepisuje.

## Spuštění ručně

V kořeni repozitáře:

```sh
npm ci --prefix .site-checks               # jednou: nainstaluje HTML linter html-validate (Node.js 22.22+ nebo 24.8+)
php .site-checks/check-site.php            # všechny kontroly včetně html-validate (PHP 8.4+)
php .site-checks/check-site.php --max=0    # vypsat všechny nálezy, ne jen prvních 25 u každé kontroly
# podrobný výpis přímo z html-validate (s ukázkou kódu u každého nálezu):
node .site-checks/node_modules/html-validate/bin/html-validate.mjs --config .site-checks/htmlvalidate.mjs "**/*.html"
# [2026-11-25] testy API přihlašování (functions/) s podrobným výpisem:
cd .site-checks && node --test webauthn.test.mjs sso-token.test.mjs
# [2026-11-25] klíč pro přihlášení do WordPressu účtem z D1 (functions/README.md):
node .site-checks/sso-keygen.mjs
# [2026-12-09] tajné údaje v celé historii všech větví, stejně jako workflow secret-scan.yml (gitleaks 8.25+):
gitleaks git --redact --config .github/gitleaks.toml --gitleaks-ignore-path .site-checks/.gitleaksignore --log-opts="--all --text" .
# … jen soubory připravené ke commitu (to dělá i .githooks/pre-commit, když je gitleaks nainstalovaný):
gitleaks git --pre-commit --staged --redact --verbose --config .github/gitleaks.toml --gitleaks-ignore-path .site-checks/.gitleaksignore .
# [2026-12-09] certifikáty a TLS živého webu (domény z CNAME a .github/hosting.env), stejně jako workflow tls-check.yml:
node .site-checks/tls-check.mjs
# … bez služeb třetích stran (Cert Spotter, pwnedkeys.com, rdap.org, hstspreload.org), nebo jen vybrané domény:
node .site-checks/tls-check.mjs --skip-services
node .site-checks/tls-check.mjs example.cz api.example.cz
# … a její testy (bez internetu; spouští je i check-site.php s testy API):
node --test .site-checks/tls-check.test.mjs
# [2026-12-10] fediverzum: klíče a token (functions/README.md, „Fediverzum (ActivityPub)“), testy, ruční rozesílání:
node .site-checks/activitypub-keygen.mjs
node --test .site-checks/activitypub.test.mjs
ACTIVITYPUB_DELIVERY_TOKEN=… node .site-checks/activitypub-deliver.mjs --no-wait
# [2026-12-16] přihlášení z aplikací pro Mastodon (functions/README.md, stejnojmenná sekce); [2026-12-17] druhý soubor jsou
# obrázky, push, ankety, seznamy a další, třetí citace, přestěhované účty a veřejný přehled; společné zázemí je mastodon-fixture.mjs:
node --test .site-checks/mastodon-api.test.mjs .site-checks/mastodon-more.test.mjs .site-checks/mastodon-quotes.test.mjs
# [2026-12-11] zmínky z jiných webů (Webmention a pingback – functions/README.md, stejnojmenná sekce):
node --test .site-checks/mentions.test.mjs
# [2026-12-11] publikování z aplikací (Micropub a IndieAuth – functions/README.md, stejnojmenná sekce):
node --test .site-checks/micropub.test.mjs
# [2026-12-15] odesílání zmínek (Webmention – functions/README.md, stejnojmenná sekce): testy a ruční kolo odesílání:
node --test .site-checks/webmention-send.test.mjs
node .site-checks/webmention-send.mjs --no-wait
# [2026-12-16] novinky zpřátelených webů (WebSub – functions/README.md, stejnojmenná sekce): testy a ruční obnovení odběrů:
node --test .site-checks/websub.test.mjs
node .site-checks/websub-renew.mjs
# [2026-12-16] publikování na Bluesky: testy (bez internetu) a zkouška, která jen vypíše, co by se zapsalo (bez hesla):
node --test .site-checks/bluesky-publish.test.mjs
node .site-checks/bluesky-publish.mjs --no-wait --dry-run
```

Bez instalace html-validate (nebo bez Node.js) se HTML linter přeskočí s upozorněním a commit to nezastaví. Na GitHubu
se instaluje vždy a bez něj kontroly neprojdou.

Jinou složku webu a veřejnou adresu jde zadat: `php check-site.php C:\cesta\k\webu --url=https://example.cz/`. Bez
`--url` se adresa vezme ze souboru `CNAME`.

V novém klonu repozitáře je potřeba hook zapnout: `git config core.hooksPath .githooks` (export to dělá sám).
Přeskočit kontroly u jednoho commitu: `git commit --no-verify`.

## Co se kontroluje

Chyby zastaví commit i zveřejnění (id kontroly je ve výpisu v hranatých závorkách za názvem kontroly):

| Kontrola | Co hledá |
|---|---|
| `povinne-soubory` | `index.html`, `404.html`, platný `CNAME`; soubory začínající `_` bez `.nojekyll` (GitHub Pages by je nezveřejnil; [2026-11-25] jen s GitHub Pages) |
| `zakazane-soubory` | PHP, SQL, databáze, `.env`, `wp-config*`, klíče (`.pem`, `.key`, `id_rsa`…), zálohy (`.bak`, `.old`, `~`) |
| `tajne-udaje` | [2026-12-09] tajné údaje v textových souborech webu: soukromé klíče (PEM, PKCS #8 v base64, JWK s částí `d` – třeba `SSO_PRIVATE_KEY`), hodnoty tajných proměnných API (`CLOUDFLARE_API_TOKEN`, `DASHBOARD_API_TOKEN`…), klíče, salt a heslo databáze z `wp-config.php`, přihlašovací cookie WordPressu, adresy webhooků (Discord, Slack, Google Chat, Telegram) a tokeny s pevnou předponou (GitHub, GitLab, Slack, AWS, Stripe, npm, OpenAI, Anthropic, SendGrid). Hodnotu nevypisuje. Soubory, které git ignoruje (`.dev.vars`), přeskočí – do commitu se nedostanou. Úplné hledání dělá gitleaks (sekce [Tajné údaje](#tajné-údaje--2026-12-09)) |
| `velikost` | soubor nad 100 MB (GitHub ho odmítne), web nad 1 GB (limit GitHub Pages); [2026-11-25] s Cloudflare Pages (`CLOUDFLARE_PAGES=true` v `.github/hosting.env`) soubor nad 25 MiB (Cloudflare ho nenasadí) |
| `velikost-pismen` | cesty, které se liší jen velikostí písmen (na Windows a macOS se při klonování přepíšou) |
| `syntaxe-html` | chyby parseru HTML5 (neuzavřené a překřížené značky, `&nbsp` bez středníku…) |
| `zaklad-stranky` | `<!DOCTYPE html>`, `<html lang>`, `<meta charset="utf-8">`, právě jeden neprázdný `<title>` |
| `duplicitni-id` | stejné `id` dvakrát na stránce |
| `neexistujici-cile` | odkazy, obrázky, skripty, styly, `srcset`, `url()` v CSS, adresy v sitemapě, RSS, `robots.txt` a webmanifestu, které ve webu nejsou. GitHub Pages rozlišuje velikost písmen, kontrola také |
| `neexistujici-kotvy` | `#kotva` (na stejné i jiné stránce), pro kterou na cílové stránce není prvek s tím `id` |
| `stranka-404` | relativní adresy ve `404.html` – stránka se zobrazuje na libovolné adrese, adresy musí začínat `/` |
| `integrity` | atribut `integrity` (SRI) u `<script>` a `<link>`, který nesouhlasí se souborem (prohlížeč by soubor zablokoval) |
| `lokalni-adresy` | adresy lokálního webu (`localhost`, `127.0.0.1`, `*.test`, `*.local` a [2026-12-02] adresa WordPressu, ze kterého export běží – proměnná `DDT_STATIC_EXPORT_LOCAL_HOSTS` nebo `--local-host=`, třeba `wp.iiic.dev`) v odkazech, atributech, sitemapě a JSON |
| `http-na-https` | skripty, styly, obrázky a další soubory přes `http://` (na https stránce je prohlížeč zablokuje) |
| `kanonicka-adresa` | `rel="canonical"` a `og:url` musí být celá adresa na doméně webu, nejvýš jeden canonical |
| `xml` | platnost XML: sitemapa, RSS, XSL, SVG |
| `json` | platnost JSON: soubory `.json` a `.webmanifest`, `<script type="application/ld+json">`, `importmap`, `speculationrules` |
| `testy-api` | [2026-11-25] testy API přihlašování přístupovými klíči ve `functions/` (`node --test` se soubory `.site-checks/*.test.mjs`): ověřování odpovědí WebAuthn, podvržené a poškozené odpovědi, token pro přihlášení do WordPressu (`sso-token.test.mjs`), [2026-12-04] přijímání souborů do R2 (`file-upload.test.mjs`), [2026-12-08] kvóta přijímání (`upload-quota.test.mjs`), [2026-12-08] oznámení vlastníkovi o nových souborech – fronta, e-mail, webhooky, šifrování Web Push podle příkladu z RFC 8291 a `/api/upload-notify` (`upload-notify.test.mjs`; testy nad D1 používají `d1-memory.mjs` – SQLite v paměti se schématem z `migrations/`, Node 22.5+). Jen když repozitář má složku `functions/`; bez Node.js upozornění, na GitHubu chyba |
| `overovaci-soubory-google` | [2026-12-19] ověřovací soubory Google Search Console (`google….html` v kořeni s obsahem `google-site-verification: …`, vytváří je export z Nástroje → Google Search Console): nekontrolují se jako stránky, jen obsah musí být přesně `google-site-verification: <název souboru>`. S webem na Cloudflare Pages navíc pravidlo `/<název> /<název bez .html> 200` v `_redirects` (jinak Cloudflare adresu s `.html` přesměruje na adresu bez přípony) a s Content-Security-Policy s nonce vynechání souboru v `.github/cloudflare-routes.json` (pravidla `_redirects` se na požadavky obsloužené Pages Functions nepoužijí) |
| `html-validate` | HTML linter html-validate: obsah prvků, atributy, přístupnost (odkaz bez textu, `<button>` bez `type`…). Pravidla jsou v `htmlvalidate.mjs` – doporučená sada, vypnutý jen styl zápisu, který vytváří DOMDocument, a povolené hodnoty atributů bez uvozovek (volba exportu „Odebrat nepotřebné uvozovky“, [2026-12-09]). Zpráva začíná názvem pravidla v hranatých závorkách a končí selektorem prvku (celé `<body>` je na jednom řádku) |

Upozornění (commit nezastaví): `html-validate-upozorneni` (pravidla html-validate nastavená jako `warn`),
`lokalni-adresy-v-textu` (localhost zmíněný v textu článku), `alt-obrazku` (`<img>` bez `alt`), `zbytecne-soubory`
(`.DS_Store`, `Thumbs.db`), `doporuceni` (chybí `<meta name="viewport">`, `robots.txt` zakazuje celý web, [2026-11-25] s Cloudflare Pages víc než 20 000 souborů – limit bezplatného tarifu, soubor nad
50 MB, nepoužité pravidlo v `ignore.txt`, html-validate není nainstalovaný).

## Přeskočení známých nálezů – `.site-checks/ignore.txt`

Když chybu nejde nebo nechcete hned opravit (např. odkaz nebo HTML v textu článku), zapište ji do
`.site-checks/ignore.txt` v tomto repozitáři. Na každém řádku je jedno pravidlo:

```
# <kontrola nebo *>  <soubor>  [text, který zpráva obsahuje]
neexistujici-cile  o-csp-v-2020/index.html  /demo-http-auth-v-obrazku
neexistujici-cile  *  /css/special-article-persistent-light-async.min.css
html-validate  nejaky-clanek/index.html  [no-implicit-button-type]
html-validate  *  <small> element is not permitted as content under <picture>
```

- kontrola: id z hranatých závorek za názvem kontroly (`neexistujici-cile`, `html-validate`…), `*` = všechny kontroly,
- soubor: cesta jako ve výpisu (bez čísla řádku), smí obsahovat `*` a `?`,
- text (nepovinný, zbytek řádku): přeskočí se jen nález, jehož zpráva text obsahuje. U html-validate to může být
  pravidlo (`[no-implicit-button-type]`), text zprávy nebo selektor (`#dialog-starter`).

Pravidlo, které nic nepřeskočilo (chyba je mezitím opravená), se vypíše jako upozornění, aby se dalo smazat. Pravidla
pro `html-validate` se za nepoužitá nehlásí, když se html-validate nespustil (není nainstalovaný).

## Tajné údaje – [2026-12-09]

Hesla, soukromé klíče a tokeny API do repozitáře nepatří: kdo repozitář má (u veřejného kdokoli), přečte je i ze
starších commitů – smazáním souboru nezmizí. Hlídají je tři vrstvy:

| Kde | Co prohledá | Čím |
|---|---|---|
| před commitem, vždy | textové soubory webu (bez nástrojů repozitáře a bez souborů, které git ignoruje) | kontrola `tajne-udaje` v `check-site.php` – vybrané druhy, které jdou poznat spolehlivě (tabulka výše) |
| před commitem, jen s nainstalovaným gitleaks | všechny soubory připravené ke commitu | gitleaks se stejným nastavením jako na GitHubu (`.githooks/pre-commit`) |
| na GitHubu: každý push a pull request, každý den ve 21:49 UTC, ručně | celou historii všech větví a značek, i binární soubory a nástroje repozitáře | gitleaks (`.github/workflows/secret-scan.yml`, v běhu workflow kontrol úloha „Tajné údaje“) – s nálezem se web nezveřejní |

**gitleaks** ([github.com/gitleaks/gitleaks](https://github.com/gitleaks/gitleaks), licence MIT) zná přes 200 druhů
tokenů a klíčů. Pravidla pro tento web jsou v `.github/gitleaks.toml` (soubor ze šablony): soukromý klíč JWK
(`SSO_PRIVATE_KEY`), hodnoty tajných proměnných API, soukromé klíče PKCS #8 v base64, klíče a salt z `wp-config.php`,
přihlašovací cookie WordPressu, adresy webhooků Discordu, Google Chat a token bota Telegramu, a podle cesty soubory, které
v repozitáři nesmí být ani jednou: `.dev.vars` a `.env`, lokální data wrangleru `.wrangler/` (databáze D1 s účty
a přístupovými klíči), zálohy databáze (`.sql`, `.sqlite`, `.db`, `.wpress`, složky zálohovacích pluginů – kromě migrací
D1 v `migrations/`), `wp-config.php`, soubory s klíči (`id_rsa`, `.pem`, `.key`, `.ppk`, `.kdbx`…), `.htpasswd`,
`.git-credentials`, `.netrc` a `debug.log`. Workflow stahuje gitleaks v pevné verzi a ověřuje ho kontrolním součtem
(`GITLEAKS_VERSION` a `GITLEAKS_SHA256` v `secret-scan.yml`). Hodnoty se nikde nevypisují (`--redact`): ve výpisu,
v anotacích a v souhrnu běhu je jen pravidlo, soubor, řádek, commit a otisk nálezu.

**Když gitleaks nebo kontrola `tajne-udaje` něco najde:**

1. **Skutečný tajný údaj považujte za prozrazený** – hned ho zneplatněte a vytvořte nový (token v Cloudflare nebo na
   GitHubu, nový klíč přes `node .site-checks/sso-keygen.mjs`, nové heslo, nový webhook). Pak ho odstraňte ze souboru
   (u článku ve WordPressu a export znovu). Když už je commit na GitHubu, zůstane v historii: u veřejného repozitáře nebo
   repozitáře, který mají další lidé, ho z historie odstraňte (například `git filter-repo`) a odešlete s `--force`.
2. **Nález, který tajný údaj není** (ukázka v článku, testovací klíč) nebo už je zneplatněný:
   - `tajne-udaje` (výpis `check-site.php`) se přeskočí v `.site-checks/ignore.txt` jako ostatní kontroly, třeba
     `tajne-udaje  muj-clanek/index.html  soukromý klíč PEM`,
   - nález gitleaks otiskem v souboru **`.site-checks/.gitleaksignore`** v tomto repozitáři (export ho nevytváří ani
     nepřepisuje). Otisk ukazuje souhrn běhu na GitHubu (sloupec Otisk) a výpis gitleaks (`Fingerprint`). Na každém řádku
     jeden otisk, nic za ním; komentáře jen na samostatných řádcích začínajících `#`:

     ```
     # ukázkový klíč v článku o JWK, žádný skutečný
     8b30b44c6f0e1d2a3b4c5d6e7f8091a2b3c4d5e6:muj-clanek/index.html:ddt-soukromy-klic-jwk:12
     # bez commitu = ve všech commitech i před commitem (posune-li se řádek, přestane platit)
     muj-clanek/index.html:ddt-soukromy-klic-jwk:12
     ```

**gitleaks na vlastním počítači** (nepovinné): stáhněte archiv pro svůj systém z vydání na
[github.com/gitleaks/gitleaks/releases](https://github.com/gitleaks/gitleaks/releases) (verze 8.25 nebo novější) a program
dejte do složky v PATH, nebo jeho celou cestu do proměnné prostředí `DDT_GITLEAKS`. Hook ho pak použije sám. Proměnnou
musí vidět i proces, který commit dělá – u exportu z WordPressu webový server.

**GitHub sám:** u veřejného repozitáře GitHub hledá známé druhy tokenů (secret scanning) a ochrana vašeho účtu (push
protection, zapnutá ve výchozím stavu) odmítne odeslat commit s tokenem, který pozná. Pro celý repozitář ji zapnete
v Settings → Advanced Security → Secret Protection → Push protection → Enable.

## Certifikáty a TLS – [2026-12-09]

Workflow **`.github/workflows/tls-check.yml`** („Kontrola certifikátů a TLS“) kontroluje živý web – ne obsah commitu,
proto běží samostatně: **každý den v 5:17 UTC**, ručně (Actions → Kontrola certifikátů a TLS → Run workflow, i s dalšími
doménami) a po pushi, který změní `CNAME`, `.github/hosting.env` nebo samotnou kontrolu. Zveřejnění webu neblokuje.
Nejdřív spustí testy kontroly (`tls-check.test.mjs`, bez internetu), pak `node .site-checks/tls-check.mjs`.

**Které domény:** z `CNAME`, její varianta s `www.` / bez `www.` (jen když má v DNS adresu), doména API přihlašování, když
je jinde než web (řádek `API_HOST` v `.github/hosting.env` – zapisuje ho export), a další z proměnné repozitáře
`DDT_TLS_HOSTS`. Bez `CNAME` (web na `*.github.io` nebo `*.pages.dev`) nekontroluje nic – certifikát tam spravuje GitHub
nebo Cloudflare.

**Co kontroluje** (❌ chyba = běh skončí chybou a GitHub pošle e-mail, ⚠️ varování a 💡 doporučení jsou v souhrnu běhu):

| Oblast | Chyba | Varování / doporučení |
|---|---|---|
| Certifikát | prohlížeče ho odmítnou (nedůvěryhodný, neúplný řetězec, podepsaný sám sebou), nepatří k doméně, vypršel / vyprší brzy (viz níže), slabý klíč RSA pod 2048 b, podpis SHA-1/MD5, Must-Staple bez přiložené odpovědi OCSP | vyprší brzy (viz níže), platnost delší než 398 dní, žádné vložené SCT (Certificate Transparency), mezilehlý certifikát vyprší |
| Zneplatnění | certifikát webu nebo mezilehlý je zneplatněný (CRL nebo OCSP; s důvodem, např. kompromitace klíče) | stav nejde ověřit, CRL nebo odpověď OCSP je prošlá |
| Uniklé klíče | veřejný klíč certifikátu webu nebo jiného platného certifikátu domény je v databázi kompromitovaných klíčů [pwnedkeys.com](https://pwnedkeys.com/) | – |
| Protokoly a šifry | běžný prohlížeč se nespojí (jen TLS 1.0/1.1, žádná společná šifra, slabé DH) | chybí TLS 1.3, server přijímá TLS 1.0/1.1, DHE pod 2048 b; 💡 šifry bez forward secrecy |
| HTTP | web jde načíst přes `http://` bez přesměrování na `https://`, úvodní stránka se nenačte | chybí hlavička `Strict-Transport-Security` (když doména není v seznamu HSTS preload), `max-age=0`; 💡 `max-age` pod rok |
| CAA | záznam CAA nepovoluje CA, která certifikát vydala (obnova selže) | záznamy CAA nejde zjistit; 💡 doména záznamy CAA nemá |
| Certificate Transparency | – | platné certifikáty domény nebo subdomén od CA, kterou web nepoužívá (ani hosting, ani CAA) – možné zneužití domény; certifikát zneplatněný kvůli kompromitaci klíče |
| Registrace domény | vyprší do 7 dní, pozastavená (hold), propadá (redemption, pending delete) | vyprší do 30 dní; 💡 DNSSEC vypnutý |
| security.txt | `/.well-known/security.txt` vypršel (pole `Expires`) | vyprší do 30 dní, chybí `Contact` nebo `Expires`; 💡 soubor chybí (šablona: Nástroje → Soubory .well-known) |

**Expirace certifikátu** se posuzuje podle délky jeho platnosti, protože automatická obnova (Cloudflare, GitHub Pages –
Let's Encrypt, Google Trust Services) proběhne zhruba ve třetině zbývající platnosti: varování, když zbývá méně než
čtvrtina (nejvýš 30 dní), chyba pod šestinu (nejvýš 14 dní). U 90denního certifikátu tedy varování pod 22,5 dne
a chyba pod 14 dní, u krátkodobých certifikátů úměrně méně.

**Zneplatnění** kontrola ověřuje sama přímo u certifikační autority – stáhne seznam CRL z certifikátu (a ověří jeho
podpis klíčem vydavatele), pošle dotaz OCSP (podpis odpovědi ověří, i když ji podepsal pověřený responder) a přečte
odpověď OCSP, kterou přikládá server. Tak pro certifikát webu i mezilehlé certifikáty až ke kořenové autoritě.
Let's Encrypt už OCSP nemá a certifikáty Google Trust Services pro Cloudflare ho také neuvádějí (ověřeno 9. 12. 2026) –
u nich stačí CRL.

**Služby třetích stran** dostanou jen název domény (nebo otisk veřejného klíče), nic dalšího: Cert Spotter
([sslmate.com](https://sslmate.com/ct_search_api/), certifikáty z Certificate Transparency), pwnedkeys.com,
[rdap.org](https://rdap.org/) (registrace domény) a [hstspreload.org](https://hstspreload.org/). Doména i její
certifikáty jsou v Certificate Transparency veřejné. Vypnout je jde proměnnou repozitáře `DDT_TLS_SKIP_SERVICES = true`
nebo parametrem `--skip-services`.

**Nastavení repozitáře** (Settings → Secrets and variables → Actions, vše nepovinné):

| Název | Druh | K čemu |
|---|---|---|
| `DDT_TLS_HOSTS` | proměnná | další domény ke kontrole, oddělené mezerou (subdomény s jinými službami, `host:port`) |
| `DDT_TLS_CAS` | proměnná | další CA, které pro doménu smí vydávat – jako domény ze záznamu CAA (např. `sectigo.com`); bez záznamů CAA se jinak za očekávané berou jen CA hostingu (Cloudflare: Let's Encrypt, Google Trust Services, SSL.com; GitHub Pages: Let's Encrypt) a CA certifikátů webu |
| `DDT_TLS_SKIP_SERVICES` | proměnná | `true` = bez služeb třetích stran (viz výše) |
| `CERTSPOTTER_API_TOKEN` | tajná hodnota | API klíč [sslmate.com](https://sslmate.com/signup?for=ct_search_api) – bez něj Cert Spotter povolí 100 dotazů za hodinu (běh potřebuje pár) |

**Co kontrola neumí:** šifry 3DES, RC4 a NULL Node.js nemá, takže je nabídnout nejde (prohlížeče také ne – server, který
umí jen je, odhalí hlavní spojení); záznamy SCT posílané rozšířením TLS místo vložených v certifikátu nevidí; podpisy
RSA-PSS u CRL a OCSP hlásí jako neověřitelné; registrovatelnou doménu určuje jako poslední dvě části názvu (u domén typu
`example.co.uk` je RDAP a Certificate Transparency nepřesné). GitHub plánovaný workflow vypne, když se v repozitáři
60 dní nic nepushne – pak ho zapněte v Actions → Kontrola certifikátů a TLS → Enable workflow.
