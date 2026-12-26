/**
* [2026-12-26] Testy zpracování výsledků CodeQL (codeql.mjs). Síť ani CodeQL nepotřebují:
*   node --test .site-checks/codeql.test.mjs
*/

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseApproved, run } from './codeql.mjs';

const REPOSITORY = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const CONTROL = '.github/codeql/control/api.js';
const GITHUB = { GITHUB_ACTIONS: 'true', GITHUB_API_URL: 'https://api.example', GITHUB_SERVER_URL: 'https://git.example', GITHUB_REPOSITORY: 'autor/web', GITHUB_REF: 'refs/heads/main', GITHUB_TOKEN: 'token' };

const location = ( file, line ) => ( { physicalLocation: { artifactLocation: { uri: encodeURI( file ) }, region: { startLine: line } } } );
const result = ( ruleId, file, line, ...starts ) => ( { // starts = řádky, na kterých začínají cesty k nálezu
	ruleId,
	locations: [ location( file, line ) ],
	codeFlows: starts.map( ( start ) => ( { threadFlows: [ { locations: [ { location: location( file, start ) }, { location: location( file, line ) } ] } ] } ) ),
} );

/** Dočasný repozitář se soubory a výsledkem analýzy; process( … ) na něm spustí skript */
const prepare = ( t, results, files = {} ) => {
	const root = mkdtempSync( join( tmpdir(), 'codeql-' ) );
	t.after( () => rmSync( root, { recursive: true, force: true } ) );
	const all = {
		[ CONTROL ]: 'chyba(); // CodeQL: cloudflare/sql-injection\nchyba(); // CodeQL: js/xss\n',
		'functions/api/[[route]].js': 'const a = 1;\nawait fetchImpl( target, { headers } );\nvypis( JSON.parse( element.textContent ) );\nvypis( location.hash );\n',
		'vysledky/api.sarif': JSON.stringify( { version: '2.1.0', runs: [ { tool: { driver: { name: 'CodeQL' } }, results } ] } ),
		...files,
	};
	for ( const [ name, content ] of Object.entries( all ) ) {
		mkdirSync( dirname( join( root, name ) ), { recursive: true } );
		writeFileSync( join( root, name ), content );
	}
	const process = async ( command = 'results', { prefix = 'cloudflare/', env = {}, ...options } = {} ) => {
		const lines = [];
		const code = await run( { argv: [ command, join( root, 'vysledky' ), prefix, `--root=${ root }` ], env, output: ( line ) => lines.push( line ), ...options } );
		return { code, text: lines.join( '\n' ), left: JSON.parse( readFileSync( join( root, 'vysledky/api.sarif' ), 'utf8' ) ).runs[ 0 ].results };
	};
	return { root, process };
};
const FOUND_CONTROL = result( 'cloudflare/sql-injection', CONTROL, 1 );

test( 'schválené nálezy: čtyři části, komentáře, chybný řádek', () => {
	const { approvals, wrong } = parseApproved( '# poznámka\n\njs/xss | soubor.js | a || b | je to tak\r\njs/xss | soubor.js | bez důvodu\njs/xss | soubor.js |  | prázdný text\n' );
	assert.deepEqual( approvals, [ { rule: 'js/xss', file: 'soubor.js', text: 'a || b', reason: 'je to tak', line: 3 } ] );
	assert.deepEqual( wrong, [ 4, 5 ] );
} );

test( 'úmyslné chyby se z výsledků odeberou, skutečné zůstanou', async ( t ) => {
	const { process } = prepare( t, [ FOUND_CONTROL, result( 'cloudflare/request-forgery', 'functions/api/[[route]].js', 2 ) ] );
	const { code, text, left } = await process();
	assert.equal( code, 0, text );
	assert.deepEqual( left.map( ( { ruleId } ) => ruleId ), [ 'cloudflare/request-forgery' ] );
	assert.match( text, /Úmyslné chyby: 1 z 1\. Schválené nálezy: 0\. Ostatní nálezy: 1\./ );
	assert.match( text, /cloudflare\/request-forgery \| functions\/api\/\[\[route\]\]\.js \| await fetchImpl\( target, \{ headers \} \); {3}\(řádek 2\)/, 'na počítači vypíše i nález' );
} );

