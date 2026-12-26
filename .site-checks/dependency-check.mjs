/**
* [2026-12-25] Známé zranitelnosti závislostí a knihoven třetích stran. Spouští ji workflow
* .github/workflows/dependency-check.yml po každém pushi, každý den a ručně – v repozitáři statického webu i v repozitáři
* s WordPressem (tam s --root=.). Co v repozitáři najde (soubory podle `git ls-files`), porovná s veřejnými databázemi:
* - balíčky npm (package-lock.json) a Composeru (composer.lock, vendor/composer/installed.json) – OSV.dev,
* - akce GitHubu ve workflows (uses:) – značku jako v7 převede na skutečnou verzi podle značek repozitáře akce,
* - nástroje ve workflows s pevnou verzí: balíčky npm pro npx (nastroj@1.2.3) i se vším, co s nimi npm nainstaluje,
*   a programy stažené z vydání na GitHubu (…/releases/download/v1.2.3/…),
* - knihovny zkopírované do repozitáře: package.json bez zámku, soubory JavaScriptu rozpoznané databází Retire.js
*   a knihovny načítané z CDN (unpkg.com, jsDelivr, cdnjs, esm.sh) s verzí v adrese,
* - WordPress: jádro (wordpress.org a WPVulnerability), pluginy a šablony (WPVulnerability) a knihovny přibalené
*   v jádře (PHPMailer, SimplePie, jQuery, TinyMCE…).
*
* Úrovně: chyba (skript skončí kódem 1, workflow chybou a GitHub pošle e-mail) = zranitelnost aspoň střední závažnosti
* (DDT_DEPENDENCIES_FAIL_LEVEL) nebo škodlivý balíček. Varování = nižší závažnost, knihovna přibalená v jádře WordPressu
* (opravit ji může jen nová verze WordPressu) a balíček jen pro vývoj (zámek npm v šabloně nebo pluginu, na webu není).
* Nález, který se webu netýká nebo na opravu teprve čeká, se přeskočí v souboru IGNORE_FILE (parseIgnore()).
*
* Vlastní kód se nikam neposílá (ownMatcher()): pluginy, šablony a balíčky, které mají v hlavičce adresu na doméně webu
* (CNAME, DDT_DEPENDENCIES_OWN) nebo na GitHubu vlastníka repozitáře. Služby dostanou jen názvy a verze cizích balíčků.
*
* Ručně (Node.js 22+, bez balíčků z npm; git a pro nástroje npx i npm v PATH):
*   node .site-checks/dependency-check.mjs                 repozitář, ve kterém skript je
*   node …/dependency-check.mjs --root=C:/cesta            jiný repozitář
*   --ignore=.github/dependency-ignore.txt                 jiný soubor s výjimkami (relativně k repozitáři)
*   --no-npx-tree                                          u nástrojů npx jen nástroj sám, bez jeho závislostí
* Proměnné: DDT_DEPENDENCIES_FAIL_LEVEL (low / moderate / high / critical), DDT_DEPENDENCIES_OWN (vlastní domény).
* Testy (bez sítě): node --test .site-checks/dependency-check.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify( execFile );

export const ERROR = 'error';
export const WARNING = 'warning';
export const NOTICE = 'notice';
export const INFO = 'info';
const LEVEL_ORDER = [ ERROR, WARNING, NOTICE, INFO ];
const LEVEL_LABELS = { [ ERROR ]: 'CHYBA', [ WARNING ]: 'VAROVÁNÍ', [ NOTICE ]: 'DOPORUČENÍ', [ INFO ]: 'OK' };
const LEVEL_ICONS = { [ ERROR ]: '❌', [ WARNING ]: '⚠️', [ NOTICE ]: '💡', [ INFO ]: '✅' };

const SEVERITIES = [ 'low', 'moderate', 'high', 'critical' ]; // vzestupně, názvy GitHub Advisory Database
const SEVERITY_LABELS = { low: 'nízká', moderate: 'střední', high: 'vysoká', critical: 'kritická' };
const SEVERITY_ALIASES = { l: 'low', m: 'moderate', medium: 'moderate', h: 'high', c: 'critical', n: 'low', none: 'low' };
const DEFAULT_FAIL_LEVEL = 'moderate'; // zranitelnost bez uvedené závažnosti se bere jako střední

// Odkud závislost je – určuje, jestli je nález chyba, nebo jen varování (levelOf())
export const USED = 'used'; // na webu, v kontrolách nebo při zveřejnění se opravdu používá
export const CORE = 'core'; // přibalená v jádře WordPressu
export const DEVELOPMENT = 'development'; // jen pro vývoj cizí šablony nebo pluginu, neinstaluje se
const SCOPE_NOTES = { [ CORE ]: 'přibaleno v jádře WordPressu – opraví ho jen nová verze WordPressu', [ DEVELOPMENT ]: 'jen pro vývoj, na webu není' };

const NPM = 'npm';
const PACKAGIST = 'Packagist';
const GO = 'Go';
const ACTIONS = 'GitHub Actions';
const JAVASCRIPT = 'JavaScript'; // soubor rozpoznaný databází Retire.js
const WP_CORE = 'WordPress';
const WP_PLUGIN = 'Plugin WordPressu';
const WP_THEME = 'Šablona WordPressu';

const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const IGNORE_FILE = '.site-checks/dependency-ignore.txt'; // vytváří ho uživatel, export ho nepřepisuje
const USER_AGENT = 'dependency-check/1.0';
const OSV = 'https://api.osv.dev/v1/';
const OSV_BATCH = 500; // dotazů v jednom požadavku (limit služby je 1000)
const WP_VULNERABILITY = 'https://www.wpvulnerability.net/';
const WP_STABLE_CHECK = 'https://api.wordpress.org/core/stable-check/1.0/';
const RETIRE_DATABASE = 'https://raw.githubusercontent.com/RetireJS/retire.js/master/repository/jsrepository-v4.json';
const RETIRE_VERSION = '[0-9][0-9.a-z_\\-]+'; // zástupné §§version§§ ve výrazech databáze Retire.js
const RETIRE_SKIPPED = [ 'retire-example', 'dont check' ];
const REQUEST_TIMEOUT = 30000;
const RETRY_DELAYS = [ 2000, 6000 ]; // ms před dalším pokusem
const PARALLEL_REQUESTS = 8;
const LISTED_VULNERABILITIES = 5; // v jednom hlášení, zbytek jen počtem (v souhrnu běhu jsou všechny)

const FULL_VERSION = /^v?\d+\.\d+\.\d+$/;
const WORKFLOW_FILE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/;
const NPX_TOOL = /(?<![\w@/.-])((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?![\w.-])/g;
const RELEASE_DOWNLOAD = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/download\/v?(?:(\d+\.\d+(?:\.\d+)?)|\$\{?(\w+)\}?|\$\{\{\s*env\.(\w+)\s*\}\})/g;
const CDN_PACKAGES = [ // adresa knihovny na CDN → balíček npm a verze
	/https:\/\/(?:unpkg\.com|cdn\.jsdelivr\.net\/npm|esm\.sh|esm\.run|cdn\.skypack\.dev)\/((?:@[\w.-]+\/)?[\w.-]+?)@(\d+\.\d+\.\d+(?:-[\w.]+)?)/g,
	/https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/([\w.-]+)\/(\d+\.\d+(?:\.\d+)?)\//g,
];
const CDN_REFERENCE = /<(?:script|link)\b[^>]*>|\bimport\b[^;\n]{0,300}/gi; // jen načítání, ne odkazy v textu článků

// Knihovny PHP a TinyMCE přibalené v jádře: soubor, výraz s verzí (null = v souborech není) a balíček
const CORE_LIBRARIES = Object.freeze( [
	{ file: 'wp-includes/PHPMailer/PHPMailer.php', version: /const VERSION\s*=\s*'([\d.]+)/, ecosystem: PACKAGIST, name: 'phpmailer/phpmailer' },
	{ file: 'wp-includes/Requests/src/Requests.php', version: /const VERSION\s*=\s*'([\d.]+)/, ecosystem: PACKAGIST, name: 'rmccue/requests' },
	{ file: 'wp-includes/SimplePie/src/SimplePie.php', version: /const VERSION\s*=\s*'([\d.]+)/, ecosystem: PACKAGIST, name: 'simplepie/simplepie' },
	{ file: 'wp-includes/ID3/getid3.php', version: /const VERSION\s*=\s*'([\d.]+)/, ecosystem: PACKAGIST, name: 'james-heinrich/getid3' },
	{ file: 'wp-includes/php-ai-client/src/AiClient.php', version: /const VERSION\s*=\s*'([\d.]+)/, ecosystem: PACKAGIST, name: 'wordpress/php-ai-client' },
	{ file: 'wp-includes/sodium_compat/composer.json', version: null, ecosystem: PACKAGIST, name: 'paragonie/sodium_compat' },
	{ file: 'wp-includes/js/tinymce/tinymce.min.js', version: /majorVersion:"(\d+)",minorVersion:"([\d.]+)"/, ecosystem: NPM, name: 'tinymce' },
] );
const SCRIPT_LOADER = 'wp-includes/script-loader.php';
// Názvy skriptů jádra ve script-loader.php → balíčky npm (jen cizí knihovny, které na npm jsou)
const CORE_SCRIPTS = Object.freeze( {
	'react': 'react', 'react-dom': 'react-dom', 'moment': 'moment', 'lodash': 'lodash', 'regenerator-runtime': 'regenerator-runtime',
	'wp-polyfill-fetch': 'whatwg-fetch', 'wp-polyfill-formdata': 'formdata-polyfill', 'wp-polyfill-element-closest': 'element-closest',
	'wp-polyfill-inert': 'wicg-inert', 'jquery-core': 'jquery', 'jquery-migrate': 'jquery-migrate', 'jquery-ui-core': 'jquery-ui',
	'jquery-form': 'jquery-form', 'underscore': 'underscore', 'backbone': 'backbone', 'clipboard': 'clipboard', 'plupload': 'plupload',
	'imagesloaded': 'imagesloaded', 'masonry': 'masonry-layout', 'mediaelement': 'mediaelement', 'wp-codemirror': 'codemirror',
	'csslint': 'csslint', 'esprima': 'esprima', 'jshint': 'jshint', 'jsonlint': 'jsonlint', 'htmlhint': 'htmlhint',
} );
const GO_MODULES = { 'filosottile/age': 'filippo.io/age' }; // moduly Go s jiným názvem, než je adresa repozitáře na GitHubu
const PLUGIN_SLUGS = { hello: 'hello-dolly' }; // plugin v jednom souboru → název na wordpress.org

const plural = ( count, one, few, many ) => `${ count } ${ count === 1 ? one : count >= 2 && count <= 4 ? few : many }`;
const splitList = ( value ) => String( value ?? '' ).split( /[\s,;]+/ ).filter( Boolean );
const lineAt = ( text, index ) => text.slice( 0, index ).split( '\n' ).length;

/* ---------- verze ---------- */

