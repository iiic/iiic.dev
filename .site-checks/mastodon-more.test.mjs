/**
* [2026-12-17] Testy toho, co umí přihlášení z aplikací pro Mastodon navíc proti prvnímu kroku (mastodon-api.test.mjs):
* přílohy (metadata pryč, části souboru, úklid), push oznámení v obou šifrováních, ankety, úpravy a historie, připnutí,
* naplánování, seznamy, filtry, konverzace, blokování, ztlumení, nahlášení, hledání v příspěvcích. Zázemí (účty, síť, D1,
* bucket R2) je v mastodon-fixture.mjs.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test mastodon-more.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { ACTOR, ALICE, BOB, CIZINEC, NOTES, OBJECT, SITE, T0, create, createBucket, createSite, home, iso, noteBy, skip } from './mastodon-fixture.mjs';
import { CONTENT_TYPE, PUBLIC_AUDIENCE } from '../functions/_lib/activitypub.js';
import { handleDeliverRequest } from '../functions/_lib/activitypub-delivery.js';
import { handleFeaturedRequest, handleNoteRequest } from '../functions/_lib/mastodon-actions.js';
import { KEY_PREFIX, contentTypeOf, handleMediaFileRequest, multipartOf, prepareMedia } from '../functions/_lib/mastodon-media.js';
import { encryptLegacy } from '../functions/_lib/mastodon-notify.js';
import { fromBase64Url, toBase64Url } from '../functions/_lib/webauthn.js';

const BUCKET = 'UPLOADS';
const FOLLOWERS = SITE + '/api/activitypub/followers';

const bytesOf = ( ...parts ) => Buffer.concat( parts.map( ( part ) => Buffer.from( part, typeof part === 'string' ? 'latin1' : undefined ) ) );
const u32 = ( value ) => [ value >>> 24 & 255, value >>> 16 & 255, value >>> 8 & 255, value & 255 ];
const segment = ( marker, ...data ) => { const body = bytesOf( ...data ); return bytesOf( [ 0xFF, marker, body.length + 2 >> 8, body.length + 2 & 255 ], body ); };
const chunk = ( type, ...data ) => { const body = bytesOf( ...data ); return bytesOf( u32( body.length ), type, body, [ 1, 2, 3, 4 ] ); };
const box = ( type, ...data ) => { const body = bytesOf( ...data ); return bytesOf( u32( body.length + 8 ), type, body ); };

/** JPEG 300 × 200 otočený o 90° s polohou, komentářem a pohyblivou fotkou za koncem */
const jpeg = () => bytesOf(
	[ 0xFF, 0xD8 ],
	segment( 0xE0, 'JFIF\0', [ 1, 1, 0, 0, 1, 0, 1, 0, 0 ] ),
	segment( 0xE1, 'Exif\0\0', 'II', [ 42, 0, 8, 0, 0, 0, 2, 0 ], [ 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0 ], [ 0x25, 0x88, 4, 0, 1, 0, 0, 0, 0, 0, 0, 0 ], [ 0, 0, 0, 0 ], 'TAJNE-GPS' ),
	segment( 0xE1, 'http://ns.adobe.com/xap/1.0/\0TAJNE-XMP' ),
	segment( 0xE2, 'ICC_PROFILE\0', [ 1, 1 ], 'BARVY' ),
	segment( 0xFE, 'TAJNE-KOMENTAR' ),
	segment( 0xC0, [ 8, 0, 200, 1, 44, 1, 1, 0x11, 0 ] ),
	segment( 0xDA, [ 1, 1, 0, 0, 63, 0 ] ), [ 1, 2, 0xFF, 0, 3, 0xFF, 0xD0, 4 ],
	[ 0xFF, 0xD9 ], 'TAJNE-VIDEO'
);
const png = () => bytesOf( '\x89PNG\r\n\x1A\n', chunk( 'IHDR', u32( 40 ), u32( 30 ), [ 8, 6, 0, 0, 0 ] ), chunk( 'tEXt', 'Author\0TAJNE' ), chunk( 'eXIf', 'TAJNE' ), chunk( 'IDAT', 'obraz' ), chunk( 'IEND' ), 'TAJNE' );

/** MP4 640 × 360, 5,5 s, s polohou natáčení */
const mp4 = ( ...extra ) => {
	const tkhd = Buffer.alloc( 84 );
	tkhd.writeUInt32BE( 0x10000, 40 ); // a = 1
	tkhd.writeUInt32BE( 640 * 65536, 76 );
	tkhd.writeUInt32BE( 360 * 65536, 80 );
	const mvhd = Buffer.alloc( 100 );
	mvhd.writeUInt32BE( 1000, 12 );
	mvhd.writeUInt32BE( 5500, 16 );
	return bytesOf( box( 'ftyp', 'isom', u32( 0 ), 'isom' ), box( 'moov', box( 'mvhd', mvhd ), box( 'trak', box( 'tkhd', tkhd ) ), box( 'udta', 'TAJNE+50.08+014.42/' ) ), box( 'mdat', 'obraz a zvuk' ), ...extra );
};

/** Cizí sledující */
const followedBy = ( state, remote ) => state.receive( remote, { id: remote.document.id + '#f', type: 'Follow', actor: remote.document.id, object: ACTOR } );

/** Dokument poznámky z její adresy, jak ho dostane jiný server */
const noteAt = async ( state, id, accept = CONTENT_TYPE ) => state.call( handleNoteRequest, new Request( NOTES + id, { headers: { Accept: accept } } ), { id } );

const sent = ( state, type ) => state.network.posts.filter( ( post ) => post.body.type === type );
const uris = ( statuses ) => statuses.map( ( status ) => status.uri );

// -----------------------------------------------------------------------------------------------------------------------------
// Přílohy

test( 'soubory: typ podle obsahu, metadata pryč, rozměry', () => {
	const jpg = prepareMedia( jpeg(), contentTypeOf( jpeg() ) );
	assert.deepEqual( [ jpg.width, jpg.height ], [ 200, 300 ], 'rozměry po otočení' );
	const text = Buffer.from( jpg.bytes ).toString( 'latin1' );
	assert.ok( !text.includes( 'TAJNE' ) && text.includes( 'ICC_PROFILE' ) && text.includes( 'JFIF' ) );
	assert.ok( text.includes( '\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06' ), 'otočení zůstalo' );
	assert.ok( text.endsWith( '\x01\x02\xFF\x00\x03\xFF\xD0\x04\xFF\xD9' ) );
	assert.deepEqual( prepareMedia( jpg.bytes, 'image/jpeg' ).bytes, jpg.bytes, 'podruhé už není co čistit' );

	const picture = prepareMedia( png(), contentTypeOf( png() ) );
	assert.deepEqual( [ picture.width, picture.height, Buffer.from( picture.bytes ).includes( 'TAJNE' ), Buffer.from( picture.bytes ).includes( 'obraz' ) ], [ 40, 30, false, true ] );

	const webpChunk = ( type, data ) => bytesOf( type, u32( data.length ).reverse(), data, data.length % 2 ? [ 0 ] : [] );
	const webp = bytesOf( 'RIFF', [ 0, 0, 0, 0 ], 'WEBP', webpChunk( 'VP8X', [ 0x0C, 0, 0, 0, 63, 0, 0, 31, 0, 0 ] ), webpChunk( 'VP8 ', Array( 12 ).fill( 7 ) ), webpChunk( 'EXIF', bytesOf( 'TAJNE' ) ), webpChunk( 'XMP ', bytesOf( 'TAJNE!' ) ) );
	const cleaned = Buffer.from( prepareMedia( webp, contentTypeOf( webp ) ).bytes );
	assert.deepEqual( [ cleaned.includes( 'TAJNE' ), cleaned[ 20 ], cleaned.readUInt32LE( 4 ) ], [ false, 0, cleaned.length - 8 ] );
	assert.deepEqual( [ prepareMedia( webp, 'image/webp' ).width, prepareMedia( webp, 'image/webp' ).height ], [ 64, 32 ] );

	const movie = prepareMedia( new Uint8Array( mp4() ), contentTypeOf( mp4() ) );
	assert.deepEqual( [ movie.width, movie.height, movie.duration, movie.bytes.length, Buffer.from( movie.bytes ).includes( 'TAJNE' ), Buffer.from( movie.bytes ).includes( 'obraz a zvuk' ) ], [ 640, 360, 5.5, mp4().length, false, true ] );

	assert.equal( contentTypeOf( bytesOf( '<svg xmlns="http://www.w3.org/2000/svg">' ) ), '' );
	assert.equal( contentTypeOf( bytesOf( '<!DOCTYPE html>' ), 'image/png' ), '', 'hlavička nerozhoduje' );
	assert.equal( contentTypeOf( box( 'ftyp', 'heic' ) ), '' );
	for ( const broken of [ jpeg().subarray( 0, 30 ), png().subarray( 0, 50 ), bytesOf( [ 0xFF, 0xD8, 0xFF, 0xE1, 0xFF, 0xFF ], 'x' ) ] ) {
		assert.throws( () => prepareMedia( broken, contentTypeOf( broken ) ) );
	}
	const started = performance.now();
	prepareMedia( new Uint8Array( bytesOf( box( 'ftyp', 'isom' ), box( 'moov', Buffer.alloc( 500000, box( 'free' ) ) ) ) ), 'video/mp4' );
	assert.ok( performance.now() - started < 1000 );
} );

