/**
* [2026-12-23] Testy Google Safe Browsing (functions/_lib/safe-browsing.js): normalizace adres podle vzorových dvojic
* z dokumentace Googlu (developers.google.com/safe-browsing/v4/urls-hashing), výrazy přípona domény + předpona cesty,
* začátky otisků, dotazy na hashes:search v5 (dávky, paměť podle cacheDuration i bez shody, CANARY, FRAME_ONLY, neznámé
* typy), chyby klíče a API, trasa pro WordPress (token, otisk těla) a veřejná trasa vlastního webu (sitemapa, Cache API).
* Google je podvržený přes fetch.
*
*   node --test .site-checks/safe-browsing.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import test from 'node:test';
import assert from 'node:assert/strict';

import {
	CLAIM,
	ERRORS,
	KEY_SECRET,
	MAX_URLS,
	PREFIXES_PER_REQUEST,
	SEARCH_URL,
	SITEMAP_PATH,
	SITE_PART_SIZE,
	TOKEN_SCOPE,
	canonicalize,
	clearSafeBrowsingCache,
	durationSeconds,
	expressionsOf,
	handleDashboardRequest,
	handleSiteRequest,
	hashOf,
	locsOf,
	lookup,
	siteUrls,
} from '../functions/_lib/safe-browsing.js';
import { toBase64Url } from '../functions/_lib/webauthn.js';

const KEY = 'AIzaTestovaciKlic';
const SITE = 'https://web.example.cz';
const PAGES_DEV = 'https://projekt.pages.dev';
const encoder = new TextEncoder();
const jsonResponse = ( data, status = 200 ) => new Response( JSON.stringify( data ), { status, headers: { 'Content-Type': 'application/json' } } );
const base64 = ( bytes ) => btoa( String.fromCharCode( ...bytes ) );
const sha256Hex = async ( text ) => [ ...new Uint8Array( await crypto.subtle.digest( 'SHA-256', encoder.encode( text ) ) ) ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' );

/**
* Podvržený Google: threats = výraz → podrobnosti (fullHashDetails). Vrací všechny otisky hrozeb se začátkem z dotazu,
* zapisuje dotazy (queries = pole začátků) a odmítne jiný klíč.
*/
const createGoogle = async ( threats = {}, { cacheDuration = '300s', reply = null } = {} ) => {
	const known = [];
	for ( const [ expression, details ] of Object.entries( threats ) ) {
		const full = await hashOf( expression );
		known.push( { prefix: base64( full.subarray( 0, 4 ) ), fullHash: base64( full ), fullHashDetails: details } );
	}
	const google = { queries: [], keys: [] };
	google.fetch = async ( url, init = {} ) => {
		const target = new URL( String( url ) );
		assert.equal( target.origin + target.pathname, SEARCH_URL );
		assert.equal( target.searchParams.has( 'key' ), false ); // klíč jen v hlavičce
		google.keys.push( init.headers?.[ 'X-Goog-Api-Key' ] );
		const prefixes = target.searchParams.getAll( 'hashPrefixes' );
		google.queries.push( prefixes );
		if ( reply ) {
			return reply( prefixes );
		}
		if ( init.headers?.[ 'X-Goog-Api-Key' ] !== KEY ) {
			return jsonResponse( { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [ { reason: 'API_KEY_INVALID' } ] } }, 400 );
		}
		return jsonResponse( { fullHashes: known.filter( ( item ) => prefixes.includes( item.prefix ) ).map( ( { fullHash, fullHashDetails } ) => ( { fullHash, fullHashDetails } ) ), cacheDuration } );
	};
	return google;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Normalizace a výrazy

