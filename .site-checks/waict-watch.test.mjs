/**
* [2026-12-31] Testy hlídače neporušenosti webu (waict-watch.mjs) – bez internetu: web, git i rozhraní GitHubu jsou napodobené.
* Spouští je i check-site.php s ostatními testy.
*
*   node --test .site-checks/waict-watch.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ROUNDS, expectedHeaders, fileOf, parseHeaders, pathOf } from './live-check.mjs';
import { PAUSE_BETWEEN_RUNS, isInTurn, run } from './waict-watch.mjs';

const ORIGIN = 'https://example.org';
const API = 'https://api.github.example/repos/autor/web';
const ENROLL = '.well-known/waict-enroll';
const HEADER = 'Integrity-Policy-WAICT-v1';
const folders = [];
after( () => folders.forEach( ( folder ) => rmSync( folder, { recursive: true, force: true } ) ) );

const hash = ( text, encoding = 'base64url' ) => createHash( 'sha256' ).update( text ).digest( encoding );
const commitOf = ( letter ) => letter.repeat( 40 );

/** Soubory jedné verze webu: skript, stránky, manifest s otisky, přihláška a hlavička s názvem manifestu. */
function version( script, { mode = 'report', files = {} } = {} )
{
	const manifest = JSON.stringify( { url_hashes: { [ ORIGIN + '/js/a.js?v1' ]: hash( script ) }, inline_js_hashes: [ hash( 'let vlastni;' ) ] } );
	const address = `.well-known/waict/manifests/web_${ hash( `${ manifest }\n\n` ).slice( 0, 22 ) }`;
	const header = `  ${ HEADER }: max-age=0, mode-script=${ mode }, mode-inline-js=${ mode }, manifest="/${ address }"\n`;
	return {
		_headers: `/*\n  X-Test: 1\n\n${ ORIGIN }/\n${ header }\n${ ORIGIN }/*/\n${ header }`,
		'index.html': '<title>Web</title><script src="/js/a.js?v1"></script><script>let vlastni;</script>',
		'404.html': '<title>Nenalezeno</title>',
		'článek/index.html': `<title>Článek ${ script }</title>`,
		'fediverzum/index.html': '<title>Kostra</title>',
		'functions/fediverzum/[[path]].js': '// stránku skládá Function',
		'functions/api/ping.js': '// API',
		'js/a.js': script,
		'js/b.js': '// druhý skript',
		'sw.js': '// service worker',
		[ address ]: `${ manifest }\n\n`,
		[ ENROLL ]: `{ "resource_hash": "${ hash( 'waict-rh' + manifest, 'base64' ) }" }\n`,
		...files,
	};
}
const manifestOf = ( files ) => Object.keys( files ).find( ( file ) => file.includes( '/manifests/' ) );

/** Verze webu, ve které má stránka /nástroj/ vlastní pravidlo s kontrolou HTML a místo nonce politiku v _headers. */
function ruled( page, { mode = 'report', others = true } = {} )
{
	const files = version( '// verze 1', { files: { 'nástroj/index.html': page, 'js/nástroj.js': '// skript nástroje' } } );
	const own = `${ ORIGIN }/n%C3%A1stroj/\n  ! ${ HEADER }\n  ${ HEADER }: max-age=0, mode-document=${ mode }, manifest="/${ manifestOf( files ) }"\n\n/n%C3%A1stroj/\n  Content-Security-Policy: script-src 'self'\n`;
	return { ...files, _headers: `${ others ? files._headers : '' }\n${ own }` };
}
const TOOL = '<title>Nástroj</title><a href="http://cizi.example/">odkaz</a><script src="/js/n%C3%A1stroj.js"></script>';
const FIRST = version( '// verze 1' );
const SECOND = version( '// verze 2' );