test( 'multipart: části jako pohledy do těla', () => {
	const body = new Uint8Array( bytesOf( '--hranice\r\nContent-Disposition: form-data; name="description"\r\n\r\nKo\xC4\x8Dka\r\n--hranice\r\nContent-Disposition: form-data; name="file"; filename="a;b.png"\r\nContent-Type: image/png\r\n\r\n\r\n--hranic\r\n\r\n--hranice--\r\n' ) );
	const parts = multipartOf( body, 'multipart/form-data; boundary="hranice"' );
	assert.deepEqual( parts.map( ( part ) => [ part.name, part.file, part.contentType, Buffer.from( part.bytes ).toString( 'utf8' ) ] ), [ [ 'description', false, '', 'Kočka' ], [ 'file', true, 'image/png', '\r\n--hranic\r\n' ] ] );
	assert.equal( parts[ 1 ].bytes.buffer, body.buffer );
	assert.throws( () => multipartOf( body, 'application/json' ) );
} );

test( 'příspěvek s obrázkem: nahrání, popis, zveřejnění, soubor po částech, smazání a úklid', { skip }, async () => {
	const bucket = createBucket();
	const state = await createSite( { [ BUCKET ]: bucket } );
	await state.login();
	await followedBy( state, CIZINEC );
	const { configuration } = await state.api( 'GET', 'v2/instance' );
	assert.deepEqual( [ configuration.statuses.max_media_attachments, configuration.media_attachments.supported_mime_types.includes( 'image/jpeg' ), configuration.polls.max_options ], [ 4, true, 4 ] );

	const uploaded = await state.upload( jpeg(), 'image/jpeg', { description: ' Kočka na střeše ', focus: '0.5,-0.25' } );
	assert.deepEqual( [ uploaded.type, uploaded.description, uploaded.meta.original.width, uploaded.meta.original.height, uploaded.meta.focus ], [ 'image', 'Kočka na střeše', 200, 300, { x: 0.5, y: -0.25 } ] );
	assert.match( uploaded.url, /^https:\/\/web\.example\.cz\/api\/activitypub\/media\/[0-9a-f-]{36}\.jpg$/ );
	assert.ok( ![ ...bucket.objects.values() ][ 0 ].bytes.includes( 'TAJNE' ) );
	assert.equal( ( await state.api( 'PUT', `v1/media/${ uploaded.id }`, { description: 'Kočka' } ) ).description, 'Kočka' );
	assert.equal( ( await state.api( 'GET', `v1/media/${ uploaded.id }` ) ).description, 'Kočka' );
	let started = performance.now(); // [2026-12-26] výraz se dvěma způsoby, jak přečíst číslo, trval u řady nul úměrně druhé mocnině délky (našel CodeQL)
	assert.equal( ( await state.api( 'PUT', `v1/media/${ uploaded.id }`, { focus: '0'.repeat( 90000 ) } ) ).meta.focus, undefined );
	assert.ok( performance.now() - started < 1000, `focus: ${ Math.round( performance.now() - started ) } ms` );
	assert.deepEqual( ( await state.api( 'PUT', `v1/media/${ uploaded.id }`, { focus: ' .5 , -0.25 ' } ) ).meta.focus, { x: 0.5, y: -0.25 } );
	await state.upload( bytesOf( '<svg xmlns="http://www.w3.org/2000/svg"/>' ), 'image/svg+xml', {}, 422 );
	await state.upload( jpeg().subarray( 0, 40 ), 'image/jpeg', {}, 422 );
	assert.equal( bucket.objects.size, 1 );

	state.network.posts.length = 0;
	const status = await state.api( 'POST', 'v1/statuses', { status: '', media_ids: [ uploaded.id ] } );
	assert.deepEqual( [ status.media_attachments[ 0 ].id, status.media_attachments[ 0 ].description, status.content ], [ uploaded.id, 'Kočka', '' ] );
	const { object } = sent( state, 'Create' )[ 0 ].body;
	const { type, mediaType, url, name, width, height, focalPoint } = object.attachment[ 0 ];
	assert.deepEqual( [ type, mediaType, url, name, width, height, focalPoint ], [ 'Image', 'image/jpeg', uploaded.url, 'Kočka', 200, 300, [ 0.5, -0.25 ] ].map( ( value, index ) => index === 0 ? type : value ) );
	assert.ok( [ 'Image', 'Document' ].includes( type ) );
	assert.equal( ( await state.api( 'GET', `v1/accounts/${ status.account.id }/statuses?only_media=true` ) ).length, 1 );
	const page = await noteAt( state, status.id, 'text/html' );
	assert.match( page.headers.get( 'Content-Security-Policy' ), /img-src 'self'/ );
	assert.match( await page.text(), new RegExp( `<img[^>]+src="${ uploaded.url }"[^>]+alt="Kočka"` ) );

	// stejná příloha podruhé, jiná kombinace
	await state.api( 'POST', 'v1/statuses', { status: 'x', media_ids: [ uploaded.id ] }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'x', media_ids: [ '12345' ] }, 422 );
	const video = await state.upload( mp4(), 'video/mp4' );
	assert.deepEqual( [ video.type, video.meta.original.duration ?? video.meta.duration ], [ 'video', 5.5 ] );
	const picture = await state.upload( png(), 'image/png' );
	await state.api( 'POST', 'v1/statuses', { status: 'x', media_ids: [ video.id, picture.id ] }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'x', media_ids: [ picture.id ], poll: { options: [ 'a', 'b' ], expires_in: 300 } }, 422 );

	// soubor
	const file = uploaded.url.split( '/' ).pop();
	const read = ( headers = {}, method = 'GET', name = file ) => state.call( handleMediaFileRequest, new Request( `${ SITE }/api/activitypub/media/${ name }`, { method, headers } ), { file: name } );
	const whole = await read();
	const content = Buffer.from( await whole.arrayBuffer() );
	assert.deepEqual( [ whole.status, whole.headers.get( 'Content-Type' ), whole.headers.get( 'X-Content-Type-Options' ), Number( whole.headers.get( 'Content-Length' ) ) ], [ 200, 'image/jpeg', 'nosniff', content.length ] );
	for ( const [ range, start, end ] of [ [ 'bytes=0-9', 0, 10 ], [ 'bytes=10-', 10, content.length ], [ 'bytes=-5', content.length - 5, content.length ] ] ) {
		const part = await read( { Range: range } );
		assert.deepEqual( [ part.status, part.headers.get( 'Content-Range' ) ], [ 206, `bytes ${ start }-${ end - 1 }/${ content.length }` ] );
		assert.deepEqual( Buffer.from( await part.arrayBuffer() ), content.subarray( start, end ) );
	}
	assert.equal( ( await read( { Range: 'bytes=99999-' } ) ).status, 416 );
	assert.equal( ( await read( { 'If-None-Match': whole.headers.get( 'ETag' ) } ) ).status, 304 );
	assert.equal( ( await read( {}, 'HEAD' ) ).status, 200 );
	assert.equal( ( await read( {}, 'POST' ) ).status, 405 );
	assert.equal( ( await read( {}, 'GET', '..%2Fclanky%2Fa.jpg' ) ).status, 404 );

	// smazat a přepsat: příloha zůstane, dokud neproběhne úklid
	await state.api( 'DELETE', `v1/media/${ uploaded.id }`, null, 422 );
	const deleted = await state.api( 'DELETE', `v1/statuses/${ status.id }` );
	assert.equal( deleted.media_attachments[ 0 ].id, uploaded.id );
	const again = await state.api( 'POST', 'v1/statuses', { status: 'znovu', media_ids: [ uploaded.id ] } );
	const deliver = () => state.call( handleDeliverRequest, new Request( SITE + '/api/activitypub/deliver', { method: 'POST', headers: { Authorization: 'Bearer token-rozesilani' } } ) );
	state.now += 2 * 86400;
	assert.equal( ( await deliver() ).status, 200 );
	assert.deepEqual( [ ...bucket.objects.keys() ], [ KEY_PREFIX + file ], 'nepoužité soubory pryč, použitý zůstal' );
	await state.api( 'DELETE', `v1/statuses/${ again.id }?delete_media=true` );
	assert.equal( bucket.objects.size, 0 );
} );

