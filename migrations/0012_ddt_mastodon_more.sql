-- [2026-12-17] Aplikace pro Mastodon, druhý krok: obrázky a videa, push, ankety, úpravy, naplánované a připnuté příspěvky,
-- seznamy, filtry, soukromé konverzace, blokování a ztlumení (functions/_lib/mastodon*.js, popis ve functions/README.md,
-- „Přihlášení z aplikací pro Mastodon“). Navazuje na 0011_ddt_mastodon_api.sql.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

ALTER TABLE ap_following ADD COLUMN notify INTEGER NOT NULL DEFAULT 0; -- 1 = oznámení na každý nový příspěvek účtu (zvonek v profilu)
ALTER TABLE ap_accounts ADD COLUMN featured_at INTEGER NOT NULL DEFAULT 0; -- kdy se naposledy načetly jeho připnuté příspěvky
ALTER TABLE ap_posts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0; -- připnutý na profilu autora: čas, novější první (0 = ne)
ALTER TABLE ap_posts ADD COLUMN muted INTEGER NOT NULL DEFAULT 0; -- 1 = ztlumené vlákno, oznámení o něm se neukazují
ALTER TABLE ap_posts ADD COLUMN seen INTEGER NOT NULL DEFAULT 0; -- jen soukromé zprávy: 0 = nová, 1 = přečtená, 2 = konverzace s ní je smazaná z přehledu (další zpráva ji vrátí)
CREATE INDEX ap_posts_pinned ON ap_posts ( actor, pinned ) WHERE pinned != 0;
CREATE INDEX ap_posts_direct ON ap_posts ( id ) WHERE visibility = 'direct';

CREATE TABLE ap_media (                 -- soubory nahrané z aplikace; obsah je v R2 (vazba UPLOADS), klíč activitypub/<file>
	id INTEGER PRIMARY KEY,             -- číslo přílohy v API
	file TEXT NOT NULL UNIQUE,          -- <uuid>.<přípona> – i konec veřejné adresy /api/activitypub/media/<file>
	type TEXT NOT NULL,                 -- image / video / audio
	content_type TEXT NOT NULL,
	size INTEGER NOT NULL,
	width INTEGER NOT NULL DEFAULT 0,
	height INTEGER NOT NULL DEFAULT 0,
	duration REAL NOT NULL DEFAULT 0,   -- s, u videa a zvuku, když jde přečíst ze souboru
	description TEXT NOT NULL DEFAULT '', -- popis pro nevidomé (alt)
	focus TEXT NOT NULL DEFAULT '',     -- „x,y“ – střed výřezu náhledu (-1 až 1), '' = uprostřed
	post TEXT NOT NULL DEFAULT '',      -- příspěvek, ve kterém soubor je; scheduled:<číslo> = v naplánovaném; '' = zatím nikde (po dni se smaže)
	created_at INTEGER NOT NULL
);
CREATE INDEX ap_media_post ON ap_media ( post );

CREATE TABLE ap_edits (                 -- předchozí verze upravených příspěvků (historie úprav)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	post TEXT NOT NULL,                 -- ID příspěvku
	data TEXT NOT NULL,                 -- JSON verze: content, summary, sensitive, attachments, poll
	created_at INTEGER NOT NULL         -- kdy verze vznikla
);
CREATE INDEX ap_edits_post ON ap_edits ( post );

CREATE TABLE ap_poll_votes (            -- hlasy: cizí ve vlastních anketách a vlastní v cizích
	post TEXT NOT NULL,                 -- ID příspěvku s anketou
	actor TEXT NOT NULL,
	choice INTEGER NOT NULL,            -- pořadí možnosti od 0
	created_at INTEGER NOT NULL,
	PRIMARY KEY ( post, actor, choice )
);