/**
* Historie repozitáře, web, který vydává jednu z verzí, a rozhraní GitHubu. commits: [ [ písmeno, soubory ] ] od nejstaršího,
* live: soubory na webu, runs: [ [ písmeno commitu, výsledek ] ] běhů nasazení od nejnovějšího (výsledek null = ještě běží).
*/
function site( { commits = [ [ 'a', FIRST ], [ 'b', SECOND ] ], live = commits.at( -1 )[ 1 ], serve = () => null, runs = [ [ 'b', 'success' ] ], records = [], repository = { private: false }, hosting = 'WAICT_RECORD=true\n' } = {} )
{
	const root = mkdtempSync( join( tmpdir(), 'ddt-watch-' ) );
	folders.push( root );
	mkdirSync( join( root, '.github' ) );
	writeFileSync( join( root, 'CNAME' ), 'example.org\n' );
	writeFileSync( join( root, '.github/hosting.env' ), `CLOUDFLARE_PAGES=true\n${ hosting }` );
	const find = ( name ) => commits.find( ( [ letter ] ) => name === 'HEAD' ? letter === commits.at( -1 )[ 0 ] : commitOf( letter ).startsWith( name ) );
	const git = ( ...args ) => {
		const file = args.at( -1 );
		if ( args[ 0 ] === 'rev-parse' ) {
			return Buffer.from( commitOf( commits.at( -1 )[ 0 ] ) + '\n' );
		}
		if ( args[ 0 ] === 'cat-file' ) {
			const [ , name, path ] = /^([a-z]+)(?:\^\{commit\}|:(.*))$/s.exec( file );
			const content = path === undefined ? '' : find( name )?.[ 1 ][ path ];
			return find( name ) && content !== undefined ? Buffer.from( content ) : null;
		}
		if ( args[ 0 ] === 'ls-tree' ) {
			return Buffer.from( Object.keys( find( file )[ 1 ] ).map( ( name ) => name + '\0' ).join( '' ) );
		}
		assert.deepEqual( args.slice( 0, 3 ), [ '--literal-pathspecs', 'log', '--format=%h %cs' ] );
		const known = commits.slice( 0, commits.indexOf( find( args.at( -3 ) ) ) + 1 ); // od HEAD nebo od commitu dál do minulosti
		const changes = known.filter( ( [ , files ], index ) => args.includes( '--diff-filter=A' ) ? files[ file ] !== undefined && commits[ index - 1 ]?.[ 1 ][ file ] === undefined : files[ file ] !== commits[ index - 1 ]?.[ 1 ][ file ] );
		return Buffer.from( changes.reverse().map( ( [ letter ] ) => `${ letter.repeat( 7 ) } 2026-12-0${ letter.charCodeAt( 0 ) - 96 }\n` ).join( '' ) );
	};
	const requests = [];
	const current = { live, runs };
	const fetch = async ( address, { headers } ) => {
		const url = new URL( address );
		if ( address.startsWith( API ) ) {
			assert.equal( headers.Authorization, 'Bearer tajny-token' );
			const path = address.slice( API.length );
			if ( path.startsWith( '/actions/workflows/site-checks.yml/runs?branch=main&' ) ) {
				const list = current.runs.map( ( [ letter, conclusion, event = 'push' ], index ) => ( { event, conclusion, head_sha: commitOf( letter ), status: conclusion === null ? 'in_progress' : 'completed', run_started_at: new Date( 1e12 - index * 1000 ).toISOString() } ) );
				return Response.json( { workflow_runs: list.reverse() } );
			}
			const answer = path === '' ? repository : path.startsWith( '/attestations/sha256:' ) ? records && { attestations: records } : undefined;
			return answer ? Response.json( answer ) : Response.json( {}, { status: 500 } );
		}
		assert.equal( headers.Authorization, undefined ); // token patří jen GitHubu
		requests.push( url.pathname + url.search );
		const special = serve( url, { current, count: requests.length } );
		if ( special ) {
			return special;
		}
		const file = fileOf( url.pathname );
		const missing = current.live[ file ] === undefined;
		return new Response( file.startsWith( 'fediverzum/' ) ? 'složeno' : current.live[ missing ? '404.html' : file ], { status: missing ? 404 : 200, headers: expectedHeaders( parseHeaders( current.live._headers ), new URL( ORIGIN + url.pathname ) ) } );
	};
	const lines = [];
	let pauses = 0;
	return {
		requests,
		async check( argv = [ '--all' ], env = {}, time = 0 )
		{
			const outputs = join( root, 'vystup.txt' );
			const code = await run( {
				root, argv, fetch, git, now: () => time, output: ( line ) => lines.push( line ),
				env: { GITHUB_ACTIONS: 'true', GITHUB_API_URL: 'https://api.github.example', GITHUB_REPOSITORY: 'autor/web', GITHUB_TOKEN: 'tajny-token', GITHUB_OUTPUT: outputs, GITHUB_STEP_SUMMARY: join( root, 'souhrn.md' ), VETEV: 'main', ...env },
				sleep: async () => { pauses++; },
			} );
			return { code, pauses, text: lines.join( '\n' ), outputs: existsSync( outputs ) ? readFileSync( outputs, 'utf8' ) : '' };
		},
	};
}

