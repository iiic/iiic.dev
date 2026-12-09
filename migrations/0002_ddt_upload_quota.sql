-- [2026-12-08] Kvóta přijímání souborů do Cloudflare R2 – počítadla pro functions/_lib/upload-quota.js (/api/upload, nástěnka
-- WordPressu přes /api/dashboard). Limity jsou proměnné ve wrangler.toml (UPLOAD_QUOTA_…, zapisuje je export z WordPressu),
-- tady jsou jen čísla: kolik dat je v bucketu, kolik web za měsíc přijal a kolik operací R2 třídy A udělal.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor 0003_….sql. Časy jsou unixové v sekundách, měsíce kalendářní v UTC (jako vyúčtování R2).
-- Názvy souborů ani nic o tom, kdo je poslal, se tu neukládá.

CREATE TABLE upload_storage (           -- jediný řádek (id = 1): obsah celého bucketu (vazba UPLOADS)
	id INTEGER PRIMARY KEY CHECK ( id = 1 ),
	bytes INTEGER NOT NULL DEFAULT 0,   -- velikost všech objektů: poslední přepočet výpisem bucketu + soubory přijaté od té doby
	objects INTEGER NOT NULL DEFAULT 0, -- počet objektů (stejně)
	counted_at INTEGER NOT NULL DEFAULT 0, -- poslední přepočet výpisem bucketu, 0 = ještě nebyl (první nahrání ho spustí)
	complete INTEGER NOT NULL DEFAULT 0,   -- 1 = přepočet prošel celý bucket, 0 = bucket byl na výpis moc velký (bytes je dolní odhad)
	counting_until INTEGER NOT NULL DEFAULT 0 -- zámek přepočtu: do té doby počítá jiný požadavek
);
INSERT INTO upload_storage ( id ) VALUES ( 1 );

CREATE TABLE upload_months (            -- jeden řádek na kalendářní měsíc (UTC)
	month TEXT PRIMARY KEY,             -- RRRR-MM
	bytes INTEGER NOT NULL DEFAULT 0,   -- přijatá data (součet velikostí uložených souborů)
	uploads INTEGER NOT NULL DEFAULT 0, -- uložené soubory
	operations INTEGER NOT NULL DEFAULT 0, -- operace R2 třídy A, které udělaly funkce webu: zápisy souborů (i nepovedené) a stránky výpisu bucketu
	rejected INTEGER NOT NULL DEFAULT 0 -- soubory odmítnuté kvótou
);

CREATE TABLE upload_reservations (      -- místo pro soubor, který se právě nahrává (zabírá ho od kontroly kvóty do uložení)
	id TEXT PRIMARY KEY,                -- náhodné ID požadavku
	month TEXT NOT NULL,                -- RRRR-MM, do kterého měsíce se soubor započítá
	bytes INTEGER NOT NULL,             -- Content-Length
	expires_at INTEGER NOT NULL         -- po této době se rezervace nepočítá (požadavek spadl a neuvolnil ji)
);
CREATE INDEX upload_reservations_expires_at ON upload_reservations ( expires_at );
