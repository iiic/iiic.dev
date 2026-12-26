/**
* [2026-12-26] Testy v prohlížečích: místní kopie webu. Spouští ji Playwright (playwright.config.mjs), ručně není potřeba.
*
* - Web z commitu (git ls-files) i s Pages Functions, hlavičkami z _headers a prázdnou databází D1 běží ve `wrangler pages dev`
*   na 127.0.0.1, stejná verze wrangleru jako při nasazení (WRANGLER v site-checks.yml). Účet Cloudflare k tomu není potřeba
*   a tajné hodnoty tu nejsou. Web jen na GitHub Pages obslouží stejně, bez funkcí.
* - Proxy, přes kterou prohlížeče chodí ven: https://<doména webu> vede na tuhle kopii, takže v prohlížeči sedí adresa,
*   cookies i přístupové klíče jako na živém webu. Všechno ostatní odmítne – testy nenavštěvují živý web ani cizí servery.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { TOOLS } from '../live-check.mjs';
import { COPY, HOST, ORIGIN, PORT, ROOT } from './site.mjs';

const ROUTES = '.github/cloudflare-routes.json'; // kdy se spouští Pages Functions – při nasazení z něj je _routes.json (site-checks.yml)
const SERVER_FILES = /^(?:functions\/|migrations\/|wrangler\.toml$)/;
const web = join( COPY, 'web' ); // soubory webu
const project = join( COPY, 'projekt' ); // funkce, migrace a nastavení wrangleru
const state = join( COPY, 'db' );

rmSync( COPY, { recursive: true, force: true } ); // z minulého běhu
for ( const directory of [ web, project, state ] ) {
	mkdirSync( directory, { recursive: true } );
}
for ( const file of execFileSync( 'git', [ '-C', ROOT, 'ls-files', '-z' ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } ).split( '\0' ) ) {
	const isTool = TOOLS.includes( file.split( '/' )[ 0 ] );
	if ( file && existsSync( join( ROOT, file ) ) && ( !isTool || SERVER_FILES.test( file ) ) ) {
		cpSync( join( ROOT, file ), join( isTool ? project : web, file ) );
	}
}
if ( existsSync( join( ROOT, ROUTES ) ) ) {
	cpSync( join( ROOT, ROUTES ), join( web, '_routes.json' ) );
}

const version = /^\s+WRANGLER: (wrangler@[\d.]+)/m.exec( readFileSync( join( ROOT, '.github', 'workflows', 'site-checks.yml' ), 'utf8' ) )?.[ 1 ];
if ( !version ) {
	throw new Error( 'V .github/workflows/site-checks.yml chybí verze wrangleru (WRANGLER).' );
}
const wrangler = ( ...parameters ) => { // npx je ve Windows dávkový soubor a potřebuje shell, proto uvozovky
	const all = [ '--yes', version, ...parameters ];
	const env = { ...process.env, npm_config_loglevel: 'error', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1', TMPDIR: COPY, TEMP: COPY, TMP: COPY };
	const options = { cwd: project, stdio: [ 'ignore', 'ignore', 'inherit' ], env };
	return process.platform === 'win32' ? [ `npx.cmd ${ all.map( ( parameter ) => `"${ parameter }"` ).join( ' ' ) }`, [], { ...options, shell: true } ] : [ 'npx', all, options ];
};

if ( existsSync( join( project, 'migrations' ) ) && existsSync( join( project, 'wrangler.toml' ) ) ) {
	execFileSync( ...wrangler( 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state ) );
}

const proxy = createServer( ( request, response ) => response.writeHead( 403 ).end() );
proxy.on( 'connect', ( request, socket, head ) => {
	socket.on( 'error', () => socket.destroy() );
	if ( request.url !== `${ HOST }:443` ) {
		socket.end( 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n' );
		return;
	}
	const upstream = connect( PORT, '127.0.0.1', () => {
		socket.write( 'HTTP/1.1 200 Connection Established\r\n\r\n' );
		upstream.write( head );
		upstream.pipe( socket );
		socket.pipe( upstream );
	} );
	upstream.on( 'error', () => socket.destroy() );
	socket.on( 'close', () => upstream.destroy() );
} );
proxy.listen( PORT + 1, '127.0.0.1' );

spawn( ...wrangler(
	'pages', 'dev', web, '--ip', '127.0.0.1', '--port', String( PORT ), '--local-protocol', 'https', '--persist-to', state, '--log-level', 'warn',
	'--binding', `RP_ID=${ HOST }`, `ALLOWED_ORIGINS=${ ORIGIN }`, // API jinak bere doménu z adresy, na které wrangler běží
	...( existsSync( join( project, 'wrangler.toml' ) ) ? [] : [ '--compatibility-date', '2026-01-01' ] ), // jen soubory, bez funkcí
) ).on( 'exit', ( code ) => process.exit( code ?? 1 ) );
