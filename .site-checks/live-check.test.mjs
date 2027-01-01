/**
* [2026-12-26] Testy kontroly živého webu (live-check.mjs) – bez internetu: web i git jsou napodobené, soubory v dočasné složce.
* Spouští je i check-site.php s ostatními testy.
*
*   node --test .site-checks/live-check.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROUNDS, TOOLS, alterationOf, assetsOf, comparable, expectedHeaders, fileOf, newestArticle, parseHeaders, pathOf, run, sameContent, sample, variablesOf, waictPolicy } from './live-check.mjs';

const ORIGIN = 'https://example.org';
const COMMIT = 'a'.repeat( 40 );
const folders = [];
after( () => folders.forEach( ( folder ) => rmSync( folder, { recursive: true, force: true } ) ) );

const HOME = `<!DOCTYPE html><title>Web</title><meta
name=description
content="Ukázka: <script type=&quot;module&quot;>"><link
rel=stylesheet
href=css/main.css?v1><script
type=importmap>{"imports":{"@ddt/a":"/js/a.mjs"}}</script><script nonce>/* ukázka */</script><p>Ahoj &amp; „vítej“ <img src=https://cizi.example/x.png>`;
const FILES = {
	CNAME: 'example.org\n',
	'.github/hosting.env': 'GITHUB_PAGES=false\nCLOUDFLARE_PAGES=true\n',
	'wrangler.toml': 'name = "web"\n[vars]\nCSP_NONCE = "enforce" # režim\nACTIVITYPUB_ACTOR = "https://example.org/a.json"\n\n[[d1_databases]]\nbinding = "DB"\n',
	'migrations/0001.sql': 'CREATE TABLE users ( id );',
	'functions/_middleware.js': '// nonce',
	'functions/fediverzum/[[path]].js': '// stránka',
	_headers: '# komentář\n/activitypub/*\n  Content-Type: application/activity+json\n\n/*\n  X-Pingback: https://example.org/api/pingback\n\n/js/*\n  ! X-Pingback\n',
	'index.html': HOME,
	'404.html': '<title>Nenalezeno</title>',
	'novy-clanek/index.html': '<title>Nový článek</title><img src="/obr/%C5%99eka.png">',
	'fediverzum/index.html': '<title>Kostra</title>',
	'feed/index.xml': `<rss><channel><link>${ ORIGIN }/</link><item><title>N</title><link>${ ORIGIN }/novy-clanek/</link></item></channel></rss>`,
	'activitypub/actor.json': '{}',
	'css/main.css': 'body{}',
	'js/a.mjs': 'export {};',
	'obr/řeka.png': 'PNG',
	'sw.js': '// verze 2',
};
const CHANGED = [ '.github/hosting.env', 'fediverzum/index.html', 'index.html', 'novy-clanek/index.html', 'sw.js' ];
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'application/javascript', mjs: 'application/javascript', json: 'application/json', xml: 'application/xml' };

