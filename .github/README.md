<!-- Soubor vytváří export „Vygenerovat statické soubory“ šablony domdocument-template podle workflows v repozitáři. Ruční
změny další export přepíše. Vlastní README patří do kořene repozitáře, export pak tohle smaže. -->

# iiic.dev

[![Kontroly a zveřejnění statického webu](https://github.com/iiic/iiic.dev/actions/workflows/site-checks.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/site-checks.yml)
[![Fediverzum – rozesílání](https://github.com/iiic/iiic.dev/actions/workflows/activitypub-delivery.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/activitypub-delivery.yml)
[![Bluesky – publikování článků](https://github.com/iiic/iiic.dev/actions/workflows/bluesky-publishing.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/bluesky-publishing.yml)
[![Testy v prohlížečích](https://github.com/iiic/iiic.dev/actions/workflows/browser-tests.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/browser-tests.yml)
[![Bezpečnost kódu (CodeQL)](https://github.com/iiic/iiic.dev/actions/workflows/codeql.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/codeql.yml)
[![Zranitelnosti závislostí](https://github.com/iiic/iiic.dev/actions/workflows/dependency-check.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/dependency-check.yml)
[![Kontrola živého webu](https://github.com/iiic/iiic.dev/actions/workflows/live-check.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/live-check.yml)
[![Hledání tajných údajů](https://github.com/iiic/iiic.dev/actions/workflows/secret-scan.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/secret-scan.yml)
[![Kontrola certifikátů a TLS](https://github.com/iiic/iiic.dev/actions/workflows/tls-check.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/tls-check.yml)
[![Hlídač neporušenosti webu (WAICT)](https://github.com/iiic/iiic.dev/actions/workflows/waict-watch.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/waict-watch.yml)
[![Odesílání zmínek (Webmention)](https://github.com/iiic/iiic.dev/actions/workflows/webmention-sending.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/webmention-sending.yml)
[![Obnovení odběrů novinek (WebSub)](https://github.com/iiic/iiic.dev/actions/workflows/websub-renewal.yml/badge.svg)](https://github.com/iiic/iiic.dev/actions/workflows/websub-renewal.yml)

Soubory statického webu [iiic.dev](https://iiic.dev/), které vytváří export z WordPressu. Změny udělané přímo v repozitáři další export přepíše.

- [Kontroly webu a přehled workflows](../.site-checks/README.md)
- [API webu (Cloudflare Pages Functions)](../functions/README.md)