const answer = ( body, files, path = '/', extra = {} ) => new Response( body, { headers: { ...Object.fromEntries( expectedHeaders( parseHeaders( files._headers ), new URL( ORIGIN + path ) ) ), ...extra } } );

test( 'web v pořádku: kód 0 bez čekání a otisk manifestu pro zápis do protokolu', async () => {
	const web = site();
	const { code, pauses, text, outputs } = await web.check();
	assert.equal( code, 0, text );
	assert.equal( pauses, 0 );
	assert.doesNotMatch( text, /CHYBA|VAROVÁNÍ|POZNÁMKA/ );
	for ( const path of [ '/', '/js/a.js?v1', '/sw.js', '/js/b.js', '/%C4%8Dl%C3%A1nek/', '/.well-known/waict-enroll', pathOf( manifestOf( SECOND ) ) ] ) {
		assert.ok( web.requests.includes( path ), path );
	}
	assert.ok( !web.requests.some( ( path ) => /fediverzum|functions|404|_headers/.test( path ) ), web.requests.join( ' ' ) );
	assert.equal( outputs, `record=true\nname=${ ORIGIN }/${ manifestOf( SECOND ) }\ndigest=sha256:${ hash( SECOND[ manifestOf( SECOND ) ], 'hex' ) }\n` );
} );

test( 'zápis do protokolu: zapsaný manifest, neveřejný repozitář, vypnutá volba a GitHub, který neodpovídá', async () => {
	for ( const [ options, message ] of [
		[ { records: [ {} ] }, /\[OK\] Protokol Sigstore: otisk manifestu je zapsaný/ ],
		[ { repository: { private: true } }, /\[POZNÁMKA\] Protokol Sigstore: .*není veřejný/ ],
		[ { hosting: '' }, /\[OK\] Protokol Sigstore: zápis je vypnutý/ ],
		[ { records: null }, /\[VAROVÁNÍ\] Protokol Sigstore: GitHub neodpověděl/ ],
		[ { repository: null }, /\[VAROVÁNÍ\] Protokol Sigstore: GitHub neodpověděl/ ],
	] ) {
		const { code, text, outputs } = await site( options ).check();
		assert.equal( code, 0, text );
		assert.match( text, message );
		assert.equal( outputs, '' );
	}
} );

test( 'vyměněný soubor: chyba, a nic se nezapíše', async () => {
	const { code, pauses, text, outputs } = await site( { live: { ...SECOND, 'js/a.js': '// podvržený' } } ).check();
	assert.equal( code, 1 );
	assert.equal( pauses, ROUNDS - 1 );
	assert.match( text, /\[CHYBA\] Soubory úvodní stránky a service worker: obsah, který v repozitáři nikdy nebyl: \/js\/a\.js\?v1 \(na webu 14 B, v commitu 10 B\)/ );
	assert.match( text, /sekce „Hlídač neporušenosti webu \(WAICT\)“/ );
	assert.equal( outputs, '' );
} );

test( 'soubory vyměněné i s manifestem a hlavičkou: chyba, i když si na webu všechno odpovídá', async () => {
	const forged = version( '// podvržený' );
	const { code, text } = await site( { live: forged } ).check();
	assert.equal( code, 1 );
	assert.match( text, new RegExp( `\\[CHYBA\\] Úvodní stránka a hlavička: hlavička ukazuje na manifest, který v repozitáři nikdy nebyl: / \\(/${ manifestOf( forged ).replaceAll( '.', '\\.' ) }\\)` ) );
	assert.match( text, /\[CHYBA\] Manifest: odpověď 404 místo 200/ );
	assert.match( text, /\[CHYBA\] waict-enroll: obsah, který v repozitáři nikdy nebyl/ );
} );

