/**
* [2026-12-26] Testy v prohlížečích: sběr chyb na stránce. Každý test, který importuje `test` odsud, na konci spadne, když
* se na stránce během něj objevila výjimka JavaScriptu, chyba v konzoli, nenačtený vlastní soubor nebo porušení
* Content-Security-Policy. Známé nálezy (known.mjs) jen poznamená.
*
* Cizí servery testy nenavštěvují: obrázky dostanou náhradní, stránky prázdnou a ostatní požadavky skončí chybou, která se
* nepočítá.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { expect, test as base } from '@playwright/test';
import { KNOWN_PROBLEMS } from './known.mjs';
import { HOST, ORIGIN } from './site.mjs';

export { expect };

export const PROBLEM = 'nález'; // typy poznámek testu, čte je reporter.mjs
export const KNOWN = 'známý nález';

/** Pro goto, reload a goBack: počká, až se stránka přestane načítat. Kdo odejde dřív, tomu Firefox nedotažené skripty ohlásí jako poškozené (integrity). */
export const LOADED = { waitUntil: 'networkidle' };

export const SCREENS = {
	počítač: { viewport: { width: 1280, height: 900 } },
	telefon: {
		viewport: { width: 360, height: 740 },
		hasTouch: true,
		isMobile: async ( { browserName }, use ) => use( browserName !== 'firefox' ), // Firefox z Playwrightu ho neumí
	},
};

