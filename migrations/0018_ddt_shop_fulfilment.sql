-- [2026-12-24] Expedice e-shopu šablony domdocument-template – předávání objednávek skladové službě (první je Shipmall).
-- Logika je ve functions/_lib/shop-fulfilment.js a shop-fulfilment-run.js, rozhraní služby ve shop-shipmall.js, popis ve
-- functions/README.md „Expedice objednávek“. Stav synchronizace (kdy se co naposledy načetlo) je v tabulce shop_state.
-- Adresy zákazníků tu nejsou: do služby se berou z objednávky (shop_orders) až při odeslání.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách, částky v setinách měny (haléře, centy).

CREATE TABLE shop_fulfilments (            -- předání objednávky skladu; objednávka bez řádku se ještě nepředávala
	order_id INTEGER PRIMARY KEY,
	provider TEXT NOT NULL,              -- shipmall
	state TEXT NOT NULL,                 -- waiting / sending / sent / failed / stopped / cancelled
	manual INTEGER NOT NULL DEFAULT 0,   -- 1 = předal ji člověk tlačítkem (nečeká se na zaplacení)
	attempts INTEGER NOT NULL DEFAULT 0,
	next_at INTEGER NOT NULL DEFAULT 0,  -- waiting: nejdřív kdy to zkusit, sending: do kdy odesílání smí trvat
	uncertain INTEGER NOT NULL DEFAULT 0, -- 1 = předchozí pokus mohl objednávku založit, nejdřív se na ni zeptat
	error TEXT NOT NULL DEFAULT '',      -- důvod posledního neúspěchu
	sent_at INTEGER,                     -- služba objednávku přijala
	external_id TEXT NOT NULL DEFAULT '', -- číslo objednávky ve službě
	external_status TEXT NOT NULL DEFAULT '', -- stav, jak ho hlásí služba
	external_changed INTEGER NOT NULL DEFAULT 0,
	tracking TEXT NOT NULL DEFAULT '',   -- sledování zásilky ze služby (ručně přepsané v objednávce se nemění)
	problem TEXT NOT NULL DEFAULT '',    -- problém, který hlásí služba
	cod_amount INTEGER,                  -- dobírka, kterou dopravce podle služby vybral
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX shop_fulfilments_state ON shop_fulfilments ( state, next_at );

CREATE TABLE shop_stock (                  -- zásoby ze skladu služby (jen se zapnutou volbou „Používat i sklad“)
	code TEXT PRIMARY KEY,               -- kód zboží = SKU, produkt bez SKU má ID z WordPressu
	available INTEGER NOT NULL,          -- volné kusy (bez rozdělaných objednávek ve službě)
	stored INTEGER NOT NULL,             -- fyzicky na skladě
	expected INTEGER NOT NULL,           -- na cestě do skladu
	updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE shop_branches (               -- výdejní místa dopravců
	source TEXT NOT NULL,                -- dopravce a jeho služba (JSON pole)
	id TEXT NOT NULL,
	name TEXT NOT NULL,
	street TEXT NOT NULL,
	city TEXT NOT NULL,
	country TEXT NOT NULL,
	url TEXT NOT NULL DEFAULT '',
	city_key TEXT NOT NULL,              -- město malými písmeny bez diakritiky
	search TEXT NOT NULL,                -- město, název a ulice malými písmeny bez diakritiky
	seen_at INTEGER NOT NULL,            -- kdy ho služba naposledy vydala; místa, která zmizela, se mažou
	PRIMARY KEY ( source, id )
) WITHOUT ROWID;
CREATE INDEX shop_branches_city ON shop_branches ( source, city_key );

CREATE TABLE shop_fulfilment_statuses (    -- názvy stavů, které služba poslala (seznam nemá v dokumentaci), a co znamenají
	status TEXT PRIMARY KEY,
	action TEXT NOT NULL DEFAULT 'auto', -- auto / none / shipped / done / problem (nastavuje se ve WordPressu)
	seen_at INTEGER NOT NULL
) WITHOUT ROWID;