test( 'bez bucketu R2 web soubory nepřijímá', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const { configuration } = await state.api( 'GET', 'v2/instance' );
	assert.deepEqual( [ configuration.statuses.max_media_attachments, configuration.media_attachments.supported_mime_types ], [ 0, [] ] );
	assert.match( ( await state.upload( jpeg(), 'image/jpeg', {}, 422 ) ).error, /R2/ );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Push

const hkdf = ( salt, key, info, length ) => {
	const pseudo = createHmac( 'sha256', salt ).update( key ).digest();
	return createHmac( 'sha256', pseudo ).update( bytesOf( info, [ 1 ] ) ).digest().subarray( 0, length );
};
const decrypt = ( key, iv, data ) => {
	const decipher = createDecipheriv( 'aes-128-gcm', key, iv );
	decipher.setAuthTag( data.subarray( -16 ) );
	return Buffer.concat( [ decipher.update( data.subarray( 0, -16 ) ), decipher.final() ] );
};

/** Telefon: klíče odběru a rozšifrování zprávy v obou kódováních (RFC 8188 + 8291, draft-ietf-webpush-encryption-04) */
const createPhone = () => {
	const keys = createECDH( 'prime256v1' );
	keys.generateKeys();
	const auth = Buffer.from( 'tajemstvi-telefo' );
	const p256dh = keys.getPublicKey();
	return {
		subscription: { p256dh: toBase64Url( p256dh ), auth: toBase64Url( auth ) },
		read: ( { headers, body } ) => {
			const data = Buffer.from( body );
			if ( headers.get( 'Content-Encoding' ) === 'aesgcm' ) {
				const salt = fromBase64Url( /salt=([\w-]+)/.exec( headers.get( 'Encryption' ) )[ 1 ] );
				const sender = Buffer.from( fromBase64Url( /dh=([\w-]+)/.exec( headers.get( 'Crypto-Key' ) )[ 1 ] ) );
				const input = hkdf( auth, keys.computeSecret( sender ), 'Content-Encoding: auth\0', 32 );
				const context = bytesOf( 'P-256\0', [ 0, 65 ], p256dh, [ 0, 65 ], sender );
				const plain = decrypt( hkdf( salt, input, bytesOf( 'Content-Encoding: aesgcm\0', context ), 16 ), hkdf( salt, input, bytesOf( 'Content-Encoding: nonce\0', context ), 12 ), data );
				return JSON.parse( plain.subarray( 2 + plain.readUInt16BE( 0 ) ) );
			}
			assert.equal( headers.get( 'Content-Encoding' ), 'aes128gcm' );
			const salt = data.subarray( 0, 16 );
			const sender = data.subarray( 21, 21 + data[ 20 ] );
			const input = hkdf( auth, keys.computeSecret( sender ), bytesOf( 'WebPush: info\0', p256dh, sender ), 32 );
			const plain = decrypt( hkdf( salt, input, 'Content-Encoding: aes128gcm\0', 16 ), hkdf( salt, input, 'Content-Encoding: nonce\0', 12 ), data.subarray( 21 + data[ 20 ] ) );
			return JSON.parse( plain.subarray( 0, plain.lastIndexOf( 2 ) ) );
		},
	};
};

test( 'starší šifrování push (aesgcm) podle příkladu z draft-ietf-webpush-encryption-04', async () => {
	const pair = ( privateKey ) => {
		const ecdh = createECDH( 'prime256v1' );
		ecdh.setPrivateKey( Buffer.from( fromBase64Url( privateKey ) ) );
		return ecdh;
	};
	const sender = pair( 'nCScek-QpEjmOOlT-rQ38nZzvdPlqa00Zy0i6m2OJvY' );
	const publicKey = sender.getPublicKey();
	const jwk = { kty: 'EC', crv: 'P-256', x: toBase64Url( publicKey.subarray( 1, 33 ) ), y: toBase64Url( publicKey.subarray( 33 ) ) };
	const algorithm = { name: 'ECDH', namedCurve: 'P-256' };
	const encrypted = await encryptLegacy( new TextEncoder().encode( 'I am the walrus' ), 'BCEkBjzL8Z3C-oi2Q7oE5t2Np-p7osjGLg93qUP0wvqRT21EEWyf0cQDQcakQMqz4hQKYOQ3il2nNZct4HgAUQU', 'R29vIGdvbyBnJyBqb29iIQ', {
		salt: fromBase64Url( 'lngarbyKfMoi9Z75xYXmkg' ),
		keyPair: { publicKey: await crypto.subtle.importKey( 'jwk', jwk, algorithm, true, [] ), privateKey: await crypto.subtle.importKey( 'jwk', { ...jwk, d: 'nCScek-QpEjmOOlT-rQ38nZzvdPlqa00Zy0i6m2OJvY' }, algorithm, true, [ 'deriveBits' ] ) },
	} );
	assert.equal( toBase64Url( encrypted.body ), '6nqAQUME8hNqw5J3kl8cpVVJylXKYqZOeseZG8UueKpA' );
} );

test( 'push: odběr, obě šifrování, podpis VAPID, druhy a od koho, neplatný odběr', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const { network } = state;
	const phone = createPhone();
	await state.api( 'GET', 'v1/push/subscription', null, 404 );
	const subscribe = ( endpoint, alerts = { mention: true, favourite: true, follow: true, poll: true, status: true }, extra = {} ) => state.api( 'POST', 'v1/push/subscription', { subscription: { endpoint, keys: phone.subscription, ...extra }, data: { alerts, policy: 'all' } } );
	await state.api( 'POST', 'v1/push/subscription', { subscription: { endpoint: 'http://push.example/x', keys: phone.subscription } }, 422 );
	await state.api( 'POST', 'v1/push/subscription', { subscription: { endpoint: 'https://push.example/x', keys: { p256dh: 'x', auth: 'y' } } }, 422 );
	const subscription = await subscribe( 'https://push.example/odber' );
	assert.deepEqual( [ subscription.endpoint, subscription.alerts.mention, subscription.alerts.reblog, subscription.policy ], [ 'https://push.example/odber', true, false, 'all' ] );
	assert.equal( subscription.server_key, ( await state.api( 'GET', 'v2/instance' ) ).configuration.vapid.public_key );
	assert.equal( subscription.server_key, ( await state.api( 'GET', 'v1/apps/verify_credentials' ) ).vapid_key );
	assert.equal( fromBase64Url( subscription.server_key ).length, 65 );

	const mention = ( number ) => create( ALICE, noteBy( ALICE, number, { to: [ ACTOR ], cc: [], mentions: [ ACTOR ], content: '<p>Ahoj &amp; <b>díky</b></p>' } ) );
	await state.receive( ALICE, mention( 1 ) );
	assert.equal( network.pushes.length, 1 );
	const [ legacy ] = network.pushes;
	assert.equal( legacy.headers.get( 'Content-Encoding' ), 'aesgcm' );
	const message = phone.read( legacy );
	const [ notification ] = await state.api( 'GET', 'v1/notifications' );
	assert.deepEqual( message, { access_token: state.token, preferred_locale: 'cs', notification_id: Number( notification.id ), notification_type: 'mention', icon: 'https://mastodon.example/avatars/alice.png', title: 'Alice vás zmiňuje', body: 'Ahoj & díky' } );

	// podpis VAPID
	const jwt = /^WebPush (\S+)$/.exec( legacy.headers.get( 'Authorization' ) )[ 1 ];
	const [ head, claims, signature ] = jwt.split( '.' );
	const key = Buffer.from( fromBase64Url( subscription.server_key ) );
	assert.ok( verify( 'sha256', Buffer.from( `${ head }.${ claims }` ), { key: createPublicKey( { key: { kty: 'EC', crv: 'P-256', x: toBase64Url( key.subarray( 1, 33 ) ), y: toBase64Url( key.subarray( 33 ) ) }, format: 'jwk' } ), dsaEncoding: 'ieee-p1363' }, fromBase64Url( signature ) ) );
	assert.equal( JSON.parse( Buffer.from( fromBase64Url( claims ) ) ).aud, 'https://push.example' );
	assert.ok( !JSON.stringify( state.rows( 'SELECT * FROM ap_push' ) ).includes( state.token ) && !JSON.stringify( state.rows( 'SELECT * FROM ap_state' ) ).includes( '"d"' ), 'token ani soukromý klíč nejsou v D1 čitelné' );

	// stejná zpráva podruhé = nic; jen zapnuté druhy
	await state.receive( ALICE, mention( 1 ) );
	assert.equal( network.pushes.length, 1 );
	const own = await state.api( 'POST', 'v1/statuses', { status: 'Nová' } );
	await state.receive( ALICE, { id: ALICE.document.id + '#b', type: 'Announce', actor: ALICE.document.id, object: own.uri, to: [ PUBLIC_AUDIENCE ] } );
	assert.equal( network.pushes.length, 1, 'sdílení má aplikace vypnuté' );
	const changed = await state.api( 'PUT', 'v1/push/subscription', { data: { alerts: { mention: true }, policy: 'followed' } } );
	assert.deepEqual( [ changed.alerts.favourite, changed.policy ], [ false, 'followed' ] );
	await state.receive( ALICE, mention( 2 ) );
	assert.equal( network.pushes.length, 1, 'jen od sledovaných' );

	// standardní šifrování; Apple jen s ním
	await subscribe( 'https://push.example/novy', undefined, { standard: true } );
	await state.receive( ALICE, mention( 3 ) );
	assert.equal( network.pushes[ 1 ].headers.get( 'Content-Encoding' ), 'aes128gcm' );
	assert.equal( phone.read( network.pushes[ 1 ] ).body, 'Ahoj & díky' );
	assert.match( network.pushes[ 1 ].headers.get( 'Authorization' ), /^vapid t=\S+, k=/ );
	await subscribe( 'https://web.push.apple.com/odber' );
	await state.receive( ALICE, mention( 4 ) );
	assert.equal( network.pushes[ 2 ].headers.get( 'Content-Encoding' ), 'aes128gcm' );
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_push' )[ 0 ].total, 1, 'jedna aplikace = jeden odběr' );

	// chyba služby se zkouší dál, zrušený odběr zmizí
	network.status = 500;
	await state.receive( ALICE, mention( 5 ) );
	assert.equal( state.rows( 'SELECT failures FROM ap_push' )[ 0 ].failures, 1 );
	network.status = 410;
	await state.receive( ALICE, mention( 6 ) );
	await state.api( 'GET', 'v1/push/subscription', null, 404 );
	network.status = 201;
	await subscribe( 'https://push.example/odber' );
	await state.api( 'DELETE', 'v1/push/subscription' );
	await state.api( 'GET', 'v1/push/subscription', null, 404 );

	// token bez oprávnění push
	await state.login( 'read write' );
	await state.api( 'GET', 'v1/push/subscription', null, 403 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení

test( 'zvonek u účtu, ztlumené vlákno, úprava sdíleného příspěvku s historií', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const account = await state.follow( ALICE );
	assert.equal( ( await state.api( 'POST', `v1/accounts/${ account.id }/follow`, { notify: true } ) ).notifying, true );
	const note = noteBy( ALICE, 1 );
	await state.receive( ALICE, create( ALICE, note ) );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 2, { replyTo: CIZINEC.document.id + '/statuses/9' } ) ) );
	const [ status, ...others ] = await state.api( 'GET', 'v1/notifications' );
	assert.deepEqual( [ status.type, status.status.uri, others.length ], [ 'status', note.id, 0 ], 'odpovědi jiným ne' );
	assert.equal( ( await state.api( 'POST', `v1/accounts/${ account.id }/follow`, { reblogs: false } ) ).notifying, true, 'zvonek bez notify v požadavku zůstal' );

	// úprava: historie a oznámení, když ho web sdílí; nový počet hlasů nic
	await state.api( 'POST', `v1/statuses/${ status.status.id }/reblog` );
	const update = ( extra ) => state.receive( ALICE, { id: `${ note.id }#updates/${ extra.updated }`, type: 'Update', actor: ALICE.document.id, object: { ...note, ...extra } } );
	await update( { updated: iso( T0 - 20 ), content: '<p>Opravená</p>', contentMap: undefined } );
	const [ edited ] = await state.api( 'GET', 'v1/notifications' );
	assert.deepEqual( [ edited.type, edited.status.content, edited.status.edited_at ], [ 'update', '<p>Opravená</p>', iso( T0 - 20 ) ] );
	const history = await state.api( 'GET', `v1/statuses/${ status.status.id }/history` );
	assert.deepEqual( history.map( ( version ) => [ version.content, version.created_at ] ), [ [ '<p>Zpráva 1</p>', iso( T0 - 100 ) ], [ '<p>Opravená</p>', iso( T0 - 20 ) ] ] );
	await update( { updated: iso( T0 - 10 ), content: '<p>Opravená</p>', contentMap: undefined } );
	assert.equal( ( await state.api( 'GET', `v1/statuses/${ status.status.id }/history` ) ).length, 2 );

	// ztlumené vlákno: oznámení z něj (i z nových odpovědí) se neukazují
	const own = await state.api( 'POST', 'v1/statuses', { status: 'Vlákno' } );
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ own.id }/mute` ) ).muted, true );
	const reply = noteBy( BOB, 1, { replyTo: own.uri, mentions: [ ACTOR ] } );
	await state.receive( BOB, create( BOB, reply ) );
	await state.receive( BOB, create( BOB, noteBy( BOB, 2, { replyTo: reply.id, mentions: [ ACTOR ] } ) ) );
	assert.equal( ( await state.api( 'GET', 'v1/notifications?types[]=mention' ) ).length, 0 );
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ own.id }/unmute` ) ).muted, false );
	assert.equal( ( await state.api( 'GET', 'v1/notifications?types[]=mention' ) ).length, 2 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Ankety

test( 'vlastní anketa: zveřejnění, hlasy ostatních, konec s oznámením a konečnými počty', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await followedBy( state, CIZINEC );
	state.network.posts.length = 0;
	for ( const poll of [ { options: [ 'a' ], expires_in: 300 }, { options: [ 'a', 'a' ], expires_in: 300 }, { options: [ 'a', 'b' ], expires_in: 5 }, { options: [ 'a', 'b', 'c', 'd', 'e' ], expires_in: 300 }, { options: [ 'a', 'x'.repeat( 51 ) ], expires_in: 300 } ] ) {
		await state.api( 'POST', 'v1/statuses', { status: 'x', poll }, 422 );
	}
	const form = new URLSearchParams( [ [ 'status', 'Pivo, nebo víno?' ], [ 'poll[options][]', 'Pivo' ], [ 'poll[options][]', 'Víno' ], [ 'poll[expires_in]', '3600' ], [ 'poll[hide_totals]', 'true' ] ] );
	const status = await ( await state.raw( 'POST', 'v1/statuses', { body: form } ) ).json();
	assert.deepEqual( [ status.poll.options.map( ( option ) => option.title ), status.poll.multiple, status.poll.expired, status.poll.voted, status.poll.own_votes, status.poll.expires_at ], [ [ 'Pivo', 'Víno' ], false, false, true, [], iso( T0 + 3600 ) ] );
	assert.equal( status.poll.options[ 0 ].votes_count, null, 'skryté počty' );
	const question = sent( state, 'Create' )[ 0 ].body.object;
	assert.deepEqual( [ question.type, question.oneOf.map( ( option ) => [ option.type, option.name, option.replies.totalItems ] ), question.endTime, question.votersCount ], [ 'Question', [ [ 'Note', 'Pivo', 0 ], [ 'Note', 'Víno', 0 ] ], iso( T0 + 3600 ), 0 ] );
	assert.ok( JSON.stringify( sent( state, 'Create' )[ 0 ].body[ '@context' ] ).includes( 'votersCount' ) );

	// hlasy
	const voting = ( remote, name ) => ( { id: `${ remote.document.id }#votes/${ name }/activity`, type: 'Create', actor: remote.document.id, to: [ ACTOR ], object: { id: `${ remote.document.id }#votes/${ name }`, type: 'Note', name, attributedTo: remote.document.id, to: [ ACTOR ], inReplyTo: status.uri } } );
	await state.receive( ALICE, voting( ALICE, 'Pivo' ) );
	await state.receive( ALICE, voting( ALICE, 'Víno' ) ); // jen jedna možnost
	await state.receive( BOB, voting( BOB, 'Víno' ) );
	await state.receive( CIZINEC, voting( CIZINEC, 'Rum' ) );
	assert.deepEqual( state.rows( 'SELECT actor, choice FROM ap_poll_votes ORDER BY choice' ), [ { actor: ALICE.document.id, choice: 0 }, { actor: BOB.document.id, choice: 1 } ] );
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_interactions WHERE actor = ?', ALICE.document.id )[ 0 ].total, 0, 'hlas není odpověď' );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).filter( ( item ) => item.type !== 'follow' ).length, 0 );
	assert.deepEqual( [ ( await state.api( 'GET', `v1/polls/${ status.id }` ) ).votes_count ], [ 2 ] );
	await state.api( 'POST', `v1/polls/${ status.id }/votes`, { choices: [ 0 ] }, 422 );

	// konec: provede ho první volání po čase
	state.network.posts.length = 0;
	state.now += 3601;
	await state.receive( CIZINEC, voting( CIZINEC, 'Pivo' ) );
	const [ notification ] = await state.api( 'GET', 'v1/notifications' );
	assert.deepEqual( [ notification.type, notification.account.acct, notification.status.poll.expired, notification.status.poll.options.map( ( option ) => option.votes_count ), notification.status.poll.voters_count ], [ 'poll', 'web', true, [ 1, 1 ], 2 ] );
	const final = sent( state, 'Update' );
	assert.deepEqual( final[ 0 ].body.object.oneOf.map( ( option ) => option.replies.totalItems ), [ 1, 1 ] );
	assert.deepEqual( final.map( ( post ) => post.url ).sort(), [ ALICE.document.endpoints.sharedInbox, BOB.document.inbox, CIZINEC.document.endpoints.sharedInbox ].sort(), 'konečné počty dostanou sledující i kdo hlasoval' );
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_scheduled' )[ 0 ].total, 0 );
} );