test( 'nenalezená úmyslná chyba, jiné pravidlo na jejím řádku ani chybějící kontrolní soubor neprojdou', async ( t ) => {
	for ( const results of [ [], [ result( 'cloudflare/sql-injection', CONTROL, 2 ) ], [ result( 'cloudflare/reflected-xss', CONTROL, 1 ) ] ] ) {
		const { code, text } = await prepare( t, results ).process();
		assert.equal( code, 1 );
		assert.match( text, /nenašla úmyslnou chybu cloudflare\/sql-injection \.github\/codeql\/control\/api\.js:1/ );
		assert.doesNotMatch( text, /js\/xss/, 'chyby pro jinou část kontroly se tu nehledají' );
	}
	const { code, text } = await prepare( t, [ FOUND_CONTROL ] ).process( 'results', { prefix: 'actions/' } );
	assert.equal( code, 1 );
	assert.match( text, /Pro pravidla actions\/ chybí úmyslné chyby/ );
} );

test( 'schválení podle pravidla, souboru a textu na řádku, i když export vynechal mezery', async ( t ) => {
	const found = [ FOUND_CONTROL, result( 'cloudflare/request-forgery', 'functions/api/[[route]].js', 2 ) ];
	const approved = ( line ) => ( { '.github/codeql/approved.txt': line + '\n' } );
	for ( const line of [
		'cloudflare/request-forgery | functions/api/[[route]].js | fetchImpl(target | ověřená adresa',
		'cloudflare/request-forgery | functions/*.js | await fetchImpl( target | ověřená adresa',
	] ) {
		const { code, text, left } = await prepare( t, found, approved( line ) ).process();
		assert.equal( code, 0, text );
		assert.deepEqual( left, [], line );
		assert.match( text, /Schválené nálezy: 1/ );
	}
	for ( const line of [
		'cloudflare/reflected-xss | functions/api/[[route]].js | fetchImpl( target | jiné pravidlo',
		'cloudflare/request-forgery | functions/api/index.js | fetchImpl( target | jiný soubor',
		'cloudflare/request-forgery | functions/*.mjs | fetchImpl( target | jiná přípona',
		'cloudflare/request-forgery | functions/api/[[route]].js | fetchImpl( adresa | jiný text',
	] ) {
		const { code, text, left } = await prepare( t, found, approved( line ) ).process();
		assert.equal( code, 0, 'nepoužité schválení není chyba' );
		assert.equal( left.length, 1, line );
		assert.match( text, /approved\.txt, řádek 1: schválení \S+ už ničemu neodpovídá/ );
	}
	const { code, text } = await prepare( t, found, approved( 'cloudflare/request-forgery functions' ) ).process();
	assert.equal( code, 1 );
	assert.match( text, /approved\.txt, řádek 1: má mít čtyři části/ );
} );

test( 'schválení podle začátku cesty platí, jen když tam začínají všechny cesty', async ( t ) => {
	const approved = { '.github/codeql/approved.txt': 'cloudflare/reflected-xss | functions/* | od: JSON.parse( | vlastní nastavení stránky\n' };
	const file = 'functions/api/[[route]].js';
	for ( const [ starts, count ] of [ [ [ 3 ], 0 ], [ [ 3, 3 ], 0 ], [ [ 3, 4 ], 1 ], [ [ 4 ], 1 ], [ [], 1 ] ] ) {
		const { left } = await prepare( t, [ FOUND_CONTROL, result( 'cloudflare/reflected-xss', file, 2, ...starts ) ], approved ).process();
		assert.equal( left.length, count, `cesty začínají na řádcích ${ starts }` );
	}
} );

test( 'veřejný výpis běhu na GitHubu: jen počty, nález ani jeho místo ne', async ( t ) => {
	const { root, process } = prepare( t, [ FOUND_CONTROL, result( 'cloudflare/request-forgery', 'functions/api/[[route]].js', 2 ) ] );
	const summary = join( root, 'souhrn.md' );
	const { code, text } = await process( 'results', { env: { ...GITHUB, GITHUB_STEP_SUMMARY: summary } } );
	assert.equal( code, 0 );
	for ( const output of [ text, readFileSync( summary, 'utf8' ) ] ) {
		assert.match( output, /Ostatní nálezy: 1\./ );
		assert.doesNotMatch( output, /route|fetchImpl|request-forgery/ );
	}
} );

