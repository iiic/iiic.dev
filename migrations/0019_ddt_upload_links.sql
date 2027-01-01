-- [2026-12-31] Tajné odkazy na přijaté soubory – functions/_lib/upload-links.js: https://doména/R2/<token>/<název souboru> vydá
-- soubor z bucketu R2 každému, kdo adresu zná. Řádek = platný odkaz: zrušení odkazu řádek smaže, nový odkaz mu vymění token.
-- Odkazy vytváří /api/upload hned po uložení souboru (jen se zapnutou volbou ve WordPressu) a nástroj Nástroje → Přijaté
-- soubory (/api/dashboard/uploads, functions/_lib/upload-links-admin.js). Popis: functions/README.md, „Odkazy na přijaté soubory“.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

CREATE TABLE upload_links (
	token TEXT PRIMARY KEY,             -- tajná část adresy: 128 náhodných bitů, 32 šestnáctkových znaků
	object_key TEXT NOT NULL UNIQUE,    -- klíč objektu v bucketu (uploads/RRRR-MM-DD/<id>/<název>) – soubor má nejvýš jeden odkaz
	created_at INTEGER NOT NULL
) WITHOUT ROWID;

-- adresa nástroje Přijaté soubory ve WordPressu do oznámení o nových souborech (z tokenu WordPressu při otevření nástroje)
ALTER TABLE upload_notify ADD COLUMN links_url TEXT NOT NULL DEFAULT '';
