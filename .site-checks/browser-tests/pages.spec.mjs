/**
* [2026-12-26] Testy v prohlížečích: každá stránka webu na počítači a na telefonu. Stránka se načte celá a bez chyb
* (fixtures.mjs), zobrazí se její obsah a obrázky a na šířku se vejde do okna. Staré adresy článků přesměrují.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { expect, open, SCREENS, test } from './fixtures.mjs';
import { NOT_FOUND, ORIGIN, redirects, testedPages } from './site.mjs';

const NARROWEST = 320; // nejužší běžný displej, i podle WCAG 1.4.10

async function checkPage( page, problems )
{
	const found = await page.evaluate( () => ( {
		images: [ ...document.images ].filter( ( image ) => image.currentSrc.startsWith( location.origin ) && !image.naturalWidth ).map( ( image ) => image.currentSrc ),
		modules: [ ...document.querySelectorAll( 'script[data-module-failed]' ) ].map( ( script ) => script.src ),
	} ) );
	found.images.forEach( ( address ) => problems.add( `obrázek se nezobrazil: ${ decodeURI( address ) }`, '', address ) );
	found.modules.forEach( ( address ) => problems.add( `modul neprošel kontrolou integrity (SRI): ${ address }`, '', address ) );
	await checkWidth( page, problems );
}

/** Co se na šířku nevejde: buď rozšíří celou stránku, nebo text či obrázek nadřazený prvek uřízne a čtenář se k němu nedostane. */
async function checkWidth( page, problems )
{
	const { width, over, wide, cut } = await page.evaluate( ( media ) => {
		const { scrollWidth, clientWidth } = document.documentElement;
		const right = ( item ) => item.getBoundingClientRect().right;
		const isOutside = ( element, box = element ) => box.getBoundingClientRect().width > 0 && right( box ) > clientWidth + 1 && element.checkVisibility( { opacityProperty: true, visibilityProperty: true } );
		const holderOf = ( first, box ) => { // nejbližší prvek, za jehož pravý okraj už obsah není vidět
			for ( let element = first; element; element = element.parentElement ) {
				if ( getComputedStyle( element ).overflowX !== 'visible' && right( element ) < right( box ) - 1 ) {
					return element;
				}
			}
			return null;
		};
		const isCut = ( first, box ) => {
			const holder = holderOf( first, box );
			const { overflowX, textOverflow } = holder ? getComputedStyle( holder ) : {};
			return /hidden|clip/.test( overflowX ) && textOverflow !== 'ellipsis' && holder.clientWidth > 1; // jinak jde posunout, záměrně ho zkracují tři tečky, nebo je jen pro čtečky
		};
		const cut = new Set( [ ...document.body.querySelectorAll( media ) ].filter( ( element ) => isOutside( element ) && isCut( element.parentElement, element ) ) );
		const texts = document.createTreeWalker( document.body, NodeFilter.SHOW_TEXT );
		while ( texts.nextNode() ) {
			const element = texts.currentNode.parentElement;
			const range = new Range();
			range.selectNodeContents( texts.currentNode );
			if ( isOutside( element, range ) && isCut( element, range ) ) {
				cut.add( element );
			}
		}
		const wide = scrollWidth > clientWidth ? [ ...document.body.querySelectorAll( '*' ) ].filter( ( element ) => isOutside( element ) && !holderOf( element.parentElement, element ) ) : [];
		const describe = ( element ) => ( { name: element.localName, html: element.outerHTML.slice( 0, 160 ) } );
		return { width: clientWidth, over: scrollWidth - clientWidth, wide: wide.slice( -3 ).map( describe ), cut: [ ...cut ].map( describe ) };
	}, 'img, svg, video, audio, canvas, iframe, input, button, select, textarea' );
	if ( over > 0 ) {
		problems.add( `stránka je širší než okno (${ width } px)`, `o ${ over } px: ${ wide.map( ( { html } ) => html ).join( ' ' ) }` );
	}
	cut.forEach( ( { name, html } ) => problems.add( `uříznutý obsah: <${ name }> se nevejde do okna (${ width } px)`, html ) );
}

