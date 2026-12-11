-- [2026-12-11] Zmínky z jiných webů – oznámení Webmention (functions/api/webmention.js) a pingback (functions/api/pingback.js),
-- které čekají na ověření a moderování ve WordPressu (functions/api/mentions.js). Logika je ve functions/_lib/mentions.js,
-- popis ve functions/README.md („Zmínky z jiných webů“). Function zdroj nestahuje – ověří ho až WordPress.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor 0006_….sql. Časy jsou unixové v sekundách.

CREATE TABLE mentions (                 -- jedna zmínka = dvojice zdroj → cíl (Webmention i pingback stejné dvojice je jedna zmínka)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL,               -- stránka jiného webu, která odkazuje (bez fragmentu)
	target TEXT NOT NULL,               -- stránka tohoto webu, na kterou odkazuje (vždy s hlavní adresou MENTIONS_ORIGIN)
	kind TEXT NOT NULL,                 -- webmention / pingback – podle posledního oznámení (KINDS v functions/_lib/mentions.js)
	source_host TEXT NOT NULL,          -- doména zdroje (limit nových zmínek z jedné domény)
	received_at INTEGER NOT NULL,       -- první oznámení
	updated_at INTEGER NOT NULL,        -- poslední oznámení – opakované = zdroj se změnil, WordPress ho ověří znovu (kurzor /api/mentions)
	count INTEGER NOT NULL DEFAULT 1,   -- kolikrát přišlo
	UNIQUE ( source, target )
);
CREATE INDEX mentions_updated_at ON mentions ( updated_at, id );
CREATE INDEX mentions_source_host ON mentions ( source_host, received_at );
CREATE INDEX mentions_received_at ON mentions ( received_at );
