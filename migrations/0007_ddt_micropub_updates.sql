-- [2026-12-15] Publikování z aplikací, fáze 2: úpravy, mazání a obnovení příspěvků přes Micropub a dotaz q=source
-- (functions/_lib/micropub.js, popis ve functions/README.md „Publikování z aplikací (Micropub a IndieAuth)“).
-- Statický web příspěvky z WordPressu nezná – export proto do micropub_sources zapíše, jak příspěvky ve WordPressu vypadají
-- (vlastnosti h-entry, kdo je smí upravit), a Function z nich odpovídá na q=source. Úpravu nebo smazání z aplikace Function
-- zapíše do micropub_actions a hned ji promítne do micropub_sources; WordPress akce provede při dalším exportu
-- (\FUNCTIONS\MICROPUB\applyActions()) a pak stav příspěvků zapíše znovu.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

CREATE TABLE micropub_sources (           -- příspěvky, které aplikace smí upravit (q=source, update, delete, undelete)
	url TEXT PRIMARY KEY,                -- adresa příspěvku na webu (u nového příspěvku z aplikace předpovězená adresa)
	uid TEXT NOT NULL DEFAULT '',        -- uid z micropub_posts (příspěvek z aplikace), '' u příspěvku napsaného ve WordPressu
	post_id INTEGER NOT NULL DEFAULT 0,  -- ID příspěvku ve WordPressu (0 = WordPress ho ještě nepřevzal)
	editors TEXT NOT NULL,               -- JSON pole ID účtů z users, které příspěvek smí upravit a smazat
	properties TEXT NOT NULL,            -- JSON vlastností h-entry (microformats2) – odpověď na q=source
	deleted INTEGER NOT NULL DEFAULT 0,  -- 1 = smazaný (v koši WordPressu nebo smazaný z aplikace) – jde obnovit (undelete)
	updated_at INTEGER NOT NULL
);
CREATE INDEX micropub_sources_uid ON micropub_sources ( uid );
CREATE INDEX micropub_sources_post_id ON micropub_sources ( post_id );

CREATE TABLE micropub_actions (           -- úpravy, smazání a obnovení z aplikací čekající na WordPress (kurzor exportu = id)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	url TEXT NOT NULL,                   -- adresa příspěvku (klíč micropub_sources v době akce)
	uid TEXT NOT NULL DEFAULT '',        -- uid příspěvku z aplikace – WordPress podle něj najde i příspěvek, který převzal až po akci
	post_id INTEGER NOT NULL DEFAULT 0,
	user_id TEXT NOT NULL,               -- kdo akci poslal (WordPress znovu ověří, že příspěvek smí upravit nebo smazat)
	client_id TEXT NOT NULL,
	action TEXT NOT NULL,                -- update / delete / undelete
	operations TEXT NOT NULL,            -- JSON { replace, add, delete } u update (zkontrolované hodnoty), {} jinak
	created_at INTEGER NOT NULL
);
CREATE INDEX micropub_actions_url ON micropub_actions ( url );
CREATE INDEX micropub_actions_user_created ON micropub_actions ( user_id, created_at );

CREATE TABLE micropub_state (             -- stav zápisu příspěvků z WordPressu
	key TEXT PRIMARY KEY,                -- sources_revision (náhodné ID stavu ve WordPressu), sources_synced_at
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
