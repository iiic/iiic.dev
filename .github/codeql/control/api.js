/**
* [2026-12-26] Úmyslné chyby pro kontrolu CodeQL: na každém řádku s poznámkou „CodeQL: pravidlo“ musí analýza to pravidlo najít.
* Když nenajde, běh skončí chybou (.site-checks/codeql.mjs), takže „bez nálezu“ opravdu znamená, že se hledalo. Vstup se
* k chybám dostává stejnými cestami jako ve functions/. Soubor nic nespouští a na web se nedostane.
*/

import { attribute, contextOf, databaseRow, download, handle, page, readJson, readText, signatureOf } from './helpers.js';

export const onRequestGet = async function ( { request, env, params, next } )
{
	const url = new URL( request.url );
	const session = /session=([^;]+)/.exec( request.headers.get( 'Cookie' ) ?? '' )?.[ 1 ];

	await env.DB.prepare( `SELECT * FROM t WHERE id = ${ url.searchParams.get( 'id' ) }` ).first(); // CodeQL: cloudflare/sql-injection
	await env.DB.prepare( `SELECT * FROM t WHERE session = '${ session }'` ).first(); // CodeQL: cloudflare/sql-injection
	await env.DB.prepare( `SELECT * FROM t WHERE id = ${ [ params.route ?? [] ].flat().join() }` ).first(); // CodeQL: cloudflare/sql-injection
	await env.DB.prepare( `SELECT * FROM t WHERE id = ${ url.pathname.split( '/' ).pop() }` ).first(); // CodeQL: cloudflare/sql-injection
	await env.DB.prepare( `SELECT * FROM t WHERE signature = '${ signatureOf( { headers: request.headers, now: Date.now() } ) }'` ).first(); // CodeQL: cloudflare/sql-injection
	await env.DB.prepare( 'SELECT * FROM t WHERE id = ?' ).bind( url.searchParams.get( 'id' ) ).first();
	await databaseRow( contextOf( { env } ), url.searchParams.get( 'id' ) );

	if ( url.searchParams.has( 'to' ) ) {
		return new Response( null, { status: 302, headers: { Location: url.searchParams.get( 'to' ) } } ); // CodeQL: cloudflare/url-redirect
	}
	if ( url.searchParams.has( 'name' ) ) {
		return page( url.searchParams.get( 'name' ) );
	}
	if ( url.searchParams.has( 'safe' ) ) {
		return page( attribute( url.searchParams.get( 'safe' ) ) );
	}
	return new HTMLRewriter().on( 'p', {
		element ( element ) {
			element.setInnerContent( url.searchParams.get( 'text' ), { html: true } ); // CodeQL: cloudflare/reflected-xss
		},
	} ).transform( await next() );
};

// Obslužná funkce podle adresy, jako u přihlašování
const handlers = {
	'POST name': async ( { request, env } ) => env.DB.prepare( `SELECT ${ ( await readJson( request ) ).name }` ).first(), // CodeQL: cloudflare/sql-injection
	'POST none': () => null,
};

export const onRequestPost = async function ( { request, env, params } )
{
	const allowed = Object.keys( handlers ).filter( ( key ) => key.endsWith( params.route ) );
	const handler = handlers[ `${ request.method } ${ params.route }` ];

	return handler ? handler( { request, env } ) : new Response( allowed.join(), { status: 405 } );
};

// Seznam tras s výrazy, jako u API Mastodonu
const ROUTES = [
	[ 'PUT', /^lists\/(.+)$/, async ( { context, match } ) => context.db.prepare( `SELECT * FROM lists WHERE id = ${ match[ 1 ] }` ).first() ], // CodeQL: cloudflare/sql-injection
	[ 'PUT', /^none$/, () => null ],
];

export const onRequestPut = async function ( event )
{
	const context = contextOf( event );

	for ( const [ method, pattern, handler ] of ROUTES ) {
		const match = method === event.request.method ? pattern.exec( new URL( event.request.url ).pathname ) : null;
		if ( match ) {
			return handler( { context, match } );
		}
	}
	return new Response( null, { status: 404 } );
};

// Akce z těla požadavku, jako u objednávek
const ACTIONS = new Map( [
	[ 'remove', async ( env, body ) => env.DB.prepare( `DELETE FROM t WHERE id = ${ body.id }` ).run() ], // CodeQL: cloudflare/sql-injection
	[ 'none', () => null ],
] );
const OTHER_ACTIONS = { none: () => null };

export const onRequestPatch = async function ( { request, env } )
{
	const body = JSON.parse( await readText( request, 1000 ) );
	const action = ACTIONS.get( body.action );
	const settings = {};

	for ( const [ group, name, value ] of body.items ) {
		settings[ group ][ name ] = value; // CodeQL: cloudflare/prototype-pollution
	}
	OTHER_ACTIONS[ body.other ]( body ); // CodeQL: cloudflare/unvalidated-call
	return action?.( env, body, new RegExp( body.filter ), settings ); // CodeQL: cloudflare/regexp-injection
};

// Funkce předaná jako parametr, jako u přehledů na nástěnce
export const onRequestDelete = ( event ) => handle( event, async ( env, url ) => env.DB.prepare( `DELETE FROM t WHERE day = '${ url.searchParams.get( 'day' ) }'` ).run() ); // CodeQL: cloudflare/sql-injection

// Stránka z cizího serveru, jako u zmínek
export const onRequestOptions = async function ( { request }, options = {} )
{
	const response = await download( new URL( request.url ).searchParams.get( 'source' ), options );
	const html = await readText( response, 100000 );

	return Response.json( { title: /<title>(.*)<\/title>/.exec( html )?.[ 1 ] ?? '' } ); // CodeQL: cloudflare/slow-regexp
};