test( 'otevřené nálezy na GitHubu ukončí běh chybou, všechny stránky seznamu a jen pravidla této části', async ( t ) => {
	const alerts = [ ...Array.from( { length: 100 }, () => ( { rule: { id: 'js/xss' } } ) ), { rule: { id: 'cloudflare/sql-injection' } }, { rule: { id: 'cloudflare/request-forgery' } } ];
	const requests = [];
	const request = async ( url, token ) => {
		requests.push( [ url, token ] );
		const page = Number( new URL( url ).searchParams.get( 'page' ) );
		return alerts.slice( ( page - 1 ) * 100, page * 100 );
	};
	const { process } = prepare( t, [ result( 'cloudflare/sql-injection', 'functions/api/[[route]].js', 2 ) ] );
	const { code, text } = await process( 'alerts', { env: GITHUB, request } );
	assert.equal( code, 1 );
	assert.equal( requests.length, 2 );
	assert.equal( requests[ 0 ][ 0 ], 'https://api.example/repos/autor/web/code-scanning/alerts?tool_name=CodeQL&state=open&ref=refs%2Fheads%2Fmain&per_page=100&page=1' );
	assert.equal( requests[ 0 ][ 1 ], 'token' );
	assert.match( text, /^::error title=CodeQL::CodeQL má 2 otevřené nálezy\. .*https:\/\/git\.example\/autor\/web\/security\/code-scanning/ );
	assert.doesNotMatch( text, /sql-injection|request-forgery/ );
	assert.equal( ( await process( 'alerts', { env: GITHUB, request, prefix: 'actions/', wait: async () => {} } ) ).code, 0 );
} );

test( 'odeslaný nález se na GitHubu nemusí objevit hned; bez nálezů se nečeká', async ( t ) => {
	const waits = [];
	const wait = async ( time ) => waits.push( time );
	const found = [ result( 'cloudflare/sql-injection', 'functions/api/[[route]].js', 2 ) ];
	let calls = 0;
	const late = async () => ++calls < 3 ? [] : [ { rule: { id: 'cloudflare/sql-injection' } } ];
	assert.equal( ( await prepare( t, found ).process( 'alerts', { env: GITHUB, request: late, wait } ) ).code, 1 );
	assert.equal( waits.length, 2 );

	const closed = await prepare( t, found ).process( 'alerts', { env: GITHUB, request: async () => [], wait } );
	assert.equal( closed.code, 0 );
	assert.match( closed.text, /zavřené jako vyřešené/ );

	waits.length = 0;
	const none = await prepare( t, [] ).process( 'alerts', { env: GITHUB, request: async () => [], wait } );
	assert.equal( none.code, 0 );
	assert.match( none.text, /Bez otevřených nálezů/ );
	assert.equal( waits.length, 0 );

	await assert.rejects( prepare( t, [] ).process( 'alerts', { env: GITHUB, request: async () => { throw new Error( 'GitHub vrátil HTTP 403' ); } } ), /403/ );
} );

test( 'bez výsledků analýzy nebo s neznámým příkazem chyba', async ( t ) => {
	const { root, process } = prepare( t, [ FOUND_CONTROL ] );
	assert.equal( ( await process( 'neco' ) ).code, 1 );
	rmSync( join( root, 'vysledky/api.sarif' ) );
	const lines = [];
	assert.equal( await run( { argv: [ 'results', join( root, 'vysledky' ), 'js/' ], env: {}, output: ( line ) => lines.push( line ) } ), 1 );
	assert.match( lines.join(), /Chybí výsledky analýzy/ );
} );

test( 'v repozitáři: každé vlastní pravidlo má úmyslnou chybu, schválené nálezy mají správný tvar', () => {
	const read = ( file ) => readFileSync( join( REPOSITORY, file ), 'utf8' );
	const marked = [ '.github/codeql/control', '.github/reusable_workflows/control' ].flatMap( ( directory ) => readdirSync( join( REPOSITORY, directory ) ).flatMap( ( name ) => [ ...read( `${ directory }/${ name }` ).matchAll( /(?:\/\/|#) CodeQL: (\S+)$/gm ) ].map( ( match ) => match[ 1 ] ) ) );
	const own = readdirSync( join( REPOSITORY, '.github/codeql/queries' ) ).filter( ( name ) => name.endsWith( '.ql' ) ).map( ( name ) => / \* @id (\S+)/.exec( read( `.github/codeql/queries/${ name }` ) )[ 1 ] );
	assert.ok( own.length > 0 );
	assert.deepEqual( own.filter( ( rule ) => !marked.includes( rule ) ), [] );
	for ( const prefix of [ 'js/', 'cloudflare/', 'actions/' ] ) {
		assert.ok( marked.some( ( rule ) => rule.startsWith( prefix ) ), prefix );
	}
	const { approvals, wrong } = parseApproved( read( '.github/codeql/approved.txt' ) );
	assert.deepEqual( wrong, [] );
	assert.ok( approvals.length > 0 );
} );