test( 'normalizace adres: vzorové dvojice z dokumentace Googlu', () => {
	const pairs = [
		[ 'http://host/%25%32%35', 'http://host/%25' ],
		[ 'http://host/%25%32%35%25%32%35', 'http://host/%25%25' ],
		[ 'http://host/%2525252525252525', 'http://host/%25' ],
		[ 'http://host/asdf%25%32%35asd', 'http://host/asdf%25asd' ],
		[ 'http://host/%%%25%32%35asd%%', 'http://host/%25%25%25asd%25%25' ],
		[ 'http://www.google.com/', 'http://www.google.com/' ],
		[ 'http://%31%36%38%2e%31%38%38%2e%39%39%2e%32%36/%2E%73%65%63%75%72%65/%77%77%77%2E%65%62%61%79%2E%63%6F%6D/', 'http://168.188.99.26/.secure/www.ebay.com/' ],
		[ 'http://195.127.0.11/uploads/%20%20%20%20/.verify/.eBaysecure=updateuserdataxplimnbqmn-xplmvalidateinfoswqpcmlx=hgplmcx/', 'http://195.127.0.11/uploads/%20%20%20%20/.verify/.eBaysecure=updateuserdataxplimnbqmn-xplmvalidateinfoswqpcmlx=hgplmcx/' ],
		[ 'http://host%23.com/%257Ea%2521b%2540c%2523d%2524e%25f%255E00%252611%252A22%252833%252944_55%252B', 'http://host%23.com/~a!b@c%23d$e%25f^00&11*22(33)44_55+' ],
		[ 'http://3279880203/blah', 'http://195.127.0.11/blah' ],
		[ 'http://www.google.com/blah/..', 'http://www.google.com/' ],
		[ 'www.google.com/', 'http://www.google.com/' ],
		[ 'www.google.com', 'http://www.google.com/' ],
		[ 'http://www.evil.com/blah#frag', 'http://www.evil.com/blah' ],
		[ 'http://www.GOOgle.com/', 'http://www.google.com/' ],
		[ 'http://www.google.com.../', 'http://www.google.com/' ],
		[ 'http://www.google.com/foo\tbar\rbaz\n2', 'http://www.google.com/foobarbaz2' ],
		[ 'http://www.google.com/q?', 'http://www.google.com/q?' ],
		[ 'http://www.google.com/q?r?', 'http://www.google.com/q?r?' ],
		[ 'http://www.google.com/q?r?s', 'http://www.google.com/q?r?s' ],
		[ 'http://evil.com/foo#bar#baz', 'http://evil.com/foo' ],
		[ 'http://evil.com/foo;', 'http://evil.com/foo;' ],
		[ 'http://evil.com/foo?bar;', 'http://evil.com/foo?bar;' ],
		[ 'http://\x01%80.com/', 'http://%01%80.com/' ], // v dokumentaci bajty \x01\x80 – v JS by \x80 byl znak U+0080 (UTF-8 C2 80)
		[ 'http://notrailingslash.com', 'http://notrailingslash.com/' ],
		[ 'http://www.gotaport.com:1234/', 'http://www.gotaport.com/' ],
		[ '  http://www.google.com/  ', 'http://www.google.com/' ],
		[ 'http:// leadingspace.com/', 'http://%20leadingspace.com/' ],
		[ 'http://%20leadingspace.com/', 'http://%20leadingspace.com/' ],
		[ '%20leadingspace.com/', 'http://%20leadingspace.com/' ],
		[ 'https://www.securesite.com/', 'https://www.securesite.com/' ],
		[ 'http://host.com/ab%23cd', 'http://host.com/ab%23cd' ],
		[ 'http://host.com//twoslashes?more//slashes', 'http://host.com/twoslashes?more//slashes' ],
	];
	for ( const [ input, expected ] of pairs ) {
		assert.equal( canonicalize( input )?.url, expected, JSON.stringify( input ) );
	}
} );

test( 'normalizace adres: IP adresy, uživatel, IDN, prázdná doména', () => {
	assert.equal( canonicalize( 'http://0xc3.0177.0.11/' ).host, '195.127.0.11' );
	assert.equal( canonicalize( 'http://195.8323083/' ).host, '195.127.0.11' );
	assert.equal( canonicalize( 'http://0xC37F000B/' ).host, '195.127.0.11' );
	assert.equal( canonicalize( 'http://1.2.3.256/' ).host, '1.2.3.256' ); // není IPv4 – zůstane jako doména
	assert.equal( canonicalize( 'http://user:heslo@Example.COM:8080/a/./b/../c' ).url, 'http://example.com/a/c' );
	assert.equal( canonicalize( 'https://příklad.cz/stránka?a=é' ).url, 'https://xn--pklad-zsa96e.cz/str%C3%A1nka?a=%C3%A9' );
	assert.equal( canonicalize( 'http:///jen-cesta' ), null );
	assert.equal( canonicalize( '' ), null );
} );

