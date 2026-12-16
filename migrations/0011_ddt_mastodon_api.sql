-- [2026-12-16] Fediverzum z aplikací pro Mastodon (Tusky, Elk, Phanpy…) – účet webu umí i číst: sledovat jiné účty, domovská
-- časová osa, oblíbení, sdílení, odpovědi a oznámení. Klientské API Mastodonu obsluhují functions/api/v1/, functions/api/v2/
-- a functions/oauth/ (functions/_lib/mastodon*.js), popis ve functions/README.md („Přihlášení z aplikací pro Mastodon“).
-- Příspěvky plní schránka (functions/_lib/activitypub-inbox.js → mastodon-inbox.js), jen se zapnutou volbou ve WordPressu.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

CREATE TABLE ap_accounts (              -- účty tak, jak je ukazují aplikace (i účet webu); klíče k ověření podpisů jsou v ap_actors
	id INTEGER PRIMARY KEY,             -- číslo účtu v API – z otisku adresy profilu (accountIdOf()), takže je pořád stejné
	actor TEXT NOT NULL UNIQUE,         -- ID účtu (adresa jeho profilu)
	username TEXT NOT NULL DEFAULT '',
	domain TEXT NOT NULL DEFAULT '',    -- doména v adrese @jméno@doména ('' = účet webu)
	profile TEXT NOT NULL DEFAULT '{}', -- JSON profilu k zobrazení (profileOf() v mastodon-store.js), HTML už vyčištěné
	counts TEXT NOT NULL DEFAULT '{}',  -- JSON počtů z jeho serveru: followers, following, statuses
	inbox TEXT NOT NULL DEFAULT '',
	shared_inbox TEXT NOT NULL DEFAULT '',
	fetched_at INTEGER NOT NULL DEFAULT 0, -- kdy se profil stáhl (0 = známe jen adresu ze zmínky)
	checked_at INTEGER NOT NULL DEFAULT 0, -- kdy se naposledy obnovil profil i s počty (zobrazení profilu v aplikaci)
	outbox_at INTEGER NOT NULL DEFAULT 0,  -- kdy se naposledy načetly jeho starší příspěvky
	created_at INTEGER NOT NULL
);
CREATE INDEX ap_accounts_handle ON ap_accounts ( username COLLATE NOCASE, domain COLLATE NOCASE );

CREATE TABLE ap_following (             -- účty, které web sleduje
	actor TEXT PRIMARY KEY,
	follow_id TEXT NOT NULL,            -- ID aktivity Follow (Undo ji ruší)
	state TEXT NOT NULL,                -- requested (čeká na přijetí) / accepted
	boosts INTEGER NOT NULL DEFAULT 1,  -- 1 = v časové ose i to, co účet sdílí
	created_at INTEGER NOT NULL
);

CREATE TABLE ap_posts (                 -- příspěvky pro aplikace: cizí, vlastní poznámky i články webu a sdílení
	id INTEGER PRIMARY KEY,             -- číslo příspěvku v API (čas zveřejnění v s × 1 000 000 + otisk adresy) – řadí se podle něj časová osa
	uri TEXT NOT NULL UNIQUE,           -- ID objektu (u sdílení ID aktivity Announce)
	actor TEXT NOT NULL,                -- autor (u sdílení ten, kdo sdílí)
	kind TEXT NOT NULL,                 -- post / boost / deleted (smazaná vlastní poznámka – její adresa odpovídá 410)
	boost_of TEXT NOT NULL DEFAULT '',  -- u sdílení ID sdíleného příspěvku
	in_reply_to TEXT NOT NULL DEFAULT '',
	visibility TEXT NOT NULL,           -- public / unlisted / private / direct
	home INTEGER NOT NULL DEFAULT 0,    -- 1 = patří do domovské časové osy
	data TEXT NOT NULL DEFAULT '{}',    -- JSON k zobrazení (postOf() v mastodon-store.js), HTML už vyčištěné
	liked TEXT NOT NULL DEFAULT '',     -- ID vlastní aktivity Like ('' = web příspěvek v oblíbených nemá)
	bookmarked INTEGER NOT NULL DEFAULT 0,
	likes INTEGER NOT NULL DEFAULT 0,
	boosts INTEGER NOT NULL DEFAULT 0,
	replies_at INTEGER NOT NULL DEFAULT 0, -- kdy se naposledy stahovaly odpovědi z jeho serveru
	attempts INTEGER NOT NULL DEFAULT 0, -- u sdílení nepovedené pokusy stáhnout sdílený příspěvek
	received_at INTEGER NOT NULL        -- podle něj se staré cizí příspěvky mažou (purge())
);
CREATE INDEX ap_posts_home ON ap_posts ( id ) WHERE home = 1;
CREATE INDEX ap_posts_actor ON ap_posts ( actor, id );
CREATE INDEX ap_posts_boost_of ON ap_posts ( boost_of ) WHERE boost_of != '';
CREATE INDEX ap_posts_in_reply_to ON ap_posts ( in_reply_to ) WHERE in_reply_to != '';
CREATE INDEX ap_posts_received_at ON ap_posts ( received_at );

CREATE TABLE ap_notifications (         -- oznámení pro aplikace
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL UNIQUE,        -- ID aktivity (Undo podle něj ruší), u zmínky ID příspěvku
	type TEXT NOT NULL,                 -- mention / favourite / reblog / follow
	actor TEXT NOT NULL,
	post TEXT NOT NULL DEFAULT '',      -- ID příspěvku (u zmínky cizího, jinak vlastního)
	dismissed INTEGER NOT NULL DEFAULT 0, -- 1 = smazané v aplikaci (řádek zůstává – počítají se z něj oblíbení a sdílení)
	created_at INTEGER NOT NULL
);
CREATE INDEX ap_notifications_post ON ap_notifications ( post ) WHERE post != '';
CREATE INDEX ap_notifications_actor ON ap_notifications ( actor );