/** Repozitář v dočasné složce, napodobený web, který vydává jeho soubory jako Cloudflare Pages, a git. */
function site( { files = {}, before = {}, deleted = [], serve = () => null, latest = COMMIT } = {} )
{
	const root = mkdtempSync( join( tmpdir(), 'ddt-live-' ) );
	folders.push( root );
	const repository = Object.fromEntries( Object.entries( { ...FILES, ...files } ).filter( ( [ , content ] ) => content !== null ) );
	for ( const [ file, content ] of Object.entries( repository ) ) {
		mkdirSync( dirname( join( root, file ) ), { recursive: true } );
		writeFileSync( join( root, file ), content );
	}
	const requests = [];
	let counter = 0;
	const rules = parseHeaders( repository._headers ?? '' );
	const respond = ( body, status, headers ) => new Response( body, { status, headers } );
	const page = ( body, status = 200, extra = {} ) => {
		const nonce = 'nahodny' + ++counter;
		return respond( body.replace( /<(script|style|link\s+rel=stylesheet)\b([^>]*)>/g, ( tag, name, rest, offset ) => body[ offset - 1 ] === ' ' ? tag : `<${ name }${ rest.replace( / nonce\b/, '' ) } nonce="${ nonce }">`.replace( /\n/g, ' ' ) ), status, { 'Content-Type': TYPES.html, 'Content-Security-Policy': `script-src 'nonce-${ nonce }'`, ...extra } );
	};
	const fetch = async ( address, options ) => {
		const url = new URL( address );
		requests.push( { path: url.pathname + url.search, headers: options.headers } );
		const special = serve( url, { page, respond, options, count: requests.length } );
		if ( special ) {
			return special;
		}
		if ( url.pathname === '/api/auth/me' ) {
			return Response.json( { rpId: 'example.org', user: null } );
		}
		if ( url.pathname === '/api/activitypub/followers' ) {
			return Response.json( { type: 'OrderedCollection' } );
		}
		const file = fileOf( url.pathname );
		const headers = Object.fromEntries( expectedHeaders( rules, url ) );
		if ( !( file in repository ) || TOOLS.includes( file.split( '/' )[ 0 ] ) ) {
			return page( repository[ '404.html' ], 404 );
		}
		return file.endsWith( '.html' ) ? page( file.startsWith( 'fediverzum/' ) ? 'složeno Function' : repository[ file ], 200, headers ) : respond( repository[ file ], 200, { 'Content-Type': TYPES[ file.split( '.' ).pop() ] ?? 'image/png', ...headers } );
	};
	const git = ( command, ...args ) => {
		const list = ( names ) => Buffer.from( names.map( ( name ) => name + '\0' ).join( '' ) );
		if ( command === 'rev-parse' ) {
			return Buffer.from( COMMIT + '\n' );
		}
		if ( command === 'ls-remote' ) {
			return Buffer.from( latest + '\tHEAD\n' );
		}
		if ( command === 'diff' ) {
			return list( args.includes( '--diff-filter=D' ) ? deleted : CHANGED );
		}
		if ( command === 'ls-files' ) {
			return list( Object.keys( repository ) );
		}
		const file = args[ 0 ].slice( 'HEAD^:'.length );
		return file in before ? Buffer.from( before[ file ] ) : null;
	};
	const lines = [];
	let pauses = 0;
	return {
		requests,
		async check( argv = [], env = {} )
		{
			const code = await run( { root, argv, env, fetch, git, sleep: async () => { pauses++; }, output: ( line ) => lines.push( line ) } );
			return { code, pauses, text: lines.join( '\n' ) };
		},
	};
}

test( 'pomocné funkce: adresy, vzorek, wrangler.toml, RSS', () => {
	assert.equal( pathOf( 'index.html' ), '/' );
	assert.equal( pathOf( 'články/index.html' ), '/%C4%8Dl%C3%A1nky/' );
	assert.equal( pathOf( 'moje-index.html' ), '/moje-index.html' );
	assert.equal( fileOf( '/%C4%8Dl%C3%A1nky/' ), 'články/index.html' );
	assert.equal( fileOf( '/100%/' ), '100%/index.html' );
	assert.deepEqual( sample( [ 1, 2, 3, 4, 5, 6 ], 3 ), [ 1, 3, 5 ] );
	assert.deepEqual( variablesOf( FILES[ 'wrangler.toml' ] ), { CSP_NONCE: 'enforce', ACTIVITYPUB_ACTOR: 'https://example.org/a.json' } );
	assert.deepEqual( variablesOf( 'name = "x"' ), {} );
	assert.equal( newestArticle( FILES[ 'feed/index.xml' ] ), ORIGIN + '/novy-clanek/' );
	assert.equal( newestArticle( '<rss></rss>' ), null );
} );