test( 'cizí anketa: hlasování, nové počty, oznámení o konci', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const question = ( red, blue, extra = {} ) => noteBy( ALICE, 5, { type: 'Question', anyOf: [ { type: 'Note', name: 'Červená', replies: { type: 'Collection', totalItems: red } }, { type: 'Note', name: 'Modrá', replies: { type: 'Collection', totalItems: blue } } ], votersCount: red + blue, endTime: iso( T0 + 600 ), ...extra } );
	await state.receive( ALICE, create( ALICE, question( 3, 4 ) ) );
	const [ status ] = await home( state );
	assert.deepEqual( [ status.poll.multiple, status.poll.voted, status.poll.options.map( ( option ) => option.votes_count ) ], [ true, false, [ 3, 4 ] ] );
	await state.api( 'POST', `v1/polls/${ status.poll.id }/votes`, { choices: [ 7 ] }, 422 );
	await state.api( 'POST', `v1/polls/${ status.poll.id }/votes`, { choices: [] }, 422 );
	state.network.posts.length = 0;
	const voted = await ( await state.raw( 'POST', `v1/polls/${ status.poll.id }/votes`, { body: new URLSearchParams( [ [ 'choices[]', '0' ], [ 'choices[]', '1' ] ] ) } ) ).json();
	assert.deepEqual( [ voted.voted, voted.own_votes, voted.options.map( ( option ) => option.votes_count ), voted.voters_count ], [ true, [ 0, 1 ], [ 4, 5 ], 8 ] );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.type, post.body.object.name, post.body.object.inReplyTo, post.body.object.content ] ).sort( ( a, b ) => a[ 2 ].localeCompare( b[ 2 ], 'cs' ) ), [ 'Červená', 'Modrá' ].map( ( name ) => [ ALICE.document.inbox, 'Create', name, status.uri, undefined ] ) );
	await state.api( 'POST', `v1/polls/${ status.poll.id }/votes`, { choices: [ 0 ] }, 422 );
	state.network.documents.set( status.uri, question( 10, 20 ) );
	assert.deepEqual( ( await state.api( 'GET', `v1/polls/${ status.poll.id }` ) ).options.map( ( option ) => option.votes_count ), [ 10, 20 ] );

	state.now += 700;
	await state.api( 'GET', 'v1/notifications' ); // první volání po konci ho na pozadí zpracuje
	const [ notification ] = await state.api( 'GET', 'v1/notifications' );
	assert.deepEqual( [ notification.type, notification.account.acct, notification.status.poll.expired ], [ 'poll', 'alice@mastodon.example', true ] );
	await state.api( 'POST', `v1/polls/${ status.poll.id }/votes`, { choices: [ 0 ] }, 422 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Úpravy, připnutí, naplánování

test( 'úprava vlastního příspěvku: Update, historie, přílohy a jejich popisy', { skip }, async () => {
	const state = await createSite( { [ BUCKET ]: createBucket() } );
	await state.login();
	await followedBy( state, CIZINEC );
	const [ first, second ] = [ await state.upload( png(), 'image/png', { description: 'První' } ), await state.upload( jpeg(), 'image/jpeg' ) ];
	const status = await state.api( 'POST', 'v1/statuses', { status: 'Původní @alice@mastodon.example', media_ids: [ first.id ], language: 'cs' } );
	state.network.posts.length = 0;
	state.now += 60;
	const edited = await state.api( 'PUT', `v1/statuses/${ status.id }`, { status: 'Nový text', spoiler_text: 'Pozor', media_ids: [ second.id, first.id ], media_attributes: [ { id: first.id, description: 'Jiný popis' } ] } );
	assert.deepEqual( [ edited.id, edited.content, edited.spoiler_text, edited.edited_at, edited.language, edited.media_attachments.map( ( item ) => [ item.id, item.description ] ) ], [ status.id, '<p>Nový text</p>', 'Pozor', iso( T0 + 60 ), 'cs', [ [ second.id, null ], [ first.id, 'Jiný popis' ] ] ] );
	const update = sent( state, 'Update' );
	assert.deepEqual( [ update[ 0 ].body.object.id, update[ 0 ].body.object.updated, update[ 0 ].body.object.published ], [ status.uri, iso( T0 + 60 ), status.created_at ] );
	assert.deepEqual( update.map( ( post ) => post.url ).sort(), [ ALICE.document.endpoints.sharedInbox, CIZINEC.document.endpoints.sharedInbox ], 'i dřív zmíněný' );
	const history = await state.api( 'GET', `v1/statuses/${ status.id }/history` );
	assert.deepEqual( history.map( ( version ) => [ /Původní/.test( version.content ), version.spoiler_text, version.created_at, version.media_attachments.length ] ), [ [ true, '', status.created_at, 1 ], [ false, 'Pozor', iso( T0 + 60 ), 2 ] ] );
	assert.deepEqual( await ( await noteAt( state, status.id ) ).json().then( ( document ) => [ document.summary, document.updated ] ), [ 'Pozor', iso( T0 + 60 ) ] );

	// beze změny se nic neposílá; cizí příspěvek a článek upravit nejde
	state.network.posts.length = 0;
	await state.api( 'PUT', `v1/statuses/${ status.id }`, { status: 'Nový text', spoiler_text: 'Pozor', media_ids: [ second.id, first.id ] } );
	assert.equal( state.network.posts.length, 0 );
	await state.follow( ALICE );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1 ) ) );
	const statuses = await state.api( 'GET', 'v1/timelines/home' );
	await state.api( 'PUT', `v1/statuses/${ statuses.find( ( item ) => item.account.acct !== 'web' ).id }`, { status: 'x' }, 422 );
	await state.api( 'PUT', `v1/statuses/${ statuses.find( ( item ) => item.uri === OBJECT( 5 ) ).id }`, { status: 'x' }, 422 );
	await state.api( 'PUT', `v1/statuses/${ status.id }`, { status: '' }, 422 );
} );