const PIXEL = Buffer.from( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64' );
// Co není chyba webu: prohlížeč si načítání rozmyslel (jiný obrázek ze srcset, odchod ze stránky; 2152398850 je
// NS_BINDING_ABORTED v konzoli Firefoxu) nebo vynechal plynulý přechod mezi stránkami (třeba v okně, které není vidět).
const HARMLESS = /ERR_ABORTED|BINDING_ABORTED|cancell?ed|status=2152398850|InvalidStateError: .*ViewTransition/i;
const POLICY = 'Content-Security-Policy zablokovala';
const POLICY_BINDING = '__ddtContentSecurityPolicy';

const isPrefetch = ( request ) => Boolean( request.headers()[ 'sec-purpose' ] ); // přednačtení odkazu (Speculation Rules)
const isForeign = ( address ) => /^https?:/.test( address ) && new URL( address ).host !== HOST;
const readable = ( path ) => {
	try {
		return decodeURI( path );
	} catch {
		return path;
	}
};
const shorten = ( text ) => String( text ).replaceAll( ORIGIN, '' ).replace( /(\.\w{2,5})\?[\w.=&%-]+/g, '$1' ).replace( /'nonce-[^']+'/g, "'nonce-…'" ).replace( /\s+/g, ' ' ).trim().slice( 0, 300 );

class Problems
{
	#found = new Map(); // čeho se nález týká → [ nález, podrobnosti ]

	add ( text, detail = '', about = text ) // další nález o tomtéž, třeba o stejném souboru, se nepřidá
	{
		const key = shorten( about );
		if ( !this.#found.has( key ) ) {
			this.#found.set( key, [ shorten( text ), String( detail ) ] );
		}
	}

	take () // vrátí dosavadní nálezy a začne znovu
	{
		const found = [ ...this.#found.values() ];
		this.#found.clear();
		const hasPolicy = found.some( ( [ text ] ) => text.startsWith( POLICY ) );
		return found.filter( ( [ text ] ) => !( hasPolicy && /^chyba v konzoli: .*Content.Security.Policy/.test( text ) ) ); // totéž píše prohlížeč i do konzole
	}
}

async function watch( page, problems )
{
	page.on( 'pageerror', ( error ) => {
		const text = `${ error.name }: ${ error.message }`;
		const place = /https?:\/\/[^\s)]+/.exec( error.stack ?? '' )?.[ 0 ] ?? '';
		if ( !HARMLESS.test( text ) ) {
			problems.add( `výjimka JavaScriptu: ${ text }${ place ? ` (${ place.replace( /:\d+$/, '' ) })` : '' }`, error.stack );
		}
	} );
	page.on( 'console', ( message ) => {
		const { url, lineNumber } = message.location();
		if ( message.type() === 'error' && !isForeign( url ) && !HARMLESS.test( message.text() ) && !/^Failed to load resource/.test( message.text() ) ) { // nenačtené soubory hlásí požadavky níže
			problems.add( `chyba v konzoli: ${ message.text() }`, url && `${ url }:${ lineNumber }` );
		}
	} );
	page.on( 'requestfailed', ( request ) => {
		const reason = request.failure()?.errorText ?? '';
		if ( !isForeign( request.url() ) && !isPrefetch( request ) && !HARMLESS.test( reason ) ) {
			problems.add( `soubor se nenačetl: ${ readable( request.url() ) } (${ reason })`, '', request.url() );
		}
	} );
	page.on( 'response', ( response ) => {
		if ( response.status() >= 400 && !isForeign( response.url() ) && !response.request().isNavigationRequest() ) { // stav stránky ověřuje test
			problems.add( `soubor se nenačetl: ${ readable( response.url() ) } (stav ${ response.status() })`, '', response.url() );
		}
	} );
	await page.exposeBinding( POLICY_BINDING, ( source, text, detail ) => problems.add( text, detail ) );
	await page.addInitScript( ( [ binding, text ] ) => {
		addEventListener( 'securitypolicyviolation', ( event ) => globalThis[ binding ]?.(
			`${ text } ${ event.blockedURI || 'obsah' } (${ event.effectiveDirective })`,
			`${ event.sourceFile }:${ event.lineNumber } ${ event.sample }`,
		) );
	}, [ POLICY_BINDING, POLICY ] );
}

export const test = base.extend( {
	context: async ( { context, browserName }, use ) => {
		await context.route( ( url ) => isForeign( url.href ), ( route ) => {
			switch ( route.request().resourceType() ) {
				case 'image':
					return route.fulfill( { contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } } );
				case 'document':
					return route.fulfill( { contentType: 'text/html', body: '<!doctype html><title>náhradní stránka testů</title>' } );
				default:
					return route.abort();
			}
		} );
		if ( browserName === 'webkit' ) { // přednačtení tu Playwright bere jako rozdělanou navigaci a čekal by na její konec
			await context.route( '**', ( route ) => isPrefetch( route.request() ) ? route.abort() : route.fallback() );
		}
		await use( context );
	},
	problems: [ async ( { page, browserName }, use, testInfo ) => {
		const problems = new Problems();
		await watch( page, problems );
		await use( problems );
		const unknown = problems.take().filter( ( [ text, detail ] ) => {
			const known = KNOWN_PROBLEMS.find( ( entry ) => entry.pattern.test( text ) && ( entry.browsers ?? [ browserName ] ).includes( browserName ) );
			testInfo.annotations.push( known ? { type: KNOWN, description: known.reason } : { type: PROBLEM, description: `${ text }\n${ detail }` } );
			return !known;
		} );
		expect( unknown.map( ( [ text ] ) => text ), 'na stránce nejsou žádné chyby' ).toEqual( [] );
	}, { auto: true } ],
} );

/** Otevře stránku, projede ji až dolů a počká na obrázky, i na ty, které se načítají až při posunu. */
export async function open( page, path )
{
	const response = await page.goto( path, LOADED );
	await page.evaluate( async () => {
		window.scrollTo( { top: document.documentElement.scrollHeight, behavior: 'instant' } );
		const images = [ ...document.images ];
		images.forEach( ( image ) => { image.loading = 'eager'; } );
		await Promise.race( [
			Promise.all( images.map( ( image ) => image.decode().catch( () => {} ) ) ), // nenačtený obrázek pozná test podle rozměrů
			new Promise( ( resolve ) => { setTimeout( resolve, 10000 ); } ),
		] );
		window.scrollTo( { top: 0, behavior: 'instant' } );
	} );
	return response;
}