test( 'výrazy přípona domény + předpona cesty podle dokumentace', () => {
	assert.deepEqual( expressionsOf( canonicalize( 'http://a.b.c/1/2.html?param=1' ) ).sort(), [
		'a.b.c/1/2.html?param=1', 'a.b.c/1/2.html', 'a.b.c/', 'a.b.c/1/', 'b.c/1/2.html?param=1', 'b.c/1/2.html', 'b.c/', 'b.c/1/',
	].sort() );
	assert.deepEqual( expressionsOf( canonicalize( 'http://a.b.c.d.e.f.g/1.html' ) ).sort(), [
		'a.b.c.d.e.f.g/1.html', 'a.b.c.d.e.f.g/', 'c.d.e.f.g/1.html', 'c.d.e.f.g/', 'd.e.f.g/1.html', 'd.e.f.g/', 'e.f.g/1.html', 'e.f.g/', 'f.g/1.html', 'f.g/',
	].sort() );
	assert.deepEqual( expressionsOf( canonicalize( 'http://1.2.3.4/1/' ) ).sort(), [ '1.2.3.4/1/', '1.2.3.4/' ].sort() );

	const many = expressionsOf( canonicalize( 'http://a.b.c.d.e.f.g/1/2/3/4/5/6.html?x' ) );
	assert.equal( many.length, 30 ); // 5 domén × 6 cest
	assert.ok( many.includes( 'f.g/1/2/3/' ) && !many.includes( 'f.g/1/2/3/4/' ) && !many.includes( 'g/' ) );
} );

