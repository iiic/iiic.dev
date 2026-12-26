/**
* [2026-12-26] Kontrola živého webu po nasazení: ověří, že na webu je opravdu verze z commitu a že web i API fungují.
* Spouští ji workflow .github/workflows/live-check.yml po dokončení „Kontroly a zveřejnění statického webu“ a ručně.
*
* Adresu webu bere z CNAME, hosting z .github/hosting.env, zapnuté funkce API z wrangler.toml. Jen čte (GET), nic nemění:
* - úvodní stránka, nejnovější článek (první v RSS), stránky a soubory změněné commitem a smazané stránky – obsah se porovná
*   s commitem (u stránek bez nonce, které přidává functions/_middleware.js),
* - styly, skripty, písma a obrázky, které úvodní stránka a článek načítají, i s typem obsahu,
* - robots.txt, sitemapa, RSS, service worker…, stránka 404 a soubory repozitáře, které na webu být nemají,
* - s webem na Cloudflare Pages hlavičky z _headers a Content-Security-Policy s nonce,
* - API: přihlašování (i databáze D1) a podle nastavení fediverzum, IndieAuth a API pro aplikace Mastodon.
*
* Co po nasazení ještě nesedí, zkusí znovu (nejvýš ROUNDS× po PAUSE_MS). Chyba = kód 1 (workflow skončí chybou a GitHub pošle
* e-mail), varování je jen v souhrnu. Když je ve výchozí větvi mezitím novější commit, chyby jsou jen varování – ověří ho
* další běh.
*
*   node .site-checks/live-check.mjs                 s čekáním na nasazení
*   node .site-checks/live-check.mjs --no-wait       jen jeden pokus
*   node .site-checks/live-check.mjs --all           všechny soubory webu, ne jen vzorek
*   node .site-checks/live-check.mjs --origin=http://localhost:8788     jiná adresa (třeba wrangler pages dev)
*
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY). Testy: .site-checks/live-check.test.mjs.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRepository } from './tls-check.mjs';

export const ERROR = 'error';
export const WARNING = 'warning';
export const NOTICE = 'notice';
export const INFO = 'info';
const LEVEL_LABELS = { [ ERROR ]: 'CHYBA', [ WARNING ]: 'VAROVÁNÍ', [ NOTICE ]: 'POZNÁMKA', [ INFO ]: 'OK' };
const LEVEL_ICONS = { [ ERROR ]: '❌', [ WARNING ]: '⚠️', [ NOTICE ]: '💡', [ INFO ]: '✅' };

export const ROUNDS = 9; // pokusů, než se neshoda ohlásí (stejně jako ostatní workflows po nasazení, 3 minuty)
export const PAUSE_MS = 20000;
export const LIMITS = Object.freeze( { // vzorek změněných souborů – aby kontrola nezkreslovala návštěvnost a limit Pages Functions
	pages: 20,
	files: 30,
	deleted: 10,
	concurrency: 6,
	timeoutMs: 20000,
	listed: 8, // adres vypsaných u jednoho nálezu
} );

// Soubory repozitáře, které na web nepatří – stejný seznam jako NASTROJE v site-checks.yml (hlídá test).
export const TOOLS = Object.freeze( [ '.github', '.githooks', '.site-checks', 'functions', 'migrations', 'wrangler.toml', '.gitignore' ] );
const HOSTING_FILES = [ '_headers', '_redirects', '_routes.json', 'CNAME', '.nojekyll' ]; // čte je hosting, na webu nic neznamenají
const PRIVATE_FILES = [ 'wrangler.toml', '.github/hosting.env', '.githooks/pre-commit', '.site-checks/README.md', 'functions/README.md' ];
const BASE_FILES = [ 'robots.txt', 'wp-sitemap.xml', 'feed/index.xml', 'sw.js', 'manifest.webmanifest', 'favicon.ico', 'activitypub/actor.json' ];
const NOT_FOUND_PATH = '/ddt-kontrola-webu-tahle-stranka-neexistuje/';
const CONTENT_TYPES = { css: /^text\/css\b/i, js: /javascript/i, mjs: /javascript/i, html: /^text\/html\b/i, json: /json/i };
const CSP_HEADERS = { enforce: 'Content-Security-Policy', 'report-only': 'Content-Security-Policy-Report-Only' }; // HEADERS ve functions/_lib/csp-nonce.js
const SESSION_COOKIE = '__Host-ddt-session'; // functions/_lib/session.js
const USER_AGENT = 'ddt-live-check/1.0';
const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

/* ---------- repozitář ---------- */

