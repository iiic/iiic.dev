-- [2026-12-17] Aplikace pro Mastodon, třetí krok: citace příspěvků (functions/_lib/mastodon-quotes.js, popis ve
-- functions/README.md, „Přihlášení z aplikací pro Mastodon“). Navazuje na 0012_ddt_mastodon_more.sql.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

ALTER TABLE ap_posts ADD COLUMN quote_of TEXT NOT NULL DEFAULT ''; -- ID citovaného příspěvku
ALTER TABLE ap_posts ADD COLUMN quote_state TEXT NOT NULL DEFAULT ''; -- '' = nic necituje; pending (čeká na schválení nebo ověření) / legacy (starší druh citace, ukáže se jen citace sebe) / accepted / rejected / revoked / deleted
ALTER TABLE ap_posts ADD COLUMN quote_auth TEXT NOT NULL DEFAULT ''; -- adresa schválení (QuoteAuthorization) na serveru citovaného autora
CREATE INDEX ap_posts_quote_of ON ap_posts ( quote_of ) WHERE quote_of != '';

CREATE TABLE ap_quote_grants (          -- schválené citace vlastních příspěvků a článků; /api/activitypub/quotes/<id>
	id INTEGER PRIMARY KEY,
	post TEXT NOT NULL,                 -- ID citovaného (vlastního) příspěvku nebo článku
	quoting TEXT NOT NULL UNIQUE,       -- ID příspěvku, který ho cituje
	actor TEXT NOT NULL,                -- jeho autor
	revoked INTEGER NOT NULL DEFAULT 0, -- 1 = odvolaná (schválení už není k mání a znovu se nedá)
	created_at INTEGER NOT NULL
);
CREATE INDEX ap_quote_grants_post ON ap_quote_grants ( post );
CREATE INDEX ap_quote_grants_actor ON ap_quote_grants ( actor );