test( 'soubory stránky: atributy bez uvozovek, import mapa, bez cizích webů a ukázek v popisu', () => {
	assert.deepEqual( assetsOf( HOME, ORIGIN + '/' ), [ '/css/main.css?v1', '/js/a.mjs' ] );
	assert.deepEqual( assetsOf( '<!-- <script src=/a.js></script> --><link rel="alternate" href=/feed/x.xml><link rel="alternate stylesheet" href="b.css?x=1&amp;y=2">', ORIGIN + '/slozka/' ), [ '/slozka/b.css?x=1&y=2' ] );
} );

test( 'porovnání stránky: nonce, mezery mezi atributy a skript analytiky nevadí, jiný obsah ano', () => {
	assert.equal( comparable( '<script nonce="abc" src=x></script>' ), comparable( '<script\nsrc=x></script>' ) );
	assert.equal( comparable( '<p>a</p><script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon="{}"></script>' ), comparable( '<p>a</p>' ) );
	assert.notEqual( comparable( '<p>a</p>' ), comparable( '<p>b</p>' ) );
} );

test( 'porovnání stránky: Cloudflare smí změnit http:// na https://, nic jiného', () => { // [2026-12-31] Automatic HTTPS Rewrites
	const same = ( live, own, file = 'index.html' ) => sameContent( file, Buffer.from( live ), Buffer.from( own ) );
	const own = '<a href="http://a.example/">a</a> <a href="http://b.example/">b</a> <a href="https://c.example/">c</a>';
	assert.ok( same( own.replace( 'http://a', 'https://a' ), own ) );
	assert.ok( !same( own.replace( 'https://c', 'http://c' ), own ) );
	assert.ok( !same( own.replace( 'http://a.example', 'https://x.example' ), own ) );
	assert.ok( !same( 'https://a.example/', 'http://a.example/', 'odkazy.txt' ) );
} );