export function pathOf( file ) // soubor webu → cesta adresy
{
	return '/' + file.replace( /(^|\/)index\.html$/, '$1' ).split( '/' ).map( encodeURIComponent ).join( '/' );
}

export function fileOf( pathname ) // cesta adresy → soubor webu
{
	let path = pathname.replace( /^\/+/, '' );
	try {
		path = decodeURIComponent( path );
	} catch {
		// neplatné %XX – zůstane, jak je
	}
	return path === '' || path.endsWith( '/' ) ? path + 'index.html' : path;
}

export function isPublic( file ) // zveřejňuje se (není to nástroj repozitáře ani soubor pro hosting)
{
	return !TOOLS.includes( file.split( '/' )[ 0 ] ) && !HOSTING_FILES.includes( file );
}

export function sample( list, limit ) // rovnoměrný vzorek
{
	return list.length <= limit ? list : Array.from( { length: limit }, ( _, index ) => list[ Math.floor( index * list.length / limit ) ] );
}

export function variablesOf( toml ) // [vars] z wrangler.toml, který zapsal export (KLÍČ = "hodnota")
{
	const section = /^\[vars\]$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec( toml )?.[ 1 ] ?? '';
	return Object.fromEntries( [ ...section.matchAll( /^([A-Z][A-Z0-9_]*) = "((?:[^"\\]|\\.)*)"/gm ) ].map( ( match ) => [ match[ 1 ], match[ 2 ] ] ) );
}

export function newestArticle( rss ) // adresa prvního článku v RSS
{
	const item = /<item>([\s\S]*?)<\/item>/.exec( rss )?.[ 1 ] ?? '';
	return /<link>\s*([^<\s]+)\s*<\/link>/.exec( item )?.[ 1 ].replaceAll( '&amp;', '&' ) ?? null;
}