test( 'připnutí: na profilu, v kolekci featured, u cizích účtů', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await followedBy( state, CIZINEC );
	const status = await state.api( 'POST', 'v1/statuses', { status: 'Připnout' } );
	await state.api( 'GET', 'v1/timelines/home' );
	const own = status.account.id;
	const article = ( await state.api( 'GET', `v1/accounts/${ own }/statuses` ) ).find( ( item ) => item.uri === OBJECT( 7 ) );
	state.network.posts.length = 0;
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ status.id }/pin` ) ).pinned, true );
	state.now++;
	await state.api( 'POST', `v1/statuses/${ article.id }/pin` );
	assert.deepEqual( sent( state, 'Add' ).map( ( post ) => [ post.body.object, post.body.target ] ), [ [ status.uri, SITE + '/api/activitypub/featured' ], [ article.uri, SITE + '/api/activitypub/featured' ] ] );
	assert.deepEqual( uris( await state.api( 'GET', `v1/accounts/${ own }/statuses?pinned=true` ) ), [ article.uri, status.uri ] );
	const featured = async () => ( await ( await state.call( handleFeaturedRequest, new Request( SITE + '/api/activitypub/featured', { headers: { Accept: CONTENT_TYPE } } ) ) ).json() );
	const collection = await featured();
	assert.deepEqual( [ collection.type, collection.totalItems, collection.orderedItems.map( ( item ) => item.id ?? item ) ], [ 'OrderedCollection', 2, [ article.uri, status.uri ] ] );
	assert.equal( ( await state.api( 'POST', `v1/statuses/${ article.id }/unpin` ) ).pinned, false );
	assert.equal( sent( state, 'Remove' ).length, 1 );
	assert.equal( ( await featured() ).totalItems, 1 );

	// cizí
	const { document } = ALICE;
	state.network.documents.set( document.id, { ...document, featured: document.id + '/collections/featured' } );
	state.network.documents.set( document.id + '/collections/featured', { id: document.id + '/collections/featured', type: 'OrderedCollection', totalItems: 2, orderedItems: [ noteBy( ALICE, 8 ), document.id + '/statuses/9', 'https://utok.example/1' ] } );
	state.network.documents.set( document.id + '/statuses/9', noteBy( ALICE, 9, { seconds: T0 - 90 } ) );
	const { accounts: [ account ] } = await state.api( 'GET', 'v2/search?type=accounts&resolve=true&q=@alice@mastodon.example' );
	const pinned = await state.api( 'GET', `v1/accounts/${ account.id }/statuses?pinned=true` );
	assert.deepEqual( uris( pinned ), [ document.id + '/statuses/8', document.id + '/statuses/9' ] );
	assert.equal( pinned[ 0 ].pinned, false, 'odepnout jde jen vlastní' );
	await state.api( 'POST', `v1/statuses/${ pinned[ 0 ].id }/pin`, null, 422 );
} );

test( 'naplánovaný příspěvek: přehled, změna času, zveřejnění v pravý čas, zrušení', { skip }, async () => {
	const state = await createSite( { [ BUCKET ]: createBucket() } );
	await state.login();
	await followedBy( state, CIZINEC );
	const media = await state.upload( png(), 'image/png' );
	state.network.posts.length = 0;
	await state.api( 'POST', 'v1/statuses', { status: 'brzy', scheduled_at: iso( T0 + 60 ) }, 422 );
	const create = async () => ( await state.raw( 'POST', 'v1/statuses', { headers: { 'Idempotency-Key': 'plan', 'Content-Type': 'application/json' }, body: JSON.stringify( { status: 'Později', media_ids: [ media.id ], visibility: 'unlisted', scheduled_at: iso( T0 + 3600 ) } ) } ) ).json();
	const scheduled = await create();
	assert.deepEqual( [ scheduled.scheduled_at, scheduled.params.text, scheduled.params.visibility, scheduled.media_attachments[ 0 ].id ], [ iso( T0 + 3600 ), 'Později', 'unlisted', media.id ] );
	assert.equal( ( await create() ).id, scheduled.id, 'stejný Idempotency-Key' );
	assert.equal( state.network.posts.length, 0 );
	await state.api( 'POST', 'v1/statuses', { status: 'x', media_ids: [ media.id ] }, 422 );
	assert.equal( ( await state.api( 'PUT', `v1/scheduled_statuses/${ scheduled.id }`, { scheduled_at: iso( T0 + 7200 ) } ) ).scheduled_at, iso( T0 + 7200 ) );
	const other = await state.api( 'POST', 'v1/statuses', { status: 'Nikdy', scheduled_at: iso( T0 + 4000 ) } );
	assert.deepEqual( ( await state.api( 'GET', 'v1/scheduled_statuses' ) ).map( ( item ) => item.id ), [ other.id, scheduled.id ] );
	await state.api( 'DELETE', `v1/scheduled_statuses/${ other.id }` );

	state.now = T0 + 7000;
	await home( state );
	assert.equal( sent( state, 'Create' ).length, 0 );
	state.now = T0 + 7201;
	await home( state ); // na pozadí zveřejní
	const [ post ] = await home( state );
	assert.deepEqual( [ post.content, post.visibility, post.created_at.slice( 0, 19 ), post.media_attachments[ 0 ].id ], [ '<p>Později</p>', 'unlisted', iso( T0 + 7201 ).slice( 0, 19 ), media.id ] );
	assert.equal( sent( state, 'Create' ).length, 1 );
	assert.deepEqual( await state.api( 'GET', 'v1/scheduled_statuses' ), [] );
	await state.api( 'GET', `v1/scheduled_statuses/${ scheduled.id }`, null, 404 );

	// bez otevřené aplikace ho zveřejní rozesílání
	await state.api( 'POST', 'v1/statuses', { status: 'Z rozesílání', scheduled_at: iso( T0 + 9000 ) } );
	state.now = T0 + 9001;
	assert.equal( ( await state.call( handleDeliverRequest, new Request( SITE + '/api/activitypub/deliver', { method: 'POST', headers: { Authorization: 'Bearer token-rozesilani' } } ) ) ).status, 200 );
	assert.equal( sent( state, 'Create' ).at( -1 ).body.object.content, '<p>Z rozesílání</p>' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Seznamy, filtry, konverzace, hledání

test( 'seznamy: časová osa, odpovědi podle nastavení, vyřazení z domovské osy', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	const bob = await state.follow( BOB );
	await state.api( 'POST', 'v1/lists', { title: ' ' }, 422 );
	const list = await state.api( 'POST', 'v1/lists', { title: 'Kočky' } );
	assert.deepEqual( list, { id: list.id, title: 'Kočky', replies_policy: 'list', exclusive: false } );
	await state.api( 'POST', `v1/lists/${ list.id }/accounts`, { account_ids: [ alice.id ] } );
	const { accounts: [ stranger ] } = await state.api( 'GET', 'v2/search?type=accounts&resolve=true&q=@cizinec@treti.example' );
	await state.api( 'POST', `v1/lists/${ list.id }/accounts`, { account_ids: [ stranger.id ] }, 422 );
	assert.deepEqual( ( await state.api( 'GET', `v1/lists/${ list.id }/accounts` ) ).map( ( account ) => account.acct ), [ 'alice@mastodon.example' ] );
	assert.deepEqual( await state.api( 'GET', `v1/accounts/${ alice.id }/lists` ), [ list ] );
	assert.deepEqual( await state.api( 'GET', `v1/accounts/${ bob.id }/lists` ), [] );

	const [ a, b ] = [ noteBy( ALICE, 1 ), noteBy( BOB, 1, { seconds: T0 - 90 } ) ];
	const answer = noteBy( ALICE, 2, { seconds: T0 - 80, replyTo: b.id, mentions: [ BOB.document.id ] } );
	await state.receive( ALICE, create( ALICE, a ) );
	await state.receive( BOB, create( BOB, b ) );
	await state.receive( ALICE, create( ALICE, answer ) );
	const timeline = async () => uris( await state.api( 'GET', `v1/timelines/list/${ list.id }` ) );
	assert.deepEqual( await timeline(), [ a.id ] );
	assert.equal( ( await state.api( 'PUT', `v1/lists/${ list.id }`, { title: 'Zvířata', replies_policy: 'followed' } ) ).title, 'Zvířata' );
	assert.deepEqual( await timeline(), [ answer.id, a.id ] );
	assert.deepEqual( uris( await home( state ) ), [ answer.id, b.id, a.id ] );
	assert.equal( ( await state.api( 'PUT', `v1/lists/${ list.id }`, { title: 'Zvířata', exclusive: true } ) ).exclusive, true );
	assert.deepEqual( uris( await home( state ) ), [ b.id ] );

	await state.api( 'POST', `v1/accounts/${ alice.id }/unfollow` );
	assert.deepEqual( await state.api( 'GET', `v1/lists/${ list.id }/accounts` ), [], 'kdo se nesleduje, není ani v seznamu' );
	await state.api( 'DELETE', `v1/lists/${ list.id }` );
	assert.deepEqual( await state.api( 'GET', 'v1/lists' ), [] );
	await state.api( 'GET', `v1/timelines/list/${ list.id }`, null, 404 );
} );

test( 'filtry: slova, celá slova, příspěvky, platnost, starší podoba API', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	for ( const [ number, content ] of [ [ 1, '<p>Dneska <b>fot</b>bal!</p>' ], [ 2, '<p>Fotbalista</p>' ], [ 3, '<p>Něco jiného</p>' ] ] ) {
		await state.receive( ALICE, create( ALICE, noteBy( ALICE, number, { seconds: T0 - 100 + number, content } ) ) );
	}
	const form = new URLSearchParams( [ [ 'title', 'Sport' ], [ 'context[]', 'home' ], [ 'context[]', 'public' ], [ 'filter_action', 'hide' ], [ 'keywords_attributes[][keyword]', 'fotbal' ], [ 'keywords_attributes[][whole_word]', 'true' ], [ 'keywords_attributes[][keyword]', '#hokej' ], [ 'keywords_attributes[][whole_word]', 'true' ] ] );
	const filter = await ( await state.raw( 'POST', 'v2/filters', { body: form } ) ).json();
	assert.deepEqual( [ filter.title, filter.context, filter.filter_action, filter.expires_at, filter.keywords.map( ( item ) => [ item.keyword, item.whole_word ] ) ], [ 'Sport', [ 'home', 'public' ], 'hide', null, [ [ 'fotbal', true ], [ '#hokej', true ] ] ] );
	const matched = async () => ( await home( state ) ).map( ( status ) => [ status.uri.split( '/' ).pop(), status.filtered.flatMap( ( result ) => result.keyword_matches ?? result.status_matches ) ] );
	assert.deepEqual( await matched(), [ [ '3', [] ], [ '2', [] ], [ '1', [ 'fotbal' ] ] ] );

	// slovo změnit, smazat, přidat; vybraný příspěvek
	const changed = await state.api( 'PUT', `v2/filters/${ filter.id }`, { keywords_attributes: [ { id: filter.keywords[ 0 ].id, keyword: 'FOTBAL', whole_word: false }, { id: filter.keywords[ 1 ].id, _destroy: true }, { keyword: 'curling' } ] } );
	assert.deepEqual( changed.keywords.map( ( item ) => [ item.keyword, item.whole_word ] ), [ [ 'FOTBAL', false ], [ 'curling', false ] ] );
	const [ third ] = await home( state );
	const chosen = await state.api( 'POST', `v2/filters/${ filter.id }/statuses`, { status_id: third.id } );
	assert.deepEqual( await matched(), [ [ '3', [ third.id ] ], [ '2', [ 'FOTBAL' ] ], [ '1', [ 'FOTBAL' ] ] ] );
	await state.api( 'DELETE', `v2/filters/statuses/${ chosen.id }` );
	const word = await state.api( 'POST', `v2/filters/${ filter.id }/keywords`, { keyword: 'něco (' } );
	assert.equal( ( await state.api( 'PUT', `v2/filters/keywords/${ word.id }`, { keyword: 'NĚCO' } ) ).keyword, 'NĚCO' );
	assert.deepEqual( ( await matched() )[ 0 ], [ '3', [ 'NĚCO' ] ] );
	assert.equal( ( await state.api( 'GET', `v2/filters/${ filter.id }/keywords` ) ).length, 3 );
	await state.api( 'DELETE', `v2/filters/keywords/${ word.id }` );

	// starší podoba
	const old = await state.api( 'POST', 'v1/filters', { phrase: 'jiného', context: [ 'home' ], expires_in: 600, whole_word: true } );
	assert.deepEqual( [ old.phrase, old.irreversible, old.whole_word, old.expires_at ], [ 'jiného', false, true, iso( T0 + 600 ) ] );
	assert.equal( ( await state.api( 'GET', 'v1/filters' ) ).length, 3 );
	assert.deepEqual( ( await matched() )[ 0 ], [ '3', [ 'jiného' ] ] );
	state.now += 601;
	assert.deepEqual( ( await matched() )[ 0 ], [ '3', [] ], 'platnost skončila' );
	await state.api( 'DELETE', `v1/filters/${ old.id }` );
	await state.api( 'DELETE', `v2/filters/${ filter.id }` );
	assert.deepEqual( await state.api( 'GET', 'v2/filters' ), [] );
	await state.api( 'POST', 'v2/filters', { title: 'x' }, 422 );
} );

test( 'soukromé konverzace: seskupení podle vlákna, přečtení, schování', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const letter = ( remote, number, extra = {} ) => create( remote, noteBy( remote, number, { seconds: T0 - 100 + number, to: [ ACTOR ], cc: [], mentions: [ ACTOR ], ...extra } ) );
	const first = letter( ALICE, 1 );
	await state.receive( ALICE, first );
	await state.receive( BOB, letter( BOB, 2 ) );
	let [ bob, alice, ...rest ] = await state.api( 'GET', 'v1/conversations' );
	assert.deepEqual( [ bob.accounts[ 0 ].acct, alice.accounts[ 0 ].acct, alice.unread, rest.length ], [ 'bob@jiny.example', 'alice@mastodon.example', true, 0 ] );
	assert.equal( ( await state.api( 'POST', `v1/conversations/${ alice.id }/read` ) ).unread, false );
	const reply = await state.api( 'POST', 'v1/statuses', { status: '@alice@mastodon.example dobře', in_reply_to_id: alice.last_status.id } );
	assert.equal( reply.visibility, 'direct', 'odpověď dědí viditelnost' );
	[ alice, bob ] = await state.api( 'GET', 'v1/conversations' );
	assert.deepEqual( [ alice.last_status.id, alice.unread, alice.accounts.length, bob.unread ], [ reply.id, false, 1, true ] );
	const page = await state.raw( 'GET', 'v1/conversations?limit=1' );
	assert.equal( ( await page.json() ).length, 1 );
	assert.match( page.headers.get( 'Link' ), new RegExp( `max_id=${ reply.id }` ) );
	assert.deepEqual( ( await state.api( 'GET', `v1/conversations?max_id=${ reply.id }` ) ).map( ( item ) => item.id ), [ bob.id ] );
	assert.equal( ( await state.api( 'GET', 'v1/timelines/direct' ) ).length, 3 );

	await state.api( 'DELETE', `v1/conversations/${ alice.id }` );
	assert.deepEqual( ( await state.api( 'GET', 'v1/conversations' ) ).map( ( item ) => item.id ), [ bob.id ] );
	await state.receive( ALICE, letter( ALICE, 3, { replyTo: first.object.id } ) ); // napsaná dřív než odpověď, jen se zdržela cestou
	assert.deepEqual( ( await state.api( 'GET', 'v1/conversations' ) ).map( ( item ) => [ item.id, item.unread, item.last_status.id ] ), [ [ alice.id, true, reply.id ], [ bob.id, true, bob.last_status.id ] ], 'nová zpráva ji vrátí, i když je starší než odpověď' );
	state.now += 60;
	await state.api( 'POST', 'v1/statuses', { status: '@alice@mastodon.example už to vidím', in_reply_to_id: reply.id } );
	assert.deepEqual( ( await state.api( 'GET', 'v1/conversations' ) ).map( ( item ) => [ item.id, item.unread ] ), [ [ alice.id, false ], [ bob.id, true ] ], 'kdo odpověděl, ten četl' );
	state.now += 60;
	await state.receive( ALICE, letter( ALICE, 200, { replyTo: reply.uri } ) );
	assert.deepEqual( ( await state.api( 'GET', 'v1/conversations' ) ).map( ( item ) => [ item.id, item.unread ] ), [ [ alice.id, true ], [ bob.id, true ] ] );
} );

test( 'hledání v příspěvcích: všechna slova, velikost písmen a diakritika, jen uložené', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	for ( const [ number, content ] of [ [ 1, '<p>ŘÍZEK se <b>salátem</b></p>' ], [ 2, '<p>Řízek bez ničeho &amp; hranolky</p>' ], [ 3, '<p class="rizek">nic</p>' ] ] ) {
		await state.receive( ALICE, create( ALICE, noteBy( ALICE, number, { seconds: T0 - 100 + number, content } ) ) );
	}
	const find = async ( query, extra = '' ) => ( await state.api( 'GET', `v2/search?type=statuses&q=${ encodeURIComponent( query ) }${ extra }` ) ).statuses.map( ( status ) => status.uri.split( '/' ).pop() );
	assert.deepEqual( await find( 'řízek' ), [ '2', '1' ] );
	assert.deepEqual( await find( 'salátem Řízek' ), [ '1' ] );
	assert.deepEqual( await find( '& hranolky' ), [ '2' ] );
	assert.deepEqual( await find( 'class' ), [], 'značky HTML se nehledají' );
	assert.deepEqual( await find( 'řízek', '&limit=1&offset=1' ), [ '1' ] );
	assert.deepEqual( await find( 'řízek', `&account_id=${ alice.id }` ), [ '2', '1' ] );
	assert.deepEqual( await find( 'řízek', '&account_id=1' ), [] );
	assert.equal( ( await state.api( 'GET', 'v2/search?q=hranolky' ) ).statuses.length, 1, 'i bez druhu' );
} );

test( 'štítky s any, all a none; sledující cizího účtu', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const tags = ( ...names ) => ( { tag: names.map( ( name ) => ( { type: 'Hashtag', name: '#' + name, href: 'https://mastodon.example/tags/' + name } ) ) } );
	for ( const [ number, names ] of [ [ 1, [ 'Kocky' ] ], [ 2, [ 'psi' ] ], [ 3, [ 'kocky', 'psi' ] ] ] ) {
		await state.receive( ALICE, create( ALICE, noteBy( ALICE, number, { seconds: T0 - 100 + number, ...tags( ...names ) } ) ) );
	}
	const tagged = async ( query ) => ( await state.api( 'GET', 'v1/timelines/tag/' + query ) ).map( ( status ) => status.uri.split( '/' ).pop() );
	assert.deepEqual( [ await tagged( 'kocky' ), await tagged( 'kocky?any[]=psi' ), await tagged( 'kocky?all[]=PSI' ), await tagged( 'kocky?none[]=psi' ) ], [ [ '3', '1' ], [ '3', '2', '1' ], [ '3' ], [ '1' ] ] );
	assert.equal( ( await state.api( 'GET', 'v1/tags/kocky' ) ).following, false );
	await state.api( 'POST', 'v1/tags/kocky/follow', null, 422 );

	const { document } = ALICE;
	state.network.documents.set( document.followers, { id: document.followers, type: 'OrderedCollection', totalItems: 99, first: document.followers + '?page=1' } );
	state.network.documents.set( document.followers + '?page=1', { id: document.followers + '?page=1', type: 'OrderedCollectionPage', orderedItems: [ BOB.document.id, CIZINEC.document.id, 'https://zmizely.example/users/x' ] } );
	const { accounts: [ account ] } = await state.api( 'GET', 'v2/search?type=accounts&q=@alice@mastodon.example' );
	assert.deepEqual( ( await state.api( 'GET', `v1/accounts/${ account.id }/followers` ) ).map( ( item ) => item.acct ), [ 'bob@jiny.example', 'cizinec@treti.example' ] );
	assert.deepEqual( await state.api( 'GET', `v1/accounts/${ account.id }/following` ), [], 'seznam, který server nevydá' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Blokování, ztlumení, nahlášení

test( 'blokování účtu: Block, konec sledování, nic od něj nedorazí', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	await followedBy( state, ALICE );
	await state.follow( BOB );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1, { mentions: [ ACTOR ] } ) ) );
	state.network.posts.length = 0;
	const relationship = await state.api( 'POST', `v1/accounts/${ alice.id }/block` );
	assert.deepEqual( [ relationship.blocking, relationship.following, relationship.followed_by ], [ true, false, false ] );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.type, post.body.object.type ?? post.body.object ] ).sort(), [ [ ALICE.document.inbox, 'Block', ALICE.document.id ], [ ALICE.document.inbox, 'Undo', 'Follow' ] ] );
	assert.deepEqual( ( await state.api( 'GET', 'v1/blocks' ) ).map( ( account ) => account.acct ), [ 'alice@mastodon.example' ] );
	assert.deepEqual( await state.api( 'GET', 'v1/notifications' ), [] );
	assert.equal( ( await state.api( 'GET', 'v1/notifications/unread_count' ) ).count, 0 );
	await state.api( 'POST', `v1/accounts/${ alice.id }/follow`, null, 403 );

	// schránka: zpráva, odpověď pod článek ani sledování se neuloží, sdílené přes Boba se neukáže
	const before = state.rows( 'SELECT ( SELECT COUNT(*) FROM ap_posts ) AS posts, ( SELECT COUNT(*) FROM ap_interactions ) AS interactions' );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 2, { replyTo: OBJECT( 5 ), mentions: [ ACTOR ] } ) ) );
	await followedBy( state, ALICE );
	assert.deepEqual( state.rows( 'SELECT ( SELECT COUNT(*) FROM ap_posts ) AS posts, ( SELECT COUNT(*) FROM ap_interactions ) AS interactions' ), before );
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_followers' )[ 0 ].total, 0 );
	await state.receive( BOB, { id: BOB.document.id + '#s', type: 'Announce', actor: BOB.document.id, published: iso( T0 ), object: ALICE.document.id + '/statuses/1', to: [ PUBLIC_AUDIENCE ] } );
	assert.deepEqual( await home( state ), [] );

	state.network.posts.length = 0;
	assert.equal( ( await state.api( 'POST', `v1/accounts/${ alice.id }/unblock` ) ).blocking, false );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.body.type, post.body.object.type ] ), [ [ 'Undo', 'Block' ] ] );
	assert.equal( ( await home( state ) ).length, 1 );
	await state.api( 'POST', `v1/accounts/${ ( await state.api( 'GET', 'v1/accounts/verify_credentials' ) ).id }/block`, null, 422 );
} );

test( 'blokuje nás cizí účet; odebrání sledujícího; poznámka k účtu', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	await followedBy( state, ALICE );
	const block = { id: ALICE.document.id + '#block', type: 'Block', actor: ALICE.document.id, object: ACTOR };
	await state.receive( ALICE, block );
	const relationship = async () => ( await state.api( 'GET', `v1/accounts/relationships?id[]=${ alice.id }` ) )[ 0 ];
	assert.deepEqual( await relationship().then( ( item ) => [ item.blocked_by, item.following, item.followed_by ] ), [ true, false, false ] );
	await state.receive( ALICE, { id: ALICE.document.id + '#unblock', type: 'Undo', actor: ALICE.document.id, object: block } );
	assert.equal( ( await relationship() ).blocked_by, false );

	await followedBy( state, ALICE );
	state.network.posts.length = 0;
	assert.equal( ( await state.api( 'POST', `v1/accounts/${ alice.id }/remove_from_followers` ) ).followed_by, false );
	assert.deepEqual( state.network.posts.map( ( post ) => [ post.url, post.body.type, post.body.object.type, post.body.object.id ] ), [ [ ALICE.document.inbox, 'Reject', 'Follow', ALICE.document.id + '#f' ] ] );
	assert.equal( ( await state.api( 'POST', `v1/accounts/${ alice.id }/note`, { comment: ' Známá z kurzu ' } ) ).note, 'Známá z kurzu' );
	assert.equal( ( await relationship() ).note, 'Známá z kurzu' );
} );

test( 'ztlumení: bez oznámení i s nimi, na určitou dobu', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1, { mentions: [ ACTOR ] } ) ) );
	const muted = await state.api( 'POST', `v1/accounts/${ alice.id }/mute`, { notifications: false, duration: 600 } );
	assert.deepEqual( [ muted.muting, muted.muting_notifications, muted.following ], [ true, false, true ] );
	assert.deepEqual( await home( state ), [] );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).length, 1 );
	assert.equal( ( await state.api( 'GET', 'v1/mutes' ) )[ 0 ].mute_expires_at, iso( T0 + 600 ) );
	assert.equal( ( await state.api( 'GET', `v1/accounts/${ alice.id }/statuses` ) ).length, 1, 'na profilu příspěvky jsou' );
	state.now += 601;
	assert.equal( ( await home( state ) ).length, 1 );
	assert.deepEqual( await state.api( 'GET', 'v1/mutes' ), [] );
	await state.api( 'POST', `v1/accounts/${ alice.id }/mute` );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).length, 0 );
	assert.equal( ( await state.api( 'POST', `v1/accounts/${ alice.id }/unmute` ) ).muting, false );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).length, 1 );
} );

test( 'blokování serveru a nahlášení', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	await followedBy( state, ALICE );
	await state.follow( BOB );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1 ) ) );
	const [ status ] = await home( state );
	state.network.posts.length = 0;
	await state.api( 'POST', 'v1/reports', { account_id: alice.id, status_ids: [ status.id ] }, 422 );
	const report = await state.api( 'POST', 'v1/reports', { account_id: alice.id, status_ids: [ status.id ], comment: 'Spam', forward: true, category: 'spam' } );
	assert.deepEqual( [ report.forwarded, report.category, report.target_account.acct ], [ true, 'spam', 'alice@mastodon.example' ] );
	assert.deepEqual( [ state.network.posts[ 0 ].url, state.network.posts[ 0 ].body.type, state.network.posts[ 0 ].body.content, state.network.posts[ 0 ].body.object ], [ ALICE.document.endpoints.sharedInbox, 'Flag', 'Spam', [ ALICE.document.id, status.uri ] ] );

	state.network.posts.length = 0;
	await state.api( 'POST', 'v1/domain_blocks', { domain: 'web.example.cz' }, 422 );
	const started = performance.now(); // [2026-12-26] „/.*$“ trvalo u řady lomítek úměrně druhé mocnině délky (našel CodeQL)
	await state.api( 'POST', 'v1/domain_blocks', { domain: 'web.example.cz' + '/'.repeat( 90000 ) + '\nx' }, 422 );
	assert.ok( performance.now() - started < 1000, `domain: ${ Math.round( performance.now() - started ) } ms` );
	await state.api( 'POST', 'v1/domain_blocks', { domain: 'https://Mastodon.Example/@alice' } );
	assert.deepEqual( state.network.posts.map( ( post ) => post.body.type ).sort(), [ 'Reject', 'Undo' ] );
	assert.deepEqual( await state.api( 'GET', 'v1/domain_blocks' ), [ 'mastodon.example' ] );
	assert.deepEqual( await home( state ), [] );
	assert.deepEqual( await state.api( 'GET', `v1/accounts/relationships?id[]=${ alice.id }` ).then( ( [ item ] ) => [ item.domain_blocking, item.following, item.followed_by ] ), [ true, false, false ] );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 2, { mentions: [ ACTOR ] } ) ) );
	await state.receive( BOB, create( BOB, noteBy( BOB, 1 ) ) );
	assert.equal( ( await home( state ) ).length, 1, 'jiné servery dál píšou' );
	await state.api( 'DELETE', 'v1/domain_blocks?domain=mastodon.example' );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 3, { mentions: [ ACTOR ] } ) ) );
	assert.equal( ( await state.api( 'GET', 'v1/notifications?types[]=mention' ) ).length, 1 );
} );

test( 'nasazení bez migrace 0012: čtení API to řekne, schránka odmítne dočasně', { skip }, async () => {
	const state = await createSite();
	await state.login();
	for ( const table of [ 'ap_relations', 'ap_domain_blocks', 'ap_filters', 'ap_scheduled' ] ) {
		state.database.exec( `DROP TABLE ${ table }` );
	}
	assert.match( ( await state.api( 'GET', 'v1/timelines/home', null, 503 ) ).error, /migrace 0011_ddt_mastodon_api\.sql až 0013_ddt_mastodon_quotes\.sql/ );
	await state.receive( ALICE, { id: ALICE.document.id + '#l', type: 'Undo', actor: ALICE.document.id, object: { id: ALICE.document.id + '#x', type: 'Like', actor: ALICE.document.id, object: OBJECT( 5 ) } } );
} );

test( 'požadavek HEAD a metody, které trasa neumí', { skip }, async () => {
	const state = await createSite();
	await state.login();
	assert.equal( ( await state.raw( 'HEAD', 'v1/lists' ) ).status, 200 );
	assert.match( ( await state.api( 'DELETE', 'v1/lists', null, 422 ) ).error, /neumí/ );
	await state.api( 'GET', 'v1/neco', null, 404 );
	assert.equal( FOLLOWERS, SITE + '/api/activitypub/followers' );
} );

test( 'limity: 60 serverů sledujících, dvě naplánované věci a push najednou', { skip }, async () => {
	const state = await createSite( { [ BUCKET ]: createBucket() } );
	await state.login();
	await state.follow( ALICE );
	for ( let number = 0; number < 60; number++ ) {
		state.database.prepare( 'INSERT INTO ap_followers ( actor, inbox, shared_inbox, follow_id, handle, created_at ) VALUES ( ?, ?, ?, ?, ?, ? )' ).run( `https://s${ number }.example/u`, `https://s${ number }.example/u/inbox`, '', `https://s${ number }.example/f`, `@u@s${ number }.example`, T0 );
	}
	const phone = createPhone();
	await state.api( 'POST', 'v1/push/subscription', { subscription: { endpoint: 'https://push.example/1', keys: phone.subscription }, data: { alerts: { poll: true, status: true, mention: true } } } );
	const plan = async ( at ) => {
		for ( const extra of [ { media_ids: [ ( await state.upload( png(), 'image/png' ) ).id ] }, { poll: { options: [ 'a', 'b' ], expires_in: 300 } } ] ) {
			await state.api( 'POST', 'v1/statuses', { status: 'Naplánované @alice@mastodon.example @bob@jiny.example', scheduled_at: iso( at ), ...extra } );
		}
	};
	const sentTotal = () => state.network.posts.length;
	const deliver = () => state.call( handleDeliverRequest, new Request( SITE + '/api/activitypub/deliver', { method: 'POST', headers: { Authorization: 'Bearer token-rozesilani' } } ) );
	await plan( T0 + 1000 );
	state.now = T0 + 1001;
	await state.api( 'GET', 'v1/timelines/home' );
	await state.api( 'GET', 'v1/timelines/home' );
	assert.deepEqual( state.rows( 'SELECT kind FROM ap_scheduled' ), [ { kind: 'poll' } ] );
	await plan( T0 + 2000 );
	state.now = T0 + 2001; // i konec první ankety
	await deliver();
	await state.api( 'GET', 'v1/notifications' );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1, { mentions: [ ACTOR ] } ) ) );
	await state.api( 'GET', 'v1/timelines/home' );
	assert.equal( state.rows( "SELECT COUNT(*) AS total FROM ap_scheduled WHERE kind = 'status'" )[ 0 ].total, 0 );
	for ( let remaining = 1, round = 0; remaining > 0 && round < 80; round++ ) {
		( { remaining } = await ( await deliver() ).json() );
	}
	assert.equal( state.rows( 'SELECT COUNT(*) AS total FROM ap_deliveries' )[ 0 ].total, 0, 'fronta se vyprázdnila' );
	assert.ok( sentTotal() >= 5 * 60 );
} );