test( 'web vrácený na starší verzi: chyba, která řekne, ze kterého commitu je', async () => {
	const { code, text } = await site( { live: FIRST } ).check();
	assert.equal( code, 1 );
	assert.match( text, /hlavička ukazuje na manifest z commitu aaaaaaa \(1\. 12\. 2026\): \// );
	assert.match( text, /Soubory úvodní stránky a service worker: jiná verze, z commitu aaaaaaa \(1\. 12\. 2026\): \/js\/a\.js\?v1/ );
	assert.doesNotMatch( text, /nikdy nebyl/ );
} );

test( 'hlavička: chybějící, s jinými volbami a ta, kterou stránka mít nemá', async () => {
	const home = ( header ) => ( url ) => url.pathname === '/' ? new Response( SECOND[ 'index.html' ], { headers: header ? { [ HEADER ]: header } : {} } ) : null;
	const missing = await site( { serve: home( '' ) } ).check();
	assert.equal( missing.code, 1 );
	assert.match( missing.text, /chybí hlavička Integrity-Policy-WAICT-v1, takže prohlížeče nic nekontrolují: \// );
	const weaker = await site( { commits: [ [ 'b', version( '// 2', { mode: 'enforce' } ) ] ], live: version( '// 2', { mode: 'report' } ) } ).check();
	assert.equal( weaker.code, 1 );
	assert.match( weaker.text, /hlavička má jiné volby než v commitu: \/ \(mode-script: na webu report, v commitu enforce; mode-inline-js: / );
} );

test( 'waict-enroll: jiný obsah i přihláška, která v repozitáři není, jsou chyba', async () => {
	const none = { ...SECOND };
	delete none[ ENROLL ];
	const without = await site( { commits: [ [ 'b', none ] ] } ).check();
	assert.equal( without.code, 0, without.text );
	const added = await site( { commits: [ [ 'b', none ] ], live: SECOND } ).check();
	assert.equal( added.code, 1 );
	assert.match( added.text, /\[CHYBA\] waict-enroll: na webu je, ale v repozitáři není: \/\.well-known\/waict-enroll/ );
	const changed = await site( { live: { ...SECOND, [ ENROLL ]: '{}' } } ).check();
	assert.match( changed.text, /\[CHYBA\] waict-enroll: obsah, který v repozitáři nikdy nebyl/ );
} );

test( 'nasazený commit: poslední úspěšný běh na výchozí větvi, ne pull request ani neúspěšné kontroly', async () => {
	const runs = [ [ 'b', 'success', 'pull_request' ], [ 'b', 'failure' ], [ 'a', 'success' ] ];
	const { code, text } = await site( { runs, live: FIRST } ).check();
	assert.equal( code, 0, text );
	assert.match( text, /commit aaaaaaa/ );
	const unknown = await site( { runs: [] } ).check();
	assert.equal( unknown.code, 0 );
	assert.match( unknown.text, /\[POZNÁMKA\] Nasazený commit: nejde zjistit/ );
	const given = await site( { runs: [ [ 'b', null ] ], live: FIRST } ).check( [ '--all' ], { NASAZENY_COMMIT: commitOf( 'a' ) } ); // běh po nasazení
	assert.equal( given.code, 0, given.text );
} );

test( 'novější commit, který nasadil jiný proces, je jen varování', async () => {
	const { code, pauses, text } = await site( { runs: [ [ 'b', 'failure' ], [ 'a', 'success' ] ], live: SECOND } ).check();
	assert.equal( code, 0, text );
	assert.equal( pauses, 0 );
	assert.match( text, /\[VAROVÁNÍ\] Verze webu: na webu je novější commit bbbbbbb, i když workflow site-checks\.yml naposledy nasadil aaaaaaa/ );
} );

test( 'právě se nasazuje: nic nestahuje; nasazení začalo během kontroly: jen varování', async () => {
	const running = site( { runs: [ [ 'b', null ], [ 'a', 'success' ] ] } );
	const { code, text } = await running.check();
	assert.equal( code, 0 );
	assert.equal( running.requests.length, 0 );
	assert.match( text, /^::notice title=.*::Není co hlídat: právě se nasazuje nová verze/ );
	const serve = ( url, { current } ) => { current.runs = [ [ 'c', null ], [ 'b', 'success' ] ]; return null; };
	const meanwhile = await site( { live: version( '// verze 3' ), serve } ).check();
	assert.equal( meanwhile.code, 0, meanwhile.text );
	assert.match( meanwhile.text, /\[VAROVÁNÍ\] Manifest/ );
	assert.match( meanwhile.text, /během kontroly se začala nasazovat jiná verze/ );
	assert.equal( meanwhile.outputs, '' );
} );

test( 'po nasazení počká, než se nová verze objeví', async () => {
	const serve = ( url, { current, count } ) => { current.live = count < 25 ? FIRST : SECOND; return null; };
	const { code, pauses, text } = await site( { serve } ).check();
	assert.equal( code, 0, text );
	assert.ok( pauses > 0 && pauses < ROUNDS );
} );

test( 'skript, který do stránky přidal až server: podle režimu varování, nebo chyba', async () => {
	const beacon = '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>'; // porovnání s commitem ho přeskakuje
	for ( const [ mode, code, level ] of [ [ 'report', 0, 'VAROVÁNÍ' ], [ 'enforce', 1, 'CHYBA' ] ] ) {
		const files = version( '// 2', { mode } );
		const result = await site( { commits: [ [ 'b', files ] ], serve: ( url ) => url.pathname === '/' ? answer( files[ 'index.html' ] + beacon, files ) : null } ).check();
		assert.equal( result.code, code, result.text );
		assert.match( result.text, new RegExp( `\\[${ level }\\] Kód navíc: skript https://static\\.cloudflareinsights\\.com/beacon\\.min\\.js v manifestu není \\(mode-script=${ mode }\\): /$`, 'm' ) );
	}
	const injected = await site( { serve: ( url ) => url.pathname === '/' ? answer( SECOND[ 'index.html' ] + '<script>krade();</script>', SECOND ) : null } ).check();
	assert.equal( injected.code, 1 );
	assert.match( injected.text, /\[CHYBA\] Úvodní stránka a hlavička: obsah, který v repozitáři nikdy nebyl: \/ \(na webu .*krade/ );
	assert.match( injected.text, /\[VAROVÁNÍ\] Kód navíc: vložený skript „krade\(\);“/ );
} );

test( 'stránka s vlastním pravidlem: v každém běhu i s tím, co načítá, a výpis řekne, odkdy je stejná', async () => {
	const commits = [ [ 'a', ruled( TOOL ) ], [ 'b', { ...ruled( TOOL ), 'js/b.js': '// jiná verze' } ] ];
	for ( let index = 0; index < 6; index++ ) { // den
		const web = site( { commits, records: [ {} ] } );
		const { code, text } = await web.check( [], {}, index * PAUSE_BETWEEN_RUNS );
		assert.equal( code, 0, text );
		assert.doesNotMatch( text, /CHYBA|VAROVÁNÍ|POZNÁMKA/ );
		assert.ok( web.requests.includes( '/n%C3%A1stroj/' ) && web.requests.includes( '/js/n%C3%A1stroj.js' ), web.requests.join( ' ' ) );
		assert.match( text, new RegExp( `\\[OK\\] Stránky s vlastním pravidlem: /nástroj/ beze změny od commitu aaaaaaa \\(1\\. 12\\. 2026\\), SHA-256 ${ hash( TOOL, 'hex' ) }$`, 'm' ) );
		assert.match( text, /\[OK\] Soubory těchto stránek a service worker: 3 v pořádku/ );
	}
	const only = site( { commits: [ [ 'b', ruled( TOOL, { others: false } ) ] ] } ); // zbytek webu prohlížeč nekontroluje
	const { code, text } = await only.check( [] );
	assert.equal( code, 0, text );
	assert.match( text, /\[OK\] Úvodní stránka a hlavička: v pořádku: \/$/m );
	assert.match( text, /\/nástroj\/ beze změny od commitu bbbbbbb/ );
} );

test( 'změněná stránka s vlastním pravidlem je chyba, neškodný rozdíl podle režimu varování, nebo chyba', async () => {
	const check = ( page, options ) => {
		const files = ruled( TOOL, options );
		return site( { commits: [ [ 'b', files ] ], serve: ( url ) => url.pathname === '/n%C3%A1stroj/' ? answer( page, files, url.pathname ) : null } ).check( [] );
	};
	const changed = await check( TOOL.replace( 'odkaz', 'podvod' ) );
	assert.equal( changed.code, 1 );
	assert.match( changed.text, /\[CHYBA\] Stránky s vlastním pravidlem: obsah, který v repozitáři nikdy nebyl: \/nástroj\/ \(na webu .*podvod/ );
	assert.doesNotMatch( changed.text, /beze změny|do posledního bajtu/ );
	const added = await check( TOOL + '<script src="/cdn-cgi/zaraz/s.js"></script>' );
	assert.equal( added.code, 1 );
	assert.match( added.text, /\[CHYBA\] Stránky s vlastním pravidlem: HTML nesedí do posledního bajtu \(mode-document=report\): přibyl v něm <script src="\/cdn-cgi\/zaraz\/s\.js"><\/script>: \/nástroj\/$/m );
	for ( const [ mode, code, level ] of [ [ 'report', 0, 'VAROVÁNÍ' ], [ 'enforce', 1, 'CHYBA' ] ] ) {
		const rewritten = await check( TOOL.replace( 'http:', 'https:' ), { mode } );
		assert.equal( rewritten.code, code, rewritten.text );
		assert.equal( rewritten.pauses, 0 );
		assert.match( rewritten.text, new RegExp( `\\[${ level }\\] Stránky s vlastním pravidlem: HTML nesedí do posledního bajtu \\(mode-document=${ mode }\\): Cloudflare v něm přepsal .*: /nástroj/$`, 'm' ) );
		assert.doesNotMatch( rewritten.text, /beze změny/ );
	}
	const weaker = await site( { commits: [ [ 'b', ruled( TOOL, { mode: 'enforce' } ) ] ], live: ruled( TOOL ) } ).check( [] );
	assert.match( weaker.text, /\[CHYBA\] Stránky s vlastním pravidlem: hlavička má jiné volby než v commitu: \/nástroj\/ \(mode-document: na webu report, v commitu enforce\)/ );
} );

test( 'přesměrování, výpadek a ochrana Cloudflare', async () => {
	const { code, text } = await site( { serve: ( url ) => {
		if ( url.pathname === '/js/b.js' ) {
			throw Object.assign( new TypeError( 'fetch failed' ), { cause: { code: 'ECONNRESET' } } );
		}
		return url.pathname === '/%C4%8Dl%C3%A1nek/' ? new Response( null, { status: 302, headers: { Location: 'https://podvod.example/' } } ) : null;
	} } ).check();
	assert.equal( code, 1 );
	assert.match( text, /přesměrovává na https:\/\/podvod\.example\/: \/článek\// );
	assert.match( text, /spojení selhalo \(ECONNRESET\): \/js\/b\.js/ );
	const web = site( { serve: () => new Response( 'Just a moment…', { status: 403, headers: { 'cf-mitigated': 'challenge' } } ) } );
	const blocked = await web.check();
	assert.equal( blocked.code, 1 );
	assert.equal( web.requests.length, 1 );
	assert.match( blocked.text, /\[CHYBA\] Úvodní stránka a hlavička: Cloudflare požadavek zastavil/ );
} );

test( 'střídání: skripty a styly za den, zbytek za týden, úvodní stránka s manifestem pokaždé', async () => {
	const always = [ '/', pathOf( manifestOf( SECOND ) ), '/.well-known/waict-enroll', '/js/a.js?v1', '/sw.js' ];
	const seen = {};
	for ( let index = 0; index < 42; index++ ) { // týden po 4 hodinách, začátek uprostřed období
		const web = site( { records: [ {} ] } );
		const { code, text } = await web.check( [], {}, ( 1000.7 + index ) * PAUSE_BETWEEN_RUNS );
		assert.equal( code, 0, text );
		always.forEach( ( path ) => assert.ok( web.requests.includes( path ), path ) );
		web.requests.filter( ( path ) => !always.includes( path ) ).forEach( ( path ) => { seen[ path ] = ( seen[ path ] ?? 0 ) + 1; } );
	}
	assert.deepEqual( seen, { '/js/a.js': 7, '/js/b.js': 7, '/%C4%8Dl%C3%A1nek/': 1 } );
	assert.ok( isInTurn( 'js/b.js', 0 ) === isInTurn( 'js/b.js', PAUSE_BETWEEN_RUNS - 1 ) );
} );

test( 'bez WAICT, bez CNAME a na počítači: není co hlídat, žádné dotazy na GitHub', async () => {
	const off = site( { commits: [ [ 'b', { ...SECOND, _headers: '/*\n  X-Test: 1\n' } ] ] } );
	const { code, text } = await off.check();
	assert.equal( code, 0 );
	assert.equal( off.requests.length, 0 );
	assert.match( text, /Není co hlídat: commit bbbbbbb, který je na webu, hlavičku Integrity-Policy-WAICT-v1 nemá/ );
	const local = await site( { runs: null } ).check( [ '--all', '--no-wait' ], { GITHUB_ACTIONS: '' } ); // runs: null = dotaz na GitHub by selhal
	assert.equal( local.code, 0, local.text );
	assert.doesNotMatch( local.text, /::|Sigstore/ );
	assert.equal( local.outputs, '' );
} );
