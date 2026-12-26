/**
* [2026-12-26] Zpracování výsledků CodeQL. Dvakrát ho spouští workflow .github/workflows/codeql.yml:
* - results: ověří, že analýza našla všechny úmyslné chyby (CONTROL). Pak je ze souborů SARIF odebere, stejně jako nálezy
*   schválené v .github/codeql/approved.txt, takže se na GitHub pošlou jen skutečné nálezy.
* - alerts: po odeslání se GitHubu zeptá na otevřené nálezy a když nějaký je, skončí chybou. Nález, který někdo na GitHubu
*   zavřel (Security → Code scanning → Dismiss alert), otevřený není.
*
* Výpis běhu je u veřejného repozitáře vidět všem, nálezy jen tomu, kdo do něj může zapisovat. Na GitHubu proto skript vypíše
* jen počty, na počítači i nálezy.
*
* Ručně (Node.js 22+, bez balíčků z npm), poslední parametr je začátek názvu pravidel: js/, cloudflare/ nebo actions/:
*   node .site-checks/codeql.mjs results <složka nebo soubor .sarif> cloudflare/
*   --root=C:/cesta                                                 jiný repozitář
* Testy (síť nepotřebují): node --test .site-checks/codeql.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const APPROVED_FILE = '.github/codeql/approved.txt';
const CONTROL = [ '.github/codeql/control/', '.github/reusable_workflows/control/' ]; // soubory s úmyslnými chybami
const EXPECTED = /(?:\/\/|#) CodeQL: (\S+)$/; // poznámka na konci řádku s úmyslnou chybou
const FROM = 'od: '; // schválení podle řádku, kde začíná cesta dat, ne podle řádku s nálezem
const PER_PAGE = 100;
const REQUEST_TIMEOUT = 30000;
const RETRY_DELAY = 10000; // ms před dalším dotazem na GitHub
const ATTEMPTS = 3;

const plural = ( count, one, few, many ) => `${ count } ${ count === 1 ? one : count > 1 && count < 5 ? few : many }`;
const withoutSpaces = ( text ) => text.replace( /\s+/g, '' ); // export z modulů šablony mezery vynechává
const escapeData = ( text ) => String( text ).replace( /%/g, '%25' ).replace( /\r/g, '%0D' ).replace( /\n/g, '%0A' );
const isFile = ( pattern, file ) => { // * v cestě = cokoli
	const [ start, end ] = pattern.split( '*' );
	return end === undefined ? file === pattern : file.length >= pattern.length - 1 && file.startsWith( start ) && file.endsWith( end );
};
const placeOf = ( location ) => ( { file: decodeURIComponent( location.physicalLocation.artifactLocation.uri ), line: location.physicalLocation.region?.startLine ?? 1 } );

export function parseApproved( text ) // approved.txt → { approvals: [ { rule, file, text, reason, line } ], wrong: [ řádek ] }
{
	const approvals = [];
	const wrong = [];
	text.split( /\r?\n/ ).forEach( ( content, index ) => {
		if ( !content.trim() || content.startsWith( '#' ) ) {
			return;
		}
		const parts = content.split( ' | ' ).map( ( part ) => part.trim() );
		if ( parts.length === 4 && parts.every( Boolean ) ) {
			approvals.push( { rule: parts[ 0 ], file: parts[ 1 ], text: parts[ 2 ], reason: parts[ 3 ], line: index + 1 } );
		} else {
			wrong.push( index + 1 );
		}
	} );
	return { approvals, wrong };
}

export function isApprovedBy( { rule, file, text }, result, lineOf ) // lineOf( { file, line } ) → text řádku
{
	const place = placeOf( result.locations[ 0 ] );
	if ( result.ruleId !== rule || !isFile( file, place.file ) ) {
		return false;
	}
	if ( !text.startsWith( FROM ) ) {
		return withoutSpaces( lineOf( place ) ).includes( withoutSpaces( text ) );
	}
	const flows = ( result.codeFlows ?? [] ).flatMap( ( flow ) => flow.threadFlows ); // k jednomu místu může vést cest víc, schválené musí být všechny
	return flows.length > 0 && flows.every( ( flow ) => withoutSpaces( lineOf( placeOf( flow.locations[ 0 ].location ) ) ).includes( withoutSpaces( text.slice( FROM.length ) ) ) );
}

async function openAlerts( { env, prefix, request } ) // otevřené nálezy části kontroly podle GitHubu
{
	const alerts = [];
	for ( let page = 1; ; page++ ) {
		const parameters = new URLSearchParams( { tool_name: 'CodeQL', state: 'open', ref: env.GITHUB_REF, per_page: PER_PAGE, page } );
		const list = await request( `${ env.GITHUB_API_URL }/repos/${ env.GITHUB_REPOSITORY }/code-scanning/alerts?${ parameters }`, env.GITHUB_TOKEN );
		alerts.push( ...list );
		if ( list.length < PER_PAGE ) {
			return alerts.filter( ( alert ) => alert.rule.id.startsWith( prefix ) );
		}
	}
}

async function requestJson( url, token )
{
	const response = await fetch( url, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${ token }`, 'x-github-api-version': '2022-11-28' }, signal: AbortSignal.timeout( REQUEST_TIMEOUT ) } );
	if ( !response.ok ) {
		throw new Error( `GitHub vrátil HTTP ${ response.status }: ${ ( await response.text() ).slice( 0, 300 ) }` );
	}
	return response.json();
}

const pause = ( time ) => new Promise( ( done ) => setTimeout( done, time ) );

export async function run( { argv = process.argv.slice( 2 ), env = process.env, output = console.log, request = requestJson, wait = pause } = {} )
{
	const root = resolve( argv.find( ( value ) => value.startsWith( '--root=' ) )?.slice( 7 ) ?? ROOT );
	const [ command, target, prefix ] = argv.filter( ( value ) => !value.startsWith( '--' ) );
	const github = env.GITHUB_ACTIONS === 'true';
	const summary = [];
	const say = ( text ) => {
		output( text );
		summary.push( `- ${ text }` );
	};
	const report = ( level, text ) => {
		output( github ? `::${ level } title=CodeQL::${ escapeData( text ) }` : text );
		summary.push( `- ${ { error: '❌', notice: '💡' }[ level ] } ${ text }` );
	};
	const finish = ( code ) => {
		if ( env.GITHUB_STEP_SUMMARY ) {
			appendFileSync( env.GITHUB_STEP_SUMMARY, summary.join( '\n' ) + '\n' );
		}
		return code;
	};

	const files = !target || !existsSync( target ) ? [] : statSync( target ).isDirectory() ? readdirSync( target ).filter( ( name ) => name.endsWith( '.sarif' ) ).map( ( name ) => join( target, name ) ) : [ target ];
	if ( ![ 'results', 'alerts' ].includes( command ) || !prefix || !files.length ) {
		report( 'error', `Chybí výsledky analýzy, nebo parametr: codeql.mjs results|alerts <složka se soubory .sarif> <začátek názvu pravidel>` );
		return finish( 1 );
	}
	const reports = files.map( ( file ) => ( { file, sarif: JSON.parse( readFileSync( file, 'utf8' ) ) } ) );
	const results = () => reports.flatMap( ( { sarif } ) => sarif.runs.flatMap( ( part ) => part.results ?? [] ) );

	if ( command === 'alerts' ) {
		let alerts = await openAlerts( { env, prefix, request } );
		for ( let attempt = 1; !alerts.length && results().length && attempt < ATTEMPTS; attempt++ ) { // právě odeslané nálezy se nemusí objevit hned
			await wait( RETRY_DELAY );
			alerts = await openAlerts( { env, prefix, request } );
		}
		if ( !alerts.length ) {
			say( results().length ? 'Všechny nálezy jsou na GitHubu zavřené jako vyřešené.' : 'Bez otevřených nálezů.' );
			return finish( 0 );
		}
		report( 'error', `CodeQL má ${ plural( alerts.length, 'otevřený nález', 'otevřené nálezy', 'otevřených nálezů' ) }. Kde a proč, ukáže ${ env.GITHUB_SERVER_URL }/${ env.GITHUB_REPOSITORY }/security/code-scanning (po přihlášení)` );
		return finish( 1 );
	}

	const sources = new Map();
	const linesOf = ( file ) => {
		if ( !sources.has( file ) ) {
			sources.set( file, existsSync( join( root, file ) ) ? readFileSync( join( root, file ), 'utf8' ).split( '\n' ) : [] );
		}
		return sources.get( file );
	};
	const lineOf = ( { file, line } ) => linesOf( file )[ line - 1 ] ?? '';
	const isControl = ( result ) => CONTROL.some( ( directory ) => placeOf( result.locations[ 0 ] ).file.startsWith( directory ) );

	const expected = CONTROL.filter( ( directory ) => existsSync( join( root, directory ) ) ).flatMap( ( directory ) => readdirSync( join( root, directory ) ).flatMap( ( name ) => linesOf( directory + name ).flatMap( ( text, index ) => {
		const rule = EXPECTED.exec( text.trimEnd() )?.[ 1 ];
		return rule?.startsWith( prefix ) ? [ `${ rule } ${ directory }${ name }:${ index + 1 }` ] : [];
	} ) ) );
	const found = new Set( results().map( ( result ) => ( { rule: result.ruleId, ...placeOf( result.locations[ 0 ] ) } ) ).map( ( { rule, file, line } ) => `${ rule } ${ file }:${ line }` ) );
	const missing = expected.filter( ( error ) => !found.has( error ) );
	const { approvals, wrong } = parseApproved( linesOf( APPROVED_FILE ).join( '\n' ) );
	const used = new Set();
	let approved = 0;

	for ( const { file, sarif } of reports ) {
		for ( const part of sarif.runs ) {
			part.results = ( part.results ?? [] ).filter( ( result ) => {
				if ( isControl( result ) ) {
					return false;
				}
				const approval = approvals.find( ( item ) => isApprovedBy( item, result, lineOf ) );
				if ( approval ) {
					approved++;
					used.add( approval );
				}
				return !approval;
			} );
		}
		writeFileSync( file, JSON.stringify( sarif ) );
	}

	say( `Úmyslné chyby: ${ expected.length - missing.length } z ${ expected.length }. Schválené nálezy: ${ approved }. Ostatní nálezy: ${ results().length }.` );
	if ( !github ) {
		results().forEach( ( result ) => output( `  ${ result.ruleId } | ${ placeOf( result.locations[ 0 ] ).file } | ${ lineOf( placeOf( result.locations[ 0 ] ) ).trim().slice( 0, 160 ) }   (řádek ${ placeOf( result.locations[ 0 ] ).line })` ) );
	}
	if ( !expected.length ) {
		report( 'error', `Pro pravidla ${ prefix } chybí úmyslné chyby (${ CONTROL.join( ', ' ) }), nejde tedy ověřit, že analýza hledá.` );
	}
	missing.forEach( ( error ) => report( 'error', `Analýza nenašla úmyslnou chybu ${ error }. Dokud ji nenajde, nedá se spolehnout ani na to, že ostatní kód je v pořádku (.site-checks/README.md, „CodeQL“).` ) );
	wrong.forEach( ( line ) => report( 'error', `${ APPROVED_FILE }, řádek ${ line }: má mít čtyři části oddělené „ | “.` ) );
	approvals.filter( ( approval ) => approval.rule.startsWith( prefix ) && !used.has( approval ) ).forEach( ( { rule, line } ) => report( 'notice', `${ APPROVED_FILE }, řádek ${ line }: schválení ${ rule } už ničemu neodpovídá a jde smazat.` ) );
	return finish( expected.length && !missing.length && !wrong.length ? 0 : 1 );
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
