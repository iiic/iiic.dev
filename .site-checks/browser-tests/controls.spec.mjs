/**
* [2026-12-26] Testy v prohlížečích: ovládání webu – co obstarává JavaScript a co na každém prohlížeči fungovat nemusí.
* Část, kterou web zrovna nemá (vypnutý widget, krátký článek…), se přeskočí a souhrn to uvede.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { expect, LOADED, test } from './fixtures.mjs';
import { HAS_API, HOST, ORIGIN, pageWith } from './site.mjs';

test.use( { viewport: { width: 1280, height: 900 } } );

const need = ( path, what ) => test.skip( path === null, `na webu není ${ what }` );
const topOf = ( locator ) => locator.evaluate( ( element ) => element.getBoundingClientRect().top );

test( 'přepínač vzhledu: volba platí i po obnovení a na další stránce', async ( { page } ) => {
	need( pageWith( ( html ) => html.includes( 'style-switch-js-module' ) ), 'přepínač vzhledu' );
	await page.goto( '/', LOADED );
	test.skip( !await page.evaluate( () => 'cookieStore' in window ), 'prohlížeč nemá CookieStore API, bez něj přepínač nefunguje' );
	const root = page.locator( 'html' );
	const toggle = page.locator( '.style-switch-toggle' ).first();
	await expect( root, 'web začíná ve světlém vzhledu' ).not.toHaveCSS( 'color-scheme', 'dark' );
	await toggle.click();
	await expect( root, 'přepínač zapne tmavý vzhled' ).toHaveCSS( 'color-scheme', 'dark' );
	await page.reload( LOADED );
	await expect( root, 'tmavý vzhled platí i po obnovení stránky' ).toHaveCSS( 'color-scheme', 'dark' );
	await page.goto( pageWith( ( html ) => html.includes( 'style-switch-js-module' ), 1 ) ?? '/', LOADED );
	await expect( root, 'tmavý vzhled platí i na další stránce' ).toHaveCSS( 'color-scheme', 'dark' );
	await toggle.click();
	await expect( root, 'přepínač vrátí světlý vzhled' ).not.toHaveCSS( 'color-scheme', 'dark' );
} );

test( '„číst více“ na úvodní stránce rozbalí článek a čtenář zůstane, kde byl', async ( { page } ) => {
	await page.goto( '/', LOADED );
	const more = page.locator( '#read-more' );
	test.skip( !await more.count(), 'nejnovější článek se na úvodní stránku vejde celý' );
	const article = page.locator( 'main article' ).first();
	const address = await more.getAttribute( 'href' );
	const height = await article.evaluate( ( element ) => element.clientHeight );
	await more.scrollIntoViewIfNeeded();
	const top = await topOf( article );
	await more.click();
	await expect( page, 'adresa se změní na adresu článku' ).toHaveURL( address );
	await expect( more, '„číst více“ po rozbalení zmizí' ).toHaveCount( 0 );
	expect( await article.evaluate( ( element ) => element.clientHeight ), 'článek se prodlouží' ).toBeGreaterThan( height );
	expect( Math.abs( await topOf( article ) - top ), 'stránka neposkočí (px)' ).toBeLessThan( 3 );
	await article.evaluate( ( element ) => Promise.all( [ ...element.querySelectorAll( 'img' ) ].map( ( image ) => { // adresy obrázků platí i po změně adresy stránky
		image.loading = 'eager';
		return image.decode();
	} ) ) );
} );

test( 'z dlaždice do článku a zpátky na stejné místo', async ( { page, context, browserName } ) => {
	if ( browserName === 'chromium' ) {
		await context.unrouteAll(); // se zachytáváním požadavků Chromium plynulý přechod vynechá; cizí adresy odmítne i proxy
	}
	await page.goto( '/', LOADED );
	const link = page.locator( '.tiles > article:not(.external) :is(h2, h3) > a' ).last();
	test.skip( !await link.count(), 'na úvodní stránce nejsou dlaždice vlastních článků' );
	const title = ( await link.textContent() ).replace( /\s+/g, ' ' ).trim();
	await link.scrollIntoViewIfNeeded();
	const position = await page.evaluate( () => window.scrollY );
	await link.click();
	await expect( page.locator( 'h1' ), 'otevře se článek z dlaždice' ).toHaveText( title );
	await page.waitForLoadState( 'networkidle' );
	await page.goBack( LOADED );
	await expect( page, 'zpět vede na úvodní stránku' ).toHaveURL( '/' );
	await expect( link, 'dlaždice je po návratu zase v okně' ).toBeInViewport();
	await expect.poll( async () => Math.abs( await page.evaluate( () => window.scrollY ) - position ), 'stránka se vrátí na stejné místo (px)' ).toBeLessThan( 200 );
	await expect( page.locator( '[class*="ddt-moving-"]' ), 'po plynulém přechodu nezůstanou označené prvky' ).toHaveCount( 0 );
} );

test( 'převzatý článek otevře okno, které jde ovládat klávesnicí', async ( { page, browserName } ) => {
	const path = pageWith( ( html ) => html.includes( 'data-external-url' ) );
	need( path, 'odkaz na převzatý článek' );
	await page.goto( path, LOADED );
	const link = page.locator( 'a[data-external-url]' ).first();
	const original = await link.getAttribute( 'data-external-url' );
	const notice = await link.evaluate( ( element ) => element.href ); // stránka s upozorněním, kam odkaz vede bez JavaScriptu
	const dialog = page.locator( 'dialog[open]' );
	await link.focus();
	await page.keyboard.press( 'Enter' );
	if ( browserName === 'webkit' ) { // Safari neumí prvky rozšířené přes is="…", na kterých okna Dialogic stojí
		await expect( page, 'odkaz vede aspoň na stránku s upozorněním' ).toHaveURL( notice );
		await page.waitForLoadState( 'networkidle' );
		return;
	}
	await expect( dialog, 'okno s upozorněním se otevře' ).toBeVisible();
	await expect( dialog.locator( `a[href="${ original }"]` ), 'klávesnice je na odkazu na původní článek' ).toBeFocused();
	await dialog.getByRole( 'button' ).last().click();
	await expect( dialog, 'okno jde zavřít' ).toHaveCount( 0 );
	await expect( link, 'klávesnice se vrátí na odkaz' ).toBeFocused();
	expect( page.url(), 'stránka zůstane otevřená' ).toBe( ORIGIN + path );
} );

test( 'odpověď z fediverza vede na server čtenáře', async ( { page } ) => {
	const path = pageWith( ( html ) => /data-ddt-fediverse-reply="?form/.test( html ) );
	need( path, 'odpověď z fediverza' );
	await page.goto( path, LOADED );
	const box = page.locator( '#fediverse-reply' );
	const account = box.locator( 'input[name="account"]' );
	await box.locator( 'summary' ).click();
	await account.fill( 'tohle není účet' );
	await account.press( 'Enter' );
	await expect( box.getByRole( 'status' ), 'na neplatný účet formulář upozorní' ).not.toBeEmpty();
	await expect( account, 'klávesnice zůstane v poli' ).toBeFocused();
	const object = await box.getAttribute( 'data-object' );
	await account.fill( 'mastodon.example' );
	await account.press( 'Enter' );
	await page.waitForURL( `https://mastodon.example/authorize_interaction?uri=${ encodeURIComponent( object ) }` );
} );

test( 'tlačítko nahoru se ukáže až dole a vrátí na začátek', async ( { page } ) => {
	await page.goto( '/', LOADED );
	const button = page.locator( '#scroll-to-top' );
	need( await button.count() ? '/' : null, 'tlačítko nahoru' );
	await expect( button, 'nahoře na stránce tlačítko není vidět' ).not.toBeInViewport(); // schovává se pod okno
	await page.evaluate( () => window.scrollTo( { top: 3000, behavior: 'instant' } ) );
	await expect( button, 'dole se ukáže' ).toBeInViewport();
	await button.click();
	await expect.poll( () => page.evaluate( () => window.scrollY ), 'stránka se vrátí na začátek (px)' ).toBe( 0 );
	await expect( button, 'na začátku se zase schová' ).not.toBeInViewport();
} );

test.describe( 'service worker', () => {
	test.use( { serviceWorkers: 'allow' } );
	test( 'nainstaluje se, převezme stránku a nic nerozbije', async ( { page } ) => {
		// stránka bez cizích obrázků – ty worker stahuje sám, mimo dosah náhradních odpovědí testů
		const path = pageWith( ( html ) => html.includes( 'service-worker-register' ) && ![ ...html.matchAll( /<img[^>]*\ssrc=["']?(https?:[^"'\s>]+)/g ) ].some( ( match ) => new URL( match[ 1 ] ).host !== HOST ) );
		need( path, 'service worker' );
		await page.goto( path, LOADED );
		expect( await page.evaluate( () => navigator.serviceWorker.ready.then( ( { active } ) => active.scriptURL ) ), 'service worker se nainstaluje' ).toBe( `${ ORIGIN }/sw.js` );
		await page.reload( LOADED );
		expect( await page.evaluate( () => navigator.serviceWorker.controller?.state ), 'service worker převezme stránku' ).toBe( 'activated' );
		await expect( page.locator( 'main' ), 'obsah stránky je vidět' ).toBeVisible();
	} );
} );

test( 'účet s přístupovým klíčem: založení, odhlášení, přihlášení a smazání', async ( { page, browserName } ) => {
	test.skip( browserName !== 'chromium', 'zkušební přístupový klíč umí jen Chromium' );
	test.skip( !HAS_API, 'web nemá přihlašování na své doméně' );
	const path = pageWith( ( html ) => /data-passkey-action="?register/.test( html ) );
	need( path, 'widget přihlášení' );
	const devtools = await page.context().newCDPSession( page );
	await devtools.send( 'WebAuthn.enable' );
	await devtools.send( 'WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true } } );
	page.on( 'dialog', ( dialog ) => dialog.accept() ); // potvrzení smazání účtu
	await page.goto( path, LOADED );
	const action = ( name ) => page.locator( `[data-passkey-action="${ name }"]` );
	await page.locator( 'details', { has: action( 'register' ) } ).locator( 'summary' ).click();
	await action( 'register' ).locator( 'input[name="displayName"]' ).fill( 'Zkušební účet' );
	await action( 'register' ).locator( 'button' ).click();
	await expect( action( 'logout' ), 'po založení účtu je čtenář přihlášený' ).toBeVisible();
	await expect( page.locator( '[data-passkey-login]' ), 'je vidět jméno účtu' ).toContainText( 'Zkušební účet' );
	await page.reload( LOADED );
	await action( 'logout' ).click();
	await expect( action( 'logout' ), 'odhlášení' ).toBeHidden();
	await action( 'login' ).click();
	await expect( action( 'logout' ), 'přihlášení klíčem' ).toBeVisible();
	await page.locator( 'details', { has: action( 'delete-account' ) } ).locator( 'summary' ).first().click();
	await action( 'delete-account' ).click();
	await expect( action( 'login' ), 'smazání účtu' ).toBeVisible();
} );