test( 'stránka s kontrolou HTML: rozdíl do posledního bajtu a jeho důvod', () => { // [2026-12-31]
	const own = '<title>Nástroj</title>\n<a href="http://a.example/">a</a><script>let a;</script>';
	const compare = ( live, mode = 'report' ) => alterationOf( 'nastroj/index.html', Buffer.from( live ), Buffer.from( own ), mode );
	assert.equal( compare( own ), null );
	assert.equal( compare( own.replace( 'http:', 'https:' ), '' ), null ); // stránka HTML nekontroluje
	assert.equal( compare( own.replace( 'let a', 'let b' ) ), null ); // jiný obsah hlásí porovnání s commitem
	for ( const [ live, reason, level = 'warning' ] of [
		[ own.replace( 'http:', 'https:' ), /přepsal http:\/\/ na https:\/\// ],
		[ own.replace( '<script>', '<script nonce="abc">' ), /doplnil nonce, .*CSP_NONCE_SKIP/ ],
		[ own.replace( '\n', ' ' ), /jiné mezery \(na webu / ],
		[ own + '<script src="/cdn-cgi/zaraz/s.js"></script>', /přibyl v něm <script src="\/cdn-cgi\/zaraz\/s\.js"><\/script>/, 'error' ],
	] ) {
		assert.match( compare( live ).text, reason );
		assert.match( compare( live ).text, /^HTML nesedí do posledního bajtu \(mode-document=report\): / );
		assert.equal( compare( live ).level, level );
		assert.equal( compare( live, 'enforce' ).level, 'error' );
	}
} );

test( '_headers: sčítání pravidel, zrušení hlavičky, zástupné znaky, celá adresa', () => {
	const rules = parseHeaders( '/*\n  A: 1\n/a/*\n  ! A\n  A: 2\n/b/:nazev/c\n  B: x: y\nhttps://jiny.example/*\n  C: 1\n' );
	const headers = ( path ) => expectedHeaders( rules, new URL( ORIGIN + path ) );
	assert.deepEqual( headers( '/x' ), [ [ 'A', '1' ] ] );
	assert.deepEqual( headers( '/a/x' ), [ [ 'A', '2' ] ] );
	assert.deepEqual( headers( '/b/neco/c' ), [ [ 'A', '1' ], [ 'B', 'x: y' ] ] );
} );

test( '_headers: z bloků se stejným vzorem platí jen poslední, jako u Cloudflare', () => { // [2027-01-01]
	const headers = ( text, path = '/a/' ) => expectedHeaders( parseHeaders( text ), new URL( ORIGIN + path ) );
	assert.deepEqual( headers( '/a/\n  A: 1\n/b/\n  B: 1\n/a/\n  C: 1' ), [ [ 'C', '1' ] ] );
	assert.deepEqual( headers( '/a/\n  A: 1\n/*\n  ! A\n  A: 2\n/a/\n  A: 3' ), [ [ 'A', '2' ] ], 'poslední blok platí na místě prvního' );
	assert.deepEqual( headers( `/a/\n  A: 1\n${ ORIGIN }/a/\n  A: 2` ), [ [ 'A', '1' ], [ 'A', '2' ] ], 'jiný vzor pro tutéž adresu se sčítá' );
} );

test( 'seznam nástrojů repozitáře je stejný jako NASTROJE v site-checks.yml', () => {
	const workflow = readFileSync( resolve( dirname( fileURLToPath( import.meta.url ) ), '../.github/workflows/site-checks.yml' ), 'utf8' );
	assert.deepEqual( /^ {2}NASTROJE: (.+)$/m.exec( workflow )[ 1 ].split( ' ' ), [ ...TOOLS ] );
} );

test( 'web v pořádku: kód 0, bez čekání, ověří verzi, API i nonce', async () => {
	const web = site();
	const { code, pauses, text } = await web.check();
	assert.equal( code, 0, text );
	assert.equal( pauses, 0 );
	assert.doesNotMatch( text, /CHYBA|VAROVÁNÍ/ );
	assert.match( text, /na webu je commit aaaaaaa \(ověřeno 4 z 4 změněných souborů\)/ );
	assert.match( text, /\[OK\] API: 2 v pořádku/ );
	assert.match( text, /\[OK\] Hlavičky z _headers/ );
	assert.match( text, /\[OK\] Content-Security-Policy s nonce: 3 stránky/ );
	const session = web.requests.find( ( request ) => request.path === '/api/auth/me' );
	assert.match( session.headers.Cookie, /^__Host-ddt-session=[A-Za-z0-9_-]{43}$/ ); // tvar, se kterým Function sáhne do D1
	assert.ok( web.requests.some( ( request ) => request.path === '/obr/%C5%99eka.png' ) );
} );

test( 'stará verze: počká na nasazení, a když se nedočká, je to chyba', async () => {
	const before = { 'novy-clanek/index.html': '<title>Starý</title>' };
	const old = ( until ) => ( url, { page, count } ) => url.pathname === '/novy-clanek/' && count < until ? page( before[ 'novy-clanek/index.html' ] ) : null;
	const late = await site( { before, serve: old( 30 ) } ).check();
	assert.equal( late.code, 0, late.text );
	assert.ok( late.pauses > 0 );
	const never = await site( { before, serve: old( Infinity ) } ).check();
	assert.equal( never.code, 1 );
	assert.equal( never.pauses, ROUNDS - 1 );
	assert.match( never.text, /\[CHYBA\] Nejnovější článek: na webu je verze z předchozího commitu: \/novy-clanek\// );
	assert.doesNotMatch( never.text, /na webu je commit/ );
	const once = await site( { serve: old( Infinity ) } ).check( [ '--no-wait' ] );
	assert.equal( once.pauses, 0 );
	assert.match( once.text, /obsah není stejný jako v commitu: .*Starý/ );
} );

test( 'novější commit ve výchozí větvi: na GitHubu jen varování', async () => {
	const serve = ( url, { page } ) => url.pathname === '/' ? page( 'novější verze' ) : null;
	const { code, text } = await site( { serve, latest: 'b'.repeat( 40 ) } ).check( [], { GITHUB_ACTIONS: 'true' } );
	assert.equal( code, 0, text );
	assert.match( text, /::warning title=Úvodní stránka::/ );
	assert.match( text, /novější commit bbbbbbb/ );
	assert.equal( ( await site( { serve } ).check( [], { GITHUB_ACTIONS: 'true' } ) ).code, 1 );
} );

test( 'styly a skripty: chybějící soubor a špatný typ obsahu jsou chyba', async () => {
	const { code, text } = await site( { serve: ( url, { respond } ) => url.pathname === '/css/main.css' ? respond( '', 404, {} ) : url.pathname === '/js/a.mjs' ? respond( 'export {};', 200, { 'Content-Type': 'text/plain' } ) : null } ).check();
	assert.equal( code, 1 );
	assert.match( text, /odpověď 404 místo 200: \/css\/main\.css\?v1/ );
	assert.match( text, /typ obsahu „text\/plain“.*\/js\/a\.mjs/ );
} );

test( 'stará verze v mezipaměti Cloudflare: u stylu chyba, u service workeru varování, bez čekání', async () => {
	const stale = ( name, type ) => ( url, { respond } ) => url.pathname === name && !url.search.includes( 'ddt-live-check' ) ? respond( 'starý', 200, { 'Content-Type': type, 'X-Pingback': 'https://example.org/api/pingback' } ) : null;
	const worker = await site( { serve: stale( '/sw.js', TYPES.js ) } ).check();
	assert.equal( worker.code, 0, worker.text );
	assert.equal( worker.pauses, 0 );
	assert.match( worker.text, /\[VAROVÁNÍ\] .*mezipaměť Cloudflare vydává starší verzi.*\/sw\.js/ );
	assert.equal( ( await site( { serve: stale( '/css/main.css', 'text/css' ) } ).check() ).code, 1 );
} );

test( 'smazaná stránka, která na webu zůstala', async () => {
	const options = { deleted: [ 'smazany/index.html' ], before: { 'smazany/index.html': '<title>Smazaný</title>' } };
	assert.equal( ( await site( options ).check() ).code, 0 );
	const { code, text } = await site( { ...options, serve: ( url, { page } ) => url.pathname === '/smazany/' ? page( '<title>Smazaný</title>' ) : null } ).check();
	assert.equal( code, 1 );
	assert.match( text, /commit stránku nebo soubor smazal, ale na webu pořád je: \/smazany\// );
} );

test( 'soubory repozitáře na webu a stránka 404 s odpovědí 200 jsou chyba', async () => {
	const { code, text } = await site( { serve: ( url, { page, respond } ) => url.pathname === '/wrangler.toml' ? respond( FILES[ 'wrangler.toml' ], 200, {} ) : url.pathname.includes( 'neexistuje' ) ? page( HOME ) : null } ).check();
	assert.equal( code, 1 );
	assert.match( text, /soubor wrangler\.toml je veřejně na webu/ );
	assert.match( text, /neexistující stránka má odpověď 200 místo 404/ );
} );

test( 'API: chyba databáze i nedostupné spojení', async () => {
	const { code, text } = await site( { serve: ( url ) => {
		if ( url.pathname === '/api/activitypub/followers' ) {
			throw Object.assign( new TypeError( 'fetch failed' ), { cause: { code: 'ECONNRESET' } } );
		}
		return url.pathname === '/api/auth/me' ? Response.json( { error: 'server-error' }, { status: 500 } ) : null;
	} } ).check();
	assert.equal( code, 1 );
	assert.match( text, /\/api\/auth\/me: odpověď 500 \(server-error\)/ );
	assert.match( text, /\/api\/activitypub\/followers: spojení selhalo \(ECONNRESET\)/ );
} );

test( 'hlavičky z _headers: chybějící typ obsahu je chyba, jiná hlavička varování', async () => {
	const type = await site( { serve: ( url, { respond } ) => url.pathname === '/activitypub/actor.json' ? respond( '{}', 200, { 'Content-Type': 'application/json', 'X-Pingback': 'https://example.org/api/pingback' } ) : null } ).check();
	assert.equal( type.code, 1 );
	assert.match( type.text, /\[CHYBA\] Hlavičky z _headers: chybí „Content-Type: application\/activity\+json“: \/activitypub\/actor\.json/ );
	const other = await site( { serve: ( url, { respond } ) => url.pathname === '/sw.js' ? respond( FILES[ 'sw.js' ], 200, { 'Content-Type': TYPES.js } ) : null } ).check();
	assert.equal( other.code, 0 );
	assert.match( other.text, /\[VAROVÁNÍ\] Hlavičky z _headers: chybí „X-Pingback: .*“: \/sw\.js/ );
} );

test( 'Content-Security-Policy: chybějící hlavička, značka bez nonce a stejný nonce ve dvou odpovědích', async () => {
	const answer = ( body, policy ) => ( url, { respond } ) => url.pathname === '/' ? respond( body, 200, { 'Content-Type': TYPES.html, 'X-Pingback': 'https://example.org/api/pingback', ...( policy ? { 'Content-Security-Policy': policy } : {} ) } ) : null;
	const same = HOME.replaceAll( '<script\n', '<script nonce="stejny" ' ).replace( '<script nonce>', '<script nonce="stejny">' );
	const missing = await site( { serve: answer( HOME, '' ) } ).check();
	assert.equal( missing.code, 1 );
	assert.match( missing.text, /chybí hlavička Content-Security-Policy s nonce: \// );
	assert.match( ( await site( { serve: answer( HOME, "script-src 'nonce-x'" ) } ).check() ).text, /některé <script> nebo <style> nemají nonce/ );
	const cached = await site( { serve: answer( same, "script-src 'nonce-stejny'" ) } ).check();
	assert.equal( cached.code, 1 );
	assert.match( cached.text, /dvě odpovědi mají stejný nonce/ );
	assert.doesNotMatch( cached.text, /nemají nonce/ );
} );

test( 'WAICT: manifest a stránky v pořádku, skript přidaný Cloudflare, chybějící manifest', async () => { // [2026-12-31]
	const hash = ( text ) => createHash( 'sha256' ).update( text ).digest( 'base64url' );
	const manifest = JSON.stringify( {
		url_hashes: { [ ORIGIN + '/css/main.css?v1' ]: hash( FILES[ 'css/main.css' ] ) },
		inline_js_hashes: [ '{"imports":{"@ddt/a":"/js/a.mjs"}}', '/* ukázka */' ].map( hash ),
	} ) + '\n\n';
	const path = '/.well-known/waict/manifests/web_' + hash( manifest ).slice( 0, 22 );
	const files = ( mode ) => {
		const header = `  Integrity-Policy-WAICT-v1: max-age=0, manifest="${ path }", mode-script=${ mode }, mode-style=report, mode-inline-js=${ mode }, blocked-destinations=(script style)\n`;
		return { [ path.slice( 1 ) ]: manifest, _headers: `${ FILES._headers }\n${ ORIGIN }/\n${ header }${ ORIGIN }/*/\n${ header }` };
	};
	assert.deepEqual( waictPolicy( 'max-age=0, manifest="/a,b", mode-script=enforce, report-to=(default waict), x' ), { 'max-age': '0', manifest: '/a,b', 'mode-script': 'enforce', 'report-to': '(default waict)', x: '' } );
	assert.equal( waictPolicy( null ), null );

	const good = await site( { files: files( 'enforce' ) } ).check();
	assert.equal( good.code, 0, good.text );
	assert.doesNotMatch( good.text, /CHYBA|VAROVÁNÍ/ );
	assert.match( good.text, /\[OK\] WAICT: manifest odpovídá commitu a na 3 zkontrolovaných stránkách není nic navíc/ );

	const added = ( url, { page } ) => url.pathname === '/' ? page( HOME + '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script><script>let cloudflare;</script>', 200, Object.fromEntries( expectedHeaders( parseHeaders( files( added.mode )._headers ), url ) ) ) : null;
	added.mode = 'enforce';
	const blocked = await site( { files: files( 'enforce' ), serve: added } ).check();
	assert.equal( blocked.code, 1 );
	assert.match( blocked.text, /\[CHYBA\] WAICT: skript https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js v manifestu není \(mode-script=enforce\): \/$/m );
	assert.match( blocked.text, /\[CHYBA\] .*vložený skript „let cloudflare;“ v manifestu není \(mode-inline-js=enforce\)/ );
	added.mode = 'report';
	const reported = await site( { files: files( 'report' ), serve: added } ).check();
	assert.match( reported.text, /\[VAROVÁNÍ\] WAICT: skript https:\/\/static\.cloudflareinsights\.com/ );

	const lost = await site( { files: files( 'enforce' ), serve: ( url, { page } ) => url.pathname === path ? page( '<title>Nenalezeno</title>', 404 ) : null } ).check();
	assert.equal( lost.code, 1 );
	assert.match( lost.text, /\[CHYBA\] WAICT: manifest \/\.well-known\/waict\/manifests\/web_.* má odpověď 404 místo 200/ );
} );

test( 'WAICT: stránka s vlastním pravidlem nemá nonce a její HTML musí sedět do posledního bajtu', async () => { // [2026-12-31]
	const tool = '<title>Nástroj</title><a href="http://cizi.example/">odkaz</a><script>let nastroj;</script>';
	const manifest = JSON.stringify( { url_hashes: {}, inline_js_hashes: [ createHash( 'sha256' ).update( 'let nastroj;' ).digest( 'base64url' ) ] } ) + '\n\n';
	const path = '/.well-known/waict/manifests/web_x';
	const check = ( body, mode = 'report', without = '' ) => {
		const files = {
			[ path.slice( 1 ) ]: manifest,
			'nastroj/index.html': tool,
			'wrangler.toml': FILES[ 'wrangler.toml' ].replace( 'ACTIVITYPUB', 'CSP_NONCE_SKIP = "/nastroj/"\nACTIVITYPUB' ),
			_headers: `${ FILES._headers }\n${ ORIGIN }/nastroj/\n  ! Integrity-Policy-WAICT-v1\n  Integrity-Policy-WAICT-v1: max-age=0, mode-document=${ mode }, mode-inline-js=report, manifest="${ path }"\n\n/nastroj/\n  Content-Security-Policy: script-src 'self' 'sha256-x'\n`,
		};
		return site( { files, serve: ( url, { respond } ) => url.pathname === '/nastroj/' ? respond( body, 200, { 'Content-Type': TYPES.html, ...Object.fromEntries( expectedHeaders( parseHeaders( files._headers ), url ).filter( ( [ name ] ) => name !== without ) ) } ) : null } ).check();
	};
	const good = await check( tool, 'enforce' );
	assert.equal( good.code, 0, good.text );
	assert.doesNotMatch( good.text, /CHYBA|VAROVÁNÍ/ );
	assert.match( good.text, /\[OK\] Content-Security-Policy s nonce: 3 stránky/ ); // bez /nastroj/
	assert.match( good.text, /\[OK\] WAICT: manifest odpovídá commitu a na zkontrolované stránce není nic navíc/ );
	const unprotected = await check( tool, 'report', 'Content-Security-Policy' );
	assert.equal( unprotected.code, 1 );
	assert.match( unprotected.text, /\[CHYBA\] Hlavičky z _headers: chybí „Content-Security-Policy: script-src 'self' 'sha256-x'“: \/nastroj\/$/m );
	const rewritten = await check( tool.replace( 'http:', 'https:' ) );
	assert.equal( rewritten.code, 0, rewritten.text );
	assert.match( rewritten.text, /\[VAROVÁNÍ\] WAICT: HTML nesedí do posledního bajtu \(mode-document=report\): Cloudflare v něm přepsal .*: \/nastroj\/$/m );
	assert.equal( ( await check( tool.replace( 'http:', 'https:' ), 'enforce' ) ).code, 1 );
	const added = await check( tool + '<script src="https://static.cloudflareinsights.com/beacon.min.js"></script>' );
	assert.equal( added.code, 1 );
	assert.match( added.text, /\[CHYBA\] WAICT: HTML nesedí do posledního bajtu .*: přibyl v něm <script src="https:\/\/static\.cloudflareinsights\.com/ );
	const replaced = await check( tool.replace( 'let nastroj', 'krade()' ) );
	assert.equal( replaced.code, 1 );
	assert.doesNotMatch( replaced.text, /do posledního bajtu/ );
} );

test( 'ochrana Cloudflare zastaví požadavek: jedna srozumitelná chyba a žádné další požadavky', async () => {
	const web = site( { serve: ( url, { respond } ) => respond( 'Just a moment…', 403, { 'cf-mitigated': 'challenge' } ) } );
	const { code, text } = await web.check();
	assert.equal( code, 1 );
	assert.equal( web.requests.length, 1 );
	assert.match( text, /Cloudflare požadavek zastavil/ );
	assert.match( text, /Výsledek: 1 chyba,/ );
} );

test( 'jen GitHub Pages: bez API, _headers a Content-Security-Policy; bez CNAME není co kontrolovat', async () => {
	const web = site( { files: { '.github/hosting.env': 'GITHUB_PAGES=true\nCLOUDFLARE_PAGES=false\n', 'wrangler.toml': null, 'functions/_middleware.js': null, 'functions/fediverzum/[[path]].js': null, 'fediverzum/index.html': 'složeno Function' } } );
	const { code, text } = await web.check();
	assert.equal( code, 0, text );
	assert.doesNotMatch( text, /API|_headers|Content-Security-Policy/ );
	assert.ok( !web.requests.some( ( request ) => request.path.startsWith( '/api/' ) ) );
	const none = site( { files: { CNAME: null } } );
	assert.equal( ( await none.check() ).code, 0 );
	assert.equal( none.requests.length, 0 );
} );

test( 'web na GitHub Pages a API na Cloudflare: API se kontroluje na své doméně', async () => {
	const hostsSeen = new Set();
	const web = site( { files: { '.github/hosting.env': 'GITHUB_PAGES=true\nCLOUDFLARE_PAGES=true\nAPI_HOST=api.example.org\n', 'fediverzum/index.html': 'složeno Function' }, serve: ( url ) => { hostsSeen.add( url.host + ( url.pathname.startsWith( '/api/' ) ? ' api' : '' ) ); return null; } } );
	const { code, text } = await web.check();
	assert.equal( code, 0, text );
	assert.deepEqual( [ ...hostsSeen ].sort(), [ 'api.example.org api', 'example.org' ] );
} );

test( '--all porovná všechny soubory webu, --origin změní adresu', async () => {
	const web = site();
	const { code, text } = await web.check( [ '--all', '--origin=http://localhost:8788/' ] );
	assert.equal( code, 0, text );
	assert.match( text, /^Kontrola živého webu: http:\/\/localhost:8788\// );
	assert.match( text, /ověřeno \d+ z \d+ souborů webu/ );
	assert.ok( web.requests.some( ( request ) => request.path === '/obr/%C5%99eka.png' ) );
} );
