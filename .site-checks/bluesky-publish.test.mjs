/**
* [2026-12-16] Testy publikování na Bluesky (.site-checks/bluesky-publish.mjs) bez sítě: podvržený fetch s adresářem DID,
* serverem účtu (PDS s repozitářem v paměti) a statickým webem. Ověřují první běh, opakovaný běh beze změny, jediný
* příspěvek i po chybě uprostřed, přiřazení vlastního příspěvku, čekání na nasazení, obrázky, smazaný článek, zachování
* cizích polí, chyby přihlášení a odkazy v textu.
*
*   node --test .site-checks/bluesky-publish.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { DOCUMENT, MANIFEST_FILE, MAX_IMAGE_BYTES, MAX_NEW_POSTS, POST, PUBLICATION, blobCid, facetsOf, limitText, run } from './bluesky-publish.mjs';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const PDS = 'https://pds.example.net';
const SITE = 'https://web.example.cz';
const PASSWORD = 'abcd-efgh-ijkl-mnop';
const PUBLICATION_URI = `at://${ DID }/${ PUBLICATION }/3aaaaaaaaaaaa`;
const IMAGE = Buffer.from( 'obrázek' );
const NOW = '2026-12-16T12:00:00.000Z';

/** článek v seznamu z exportu; klíč podle čísla */
const article = ( id, fields = {} ) => ( {
	id,
	key: `3bbbbbbbbbbb${ 'abcdefghijklmnopqrstuvwxyz'[ id ] }`,
	url: `${ SITE }/clanek-${ id }/`,
	path: `/clanek-${ id }/`,
	title: `Článek ${ id }`,
	description: 'Popis článku.',
	tags: [ 'Web tech' ],
	language: 'cs-CZ',
	publishedAt: `2026-12-${ String( 10 + id ).padStart( 2, '0' ) }T08:00:00Z`,
	announce: false,
	...fields,
} );

const manifestOf = ( documents, fields = {} ) => ( {
	version: 1,
	did: DID,
	publication: { key: '3aaaaaaaaaaaa', url: SITE, name: 'Web' },
	documents,
	deleted: [],
	...fields,
} );

const uriOf = ( item, collection = DOCUMENT ) => `at://${ DID }/${ collection }/${ item.key }`;

