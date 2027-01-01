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
  domény v Certificate Transparency, registrace domény, [2026-12-23] na Cloudflare Pages i Google Safe Browsing
  vlastního webu. Zveřejnění neblokuje. Podrobnosti v sekci
  [Certifikáty a TLS](#certifikáty-a-tls--2026-12-09).
- [2026-12-25] **známé zranitelnosti závislostí a knihoven třetích stran** (`.github/workflows/dependency-check.yml`,
  `.site-checks/dependency-check.mjs`) – na GitHubu po každém pushi, každý den a ručně: balíčky npm, akce GitHubu,
  wrangler, gitleaks a knihovny JavaScriptu. Zveřejnění neblokuje. Podrobnosti v sekci
  [Zranitelnosti závislostí](#zranitelnosti-závislostí--2026-12-25).
- [2026-12-26] **kontrola živého webu po nasazení** (`.github/workflows/live-check.yml`, `.site-checks/live-check.mjs`)
  – na GitHubu po každém nasazení a ručně: na webu je opravdu verze z commitu, stránky, styly, skripty, hlavičky a API
  fungují. Podrobnosti v sekci [Kontrola živého webu](#kontrola-živého-webu--2026-12-26).
- [2026-12-31] **hlídač neporušenosti webu (WAICT)** (`.github/workflows/waict-watch.yml`,
  `.site-checks/waict-watch.mjs`) – jen se zapnutým WAICT: každé 4 hodiny, po nasazení a ručně ověří, že je na webu
  pořád to, co se z tohoto repozitáře nasadilo, a otisk manifestu zapíše do veřejného protokolu Sigstore.
  Podrobnosti v sekci [Hlídač neporušenosti webu (WAICT)](#hlídač-neporušenosti-webu-waict--2026-12-31).
- [2026-12-26] **testy v prohlížečích** (`.github/workflows/browser-tests.yml`, `.site-checks/browser-tests/`) – na GitHubu
  po pushi do výchozí větve, u pull requestů a ručně: všechny stránky a ovládání webu v Chromiu, Firefoxu a WebKitu (jádro
  Safari) a přístupnost. Zveřejnění neblokuje. Podrobnosti v sekci
  [Testy v prohlížečích](#testy-v-prohlížečích--2026-12-26).
- [2026-12-26] **bezpečnost vlastního kódu (CodeQL)** (`.github/workflows/codeql.yml`, `.site-checks/codeql.mjs`) – na
  GitHubu po pushi do výchozí větve, každé pondělí a ručně: jestli se data z internetu nedostanou tam, kde by šla zneužít.
  Zveřejnění neblokuje. Podrobnosti v sekci [CodeQL](#codeql--2026-12-26).
- [2026-12-10] **rozesílání článků sledujícím ve fediverzu** (`.github/workflows/activitypub-delivery.yml`,
  `.site-checks/activitypub-deliver.mjs`) – jen se zapnutým účtem webu ve fediverzu: po nasazení, každé 2 hodiny
  a ručně zavolá `/api/activitypub/deliver`. Popis ve `functions/README.md`, sekce „Fediverzum (ActivityPub)“.
- [2026-12-15] **odesílání zmínek (Webmention)** (`.github/workflows/webmention-sending.yml`,
  `.site-checks/webmention-send.mjs`) – jen se zapnutým odesíláním zmínek: po nasazení, každých 6 hodin a ručně zavolá
  `/api/webmention-send`. Popis ve `functions/README.md`, sekce „Odesílání zmínek (Webmention)“.
- [2026-12-23] **archivace v Internet Archive** (`.github/workflows/internet-archive.yml`,
  `.site-checks/internet-archive-save.mjs`) – jen se zapnutou volbou „Archivovat po nasazení“: po nasazení, jednou denně
  a ručně volá `/api/internet-archive`, dokud funkce pošle do Save Page Now nové a upravené stránky (nejvýš 6 za minutu,
  25 minut). Klíče archive.org jsou jen v tajných proměnných projektu Pages. Popis ve `functions/README.md`, sekce
  „Internet Archive“.
- [2026-12-16] **obnovení odběrů novinek (WebSub)** (`.github/workflows/websub-renewal.yml`, `.site-checks/websub-renew.mjs`)
  – jen se zapnutým příjmem novinek zpřátelených webů: dvakrát denně a ručně zavolá `/api/websub/renew`. Popis ve
  `functions/README.md`, sekce „Novinky zpřátelených webů (WebSub)“.
- [2026-12-16] **publikování na Bluesky** (`.github/workflows/bluesky-publishing.yml`, `.site-checks/bluesky-publish.mjs`) – jen se
  zapnutou volbou „Publikovat články na Bluesky“: po nasazení a ručně (i jako zkouška) zapíše na účet záznamy článků
  z `.github/bluesky.json` a o nových článcích pošle příspěvek. Potřebuje tajemství `BLUESKY_APP_PASSWORD` (heslo aplikace
  ze služby, kde účet je: <https://bsky.app/settings/app-passwords> nebo <https://wsocial.eu/settings/app-passwords>),
  bez něj jen upozorní. Popis v README šablony, sekce „Bluesky (AT Protocol)“.

[2026-11-25] **Kam se zveřejňuje** určuje soubor `.github/hosting.env`, který vytváří export z nastavení WordPressu
**Hosting statického webu** (Nastavení → Samostatné části a volby šablony):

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
Ten export nevytváří ani nepřepisuje. [2026-12-25] Stejně tak `.site-checks/.gitleaksignore` a `.site-checks/dependency-ignore.txt`.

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
# … bez služeb třetích stran (Cert Spotter, pwnedkeys.com, rdap.org, hstspreload.org, Google Safe Browsing), nebo jen vybrané domény:
node .site-checks/tls-check.mjs --skip-services
node .site-checks/tls-check.mjs example.cz api.example.cz
# … a její testy (bez internetu; spouští je i check-site.php s testy API):
node --test .site-checks/tls-check.test.mjs
# [2026-12-25] známé zranitelnosti závislostí, stejně jako workflow dependency-check.yml, a testy kontroly (bez internetu):
node .site-checks/dependency-check.mjs
node --test .site-checks/dependency-check.test.mjs
# [2026-12-26] živý web proti commitu, stejně jako workflow live-check.yml (--no-wait = bez opakování 3 minuty), všechny
# soubory webu místo vzorku, a testy kontroly (bez internetu):
node .site-checks/live-check.mjs --no-wait
node .site-checks/live-check.mjs --no-wait --all
node --test .site-checks/live-check.test.mjs
# [2026-12-31] hlídač neporušenosti webu (WAICT) proti poslednímu commitu tohoto klonu, celý web místo části, a testy
# hlídače (bez internetu). Do protokolu Sigstore zapisuje jen workflow na GitHubu:
node .site-checks/waict-watch.mjs --no-wait
node .site-checks/waict-watch.mjs --no-wait --all
node --test .site-checks/waict-watch.test.mjs
# [2026-12-26] testy v prohlížečích, stejně jako workflow browser-tests.yml (sekce „Testy v prohlížečích“):
cd .site-checks/browser-tests && npm ci && npx playwright install && npx playwright test
# [2026-12-26] testy zpracování výsledků CodeQL (samotná analýza je v sekci „CodeQL“):
node --test .site-checks/codeql.test.mjs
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
# [2026-12-23] Internet Archive (functions/README.md, stejnojmenná sekce): testy a ruční běh archivace (bez čekání na nasazení):
node --test .site-checks/internet-archive.test.mjs
node .site-checks/internet-archive-save.mjs --no-wait
# [2026-12-23] Google Safe Browsing (functions/README.md, stejnojmenná sekce):
node --test .site-checks/safe-browsing.test.mjs
# [2026-12-31] tajné odkazy na přijaté soubory (functions/README.md, sekce „Odkazy na přijaté soubory“):
node --test .site-checks/upload-links.test.mjs
# [2026-12-23] hlášení prohlížečů (Reporting API – functions/README.md, sekce „Hlášení prohlížečů (Reporting API)“):
node --test .site-checks/browser-reports.test.mjs
# [2026-12-23] ankety (functions/README.md, sekce „Ankety“):
node --test .site-checks/polls.test.mjs
# [2026-12-23] objednávky e-shopu (functions/README.md, sekce „Objednávky e-shopu“):
node --test .site-checks/orders.test.mjs
# [2026-12-24] expedice e-shopu skladovou službou (functions/README.md, sekce „Expedice objednávek“): testy a ruční synchronizace:
node --test .site-checks/fulfilment.test.mjs
node .site-checks/shop-fulfilment-sync.mjs
# [2026-12-23] Bing Webmaster Tools (functions/README.md, stejnojmenná sekce):
node --test .site-checks/bing-webmaster.test.mjs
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
| `neexistujici-cile` | odkazy, obrázky, skripty, styly, `srcset`, `url()` v CSS, adresy v sitemapě, RSS, `robots.txt` a webmanifestu, které ve webu nejsou. GitHub Pages rozlišuje velikost písmen, kontrola také. [2026-12-31] Tajné odkazy na přijaté soubory (`/R2/<token>/<název>`, vydává je `functions/R2/`) nehlásí – jestli ještě platí, nepozná |
| `neexistujici-kotvy` | `#kotva` (na stejné i jiné stránce), pro kterou na cílové stránce není prvek s tím `id` |
| `stranka-404` | relativní adresy ve `404.html` – stránka se zobrazuje na libovolné adrese, adresy musí začínat `/` |
| `integrity` | atribut `integrity` (SRI) u `<script>` a `<link>`, který nesouhlasí se souborem (prohlížeč by soubor zablokoval) |
| `lokalni-adresy` | adresy lokálního webu (`localhost`, `127.0.0.1`, `*.test`, `*.local` a [2026-12-02] adresa WordPressu, ze kterého export běží – proměnná `DDT_STATIC_EXPORT_LOCAL_HOSTS` nebo `--local-host=`, třeba `wp.iiic.dev`) v odkazech, atributech, sitemapě a JSON |
| `http-na-https` | skripty, styly, obrázky a další soubory přes `http://` (na https stránce je prohlížeč zablokuje) |
| `kanonicka-adresa` | `rel="canonical"` a `og:url` musí být celá adresa na doméně webu, nejvýš jeden canonical |
| `xml` | platnost XML: sitemapa, RSS, XSL, SVG |
| `json` | platnost JSON: soubory `.json` a `.webmanifest`, `<script type="application/ld+json">`, `importmap`, `speculationrules` |
| `testy-api` | [2026-11-25] testy API přihlašování přístupovými klíči ve `functions/` (`node --test` se soubory `.site-checks/*.test.mjs`): ověřování odpovědí WebAuthn, podvržené a poškozené odpovědi, token pro přihlášení do WordPressu (`sso-token.test.mjs`), [2026-12-04] přijímání souborů do R2 (`file-upload.test.mjs`), [2026-12-08] kvóta přijímání (`upload-quota.test.mjs`), [2026-12-08] oznámení vlastníkovi o nových souborech – fronta, e-mail, webhooky, šifrování Web Push podle příkladu z RFC 8291 a `/api/upload-notify` (`upload-notify.test.mjs`; testy nad D1 používají `d1-memory.mjs` – SQLite v paměti se schématem z `migrations/`, Node 22.5+), [2026-12-31] tajné odkazy na přijaté soubory (`upload-links.test.mjs`). Jen když repozitář má složku `functions/`; bez Node.js upozornění, na GitHubu chyba |
| `overovaci-soubory-google` | [2026-12-19] ověřovací soubory Google Search Console (`google….html` v kořeni s obsahem `google-site-verification: …`, vytváří je export z Nástroje → Google Search Console): nekontrolují se jako stránky, jen obsah musí být přesně `google-site-verification: <název souboru>`. S webem na Cloudflare Pages navíc pravidlo `/<název> /<název bez .html> 200` v `_redirects` (jinak Cloudflare adresu s `.html` přesměruje na adresu bez přípony) a s Content-Security-Policy s nonce vynechání souboru v `.github/cloudflare-routes.json` (pravidla `_redirects` se na požadavky obsloužené Pages Functions nepoužijí) |
| `waict` | [2026-12-31] web, který posílá hlavičku WAICT (`Integrity-Policy-WAICT-v1` v `_headers`, export ji přidá z Nástroje → WAICT): manifest s otisky ve webu je, je platný a na konci názvu má otisk svého obsahu; otisky sedí se soubory; stránky nenačítají skript, styl, rám ani vložený objekt a nemají vložený kód, který v manifestu není (jen druhy, které hlavička zapíná); `.well-known/waict-enroll` patří ke stejnému manifestu nebo má samé nuly (odhláška). Chyba je to, jen když hlavička něco vynucuje (`enforce`) – prohlížeč by to zablokoval. Jinak je to upozornění `waict-upozorneni`. Po ruční úpravě souboru webu spusťte export znovu, otisky počítá on. [2027-01-01] Každá stránka se posuzuje podle hlavičky, kterou z `_headers` dostane ona. Stránka, kterou middleware posílá beze změny (`CSP_NONCE_SKIP` ve `wrangler.toml`), musí mít v `_headers` vlastní Content-Security-Policy a v ní otisky všech svých skriptů a stylů. Stránka bez politiky je chyba vždy |
| `html-validate` | HTML linter html-validate: obsah prvků, atributy, přístupnost (odkaz bez textu, `<button>` bez `type`…). Pravidla jsou v `htmlvalidate.mjs` – doporučená sada, vypnutý jen styl zápisu, který vytváří DOMDocument, a povolené hodnoty atributů bez uvozovek (volba exportu „Odebrat nepotřebné uvozovky“, [2026-12-09]). Zpráva začíná názvem pravidla v hranatých závorkách a končí selektorem prvku (celé `<body>` je na jednom řádku) |

Upozornění (commit nezastaví): `html-validate-upozorneni` (pravidla html-validate nastavená jako `warn`),
`waict-upozorneni` ([2026-12-31] totéž co `waict`, když hlavička WAICT jen hlásí),
`lokalni-adresy-v-textu` (localhost zmíněný v textu článku), `alt-obrazku` (`<img>` bez `alt`), `zbytecne-soubory`
(`.DS_Store`, `Thumbs.db`), `doporuceni` (chybí `<meta name="viewport">`, `robots.txt` zakazuje celý web, [2026-11-25] s Cloudflare Pages víc než 20 000 souborů – limit bezplatného tarifu, soubor nad
50 MB, nepoužité pravidlo v `ignore.txt`, html-validate není nainstalovaný, [2027-01-01] vzor, který je v `_headers` dvakrát –
Cloudflare použije jen poslední blok a hlavičky z dřívějšího nepošle).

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

- kontrola: id z hranatých závorek za názvem kontroly (`neexistujici-cile`, `html-validate`…), `*` = všechny kontroly
  [2026-12-31] kromě `waict` a `waict-upozorneni`. Ty nehledají chyby ve stránce, ale jestli se soubor od exportu nezměnil,
  a vynechat je jde jen jejich vlastním id,
- soubor: cesta jako ve výpisu (bez čísla řádku), smí obsahovat `*` a `?`,
- text (nepovinný, zbytek řádku): přeskočí se jen nález, jehož zpráva text obsahuje. U html-validate to může být
  pravidlo (`[no-implicit-button-type]`), text zprávy nebo selektor (`#dialog-starter`).

[2026-12-31] Stránku s výjimkou ze všech kontrol (`*  slip39/index.html`, bez textu) vynechají i
[testy v prohlížečích](#testy-v-prohlížečích--2026-12-26). Je to pro hotové stránky, které nejsou ze šablony, třeba nástroj
ze složky `static-export/site-files/` šablony. Odkazy, které na ni vedou z jiných stránek, se ověřují dál a tajné údaje
v ní na GitHubu hledá gitleaks.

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
`.git-credentials`, `.netrc` a `debug.log`. [2026-12-31] Otisky souborů v manifestech WAICT
(`.well-known/waict/manifests/`) se jako klíče nehlásí, skutečný token v nich ano.
Workflow stahuje gitleaks v pevné verzi a ověřuje ho kontrolním součtem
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
| [2026-12-23] Google Safe Browsing (jen hosting Cloudflare Pages, doména z `CNAME`) | Google má úvodní stránku nebo stránku ze sitemapy na seznamu nebezpečných stránek (phishing, malware…) – prohlížeče na ní ukazují varování | klíč `GOOGLE_API_KEY` nemá povolené Safe Browsing API, chyba API; 💡 chybí klíč nebo funkce `/api/safe-browsing` (starší export), zkontrolována jen část adres |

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
certifikáty jsou v Certificate Transparency veřejné. [2026-12-23] Google Safe Browsing volá funkce webu
`/api/safe-browsing` (po částech `?part=N`, nejvýš 10) – kontrola sama Googlu nic neposílá a Google dostane jen začátky
otisků adres (`functions/README.md`, sekce „Google Safe Browsing“). Vypnout je jde proměnnou repozitáře `DDT_TLS_SKIP_SERVICES = true`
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

## Zranitelnosti závislostí – [2026-12-25]

Workflow **`.github/workflows/dependency-check.yml`** („Zranitelnosti závislostí“) porovná cizí kód v repozitáři
s veřejnými databázemi známých zranitelností: **po každém pushi** do výchozí větve, **každý den ve 4:53 UTC** (nové
zranitelnosti přibývají i bez změny webu) a ručně (Actions → Zranitelnosti závislostí → Run workflow). Zveřejnění webu
neblokuje. Skript `dependency-check.mjs` nepotřebuje žádné balíčky z npm.

| Co | Odkud to čte | Databáze |
|---|---|---|
| Balíčky npm a Composeru | `package-lock.json`, `composer.lock`, `vendor/composer/installed.json` | [OSV.dev](https://osv.dev/) (GitHub Advisory Database a další) |
| Akce GitHubu | `uses:` ve workflows; značku jako `v7` převede na verzi, na kterou právě ukazuje | OSV.dev |
| Nástroje ve workflows | `nastroj@1.2.3` pro npx (wrangler) i se vším, co s ním npm dnes nainstaluje; programy z vydání na GitHubu (gitleaks) | OSV.dev |
| Knihovny JavaScriptu zkopírované do webu nebo načítané z CDN | obsah a názvy souborů `.js` a `.mjs`, `package.json` bez zámku, adresy unpkg.com, jsDelivr, cdnjs a esm.sh s verzí | [Retire.js](https://retirejs.github.io/retire.js/) a OSV.dev |
| WordPress (jen v repozitáři s WordPressem) | jádro a knihovny v něm, hlavičky pluginů a šablon | [WPVulnerability](https://www.wpvulnerability.net/), wordpress.org, OSV.dev |

**Úrovně:** ❌ chyba ukončí běh chybou a GitHub pošle e-mail, ⚠️ varování je jen v souhrnu běhu (Actions → běh → Summary).

- Chyba: zranitelnost střední a vyšší závažnosti (i bez uvedené závažnosti), škodlivý balíček, verze WordPressu, kterou
  wordpress.org označuje za nebezpečnou, plugin stažený z wordpress.org kvůli bezpečnosti a nedostupná databáze OSV.dev
  (bez ní kontrola neproběhla).
- Varování: nízká závažnost, knihovna přibalená v jádře WordPressu (opraví ji jen nová verze WordPressu), balíček jen pro
  vývoj cizí šablony nebo pluginu (na webu není) a výpadek ostatních databází.

**Když kontrola něco najde:** aktualizujte závislost na verzi ze sloupce Zranitelnosti („opraveno v…“). Nástroje
a akce tohoto repozitáře mají verze ve šabloně (`static-export/repository/`), html-validate v `.site-checks/package.json`
a `package-lock.json`, wrangler v `site-checks.yml`. Když oprava ještě není nebo se zranitelnost webu netýká, zapište
výjimku do **`.site-checks/dependency-ignore.txt`** (export ho nevytváří ani nepřepisuje):

```
# číslo zranitelnosti (GHSA, CVE…)  [balíček]  [do RRRR-MM-DD]  # důvod
GHSA-xxxx-xxxx-xxxx  wrangler  do 2027-02-01  # čeká na novou verzi
# * = všechny zranitelnosti balíčku
*  tinymce
```

Po zadaném dni se nález zase hlásí. Výjimku, která už není potřeba, kontrola ohlásí jako doporučení.

**Co se posílá ven:** jen názvy a verze cizích balíčků. Vlastní kód skript pozná podle domény webu (`CNAME`) a účtu
vlastníka repozitáře na GitHubu v hlavičce pluginu, šablony nebo v `package.json`, nikam ho neposílá a vypíše ho jako
neověřený.

**Nastavení repozitáře** (Settings → Secrets and variables → Actions → Variables, nepovinné):

| Proměnná | K čemu |
|---|---|
| `DDT_DEPENDENCIES_FAIL_LEVEL` | od jaké závažnosti je nález chyba: `low`, `moderate` (výchozí), `high`, `critical` |
| `DDT_DEPENDENCIES_OWN` | další vlastní domény oddělené mezerou |

**Co kontrola neumí:** najde jen zranitelnosti, které už někdo zveřejnil. Knihovnu JavaScriptu bez zámku pozná, jen když ji
zná Retire.js (kolem 80 knihoven). Verze PHP a Node.js ve workflows (vždy poslední opravná) ani služby Cloudflare neověřuje.

## Kontrola živého webu – [2026-12-26]

Workflow **`.github/workflows/live-check.yml`** („Kontrola živého webu“) se spustí po úspěšném dokončení „Kontroly
a zveřejnění statického webu“ a ručně (Actions → Kontrola živého webu → Run workflow, i se všemi soubory webu). Stáhne
stránky z internetu a porovná je s nasazeným commitem. Jen čte, nic nemění a předchozí verzi webu nevrací. Tajné hodnoty
ani nastavení nepotřebuje.

| Co | Co se ověří |
|---|---|
| Úvodní stránka a nejnovější článek (první v RSS) | odpověď 200 a stejný obsah jako v commitu |
| Styly, skripty, písma a obrázky těchto stránek | stejný obsah a typ, se kterým je prohlížeč použije |
| Změněné stránky a soubory | stejný obsah jako v commitu; rovnoměrný vzorek nejvýš 20 stránek a 30 souborů |
| Smazané stránky a soubory | na webu už nejsou (nejvýš 10) |
| RSS, sitemapa, `robots.txt`, service worker, manifest | stejný obsah jako v commitu |
| Neexistující adresa | odpověď 404 a stránka 404 webu |
| `wrangler.toml`, `functions/`, `migrations/`, `.github/`… | na webu nejsou |
| Hlavičky z `_headers` a Content-Security-Policy s nonce (jen Cloudflare Pages) | hlavičky dorazí ([2027-01-01] chybějící Content-Type nebo Content-Security-Policy je chyba, ostatní varování), nonce mají všechny skripty a styly a v každé odpovědi je jiný |
| [2026-12-31] WAICT (jen když stránky posílají hlavičku `Integrity-Policy-WAICT-v1`) | manifest je stejný jako v commitu a na stránkách není skript ani styl, který v něm chybí. Stránky s kontrolou HTML (`mode-document`) sedí do posledního bajtu |
| API (jen s hostingem GitHub + Cloudflare) | `/api/auth/me` i s dotazem do databáze D1; se zapnutými funkcemi fediverzum, IndieAuth a API pro aplikace Mastodon |

U stránek se před porovnáním odebere nonce a sjednotí mezery, protože je mění `functions/_middleware.js`. [2026-12-31]
Adresa `http://` z commitu smí být na webu `https://`, přepisuje ji funkce Cloudflare Automatic HTTPS Rewrites. Stránky,
které skládá Pages Function (`/fediverzum/`), se s commitem neporovnávají, stačí odpověď 200. [2027-01-01] U stránek
s kontrolou HTML (WAICT) se hlásí i tyhle rozdíly, prohlížeč u nich počítá otisk celého HTML.

**Úrovně:** ❌ chyba ukončí běh chybou a GitHub pošle e-mail, ⚠️ varování je jen v souhrnu běhu (Actions → běh → Summary).
Co nesedí hned po nasazení, se zkouší znovu po 20 s, nejvýš 3 minuty. Když je ve výchozí větvi mezitím novější commit,
nálezy jsou jen varování a web ověří další běh.

| Nález | Co s ním |
|---|---|
| na webu je verze z předchozího commitu | v Cloudflare (Workers & Pages → projekt → Deployments) zkontrolujte, které nasazení je produkční; případně Actions → Kontroly a zveřejnění statického webu → Re-run all jobs |
| obsah není stejný jako v commitu | zpráva ukáže první rozdíl. Bývá to volba Cloudflare, která stránky upravuje (Email Address Obfuscation, Rocket Loader) |
| mezipaměť Cloudflare vydává starší verzi | WordPress: Nástroje → Nastavení Cloudflare → vyčištění mezipaměti |
| [2026-12-31] WAICT: skript nebo styl v manifestu není | do stránky ho přidal až server, většinou Cloudflare (Web Analytics, JavaScript Detections, Rocket Loader). Vypněte ho tam, nebo ve WordPressu Nástroje → WAICT nechte skripty na „Jen hlásit“ |
| [2027-01-01] HTML nesedí do posledního bajtu (`mode-document=…`) | stránku cestou upravila funkce Cloudflare nebo middleware, zpráva řekne jak. Řešení je v sekci hlídače níže |
| soubor je veřejně na webu | web nasadil jiný proces než `site-checks.yml`, třeba propojení projektu Pages s repozitářem |
| Cloudflare požadavek zastavil | ochrana před roboty nebo režim Pod útokem nepustí ani tuhle kontrolu |
| `/api/…`: odpověď 500 | Cloudflare → projekt → Functions → Logs; často chybějící migrace D1 nebo tajná proměnná |

## Hlídač neporušenosti webu (WAICT) – [2026-12-31]

Jen se zapnutým WAICT (WordPress: Nástroje → WAICT). Prohlížeč s WAICT pozná vyměněný soubor, ale ne ten, ke kterému
někdo na hostingu vyměnil i manifest. Repozitář na GitHubu je od hostingu oddělený, proto se živý web porovnává s ním.
Workflow **`.github/workflows/waict-watch.yml`** běží každé 4 hodiny, po každém nasazení a ručně (Actions → Hlídač
neporušenosti webu (WAICT) → Run workflow, i s celým webem najednou). Na webu jen čte. Tajné hodnoty ani nastavení
nepotřebuje.

| Co se porovná s naposledy nasazeným commitem | Kdy |
|---|---|
| hlavička `Integrity-Policy-WAICT-v1`, manifest a `/.well-known/waict-enroll` | při každém běhu |
| úvodní stránka a [2027-01-01] stránky s vlastním pravidlem, všechno, co načítají, a `sw.js` | při každém běhu |
| ostatní skripty a styly | po částech, všechny během dne |
| ostatní stránky, obrázky, písma a další soubory | po částech, všechny během týdne |

Celý web najednou ne, protože každou staženou stránku Cloudflare počítá do návštěvnosti. Stránky, které skládá Pages
Function (`/fediverzum/`), se neporovnávají.

**Stránky s vlastním pravidlem – [2027-01-01]:** stránka, u které záleží na každé změně, má pravidlo ve WordPressu
(Nástroje → WAICT → Pravidla pro jednotlivé stránky). Hlídač ji pozná podle bloku s její úplnou adresou v `_headers`
a ověří ji při každém běhu. V souhrnu je u ní vlastní řádek, třeba „/slip39/ beze změny od commitu … (datum), SHA-256 …“.
Otisk je stejný, jaký ukáže WordPress nebo `sha256sum slip39/index.html` v klonu repozitáře. Stránka s kontrolou HTML
(`mode-document` v hlavičce) musí sedět do posledního bajtu. Novou verzi stránky hlídač nehlásí, porovnává s nasazeným
commitem.

**Úrovně:** ❌ chyba ukončí běh chybou a GitHub pošle e-mail, ⚠️ varování je jen v souhrnu běhu (Actions → běh →
Summary). Co nesedí, se zkouší znovu po 20 s, nejvýš 3 minuty. Když se mezitím začne nasazovat jiná verze, nálezy jsou
jen varování a web ověří běh po jejím nasazení.

| Nález | Co s ním |
|---|---|
| obsah nebo manifest, který v repozitáři nikdy nebyl | **nejzávažnější nález:** soubory na hostingu mohl změnit někdo jiný. Nejdřív vylučte funkce Cloudflare, které soubory mění: Polish (obrázky), Email Address Obfuscation a Rocket Loader (stránky). Když jsou vypnuté, postup je pod tabulkou |
| jiná verze, z commitu … | na webu je starší nasazení nebo starý soubor v mezipaměti. V Cloudflare (Workers & Pages → projekt → Deployments) má být produkční poslední nasazení, mezipaměť vyčistí WordPress: Nástroje → Nastavení Cloudflare |
| odpověď 404 nebo jiná místo 200, web neodpověděl | soubor na webu chybí, nebo má hosting výpadek. Když to trvá, nasaďte web znovu (krok 3 pod tabulkou) |
| chybí hlavička, hlavička má jiné volby | nejspíš ji odebírá nebo mění pravidlo v Cloudflare (Rules → Transform Rules) |
| Kód navíc: … v manifestu není | skript nebo styl do stránky přidal až server, většinou funkce Cloudflare (Web Analytics, JavaScript Detections, Rocket Loader). Vypněte ji tam. Když ho nepoznáváte, postupujte jako u neznámého obsahu |
| [2027-01-01] HTML nesedí do posledního bajtu | stránku s kontrolou HTML něco cestou upravilo a zpráva říká co. Přepsané `http://`: ve WordPressu Nástroje → Nastavení Cloudflare vypněte Automatic HTTPS Rewrites, nebo odkaz ve stránce opravte na `https://`. Přidaný skript: jako „Kód navíc“. Doplněný nonce: web nasadil jiný commit nebo chybí `CSP_NONCE_SKIP` ve `wrangler.toml`, spusťte export a nasaďte ho. Varování to je, když režim jen hlásí a změna je neškodná |
| na webu je novější commit | nasadil ho jiný proces než `site-checks.yml`, většinou propojení projektu Pages s repozitářem. Na kontroly nečeká, vypněte ho: projekt Pages → Settings → Build → Branch control |
| Cloudflare požadavek zastavil | ochrana před roboty nebo režim Pod útokem hlídače nepustily, takže web teď nikdo nehlídá |
| nasazený commit nejde zjistit, GitHub neodpověděl | většinou výpadek GitHubu, stačí počkat na další běh |

**Když je na webu obsah, který v repozitáři nikdy nebyl:**

1. V Cloudflare zjistěte, kdo a kdy web změnil: Workers & Pages → projekt → Deployments a Audit Logs účtu.
2. Změňte heslo k účtu Cloudflare, zkontrolujte dvoufázové ověření, členy účtu a tokeny API. Místo tokenu
   `CLOUDFLARE_API_TOKEN` vytvořte nový, uložte ho na GitHubu (Settings → Secrets and variables → Actions) a starý
   zrušte.
3. Nasaďte web znovu (Actions → Kontroly a zveřejnění statického webu → Run workflow) a vyčistěte mezipaměť Cloudflare.
4. Spusťte hlídače s celým webem.

**Zápis do protokolu Sigstore:** když je web v pořádku a otisk jeho manifestu ještě zapsaný není, zapíše ho druhá úloha
workflow do veřejného protokolu [Sigstore](https://www.sigstore.dev/), pro každý manifest jednou. V záznamu je otisk
a adresa manifestu, název repozitáře a workflow, commit a čas. Změnit ani smazat ho v protokolu nejde. Záznamy ukazuje
Actions → Attestations. Zapisuje se jen z veřejného repozitáře a s volbou „Zapisovat otisky manifestů do veřejného
protokolu Sigstore“ ve WordPressu (řádek `WAICT_RECORD=true` v `.github/hosting.env`).

Že manifest na webu pochází z tohoto repozitáře, ověří kdokoli i bez hlídače nástrojem
[GitHub CLI](https://cli.github.com/):

```sh
curl -O https://example.cz/.well-known/waict/manifests/web_…    # celá adresa je v hlavičce úvodní stránky
gh attestation verify web_… --repo uzivatel/repozitar
```

**Co hlídač neumí**

- Upozorní jen vlastníka repozitáře, návštěvníky přímo nechrání.
- Kdo ovládne hosting, může hlídači ukázat správné soubory a návštěvníkům jiné. Pozná ho podle adres GitHubu.
- Kdo ovládne účet na GitHubu, může změnit web i hlídače.
- Po 60 dnech bez pushe GitHub ve veřejném repozitáři plánované běhy vypne. Zapnou se v Actions → Hlídač neporušenosti
  webu (WAICT) → Enable workflow.

## Testy v prohlížečích – [2026-12-26]

Workflow **`.github/workflows/browser-tests.yml`** („Testy v prohlížečích“) spustí web z commitu jako místní kopii a projde ho
nástrojem [Playwright](https://playwright.dev/) v Chromiu, Firefoxu a WebKitu, jádru Safari. Běží po pushi do výchozí větve,
u pull requestů a ručně (Actions → Testy v prohlížečích → Run workflow). Zveřejnění webu neblokuje, tajné hodnoty ani
nastavení nepotřebuje.

| Co | Co se ověří |
|---|---|
| Každá stránka ve všech třech prohlížečích, na počítači (1280 px) i na telefonu (360 a 320 px) | žádná chyba JavaScriptu, nenačtený soubor ani obrázek, žádné porušení Content-Security-Policy; stránka se vejde na šířku a žádný text není uříznutý |
| Staré adresy článků | vedou na existující stránku |
| Ovládání | přepínač vzhledu, „číst více“, cesta z dlaždice do článku a zpátky, okno převzatého článku (klávesnicí), odpověď z fediverza, tlačítko nahoru, service worker |
| Účet s přístupovým klíčem (jen v Chromiu a s API na doméně webu) | založení, odhlášení, přihlášení a smazání, v prázdné místní databázi |
| Přístupnost (jen v Chromiu) | pravidla WCAG 2.2 A a AA nástrojem [axe-core](https://github.com/dequelabs/axe-core), ve světlém i tmavém vzhledu |

Na webu s více než 150 stránkami se zkouší rovnoměrný vzorek. Co web nemá (třeba odpověď z fediverza), se vynechá a souhrn
to uvede. [2026-12-31] Vynechají se i stránky, které mají v `.site-checks/ignore.txt` výjimku ze všech kontrol
(`*  soubor`), souhrn je také vypíše.

Místní kopii spouští `server.mjs` ve `wrangler pages dev`, takže má i Pages Functions, hlavičky z `_headers` a databázi D1.
Prohlížeče ji vidí pod adresou živého webu, protože chodí přes proxy, která nic jiného nepustí. Živý web ani cizí servery
tedy testy nenavštíví. Cizí obrázky dostanou náhradu, ostatní cizí požadavky skončí chybou, která se nepočítá.

**Úrovně:** ❌ chyba ukončí běh chybou a GitHub pošle e-mail. ⚠️ varování znamená, že test prošel až na druhý pokus. 💡 známý
nález je jen v souhrnu běhu (Actions → běh → Summary). Po chybě je na stránce běhu v části Artifacts zpráva se záznamem
průběhu: rozbalte ji a v `.site-checks/browser-tests` spusťte `npx playwright show-report <složka>`.

**Známé nálezy** jsou i s důvody v `browser-tests/known.mjs`. Patří tam jen to, co se teď opravovat nebude, nový nález je
chyba. Jakmile se některý přestane objevovat, souhrn navrhne jeho záznam smazat. Soubor se upravuje ve šabloně.

**Ruční spuštění** ve složce `.site-checks/browser-tests`:

```sh
npm ci                                        # jednou, a po změně verzí v package.json
npx playwright install                        # jednou: stáhne prohlížeče (na disku 1,6 GB)
npx playwright test                           # všechno; souhrn se vypíše na konci
npx playwright test --project=firefox         # jen jeden prohlížeč: chromium, firefox, webkit
npx playwright test controls -g "číst více"   # jen ovládání (pages, accessibility, controls) a test podle názvu
npx playwright show-report node_modules/.cache/zprava
node server.mjs                               # nechá místní kopii běžet, opakované testy ji použijí a začnou hned
```

Zkouší se soubory, o kterých ví git, nové stránky proto nejdřív přidejte (`git add -A`). Kopie běží na portech 8791 a 8792,
jiný první port nastaví proměnná `DDT_BROWSER_TESTS_PORT`. Varování s `ERR_NETWORK_CHANGED` není chyba webu: počítači se během
testu změnila síť, třeba se přepojila VPN.

**Co testy nepoznají:** WebKit z Playwrightu je jádro Safari, ne celý Safari na iPhonu. Automat najde jen část chyb
přístupnosti, třeba jestli web dává smysl ve čtečce obrazovky, nepozná. Vlastní test zatím nemají ankety, e-shop a čtení
stránek offline.

## CodeQL – [2026-12-26]

Workflow **`.github/workflows/codeql.yml`** („Bezpečnost kódu (CodeQL)“) hledá bezpečnostní chyby ve vlastním kódu webu
nástrojem [CodeQL](https://codeql.github.com/) od GitHubu. Kód nespouští. Sleduje, kudy v něm projdou data, která může poslat
kdokoli z internetu, a ohlásí místa, kde by šla zneužít, třeba když se část adresy dostane do textu SQL dotazu. Běží po pushi
do výchozí větve, každé pondělí (v CodeQL přibývají pravidla) a ručně (Actions → Bezpečnost kódu (CodeQL) → Run workflow).
Zveřejnění webu neblokuje a tajné hodnoty nepotřebuje.

| Část | Co se kontroluje | Pravidla |
|---|---|---|
| API | `functions/` | vlastní, `.github/codeql/queries/` |
| Skripty | JavaScript stránek a nástrojů repozitáře, i `functions/` | výchozí sada CodeQL |
| Workflows | `.github/workflows/` | výchozí sada CodeQL |

**Nastavení repozitáře:** výchozí nastavení CodeQL musí zůstat vypnuté (Settings → Advanced Security → CodeQL analysis), jinak
GitHub výsledky z workflow odmítne. Pro veřejné repozitáře je Code scanning zdarma, pro soukromé placený.

**Když kontrola něco najde,** ukončí běh chybou a GitHub pošle e-mail. Výpis běhu je u veřejného repozitáře vidět všem, proto je
v něm jen počet. Kde chyba je a kudy se k ní data dostanou, ukáže **Security → Code scanning** tomu, kdo může do repozitáře
zapisovat. Dál podle toho, co to je:

- **Skutečná chyba:** opravte ji ve šabloně a znovu exportujte. Po dalším běhu se nález zavře sám.
- **Planý poplach:** v nálezu zvolte **Dismiss alert** a důvod. Další běhy ho už nepočítají.
- **Planý poplach na víc místech,** nebo takový, který se po úpravách kódu vrací: přidejte ve šabloně řádek do
  `.github/codeql/approved.txt`. Jsou tam i s důvody všechny dosavadní.

### Vlastní pravidla pro API

CodeQL nezná Cloudflare Pages Functions a neprojde tabulkami, ze kterých API vybírá obslužné funkce (`handlers[ … ]( … )`).
S výchozí sadou by proto vynechal 438 z 1 404 funkcí, třeba celé přihlašování. Knihovna `CloudflarePages.qll` mu obojí popisuje
a osm pravidel vedle ní hledá:

- vstup v textu SQL dotazu,
- stahování z adresy, kterou určuje návštěvník,
- vstup vypsaný do HTML bez ošetření,
- přesměrování na cizí adresu,
- volání funkce vybrané podle vstupu,
- regulární výraz složený ze vstupu,
- regulární výraz, který úmyslně připravený text zpomalí,
- zápis do společného předka objektů (`__proto__`).

**Kontrola hlídá i sebe.** V `.github/codeql/control/` a `.github/reusable_workflows/control/` jsou úmyslné chyby, které
se nikde nespouští a na web se nedostanou. Každý běh je musí najít.

| Hlášení | Co s ním |
|---|---|
| Analýza nenašla úmyslnou chybu… | nová verze CodeQL se chová jinak nebo se změnilo pravidlo: upravit `CloudflarePages.qll` nebo pravidlo, aby chybu zase našlo |
| část API skončí v kroku Analýza, ve výpisu je soubor `.ql` nebo `.qll` a řádek | nová verze CodeQL pravidlo nepřeložila, je potřeba ho upravit; ostatní části běží dál |
| schválení už ničemu neodpovídá | řádek v `approved.txt` smazat (běh kvůli němu chybou neskončí) |

**Co kontrola nepozná:** chybu v logice (třeba že API zapomene ověřit, čí objednávku vypisuje), kód v PHP a data, která projdou
dlouhou řadou funkcí nebo mnoha vrstvami objektů a polí. Při zkoušce našla 17 z 18 bezpečnostních chyb vložených do skutečného
kódu API.

**Ruční analýza** s balíkem `codeql-bundle` z [vydání CodeQL](https://github.com/github/codeql-action/releases), část API.
Licence CodeQL ji dovoluje jen u kódu s otevřenou licencí, tu šablona má (GPL).

```sh
codeql database create ../codeql-db --language=javascript --build-mode=none
codeql database analyze ../codeql-db .github/codeql/queries --format=sarif-latest --output=../codeql.sarif
node .site-checks/codeql.mjs results ../codeql.sarif cloudflare/     # vypíše i místa nálezů
```