test( 'otisky: SHA-256 výrazu a začátek 4 bajty, cacheDuration', async () => {
	const full = await hashOf( 'abc' );
	assert.equal( [ ...full.subarray( 0, 4 ) ].map( ( byte ) => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' ), 'ba7816bf' );
	assert.equal( durationSeconds( '300s' ), 300 );
	assert.equal( durationSeconds( '1.5s' ), 1.5 );
	assert.equal( durationSeconds( '5m' ), 0 );
	assert.equal( durationSeconds( undefined ), 0 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Dotazy na Google

test( 'lookup: shoda přes příponu domény, do Googlu jen začátky otisků, paměť i bez shody', async () => {
	clearSafeBrowsingCache();
	const google = await createGoogle( {
		'evil.example/': [ { threatType: 'SOCIAL_ENGINEERING' } ],
		'malware.example/download/': [ { threatType: 'MALWARE', attributes: [] }, { threatType: 'UNWANTED_SOFTWARE' } ],
	} );
	const urls = [ 'https://login.evil.example/ucet?id=1', 'https://malware.example/download/setup.exe', 'https://malware.example/jinde', 'https://example.org/', 'nic' ];
	const result = await lookup( urls, { key: KEY, fetch: google.fetch, now: 1000 } );

	assert.deepEqual( result.matches, [
		{ url: urls[ 0 ], threats: [ 'SOCIAL_ENGINEERING' ] },
		{ url: urls[ 1 ], threats: [ 'MALWARE', 'UNWANTED_SOFTWARE' ] },
	] );
	assert.equal( result.checked, 5 ); // „nic“ je doména bez schématu (http://nic/)
	assert.equal( result.invalid, 0 );
	assert.equal( result.requests, 1 );
	assert.equal( result.cacheSeconds, 300 );
	assert.equal( google.keys[ 0 ], KEY );
	for ( const prefix of google.queries[ 0 ] ) {
		assert.equal( atob( prefix ).length, 4 );
	}

	// Do uplynutí cacheDuration se nic znovu neposílá (ani začátky bez shody).
	const again = await lookup( urls, { key: KEY, fetch: google.fetch, now: 1000 + 299000 } );
	assert.equal( google.queries.length, 1 );
	assert.equal( again.requests, 0 );
	assert.equal( again.cached, result.prefixes );
	assert.deepEqual( again.matches, result.matches );
	assert.equal( again.cacheSeconds, null );

	// Po uplynutí ano.
	await lookup( urls, { key: KEY, fetch: google.fetch, now: 1000 + 301000 } );
	assert.equal( google.queries.length, 2 );
} );

test( 'lookup: CANARY, FRAME_ONLY, neznámý typ nebo atribut se nepočítají', async () => {
	clearSafeBrowsingCache();
	const google = await createGoogle( {
		'canary.example/': [ { threatType: 'MALWARE', attributes: [ 'CANARY' ] } ],
		'frame.example/': [ { threatType: 'SOCIAL_ENGINEERING', attributes: [ 'FRAME_ONLY' ] } ],
		'unknown.example/': [ { threatType: 'NEW_THREAT' }, { threatType: 'MALWARE', attributes: [ 'SOMETHING_NEW' ] }, { threatType: 'THREAT_TYPE_UNSPECIFIED' } ],
		'mixed.example/': [ { threatType: 'MALWARE', attributes: [ 'CANARY' ] }, { threatType: 'POTENTIALLY_HARMFUL_APPLICATION' } ],
	} );
	const result = await lookup( [ 'http://canary.example/', 'http://frame.example/', 'http://unknown.example/', 'http://mixed.example/' ], { key: KEY, fetch: google.fetch } );
	assert.deepEqual( result.matches, [ { url: 'http://mixed.example/', threats: [ 'POTENTIALLY_HARMFUL_APPLICATION' ] } ] );
} );

test( 'lookup: dávky po PREFIXES_PER_REQUEST, otisk jiného začátku se ignoruje', async () => {
	clearSafeBrowsingCache();
	const google = await createGoogle( { 'web-77.example/': [ { threatType: 'MALWARE' } ] } );
	const urls = Array.from( { length: 400 }, ( value, index ) => `https://web-${ index }.example/` );
	const result = await lookup( urls, { key: KEY, fetch: google.fetch } );
	assert.equal( result.prefixes, 400 );
	assert.equal( result.requests, Math.ceil( 400 / PREFIXES_PER_REQUEST ) );
	assert.deepEqual( google.queries.map( ( batch ) => batch.length ), [ PREFIXES_PER_REQUEST, 400 - PREFIXES_PER_REQUEST ] );
	assert.deepEqual( result.matches, [ { url: 'https://web-77.example/', threats: [ 'MALWARE' ] } ] );

	clearSafeBrowsingCache();
	const full = await hashOf( 'web-1.example/' );
	const stranger = await createGoogle( {}, { reply: () => jsonResponse( { fullHashes: [ { fullHash: base64( full ), fullHashDetails: [ { threatType: 'MALWARE' } ] } ], cacheDuration: '60s' } ) } );
	assert.deepEqual( ( await lookup( [ 'https://web-2.example/' ], { key: KEY, fetch: stranger.fetch } ) ).matches, [] );
} );

test( 'lookup: chyby klíče a API Googlu', async () => {
	const failing = async ( reply ) => {
		clearSafeBrowsingCache();
		const google = await createGoogle( {}, { reply } );
		return lookup( [ 'https://example.org/' ], { key: KEY, fetch: google.fetch } ).then( () => null, ( error ) => error.code );
	};
	assert.equal( await ( async () => {
		clearSafeBrowsingCache();
		const google = await createGoogle();
		return lookup( [ 'https://example.org/' ], { key: 'spatny', fetch: google.fetch } ).then( () => null, ( error ) => error.code );
	} )(), ERRORS.KEY_INVALID );
	assert.equal( await failing( () => jsonResponse( { error: { code: 403, message: 'Safe Browsing API has not been used in project 123 before or it is disabled.', status: 'PERMISSION_DENIED', details: [ { reason: 'SERVICE_DISABLED' } ] } }, 403 ) ), ERRORS.API_DISABLED );
	assert.equal( await failing( () => jsonResponse( { error: { code: 403, message: 'Requests to this API safebrowsing method google.security.safebrowsing.v5.SafeBrowsing.SearchHashes are blocked.', details: [ { reason: 'API_KEY_SERVICE_BLOCKED' } ] } }, 403 ) ), ERRORS.KEY_BLOCKED );
	assert.equal( await failing( () => jsonResponse( { error: { code: 403, message: 'Requests from referer <empty> are blocked.', details: [ { reason: 'API_KEY_HTTP_REFERRER_BLOCKED' } ] } }, 403 ) ), ERRORS.KEY_RESTRICTED );
	assert.equal( await failing( () => jsonResponse( { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } }, 429 ) ), ERRORS.QUOTA );
	assert.equal( await failing( () => new Response( 'chyba', { status: 500 } ) ), ERRORS.GOOGLE );
	assert.equal( await failing( () => jsonResponse( { fullHashes: 'ne' } ) ), ERRORS.GOOGLE );
	assert.equal( await failing( () => {
		throw new TypeError( 'fetch failed' );
	} ), ERRORS.GOOGLE );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// /api/dashboard/safe-browsing

/** @returns {Promise<Object>} { publicKey, tokenFor( claim, scope, ttl ) } – klíč Ed25519 WordPressu */
const wordpressKeys = async function ()
{
	const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
	const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
	const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );
	const tokenFor = async ( claim, scope = TOKEN_SCOPE, ttl = 120 ) => {
		const time = Math.floor( Date.now() / 1000 );
		const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( { iss: 'http://localhost', aud: PAGES_DEV, scope, sub: '1', iat: time, exp: time + ttl, account: '', project: 'projekt', database: '', repository: '', [ CLAIM ]: claim } );
		return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
	};
	return { publicKey, tokenFor };
};

test( 'trasa pro WordPress: CORS, token, otisk těla, klíč, výsledek', async () => {
	clearSafeBrowsingCache();
	const { publicKey, tokenFor } = await wordpressKeys();
	const google = await createGoogle( { 'evil.example/': [ { threatType: 'SOCIAL_ENGINEERING' } ] } );
	const env = { WORDPRESS_PUBLIC_KEY: publicKey, [ KEY_SECRET ]: KEY };
	const body = JSON.stringify( { urls: [ 'https://evil.example/prihlaseni', 'https://example.org/' ] } );
	const call = async ( token, text = body, environment = env ) => handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/safe-browsing`, { method: 'POST', body: text, headers: { Authorization: `Bearer ${ token }`, 'Content-Type': 'application/json' } } ), env: environment }, { fetch: google.fetch } );
	const claim = { action: 'check', sha256: await sha256Hex( body ) };

	const options = await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/safe-browsing`, { method: 'OPTIONS' } ), env } );
	assert.equal( options.status, 204 );
	assert.equal( options.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	assert.equal( ( await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/safe-browsing` ), env } ) ).status, 405 );
	assert.equal( ( await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/safe-browsing`, { method: 'POST', body } ), env } ) ).status, 401 );
	assert.equal( ( await call( await tokenFor( claim, 'ddt-dashboard' ) ) ).status, 401 );
	assert.equal( ( await call( await tokenFor( claim, TOKEN_SCOPE, 600 ) ) ).status, 401 );
	assert.equal( ( await ( await call( await tokenFor( { action: 'status' } ) ) ).json() ).error, ERRORS.NO_ACTION );

	const forged = await call( await tokenFor( claim ), body.replace( 'example.org', 'example.net' ) );
	assert.equal( forged.status, 400 );
	assert.equal( ( await forged.json() ).error, ERRORS.BODY );

	const missingKey = await call( await tokenFor( claim ), body, { WORDPRESS_PUBLIC_KEY: publicKey } );
	assert.equal( missingKey.status, 503 );
	assert.equal( ( await missingKey.json() ).error, ERRORS.KEY_MISSING );

	const response = await call( await tokenFor( claim ) );
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Access-Control-Allow-Origin' ), '*' );
	const data = await response.json();
	assert.equal( data.version, 1 );
	assert.equal( data.checked, 2 );
	assert.deepEqual( data.matches, [ { url: 'https://evil.example/prihlaseni', threats: [ 'SOCIAL_ENGINEERING' ] } ] );

	for ( const wrong of [ { urls: [] }, { urls: [ 'ftp://example.org/' ] }, { urls: Array.from( { length: MAX_URLS + 1 }, () => 'https://example.org/' ) }, { adresy: [ 'https://example.org/' ] } ] ) {
		const text = JSON.stringify( wrong );
		const rejected = await call( await tokenFor( { action: 'check', sha256: await sha256Hex( text ) } ), text );
		assert.equal( rejected.status, 400 );
		assert.equal( ( await rejected.json() ).error, ERRORS.BODY );
	}

	clearSafeBrowsingCache();
	const disabled = await createGoogle( {}, { reply: () => jsonResponse( { error: { code: 403, message: 'it is disabled', details: [ { reason: 'SERVICE_DISABLED' } ] } }, 403 ) } );
	const failed = await handleDashboardRequest( { request: new Request( `${ PAGES_DEV }/api/dashboard/safe-browsing`, { method: 'POST', body, headers: { Authorization: `Bearer ${ await tokenFor( claim ) }` } } ), env }, { fetch: disabled.fetch } );
	assert.equal( failed.status, 503 );
	assert.equal( ( await failed.json() ).error, ERRORS.API_DISABLED );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// /api/safe-browsing (vlastní web)

/** @returns {Object} env.ASSETS se soubory (cesta → text) */
const assets = ( files ) => ( {
	fetch: async ( request ) => {
		const path = new URL( request.url ).pathname;
		return files[ path ] === undefined ? new Response( 'Nenalezeno', { status: 404 } ) : new Response( files[ path ], { headers: { 'Content-Type': 'application/xml' } } );
	},
} );

const SITEMAPS = {
	[ SITEMAP_PATH ]: `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${ SITE }/wp-sitemap-posts-post-1.xml</loc></sitemap><sitemap><loc>${ SITE }/wp-sitemap-posts-page-1.xml</loc></sitemap><sitemap><loc>${ SITE }/chybi.xml</loc></sitemap></sitemapindex>`,
	'/wp-sitemap-posts-post-1.xml': `<urlset><url><loc>${ SITE }/clanek/</loc></url><url><loc>${ SITE }/hledat/?q=a&amp;b=c</loc></url><url><loc>https://jiny.example/</loc></url></urlset>`,
	'/wp-sitemap-posts-page-1.xml': `<urlset><url><loc> ${ SITE }/o-webu/ </loc></url></urlset>`,
};

test( 'adresy vlastního webu ze sitemapy', async () => {
	assert.deepEqual( locsOf( '<loc>https://a.example/?x=1&amp;y=2</loc>' ), [ 'https://a.example/?x=1&y=2' ] );
	const site = await siteUrls( { ASSETS: assets( SITEMAPS ) }, PAGES_DEV );
	assert.deepEqual( site, { origin: SITE, sitemap: true, urls: [ `${ SITE }/`, `${ SITE }/clanek/`, `${ SITE }/hledat/?q=a&b=c`, `${ SITE }/o-webu/` ] } );
	assert.deepEqual( await siteUrls( { ASSETS: assets( {} ) }, PAGES_DEV ), { origin: PAGES_DEV, sitemap: false, urls: [ `${ PAGES_DEV }/` ] } );
	assert.deepEqual( await siteUrls( {}, PAGES_DEV ), { origin: PAGES_DEV, sitemap: false, urls: [ `${ PAGES_DEV }/` ] } );
} );

test( 'veřejná trasa: kontrola vlastního webu, Cache API, chyby', async () => {
	clearSafeBrowsingCache();
	const google = await createGoogle( { 'web.example.cz/clanek/': [ { threatType: 'MALWARE' } ] }, { cacheDuration: '120s' } );
	const stored = new Map();
	const cache = {
		match: async ( request ) => stored.get( request.url )?.clone(),
		put: async ( request, response ) => {
			stored.set( request.url, response );
		},
	};
	const env = { ASSETS: assets( SITEMAPS ), [ KEY_SECRET ]: KEY };
	const call = ( method = 'GET', environment = env, options = { fetch: google.fetch, cache } ) => handleSiteRequest( { request: new Request( `${ PAGES_DEV }/api/safe-browsing`, { method } ), env: environment }, options );

	assert.equal( ( await call( 'POST' ) ).status, 405 );
	const missingKey = await call( 'GET', { ASSETS: env.ASSETS }, { fetch: google.fetch, cache: null } );
	assert.equal( missingKey.status, 503 );
	assert.equal( ( await missingKey.json() ).error, ERRORS.KEY_MISSING );

	const response = await call();
	assert.equal( response.status, 200 );
	assert.equal( response.headers.get( 'Cache-Control' ), 'public, max-age=120' ); // s nálezem jen po cacheDuration
	const data = await response.json();
	assert.equal( data.origin, SITE );
	assert.deepEqual( [ data.part, data.parts, data.total, data.checked ], [ 0, 1, 4, 4 ] );
	assert.deepEqual( data.matches, [ { url: `${ SITE }/clanek/`, threats: [ 'MALWARE' ] } ] );
	assert.equal( google.queries.length, 1 );

	const second = await call();
	assert.deepEqual( ( await second.json() ).matches, data.matches );
	assert.equal( google.queries.length, 1 ); // z Cache API

	clearSafeBrowsingCache();
	const clean = await createGoogle();
	const cleanResponse = await call( 'GET', env, { fetch: clean.fetch, cache: null } );
	assert.equal( cleanResponse.headers.get( 'Cache-Control' ), 'public, max-age=3600' );
	assert.deepEqual( ( await cleanResponse.json() ).matches, [] );

	assert.equal( ( await ( await handleSiteRequest( { request: new Request( `${ PAGES_DEV }/api/safe-browsing?part=1` ), env }, { fetch: clean.fetch, cache: null } ) ).json() ).error, ERRORS.PART );
	assert.equal( ( await handleSiteRequest( { request: new Request( `${ PAGES_DEV }/api/safe-browsing?part=x` ), env }, { fetch: clean.fetch, cache: null } ) ).status, 400 );

	clearSafeBrowsingCache();
	const quota = await createGoogle( {}, { reply: () => jsonResponse( { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } }, 429 ) } );
	const failed = await call( 'GET', env, { fetch: quota.fetch, cache: null } );
	assert.equal( failed.status, 502 );
	assert.equal( ( await failed.json() ).error, ERRORS.QUOTA );
} );

test( 'veřejná trasa: velký web po částech', async () => {
	clearSafeBrowsingCache();
	const pages = Array.from( { length: SITE_PART_SIZE + 50 }, ( value, index ) => `<url><loc>${ SITE }/clanek-${ index }/</loc></url>` ).join( '' );
	const env = { ASSETS: assets( { [ SITEMAP_PATH ]: `<urlset>${ pages }</urlset>` } ), [ KEY_SECRET ]: KEY };
	const google = await createGoogle( { [ `web.example.cz/clanek-${ SITE_PART_SIZE + 10 }/` ]: [ { threatType: 'UNWANTED_SOFTWARE' } ] } );
	const part = async ( number ) => ( await handleSiteRequest( { request: new Request( `${ SITE }/api/safe-browsing?part=${ number }` ), env }, { fetch: google.fetch, cache: null } ) ).json();

	const first = await part( 0 );
	assert.deepEqual( [ first.parts, first.total, first.checked, first.matches.length ], [ 2, SITE_PART_SIZE + 51, SITE_PART_SIZE, 0 ] );
	const second = await part( 1 );
	assert.deepEqual( [ second.part, second.checked ], [ 1, 51 ] );
	assert.deepEqual( second.matches, [ { url: `${ SITE }/clanek-${ SITE_PART_SIZE + 10 }/`, threats: [ 'UNWANTED_SOFTWARE' ] } ] );
} );