for ( const [ screen, options ] of Object.entries( SCREENS ) ) {
	test.describe( screen, () => {
		test.use( options );
		for ( const { path } of testedPages ) {
			test( decodeURI( path ), async ( { page, problems } ) => {
				const response = await open( page, path );
				expect( response.status(), 'server vrátí správný stav stránky' ).toBe( path === NOT_FOUND ? 404 : 200 );
				await expect( page.locator( 'main' ), 'obsah stránky je vidět' ).toBeVisible();
				await checkPage( page, problems );
				if ( page.viewportSize().width < 600 ) {
					await page.setViewportSize( { width: NARROWEST, height: 640 } );
					await checkWidth( page, problems );
				}
			} );
		}
	} );
}

for ( const { path, redirect } of redirects ) {
	test( `přesměrování ${ decodeURI( path ) }`, async ( { page } ) => {
		const target = page.waitForResponse( ( response ) => response.url() === ORIGIN + redirect );
		await page.goto( path );
		expect( ( await target ).status(), 'stará adresa vede na existující stránku' ).toBe( 200 );
		await expect( page.locator( 'main' ), 'obsah stránky je vidět' ).toBeVisible();
	} );
}

test( 'kontrola pozná vadnou stránku', async ( { page, problems } ) => { // kdyby po aktualizaci Playwrightu přestala hledat
	const path = '/ddt-test/vadna-stranka/';
	await page.route( ORIGIN + '/ddt-test/poskozeny.*', ( route ) => route.fulfill( { body: 'tohle není obrázek ani skript' } ) );
	await page.route( ORIGIN + path, ( route ) => route.fulfill( {
		contentType: 'text/html; charset=utf-8',
		headers: { 'Content-Security-Policy': "script-src 'nonce-zkouska'" },
		body: `<!doctype html><html lang="cs"><title>Vadná stránka</title><main><h1>Vadná stránka</h1>
			<img src="/ddt-test/chybi.png" alt="chybí"><img src="/ddt-test/poskozeny.png" alt="poškozený">
			<div style="width:3000px">široký obsah</div><section style="overflow-x:clip;white-space:nowrap"><b>${ 'uříznutý text '.repeat( 50 ) }</b><p style="width:4000px">krátký text v širokém odstavci</p></section>
			<section style="overflow-x:auto;white-space:nowrap"><i>${ 'jde posunout '.repeat( 50 ) }</i></section>
			<section style="overflow-x:hidden;white-space:nowrap;text-overflow:ellipsis"><s>${ 'zkrácený text '.repeat( 50 ) }</s></section></main>
			<script nonce="zkouska">console.error( 'zkušební hláška' ); throw new Error( 'zkušební výjimka' );</script>
			<script>document.title = 'tohle má CSP zastavit';</script><script data-module-failed nonce="zkouska" type="text/plain" src="/ddt-test/poskozeny.mjs"></script></html>`,
	} ) );
	await open( page, path );
	await checkPage( page, problems );
	const found = problems.take().map( ( [ text ] ) => text ).join( '\n' );
	for ( const expected of [ /výjimka JavaScriptu: Error: zkušební výjimka/, /chyba v konzoli: zkušební hláška/, /soubor se nenačetl: \/ddt-test\/chybi\.png \(stav 404\)/, /Content-Security-Policy zablokovala inline/, /obrázek se nezobrazil: \/ddt-test\/poskozeny\.png/, /modul neprošel kontrolou integrity/, /stránka je širší než okno/, /uříznutý obsah: <b>/ ] ) {
		expect.soft( found ).toMatch( expected );
	}
	expect( found, 'co jde posunout, co je zkrácené záměrně a co je vidět, chybou není' ).not.toMatch( /uříznutý obsah: <[^b]/ );
} );