export function compareVersions( a, b ) // < 0, 0, > 0; „v“ na začátku a sestavení za + se nepočítá, 1.0.0-beta < 1.0.0
{
	const parse = ( version ) => {
		const [ , numbers, rest ] = /^v?([\d.]*)[-_]?(.*)$/i.exec( String( version ).trim().split( '+' )[ 0 ] );
		return { numbers: numbers.split( '.' ).filter( Boolean ).map( Number ), rest: rest.toLowerCase() };
	};
	const [ left, right ] = [ parse( a ), parse( b ) ];
	for ( let i = 0; i < Math.max( left.numbers.length, right.numbers.length ); i++ ) {
		const difference = ( left.numbers[ i ] ?? 0 ) - ( right.numbers[ i ] ?? 0 );
		if ( difference ) {
			return difference;
		}
	}
	if ( left.rest === right.rest ) {
		return 0;
	}
	return left.rest === '' ? 1 : right.rest === '' ? -1 : left.rest.localeCompare( right.rest, 'en', { numeric: true } );
}

function isAboveLastKnown( version, affected ) // [2026-12-26] GitHub u rozsahu bez opravy uvádí poslední známou zranitelnou verzi bokem, třeba „< 3.0.0“
{
	const [ , operator, last ] = /^(<=?)\s*(\S+)$/.exec( affected.database_specific?.last_known_affected_version_range ?? '' ) ?? [];
	return last !== undefined && ( operator === '<' ? compareVersions( version, last ) >= 0 : compareVersions( version, last ) > 0 );
}

export function affectedRange( version, affected ) // rozsah verzí z OSV (affected[]), do kterého verze patří: { fixed } nebo null
{
	for ( const range of affected.ranges ?? [] ) {
		if ( range.type === 'GIT' ) {
			continue;
		}
		let inside = false;
		for ( const event of range.events ?? [] ) { // události jsou seřazené podle verze
			if ( event.introduced !== undefined && ( event.introduced === '0' || compareVersions( version, event.introduced ) >= 0 ) ) {
				inside = true;
			} else if ( inside && event.fixed !== undefined ) {
				if ( compareVersions( version, event.fixed ) < 0 ) {
					return { fixed: event.fixed };
				}
				inside = false;
			} else if ( inside && event.last_affected !== undefined && compareVersions( version, event.last_affected ) > 0 ) {
				inside = false;
			}
		}
		if ( inside && !isAboveLastKnown( version, affected ) ) {
			return { fixed: null };
		}
	}
	return ( affected.versions ?? [] ).includes( version ) ? { fixed: null } : null;
}

export function resolveActionVersion( ref, tags ) // značka, větev nebo commit akce → přesná verze (tags: Map značka → commit), null = nejde určit
{
	const newest = ( names ) => names.filter( ( name ) => FULL_VERSION.test( name ) ).sort( compareVersions ).at( -1 )?.replace( /^v/, '' ) ?? null;
	const names = [ ...tags.keys() ];
	if ( FULL_VERSION.test( ref ) ) {
		return ref.replace( /^v/, '' );
	}
	const commit = /^[0-9a-f]{40}$/i.test( ref ) ? ref.toLowerCase() : tags.get( ref );
	if ( !commit ) {
		return null; // větev (main) nebo neznámá značka
	}
	return newest( names.filter( ( name ) => tags.get( name ) === commit ) )
		?? ( /^v?\d+(\.\d+)?$/.test( ref ) ? newest( names.filter( ( name ) => name.replace( /^v/, '' ).startsWith( ref.replace( /^v/, '' ) + '.' ) ) ) : null );
}

/* ---------- čtení závislostí z repozitáře ---------- */

