-- [2026-12-23] Objednávky e-shopu šablony domdocument-template – košík a objednávka bez registrace na statickém webu.
-- Logika je ve functions/_lib/orders.js, popis ve functions/README.md „Objednávky e-shopu“. Zboží, ceny, doprava, platby
-- a texty tu nejsou: Function je čte ze souboru shop-catalog.json stejného nasazení (vytváří ho export z WordPressu).
-- Osobní údaje zákazníků jsou jen tady – do WordPressu se neukládají (jeho databáze jde do gitu), ten je jen zobrazí přes
-- /api/dashboard/orders. Po uplynutí nastavené doby je Function z vyřízených objednávek smaže (anonymized_at).
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách, částky v setinách měny (haléře, centy).

CREATE TABLE shop_orders (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	number TEXT NOT NULL UNIQUE,         -- číslo objednávky podle nastavené řady, jen číslice = variabilní symbol
	token TEXT NOT NULL UNIQUE,          -- tajná část odkazu na stránku objednávky (24 náhodných bajtů, base64url)
	request_key TEXT NOT NULL UNIQUE,    -- klíč odeslání z prohlížeče: opakované odeslání nezaloží druhou objednávku
	state TEXT NOT NULL DEFAULT 'new',   -- new / ready / shipped / done / cancelled
	currency TEXT NOT NULL,              -- ISO 4217
	items_total INTEGER NOT NULL,        -- zboží s DPH
	delivery_id TEXT NOT NULL,           -- ID způsobu dopravy z nastavení (d1, d2…)
	delivery_name TEXT NOT NULL,
	delivery_kind TEXT NOT NULL,         -- address / pickup
	delivery_price INTEGER NOT NULL,
	payment_id TEXT NOT NULL,            -- ByBankTransferInAdvance / COD / Cash
	payment_name TEXT NOT NULL,
	payment_price INTEGER NOT NULL,
	total INTEGER NOT NULL,              -- celkem k zaplacení
	vat TEXT NOT NULL DEFAULT '[]',      -- JSON rozpis DPH: [ { rate, base, vat, total } ], prázdné = prodejce není plátce
	due_at INTEGER,                      -- splatnost převodu předem
	email TEXT NOT NULL DEFAULT '',      -- zákazník; po smazání osobních údajů prázdné
	name TEXT NOT NULL DEFAULT '',
	customer TEXT NOT NULL DEFAULT '{}', -- JSON { phone, street, city, postcode, country, billing: { … } | null }
	note TEXT NOT NULL DEFAULT '',       -- poznámka zákazníka
	terms_url TEXT NOT NULL DEFAULT '',  -- obchodní podmínky, se kterými zákazník souhlasil
	paid_at INTEGER,
	ready_at INTEGER,
	shipped_at INTEGER,
	done_at INTEGER,
	cancelled_at INTEGER,
	tracking TEXT NOT NULL DEFAULT '',   -- číslo zásilky nebo odkaz na sledování
	admin_note TEXT NOT NULL DEFAULT '', -- interní poznámka (zákazník ji nevidí)
	withdrawn_at INTEGER,                -- zákazník odeslal odstoupení od smlouvy
	withdrawal TEXT NOT NULL DEFAULT '', -- JSON { name, email, scope }
	anonymized_at INTEGER,               -- osobní údaje smazané
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX shop_orders_state ON shop_orders ( state, id );

CREATE TABLE shop_order_items (            -- zboží v době objednávky (název a cena se později můžou změnit)
	order_id INTEGER NOT NULL,
	position INTEGER NOT NULL,
	product INTEGER NOT NULL,            -- ID produktu ve WordPressu
	sku TEXT NOT NULL DEFAULT '',
	name TEXT NOT NULL,
	url TEXT NOT NULL DEFAULT '',
	quantity INTEGER NOT NULL,
	price INTEGER NOT NULL,              -- za kus s DPH
	vat_rate REAL,                       -- %, NULL = prodejce není plátce DPH
	PRIMARY KEY ( order_id, position )
) WITHOUT ROWID;

CREATE TABLE shop_order_events (           -- historie objednávky pro WordPress (bez osobních údajů)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	order_id INTEGER NOT NULL,
	type TEXT NOT NULL,                  -- created / state / paid / unpaid / email / email-failed / withdrawn / anonymized…
	detail TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
CREATE INDEX shop_order_events_order ON shop_order_events ( order_id, id );

CREATE TABLE shop_order_series (           -- poslední pořadové číslo každé řady (řada = číslo objednávky bez pořadí, např. 2026)
	series TEXT PRIMARY KEY,
	value INTEGER NOT NULL
);

CREATE TABLE shop_order_attempts (         -- omezení počtu objednávek z jedné adresy; starší než den se mažou
	ip_key TEXT NOT NULL,                -- base64url HMAC-SHA256( klíč ze shop_state, IP adresa ) – adresa se neukládá
	created_at INTEGER NOT NULL
);
CREATE INDEX shop_order_attempts_key ON shop_order_attempts ( ip_key, created_at );

CREATE TABLE shop_state (                  -- nastavení e-mailů z WordPressu (settings, JSON bez klíčů služeb) a náhodný klíč HMAC (ip_secret)
	name TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT 0
);
