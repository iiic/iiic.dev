/**
* [2026-12-26] Testy v prohlížečích: souhrn běhu. Stejný nález z více stránek je v něm jednou i s jejich seznamem – jedna
* chyba ve společném skriptu by jinak zaplavila výpis desítkami stejných řádků. Na GitHubu píše i anotace a souhrn běhu
* (GITHUB_STEP_SUMMARY). Podrobnosti s obrázky a záznamem průběhu jsou ve zprávě Playwrightu.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { appendFileSync } from 'node:fs';
import { KNOWN, PROBLEM } from './fixtures.mjs';
import { KNOWN_ACCESSIBILITY, KNOWN_PROBLEMS } from './known.mjs';
import { exemptPages, pageCount, testedPages } from './site.mjs';

const BROWSERS = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit (Safari)' };
const LEVELS = {
	error: { label: 'CHYBA', icon: '❌', command: 'error' },
	warning: { label: 'VAROVÁNÍ', icon: '⚠️', command: 'warning' },
	known: { label: 'ZNÁMÉ', icon: '💡', command: null },
	note: { label: 'POZNÁMKA', icon: '💡', command: 'notice' },
	skipped: { label: 'VYNECHÁNO', icon: '⏭️', command: null },
};
const LISTED = 6; // vypsaných míst u jednoho nálezu
const ANSI = /\u001b\[[0-9;]*m/g;

export default class Reporter
{
	#started = Date.now();

	#items = new Map(); // úroveň a text → { level, text, detail, places: test → displeje }

	#counts = { passed: 0, failed: 0, skipped: 0 };

	#browsers = new Set();

	#firstTries = new Map(); // test, který se zkusí znovu → proč napoprvé neprošel

	printsToStdio ()
	{
		return true;
	}

	onStdErr ( chunk ) // i hlášky server.mjs
	{
		process.stderr.write( chunk );
	}

	onError ( { message, stack } ) // chyba mimo testy, třeba server.mjs se nespustil
	{
		this.#add( 'error', String( message ?? stack ).replace( ANSI, '' ) );
	}

	onTestEnd ( test, result )
	{
		const [ , browser, , ...names ] = test.titlePath();
		const [ title, screen = '' ] = names.reverse();
		this.#browsers.add( browser );
		const outcome = test.outcome();
		const notes = ( type ) => result.annotations.filter( ( annotation ) => annotation.type === type ).map( ( annotation ) => annotation.description );
		const findings = [
			...notes( PROBLEM ).map( ( problem ) => problem.split( '\n' ) ),
			...result.errors.map( ( error ) => String( error.message ).replace( ANSI, '' ).split( '\n' ).map( ( line ) => line.trim() ).filter( Boolean ) ).filter( ( [ first ] ) => !/na stránce nejsou žádné chyby/.test( first ) ), // ty jsou v poznámkách
		].map( ( [ text, ...detail ] ) => [ text.replace( /^Error: /, 'neprošlo: ' ), detail.slice( 0, 6 ).join( ' ' ) ] );
		if ( outcome === 'unexpected' && result.retry < test.retries ) {
			this.#firstTries.set( test.id, findings[ 0 ]?.[ 0 ] + ( findings.length > 1 ? ` a další (${ findings.length - 1 })` : '' ) );
			return;
		}
		this.#counts[ outcome === 'skipped' ? 'skipped' : outcome === 'unexpected' ? 'failed' : 'passed' ]++;
		notes( KNOWN ).forEach( ( reason ) => this.#add( 'known', reason, '', title, screen ) );
		notes( 'skip' ).forEach( ( reason ) => this.#add( 'skipped', reason, '', title, screen ) );
		if ( outcome === 'flaky' ) {
			this.#add( 'warning', `napoprvé neprošlo, podruhé ano: ${ this.#firstTries.get( test.id ) }`, '', title, screen );
		} else if ( outcome === 'unexpected' ) {
			findings.forEach( ( [ text, detail ] ) => this.#add( 'error', text, detail, title, screen ) );
		}
	}

	onEnd ()
	{
		const known = [ ...( this.#browsers.has( 'chromium' ) ? KNOWN_ACCESSIBILITY : [] ), ...KNOWN_PROBLEMS.filter( ( entry ) => ( entry.browsers ?? Object.keys( BROWSERS ) ).some( ( browser ) => this.#browsers.has( browser ) ) ) ];
		if ( process.env.GITHUB_ACTIONS && this.#counts.passed ) { // ručně se spouští i jen část testů
			known.filter( ( entry ) => !entry.optional && !this.#items.has( `known${ entry.reason }` ) ).forEach( ( entry ) => this.#add( 'note', `známý nález se neobjevil, v known.mjs ho můžete smazat: ${ entry.reason }` ) );
		}
		exemptPages.forEach( ( path ) => this.#add( 'skipped', 'stránka má v .site-checks/ignore.txt výjimku ze všech kontrol', '', decodeURI( path ) ) ); // [2026-12-31]
		this.#print();
	}

	#add ( level, text, detail = '', title = '', screen = '' )
	{
		const key = level + text;
		const item = this.#items.get( key ) ?? { level, text, detail, places: new Map() };
		if ( title ) {
			item.places.set( title, new Set( [ ...( item.places.get( title ) ?? [] ), screen ] ) );
		}
		this.#items.set( key, item );
	}

	#print ()
	{
		const name = [ ...this.#browsers ].map( ( browser ) => BROWSERS[ browser ] ?? browser ).join( ', ' );
		const { passed, failed, skipped } = this.#counts;
		const header = `${ name || 'Žádný test neběžel' }: prošlo ${ passed }, neprošlo ${ failed }, přeskočeno ${ skipped }; stránek ${ testedPages.length } z ${ pageCount }, ${ Math.round( ( Date.now() - this.#started ) / 1000 ) } s`;
		const order = Object.keys( LEVELS );
		const items = [ ...this.#items.values() ].sort( ( a, b ) => order.indexOf( a.level ) - order.indexOf( b.level ) );
		const where = ( { places } ) => {
			const list = [ ...places ].map( ( [ title, screens ] ) => screens.size === 1 && ![ ...screens ].includes( '' ) ? `${ title } (${ [ ...screens ] })` : title );
			return list.length ? ` – ${ list.slice( 0, LISTED ).join( ', ' ) }${ list.length > LISTED ? ` a další (${ list.length - LISTED })` : '' }` : '';
		};
		console.log( `\nTesty v prohlížečích – ${ header }` );
		for ( const item of items ) {
			const { label, command } = LEVELS[ item.level ];
			console.log( `${ label.padEnd( 9 ) } ${ item.text }${ where( item ) }${ item.detail && item.level === 'error' ? `\n          ${ item.detail.replace( /\s+/g, ' ' ).slice( 0, 400 ) }` : '' }` );
			if ( command && process.env.GITHUB_ACTIONS ) {
				console.log( `::${ command } title=Testy v prohlížečích – ${ name }::${ ( item.text + where( item ) ).replaceAll( '%', '%25' ).replaceAll( '\r', '%0D' ).replaceAll( '\n', '%0A' ) }` );
			}
		}
		if ( process.env.GITHUB_STEP_SUMMARY ) {
			const cell = ( text ) => text.replace( /\s+/g, ' ' ).replaceAll( '|', '\\|' ).replaceAll( '<', '&lt;' );
			appendFileSync( process.env.GITHUB_STEP_SUMMARY, [
				`## Testy v prohlížečích – ${ name }`, '', header, '',
				...( items.length ? [ '| | Nález | Kde |', '|---|---|---|' ] : [ '✅ Bez nálezů' ] ),
				...items.map( ( item ) => `| ${ LEVELS[ item.level ].icon } | ${ cell( item.text ) }${ item.detail && item.level === 'error' ? `<br><sub>${ cell( item.detail ).slice( 0, 400 ) }</sub>` : '' } | ${ cell( where( item ).replace( ' – ', '' ) ) } |` ),
				'',
			].join( '\n' ) );
		}
	}
}