export function npmLockPackages( lock, developmentIsUsed ) // package-lock.json (lockfileVersion 2 a 3) → [ { name, version, scope, key } ]
{
	return Object.entries( lock.packages ?? {} ).flatMap( ( [ key, entry ] ) => {
		const position = key.lastIndexOf( 'node_modules/' );
		if ( position < 0 || entry.link || !entry.version ) { // '' = projekt sám, bez node_modules/ = složka projektu
			return [];
		}
		return [ { name: entry.name ?? key.slice( position + 'node_modules/'.length ), version: entry.version, scope: entry.dev && !developmentIsUsed ? DEVELOPMENT : USED, key } ];
	} );
}

export function composerPackages( data ) // composer.lock i vendor/composer/installed.json (Composer 1 a 2)
{
	const development = new Set( data[ 'dev-package-names' ] ?? [] );
	const list = ( packages, scope ) => ( packages ?? [] ).map( ( entry ) => ( {
		name: String( entry.name ).toLowerCase(),
		version: String( entry.version ).replace( /^v/, '' ),
		scope: development.has( entry.name ) ? DEVELOPMENT : scope,
	} ) );
	return [ ...list( Array.isArray( data ) ? data : data.packages, USED ), ...list( data[ 'packages-dev' ], DEVELOPMENT ) ]
		.filter( ( entry ) => /^\d/.test( entry.version ) ); // dev-master verzi nemá
}