const ATTRIBUTES = `(?:[^>"']|"[^"]*"|'[^']*')*`;
export const attribute = ( tag, name ) => {
	const match = new RegExp( `\\s${ name }\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i' ).exec( tag );
	return match ? ( match[ 1 ] ?? match[ 2 ] ?? match[ 3 ] ).replaceAll( '&amp;', '&' ) : null;
};

export function tagsOf( html ) // [ { name, tag, content } ] – značky mimo komentáře, obsah skriptů a stylů a hodnoty atributů (popis v <meta> může obsahovat ukázku kódu)
{
	const pattern = new RegExp( `<!--[\\s\\S]*?-->|(<(script|style)\\b${ ATTRIBUTES }>)([\\s\\S]*?)</\\2\\s*>|<([a-z][a-z0-9-]*)${ ATTRIBUTES }>`, 'gi' );
	return [ ...html.matchAll( pattern ) ].filter( ( match ) => match[ 2 ] || match[ 4 ] ).map( ( match ) => ( { name: ( match[ 2 ] ?? match[ 4 ] ).toLowerCase(), tag: match[ 1 ] ?? match[ 0 ], content: match[ 3 ] ?? '' } ) );
}

export function assetsOf( html, pageUrl ) // adresy (cesta i s parametry) souborů vlastního webu, které stránka načítá
{
	const found = [];
	for ( const { name, tag, content } of tagsOf( html ) ) {
		if ( name === 'script' || name === 'img' ) {
			found.push( attribute( tag, 'src' ) );
		} else if ( name === 'link' && /\b(?:stylesheet|preload|modulepreload|icon|manifest)\b/i.test( attribute( tag, 'rel' ) ?? '' ) ) {
			found.push( attribute( tag, 'href' ) );
		}
		if ( name === 'script' && attribute( tag, 'type' )?.toLowerCase() === 'importmap' ) {
			try {
				found.push( ...Object.values( JSON.parse( content ).imports ?? {} ) );
			} catch {
				// vadnou import mapu hlásí check-site.php
			}
		}
	}
	const origin = new URL( pageUrl ).origin;
	const paths = found.filter( Boolean ).flatMap( ( address ) => {
		const url = URL.canParse( address, pageUrl ) ? new URL( address, pageUrl ) : null;
		return url?.origin === origin && !url.pathname.endsWith( '/' ) ? [ url.pathname + url.search ] : []; // složky z import mapy vynechat
	} );
	return [ ...new Set( paths ) ];
}

export function parseHeaders( text ) // _headers Cloudflare Pages → [ { matches( url ), set: [ [ název, hodnota ] ], unset: [ název ] } ]
{
	const rules = [];
	for ( const line of text.split( /\r?\n/ ) ) {
		if ( line.trim() === '' || line.trim().startsWith( '#' ) ) {
			continue;
		}
		if ( !/^\s/.test( line ) ) {
			const pattern = line.trim();
			const source = pattern.replace( /^https?:\/\//, '' ).replace( /[.+?^${}()|[\]\\]/g, '\\$&' ).replaceAll( '*', '.*' ).replace( /:[A-Za-z]\w*/g, '[^/]+' );
			const expression = new RegExp( `^${ source }$` );
			const absolute = /^https?:\/\//.test( pattern );
			rules.push( { pattern, set: [], unset: [], matches: ( url ) => expression.test( ( absolute ? url.host : '' ) + url.pathname ) } );
			continue;
		}
		const unset = /^\s+!\s*(\S+)/.exec( line );
		const set = /^\s+([^:\s]+):\s*(.*?)\s*$/.exec( line );
		if ( unset ) {
			rules.at( -1 )?.unset.push( unset[ 1 ].toLowerCase() );
		} else if ( set ) {
			rules.at( -1 )?.set.push( [ set[ 1 ], set[ 2 ] ] );
		}
	}
	return rules;
}

export function expectedHeaders( rules, url ) // [ [ název, hodnota ] ] – pravidla se sčítají, „! Název“ zruší hodnoty z dřívějších
{
	let expected = [];
	for ( const rule of rules.filter( ( entry ) => entry.matches( url ) ) ) {
		expected = expected.filter( ( [ name ] ) => !rule.unset.includes( name.toLowerCase() ) );
		expected.push( ...rule.set );
	}
	return expected;
}

/* ---------- porovnání ---------- */

/**
* Stránka v porovnatelném tvaru: bez nonce (jiný v každé odpovědi), bez skriptů, které do stránky vkládá Cloudflare,
* a se sjednocenými mezerami – HTMLRewriter při přidání nonce přepíše i mezery mezi atributy.
*/
export function comparable( html )
{
	return html
		.replace( /<script\b[^>]*(?:static\.cloudflareinsights\.com|\/cdn-cgi\/)[^>]*>\s*<\/script>/gi, '' )
		.replace( /\snonce(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=[\s/>])/gi, '' )
		.replace( /\s+/g, ' ' )
		.replace( / (?=\/?>)/g, '' );
}

export function firstDifference( live, own ) // krátká ukázka prvního rozdílu
{
	let index = 0;
	while ( index < live.length && live[ index ] === own[ index ] ) {
		index++;
	}
	const excerpt = ( text ) => JSON.stringify( text.slice( Math.max( 0, index - 20 ), index + 40 ) );
	return `na webu ${ excerpt( live ) }, v commitu ${ excerpt( own ) }`;
}

export function sameContent( file, live, own ) // Buffer × Buffer
{
	if ( live.equals( own ) ) {
		return true;
	}
	if ( file.endsWith( '.html' ) ) {
		return comparable( live.toString() ) === comparable( own.toString() );
	}
	return file === 'robots.txt' && live.toString().includes( own.toString().trim() ); // Cloudflare umí před něj vložit vlastní pravidla
}

export function nonceProblems( html, headers, mode ) // Content-Security-Policy s nonce jedné stránky → { nonce, problems }
{
	const nonce = /'nonce-([^']+)'/.exec( headers.get( CSP_HEADERS[ mode ] ) ?? '' )?.[ 1 ] ?? null;
	if ( nonce === null ) {
		return { nonce, problems: [ `chybí hlavička ${ CSP_HEADERS[ mode ] } s nonce` ] };
	}
	const blocked = tagsOf( html ).some( ( { name, tag } ) => ( name === 'script' || name === 'style' ) && attribute( tag, 'nonce' ) !== nonce );
	return { nonce, problems: blocked ? [ 'některé <script> nebo <style> nemají nonce z hlavičky – prohlížeč je zablokuje' ] : [] };
}

/* ---------- výpis ---------- */

const plural = ( count, one, few, many ) => count + ' ' + ( count === 1 ? one : count >= 2 && count <= 4 ? few : many );
const escapeData = ( text ) => String( text ).replace( /%/g, '%25' ).replace( /\r/g, '%0D' ).replace( /\n/g, '%0A' );
const escapeProperty = ( text ) => escapeData( text ).replace( /:/g, '%3A' ).replace( /,/g, '%2C' );
const escapeCell = ( text ) => String( text ).replace( /[\\|<>[\]*_`]/g, '\\$&' ).replace( /\r?\n/g, ' ' );

