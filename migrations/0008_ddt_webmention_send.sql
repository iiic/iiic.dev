-- [2026-12-15] Odesílání zmínek (Webmention) z článků statického webu – odpovědi (in-reply-to) a podle nastavení i odkazy
-- v textu. Logika je ve functions/_lib/webmention-send.js, popis ve functions/README.md „Odesílání zmínek (Webmention)“.
-- Export zveřejní seznam článků s jejich cíli (webmention/outbox.json), workflow .github/workflows/webmention-sending.yml
-- po nasazení volá /api/webmention-send: Function seznam porovná s wm_sources a změny zařadí do fronty wm_outbox.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

CREATE TABLE wm_sources (                 -- články, o kterých Function ví: verze (čas úpravy) a cíle, kterým zmínka šla
	source TEXT PRIMARY KEY,             -- adresa článku na webu
	version TEXT NOT NULL,
	targets TEXT NOT NULL,               -- JSON pole adres
	updated_at INTEGER NOT NULL
);

CREATE TABLE wm_outbox (                  -- zmínky čekající na odeslání (zdroj → cíl), úspěšné a vzdané se smažou
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL,
	target TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_at INTEGER NOT NULL,            -- kdy je na řadě (pokus, který nevyšel, se odloží); zamčení volání ho posune
	created_at INTEGER NOT NULL,
	last_error TEXT NOT NULL DEFAULT '',
	UNIQUE ( source, target )
);
CREATE INDEX wm_outbox_next_at ON wm_outbox ( next_at );

CREATE TABLE wm_log (                     -- výsledky odeslání (posledních LOG_LIMIT) – souhrn ve workflow a ve WordPressu
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL,
	target TEXT NOT NULL,
	result TEXT NOT NULL,                -- sent / no-endpoint / failed (vzdáno)
	endpoint TEXT NOT NULL DEFAULT '',
	status INTEGER NOT NULL DEFAULT 0,   -- HTTP stav odpovědi (0 = bez odpovědi)
	detail TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);

CREATE TABLE wm_state (                   -- initialized (první běh jen zapíše stav), last_sync_at, last_send_at
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
