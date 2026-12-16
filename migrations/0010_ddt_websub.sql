-- [2026-12-16] WebSub (dříve PubSubHubbub) – odběr novinek zpřátelených webů. Logika je ve functions/_lib/websub.js, popis ve
-- functions/README.md „Novinky zpřátelených webů (WebSub)“. WordPress (plugin Zpřátelené weby) řekne, které feedy chce
-- odebírat, Function se k nim přihlásí u hubu a doručené novinky tu počkají, až si je WordPress na počítači autora vyzvedne.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

CREATE TABLE websub_subscriptions (       -- odběry: jeden řádek na odebíraný feed (topic)
	id TEXT PRIMARY KEY,                 -- náhodný konec adresy pro hub (/api/websub/<id>) – zná ho jen hub
	topic TEXT NOT NULL UNIQUE,          -- adresa feedu, jak ji zná hub
	hub TEXT NOT NULL,
	secret TEXT NOT NULL,                -- klíč podpisu doručených novinek (X-Hub-Signature)
	wanted INTEGER NOT NULL DEFAULT 1,   -- 0 = WordPress feed už nechce, odhlašuje se
	created_at INTEGER NOT NULL,
	requested_at INTEGER NOT NULL DEFAULT 0, -- poslední žádost poslaná hubu
	next_at INTEGER NOT NULL,            -- kdy poslat hubu další žádost (obnovení odběru, opakování po chybě)
	attempts INTEGER NOT NULL DEFAULT 0, -- žádostí bez ověření od hubu
	verified_at INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL DEFAULT 0, -- do kdy odběr platí (0 = hub ho ještě neověřil)
	denied_at INTEGER NOT NULL DEFAULT 0, -- hub odběr odmítl
	last_error TEXT NOT NULL DEFAULT '',
	last_delivery_at INTEGER NOT NULL DEFAULT 0,
	deliveries INTEGER NOT NULL DEFAULT 0, -- kolik novinek hub doručil
	dropped INTEGER NOT NULL DEFAULT 0   -- kolik jich limit smazal, než si je WordPress vyzvedl
);
CREATE INDEX websub_subscriptions_next_at ON websub_subscriptions ( next_at );

CREATE TABLE websub_deliveries (          -- doručené novinky, které si WordPress ještě nevyzvedl (pak se smažou)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	subscription_id TEXT NOT NULL,
	received_at INTEGER NOT NULL,
	content_type TEXT NOT NULL DEFAULT '',
	body TEXT,                           -- tělo v base64; NULL = „načti celý feed“ (tělo je moc velké, nebo odběr začal či byl přerušený)
	stored INTEGER NOT NULL DEFAULT 0,   -- znaků v body (limit místa)
	hash TEXT NOT NULL,                  -- SHA-256 těla – hub po chybě doručuje znovu
	UNIQUE ( subscription_id, hash )
);

CREATE TABLE websub_state (               -- last_sync_at (WordPress), last_renew_at (workflow)
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
