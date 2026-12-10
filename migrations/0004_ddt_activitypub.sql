-- [2026-12-10] Fediverzum (ActivityPub) – účet webu ve fediverzu: schránka (functions/api/activitypub/inbox.js), sledující
-- (functions/api/activitypub/followers.js) a rozesílání článků (functions/api/activitypub/deliver.js, volá ho workflow
-- .github/workflows/activitypub-delivery.yml). Logika je ve functions/_lib/activitypub*.js, popis ve functions/README.md
-- („Fediverzum (ActivityPub)“). Profil účtu, články a WebFinger jsou statické soubory z exportu WordPressu – v D1 je jen to,
-- co přichází z fediverza a co se mu posílá.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor 0005_….sql. Časy jsou unixové v sekundách.

CREATE TABLE ap_followers (             -- účty, které web sledují (Follow přijatý automaticky – web schvalování nemá)
	actor TEXT PRIMARY KEY,             -- ID účtu (adresa jeho profilu)
	inbox TEXT NOT NULL,                -- jeho schránka
	shared_inbox TEXT NOT NULL DEFAULT '', -- sdílená schránka jeho serveru ('' = server ji nemá) – článek se serveru pošle jen jednou
	follow_id TEXT NOT NULL DEFAULT '', -- ID aktivity Follow (Accept ji uvádí, Undo podle ní ruší)
	handle TEXT NOT NULL DEFAULT '',    -- @jméno@server k zobrazení
	created_at INTEGER NOT NULL
);
CREATE INDEX ap_followers_created_at ON ap_followers ( created_at );

CREATE TABLE ap_actors (                -- vzdálené účty: veřejné klíče k ověření podpisů a údaje k zobrazení (mezipaměť)
	id TEXT PRIMARY KEY,                -- ID účtu
	key_id TEXT NOT NULL,               -- ID klíče (publicKey.id, keyId v hlavičce Signature)
	public_key TEXT NOT NULL,           -- veřejný klíč PEM
	inbox TEXT NOT NULL DEFAULT '',
	shared_inbox TEXT NOT NULL DEFAULT '',
	handle TEXT NOT NULL DEFAULT '',    -- @jméno@server (preferredUsername a doména účtu)
	name TEXT NOT NULL DEFAULT '',      -- zobrazované jméno
	url TEXT NOT NULL DEFAULT '',       -- profil k zobrazení (HTML)
	icon TEXT NOT NULL DEFAULT '',      -- adresa avataru
	fetched_at INTEGER NOT NULL         -- kdy se profil naposledy stáhl (staré se stáhnou znovu)
);
CREATE INDEX ap_actors_key_id ON ap_actors ( key_id );

CREATE TABLE ap_objects (               -- články, o kterých fediverzum ví (porovnání s activitypub/delivery.json z exportu)
	id TEXT PRIMARY KEY,                -- ID objektu (adresa activitypub/objects/<ID příspěvku>.json)
	version TEXT NOT NULL,              -- verze, kterou dostali sledující (čas poslední úpravy článku)
	deleted INTEGER NOT NULL DEFAULT 0, -- 1 = poslaný Delete (článek smazaný nebo skrytý)
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE ap_state (                 -- stav rozesílání (klíč → hodnota)
	key TEXT PRIMARY KEY,               -- actor_version = otisk profilu, o kterém sledující ví; last_sync_at, last_delivery_at…
	value TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE ap_activities (            -- odchozí aktivity (Create, Update, Delete, Accept), které čekají na doručení
	id TEXT PRIMARY KEY,                -- ID aktivity
	body TEXT NOT NULL,                 -- JSON aktivity přesně tak, jak se podepíše a pošle
	created_at INTEGER NOT NULL
);

CREATE TABLE ap_deliveries (            -- fronta doručování: jedna aktivita do jedné schránky
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	activity TEXT NOT NULL,             -- ID z ap_activities
	inbox TEXT NOT NULL,                -- schránka příjemce (sdílená, když ji server má)
	attempts INTEGER NOT NULL DEFAULT 0, -- nepovedené pokusy
	next_at INTEGER NOT NULL,           -- nejdřív kdy poslat (po chybě později – postupně delší odklad)
	last_error TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	UNIQUE ( activity, inbox )
);
CREATE INDEX ap_deliveries_next_at ON ap_deliveries ( next_at );

CREATE TABLE ap_interactions (          -- odpovědi, oblíbení a sdílení článků z fediverza (pro komentáře a počty v dalších krocích)
	id TEXT PRIMARY KEY,                -- u odpovědi ID objektu (Note…), u oblíbení a sdílení ID aktivity Like / Announce
	type TEXT NOT NULL,                 -- reply / like / announce (INTERACTIONS v functions/_lib/activitypub-inbox.js)
	object TEXT NOT NULL,               -- ID článku webu, ke kterému patří (u odpovědi na odpověď článek na začátku vlákna)
	in_reply_to TEXT NOT NULL DEFAULT '', -- u odpovědi: na co odpovídá (článek nebo jiná uložená odpověď)
	actor TEXT NOT NULL,                -- ID účtu autora (údaje v ap_actors)
	activity TEXT NOT NULL DEFAULT '',  -- ID aktivity (Create / Like / Announce) – Undo podle něj ruší
	content TEXT NOT NULL DEFAULT '',   -- HTML odpovědi tak, jak přišlo (nevyčištěné – čistí až ten, kdo ho zobrazí)
	summary TEXT NOT NULL DEFAULT '',   -- varování k obsahu (summary)
	url TEXT NOT NULL DEFAULT '',       -- odpověď na serveru autora (HTML)
	language TEXT NOT NULL DEFAULT '',  -- jazyk z contentMap
	visibility TEXT NOT NULL DEFAULT 'private', -- public (Public v to) / unlisted (Public v cc) / private (jen sledujícím nebo zmíněným – na web nepatří)
	sensitive INTEGER NOT NULL DEFAULT 0,
	published TEXT NOT NULL DEFAULT '', -- čas z objektu (ISO 8601)
	raw TEXT NOT NULL DEFAULT '',       -- celý objekt JSON (do 64 KiB)
	received_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT 0, -- poslední Update
	deleted_at INTEGER NOT NULL DEFAULT 0 -- Delete / Undo / smazaný účet (0 = platí); řádek zůstává, aby se smazané nevrátilo
);
CREATE INDEX ap_interactions_object ON ap_interactions ( object, type );
CREATE INDEX ap_interactions_actor ON ap_interactions ( actor );
CREATE INDEX ap_interactions_activity ON ap_interactions ( activity );
