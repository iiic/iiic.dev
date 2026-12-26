-- [2026-12-23] Hlášení prohlížečů (Reporting API, Network Error Logging, report-uri) ze statického webu – jen souhrnné počty
-- za den: bez adres IP, bez celého User-Agent (jen rodina prohlížeče), bez parametrů a fragmentů adres a bez ukázek kódu.
-- Logika je ve functions/_lib/browser-reports.js, popis ve functions/README.md „Hlášení prohlížečů (Reporting API)“.
-- Prohlížeče návštěvníků posílají hlášení na /api/browser-reports (hlavičky Reporting-Endpoints, Report-To a NEL ze souboru
-- _headers, Content-Security-Policy s report-to a report-uri z functions/_middleware.js), WordPress je čte přes
-- /api/dashboard/browser-reports (nástroj Nástroje → Hlášení prohlížečů).
-- Migraci spustí: npx wrangler d1 migrations apply DB --local (lokálně) / --remote (Cloudflare, dělá to i workflow).
-- Soubor pochází ze šablony domdocument-template (static-export/repository/migrations/). Hotovou migraci neměnit –
-- změna schématu = nový soubor. Den je RRRR-MM-DD (UTC), časy jsou unixové v sekundách.

CREATE TABLE br_reports (                 -- jeden druh hlášení za den a kolikrát přišlo
	day TEXT NOT NULL,
	type TEXT NOT NULL,                  -- csp-violation / network-error / deprecation / intervention / crash / permissions-policy-violation / coep / coop / integrity-violation / …
	document TEXT NOT NULL DEFAULT '',   -- cesta stránky na webu (u network-error cesta požadavku), bez parametrů
	target TEXT NOT NULL DEFAULT '',     -- co prohlížeč zablokoval: inline / eval / data / blob…, cesta na webu, nebo jen původ cizího webu
	detail TEXT NOT NULL DEFAULT '',     -- direktiva CSP, druh chyby sítě (a stav HTTP), id upozornění, funkce Permissions-Policy…
	source TEXT NOT NULL DEFAULT '',     -- odkud: cesta skriptu na webu s řádkem, nebo původ cizího skriptu
	disposition TEXT NOT NULL DEFAULT '', -- enforce (zablokováno) / report (jen hlášeno); '' u druhů bez něj
	browser TEXT NOT NULL DEFAULT '',    -- chrome / edge / firefox / safari / other – z User-Agent, bez verze
	note TEXT NOT NULL DEFAULT '',       -- text prohlížeče k upozornění (deprecation, intervention) – poslední, nepatří ke klíči
	count INTEGER NOT NULL,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	PRIMARY KEY ( day, type, document, target, detail, source, disposition, browser )
);
CREATE INDEX br_reports_last ON br_reports ( last_at );

CREATE TABLE br_days (                    -- počty za den: denní limity (proti zahlcení zápisy) a souhrn v nástroji
	day TEXT PRIMARY KEY,
	received INTEGER NOT NULL DEFAULT 0, -- přijatých hlášení (i nepoužitých)
	stored INTEGER NOT NULL DEFAULT 0,   -- započítaných do br_reports
	ignored INTEGER NOT NULL DEFAULT 0,  -- cizí web, rozšíření prohlížeče, neznámý tvar, nad limit druhů
	keys INTEGER NOT NULL DEFAULT 0      -- řádků br_reports s tímto dnem (limit druhů za den)
);