/** server účtu, adresář DID a statický web */
const createNetwork = ( { records = {}, live = () => true, fail = () => null } = {} ) => {

	/** @type {Map<String, Object>} 'kolekce/klíč' → { uri, cid, value } */
	const repository = new Map();
	const calls = [];
	let revision = 0;

	const store = ( collection, rkey, value ) => {
		const record = { uri: `at://${ DID }/${ collection }/${ rkey }`, cid: `bafyrei${ ++revision }`, value: structuredClone( value ) };
		repository.set( `${ collection }/${ rkey }`, record );
		return record;
	};
	for ( const [ path, value ] of Object.entries( records ) ) {
		store( ...path.split( '/' ), value );
	}

	const json = ( data, status = 200 ) => new Response( JSON.stringify( data ), { status, headers: { 'Content-Type': 'application/json' } } );
	const network = { repository, calls, store, live, fail, manifest: null };

	network.fetch = async ( input, options = {} ) => {
		const url = new URL( input );
		if ( url.href === `https://plc.directory/${ DID }` ) {
			return json( { id: DID, service: [ { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS } ] } );
		}
		if ( url.origin === SITE ) {
			calls.push( `web ${ url.pathname }` );
			if ( !network.live( url.pathname ) ) {
				return new Response( '404', { status: 404 } );
			}
			if ( url.pathname === `/.well-known/${ PUBLICATION }` ) {
				return new Response( PUBLICATION_URI );
			}
			const item = network.manifest.documents.find( ( { path } ) => path === url.pathname );
			return new Response( `<link rel="${ DOCUMENT }" href="${ uriOf( item ) }">` );
		}
		assert.equal( url.origin, PDS );
		const method = url.pathname.replace( '/xrpc/', '' );
		const name = method.split( '.' ).pop();
		const failure = network.fail( name, options.body );
		calls.push( name );
		if ( failure ) {
			return json( { error: failure.error, message: failure.message ?? '' }, failure.status );
		}
		const authorized = options.headers?.Authorization === 'Bearer pristup';
		const body = typeof options.body === 'string' ? JSON.parse( options.body ) : options.body;
		switch ( name ) {
			case 'createSession':
				return body.identifier === DID && body.password === PASSWORD ? json( { did: DID, accessJwt: 'pristup', refreshJwt: 'obnova' } ) : json( { error: 'AuthenticationRequired', message: 'Invalid identifier or password' }, 401 );
			case 'deleteSession':
				return options.headers?.Authorization === 'Bearer obnova' ? json( {} ) : json( { error: 'InvalidToken' }, 401 );
			case 'getRecord': {
				const record = repository.get( `${ url.searchParams.get( 'collection' ) }/${ url.searchParams.get( 'rkey' ) }` );
				return record ? json( record ) : json( { error: 'RecordNotFound', message: 'Could not locate record' }, 400 );
			}
			case 'listRecords': { // po dvou, aby se zkoušelo i stránkování
				const all = [ ...repository.entries() ].filter( ( [ path ] ) => path.startsWith( `${ url.searchParams.get( 'collection' ) }/` ) ).map( ( [ , record ] ) => record );
				const from = Number( url.searchParams.get( 'cursor' ) ?? 0 );
				return json( { records: all.slice( from, from + 2 ), ...( from + 2 < all.length ? { cursor: String( from + 2 ) } : {} ) } );
			}
			case 'resolveHandle':
				return url.searchParams.get( 'handle' ) === 'znamy.example.com' ? json( { did: 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz' } ) : json( { error: 'InvalidRequest' }, 400 );
		}
		assert.ok( authorized, `${ name } bez přihlášení` );
		switch ( name ) {
			case 'uploadBlob':
				return json( { blob: { $type: 'blob', ref: { $link: blobCid( body ) }, mimeType: options.headers[ 'Content-Type' ], size: body.length } } );
			case 'putRecord': {
				const old = repository.get( `${ body.collection }/${ body.rkey }` );
				if ( ( old?.cid ?? null ) !== body.swapRecord ) {
					return json( { error: 'InvalidSwap' }, 400 );
				}
				return json( store( body.collection, body.rkey, body.record ) );
			}
			case 'createRecord':
				assert.ok( !repository.has( `${ body.collection }/${ body.rkey }` ), 'druhý příspěvek o stejném článku' );
				return json( store( body.collection, body.rkey, body.record ) );
			case 'deleteRecord':
				repository.delete( `${ body.collection }/${ body.rkey }` );
				return json( {} );
		}
		throw new Error( `neznámá metoda ${ method }` );
	};
	return network;
};

/** spustí skript nad seznamem v dočasné složce */
const publish = async ( network, manifest, { argv = [], password = PASSWORD, files = {} } = {} ) => {
	const root = await mkdtemp( join( tmpdir(), 'bluesky-' ) );
	const output = [];
	const sleeps = [];
	const write = ( kind ) => ( text ) => output.push( `${ kind }: ${ text }` );
	network.manifest = manifest;
	network.calls.length = 0;
	try {
		for ( const [ path, content ] of Object.entries( { ...( manifest ? { [ MANIFEST_FILE ]: JSON.stringify( manifest ) } : {} ), ...files } ) ) {
			await mkdir( dirname( join( root, path ) ), { recursive: true } );
			await writeFile( join( root, path ), content );
		}
		const code = await run( { root, env: { BLUESKY_APP_PASSWORD: password }, argv, fetch: network.fetch, sleep: async ( ms ) => sleeps.push( ms ), now: () => new Date( NOW ), log: write( 'log' ), warn: write( 'warn' ), error: write( 'error' ) } );
		return { code, output: output.join( '\n' ), sleeps };
	} finally {
		await rm( root, { recursive: true, force: true } );
	}
};

const valueOf = ( network, path ) => network.repository.get( path )?.value;
const postsOf = ( network ) => [ ...network.repository.entries() ].filter( ( [ path ] ) => path.startsWith( `${ POST }/` ) ).map( ( [ , record ] ) => record );

test( 'bez seznamu nebo bez hesla nic neudělá a skončí úspěšně', async () => {
	const network = createNetwork();
	assert.equal( ( await publish( network, null ) ).code, 0 );
	const { code, output } = await publish( network, manifestOf( [ article( 1 ) ] ), { password: '' } );
	assert.equal( code, 0 );
	assert.match( output, /^warn: Chybí tajemství repozitáře BLUESKY_APP_PASSWORD/ );
	assert.deepEqual( network.calls, [] );
} );

test( 'neplatný seznam je chyba', async () => {
	for ( const manifest of [ { version: 2 }, manifestOf( [ { ...article( 1 ), url: 'https://jiny.example/clanek/' } ] ), manifestOf( [], { did: 'neco' } ), manifestOf( [], { deleted: [ { id: 1, key: '../x' } ] } ) ] ) {
		const network = createNetwork();
		const { code, output } = await publish( network, manifest );
		assert.equal( code, 1 );
		assert.match( output, /spusťte export z WordPressu znovu/ );
		assert.deepEqual( network.calls, [] );
	}
} );

test( 'první běh: záznam webu a článků, příspěvek jen u článku s announce', async () => {
	const network = createNetwork();
	const old = article( 1 );
	const fresh = article( 2, { announce: true, image: { file: 'obrazky/nový.png', mediaType: 'image/png' }, updatedAt: '2026-12-13T08:00:00Z' } );
	const { code, output } = await publish( network, manifestOf( [ old, fresh ] ), { files: { 'obrazky/nový.png': IMAGE } } );
	assert.equal( code, 0, output );
	assert.deepEqual( valueOf( network, `${ PUBLICATION }/3aaaaaaaaaaaa` ), { $type: PUBLICATION, url: SITE, name: 'Web' } );
	assert.deepEqual( valueOf( network, `${ DOCUMENT }/${ old.key }` ), { $type: DOCUMENT, site: PUBLICATION_URI, path: '/clanek-1/', title: 'Článek 1', description: 'Popis článku.', tags: [ 'Web tech' ], publishedAt: old.publishedAt } );

	const [ post, ...others ] = postsOf( network );
	assert.equal( others.length, 0 );
	assert.equal( post.uri, uriOf( fresh, POST ) );
	const blob = { $type: 'blob', ref: { $link: blobCid( IMAGE ) }, mimeType: 'image/png', size: IMAGE.length };
	const { associatedRefs, ...card } = post.value.embed.external;
	assert.deepEqual( { ...post.value, embed: null }, { $type: POST, text: 'Článek 2', createdAt: NOW, langs: [ 'cs' ], tags: [ 'Web tech' ], embed: null } );
	assert.deepEqual( card, { uri: fresh.url, title: 'Článek 2', description: 'Popis článku.', thumb: blob } );
	assert.deepEqual( associatedRefs.map( ( { uri } ) => uri ), [ uriOf( fresh ), PUBLICATION_URI ] );
	assert.ok( associatedRefs.every( ( { cid } ) => cid ) );

	const document = valueOf( network, `${ DOCUMENT }/${ fresh.key }` );
	assert.deepEqual( document.coverImage, blob );
	assert.equal( document.updatedAt, fresh.updatedAt );
	assert.deepEqual( document.bskyPostRef, { uri: post.uri, cid: post.cid } );
	assert.equal( network.calls.filter( ( name ) => name === 'uploadBlob' ).length, 1 );
	assert.equal( network.calls.at( -1 ), 'deleteSession' );
} );

test( 'opakovaný běh beze změny nic nezapíše ani nenahraje, upravený článek změní jen svůj záznam', async () => {
	const network = createNetwork();
	const files = { 'obrazky/a.png': IMAGE };
	const items = [ article( 1, { announce: true, image: { file: 'obrazky/a.png', mediaType: 'image/png' } } ), article( 2 ) ];
	await publish( network, manifestOf( items ), { files } );
	const { code } = await publish( network, manifestOf( items ), { files } );
	assert.equal( code, 0 );
	assert.deepEqual( network.calls.filter( ( name ) => /^(?:put|create|delete)Record$|^uploadBlob$/.test( name ) ), [] );

	const { output } = await publish( network, manifestOf( [ { ...items[ 0 ], title: 'Nový titulek', tags: [] }, items[ 1 ] ] ), { files } );
	assert.deepEqual( network.calls.filter( ( name ) => /Record$|Blob$/.test( name ) && !/^get/.test( name ) ), [ 'putRecord' ] );
	assert.match( output, /0 nových, 1 upravených, 1 beze změny/ );
	const document = valueOf( network, `${ DOCUMENT }/${ items[ 0 ].key }` );
	assert.equal( document.title, 'Nový titulek' );
	assert.equal( 'tags' in document, false );
	assert.ok( document.bskyPostRef.uri && document.coverImage );
	assert.equal( postsOf( network ).length, 1 );
} );

test( 'cizí pole záznamu zůstanou', async () => {
	const item = article( 1 );
	const network = createNetwork( { records: { [ `${ DOCUMENT }/${ item.key }` ]: { $type: DOCUMENT, site: PUBLICATION_URI, title: 'Starý', publishedAt: item.publishedAt, description: 'Starý popis', labels: { values: [] } } } } );
	await publish( network, manifestOf( [ { ...item, description: '' } ] ) );
	const document = valueOf( network, `${ DOCUMENT }/${ item.key }` );
	assert.deepEqual( document.labels, { values: [] } );
	assert.equal( document.title, 'Článek 1' );
	assert.equal( 'description' in document, false );
} );

test( 'příspěvek je jen jeden, i když zápis záznamu po něm selže', async () => {
	const network = createNetwork();
	const item = article( 1, { announce: true } );
	network.fail = ( name, body ) => ( name === 'putRecord' && body.includes( 'bskyPostRef' ) ? { status: 500, error: 'InternalServerError' } : null );
	const first = await publish( network, manifestOf( [ item ] ) );
	assert.equal( first.code, 1 );
	assert.match( first.output, /error: Bluesky: .*clanek-1.*HTTP 500/ );
	assert.equal( postsOf( network ).length, 1 );

	network.fail = () => null;
	assert.equal( ( await publish( network, manifestOf( [ item ] ) ) ).code, 0 );
	assert.equal( postsOf( network ).length, 1 );
	assert.equal( valueOf( network, `${ DOCUMENT }/${ item.key }` ).bskyPostRef.uri, uriOf( item, POST ) );
} );

test( 'příspěvek, který vlastník smazal, se znovu nepošle', async () => {
	const network = createNetwork();
	const item = article( 1, { announce: true } );
	await publish( network, manifestOf( [ item ] ) );
	network.repository.delete( `${ POST }/${ item.key }` );
	assert.equal( ( await publish( network, manifestOf( [ item ] ) ) ).code, 0 );
	assert.equal( postsOf( network ).length, 0 );
} );

test( 'vlastní příspěvek s odkazem na článek se přiřadí a další se nepošle', async () => {
	const link = ( uri ) => ( { index: { byteStart: 0, byteEnd: 1 }, features: [ { $type: 'app.bsky.richtext.facet#link', uri } ] } );
	const [ card, text, both, replied ] = [ 1, 2, 3, 4 ].map( ( id ) => article( id, { announce: id < 4 } ) );
	const network = createNetwork( { records: {
		[ `${ POST }/pozdejsi` ]: { createdAt: '2026-12-15T00:00:00Z', embed: { external: { uri: card.url } } },
		[ `${ POST }/nahled` ]: { createdAt: '2026-12-14T00:00:00Z', embed: { external: { uri: `${ card.url.slice( 0, -1 ) }?utm_source=x#cast` } } },
		[ `${ POST }/text` ]: { createdAt: '2026-12-14T01:00:00Z', facets: [ link( text.url ), link( 'https://jinde.example/' ) ] },
		[ `${ POST }/vice` ]: { createdAt: '2026-12-14T02:00:00Z', facets: [ link( both.url ), link( text.url ) ] },
		[ `${ POST }/odpoved` ]: { createdAt: '2026-12-14T03:00:00Z', reply: {}, embed: { external: { uri: replied.url } } },
	} } );
	const { code, output } = await publish( network, manifestOf( [ card, text, both, replied ] ) );
	assert.equal( code, 0, output );
	const refOf = ( item ) => valueOf( network, `${ DOCUMENT }/${ item.key }` ).bskyPostRef?.uri ?? null;
	assert.equal( refOf( card ), `at://${ DID }/${ POST }/nahled` );
	assert.equal( refOf( text ), `at://${ DID }/${ POST }/text` );
	assert.equal( refOf( both ), uriOf( both, POST ) ); // příspěvek se dvěma články se nepřiřadí – poslal se nový
	assert.equal( refOf( replied ), null );
	assert.match( output, /příspěvky: 1 nových, 2 vašich/ );
} );

test( 'článek, který web ještě nevydává, příspěvek nedostane a počká se na něj', async () => {
	const item = article( 1, { announce: true } );
	let checks = 0;
	const network = createNetwork( { live: ( path ) => path !== item.path || ++checks > 3 } );
	const waited = await publish( network, manifestOf( [ item ] ) );
	assert.equal( waited.sleeps.length, 3 );
	assert.equal( postsOf( network ).length, 1 );

	const never = createNetwork( { live: ( path ) => path !== item.path } );
	const { code, output, sleeps } = await publish( never, manifestOf( [ item ] ), { argv: [ '--no-wait' ] } );
	assert.equal( code, 0 );
	assert.equal( sleeps.length, 0 );
	assert.match( output, /warn: https:\/\/web\.example\.cz\/clanek-1\/ web ještě nevydává.*příspěvek pošle další běh/ );
	assert.equal( postsOf( never ).length, 0 );
	assert.ok( valueOf( never, `${ DOCUMENT }/${ item.key }` ) );
	never.live = () => true;
	await publish( never, manifestOf( [ item ] ) );
	assert.equal( postsOf( never ).length, 1 );
} );

test( 'za běh nejvýš MAX_NEW_POSTS příspěvků, nejstarší články první', async () => {
	const items = Array.from( { length: MAX_NEW_POSTS + 2 }, ( unused, index ) => article( index + 1, { announce: true } ) ).reverse();
	const network = createNetwork();
	const { output } = await publish( network, manifestOf( items ) );
	assert.equal( postsOf( network ).length, MAX_NEW_POSTS );
	assert.match( output, /warn: Na příspěvek čeká 7 článků/ );
	assert.ok( !valueOf( network, `${ POST }/${ items[ 0 ].key }` ) );
	await publish( network, manifestOf( items ) );
	assert.equal( postsOf( network ).length, items.length );
} );

test( 'příliš velký nebo chybějící obrázek a cesta mimo repozitář: příspěvek bez obrázku', async () => {
	const network = createNetwork();
	const image = ( file ) => ( { file, mediaType: 'image/png' } );
	const items = [ article( 1, { announce: true, image: image( 'velky.png' ) } ), article( 2, { image: image( 'neni.png' ) } ), article( 3, { image: image( '../tajne.png' ) } ) ];
	const { code, output } = await publish( network, manifestOf( items ), { files: { 'velky.png': Buffer.alloc( MAX_IMAGE_BYTES + 1 ) } } );
	assert.equal( code, 0 );
	assert.ok( !network.calls.includes( 'uploadBlob' ) );
	assert.equal( 'thumb' in postsOf( network )[ 0 ].value.embed.external, false );
	assert.match( output, /velky\.png má 1001 kB, Bluesky přijme nejvýš 1000 kB/ );
	assert.match( output, /neni\.png v repozitáři není/ );
	assert.match( output, /\.\.\/tajne\.png v repozitáři není/ );
} );

test( 'smazaný článek: záznam zmizí, příspěvek zůstane a vypíše se jeho adresa; vrácený článek příspěvek nezdvojí', async () => {
	const network = createNetwork();
	const item = article( 1, { announce: true } );
	await publish( network, manifestOf( [ item ] ) );
	const gone = manifestOf( [], { deleted: [ { id: 1, key: item.key } ] } );
	const { code, output } = await publish( network, gone );
	assert.equal( code, 0 );
	assert.equal( valueOf( network, `${ DOCUMENT }/${ item.key }` ), undefined );
	assert.equal( postsOf( network ).length, 1 );
	assert.match( output, new RegExp( `warn: Článek „Článek 1“ na webu už není.*https://bsky\\.app/profile/${ DID }/post/${ item.key }` ) );
	assert.doesNotMatch( ( await publish( network, gone ) ).output, /warn/ );
	await publish( network, manifestOf( [ item ] ) );
	assert.equal( postsOf( network ).length, 1 );
	assert.equal( valueOf( network, `${ DOCUMENT }/${ item.key }` ).bskyPostRef.uri, uriOf( item, POST ) );
} );

test( 'záznamy jiného webu na stejném účtu se nemění', async () => {
	const item = article( 1 );
	const other = { $type: DOCUMENT, site: `at://${ DID }/${ PUBLICATION }/3zzzzzzzzzzzz`, title: 'Jiný web', publishedAt: item.publishedAt };
	const network = createNetwork( { records: { [ `${ DOCUMENT }/3ccccccccccca` ]: other } } );
	await publish( network, manifestOf( [ item ], { deleted: [ { id: 9, key: '3ccccccccccca' } ] } ) );
	assert.deepEqual( valueOf( network, `${ DOCUMENT }/3ccccccccccca` ), other );
} );

test( 'chyby přihlášení: špatné heslo, hlavní heslo účtu, heslo jiného účtu; heslo se nevypíše', async () => {
	const manifest = manifestOf( [ article( 1, { announce: true } ) ] );
	const network = createNetwork();
	const wrong = await publish( network, manifest, { password: 'spatne-heslo' } );
	assert.equal( wrong.code, 1 );
	assert.match( wrong.output, /^error: .*HTTP 401.*heslo aplikace účtu did:plc:.*serveru pds\.example\.net .*https:\/\/bsky\.app\/settings\/app-passwords\./ );
	assert.doesNotMatch( wrong.output, /spatne-heslo/ );

	network.fail = ( name ) => ( name === 'createSession' ? { status: 401, error: 'AuthFactorTokenRequired' } : null );
	assert.match( ( await publish( network, manifest ) ).output, /je hlavní heslo účtu/ );

	const foreign = createNetwork();
	const { fetch } = foreign;
	foreign.fetch = async ( url, options ) => ( String( url ).endsWith( 'createSession' ) ? new Response( JSON.stringify( { did: 'did:plc:jiny', accessJwt: 'pristup' } ) ) : fetch( url, options ) );
	const other = await publish( foreign, manifest );
	assert.equal( other.code, 1 );
	assert.match( other.output, /patří jinému účtu \(did:plc:jiny\)/ );
	assert.equal( foreign.repository.size + network.repository.size, 0 );
} );

test( 'klient ze seznamu určuje odkazy v souhrnu a v nápovědě k heslu; chybějící nebo neplatný = bsky.app', async () => {
	const fresh = article( 1, { announce: true } );
	const link = ( client ) => `${ client }profile/${ DID }/post/${ fresh.key }`;
	for ( const [ client, expected ] of [ [ 'https://wsocial.eu/', 'https://wsocial.eu/' ], [ undefined, 'https://bsky.app/' ], [ 'javascript:alert(1)', 'https://bsky.app/' ], [ 'https://wsocial.eu/cesta', 'https://bsky.app/' ] ] ) {
		const network = createNetwork();
		const manifest = manifestOf( [ fresh ], { client } );
		const { code, output } = await publish( network, manifest );
		assert.equal( code, 0, output );
		assert.ok( output.includes( link( expected ) ), output );
		assert.equal( postsOf( network ).length, 1 );
		assert.ok( ( await publish( network, manifest, { password: '' } ) ).output.includes( `${ expected }settings/app-passwords ` ) );
	}
} );

test( 'omezení počtu požadavků (429) zápisy zastaví a běh skončí chybou', async () => {
	const network = createNetwork( { fail: ( name, body ) => ( name === 'putRecord' && body.includes( DOCUMENT + '"' ) ? { status: 429, error: 'RateLimitExceeded' } : null ) } );
	const { code } = await publish( network, manifestOf( [ article( 1 ), article( 2 ) ] ) );
	assert.equal( code, 1 );
	assert.equal( network.calls.filter( ( name ) => name === 'putRecord' ).length, 2 ); // web a první článek
} );

test( '--dry-run nic nezapíše a heslo nepotřebuje', async () => {
	const network = createNetwork();
	const { code, output } = await publish( network, manifestOf( [ article( 1, { announce: true } ) ] ), { argv: [ '--dry-run' ], password: '' } );
	assert.equal( code, 0 );
	assert.match( output, /poslal by se příspěvek o https:\/\/web\.example\.cz\/clanek-1\// );
	assert.equal( network.repository.size, 0 );
	assert.ok( !network.calls.some( ( name ) => /^(?:create|put|delete|upload)/.test( name ) ) );
} );

test( 'vlastní text: odkazy, štítky a přezdívky mají polohy v bajtech', async () => {
	const network = createNetwork();
	const text = 'Žluťoučký 🐔 článek #webtech, (https://example.com/a_(b)) a @znamy.example.com. @neznamy.example.com #1 a@b.cz';
	await publish( network, manifestOf( [ article( 1, { announce: true, text } ) ] ) );
	const { value } = postsOf( network )[ 0 ];
	assert.equal( value.text, text );
	const bytes = Buffer.from( text );
	assert.deepEqual( value.facets.map( ( { index, features: [ { $type, ...feature } ] } ) => [ bytes.subarray( index.byteStart, index.byteEnd ).toString(), $type.split( '#' )[ 1 ], Object.values( feature )[ 0 ] ] ), [
		[ '#webtech', 'tag', 'webtech' ],
		[ 'https://example.com/a_(b)', 'link', 'https://example.com/a_(b)' ],
		[ '@znamy.example.com', 'mention', 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz' ],
	] );
} );

test( 'pomocné funkce: délka v grafémech, CID, odkaz v závorce', async () => {
	assert.equal( limitText( '👩‍👩‍👧‍👦'.repeat( 3 ), 3 ), '👩‍👩‍👧‍👦'.repeat( 3 ) );
	assert.equal( limitText( 'abcdef', 4 ), 'abc…' );
	assert.equal( blobCid( Buffer.from( 'hello world' ) ), 'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e' ); // CIDv1 raw sha2-256 textu „hello world“
	const [ link ] = await facetsOf( 'viz (https://example.com/).', async () => null );
	assert.deepEqual( link, { index: { byteStart: 5, byteEnd: 25 }, features: [ { $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com/' } ] } );
} );
