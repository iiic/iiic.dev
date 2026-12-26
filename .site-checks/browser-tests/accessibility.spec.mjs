/**
* [2026-12-26] Testy v prohlížečích: přístupnost každé stránky podle WCAG 2.2 A a AA (axe-core) na počítači i na telefonu, ve
* světlém i tmavém vzhledu. Automat najde jen část chyb (kontrast, odkazy a pole bez názvu, obrázky bez popisu…), jestli
* web dává smysl ve čtečce obrazovky, nepozná.
*
* Známé nálezy jsou v known.mjs. Soubor pochází ze šablony domdocument-template
* (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import axe from 'axe-core';
import { expect, KNOWN, open, PROBLEM, SCREENS, test } from './fixtures.mjs';
import { KNOWN_ACCESSIBILITY } from './known.mjs';
import { testedPages } from './site.mjs';

const RULES = [ 'wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa' ];
const SCHEMES = { light: 'světlý vzhled', dark: 'tmavý vzhled' };

async function prepare( page ) // axe-core do stránky; barvy se mezi vzhledy nemění plynule, jinak by se změřily uprostřed změny
{
	await page.evaluate( axe.source );
	await page.evaluate( () => {
		const sheet = new CSSStyleSheet(); // <style> by zastavila Content-Security-Policy
		sheet.replaceSync( '*, *::before, *::after { transition: none !important; }' );
		document.adoptedStyleSheets.push( sheet );
	} );
}

/** Nálezy na otevřené stránce: [ { text, detail, known } ], known = pořadí v KNOWN_ACCESSIBILITY, nebo -1. */
async function inspect( page, scheme )
{
	await page.emulateMedia( { colorScheme: scheme } );
	return page.evaluate( async ( { rules, known, look } ) => {
		const { violations } = await globalThis.axe.run( document, { runOnly: { type: 'tag', values: rules }, resultTypes: [ 'violations' ], elementRef: true } );
		return violations.flatMap( ( violation ) => violation.nodes.map( ( node ) => {
			const contrast = violation.id === 'color-contrast' ? node.any[ 0 ]?.data : null;
			const colors = contrast?.fgColor ? `${ contrast.fgColor } na ${ contrast.bgColor }` : null;
			return {
				text: colors ? `kontrast ${ colors } (${ look }) je ${ contrast.contrastRatio }, potřeba ${ contrast.expectedContrastRatio }` : `${ violation.id }: ${ violation.help }`,
				detail: `${ node.target.flat().join( ' ' ) }  ${ node.html.slice( 0, 160 ) }  ${ violation.helpUrl }`,
				known: known.findIndex( ( entry ) => entry.rule === violation.id && ( entry.colors ? entry.colors.includes( colors ) : node.element.matches( entry.selector ) ) ),
			};
		} ) );
	}, { rules: RULES, known: KNOWN_ACCESSIBILITY, look: SCHEMES[ scheme ] } );
}

test.use( { reducedMotion: 'reduce' } ); // prvky, které se teprve objevují, by měly falešně nízký kontrast

for ( const [ screen, options ] of Object.entries( SCREENS ) ) {
	test.describe( screen, () => {
		test.use( options );
		for ( const { path } of testedPages ) {
			test( decodeURI( path ), async ( { page }, testInfo ) => {
				await open( page, path );
				await prepare( page );
				const found = [ ...await inspect( page, 'light' ), ...await inspect( page, 'dark' ) ];
				const unknown = new Map( found.filter( ( item ) => item.known === -1 ).map( ( item ) => [ item.text, item.detail ] ) );
				unknown.forEach( ( detail, text ) => testInfo.annotations.push( { type: PROBLEM, description: `${ text }\n${ detail }` } ) );
				new Set( found.filter( ( item ) => item.known !== -1 ).map( ( item ) => item.known ) ).forEach( ( index ) => testInfo.annotations.push( { type: KNOWN, description: KNOWN_ACCESSIBILITY[ index ].reason } ) );
				expect( [ ...unknown.keys() ], 'na stránce nejsou žádné chyby' ).toEqual( [] );
			} );
		}
	} );
}

test( 'kontrola přístupnosti pozná vadnou stránku', async ( { page } ) => { // kdyby po aktualizaci axe-core přestala hledat
	await page.setContent( '<!doctype html><html lang="cs"><title>Vadná stránka</title><main><p style="color:#777;background:#888">nečitelný text</p><a href="/"></a><img src="data:,"></main></html>' );
	await prepare( page );
	const found = ( await inspect( page, 'light' ) ).map( ( item ) => item.text ).join( '\n' );
	for ( const expected of [ /kontrast #777777 na #888888/, /link-name/, /image-alt/ ] ) {
		expect.soft( found ).toMatch( expected );
	}
} );
