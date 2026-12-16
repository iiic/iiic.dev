/**
* [2026-12-16] Publikování článků statického webu na Bluesky (AT Protocol). Spouští ho workflow
* .github/workflows/bluesky-publishing.yml po nasazení webu a ručně.
*
* Podle .github/bluesky.json (vytváří ho export z WordPressu se zapnutou volbou „Publikovat články na Bluesky“) srovná
* záznamy v repozitáři účtu na jeho serveru (PDS):
* 1. site.standard.publication – web,
* 2. site.standard.document – každý článek (standard.site; v Bluesky se nikomu neukazuje),
* 3. app.bsky.feed.post – příspěvek o článku, jen u článků s announce: true a jen jednou. Článek, na který už vlastník účtu
*    odkázal sám, další příspěvek nedostane – k záznamu článku se přiřadí ten jeho.
* Zapisuje jen to, co se změnilo. Pole záznamů, která nezná, nechává. Záznam článku, který z webu zmizel (deleted), smaže;
* příspěvek na Bluesky nikdy – jen napíše jeho adresu.
*
* Proti dvojímu příspěvku: klíče záznamů počítá export z domény a ID článku, stejný článek tedy nemůže dostat druhý
* příspěvek, ani když běh uprostřed selže. Příspěvek, který vlastník na Bluesky smazal, se znovu nepošle.
*
* Účet může být na kterékoli službě sítě (Bluesky, W Social…): server účtu si skript zjistí z jeho DID. Klient ze seznamu
* (client) jsou jen odkazy v souhrnu.
*
* Přihlašuje se heslem aplikace z proměnné BLUESKY_APP_PASSWORD (tajemství repozitáře; v klientu Nastavení → Soukromí
* a zabezpečení → Hesla aplikací). Heslo platí jen na službě, kde ho účet vytvořil – po přestěhování je potřeba nové. Bez .github/bluesky.json nebo bez hesla skončí s kódem 0, chyba přihlášení nebo zápisu
* = kód 1 (workflow skončí chybou a GitHub pošle e-mail).
*
*   node .site-checks/bluesky-publish.mjs
*   node .site-checks/bluesky-publish.mjs --no-wait     bez čekání na nasazení (článek, který na webu není, příspěvek nedostane)
*   node .site-checks/bluesky-publish.mjs --dry-run     jen vypíše, co by udělal (heslo nepotřebuje)
*
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY). Testy: .site-checks/bluesky-publish.test.mjs.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {String} seznam článků z exportu (\VARS\BLUESKY::MANIFEST_FILE) */
export const MANIFEST_FILE = '.github/bluesky.json';

/** @type {Number} \VARS\BLUESKY::MANIFEST_VERSION */
export const MANIFEST_VERSION = 1;

/** @type {String} \VARS\BLUESKY::PASSWORD_SECRET */
export const PASSWORD_VARIABLE = 'BLUESKY_APP_PASSWORD';

/** @type {String} klient pro odkazy, když ho seznam nemá (\VARS\BLUESKY::DEFAULT_CLIENT) */
export const DEFAULT_CLIENT = 'https://bsky.app/';

/** @type {String} kolekce záznamů (\VARS\BLUESKY::…_COLLECTION) */
export const POST = 'app.bsky.feed.post';
export const DOCUMENT = 'site.standard.document';
export const PUBLICATION = 'site.standard.publication';

/** @type {Number} nejvýš nových příspěvků za běh – pojistka, aby chyba v datech nezahltila sledující */
export const MAX_NEW_POSTS = 5;

/** @type {Number} B – největší obrázek, který Bluesky přijme (lexikony: maxSize) */
export const MAX_IMAGE_BYTES = 1000000;

/** @type {Number} pokusů o kontrolu nasazení a ms mezi nimi */
export const DEPLOY_CHECKS = 12;
export const DEPLOY_PAUSE_MS = 20000;

/** @type {Number} stránek po 100 záznamech: vlastní příspěvky, ve kterých se hledá odkaz na článek, a záznamy článků */
const POST_PAGES = 10;
const RECORD_PAGES = 100;

/** @type {Number} meze příspěvku podle lexikonu app.bsky.feed.post (znaky = grafémy) */
const TEXT_LIMIT = 300;
const CARD_DESCRIPTION_LIMIT = 300;
const POST_TAGS = 8;
const POST_TAG_LENGTH = 64;

