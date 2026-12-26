-- [2026-12-23] Ankety šablony domdocument-template (blok a widget „Anketa“) – hlasy ze statického webu i z webu WordPressu.
-- Logika je ve functions/_lib/polls.js, popis ve functions/README.md „Ankety“. Nastavení ankety (odpovědi, ověření hlasu,
-- ukládání, jedna / více odpovědí, ukončení) posílá stránka v definici podepsané WordPressem; tabulka poll_definitions drží
-- nejnovější přijatou verzi. Hlas patří k anketě (poll = UUID ankety z WordPressu), ne ke stránce, ze které přišel.
-- IP adresy ani otisky prohlížeče se neukládají: poll_voters má jen HMAC-SHA256 (náhodný klíč v poll_state) z ověření,
-- ankety a hodnoty – pozná se jím jen opakovaný hlas v téže anketě.
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

CREATE TABLE poll_definitions (           -- nejnovější podepsaná definice každé ankety (vyšší revize nahradí nižší)
	poll TEXT PRIMARY KEY,               -- UUID ankety z WordPressu
	revision INTEGER NOT NULL,           -- revize definice (čas uložení ankety ve WordPressu, vždy roste)
	storage TEXT NOT NULL,               -- records (jednotlivé hlasy) / totals (jen součty a počet hlasujících)
	verification TEXT NOT NULL,          -- ip / fingerprint / login
	multiple INTEGER NOT NULL DEFAULT 0, -- 1 = smí se vybrat víc odpovědí
	max_answers INTEGER NOT NULL DEFAULT 0, -- nejvíc odpovědí v jednom hlasu (0 = všechny)
	answers TEXT NOT NULL,               -- JSON pole ID odpovědí (a1, a2…) v pořadí ankety
	closed INTEGER NOT NULL DEFAULT 0,   -- 1 = hlasování ukončené
	ballots INTEGER NOT NULL DEFAULT 0,  -- kolik lidí hlasovalo (hlasů může být víc – víc odpovědí v jednom hlasu)
	issuer TEXT NOT NULL DEFAULT '',     -- adresa WordPressu, který definici podepsal (smí volat API, CORS)
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE poll_totals (                -- součty hlasů pro jednotlivé odpovědi
	poll TEXT NOT NULL,
	answer TEXT NOT NULL,
	votes INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY ( poll, answer )
) WITHOUT ROWID;

CREATE TABLE poll_voters (                -- kdo už hlasoval: jen HMAC, bez času a bez odpovědí (pořadí vložení se neukládá)
	poll TEXT NOT NULL,
	voter TEXT NOT NULL,                 -- base64url HMAC-SHA256( klíč, ověření \n anketa \n IP / otisk / účet )
	PRIMARY KEY ( poll, voter )
) WITHOUT ROWID;

CREATE TABLE poll_votes (                 -- jednotlivé hlasy (jen ankety s ukládáním records; přepnutím na totals se smažou)
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	poll TEXT NOT NULL,
	answers TEXT NOT NULL,               -- JSON pole ID vybraných odpovědí
	verification TEXT NOT NULL,          -- jak byl hlas ověřený (ip / fingerprint / login)
	user_ref TEXT NOT NULL DEFAULT '',   -- jen ověření login: d1:<id účtu z D1> / wp:<id uživatele WordPressu>
	user_name TEXT NOT NULL DEFAULT '',  -- jen ověření login: jméno v době hlasování
	created_at INTEGER NOT NULL
);
CREATE INDEX poll_votes_poll ON poll_votes ( poll, id );

CREATE TABLE poll_state (                 -- interní hodnoty anket (náhodný klíč HMAC pro poll_voters)
	name TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
