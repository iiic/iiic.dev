-- [2026-12-23] Archivace statického webu v Internet Archive (Wayback Machine) přes Save Page Now – jen nové a upravené
-- stránky, které zná export. Logika je ve functions/_lib/internet-archive.js, popis ve functions/README.md „Internet
-- Archive (archivace a mrtvé odkazy)“. Export zveřejní seznam stránek s verzí (internet-archive/pages.json), workflow
-- .github/workflows/internet-archive.yml po nasazení volá /api/internet-archive: Function seznam porovná s ia_pages, nové
-- a upravené stránky zařadí do fronty a po jedné je posílá do Save Page Now (nejvýš 6 za minutu).
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách, čas kopie v archivu je jeho RRRRMMDDhhmmss (UTC).

CREATE TABLE ia_pages (                   -- stránky ze seznamu exportu a jejich stav v archivu
	url TEXT PRIMARY KEY,                -- adresa stránky na webu
	version TEXT NOT NULL,               -- verze ze seznamu (čas poslední úpravy)
	state TEXT NOT NULL,                 -- queued (čeká) / pending (archivuje se) / done (archivováno) / failed (vzdáno) / skipped (stávající stránka, archivace dosavadního obsahu vypnutá)
	job_id TEXT NOT NULL DEFAULT '',     -- úloha Save Page Now (state = pending)
	attempts INTEGER NOT NULL DEFAULT 0, -- pokusů o tuto verzi
	next_at INTEGER NOT NULL DEFAULT 0,  -- kdy je na řadě (pokus, který nevyšel, se odloží)
	submitted_at INTEGER NOT NULL DEFAULT 0,
	archived_version TEXT NOT NULL DEFAULT '', -- verze, kterou archiv naposledy zachytil
	captured_at TEXT NOT NULL DEFAULT '',      -- čas té kopie v archivu (RRRRMMDDhhmmss)
	detail TEXT NOT NULL DEFAULT '',     -- poslední chyba nebo zpráva archivu
	updated_at INTEGER NOT NULL
);
CREATE INDEX ia_pages_state ON ia_pages ( state, next_at );

CREATE TABLE ia_log (                     -- výsledky archivace (posledních LOG_LIMIT) – souhrn ve workflow a nástroj ve WordPressu
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	url TEXT NOT NULL,
	result TEXT NOT NULL,                -- saved (archivováno) / retry (zkusí se znovu) / failed (vzdáno)
	captured_at TEXT NOT NULL DEFAULT '',
	detail TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);

CREATE TABLE ia_state (                   -- initialized, manifest_hash, last_sync_at, last_submit_at, paused_until, pause_reason
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