/** @type {String[]} pole záznamu článku a webu, která spravuje tenhle skript – ostatní v existujícím záznamu zůstanou */
const DOCUMENT_FIELDS = [ 'site', 'path', 'title', 'description', 'tags', 'publishedAt', 'updatedAt', 'coverImage' ];
const PUBLICATION_FIELDS = [ 'url', 'name', 'description', 'icon' ];

/** @type {String} kořen repozitáře */
const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

/** @type {Intl.Segmenter} */
const segmenter = new Intl.Segmenter( 'und', { granularity: 'grapheme' } );

/** chyba API (XRPC) – status 0 = server neodpověděl */
export class ApiError extends Error
{
	constructor( /** @type {String} */ method, /** @type {Number} */ status, /** @type {String} */ code, /** @type {String} */ message )
	{
		super( `${ method }: ${ status > 0 ? `HTTP ${ status }` : 'bez odpovědi' }${ code ? ` ${ code }` : '' }${ message ? ` – ${ message }` : '' }` );
		this.status = status;
		this.code = code;
	}
}

/** @returns {Promise<void>} */
const wait = ( /** @type {Number} */ ms ) => new Promise( ( done ) => setTimeout( done, ms ) );

/** @returns {String} nejvýš limit grafémů, delší text končí „…“ */
export const limitText = function ( /** @type {String} */ text, /** @type {Number} */ limit )
{

	/** @type {String[]} */
	const parts = Array.from( segmenter.segment( text ), ( { segment } ) => segment );

	return parts.length <= limit ? text : parts.slice( 0, limit - 1 ).join( '' ).trimEnd() + '…';
};

/** @returns {String} CID souboru (CIDv1, raw, SHA-256, base32) – stejný, jaký mu dá server při nahrání */
export const blobCid = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {String} */
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';

	/** @type {Uint8Array} */
	const data = Buffer.concat( [ Buffer.from( [ 0x01, 0x55, 0x12, 0x20 ] ), createHash( 'sha256' ).update( bytes ).digest() ] );

	let result = 'b';
	let buffer = 0;
	let bits = 0;

	for ( const byte of data ) {
		buffer = ( buffer << 8 | byte ) & 0xfff;
		bits += 8;
		while ( bits >= 5 ) {
			bits -= 5;
			result += alphabet[ buffer >> bits & 31 ];
		}
	}
	return bits > 0 ? result + alphabet[ buffer << 5 - bits & 31 ] : result;
};

/** @returns {String} JSON se seřazenými klíči – porovnání záznamů bez ohledu na pořadí polí */
const stable = ( /** @type {*} */ value ) => JSON.stringify( value, ( key, item ) => (
	item && typeof item === 'object' && !Array.isArray( item )
		? Object.fromEntries( Object.entries( item ).sort( ( [ a ], [ b ] ) => a < b ? -1 : 1 ) )
		: item
) );

/** @returns {String} adresa stránky k porovnání: bez protokolu, parametrů, kotvy a lomítka na konci; '' = neplatná */
const pageKey = function ( /** @type {*} */ url )
{
	try {

		/** @type {URL} */
		const parsed = new URL( url );

		return /^https?:$/.test( parsed.protocol ) ? decodeURI( `${ parsed.host }${ parsed.pathname }` ).replace( /\/+$/, '' ) : '';
	} catch {
		return '';
	}
};

/** @returns {Object} { card, links } – na které stránky příspěvek odkazuje náhledem a v textu */
const linksOf = function ( /** @type {Object} */ record )
{

	/** @type {*} */
	const external = record?.embed?.external ?? record?.embed?.media?.external;

	return {
		card: pageKey( external?.uri ),
		links: new Set( ( Array.isArray( record?.facets ) ? record.facets : [] )
			.flatMap( ( facet ) => Array.isArray( facet?.features ) ? facet.features : [] )
			.map( ( feature ) => pageKey( feature?.uri ) )
			.filter( Boolean ) ),
	};
};