function printReport( items, { header, github, output, summaryFile } )
{
	const count = ( level ) => items.filter( ( item ) => item.level === level ).length;
	const counts = `${ plural( count( ERROR ), 'chyba', 'chyby', 'chyb' ) }, ${ plural( count( WARNING ), 'varování', 'varování', 'varování' ) }`;
	output( `Kontrola živého webu: ${ header }` );
	output( '' );
	for ( const item of items ) {
		output( `  [${ LEVEL_LABELS[ item.level ] }] ${ item.check }: ${ item.message }` );
		if ( github && item.level !== INFO ) {
			output( `::${ item.level } title=${ escapeProperty( item.check ) }::${ escapeData( item.message ) }` );
		}
	}
	output( '' );
	output( `Výsledek: ${ counts }` );
	if ( summaryFile ) {
		const rows = items.map( ( item ) => `| ${ LEVEL_ICONS[ item.level ] } | ${ escapeCell( item.check ) } | ${ escapeCell( item.message ) } |` );
		appendFileSync( summaryFile, [ '## Kontrola živého webu', '', header, '', `**${ counts }**`, '', '| | Kontrola | Výsledek |', '|---|---|---|', ...rows, '' ].join( '\n' ) );
	}
}

/* ---------- kontrola ---------- */

const wait = ( ms ) => new Promise( ( done ) => setTimeout( done, ms ) );
const gitIn = ( root ) => ( ...args ) => { // výstup gitu jako Buffer, null = příkaz selhal
	try {
		return execFileSync( 'git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024, timeout: 30000, stdio: [ 'ignore', 'pipe', 'ignore' ], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } } );
	} catch {
		return null;
	}
};

export async function run( {
	argv = process.argv.slice( 2 ),
	env = process.env,
	root = ROOT,
	fetch: fetchImpl = fetch,
	git = gitIn( root ),
	sleep = wait,
	output = console.log,
} = {} )
{
	const github = !!env.GITHUB_ACTIONS;
	const items = [];
	const add = ( level, check, message ) => items.push( { level, check, message } );
	const own = ( file ) => existsSync( join( root, file ) ) ? readFileSync( join( root, file ) ) : null;
	const { hosts, hosting } = readRepository( root );
	const web = hosts.find( ( entry ) => entry.role === 'web' );
	const chosen = argv.find( ( argument ) => argument.startsWith( '--origin=' ) )?.slice( '--origin='.length );
	if ( !web && !chosen ) {
		output( ( github ? '::notice::' : '' ) + 'Není co kontrolovat: repozitář nemá soubor CNAME s vlastní doménou.' );
		return 0;
	}
	const origin = new URL( chosen || `https://${ web.host }` ).origin;
	const onCloudflare = hosting.CLOUDFLARE_PAGES === 'true';
	const webOnCloudflare = onCloudflare && hosting.GITHUB_PAGES === 'false';
	const apiHost = hosts.find( ( entry ) => entry.role === 'API' );
	const api = !onCloudflare ? null : apiHost ? `https://${ apiHost.host }` : webOnCloudflare ? origin : null;
	const variables = variablesOf( own( 'wrangler.toml' )?.toString() ?? '' );
	const commit = git( 'rev-parse', 'HEAD' )?.toString().trim() ?? '';
	const previous = ( file ) => git( 'show', `HEAD^:${ file }` );
	const listed = ( ...args ) => ( git( ...args )?.toString() ?? '' ).split( '\0' ).filter( Boolean ).filter( isPublic );
	const started = Date.now();
	let requests = 0;

	const load = async ( address, headers = {} ) => { // { status, headers, body }, status 0 = spojení selhalo
		requests++;
		try {
			const response = await fetchImpl( address, { redirect: 'manual', headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout( LIMITS.timeoutMs ) } );
			return { status: response.status, headers: response.headers, body: Buffer.from( await response.arrayBuffer() ) };
		} catch ( error ) {
			return { status: 0, headers: new Headers(), body: Buffer.alloc( 0 ), failure: error.name === 'TimeoutError' ? 'neodpovídá' : `spojení selhalo (${ error.cause?.code ?? error.message })` };
		}
	};
	const isBlocked = ( answer ) => answer.headers.get( 'cf-mitigated' ) !== null;
	const problem = ( reason, detail = '', options = {} ) => ( { reason, detail, level: ERROR, retry: true, ...options } );

	/* --- co se bude kontrolovat --- */

	const functionFolders = existsSync( join( root, 'functions' ) ) // stránky, které skládá Pages Function (např. /fediverzum/), se od souboru liší
		? readdirSync( join( root, 'functions' ), { withFileTypes: true } ).filter( ( entry ) => entry.isDirectory() && ![ '_lib', 'api' ].includes( entry.name ) ).map( ( entry ) => entry.name )
		: [];
	const targets = new Map(); // adresa → { path, file, group, … }
	const target = ( group, path, options = {} ) => {
		if ( !targets.has( path ) ) {
			const file = fileOf( path.split( '?' )[ 0 ] );
			targets.set( path, { group, path, file, dynamic: webOnCloudflare && functionFolders.includes( file.split( '/' )[ 0 ] ), ...options } );
		}
	};
	const HOME = 'Úvodní stránka', ARTICLE = 'Nejnovější článek', ASSETS = 'Styly, skripty, písma a obrázky stránek', BASE = 'Soubory webu (RSS, sitemapa, service worker…)';
	const CHANGED = 'Změněné stránky a soubory', DELETED = 'Smazané stránky a soubory', RULES = 'Soubory s vlastními hlavičkami';

	target( HOME, '/' );
	const newest = newestArticle( own( 'feed/index.xml' )?.toString() ?? '' );
	const newestPath = newest && URL.canParse( newest ) ? new URL( newest ).pathname : null;
	if ( newestPath && own( fileOf( newestPath ) ) ) {
		target( ARTICLE, newestPath );
	}
	for ( const path of [ '/', newestPath ].filter( ( entry ) => entry && targets.has( entry ) ) ) {
		assetsOf( own( fileOf( path ) )?.toString() ?? '', origin + path ).filter( ( asset ) => own( fileOf( asset.split( '?' )[ 0 ] ) ) ).forEach( ( asset ) => target( ASSETS, asset ) );
	}
	BASE_FILES.filter( own ).forEach( ( file ) => target( BASE, pathOf( file ) ) );
	const rules = webOnCloudflare ? parseHeaders( own( '_headers' )?.toString() ?? '' ) : [];
	rules.filter( ( rule ) => /^\/[^*:]*$/.test( rule.pattern ) && own( fileOf( rule.pattern ) ) ).forEach( ( rule ) => target( RULES, rule.pattern ) );

	const all = argv.includes( '--all' );
	const changed = ( all ? listed( 'ls-files', '-z' ) : listed( 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=ACMT', 'HEAD^', 'HEAD' ) ).filter( ( file ) => file !== '404.html' );
	const isPage = ( file ) => file.endsWith( '.html' );
	const checked = [ ...sample( changed.filter( isPage ), all ? Infinity : LIMITS.pages ), ...sample( changed.filter( ( file ) => !isPage( file ) ), all ? Infinity : LIMITS.files ) ];
	checked.forEach( ( file ) => target( CHANGED, pathOf( file ) ) );
	const deleted = sample( listed( 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=D', 'HEAD^', 'HEAD' ), LIMITS.deleted );
	deleted.forEach( ( file ) => target( DELETED, pathOf( file ), { deleted: true } ) );

	/* --- jedna adresa --- */

	const inspect = async ( entry ) => {
		let answer = await load( origin + entry.path );
		if ( answer.status >= 300 && answer.status < 400 && entry.path.endsWith( '.html' ) && answer.headers.get( 'location' ) === entry.path.slice( 0, -5 ) ) {
			answer = await load( origin + entry.path.slice( 0, -5 ) ); // Cloudflare Pages u stránek mimo index.html příponu z adresy odebírá
		}
		entry.answer = answer;
		if ( answer.failure ) {
			return problem( answer.failure );
		}
		if ( entry.deleted ) {
			const before = answer.status === 200 ? previous( entry.file ) : null;
			return before && sameContent( entry.file, answer.body, before ) ? problem( 'commit stránku nebo soubor smazal, ale na webu pořád je' ) : null;
		}
		if ( answer.status >= 300 && answer.status < 400 ) {
			return problem( `přesměrovává na ${ answer.headers.get( 'location' ) }`, '', entry.path === '/' ? {} : { level: WARNING, retry: false } );
		}
		if ( answer.status !== 200 ) {
			return problem( `odpověď ${ answer.status } místo 200` );
		}
		const type = answer.headers.get( 'content-type' ) ?? '';
		const expectedType = CONTENT_TYPES[ /\.([a-z]+)$/.exec( entry.file )?.[ 1 ] ];
		if ( expectedType && !expectedType.test( type ) ) {
			return problem( `typ obsahu „${ type }“ – prohlížeč soubor nemusí použít` );
		}
		const expected = entry.dynamic ? null : own( entry.file );
		if ( expected === null || sameContent( entry.file, answer.body, expected ) ) {
			return null;
		}
		const fresh = await load( `${ origin }${ entry.path }${ entry.path.includes( '?' ) ? '&' : '?' }ddt-live-check=${ Date.now() }` ); // mimo mezipaměť
		if ( fresh.status === 200 && sameContent( entry.file, fresh.body, expected ) ) {
			const again = await load( origin + entry.path ); // nasazení se mohlo projevit právě mezi oběma dotazy
			if ( again.status === 200 && sameContent( entry.file, again.body, expected ) ) {
				entry.answer = again;
				return null;
			}
			return problem( 'mezipaměť Cloudflare vydává starší verzi, i když je nasazená nová (ve WordPressu Nástroje → Nastavení Cloudflare → vyčištění mezipaměti)', '', { retry: false, level: [ HOME, ARTICLE, ASSETS ].includes( entry.group ) || isPage( entry.file ) ? ERROR : WARNING } );
		}
		const before = previous( entry.file );
		if ( before && sameContent( entry.file, answer.body, before ) ) {
			return problem( 'na webu je verze z předchozího commitu' );
		}
		return problem( 'obsah není stejný jako v commitu', isPage( entry.file ) ? firstDifference( comparable( answer.body.toString() ), comparable( expected.toString() ) ) : `na webu ${ answer.body.length } B, v commitu ${ expected.length } B` );
	};

	const inspectNotFound = async () => {
		const answer = await load( origin + NOT_FOUND_PATH );
		const page = own( '404.html' );
		if ( answer.status !== 404 ) {
			return problem( answer.failure ?? `neexistující stránka má odpověď ${ answer.status } místo 404` );
		}
		return page && !sameContent( '404.html', answer.body, page ) ? problem( 'místo stránky 404 z commitu je něco jiného' ) : null;
	};

	const inspectPrivate = ( file ) => async () => {
		const answer = await load( origin + pathOf( file ) );
		return answer.status === 200 && answer.body.equals( own( file ) ) ? problem( `soubor ${ file } je veřejně na webu – nasadil ho jiný proces než workflow site-checks.yml (třeba propojení Cloudflare Pages s repozitářem)?` ) : null;
	};

	const inspectApi = ( path, isExpected, headers ) => async () => {
		const answer = await load( api + path, headers );
		let data = null;
		try {
			data = JSON.parse( answer.body.toString() );
		} catch {
			// níže
		}
		if ( answer.status === 200 && data !== null && isExpected( data ) ) {
			return null;
		}
		return problem( `${ path }: ${ answer.failure ?? `odpověď ${ answer.status }${ data?.error ? ` (${ data.error })` : '' }` }${ answer.status === 200 ? ', ale s jiným obsahem, než má být' : '' }` );
	};

	const API = 'API';
	const checks = [ ...targets.values() ].map( ( entry ) => ( { group: entry.group, path: entry.path, entry, inspect: () => inspect( entry ) } ) );
	checks.push( { group: 'Stránka 404', path: NOT_FOUND_PATH, inspect: inspectNotFound } );
	const migration = existsSync( join( root, 'migrations' ) ) ? readdirSync( join( root, 'migrations' ) ).filter( ( file ) => file.endsWith( '.sql' ) ).sort().slice( 0, 1 ).map( ( file ) => `migrations/${ file }` ) : [];
	[ ...PRIVATE_FILES, ...migration ].filter( own ).forEach( ( file ) => checks.push( { group: 'Soubory, které na webu být nemají', path: pathOf( file ), inspect: inspectPrivate( file ) } ) );
	if ( api ) {
		// Náhodná relace neexistuje, ale Function ji musí hledat v D1 – ověří se tak i vazba na databázi a tabulky účtů.
		const cookie = { Cookie: `${ SESSION_COOKIE }=${ randomBytes( 32 ).toString( 'base64url' ) }` };
		checks.push( { group: API, path: '/api/auth/me', inspect: inspectApi( '/api/auth/me', ( data ) => 'rpId' in data && data.user === null, cookie ) } );
		if ( variables.ACTIVITYPUB_ACTOR ) {
			checks.push( { group: API, path: '/api/activitypub/followers', inspect: inspectApi( '/api/activitypub/followers', ( data ) => String( data.type ).startsWith( 'OrderedCollection' ) ) } );
		}
		if ( variables.MICROPUB_ORIGIN ) {
			checks.push( { group: API, path: '/api/indieauth/metadata', inspect: inspectApi( '/api/indieauth/metadata', ( data ) => !!data.issuer ) } );
		}
		if ( variables.MASTODON_API_USERS ) {
			checks.push( { group: API, path: '/api/v2/instance', inspect: inspectApi( '/api/v2/instance', ( data ) => !!data.domain ) } );
		}
	}

	/* --- pokusy --- */

	const runAll = async ( list ) => {
		const queue = [ ...list ];
		await Promise.all( Array.from( { length: LIMITS.concurrency }, async () => {
			while ( queue.length ) {
				const check = queue.shift();
				check.problem = await check.inspect();
			}
		} ) );
	};
	const [ home, ...rest ] = checks;
	const rounds = argv.includes( '--no-wait' ) ? 1 : ROUNDS;
	let blocked = false;
	for ( let round = 1; round <= rounds; round++ ) {
		const pending = [ home, ...rest ].filter( ( check ) => round === 1 || check.problem?.retry );
		if ( !pending.length ) {
			break;
		}
		if ( round > 1 ) {
			output( `Ještě nesedí: ${ pending.length } – další pokus za ${ PAUSE_MS / 1000 } s (${ round }/${ rounds }).` );
			await sleep( PAUSE_MS );
		}
		await runAll( pending.filter( ( check ) => check === home ) );
		blocked = isBlocked( home.entry.answer );
		if ( blocked ) {
			break; // ochrana Cloudflare by zastavila i ostatní požadavky
		}
		await runAll( pending.filter( ( check ) => check !== home ) );
	}

	/* --- výsledek --- */

	if ( blocked ) {
		add( ERROR, HOME, 'Cloudflare požadavek zastavil (výzva nebo pravidlo firewallu), takže web nejde ověřit. Ve WordPressu Nástroje → Nastavení Cloudflare zkontrolujte ochranu před roboty a úroveň zabezpečení.' );
	} else {
		for ( const group of new Set( checks.map( ( check ) => check.group ) ) ) {
			const members = checks.filter( ( check ) => check.group === group );
			const failed = members.filter( ( check ) => check.problem );
			for ( const reason of new Set( failed.map( ( check ) => check.problem.reason ) ) ) {
				const same = failed.filter( ( check ) => check.problem.reason === reason );
				const names = group === API ? [] : same.slice( 0, LIMITS.listed ).map( ( check ) => decodeURI( check.path ) );
				const more = same.length > LIMITS.listed ? ` a další (${ same.length - LIMITS.listed })` : '';
				const detail = same.find( ( check ) => check.problem.detail )?.problem.detail;
				add( same[ 0 ].problem.level, group, `${ reason }${ names.length ? `: ${ names.join( ', ' ) }${ more }` : '' }${ detail ? ` (${ detail })` : '' }` );
			}
			if ( !failed.length ) {
				add( INFO, group, members.length === 1 ? decodeURI( members[ 0 ].path ) : `${ members.length } v pořádku` );
			}
		}
		const matching = checked.filter( ( file ) => !checks.find( ( check ) => check.path === pathOf( file ) )?.problem );
		if ( checked.length && matching.length === checked.length ) {
			add( INFO, 'Verze webu', `na webu je commit ${ commit.slice( 0, 7 ) } (ověřeno ${ checked.length } z ${ changed.length } ${ all ? 'souborů webu' : 'změněných souborů' })` );
		} else if ( !checked.length ) {
			add( INFO, 'Verze webu', `commit ${ commit.slice( 0, 7 ) } nemění žádnou stránku ani soubor webu – porovnaly se jen soubory výše` );
		}

		const answered = checks.filter( ( check ) => check.entry && !check.entry.deleted && check.entry.answer?.status === 200 ).map( ( check ) => check.entry );
		if ( rules.length ) {
			const missing = new Map(); // hlavička a hodnota → adresy
			for ( const entry of answered.filter( ( item ) => !item.dynamic ) ) {
				for ( const [ name, value ] of expectedHeaders( rules, new URL( origin + entry.path ) ) ) {
					const live = ( entry.answer.headers.get( name ) ?? '' ).toLowerCase();
					if ( !live.includes( value.toLowerCase() ) ) {
						const key = `${ name }: ${ value }`;
						missing.set( key, [ ...( missing.get( key ) ?? [] ), decodeURI( entry.path ) ] );
					}
				}
			}
			for ( const [ header, paths ] of missing ) { // jiný typ obsahu fediverzum odmítne, ostatní hlavičky web nerozbijí
				add( /^content-type:/i.test( header ) ? ERROR : WARNING, 'Hlavičky z _headers', `chybí „${ header }“: ${ paths.slice( 0, LIMITS.listed ).join( ', ' ) }${ paths.length > LIMITS.listed ? ` a další (${ paths.length - LIMITS.listed })` : '' }` );
			}
			if ( !missing.size ) {
				add( INFO, 'Hlavičky z _headers', `sedí u ${ answered.length } adres` );
			}
		}
		const mode = webOnCloudflare && existsSync( join( root, 'functions/_middleware.js' ) ) && CSP_HEADERS[ variables.CSP_NONCE ] ? variables.CSP_NONCE : null;
		if ( mode && home.entry.answer.status === 200 ) {
			const name = 'Content-Security-Policy s nonce';
			const level = mode === 'enforce' ? ERROR : WARNING;
			const pages = answered.filter( ( entry ) => isPage( entry.file ) );
			const found = new Map();
			const nonces = pages.map( ( entry ) => {
				const { nonce, problems } = nonceProblems( entry.answer.body.toString(), entry.answer.headers, mode );
				problems.forEach( ( text ) => found.set( text, [ ...( found.get( text ) ?? [] ), decodeURI( entry.path ) ] ) );
				return nonce;
			} );
			found.forEach( ( paths, text ) => add( level, name, `${ text }: ${ paths.slice( 0, LIMITS.listed ).join( ', ' ) }` ) );
			const again = nonceProblems( '', ( await load( origin + '/' ) ).headers, mode ).nonce;
			if ( again !== null && nonces.includes( again ) ) {
				add( level, name, 'dvě odpovědi mají stejný nonce – stránky se ukládají do mezipaměti a ochrana neplatí' );
			} else if ( !found.size ) {
				add( INFO, name, `${ plural( pages.length, 'stránka', 'stránky', 'stránek' ) }, v každé odpovědi jiný nonce` );
			}
		}
	}

	if ( github && items.some( ( item ) => item.level === ERROR ) ) {
		const latest = git( 'ls-remote', 'origin', 'HEAD' )?.toString().split( /\s/ )[ 0 ];
		if ( latest && commit && latest !== commit ) {
			items.filter( ( item ) => item.level === ERROR ).forEach( ( item ) => { item.level = WARNING; } );
			add( NOTICE, 'Verze webu', `ve výchozí větvi je mezitím novější commit ${ latest.slice( 0, 7 ) } – web ověří běh po jeho nasazení` );
		}
	}
	printReport( items, {
		header: `${ origin }/, commit ${ commit.slice( 0, 7 ) || 'neznámý' }, ${ plural( requests, 'požadavek', 'požadavky', 'požadavků' ) } za ${ Math.round( ( Date.now() - started ) / 1000 ) } s`,
		github,
		output,
		summaryFile: env.GITHUB_STEP_SUMMARY,
	} );
	return items.some( ( item ) => item.level === ERROR ) ? 1 : 0;
}

const isMain = ( () => {
	try {
		return !!process.argv[ 1 ] && realpathSync( process.argv[ 1 ] ) === realpathSync( fileURLToPath( import.meta.url ) );
	} catch {
		return false;
	}
} )();
if ( isMain ) {
	process.exitCode = await run();
}
