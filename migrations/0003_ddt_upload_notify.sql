-- [2026-12-08] Oznámení vlastníkovi webu o přijatých souborech – functions/_lib/upload-notify.js (volá ho /api/upload po
-- uložení souboru) a functions/_lib/upload-notify-admin.js (/api/upload-notify – nastavení z administrace WordPressu).
-- Nastavení sem posílá WordPress (Nastavení → Standalone template parts & options → „Statický web – přijímání souborů“),
-- ne export do wrangler.toml: e-mail příjemce, adresa webhooku a odběry notifikací do repozitáře statického webu nepatří.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor 0004_….sql. Časy jsou unixové v sekundách.

CREATE TABLE upload_notify (            -- jediný řádek (id = 1): nastavení oznámení a stav posledního odeslání
	id INTEGER PRIMARY KEY CHECK ( id = 1 ),
	method TEXT NOT NULL DEFAULT 'none', -- none / email / push / webhook (METHODS v upload-notify.js)
	email TEXT NOT NULL DEFAULT '',     -- příjemce e-mailu (ověřená cílová adresa v Cloudflare Email Routing)
	sender TEXT NOT NULL DEFAULT '',    -- odesílatel e-mailu (adresa na doméně zapnuté v Cloudflare Email Sending)
	webhook_url TEXT NOT NULL DEFAULT '', -- adresa webhooku (Discord, Slack, Telegram…) – je to přístupový údaj, ven se dává jen zkrácená
	account TEXT NOT NULL DEFAULT '',   -- ID účtu Cloudflare (z tokenu WordPressu) pro API Email Sending
	site_name TEXT NOT NULL DEFAULT '', -- název webu do oznámení
	site_url TEXT NOT NULL DEFAULT '',  -- adresa webu (i „sub“ tokenu VAPID u notifikací)
	files_url TEXT NOT NULL DEFAULT '', -- kde soubory najít (R2 v administraci Cloudflare)
	icon_url TEXT NOT NULL DEFAULT '',  -- ikonka notifikace (ikonka webu ve WordPressu)
	vapid_public TEXT NOT NULL DEFAULT '', -- klíč VAPID pro notifikace (Web Push): veřejný v base64url (65 bajtů)
	vapid_private TEXT NOT NULL DEFAULT '', -- … a soukromý jako JWK – vytvoří ho funkce sama, z databáze nikam nejde
	updated_at INTEGER NOT NULL DEFAULT 0, -- kdy WordPress nastavení naposledy poslal
	updated_by TEXT NOT NULL DEFAULT '', -- kdo (adresa WordPressu a ID uživatele z tokenu)
	flushing_until INTEGER NOT NULL DEFAULT 0, -- zámek odesílání: do té doby posílá oznámení jiný požadavek
	last_attempt_at INTEGER NOT NULL DEFAULT 0, -- poslední pokus o oznámení
	last_sent_at INTEGER NOT NULL DEFAULT 0, -- poslední úspěšné oznámení
	last_method TEXT NOT NULL DEFAULT '', -- způsob posledního pokusu
	last_error TEXT NOT NULL DEFAULT '', -- chyba posledního pokusu ('' = prošel)
	sent_count INTEGER NOT NULL DEFAULT 0, -- odeslaná oznámení (bez zkušebních)
	failed_count INTEGER NOT NULL DEFAULT 0 -- nepovedená oznámení (bez zkušebních)
);
INSERT INTO upload_notify ( id ) VALUES ( 1 );

CREATE TABLE upload_notify_queue (      -- soubory, o kterých oznámení ještě neodešlo (jedno oznámení za celou dávku)
	id TEXT PRIMARY KEY,                -- náhodné ID požadavku (stejné jako rezervace kvóty)
	started_at INTEGER NOT NULL,        -- začátek nahrávání
	finished_at INTEGER,                -- uložení do R2; NULL = ještě se nahrává
	batch TEXT,                         -- oznámení, které soubor právě posílá (NULL = čeká)
	name TEXT NOT NULL DEFAULT '',      -- vyčištěný název souboru (cleanFileName() v upload.js)
	size INTEGER NOT NULL DEFAULT 0,
	content_type TEXT NOT NULL DEFAULT '',
	user_name TEXT NOT NULL DEFAULT '', -- jméno přihlášeného účtu z D1 ('' = nepřihlášený)
	object_key TEXT NOT NULL DEFAULT '' -- klíč objektu v bucketu
);
CREATE INDEX upload_notify_queue_finished_at ON upload_notify_queue ( finished_at );
CREATE INDEX upload_notify_queue_batch ON upload_notify_queue ( batch );

CREATE TABLE upload_notify_subscriptions ( -- prohlížeče, které notifikace dostávají (Web Push, povolené v administraci WordPressu)
	id TEXT PRIMARY KEY,                -- otisk adresy odběru (SHA-256, 32 šestnáctkových znaků)
	endpoint TEXT NOT NULL UNIQUE,      -- adresa služby push prohlížeče
	p256dh TEXT NOT NULL,               -- veřejný klíč prohlížeče (base64url, 65 bajtů)
	auth TEXT NOT NULL,                 -- tajemství pro šifrování (base64url, 16 bajtů)
	label TEXT NOT NULL DEFAULT '',     -- popis prohlížeče (z administrace WordPressu)
	created_at INTEGER NOT NULL,
	last_success_at INTEGER NOT NULL DEFAULT 0,
	last_error TEXT NOT NULL DEFAULT '',
	last_error_at INTEGER NOT NULL DEFAULT 0
);