/**
* Aktivní odkazy https://, #štítky a @přezdívky v textu příspěvku (app.bsky.richtext.facet – polohy v bajtech UTF-8).
* @param {String} text
* @param {Function} resolveHandle přezdívka → DID, nebo null
* @returns {Promise<Object[]>}
*/
export const facetsOf = async function ( text, resolveHandle )
{

	/** @type {Object[]} */
	const facets = [];

	const add = ( /** @type {Number} */ start, /** @type {String} */ part, /** @type {Object} */ feature ) => {

		/** @type {Number} */
		const byteStart = Buffer.byteLength( text.slice( 0, start ) );

		facets.push( { index: { byteStart, byteEnd: byteStart + Buffer.byteLength( part ) }, features: [ feature ] } );
	};

	for ( const match of text.matchAll( /https?:\/\/[^\s<>"]+/gu ) ) {

		/** @type {String} */
		let url = match[ 0 ].replace( /[.,;:!?…“”'*]+$/u, '' );

		while ( url.endsWith( ')' ) && url.split( ')' ).length > url.split( '(' ).length ) { // závorka kolem adresy do ní nepatří, uvnitř ano
			url = url.slice( 0, -1 ).replace( /[.,;:!?…“”'*]+$/u, '' );
		}

		if ( pageKey( url ) !== '' ) {
			add( match.index, url, { $type: 'app.bsky.richtext.facet#link', uri: url } );
		}
	}
	for ( const match of text.matchAll( /(?<=^|\s)#([^\s#]+)/gu ) ) {

		/** @type {String} */
		const tag = match[ 1 ].replace( /[^\p{L}\p{N}\p{M}_]+$/u, '' );

		if ( /[^\p{N}]/u.test( tag ) && limitText( tag, POST_TAG_LENGTH ) === tag ) {
			add( match.index, `#${ tag }`, { $type: 'app.bsky.richtext.facet#tag', tag } );
		}
	}
	for ( const match of text.matchAll( /(?<=^|[\s(])@((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?)/giu ) ) {

		/** @type {String|null} */
		const did = await resolveHandle( match[ 1 ].toLowerCase() );

		if ( did ) {
			add( match.index, match[ 0 ], { $type: 'app.bsky.richtext.facet#mention', did } );
		}
	}
	return facets.sort( ( a, b ) => a.index.byteStart - b.index.byteStart );
};

/** @returns {Object} záznam s poli od skriptu; pole, která skript spravuje a teď nejsou, zmizí, cizí zůstanou */
const merged = function ( /** @type {Object|null} */ existing, /** @type {Object} */ expected, /** @type {String[]} */ fields )
{

	/** @type {Object} */
	const kept = Object.fromEntries( Object.entries( existing ?? {} ).filter( ( [ key ] ) => !fields.includes( key ) ) );

	return { ...kept, ...expected };
};

/** @returns {String} co je v seznamu špatně, '' = nic */
const manifestProblem = function ( /** @type {*} */ manifest )
{

	const keyPattern = /^[234567a-j][234567a-z]{12}$/;

	if ( manifest?.version !== MANIFEST_VERSION ) {
		return `neznámá verze ${ manifest?.version }`;
	}
	if ( !/^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/.test( manifest.did ?? '' ) ) {
		return 'chybí účet (did)';
	}
	if ( !keyPattern.test( manifest.publication?.key ?? '' ) || !/^https:\/\/[^/]+$/.test( manifest.publication?.url ?? '' ) || !manifest.publication?.name ) {
		return 'chybí web (publication)';
	}
	if ( !Array.isArray( manifest.documents ) || !Array.isArray( manifest.deleted ) ) {
		return 'chybí články (documents, deleted)';
	}
	if ( !manifest.documents.every( ( item ) => keyPattern.test( item?.key ?? '' ) && item.title && item.publishedAt && String( item.url ?? '' ).startsWith( `${ manifest.publication.url }/` ) ) ) {
		return 'neplatný článek (documents)';
	}
	return manifest.deleted.every( ( item ) => keyPattern.test( item?.key ?? '' ) ) ? '' : 'neplatný smazaný článek (deleted)';
};

/**
* @param {Object} options { root, env, argv, fetch, sleep, now, log, warn, error } – pro testy
* @returns {Promise<Number>} kód ukončení
*/
export const run = async function ( {
	root = ROOT,
	env = process.env,
	argv = process.argv.slice( 2 ),
	fetch: fetchImpl = fetch,
	sleep = wait,
	now = () => new Date(),
	log = console.log,
	warn = ( text ) => console.log( env.GITHUB_ACTIONS ? `::warning::${ text }` : `Varování: ${ text }` ),
	error = ( text ) => console.log( env.GITHUB_ACTIONS ? `::error::${ text }` : `Chyba: ${ text }` ),
} = {} )
{

	/** @type {Boolean} */
	const dryRun = argv.includes( '--dry-run' );

	/** @type {String} */
	let source;

	try {
		source = await readFile( resolve( root, MANIFEST_FILE ), 'utf8' );
	} catch {
		log( `Publikování na Bluesky je vypnuté – v repozitáři není ${ MANIFEST_FILE } (vytváří ho export se zapnutou volbou „Publikovat články na Bluesky“).` );
		return 0;
	}

	/** @type {Object} */
	let manifest;

	try {
		manifest = JSON.parse( source );
	} catch {
		manifest = null;
	}

	/** @type {String} */
	const problem = manifestProblem( manifest );

	if ( problem !== '' ) {
		error( `${ MANIFEST_FILE }: ${ problem } – spusťte export z WordPressu znovu.` );
		return 1;
	}

	/** @type {String} webová aplikace, do které vedou odkazy – https://doména/ */
	const client = /^https:\/\/[a-z0-9.-]+\/$/.test( manifest.client ?? '' ) ? manifest.client : DEFAULT_CLIENT;

	/** @type {String} */
	const passwordsUrl = `${ client }settings/app-passwords`;

	/** @type {String} */
	const password = String( env[ PASSWORD_VARIABLE ] ?? '' ).trim();

	if ( password === '' && !dryRun ) {
		warn( `Chybí tajemství repozitáře ${ PASSWORD_VARIABLE } – na Bluesky se nic neposlalo. Heslo aplikace vytvoříte na ${ passwordsUrl } a uložíte v Settings → Secrets and variables → Actions.` );
		return 0;
	}

	const { did, publication, documents, deleted } = manifest;

	/** @type {String} */
	const publicationUri = `at://${ did }/${ PUBLICATION }/${ publication.key }`;

	/** @type {String} adresa záznamu článku */
	const documentUri = ( /** @type {Object} */ item ) => `at://${ did }/${ DOCUMENT }/${ item.key }`;

	/** @type {String} stránka příspěvku v klientu */
	const postUrl = ( /** @type {String} */ uri ) => `${ client }profile/${ did }/post/${ String( uri ).split( '/' ).pop() }`;

	let service = '';
	let token = '';

	/** @returns {Promise<Object>} odpověď metody XRPC na serveru účtu */
	const call = async function ( /** @type {String} */ method, /** @type {Object} */ { params = null, body = null, type = 'application/json', auth = token } = {} )
	{

		/** @type {URL} */
		const url = new URL( `/xrpc/${ method }`, service );

		for ( const [ key, value ] of Object.entries( params ?? {} ) ) {
			url.searchParams.set( key, String( value ) );
		}

		/** @type {Object} */
		const headers = { Accept: 'application/json' };

		if ( auth ) {
			headers.Authorization = `Bearer ${ auth }`;
		}
		if ( body !== null ) {
			headers[ 'Content-Type' ] = type;
		}

		/** @type {Response} */
		let response;

		try {
			response = await fetchImpl( url, {
				method: body === null && params !== null ? 'GET' : 'POST',
				headers,
				body: body === null ? undefined : body instanceof Uint8Array ? body : JSON.stringify( body ),
				signal: AbortSignal.timeout( 60000 ),
			} );
		} catch ( exception ) {
			throw new ApiError( method, 0, '', String( exception?.message ?? exception ) );
		}

		/** @type {Object|null} */
		const data = await response.json().catch( () => null );

		if ( !response.ok ) {
			throw new ApiError( method, response.status, String( data?.error ?? '' ), String( data?.message ?? '' ) );
		}
		return data ?? {};
	};

	/** @returns {Promise<Object[]>} [ { uri, cid, value } ] kolekce účtu, nejvýš pages stránek */
	const listRecords = async function ( /** @type {String} */ collection, /** @type {Number} */ pages )
	{

		/** @type {Object[]} */
		const records = [];

		let cursor = '';

		for ( let page = 0; page < pages; page++ ) {

			/** @type {Object} */
			const data = await call( 'com.atproto.repo.listRecords', { params: { repo: did, collection, limit: 100, ...( cursor ? { cursor } : {} ) } } );

			records.push( ...( Array.isArray( data.records ) ? data.records : [] ) );
			cursor = typeof data.cursor === 'string' ? data.cursor : '';
			if ( cursor === '' ) {
				break;
			}
		}
		return records;
	};

	/** @returns {Promise<Object|null>} { uri, cid, value }; null = záznam není */
	const getRecord = async function ( /** @type {String} */ collection, /** @type {String} */ rkey )
	{
		try {
			return await call( 'com.atproto.repo.getRecord', { params: { repo: did, collection, rkey } } );
		} catch ( exception ) {
			if ( exception instanceof ApiError && ( exception.code === 'RecordNotFound' || exception.status === 404 ) ) {
				return null;
			}
			throw exception;
		}
	};

	/** @returns {Promise<Boolean>} vydává web stránku s touhle adresou at://? */
	const isLive = async function ( /** @type {String} */ url, /** @type {String} */ uri )
	{
		try {

			/** @type {Response} */
			const response = await fetchImpl( url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout( 15000 ) } );

			return response.ok && ( await response.text() ).includes( uri );
		} catch {
			return false;
		}
	};

	/** @type {String[]} co se nepovedlo */
	const failures = [];

	/** @type {Object} počty do souhrnu */
	const count = { created: 0, updated: 0, unchanged: 0, removed: 0, posted: 0, linked: 0 };

	/** @type {String[]} podrobnosti do souhrnu */
	const details = [];

	try {
		// ---------------------------------------------------------------------------------------------------------------------
		// server účtu a přihlášení

		/** @type {String} */
		const didUrl = did.startsWith( 'did:web:' ) ? `https://${ did.slice( 8 ) }/.well-known/did.json` : `https://plc.directory/${ did }`;

		/** @type {Object|null} */
		let didDocument = null;

		try {

			/** @type {Response} */
			const response = await fetchImpl( didUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout( 30000 ) } );

			didDocument = response.ok ? await response.json() : null;
		} catch {
			// níže
		}
		service = ( Array.isArray( didDocument?.service ) ? didDocument.service : [] )
			.find( ( item ) => item?.type === 'AtprotoPersonalDataServer' && String( item.id ?? '' ).endsWith( '#atproto_pds' ) )?.serviceEndpoint ?? '';
		if ( typeof service !== 'string' || !service.startsWith( 'https://' ) ) {
			error( `Server účtu ${ did } se nepodařilo zjistit (${ didUrl }).` );
			return 1;
		}

		let refreshToken = '';

		if ( !dryRun ) {

			/** @type {Object} */
			let session;

			try {
				session = await call( 'com.atproto.server.createSession', { body: { identifier: did, password } } );
			} catch ( exception ) {

				/** @type {String} */
				const hint = exception.code === 'AuthFactorTokenRequired'
					? ` V ${ PASSWORD_VARIABLE } je hlavní heslo účtu – patří tam heslo aplikace (${ passwordsUrl }).`
					: exception.status === 401
						? ` Zkontrolujte tajemství ${ PASSWORD_VARIABLE }: patří tam platné heslo aplikace účtu ${ did }. Účet je teď na serveru ${ new URL( service ).host } – heslo vytvořené před přestěhováním na něj neplatí, nové vytvoříte na ${ passwordsUrl }.`
						: '';

				error( `Přihlášení k Bluesky se nepovedlo (${ exception.message }).${ hint }` );
				return 1;
			}
			token = String( session.accessJwt ?? '' );
			refreshToken = String( session.refreshJwt ?? '' );
			if ( session.did !== did || token === '' ) {
				error( `Heslo aplikace v ${ PASSWORD_VARIABLE } patří jinému účtu (${ session.did ?? '?' }), než je vybraný ve WordPressu (${ did }).` );
				return 1;
			}
			try {
				if ( JSON.parse( Buffer.from( token.split( '.' )[ 1 ], 'base64url' ).toString() )?.scope === 'com.atproto.access' ) {
					warn( `V ${ PASSWORD_VARIABLE } je hlavní heslo účtu. Vytvořte raději heslo aplikace (${ passwordsUrl }) – má menší práva a jde kdykoli zrušit.` );
				}
			} catch {
				// token jiného tvaru – bez kontroly
			}
		}

		// ---------------------------------------------------------------------------------------------------------------------
		// co na účtu je

		/** @type {Object|null} */
		const oldPublication = await getRecord( PUBLICATION, publication.key );

		/** @type {Map<String, Object>} klíč → { uri, cid, value } záznamů článků tohohle webu */
		const oldDocuments = new Map( ( await listRecords( DOCUMENT, RECORD_PAGES ) )
			.filter( ( record ) => record?.value?.site === publicationUri )
			.map( ( record ) => [ String( record.uri ).split( '/' ).pop(), record ] ) );

		/** @type {Map<String, Object>} klíč článku → { uri, cid } příspěvku */
		const posts = new Map();

		for ( const [ key, record ] of oldDocuments ) {
			if ( record.value.bskyPostRef?.uri && record.value.bskyPostRef?.cid ) {
				posts.set( key, record.value.bskyPostRef );
			}
		}

		// Články bez příspěvku: příspěvek z dřívějšího běhu (stejný klíč), nebo vlastní příspěvek účtu s odkazem na článek.

		/** @type {Object[]} */
		const withoutPost = documents.filter( ( item ) => !posts.has( item.key ) );

		if ( withoutPost.length > 0 ) {

			/** @type {Map<String, String>} adresa stránky → klíč článku (všechny články – kvůli příspěvkům s více odkazy) */
			const pages = new Map( documents.map( ( item ) => [ pageKey( item.url ), item.key ] ) );

			/** @type {Set<String>} */
			const missing = new Set( withoutPost.map( ( item ) => item.key ) );

			/** @type {Object[]} nejstarší první */
			const own = ( await listRecords( POST, POST_PAGES ) ).sort( ( a, b ) => String( a?.value?.createdAt ) < String( b?.value?.createdAt ) ? -1 : 1 );

			for ( const record of own ) {

				/** @type {String} */
				const key = String( record.uri ).split( '/' ).pop();

				if ( missing.has( key ) ) {
					posts.set( key, { uri: record.uri, cid: record.cid } );
					missing.delete( key );
				}
			}
			for ( const record of own ) {
				if ( record?.value?.reply ) {
					continue; // odpověď v jiném vlákně příspěvkem o článku není
				}

				const { card, links } = linksOf( record.value );

				/** @type {String[]} */
				const linked = [ ...links ].filter( ( page ) => pages.has( page ) );

				/** @type {String|undefined} článek z náhledu, jinak jediný článek, na který text odkazuje */
				const key = pages.get( card ) ?? ( linked.length === 1 ? pages.get( linked[ 0 ] ) : undefined );

				if ( key !== undefined && missing.has( key ) ) {
					posts.set( key, { uri: record.uri, cid: record.cid } );
					missing.delete( key );
					count.linked++;
					details.push( `přiřazen váš příspěvek ${ postUrl( record.uri ) } k ${ documents.find( ( item ) => item.key === key ).url }` );
				}
			}
			for ( const item of withoutPost ) { // starší než prohledané stránky
				if ( item.announce && missing.has( item.key ) ) {

					/** @type {Object|null} */
					const record = await getRecord( POST, item.key );

					if ( record ) {
						posts.set( item.key, { uri: record.uri, cid: record.cid } );
						missing.delete( item.key );
					}
				}
			}
		}

		/** @type {Object[]} články, o kterých se má poslat příspěvek, nejstarší první */
		const unannounced = documents.filter( ( item ) => item.announce && !posts.has( item.key ) ).sort( ( a, b ) => a.publishedAt < b.publishedAt ? -1 : 1 );

		/** @type {Object[]} */
		const toAnnounce = unannounced.slice( 0, MAX_NEW_POSTS );

		if ( unannounced.length > toAnnounce.length ) {
			warn( `Na příspěvek čeká ${ unannounced.length } článků, za jeden běh se pošle nejvýš ${ MAX_NEW_POSTS } – zbytek pošle další běh (Actions → Bluesky – publikování článků → Run workflow).` );
		}

		// ---------------------------------------------------------------------------------------------------------------------
		// počkat, až web vydává ověření domény a nové články (náhled odkazu by jinak vedl na 404)

		/** @type {Map<String, String>} adresa → co na ní musí být */
		const waiting = new Map( [
			[ `${ publication.url }/.well-known/${ PUBLICATION }`, publicationUri ],
			...toAnnounce.map( ( item ) => [ item.url, documentUri( item ) ] ),
		] );

		for ( let check = 0; check < ( dryRun || argv.includes( '--no-wait' ) ? 1 : DEPLOY_CHECKS ) && waiting.size > 0; check++ ) {
			if ( check > 0 ) {
				await sleep( DEPLOY_PAUSE_MS );
			}
			for ( const [ url, uri ] of [ ...waiting ] ) {
				if ( await isLive( url, uri ) ) {
					waiting.delete( url );
				}
			}
		}
		for ( const url of waiting.keys() ) {
			warn( toAnnounce.some( ( item ) => item.url === url )
				? `${ url } web ještě nevydává (nebo starou verzi) – příspěvek pošle další běh.`
				: `${ url } web ještě nevydává – bez něj aplikace neověří, že záznamy článků patří k doméně.` );
		}

		// ---------------------------------------------------------------------------------------------------------------------
		// obrázky: stejný soubor se na účet nahraje jen jednou

		/** @type {Map<String, Object>} CID → blob, na který už nějaký záznam odkazuje */
		const blobs = new Map( [ oldPublication?.value?.icon, ...[ ...oldDocuments.values() ].map( ( record ) => record.value.coverImage ) ]
			.filter( ( blob ) => blob?.ref?.$link )
			.map( ( blob ) => [ blob.ref.$link, blob ] ) );

		/** @returns {Promise<Object|null>} blob pro záznam; null = obrázek není, nebo se nevejde do limitu */
		const blobOf = async function ( /** @type {Object|undefined} */ image, /** @type {String} */ label )
		{
			if ( !image?.file ) {
				return null;
			}

			/** @type {String} */
			const path = resolve( root, image.file );

			/** @type {Uint8Array|null} */
			const bytes = path.startsWith( resolve( root ) + sep ) ? await readFile( path ).catch( () => null ) : null;

			if ( !bytes || bytes.length > MAX_IMAGE_BYTES ) {
				details.push( `bez obrázku: ${ label } – ${ image.file } ${ bytes ? `má ${ Math.ceil( bytes.length / 1000 ) } kB, Bluesky přijme nejvýš ${ MAX_IMAGE_BYTES / 1000 } kB` : 'v repozitáři není' }` );
				return null;
			}

			/** @type {String} */
			const cid = blobCid( bytes );

			if ( !blobs.has( cid ) ) {
				blobs.set( cid, dryRun
					? { $type: 'blob', ref: { $link: cid }, mimeType: image.mediaType, size: bytes.length }
					: ( await call( 'com.atproto.repo.uploadBlob', { body: new Uint8Array( bytes ), type: image.mediaType } ) ).blob );
			}
			return blobs.get( cid );
		};

		/** @returns {Promise<Object>} { uri, cid, value } po zápisu; beze změny se nezapisuje */
		const put = async function ( /** @type {String} */ collection, /** @type {String} */ rkey, /** @type {Object|null} */ old, /** @type {Object} */ record )
		{
			if ( old && stable( old.value ) === stable( record ) ) {
				return old;
			}
			if ( dryRun ) {
				return { uri: `at://${ did }/${ collection }/${ rkey }`, cid: '', value: record };
			}

			/** @type {Object} */
			const result = await call( 'com.atproto.repo.putRecord', { body: { repo: did, collection, rkey, record, swapRecord: old?.cid ?? null } } );

			return { uri: result.uri, cid: result.cid, value: record };
		};

		// ---------------------------------------------------------------------------------------------------------------------
		// web

		/** @type {Object|null} */
		const icon = await blobOf( publication.icon, publication.name );

		/** @type {Object} */
		const newPublication = await put( PUBLICATION, publication.key, oldPublication, merged( oldPublication?.value ?? null, {
			$type: PUBLICATION,
			url: publication.url,
			name: publication.name,
			...( publication.description ? { description: publication.description } : {} ),
			...( icon ? { icon } : {} ),
		}, PUBLICATION_FIELDS ) );

		if ( newPublication !== oldPublication ) {
			details.push( `záznam webu ${ oldPublication ? 'upraven' : 'vytvořen' }: ${ newPublication.uri }` );
		}

		// ---------------------------------------------------------------------------------------------------------------------
		// články a příspěvky o nich

		/** @type {Map<String, Promise<String|null>>} */
		const handles = new Map();

		const resolveHandle = ( /** @type {String} */ handle ) => {
			if ( !handles.has( handle ) ) {
				handles.set( handle, call( 'com.atproto.identity.resolveHandle', { params: { handle } } ).then( ( data ) => data.did ?? null, () => null ) );
			}
			return handles.get( handle );
		};

		for ( const item of documents ) {
			try {

				/** @type {Object|null} */
				const old = oldDocuments.get( item.key ) ?? null;

				/** @type {Object|null} */
				const image = await blobOf( item.image, item.url );

				/** @type {Object|undefined} */
				let post = posts.get( item.key );

				const recordWith = ( /** @type {Object|undefined} */ ref ) => merged( old?.value ?? null, {
					$type: DOCUMENT,
					site: publicationUri,
					path: item.path,
					title: item.title,
					...( item.description ? { description: item.description } : {} ),
					...( item.tags?.length ? { tags: item.tags } : {} ),
					publishedAt: item.publishedAt,
					...( item.updatedAt ? { updatedAt: item.updatedAt } : {} ),
					...( image ? { coverImage: image } : {} ),
					...( ref ? { bskyPostRef: ref } : {} ),
				}, DOCUMENT_FIELDS );

				/** @type {Object} */
				let current = await put( DOCUMENT, item.key, old, recordWith( post ) );

				count[ current === old ? 'unchanged' : old ? 'updated' : 'created' ]++;

				if ( post === undefined && toAnnounce.includes( item ) && !waiting.has( item.url ) ) {

					/** @type {String} */
					const text = limitText( item.text || item.title, TEXT_LIMIT );

					/** @type {Object[]} */
					const facets = item.text ? await facetsOf( text, resolveHandle ) : [];

					/** @type {String[]} */
					const tags = ( item.tags ?? [] ).filter( ( tag ) => limitText( tag, POST_TAG_LENGTH ) === tag ).slice( 0, POST_TAGS );

					/** @type {Object} */
					const record = {
						$type: POST,
						text,
						createdAt: now().toISOString(),
						...( item.language ? { langs: [ item.language.split( '-' )[ 0 ] ] } : {} ), // jen jazyk bez země – tak ho zapisuje i aplikace Bluesky
						...( facets.length ? { facets } : {} ),
						...( tags.length ? { tags } : {} ),
						embed: {
							$type: 'app.bsky.embed.external',
							external: {
								uri: item.url,
								title: item.title,
								description: limitText( item.description ?? '', CARD_DESCRIPTION_LIMIT ),
								...( image ? { thumb: image } : {} ),
								associatedRefs: [ { uri: current.uri, cid: current.cid }, { uri: newPublication.uri, cid: newPublication.cid } ],
							},
						},
					};

					if ( !dryRun ) {

						/** @type {Object} */
						const created = await call( 'com.atproto.repo.createRecord', { body: { repo: did, collection: POST, rkey: item.key, record } } );

						post = { uri: created.uri, cid: created.cid };
					}
					count.posted++;
					details.push( `${ dryRun ? 'poslal by se' : 'poslán' } příspěvek o ${ item.url }${ post ? `: ${ postUrl( post.uri ) }` : '' }` );
					if ( post ) {
						current = await put( DOCUMENT, item.key, current, { ...current.value, bskyPostRef: post } );
					}
				}
			} catch ( exception ) {
				failures.push( `${ item.url }: ${ exception?.message ?? exception }` );
				if ( exception instanceof ApiError && ( exception.status === 429 || exception.status === 401 ) ) {
					break; // další zápisy by skončily stejně
				}
			}
		}

		// ---------------------------------------------------------------------------------------------------------------------
		// články, které z webu zmizely

		for ( const item of deleted ) {

			/** @type {Object|undefined} */
			const old = oldDocuments.get( item.key );

			if ( !old || documents.some( ( { key } ) => key === item.key ) ) {
				continue;
			}
			try {
				if ( !dryRun ) {
					await call( 'com.atproto.repo.deleteRecord', { body: { repo: did, collection: DOCUMENT, rkey: item.key, swapRecord: old.cid } } );
				}
				count.removed++;
				if ( old.value.bskyPostRef?.uri ) {
					warn( `Článek „${ old.value.title }“ na webu už není. Příspěvek o něm na Bluesky zůstal, smazat ho můžete jen tam: ${ postUrl( old.value.bskyPostRef.uri ) }` );
				}
			} catch ( exception ) {
				failures.push( `smazání záznamu ${ old.uri }: ${ exception?.message ?? exception }` );
			}
		}

		if ( refreshToken !== '' ) {
			await call( 'com.atproto.server.deleteSession', { auth: refreshToken } ).catch( () => {} ); // odhlášení; když se nepovede, přihlášení vyprší samo
		}
	} catch ( exception ) {
		failures.push( String( exception?.message ?? exception ) );
	}

	/** @type {String[]} */
	const lines = [
		`Bluesky – ${ publication.url }, účet ${ did }${ dryRun ? ' (jen zkouška, nic se nezapsalo)' : '' }`,
		`- záznamy článků: ${ count.created } nových, ${ count.updated } upravených, ${ count.unchanged } beze změny, ${ count.removed } smazaných`,
		`- příspěvky: ${ count.posted } nových, ${ count.linked } vašich dřívějších přiřazeno k článkům`,
		...details.map( ( text ) => `  - ${ text }` ),
		...failures.map( ( text ) => `- CHYBA ${ text }` ),
	];

	log( lines.join( '\n' ) );
	for ( const text of failures ) {
		error( `Bluesky: ${ text }` );
	}
	if ( env.GITHUB_STEP_SUMMARY ) {
		await appendFile( env.GITHUB_STEP_SUMMARY, lines.join( '\n' ) + '\n' ).catch( () => {} );
	}
	return failures.length > 0 ? 1 : 0;
};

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
