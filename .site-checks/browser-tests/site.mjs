/**
* [2026-12-26] Testy v prohlížečích: údaje o webu z repozitáře – doména z CNAME, hosting, seznam stránek – a adresy místní
* kopie webu, kterou spouští server.mjs. Popis testů je v .site-checks/README.md, sekce „Testy v prohlížečích“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attribute, isPublic, newestArticle, pathOf, sample, tagsOf } from '../live-check.mjs';
import { readRepository } from '../tls-check.mjs';

const FOLDER = dirname( fileURLToPath( import.meta.url ) );
export const ROOT = resolve( FOLDER, '..', '..' );
export const RESULTS = join( FOLDER, 'node_modules', '.cache' ); // zpráva a snímky; node_modules je mimo git a export ho přeskakuje
export const PORT = Number( process.env.DDT_BROWSER_TESTS_PORT ) || 8791; // web; proxy má port o 1 vyšší
export const COPY = join( tmpdir(), `ddt-browser-tests-${ PORT }` ); // kopie webu; krátká cesta kvůli limitu 260 znaků ve Windows

const { hosts, hosting } = readRepository( ROOT );
const feed = join( ROOT, 'feed', 'index.xml' );
const newest = existsSync( feed ) ? newestArticle( readFileSync( feed, 'utf8' ) ) : null;
/** Doména webu ze souboru CNAME. Web bez vlastní domény ho nemá, tu prozradí adresa článku v RSS. */
export const HOST = hosts.find( ( entry ) => entry.role === 'web' )?.host ?? URL.parse( newest ?? '' )?.host ?? 'web.test';
export const ORIGIN = `https://${ HOST }`;
/** Web i API na stejné doméně (Cloudflare Pages) – jen tehdy jde vyzkoušet přihlašování. */
export const HAS_API = hosting.CLOUDFLARE_PAGES === 'true' && !hosting.API_HOST && existsSync( join( ROOT, 'wrangler.toml' ) );

export const NOT_FOUND = '/ddt-test/neexistuje/'; // ve složce, ať se pozná i relativní adresa na stránce 404
const MAX_PAGES = 150; // větší web se zkouší na rovnoměrném vzorku, ať běh netrvá desítky minut

function redirectOf( html ) // stará adresa článku: stránka jen s přesměrováním → kam vede, jinak null
{
	const refresh = tagsOf( html ).find( ( { name, tag } ) => name === 'meta' && attribute( tag, 'http-equiv' )?.toLowerCase() === 'refresh' );
	const target = /url=(.+)/i.exec( refresh ? attribute( refresh.tag, 'content' ) : '' )?.[ 1 ];
	return target ? new URL( target, ORIGIN ).pathname : null;
}

/**
* [2026-12-31] Stránky, kterých se podle .site-checks/ignore.txt netýká žádná kontrola (pravidlo `*  soubor` bez textu): hotové
* stránky, které nejsou ze šablony, třeba nástroj ze složky static-export/site-files/. Nemají stavbu stránek webu, testy je
* proto vynechají a souhrn je vypíše. Pravidla čte stejně check-site.php (loadIgnoreRules()).
*/
const IGNORE_FILE = join( ROOT, '.site-checks', 'ignore.txt' ); // vytváří ho uživatel, nemusí existovat
const exemptions = ( existsSync( IGNORE_FILE ) ? readFileSync( IGNORE_FILE, 'utf8' ).split( '\n' ) : [] )
	.map( ( line ) => line.trim().split( /\s+/ ) )
	.filter( ( [ check, file, text ] ) => check === '*' && file && !text )
	.map( ( [ , file ] ) => new RegExp( `^${ file.replace( /[.+^${}()|[\]\\]/g, '\\$&' ).replaceAll( '*', '.*' ).replaceAll( '?', '.' ) }$`, 'u' ) );
const isExempt = ( file ) => exemptions.some( ( pattern ) => pattern.test( file ) );

const files = execFileSync( 'git', [ '-C', ROOT, 'ls-files', '-z', '--', '*.html' ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } )
	.split( '\0' )
	.filter( ( file ) => /(^|\/)index\.html$|^404\.html$/.test( file ) && isPublic( file ) && existsSync( join( ROOT, file ) ) );
export const exemptPages = files.filter( isExempt ).map( pathOf ); // [2026-12-31] cesty vynechaných stránek

/** [ { path, html, redirect } ] – všechny stránky webu včetně 404, [2026-12-31] kromě vynechaných. */
const allPages = files.filter( ( file ) => !isExempt( file ) ).map( ( file ) => {
	const html = readFileSync( join( ROOT, file ), 'utf8' );
	return { path: file === '404.html' ? NOT_FOUND : pathOf( file ), html, redirect: redirectOf( html ) };
} );

const ordinary = allPages.filter( ( page ) => !page.redirect );
const always = new Set( [ '/', NOT_FOUND, newest && new URL( newest, ORIGIN ).pathname ] );

/** Stránky, které se zkouší – všechny, na velkém webu vzorek (úvodní stránka, nejnovější článek a 404 vždy). */
export const testedPages = [ ...new Set( [ ...ordinary.filter( ( page ) => always.has( page.path ) ), ...sample( ordinary, MAX_PAGES ) ] ) ];
export const redirects = sample( allPages.filter( ( page ) => page.redirect ), MAX_PAGES );
export const pageCount = ordinary.length;

/** Cesta stránky, jejíž HTML vyhoví podmínce (úvodní stránka má přednost, index = kolikátá v pořadí), nebo null. */
export function pageWith( condition, index = 0 )
{
	return ordinary.filter( ( page ) => condition( page.html ) ).map( ( page ) => page.path ).sort( ( a, b ) => ( b === '/' ) - ( a === '/' ) )[ index ] ?? null;
}
