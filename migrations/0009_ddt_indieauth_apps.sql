-- [2026-12-16] Přehled povolených aplikací (IndieAuth) – profil ve widgetu přihlašování na webu a stránka Uživatelé z Cloudflare
-- D1 ve WordPressu (functions/_lib/indieauth.js listGrants(), revokeGrant(); popis ve functions/README.md „Publikování
-- z aplikací (Micropub a IndieAuth)“). Název aplikace se zjistí při povolení (údaje aplikace, které ukazuje stránka
-- souhlasu) a jde s kódem do tokenů. granted_at = kdy autor aplikaci povolil – obnovení tokenu ho přenese, created_at
-- tokenu se obnovením mění. Tokeny vydané před touto migrací mají název prázdný a granted_at NULL (přehled pak ukáže
-- adresu aplikace a čas vydání tokenu).
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Časy jsou unixové v sekundách.

ALTER TABLE indieauth_codes ADD COLUMN client_name TEXT NOT NULL DEFAULT '';   -- název aplikace z jejích údajů ('' = nezjištěný)
ALTER TABLE indieauth_tokens ADD COLUMN client_name TEXT NOT NULL DEFAULT '';  -- totéž, přenáší se při obnovení
ALTER TABLE indieauth_tokens ADD COLUMN granted_at INTEGER;                    -- kdy autor aplikaci povolil (NULL = před migrací)
CREATE INDEX indieauth_tokens_user ON indieauth_tokens ( user_id, expires_at );