CREATE TABLE ap_scheduled (             -- co se má stát později: naplánovaný příspěvek, konec ankety (tick() v mastodon-schedule.js)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL,                 -- status / poll
	at INTEGER NOT NULL,
	ref TEXT NOT NULL DEFAULT '',       -- u ankety ID příspěvku
	data TEXT NOT NULL DEFAULT '{}',    -- JSON naplánovaného příspěvku
	attempts INTEGER NOT NULL DEFAULT 0, -- nepovedené pokusy
	created_at INTEGER NOT NULL
);
CREATE INDEX ap_scheduled_at ON ap_scheduled ( at );
CREATE UNIQUE INDEX ap_scheduled_ref ON ap_scheduled ( kind, ref ) WHERE ref != '';

CREATE TABLE ap_relations (             -- vztah webu k účtu: blokování, ztlumení, soukromá poznámka
	actor TEXT PRIMARY KEY,
	blocked INTEGER NOT NULL DEFAULT 0,
	block_id TEXT NOT NULL DEFAULT '',  -- ID aktivity Block (Undo ji ruší)
	blocked_by INTEGER NOT NULL DEFAULT 0, -- 1 = účet zablokoval web
	muted INTEGER NOT NULL DEFAULT 0,
	mute_notifications INTEGER NOT NULL DEFAULT 1, -- 1 = ztlumení platí i pro oznámení
	mute_until INTEGER NOT NULL DEFAULT 0, -- 0 = bez konce
	note TEXT NOT NULL DEFAULT '',      -- vidí ji jen web
	updated_at INTEGER NOT NULL
);

CREATE TABLE ap_domain_blocks (         -- celé servery, od kterých web nechce nic (platí i pro subdomény)
	domain TEXT PRIMARY KEY,
	created_at INTEGER NOT NULL
);

CREATE TABLE ap_lists (                 -- seznamy sledovaných účtů s vlastní časovou osou
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	replies_policy TEXT NOT NULL DEFAULT 'list', -- followed / list / none
	exclusive INTEGER NOT NULL DEFAULT 0, -- 1 = účty ze seznamu nejsou v domovské ose
	created_at INTEGER NOT NULL
);
CREATE TABLE ap_list_accounts (
	list INTEGER NOT NULL,
	actor TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY ( list, actor )
);
CREATE INDEX ap_list_accounts_actor ON ap_list_accounts ( actor );

CREATE TABLE ap_filters (               -- filtry slov a příspěvků
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	contexts TEXT NOT NULL,             -- home, notifications, public, thread, account – oddělené mezerou
	action TEXT NOT NULL DEFAULT 'warn', -- warn / hide / blur
	expires_at INTEGER NOT NULL DEFAULT 0, -- 0 = bez konce
	created_at INTEGER NOT NULL
);
CREATE TABLE ap_filter_keywords (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	filter INTEGER NOT NULL,
	keyword TEXT NOT NULL,
	whole_word INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX ap_filter_keywords_filter ON ap_filter_keywords ( filter );
CREATE TABLE ap_filter_statuses (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	filter INTEGER NOT NULL,
	post INTEGER NOT NULL,              -- číslo příspěvku
	UNIQUE ( filter, post )
);

CREATE TABLE ap_push (                  -- odběry push: jeden na přihlášenou aplikaci
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	token_hash TEXT NOT NULL UNIQUE,    -- token aplikace (indieauth_tokens.token_hash) – po odvolání odběr zanikne
	endpoint TEXT NOT NULL,             -- adresa služby push prohlížeče nebo telefonu
	p256dh TEXT NOT NULL,
	auth TEXT NOT NULL,
	standard INTEGER NOT NULL DEFAULT 0, -- 1 = šifrování podle RFC 8291 (aes128gcm), 0 = starší návrh (aesgcm) jako Mastodon
	alerts TEXT NOT NULL DEFAULT '',    -- druhy oznámení oddělené mezerou
	policy TEXT NOT NULL DEFAULT 'all', -- all / followed / follower / none
	token TEXT NOT NULL,                -- token aplikace zašifrovaný klíčem z tajné proměnné (aplikace ho v push čekají)
	failures INTEGER NOT NULL DEFAULT 0, -- nepovedená odeslání za sebou
	last_error TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);