export function workflowDependencies( text ) // { actions: [ { repository, path, ref, line } ], tools: [ { name, version, line } ], releases: … }
{
	const result = { actions: [], tools: [], releases: [] };
	const variables = new Map();
	const lines = text.split( /\r?\n/ ).map( ( line ) => line.replace( /(^|\s)#.*$/, '$1' ) ); // bez komentářů
	for ( const line of lines ) {
		const variable = /^\s*(?:export\s+)?(\w+)\s*[:=]\s*["']?v?(\d+\.\d+(?:\.\d+)?)["']?\s*$/.exec( line );
		if ( variable ) {
			variables.set( variable[ 1 ], variable[ 2 ] );
		}
	}
	lines.forEach( ( line, index ) => {
		const uses = /^\s*(?:-\s+)?uses:\s*["']?([\w.-]+)\/([\w.-]+)((?:\/[\w./-]+)?)@([\w./-]+)/.exec( line );
		if ( uses ) {
			result.actions.push( { repository: `${ uses[ 1 ] }/${ uses[ 2 ] }`, path: uses[ 3 ], ref: uses[ 4 ], line: index + 1 } );
			return;
		}
		for ( const match of line.matchAll( RELEASE_DOWNLOAD ) ) {
			const version = match[ 3 ] ?? variables.get( match[ 4 ] ?? match[ 5 ] ) ?? null;
			result.releases.push( { repository: `${ match[ 1 ] }/${ match[ 2 ] }`, version, line: index + 1 } );
		}
		for ( const match of line.matchAll( NPX_TOOL ) ) {
			result.tools.push( { name: match[ 1 ], version: match[ 2 ], line: index + 1 } );
		}
	} );
	return result;
}

export function goModule( repository, version ) // program z vydání na GitHubu jako modul Go – od verze 2 má na konci /v2
{
	const major = parseInt( version, 10 );
	return `${ GO_MODULES[ repository.toLowerCase() ] ?? `github.com/${ repository }` }${ major > 1 ? `/v${ major }` : '' }`;
}

export function wordpressHeader( text ) // hlavička pluginu nebo šablony (jako get_file_data() – prvních 8 kB)
{
	const head = text.slice( 0, 8192 ).replace( /\r/g, '\n' );
	const read = ( name ) => new RegExp( `^(?:[ \\t]*<\\?php)?[ \\t/*#@]*${ name }:(.*)$`, 'mi' ).exec( head )?.[ 1 ].replace( /\s*(?:\*\/|\?>).*/, '' ).trim() ?? '';
	const name = read( 'Plugin Name' ) || read( 'Theme Name' );
	return name ? { name, version: read( 'Version' ), updateUri: read( 'Update URI' ), addresses: [ read( 'Plugin URI' ), read( 'Theme URI' ), read( 'Author URI' ) ].filter( Boolean ) } : null;
}

export function coreScripts( text ) // script-loader.php → [ { name, version, line } ] knihoven z CORE_SCRIPTS
{
	const found = new Map();
	for ( const pattern of [ /\$scripts->add\(\s*'([\w-]+)',[^;]*?'(\d+\.\d+[\w.-]*)'/g, /^\s*'([\w-]+)'\s*=>\s*'(\d+\.\d+[\w.-]*)'/gm ] ) {
		for ( const match of text.matchAll( pattern ) ) {
			const name = CORE_SCRIPTS[ match[ 1 ] ];
			const version = /^\d+\.\d+(?:\.\d+)?/.exec( match[ 2 ] )[ 0 ]; // jádro k verzi přidává vlastní číslo (18.3.1.1)
			if ( name && !found.has( name ) ) {
				found.set( name, { name, version, line: lineAt( text, match.index ) } );
			}
		}
	}
	return [ ...found.values() ];
}

export function compileRetire( database ) // databáze Retire.js → [ { name, npm, vulnerabilities, fileNames, contents, hashes } ]
{
	const compile = ( source ) => {
		try {
			return [ new RegExp( source.replaceAll( '§§version§§', RETIRE_VERSION ) ) ];
		} catch {
			return []; // výraz, kterému JavaScript nerozumí
		}
	};
	return Object.entries( database ).filter( ( [ name ] ) => !RETIRE_SKIPPED.includes( name ) ).map( ( [ name, library ] ) => ( {
		name: name.replace( /\.js$/, '' ),
		npm: library.npmname ?? null, // stejná knihovna na npm – jde ji ověřit i v OSV
		vulnerabilities: library.vulnerabilities ?? [],
		fileNames: ( library.extractors?.filename ?? [] ).flatMap( ( source ) => compile( `^(?:${ source })$` ) ),
		contents: ( library.extractors?.filecontent ?? [] ).flatMap( compile ),
		hashes: library.extractors?.hashes ?? {},
	} ) );
}

export function detectLibraries( fileName, text, libraries ) // soubor JavaScriptu → [ { library, version } ]
{
	let hash = null;
	return libraries.flatMap( ( library ) => {
		let version = null;
		for ( const [ patterns, subject ] of [ [ library.fileNames, fileName ], [ library.contents, text ] ] ) {
			for ( const pattern of patterns ) {
				version ??= pattern.exec( subject )?.[ 1 ] ?? null;
			}
		}
		if ( version === null && Object.keys( library.hashes ).length ) {
			hash ??= crypto.createHash( 'sha1' ).update( text ).digest( 'hex' );
			version = library.hashes[ hash ] ?? null;
		}
		return version === null ? [] : [ { library, version: version.replace( /[._-]*(?:min)?[._-]*$/, '' ) } ];
	} );
}

export function ownMatcher( hosts, owner ) // patří adresa autorovi repozitáře? (vlastní domény a jeho účet na GitHubu)
{
	const own = hosts.map( ( host ) => host.toLowerCase().replace( /^www\./, '' ) );
	return ( addresses ) => addresses.some( ( address ) => {
		const match = /^(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/?([^/?#]*)/i.exec( String( address ?? '' ) );
		if ( !match ) {
			return false;
		}
		const host = match[ 1 ].toLowerCase().replace( /^www\./, '' );
		return own.some( ( item ) => host === item || host.endsWith( '.' + item ) ) || ( !!owner && host === 'github.com' && match[ 2 ].toLowerCase() === owner.toLowerCase() );
	} );
}

export class Inventory // nalezené závislosti; stejný balíček ve stejné verzi z více souborů je jeden
{
	items = new Map();
	unverified = []; // co ověřit nejde a proč

	add( { ecosystem, name, version, scope = USED, file, line = null, via = null, vulnerabilities = [] } ) // vulnerabilities = záznamy Retire.js
	{
		const keyOf = ( type ) => `${ type }\n${ name }\n${ version }`;
		const key = ecosystem === JAVASCRIPT && this.items.has( keyOf( NPM ) ) ? keyOf( NPM ) : keyOf( ecosystem ); // knihovna už známá jako balíček npm
		const item = this.items.get( key ) ?? { ecosystem, name, version, scope, sources: [], vulnerabilities: [] };
		item.vulnerabilities = [ ...new Set( [ ...item.vulnerabilities, ...vulnerabilities ] ) ];
		if ( scope === USED || ( scope === CORE && item.scope === DEVELOPMENT ) ) {
			item.scope = scope;
		}
		if ( !item.sources.some( ( source ) => source.file === file && source.via === via ) ) {
			item.sources.push( { file, line, via } );
		}
		this.items.set( key, item );
	}

	skip( name, reason )
	{
		if ( !this.unverified.some( ( item ) => item.name === name ) ) {
			this.unverified.push( { name, reason } );
		}
	}

	of( ...ecosystems )
	{
		return [ ...this.items.values() ].filter( ( item ) => ecosystems.includes( item.ecosystem ) );
	}
}

export function collectFiles( root, files, { isOwn, libraries } ) // závislosti, které jdou přečíst ze souborů (bez sítě)
{
	const inventory = new Inventory();
	const problems = [];
	const actions = [];
	const tools = [];
	const scripts = []; // soubory JavaScriptu rozpoznané databází Retire.js – až nakonec, ať se spojí se stejným balíčkem npm
	const present = new Set( files );
	const read = ( file ) => readFileSync( join( root, file ), 'utf8' );
	const readJson = ( file ) => {
		try {
			return JSON.parse( read( file ).replace( /^\uFEFF/, '' ) );
		} catch ( error ) {
			problems.push( { file, message: `soubor nejde přečíst (${ error.message }) – jeho závislosti zůstaly neověřené` } );
			return null;
		}
	};
	for ( const file of files ) {
		if ( !existsSync( join( root, file ) ) ) { // smazaný, ale ještě necommitnutý
			continue;
		}
		const base = file.split( '/' ).at( -1 );
		const directory = file.slice( 0, -base.length );
		const inCore = /^wp-(?:includes|admin)\//.test( file );
		if ( base === 'package-lock.json' || base === 'npm-shrinkwrap.json' ) {
			const lock = readJson( file );
			if ( lock && !lock.packages ) {
				problems.push( { file, message: 'zámek má starý formát (lockfileVersion 1) – převeďte ho příkazem npm install --package-lock-only' } );
			}
			const text = lock ? read( file ) : '';
			for ( const { key, ...entry } of lock ? npmLockPackages( lock, !file.startsWith( 'wp-content/' ) || file.includes( '/.site-checks/' ) ) : [] ) {
				inventory.add( { ecosystem: NPM, ...entry, file, line: lineAt( text, Math.max( 0, text.indexOf( `"${ key }"` ) ) ) } );
			}
		} else if ( base === 'composer.lock' || file.endsWith( 'vendor/composer/installed.json' ) ) {
			for ( const entry of composerPackages( readJson( file ) ?? {} ) ) {
				inventory.add( { ecosystem: PACKAGIST, ...entry, file } );
			}
		} else if ( base === 'package.json' && !present.has( directory + 'package-lock.json' ) ) { // zkopírovaná knihovna
			const data = readJson( file );
			if ( data?.name && data.version && !data.private ) {
				if ( isOwn( [ data.homepage, data.repository?.url ?? data.repository ] ) ) {
					inventory.skip( `${ data.name } ${ data.version }`, 'vlastní knihovna' );
				} else {
					inventory.add( { ecosystem: NPM, name: data.name, version: data.version, scope: inCore ? CORE : USED, file } );
				}
			}
		} else if ( WORKFLOW_FILE.test( file ) ) {
			const found = workflowDependencies( read( file ) );
			actions.push( ...found.actions.map( ( entry ) => ( { ...entry, file } ) ) );
			tools.push( ...found.tools.map( ( entry ) => ( { ...entry, file } ) ) );
			for ( const { repository, version, line } of found.releases ) {
				if ( version === null ) {
					inventory.skip( `${ repository } (${ file })`, 'verze stahovaného programu nejde z workflow určit' );
				} else {
					inventory.add( { ecosystem: GO, name: goModule( repository, version ), version, file, line } );
				}
			}
		} else if ( /\.(?:m?js|html)$/.test( base ) ) {
			const text = read( file );
			for ( const [ reference ] of text.matchAll( CDN_REFERENCE ) ) {
				for ( const match of CDN_PACKAGES.flatMap( ( pattern ) => [ ...reference.matchAll( pattern ) ] ) ) {
					inventory.add( { ecosystem: NPM, name: match[ 1 ].toLowerCase(), version: match[ 2 ], scope: inCore ? CORE : USED, file } );
				}
			}
			for ( const { library, version } of base.endsWith( 'js' ) ? detectLibraries( base, text, libraries ) : [] ) {
				scripts.push( { ecosystem: library.npm ? NPM : JAVASCRIPT, name: library.npm ?? library.name, version, scope: inCore ? CORE : USED, file, vulnerabilities: library.vulnerabilities } );
			}
		} else {
			const extension = /^wp-content\/(?:(?:mu-)?plugins\/(?:([^/]+)\/)?([^/]+)\.php|themes\/([^/]+)\/style\.css)$/.exec( file );
			const header = extension ? wordpressHeader( read( file ) ) : null;
			if ( header ) {
				const theme = extension[ 3 ];
				const slug = theme ?? extension[ 1 ] ?? PLUGIN_SLUGS[ extension[ 2 ] ] ?? extension[ 2 ];
				const foreignSource = header.updateUri && !/^(?:https?:\/\/)?(?:[\w-]+\.)*(?:wordpress\.org|w\.org)(?:\/|$)/i.test( header.updateUri );
				if ( isOwn( header.addresses ) ) {
					inventory.skip( `${ header.name } ${ header.version }`, theme ? 'vlastní šablona' : 'vlastní plugin' );
				} else if ( foreignSource || !header.version ) {
					inventory.skip( `${ header.name } ${ header.version }`, foreignSource ? 'není z wordpress.org (hlavička Update URI)' : 'v hlavičce chybí verze' );
				} else {
					inventory.add( { ecosystem: theme ? WP_THEME : WP_PLUGIN, name: slug, version: header.version, file } );
				}
			}
		}
	}
	if ( present.has( 'wp-includes/version.php' ) ) {
		const version = /^\$wp_version\s*=\s*'([^']+)'/m.exec( read( 'wp-includes/version.php' ) )?.[ 1 ];
		if ( version ) {
			inventory.add( { ecosystem: WP_CORE, name: 'WordPress', version, file: 'wp-includes/version.php' } );
		} else {
			problems.push( { file: 'wp-includes/version.php', message: 'verzi WordPressu nejde zjistit' } );
		}
		for ( const library of CORE_LIBRARIES.filter( ( item ) => present.has( item.file ) ) ) {
			const match = library.version?.exec( read( library.file ) );
			if ( match ) {
				inventory.add( { ecosystem: library.ecosystem, name: library.name, version: match.slice( 1 ).join( '.' ), scope: CORE, file: library.file } );
			} else {
				inventory.skip( library.name, 'přibaleno v jádře WordPressu, verzi z jeho souborů nejde zjistit' );
			}
		}
		const registered = present.has( SCRIPT_LOADER ) ? coreScripts( read( SCRIPT_LOADER ) ) : [];
		registered.forEach( ( entry ) => inventory.add( { ecosystem: NPM, ...entry, scope: CORE, file: SCRIPT_LOADER } ) );
		if ( !registered.length ) {
			problems.push( { file: SCRIPT_LOADER, message: 'verze skriptů jádra nejde přečíst (WordPress změnil jejich zápis) – upravte coreScripts()' } );
		}
	}
	scripts.forEach( ( entry ) => inventory.add( entry ) );
	return { inventory, problems, actions, tools };
}

/* ---------- databáze zranitelností ---------- */

const severityOf = ( value ) => {
	const text = String( value ?? '' ).toLowerCase();
	const name = SEVERITY_ALIASES[ text ] ?? text;
	return SEVERITIES.includes( name ) ? name : null;
};

export function fromOsv( record, component ) // záznam OSV → nález { ids, severity, malware, fixed, summary, url }, null = komponenty se netýká
{
	if ( record.withdrawn ) {
		return null;
	}
	const affected = ( record.affected ?? [] ).filter( ( item ) => item.package?.ecosystem === component.ecosystem && item.package.name.toLowerCase() === component.name.toLowerCase() );
	const range = affected.map( ( item ) => affectedRange( component.version, item ) ).find( Boolean );
	if ( !range && component.ecosystem === ACTIONS ) { // u ostatních verzi porovnal už server
		return null;
	}
	const ids = [ record.id, ...( record.aliases ?? [] ) ];
	return {
		ids,
		severity: severityOf( record.database_specific?.severity ),
		malware: ids.some( ( id ) => id.startsWith( 'MAL-' ) ),
		fixed: range?.fixed ?? null,
		summary: record.summary ?? '',
		url: `https://osv.dev/vulnerability/${ record.id }`,
	};
}

export function fromRetire( vulnerability, version ) // záznam Retire.js, null = verze se netýká
{
	if ( ( vulnerability.below && compareVersions( version, vulnerability.below ) >= 0 ) || ( vulnerability.atOrAbove && compareVersions( version, vulnerability.atOrAbove ) < 0 ) || ( vulnerability.excludes ?? [] ).includes( version ) ) {
		return null;
	}
	const identifiers = vulnerability.identifiers ?? {};
	const ids = [ ...( identifiers.CVE ?? [] ), identifiers.githubID ].flat().filter( Boolean );
	return {
		ids: ids.length ? ids : [ `RETIRE-${ identifiers.issue ?? identifiers.bug ?? identifiers.PR ?? vulnerability.below ?? 'bez-cisla' }` ],
		severity: severityOf( vulnerability.severity ),
		malware: false,
		fixed: vulnerability.below ?? null,
		summary: identifiers.summary ?? '',
		url: vulnerability.info?.[ 0 ] ?? 'https://retirejs.github.io/retire.js/',
	};
}

export function fromWpVulnerability( vulnerability, version ) // záznam WPVulnerability; u jádra operator chybí (seznam je už pro verzi)
{
	const { min_version: min, min_operator: minOperator, max_version: max, max_operator: maxOperator } = vulnerability.operator ?? {};
	const test = { lt: ( x ) => x < 0, le: ( x ) => x <= 0, gt: ( x ) => x > 0, ge: ( x ) => x >= 0, eq: ( x ) => x === 0 };
	if ( ( min && !( test[ minOperator ] ?? test.ge )( compareVersions( version, min ) ) ) || ( max && !( test[ maxOperator ] ?? test.le )( compareVersions( version, max ) ) ) ) {
		return null;
	}
	const sources = Array.isArray( vulnerability.source ) ? vulnerability.source : [];
	const impact = vulnerability.impact ?? {};
	const main = sources.find( ( source ) => /^CVE-/.test( source.id ) ) ?? sources[ 0 ];
	return {
		ids: [ ...new Set( [ main?.id, ...sources.map( ( source ) => source.id ), vulnerability.uuid ].filter( Boolean ) ) ],
		severity: severityOf( impact.cvss4?.severity ?? impact.cvss3?.severity ?? impact.cvss?.severity ),
		malware: false,
		fixed: maxOperator === 'lt' ? max : null,
		summary: String( main?.description ?? vulnerability.name ?? '' ).replace( /^\[en\]\s*/, '' ),
		url: main?.link ?? WP_VULNERABILITY,
	};
}

export function mergeFindings( findings ) // stejná zranitelnost z více databází (společné CVE nebo GHSA) jen jednou
{
	const merged = [];
	for ( const finding of findings.filter( Boolean ) ) {
		const same = merged.find( ( item ) => item.ids.some( ( id ) => finding.ids.includes( id ) ) );
		if ( same ) {
			same.ids = [ ...new Set( [ ...same.ids, ...finding.ids ] ) ];
			same.severity ??= finding.severity;
			same.fixed ??= finding.fixed;
			same.malware ||= finding.malware;
		} else {
			merged.push( { ...finding } );
		}
	}
	const rank = ( finding ) => finding.malware ? SEVERITIES.length : SEVERITIES.indexOf( finding.severity ?? DEFAULT_FAIL_LEVEL );
	return merged.sort( ( a, b ) => rank( b ) - rank( a ) );
}

export function levelOf( finding, scope, failLevel = DEFAULT_FAIL_LEVEL )
{
	if ( finding.malware ) {
		return ERROR;
	}
	return scope === USED && SEVERITIES.indexOf( finding.severity ?? DEFAULT_FAIL_LEVEL ) >= SEVERITIES.indexOf( failLevel ) ? ERROR : WARNING;
}

/* ---------- výjimky ---------- */

/**
* Soubor s výjimkami, na každém řádku: číslo zranitelnosti (nebo * pro všechny u balíčku), nepovinně balíček, nepovinně
* „do RRRR-MM-DD“ (včetně, pak se nález zase hlásí) a za # důvod:
*   GHSA-xxxx-xxxx-xxxx  wrangler  do 2027-02-01  # čeká na novou verzi
*   *                    tinymce                  # editor používá jen přihlášený autor
*/
export function parseIgnore( text )
{
	const rules = [];
	const problems = [];
	text.split( /\r?\n/ ).forEach( ( line, index ) => {
		const content = line.replace( /(^|\s)#.*$/, '' ).trim();
		if ( content === '' ) {
			return;
		}
		const match = /^(\S+)(?:\s+(?!do\s)(\S+))?(?:\s+do\s+(\d{4}-\d{2}-\d{2}))?$/.exec( content );
		if ( !match || ( match[ 1 ] === '*' && !match[ 2 ] ) || ( match[ 3 ] && Number.isNaN( Date.parse( match[ 3 ] ) ) ) ) {
			problems.push( { line: index + 1, message: `řádku „${ content }“ nerozumím – má být: číslo zranitelnosti, balíček, do RRRR-MM-DD` } );
			return;
		}
		rules.push( { id: match[ 1 ].toUpperCase(), name: match[ 2 ]?.toLowerCase() ?? null, until: match[ 3 ] ?? null, line: index + 1, used: false } );
	} );
	return { rules, problems };
}

export function isIgnored( finding, component, rules, now ) // označí použité pravidlo; prošlé neplatí
{
	const today = now.toISOString().slice( 0, 10 );
	const matching = rules.filter( ( rule ) => ( rule.id === '*' || finding.ids.some( ( id ) => id.toUpperCase() === rule.id ) ) && ( rule.name === null || rule.name === component.name.toLowerCase() ) );
	matching.forEach( ( rule ) => {
		rule.used = true;
	} );
	return matching.some( ( rule ) => rule.until === null || rule.until >= today );
}

/* ---------- síť a příkazy (v testech se nahrazují) ---------- */

export async function requestJson( url, body = null )
{
	for ( let attempt = 0; ; attempt++ ) {
		try {
			const response = await fetch( url, {
				method: body ? 'POST' : 'GET',
				headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...( body ? { 'content-type': 'application/json' } : {} ) },
				body: body ? JSON.stringify( body ) : undefined,
				signal: AbortSignal.timeout( REQUEST_TIMEOUT ),
			} );
			if ( !response.ok ) {
				throw Object.assign( new Error( `HTTP ${ response.status }` ), { final: response.status < 500 && response.status !== 429 } );
			}
			return await response.json();
		} catch ( error ) {
			if ( error.final || attempt >= RETRY_DELAYS.length ) {
				throw new Error( `${ new URL( url ).host }: ${ error.cause?.code ?? error.message }` );
			}
			await new Promise( ( done ) => setTimeout( done, RETRY_DELAYS[ attempt ] ) );
		}
	}
}

export function parseTags( text ) // výstup git ls-remote --tags → Map značka → commit (u podepsaných značek řádek s ^{})
{
	const tags = new Map();
	for ( const match of text.matchAll( /^([0-9a-f]{40})\s+refs\/tags\/(\S+?)(\^\{\})?$/gm ) ) {
		if ( match[ 3 ] || !tags.has( match[ 2 ] ) ) {
			tags.set( match[ 2 ], match[ 1 ] );
		}
	}
	return tags;
}

async function remoteTags( repository )
{
	const { stdout } = await execute( 'git', [ 'ls-remote', '--tags', `https://github.com/${ repository }` ], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: REQUEST_TIMEOUT, maxBuffer: 64 * 1024 * 1024 } );
	return parseTags( stdout );
}

async function npxTree( tool ) // co by npx s tímto nástrojem dnes nainstaloval: package-lock.json bez instalace a bez spouštění skriptů
{
	const directory = mkdtempSync( join( tmpdir(), 'dependency-check-' ) );
	try {
		writeFileSync( join( directory, 'package.json' ), '{"private":true}' );
		const windows = process.platform === 'win32'; // npm je tam dávkový soubor; název i verze prošly výrazem NPX_TOOL
		const parameters = [ 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `${ tool.name }@${ tool.version }` ];
		await execute( windows ? `npm.cmd ${ parameters.join( ' ' ) }` : 'npm', windows ? [] : parameters, { cwd: directory, shell: windows, timeout: 180000 } );
		return JSON.parse( readFileSync( join( directory, 'package-lock.json' ), 'utf8' ) );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}

async function gitFiles( root )
{
	const { stdout } = await execute( 'git', [ '-C', root, 'ls-files', '-z' ], { maxBuffer: 256 * 1024 * 1024 } );
	return stdout.split( '\0' ).filter( Boolean );
}

async function remoteOwner( root ) // vlastník repozitáře na GitHubu podle remote origin (na GitHubu ho dává GITHUB_REPOSITORY_OWNER)
{
	try {
		const { stdout } = await execute( 'git', [ '-C', root, 'remote', 'get-url', 'origin' ] );
		return /github\.com[:/]([\w.-]+)\//i.exec( stdout )?.[ 1 ] ?? '';
	} catch {
		return '';
	}
}

const NETWORK = Object.freeze( { requestJson, remoteTags, npxTree, gitFiles, remoteOwner } );

async function eachParallel( items, callback )
{
	const queue = [ ...items ];
	await Promise.all( Array.from( { length: PARALLEL_REQUESTS }, async () => {
		while ( queue.length ) {
			await callback( queue.shift() );
		}
	} ) );
}

async function osvIds( components, network ) // [ [ id, … ], … ] ve stejném pořadí; akce GitHubu bez verze (OSV u nich verze porovnat neumí)
{
	const ids = components.map( () => new Set() );
	let queries = components.map( ( component, index ) => ( { index, query: { package: { ecosystem: component.ecosystem, name: component.name }, ...( component.ecosystem === ACTIONS ? {} : { version: component.version } ) } } ) );
	while ( queries.length ) {
		const batch = queries.slice( 0, OSV_BATCH );
		const { results } = await network.requestJson( OSV + 'querybatch', { queries: batch.map( ( item ) => item.query ) } );
		if ( !Array.isArray( results ) || results.length !== batch.length ) {
			throw new Error( 'api.osv.dev: neočekávaná odpověď' );
		}
		queries = queries.slice( OSV_BATCH );
		results.forEach( ( result, position ) => {
			const { index, query } = batch[ position ];
			( result.vulns ?? [] ).forEach( ( item ) => ids[ index ].add( item.id ) );
			if ( result.next_page_token ) {
				queries.push( { index, query: { ...query, page_token: result.next_page_token } } );
			}
		} );
	}
	return ids.map( ( set ) => [ ...set ] );
}

/* ---------- hlášení ---------- */

const escapeData = ( text ) => String( text ).replace( /%/g, '%25' ).replace( /\r/g, '%0D' ).replace( /\n/g, '%0A' );
const escapeProperty = ( text ) => escapeData( text ).replace( /:/g, '%3A' ).replace( /,/g, '%2C' );
const escapeCell = ( text ) => String( text ).replace( /[\\|<>[\]*_`]/g, '\\$&' ).replace( /\r?\n/g, ' ' );
const shorten = ( text, length ) => text.length > length ? text.slice( 0, length - 1 ).trimEnd() + '…' : text;
const severityText = ( finding ) => finding.malware ? 'škodlivý kód' : SEVERITY_LABELS[ finding.severity ] ?? 'závažnost neuvedená';
const fixText = ( finding ) => finding.fixed ? `opraveno v ${ finding.fixed }` : 'oprava neuvedená';
const placeText = ( source ) => source.file + ( source.via ? ` (přes ${ source.via })` : '' );
const placesText = ( sources ) => placeText( sources[ 0 ] ) + ( sources.length > 1 ? ` (další soubory: ${ sources.length - 1 })` : '' );

function describe( component, findings )
{
	const listed = findings.slice( 0, LISTED_VULNERABILITIES ).map( ( finding ) => `${ finding.ids[ 0 ] } (${ severityText( finding ) }, ${ fixText( finding ) })${ finding.summary ? ' ' + shorten( finding.summary, 120 ) : '' }` );
	const rest = findings.length - listed.length;
	return `${ plural( findings.length, 'známá zranitelnost', 'známé zranitelnosti', 'známých zranitelností' ) } – ${ listed.join( '; ' ) }${ rest ? `; další: ${ rest }` : '' }. Kde: ${ placesText( component.sources ) }${ SCOPE_NOTES[ component.scope ] ? `; ${ SCOPE_NOTES[ component.scope ] }` : '' }`;
}

function printReport( { items, inventory, header, ignored }, { github, output, summaryFile } )
{
	const sorted = [ ...items ].sort( ( a, b ) => LEVEL_ORDER.indexOf( a.level ) - LEVEL_ORDER.indexOf( b.level ) );
	const count = ( level ) => items.filter( ( item ) => item.level === level ).length;
	const counts = `${ plural( count( ERROR ), 'chyba', 'chyby', 'chyb' ) }, ${ plural( count( WARNING ), 'varování', 'varování', 'varování' ) }, ${ plural( count( NOTICE ), 'doporučení', 'doporučení', 'doporučení' ) }${ ignored ? `, přeskočeno podle výjimek: ${ ignored }` : '' }`;
	const groups = new Map();
	for ( const component of inventory.items.values() ) {
		groups.set( component.ecosystem, [ ...( groups.get( component.ecosystem ) ?? [] ), component ] );
	}
	output( 'Zranitelnosti závislostí: ' + header );
	output( '' );
	groups.forEach( ( list, ecosystem ) => output( `Zkontrolováno – ${ ecosystem }: ${ list.length }` ) );
	inventory.unverified.forEach( ( item ) => output( `Neověřeno – ${ item.name }: ${ item.reason }` ) );
	output( '' );
	sorted.forEach( ( item ) => output( `  [${ LEVEL_LABELS[ item.level ] }] ${ item.subject }: ${ item.message }` ) );
	output( '' );
	output( 'Výsledek: ' + counts );
	if ( github ) {
		for ( const item of sorted.filter( ( entry ) => entry.level !== INFO ) ) {
			const place = item.file ? `file=${ escapeProperty( item.file ) },${ item.line ? `line=${ item.line },` : '' }` : '';
			output( `::${ item.level } ${ place }title=${ escapeProperty( item.subject ) }::${ escapeData( item.message ) }` );
		}
	}
	if ( !summaryFile ) {
		return;
	}
	const lines = [ '## Zranitelnosti závislostí', '', header, '', `**${ counts }**`, '' ];
	const vulnerable = sorted.filter( ( item ) => item.findings );
	if ( vulnerable.length ) {
		lines.push( '| | Závislost | Zranitelnosti | Kde |', '|---|---|---|---|' );
		for ( const item of vulnerable ) {
			const list = item.findings.map( ( finding ) => `[${ escapeCell( finding.ids[ 0 ] ) }](${ finding.url.replace( /[()\s|]/g, encodeURIComponent ) }) ${ severityText( finding ) }, ${ escapeCell( fixText( finding ) ) }${ finding.summary ? ' – ' + escapeCell( shorten( finding.summary, 160 ) ) : '' }` );
			lines.push( `| ${ LEVEL_ICONS[ item.level ] } | ${ escapeCell( item.subject ) } | ${ list.join( '<br>' ) } | ${ escapeCell( item.component.sources.map( placeText ).slice( 0, 5 ).join( ', ' ) ) }${ SCOPE_NOTES[ item.component.scope ] ? `<br>${ SCOPE_NOTES[ item.component.scope ] }` : '' } |` );
		}
		lines.push( '' );
	}
	for ( const item of sorted.filter( ( entry ) => !entry.findings ) ) {
		lines.push( `- ${ LEVEL_ICONS[ item.level ] } **${ escapeCell( item.subject ) }:** ${ escapeCell( item.message ) }` );
	}
	groups.forEach( ( list, ecosystem ) => {
		const names = list.map( ( component ) => `${ component.name } ${ component.version }` ).sort();
		lines.push( '', `<details><summary>${ ecosystem }: ${ list.length }</summary>`, '', escapeCell( names.join( ', ' ) ), '', '</details>' );
	} );
	if ( inventory.unverified.length ) {
		lines.push( '', `<details><summary>Neověřeno: ${ inventory.unverified.length }</summary>`, '', ...inventory.unverified.map( ( item ) => `- ${ escapeCell( item.name ) }: ${ escapeCell( item.reason ) }` ), '', '</details>' );
	}
	appendFileSync( summaryFile, lines.join( '\n' ) + '\n' );
}

/* ---------- spuštění ---------- */

export async function run( { argv = process.argv.slice( 2 ), env = process.env, now = new Date(), output = console.log, network = NETWORK } = {} )
{
	const argument = ( name ) => argv.find( ( value ) => value.startsWith( `--${ name }=` ) )?.slice( name.length + 3 );
	const root = resolve( argument( 'root' ) ?? ROOT );
	const github = env.GITHUB_ACTIONS === 'true';
	const items = [];
	const report = ( level, subject, message, place = {} ) => items.push( { level, subject, message, ...place } );

	let failLevel = severityOf( env.DDT_DEPENDENCIES_FAIL_LEVEL );
	if ( env.DDT_DEPENDENCIES_FAIL_LEVEL && !failLevel ) {
		report( WARNING, 'Nastavení', `proměnná DDT_DEPENDENCIES_FAIL_LEVEL má neznámou hodnotu „${ env.DDT_DEPENDENCIES_FAIL_LEVEL }“ – platí ${ DEFAULT_FAIL_LEVEL } (možnosti: ${ SEVERITIES.join( ', ' ) })` );
	}
	failLevel ??= DEFAULT_FAIL_LEVEL;

	const cname = existsSync( join( root, 'CNAME' ) ) ? splitList( readFileSync( join( root, 'CNAME' ), 'utf8' ) ) : [];
	const isOwn = ownMatcher( [ ...cname, ...splitList( env.DDT_DEPENDENCIES_OWN ) ], env.GITHUB_REPOSITORY_OWNER || await network.remoteOwner( root ) );
	let libraries = [];
	try {
		libraries = compileRetire( await network.requestJson( RETIRE_DATABASE ) );
	} catch ( error ) {
		report( WARNING, 'Retire.js', `databáze se nestáhla (${ error.message }) – zkopírované soubory JavaScriptu zůstaly neověřené` );
	}
	const { inventory, problems, actions, tools } = collectFiles( root, await network.gitFiles( root ), { isOwn, libraries } );
	problems.forEach( ( problem ) => report( WARNING, problem.file, problem.message, { file: problem.file } ) );

	// Akce GitHubu: značka (v7) nebo commit → přesná verze
	const unresolved = [];
	await eachParallel( Map.groupBy( actions, ( action ) => action.repository ), async ( [ repository, uses ] ) => {
		let tags = null;
		try {
			tags = await network.remoteTags( repository );
		} catch {
			tags = new Map(); // přesnou verzi (v1.2.3) jde ověřit i bez značek
		}
		for ( const { path, ref, file, line } of uses ) {
			const version = resolveActionVersion( ref, tags );
			for ( const name of new Set( [ repository, repository + path ] ) ) { // zranitelnost může být u celé akce i u její části (akce/cast)
				if ( version ) {
					inventory.add( { ecosystem: ACTIONS, name, version, file, line } );
				} else if ( !unresolved.some( ( item ) => item.name === name && item.ref === ref ) ) {
					unresolved.push( { ecosystem: ACTIONS, name, ref, file, line } );
				}
			}
		}
	} );
	// Nástroje npx: nástroj a celý strom jeho závislostí, jak by ho npm nainstaloval dnes
	const uniqueTools = [ ...new Map( tools.map( ( tool ) => [ `${ tool.name }@${ tool.version }`, tool ] ) ) ];
	for ( const [ via, tool ] of uniqueTools ) {
		inventory.add( { ecosystem: NPM, name: tool.name, version: tool.version, file: tool.file, line: tool.line } );
		if ( argv.includes( '--no-npx-tree' ) ) {
			continue;
		}
		try {
			for ( const { key, ...entry } of npmLockPackages( await network.npxTree( tool ), true ) ) {
				if ( key !== `node_modules/${ tool.name }` ) {
					inventory.add( { ecosystem: NPM, ...entry, file: tool.file, line: tool.line, via } );
				}
			}
		} catch ( error ) {
			report( WARNING, via, `závislosti nástroje se nepovedlo zjistit (npm: ${ shorten( String( error.stderr || error.message ).trim(), 200 ) }) – ověřený je jen nástroj sám`, { file: tool.file, line: tool.line } );
		}
	}

	const ignorePath = argument( 'ignore' ) ?? IGNORE_FILE;
	const ignore = existsSync( join( root, ignorePath ) ) ? parseIgnore( readFileSync( join( root, ignorePath ), 'utf8' ) ) : { rules: [], problems: [] };
	ignore.problems.forEach( ( problem ) => report( WARNING, ignorePath, problem.message, { file: ignorePath, line: problem.line } ) );

	const found = new Map(); // komponenta → nálezy
	const addFindings = ( component, findings ) => found.set( component, [ ...( found.get( component ) ?? [] ), ...findings.filter( Boolean ) ] );

	const packages = inventory.of( NPM, PACKAGIST, GO, ACTIONS );
	try {
		const ids = await osvIds( [ ...packages, ...unresolved ], network );
		const records = new Map();
		await eachParallel( new Set( ids.flat() ), async ( id ) => {
			records.set( id, await network.requestJson( `${ OSV }vulns/${ encodeURIComponent( id ) }` ) );
		} );
		packages.forEach( ( component, index ) => addFindings( component, ids[ index ].map( ( id ) => fromOsv( records.get( id ), component ) ) ) );
		unresolved.forEach( ( action, index ) => {
			const known = ids[ packages.length + index ].filter( ( id ) => !records.get( id ).withdrawn );
			if ( known.length ) {
				report( WARNING, `${ action.name }@${ action.ref }`, `verzi akce nejde určit a akce známé zranitelnosti má (${ known.join( ', ' ) }) – použijte značku s verzí`, { file: action.file, line: action.line } );
			} else {
				inventory.skip( `${ action.name }@${ action.ref }`, 'verzi akce nejde určit; databáze u ní žádnou zranitelnost nemá' );
			}
		} );
	} catch ( error ) { // hlavní zdroj – bez něj kontrola neproběhla, zelený běh by lhal
		report( ERROR, 'OSV.dev', `databáze neodpověděla správně (${ error.message }) – balíčky a akce zůstaly neověřené, spusťte kontrolu znovu` );
	}
	inventory.items.forEach( ( component ) => addFindings( component, component.vulnerabilities.map( ( item ) => fromRetire( item, component.version ) ) ) );

	const [ core ] = inventory.of( WP_CORE );
	let isLatest = false;
	if ( core ) {
		try {
			const versions = await network.requestJson( WP_STABLE_CHECK );
			const latest = Object.keys( versions ).find( ( version ) => versions[ version ] === 'latest' );
			isLatest = versions[ core.version ] === 'latest';
			const place = { file: core.sources[ 0 ].file };
			if ( versions[ core.version ] === 'insecure' ) {
				report( ERROR, `WordPress ${ core.version }`, `wordpress.org tuto verzi označuje za nebezpečnou – aktualizujte na ${ latest }`, place );
			} else if ( versions[ core.version ] === 'outdated' ) {
				report( NOTICE, `WordPress ${ core.version }`, `je novější verze ${ latest }; tahle zatím bezpečnostní opravy má`, place );
			} else if ( !isLatest ) {
				report( NOTICE, `WordPress ${ core.version }`, `wordpress.org tuto verzi nezná (vývojová?), aktuální je ${ latest }`, place );
			}
		} catch ( error ) {
			report( WARNING, `WordPress ${ core.version }`, `stav verze se nepovedlo zjistit (${ error.message })` );
		}
	}
	const paths = { [ WP_CORE ]: 'core', [ WP_PLUGIN ]: 'plugin', [ WP_THEME ]: 'theme' };
	await eachParallel( inventory.of( WP_CORE, WP_PLUGIN, WP_THEME ), async ( component ) => {
		const subject = `${ component.name } ${ component.version }`;
		const place = { file: component.sources[ 0 ].file };
		try {
			const key = component === core ? component.version : component.name;
			const { data, error } = await network.requestJson( `${ WP_VULNERABILITY }${ paths[ component.ecosystem ] }/${ encodeURIComponent( key ) }/` );
			if ( error || !data ) {
				throw new Error( 'www.wpvulnerability.net: neočekávaná odpověď' );
			}
			addFindings( component, ( data.vulnerability ?? [] ).map( ( item ) => fromWpVulnerability( item, component.version ) ) );
			if ( Number( data.closed ) ) {
				const security = /security/i.test( data.closed_reason ?? '' );
				report( security ? ERROR : WARNING, subject, `wordpress.org ${ component.ecosystem === WP_THEME ? 'šablonu' : 'plugin' } stáhl z nabídky${ data.closed_reason ? ` (${ data.closed_reason })` : '' } – opravy už nedostane, nahraďte ho`, place );
			}
		} catch ( error ) {
			report( WARNING, subject, `zranitelnosti se nepovedlo ověřit (${ error.message })`, place );
		}
	} );

	let ignored = 0;
	for ( const [ component, list ] of found ) {
		const all = mergeFindings( list );
		const findings = all.filter( ( finding ) => !isIgnored( finding, component, ignore.rules, now ) );
		ignored += all.length - findings.length;
		if ( findings.length ) {
			const scope = component === core && isLatest ? CORE : component.scope; // u nejnovějšího WordPressu není na co aktualizovat
			const levels = findings.map( ( finding ) => levelOf( finding, scope, failLevel ) );
			const [ place ] = component.sources;
			report( levels.includes( ERROR ) ? ERROR : WARNING, `${ component.name } ${ component.version }`, describe( component, findings ), { file: place.file, line: place.line, findings, component } );
		}
	}
	const today = now.toISOString().slice( 0, 10 );
	for ( const rule of ignore.rules ) {
		const label = `výjimka „${ rule.id }${ rule.name ? ' ' + rule.name : '' }“`;
		if ( !rule.used ) {
			report( NOTICE, ignorePath, `${ label } už není potřeba, řádek smažte`, { file: ignorePath, line: rule.line } );
		} else if ( rule.until && rule.until < today ) {
			report( NOTICE, ignorePath, `${ label } skončila ${ rule.until }, nález se zase hlásí`, { file: ignorePath, line: rule.line } );
		}
	}
	if ( !items.some( ( item ) => item.findings ) && !items.some( ( item ) => item.level === ERROR ) ) {
		report( INFO, 'Závislosti', inventory.items.size ? 'žádná známá zranitelnost' : 'v repozitáři žádné nejsou' );
	}
	const header = `${ now.toISOString().slice( 0, 16 ).replace( 'T', ' ' ) } UTC – ${ plural( inventory.items.size, 'závislost', 'závislosti', 'závislostí' ) }; chyba od závažnosti ${ SEVERITY_LABELS[ failLevel ] }; databáze OSV.dev, Retire.js${ core ? ', WPVulnerability, wordpress.org' : '' }`;
	printReport( { items, inventory, header, ignored }, { github, output, summaryFile: env.GITHUB_STEP_SUMMARY } );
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
