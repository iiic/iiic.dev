-- [2026-12-11] Publikování z aplikací – IndieAuth (přihlášení aplikace účtem webu, functions/api/indieauth/[[route]].js) a Micropub
-- (příspěvky a obrázky z aplikací, functions/api/micropub/). Logika je ve functions/_lib/indieauth.js a functions/_lib/micropub.js,
-- popis ve functions/README.md („Publikování z aplikací (Micropub a IndieAuth)“). Příspěvky z tabulky micropub_posts si stáhne
-- export WordPressu (functions/api/micropub/queue.js) a zveřejní je.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor 0007_….sql. Časy jsou unixové v sekundách. Tokeny a kódy jsou uložené jen jako SHA-256
-- (base64url) – únik databáze neprozradí platný token.

CREATE TABLE indieauth_codes (           -- autorizační kódy (jednorázové, platí CODE_TTL), použitím se smažou
	code_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,               -- účet z tabulky users (přihlášení přístupovým klíčem), který aplikaci povolil
	client_id TEXT NOT NULL,             -- adresa aplikace (IndieAuth client_id)
	redirect_uri TEXT NOT NULL,
	scope TEXT NOT NULL,                 -- povolená oprávnění oddělená mezerou ('' = jen ověření identity, bez tokenu)
	code_challenge TEXT NOT NULL,        -- PKCE S256
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX indieauth_codes_expires_at ON indieauth_codes ( expires_at );

CREATE TABLE indieauth_tokens (          -- přístupové a obnovovací tokeny aplikací
	token_hash TEXT PRIMARY KEY,
	kind TEXT NOT NULL,                  -- access / refresh (TOKEN_KINDS ve functions/_lib/indieauth.js)
	grant_id TEXT NOT NULL,              -- jedno povolení aplikace: přístupový a obnovovací token se odvolávají spolu
	user_id TEXT NOT NULL,
	client_id TEXT NOT NULL,
	scope TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	last_used_at INTEGER
);
CREATE INDEX indieauth_tokens_grant_id ON indieauth_tokens ( grant_id );
CREATE INDEX indieauth_tokens_expires_at ON indieauth_tokens ( expires_at );

CREATE TABLE micropub_posts (            -- příspěvky z aplikací čekající na WordPress (řádky se nemění, kurzor exportu = id)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	uid TEXT NOT NULL UNIQUE,            -- náhodné ID (UUID) – WordPress podle něj pozná už vytvořený příspěvek
	user_id TEXT NOT NULL,               -- autor (účet z users, ve WordPressu uživatel propojený přes přístupový klíč)
	client_id TEXT NOT NULL,             -- aplikace, která příspěvek poslala
	path TEXT NOT NULL UNIQUE,           -- zarezervovaná cesta příspěvku na webu (/slug/) – adresa v hlavičce Location
	slug TEXT NOT NULL,
	status TEXT NOT NULL,                -- publish / draft
	published INTEGER NOT NULL,          -- čas zveřejnění (vlastnost published, jinak čas přijetí)
	properties TEXT NOT NULL,            -- JSON vlastností h-entry (microformats2) bez příkazů mp-*
	created_at INTEGER NOT NULL
);
CREATE INDEX micropub_posts_user_created ON micropub_posts ( user_id, created_at );
CREATE INDEX micropub_posts_created_at ON micropub_posts ( created_at );

CREATE TABLE micropub_media (             -- obrázky nahrané přes media endpoint (soubor je v R2 pod klíčem key)
	key TEXT PRIMARY KEY,                -- micropub/<uuid>.<přípona>
	user_id TEXT NOT NULL,
	client_id TEXT NOT NULL,
	content_type TEXT NOT NULL,
	size INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX micropub_media_user_created ON micropub_media ( user_id, created_at );
CREATE INDEX micropub_media_created_at ON micropub_media ( created_at );
