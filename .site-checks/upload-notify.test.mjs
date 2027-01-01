/**
* [2026-12-08] Testy oznámení o přijatých souborech: functions/_lib/upload-notify.js (šifrování notifikací podle RFC 8291
* – příklad z RFC, VAPID, text oznámení, tvary webhooků a escapování názvů souborů, e-mail přes Cloudflare Email Sending),
* /api/upload-notify (functions/_lib/upload-notify-admin.js – token WordPressu, nastavení, prohlížeče, zkušební oznámení)
* a jedno oznámení za dávku přes /api/upload (functions/_lib/upload.js) nad skutečným schématem z migrations/ v node:sqlite
* (d1-memory.mjs; Node bez node:sqlite testy nad databází přeskočí). Služby, kterým se oznámení posílá, nahrazuje
* podvržený fetch; čas a čekání řídí test.
*
* Spouští ho .site-checks/check-site.php (kontrola „testy-api“). Ručně: cd .site-checks && node --test upload-notify.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, sqlite } from './d1-memory.mjs';
import { fromBase64Url, toBase64Url } from '../functions/_lib/webauthn.js';
import { ACCESS_ANYONE, ACCESS_VARIABLE, BUCKET_BINDING, handleRequest } from '../functions/_lib/upload.js';
import { MONTHLY_BYTES_VARIABLE, MONTHLY_OPERATIONS_VARIABLE, STORAGE_VARIABLE } from '../functions/_lib/upload-quota.js';
import {
	DEBOUNCE_SECONDS,
	EMAIL_TOKEN_VARIABLE,
	LISTED_FILES,
	MAX_SUBSCRIPTIONS,
	MAX_WAIT_SECONDS,
	METHODS,
	NOTIFY_ERRORS,
	PUSH_TAG,
	PUSH_TOPIC,
	WEBHOOK_EVENT,
	WEBHOOK_FORMATS,
	buildMessage,
	encryptPushPayload,
	filesText,
	flushQueue,
	parseWebhookUrl,
	sizeText,
	trackUpload,
	vapidToken,
	webhookHint,
	webhookRequest,
} from '../functions/_lib/upload-notify.js';
import { ERRORS, RESPONSE_VERSION, TOKEN_SCOPE, handleNotifyRequest } from '../functions/_lib/upload-notify-admin.js';
import { TOKEN_SCOPE as DASHBOARD_SCOPE } from '../functions/_lib/dashboard.js';
import { ORIGIN_VARIABLE } from '../functions/_lib/upload-links.js';

const SITE = 'https://web.example.cz';
const API = 'https://projekt.pages.dev';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const T0 = 1_800_000_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const skip = sqlite ? false : 'Node bez node:sqlite';

// -----------------------------------------------------------------------------------------------------------------------------
// Pomůcky

const keys = await crypto.subtle.generateKey( { name: 'Ed25519' }, true, [ 'sign', 'verify' ] );
const publicKey = toBase64Url( await crypto.subtle.exportKey( 'raw', keys.publicKey ) );
const encode = ( object ) => toBase64Url( encoder.encode( JSON.stringify( object ) ) );
const sign = async ( claims ) => {
	const input = encode( { alg: 'EdDSA', typ: 'JWT' } ) + '.' + encode( claims );
	return input + '.' + toBase64Url( await crypto.subtle.sign( { name: 'Ed25519' }, keys.privateKey, encoder.encode( input ) ) );
};
const claimsOf = ( extra = {} ) => ( { iss: 'https://wp.example.cz', aud: API, scope: TOKEN_SCOPE, sub: '1', iat: T0, exp: T0 + 300, account: ACCOUNT, project: 'projekt', ...extra } );

/** Podvržený fetch: zapisuje požadavky, odpověď podle funkce respond( url, init ) */
const createFetch = ( respond = () => new Response( null, { status: 204 } ) ) => {
	const calls = [];
	const fetchImpl = async ( url, init = {} ) => {
		calls.push( { url: String( url ), init } );
		return respond( String( url ), init );
	};
	return { calls, fetch: fetchImpl };
};

/** /api/upload-notify */
const admin = async ( env, { method = 'GET', body = null, claims = claimsOf(), fetchImpl = null, now = T0 } = {} ) => {
	const headers = {};
	if ( claims ) {
		headers.Authorization = 'Bearer ' + await sign( claims );
	}
	if ( body !== null ) {
		headers[ 'Content-Type' ] = 'application/json';
	}
	return handleNotifyRequest( {
		request: new Request( API + '/api/upload-notify', { method, headers, body: body === null ? undefined : JSON.stringify( body ) } ),
		env: { WORDPRESS_PUBLIC_KEY: publicKey, ...env },
	}, { now: () => now, fetch: fetchImpl ?? undefined } );
};

const settingsBody = ( extra = {} ) => ( {
	method: METHODS.WEBHOOK,
	email: 'vlastnik@example.cz',
	sender: 'noreply@example.cz',
	siteName: 'Můj web',
	siteUrl: SITE + '/',
	filesUrl: 'https://dash.cloudflare.com/?to=/' + ACCOUNT + '/r2/overview',
	iconUrl: 'https://wp.example.cz/ikonka.png',
	...extra,
} );

/** Bucket R2 jen s put() (kvóta je v testech vypnutá) */
const createBucket = ( { failPut = false } = {} ) => {
	const objects = new Map();
	return {
		objects,
		put: async ( key, body ) => {
			if ( failPut ) {
				throw new Error( 'R2 nedostupné' );
			}
			const size = ( await new Response( body ).arrayBuffer() ).byteLength;
			objects.set( key, size );
			return { key, size };
		},
	};
};

const uploadEnv = ( d1, bucket, extra = {} ) => ( {
	[ ACCESS_VARIABLE ]: ACCESS_ANYONE,
	[ BUCKET_BINDING ]: bucket,
	DB: d1,
	[ STORAGE_VARIABLE ]: '0', // kvóta vypnutá – testuje se upload-quota.test.mjs
	[ MONTHLY_BYTES_VARIABLE ]: '0',
	[ MONTHLY_OPERATIONS_VARIABLE ]: '0',
	...extra,
} );

/**
* Hodiny a čekání pod kontrolou testu: clock.now() → s, sleep() čeká, dokud test nezavolá clock.release() (všechna čekání
* naráz) nebo clock.releaseNext() (nejstarší).
*/
const createClock = ( start = T0 ) => {
	let time = start;
	const sleepers = [];
	return {
		now: () => time,
		set: ( value ) => {
			time = value;
		},
		sleep: () => new Promise( ( resolve ) => sleepers.push( resolve ) ),
		pending: () => sleepers.length,
		releaseNext: () => sleepers.shift()?.(),
	};
};

/** POST /api/upload s hodinami testu; vrací odpověď, práce po odpovědi jde do later[] */
const upload = ( env, clock, later, { name = 'fotka.jpg', size = 1200, fetchImpl = null } = {} ) => handleRequest( {
	request: new Request( SITE + '/api/upload?name=' + encodeURIComponent( name ), { method: 'POST', headers: { Origin: SITE, 'Content-Length': String( size ), 'Content-Type': 'image/jpeg' }, body: new Uint8Array( size ) } ),
	env,
}, {
	now: () => new Date( clock.now() * 1000 ),
	waitUntil: ( promise ) => later.push( promise ),
	notify: { now: clock.now, sleep: clock.sleep, fetch: fetchImpl?.fetch },
} );

/** Nechá doběhnout čekání pořadě s časy times (každé čekání se probudí v daném čase), vrátí výsledky flushQueue() */
const wakeAll = async ( clock, later, times ) => {
	for ( const time of times ) {
		clock.set( time );
		clock.releaseNext();
		await new Promise( ( resolve ) => setTimeout( resolve, 5 ) );
	}
	return Promise.all( later );
};

/** Dešifruje notifikaci jako prohlížeč (RFC 8291) – zkouška, že ji prohlížeč přečte */
const hkdf = async ( salt, input, info, length ) => new Uint8Array( await crypto.subtle.deriveBits( { name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey( 'raw', input, 'HKDF', false, [ 'deriveBits' ] ), length * 8 ) );
const concat = ( ...parts ) => {
	const result = new Uint8Array( parts.reduce( ( sum, part ) => sum + part.length, 0 ) );
	let offset = 0;
	for ( const part of parts ) {
		result.set( part, offset );
		offset += part.length;
	}
	return result;
};
const decryptPush = async ( body, userAgent ) => {
	const salt = body.slice( 0, 16 );
	assert.equal( new DataView( body.buffer, body.byteOffset ).getUint32( 16 ), 4096 );
	const serverPublic = body.slice( 21, 21 + body[ 20 ] );
	const shared = new Uint8Array( await crypto.subtle.deriveBits( { name: 'ECDH', public: await crypto.subtle.importKey( 'raw', serverPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [] ) }, userAgent.keys.privateKey, 256 ) );
	const input = await hkdf( userAgent.auth, shared, concat( encoder.encode( 'WebPush: info\0' ), userAgent.publicRaw, serverPublic ), 32 );
	const key = await crypto.subtle.importKey( 'raw', await hkdf( salt, input, encoder.encode( 'Content-Encoding: aes128gcm\0' ), 16 ), 'AES-GCM', false, [ 'decrypt' ] );
	const padded = new Uint8Array( await crypto.subtle.decrypt( { name: 'AES-GCM', iv: await hkdf( salt, input, encoder.encode( 'Content-Encoding: nonce\0' ), 12 ) }, key, body.slice( 21 + body[ 20 ] ) ) );
	assert.equal( padded.at( -1 ), 2, 'poslední záznam končí oddělovačem 2' );
	return padded.slice( 0, -1 );
};
const createUserAgent = async () => {
	const userAgentKeys = await crypto.subtle.generateKey( { name: 'ECDH', namedCurve: 'P-256' }, true, [ 'deriveBits' ] );
	const publicRaw = new Uint8Array( await crypto.subtle.exportKey( 'raw', userAgentKeys.publicKey ) );
	const auth = crypto.getRandomValues( new Uint8Array( 16 ) );
	return { keys: userAgentKeys, publicRaw, auth, subscription: { keys: { p256dh: toBase64Url( publicRaw ), auth: toBase64Url( auth ) } } };
};
/** Ověří token VAPID z hlavičky Authorization: vapid t=…, k=… */
const verifyVapid = async ( header, audience ) => {
	const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec( header );
	assert.ok( match, header );
	const [ head, payload, signature ] = match[ 1 ].split( '.' );
	assert.deepEqual( JSON.parse( decoder.decode( fromBase64Url( head ) ) ), { typ: 'JWT', alg: 'ES256' } );
	const key = await crypto.subtle.importKey( 'raw', fromBase64Url( match[ 2 ] ), { name: 'ECDSA', namedCurve: 'P-256' }, false, [ 'verify' ] );
	assert.ok( await crypto.subtle.verify( { name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64Url( signature ), encoder.encode( head + '.' + payload ) ), 'podpis VAPID' );
	const claims = JSON.parse( decoder.decode( fromBase64Url( payload ) ) );
	assert.equal( claims.aud, audience );
	return { claims, publicKey: match[ 2 ] };
};
const row = ( database, sql ) => ( { ...database.prepare( sql ).get() } );

// -----------------------------------------------------------------------------------------------------------------------------
// Šifrování a VAPID

test( 'šifrování notifikace = příklad z RFC 8291 (Appendix A) bajt po bajtu', async () => {
	const serverPublic = fromBase64Url( 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8' );
	const privateKey = await crypto.subtle.importKey( 'jwk', {
		kty: 'EC', crv: 'P-256', d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
		x: toBase64Url( serverPublic.slice( 1, 33 ) ), y: toBase64Url( serverPublic.slice( 33 ) ),
	}, { name: 'ECDH', namedCurve: 'P-256' }, true, [ 'deriveBits' ] );
	const publicKey = await crypto.subtle.importKey( 'raw', serverPublic, { name: 'ECDH', namedCurve: 'P-256' }, true, [] );
	const body = await encryptPushPayload(
		encoder.encode( 'When I grow up, I want to be a watermelon' ),
		'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
		'BTBZMqHH6r4Tts7J_aSIgg',
		{ salt: fromBase64Url( 'DGv6ra1nlYgDCS1FRnbzlw' ), keyPair: { privateKey, publicKey } },
	);
	assert.equal( toBase64Url( body ), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN' );
} );

test( 'šifrování s náhodnými klíči: prohlížeč zprávu přečte, klíče odběru se kontrolují', async () => {
	const userAgent = await createUserAgent();
	const text = encoder.encode( JSON.stringify( { title: 'Nový soubor – žluťoučký kůň.pdf' } ) );
	const body = await encryptPushPayload( text, userAgent.subscription.keys.p256dh, userAgent.subscription.keys.auth );
	assert.deepEqual( await decryptPush( body, userAgent ), text );
	await assert.rejects( encryptPushPayload( text, toBase64Url( new Uint8Array( 64 ) ), userAgent.subscription.keys.auth ), /Neplatné klíče/ );
	await assert.rejects( encryptPushPayload( new Uint8Array( 4096 ), userAgent.subscription.keys.p256dh, userAgent.subscription.keys.auth ), /moc dlouhá/ );
} );

test( 'token VAPID: ES256, aud = služba push, exp do 24 h, sub', async () => {
	const pair = await crypto.subtle.generateKey( { name: 'ECDSA', namedCurve: 'P-256' }, true, [ 'sign', 'verify' ] );
	const token = await vapidToken( JSON.stringify( await crypto.subtle.exportKey( 'jwk', pair.privateKey ) ), 'https://fcm.googleapis.com', SITE, T0 );
	const { claims } = await verifyVapid( `vapid t=${ token }, k=${ toBase64Url( await crypto.subtle.exportKey( 'raw', pair.publicKey ) ) }`, 'https://fcm.googleapis.com' );
	assert.equal( claims.sub, SITE );
	assert.ok( claims.exp > T0 && claims.exp <= T0 + 86400 );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Text oznámení a webhooky

test( 'text oznámení: tvary podle počtu, velikosti, vypsané soubory, zkušební oznámení, HTML e-mailu escapované', () => {
	assert.deepEqual( [ 1, 2, 4, 5, 21 ].map( filesText ), [ '1 soubor', '2 soubory', '4 soubory', '5 souborů', '21 souborů' ] );
	assert.deepEqual( [ 0, 999, 1000, 1500, 12_345, 2_500_000, 100_000_000, 3_210_000_000 ].map( sizeText ), [ '0 B', '999 B', '1 kB', '1,5 kB', '12 kB', '2,5 MB', '100 MB', '3,2 GB' ] );
	const settings = { siteName: 'Můj web', siteUrl: SITE + '/', filesUrl: 'https://dash.cloudflare.com/?to=/x/r2/overview' };
	const one = buildMessage( settings, { count: 1, bytes: 1500, files: [ { name: 'a.pdf', size: 1500, userName: '' } ] } );
	assert.equal( one.title, 'Nový soubor na webu Můj web' );
	assert.deepEqual( one.lines, [ 'a.pdf (1,5 kB) – nepřihlášený návštěvník' ] );
	assert.match( one.text, /https:\/\/dash\.cloudflare\.com/ );
	const files = Array.from( { length: LISTED_FILES + 3 }, ( _, index ) => ( { name: `s${ index }.txt`, size: 10, userName: index === 0 ? 'Jana' : '' } ) );
	const many = buildMessage( settings, { count: files.length, bytes: 130, files } );
	assert.equal( many.title, '13 nových souborů na webu Můj web' );
	assert.equal( many.lines.length, LISTED_FILES + 1 );
	assert.equal( many.lines[ 0 ], 's0.txt (10 B) – poslal(a) Jana' );
	assert.equal( many.lines.at( -1 ), '… a dalších 3 soubory' );
	assert.equal( buildMessage( settings, { count: 3, bytes: 3, files: files.slice( 0, 3 ) } ).title, '3 nové soubory na webu Můj web' );
	const html = buildMessage( settings, { count: 1, bytes: 1, files: [ { name: '<img src=x onerror=alert(1)>.png', size: 1, userName: '"Jana" & spol.' } ] } ).html;
	assert.ok( !html.includes( '<img' ) && html.includes( '&lt;img src=x onerror=alert(1)&gt;.png' ) && html.includes( '&quot;Jana&quot; &amp; spol.' ) );
	const testMessage = buildMessage( settings, { test: true, count: 0, bytes: 0, files: [] } );
	assert.equal( testMessage.title, 'Zkušební oznámení z webu Můj web' );
	assert.equal( testMessage.test, true );
} );

test( 'adresy webhooků: služba podle adresy, jen https, Telegram s chat_id, výpis bez tajné části', () => {
	const cases = [
		[ 'https://discord.com/api/webhooks/123456789012345678/tajnyTokenTajnyToken', WEBHOOK_FORMATS.DISCORD, 'https://discord.com/api/webhooks/…' ],
		[ 'https://hooks.slack.com/services/T0001/B0002/tajnytajnytajny', WEBHOOK_FORMATS.SLACK, 'https://hooks.slack.com/services/T0001/…' ],
		[ 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=tajny&token=tajny', WEBHOOK_FORMATS.GOOGLE_CHAT, 'https://chat.googleapis.com/v1/spaces/…' ],
		[ 'https://api.telegram.org/bot123456:tajnyTokenBota/sendMessage?chat_id=-100123', WEBHOOK_FORMATS.TELEGRAM, 'https://api.telegram.org/bot1…/…' ],
		[ 'https://ntfy.sh/moje-tajne-tema', WEBHOOK_FORMATS.NTFY, 'https://ntfy.sh/…' ],
		[ 'https://ha.example.cz/api/webhook/tajne-id-webhooku', WEBHOOK_FORMATS.JSON, 'https://ha.example.cz/api/webhook/…' ],
	];
	for ( const [ url, format, hint ] of cases ) {
		assert.equal( parseWebhookUrl( url )?.format, format, url );
		assert.equal( webhookHint( url ), hint, url );
		assert.ok( !webhookHint( url ).includes( 'tajn' ), url );
	}
	for ( const invalid of [ 'http://ha.example.cz/hook', 'https://jmeno:heslo@example.cz/hook', 'https://api.telegram.org/bot1:x/sendMessage', 'https://ntfy.sh/a/b', 'neni adresa', '' ] ) {
		assert.equal( parseWebhookUrl( invalid ), null, invalid );
	}
} );

test( 'webhooky: tělo podle služby, názvy souborů bez formátování a zmínek', () => {
	const settings = { siteName: 'Web', siteUrl: SITE + '/', filesUrl: 'https://dash.cloudflare.com/?to=/x/r2/overview' };
	const evil = { count: 1, bytes: 5, files: [ { name: '@everyone [klikni](https://zly.example) <!channel> **tučně**.txt', size: 5, userName: '<@123>', contentType: 'text/plain', uploadedAt: T0 } ] };
	const message = buildMessage( settings, evil );
	const bodyFor = ( url ) => {
		const request = webhookRequest( { ...settings, webhookUrl: url }, message );
		return { ...request, body: JSON.parse( request.init.body ) };
	};

	const discord = bodyFor( 'https://discord.com/api/webhooks/1/abc' );
	assert.deepEqual( discord.body.allowed_mentions, { parse: [] } );
	assert.ok( discord.body.content.includes( '\\@everyone \\[klikni\\]\\(https://zly.example\\) \\<!channel\\> \\*\\*tučně\\*\\*.txt' ), discord.body.content );
	assert.ok( discord.body.content.startsWith( '**Nový soubor na webu Web**' ) );
	assert.ok( discord.body.content.includes( 'https://dash.cloudflare.com/?to=/x/r2/overview' ), 'odkaz na soubory zůstane klikací' );

	const slack = bodyFor( 'https://hooks.slack.com/services/T/B/x' );
	assert.ok( !slack.body.text.includes( '<!channel>' ) && slack.body.text.includes( '&lt;!channel&gt;' ) && slack.body.text.includes( '&lt;@123&gt;' ) );

	assert.ok( !bodyFor( 'https://chat.googleapis.com/v1/spaces/A/messages?key=k' ).body.text.includes( '<' ) );

	const telegram = bodyFor( 'https://api.telegram.org/bot1:x/sendMessage?chat_id=-1001' );
	assert.equal( telegram.body.chat_id, '-1001' );
	assert.equal( telegram.body.parse_mode, undefined, 'prostý text – nic se neformátuje' );

	const ntfy = bodyFor( 'https://ntfy.sh/tema_1' );
	assert.equal( ntfy.url, 'https://ntfy.sh/' );
	assert.equal( ntfy.body.topic, 'tema_1' );
	assert.equal( ntfy.body.click, settings.filesUrl );

	const generic = bodyFor( 'https://ha.example.cz/api/webhook/abc' );
	assert.equal( generic.body.event, WEBHOOK_EVENT );
	assert.equal( generic.body.count, 1 );
	assert.equal( generic.body.files[ 0 ].name, evil.files[ 0 ].name );
	assert.equal( generic.body.files[ 0 ].uploadedAt, new Date( T0 * 1000 ).toISOString() );
	assert.equal( typeof generic.body.text, 'string' );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// /api/upload-notify

test( 'API: CORS, token WordPressu se správným scope, chybějící migrace', { skip }, async () => {
	const { d1, database } = await createD1();
	const preflight = await admin( { DB: d1 }, { method: 'OPTIONS', claims: null } );
	assert.equal( preflight.status, 204 );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Methods' ), /PUT/ );
	assert.match( preflight.headers.get( 'Access-Control-Allow-Headers' ), /Authorization/ );
	assert.equal( ( await admin( { DB: d1 }, { claims: null } ) ).status, 401 );
	const wrongScope = await admin( { DB: d1 }, { claims: claimsOf( { scope: DASHBOARD_SCOPE } ) } );
	assert.equal( wrongScope.status, 401 );
	assert.equal( ( await wrongScope.json() ).error, ERRORS.INVALID_TOKEN );
	assert.equal( ( await admin( { DB: d1 }, { claims: claimsOf( { aud: 'https://jiny.pages.dev' } ) } ) ).status, 401 );
	assert.equal( ( await admin( { DB: d1 }, { method: 'DELETE' } ) ).status, 405 );
	assert.equal( ( await admin( {} ) ).status, 500 ); // bez vazby DB
	database.exec( 'DROP TABLE upload_notify' );
	const missing = await admin( { DB: d1 } );
	assert.equal( missing.status, 503 );
	assert.equal( ( await missing.json() ).error, ERRORS.NOT_MIGRATED );
} );

test( 'API: stav, uložení nastavení (účet z tokenu), webhook jen zkráceně, kontrola hodnot', { skip }, async () => {
	const { d1, database } = await createD1();
	const first = await ( await admin( { DB: d1 } ) ).json();
	assert.equal( first.version, RESPONSE_VERSION );
	assert.equal( first.settings.method, METHODS.NONE );
	assert.equal( fromBase64Url( first.push.publicKey ).length, 65, 'klíč VAPID vznikne při prvním dotazu' );
	assert.equal( ( await ( await admin( { DB: d1 } ) ).json() ).push.publicKey, first.push.publicKey, '… a zůstane' );
	assert.equal( first.emailToken.present, false );
	assert.equal( ( await ( await admin( { DB: d1, [ EMAIL_TOKEN_VARIABLE ]: 'cf-token' } ) ).json() ).emailToken.present, true );
	assert.ok( !JSON.stringify( first ).includes( 'vapid_private' ) && !JSON.stringify( first ).includes( '"d":' ), 'soukromý klíč VAPID nikdy ven' );

	const webhookUrl = 'https://discord.com/api/webhooks/123/tajnyToken';
	const saved = await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { webhookUrl } ) } );
	assert.equal( saved.status, 200 );
	const status = await saved.json();
	assert.equal( status.settings.method, METHODS.WEBHOOK );
	assert.equal( status.settings.account, ACCOUNT );
	assert.equal( status.settings.siteName, 'Můj web' );
	assert.deepEqual( status.settings.webhook, { hint: 'https://discord.com/api/webhooks/…', format: WEBHOOK_FORMATS.DISCORD } );
	assert.ok( !JSON.stringify( status ).includes( 'tajnyToken' ) );
	assert.equal( row( database, 'SELECT webhook_url FROM upload_notify' ).webhook_url, webhookUrl );
	assert.match( status.settings.updatedBy, /wp\.example\.cz #1/ );

	// bez webhookUrl v těle zůstane, '' smaže
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { siteName: 'Jiný' } ) } );
	assert.equal( row( database, 'SELECT webhook_url FROM upload_notify' ).webhook_url, webhookUrl );
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { webhookUrl: '' } ) } );
	assert.equal( row( database, 'SELECT webhook_url FROM upload_notify' ).webhook_url, '' );

	for ( const [ body, pattern ] of [
		[ settingsBody( { method: 'sms' } ), /Neznámý způsob/ ],
		[ settingsBody( { method: METHODS.EMAIL, email: '' } ), /příjemce i odesílatele/ ],
		[ settingsBody( { email: 'neni-email' } ), /příjemce není platná/ ],
		[ settingsBody( { webhookUrl: 'http://ha.example.cz/hook' } ), /https:\/\// ],
		[ settingsBody( { filesUrl: 'javascript:alert(1)' } ), /Adresa souborů/ ],
	] ) {
		const response = await admin( { DB: d1 }, { method: 'PUT', body } );
		assert.equal( response.status, 400, JSON.stringify( body ) );
		const data = await response.json();
		assert.equal( data.error, ERRORS.INVALID_REQUEST );
		assert.match( data.message, pattern );
	}
	const notJson = await handleNotifyRequest( {
		request: new Request( API + '/api/upload-notify', { method: 'PUT', headers: { Authorization: 'Bearer ' + await sign( claimsOf() ) }, body: '{' } ),
		env: { WORDPRESS_PUBLIC_KEY: publicKey, DB: d1 },
	}, { now: () => T0 } );
	assert.equal( notJson.status, 400 );

	// vypnutí oznámení vyprázdní frontu
	database.prepare( 'INSERT INTO upload_notify_queue ( id, started_at, finished_at ) VALUES ( ?, ?, ? )' ).run( 'x', T0, T0 );
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.NONE } ) } );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_notify_queue' ).count, 0 );
} );

test( 'API: prohlížeče s notifikacemi – přidání, změna klíčů, limit, odebrání', { skip }, async () => {
	const { d1, database } = await createD1();
	const userAgent = await createUserAgent();
	const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
	let status = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint, ...userAgent.subscription }, label: 'Chrome – Windows\u0007' } } ) ).json();
	assert.equal( status.push.subscriptions.length, 1 );
	assert.equal( status.push.subscriptions[ 0 ].label, 'Chrome – Windows' );
	assert.equal( status.push.subscriptions[ 0 ].host, 'fcm.googleapis.com' );
	assert.ok( !JSON.stringify( status ).includes( '/fcm/send/abc' ), 'celou adresu odběru WordPress nepotřebuje' );
	const id = status.push.subscriptions[ 0 ].id;
	assert.match( id, /^[0-9a-f]{32}$/ );
	// stejný prohlížeč znovu = jeden záznam s novými klíči
	const again = await createUserAgent();
	status = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint, ...again.subscription }, label: 'Chrome' } } ) ).json();
	assert.equal( status.push.subscriptions.length, 1 );
	assert.equal( row( database, 'SELECT p256dh FROM upload_notify_subscriptions' ).p256dh, again.subscription.keys.p256dh );
	for ( const subscription of [ { endpoint: 'http://push.example/x', ...userAgent.subscription }, { endpoint, keys: { p256dh: 'AAAA', auth: userAgent.subscription.keys.auth } }, { endpoint } ] ) {
		assert.equal( ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription } } ) ).status, 400 );
	}
	for ( let index = 1; index < MAX_SUBSCRIPTIONS; index++ ) {
		database.prepare( 'INSERT INTO upload_notify_subscriptions ( id, endpoint, p256dh, auth, created_at ) VALUES ( ?, ?, ?, ?, ? )' ).run( String( index ).padStart( 32, '0' ), 'https://push.example/' + index, 'x', 'y', T0 );
	}
	const tooMany = await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint: 'https://push.example/novy', ...userAgent.subscription } } } );
	assert.equal( tooMany.status, 409 );
	assert.equal( ( await tooMany.json() ).error, ERRORS.TOO_MANY_SUBSCRIPTIONS );
	status = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'unsubscribe', id } } ) ).json();
	assert.equal( status.push.subscriptions.length, MAX_SUBSCRIPTIONS - 1 );
	assert.ok( !status.push.subscriptions.some( ( item ) => item.id === id ) );
	assert.equal( ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'unsubscribe', id: 'x' } } ) ).status, 400 );
	assert.equal( ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'jina' } } ) ).status, 400 );
} );

test( 'API: zkušební e-mail – REST API Email Sending, chyby Cloudflare srozumitelně', { skip }, async () => {
	const { d1 } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.EMAIL } ) } );
	let mock = createFetch( () => Response.json( { success: true, errors: [], messages: [], result: { message_id: '<x@y>', delivered: [ 'vlastnik@example.cz' ], permanent_bounces: [], queued: [], suppressed_recipients: [] } } ) );
	let data = await ( await admin( { DB: d1, [ EMAIL_TOKEN_VARIABLE ]: ' cf-token ' }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( data.test.ok, true, JSON.stringify( data.test ) );
	assert.equal( data.test.delivered, 1 );
	assert.equal( mock.calls.length, 1 );
	assert.equal( mock.calls[ 0 ].url, `https://api.cloudflare.com/client/v4/accounts/${ ACCOUNT }/email/sending/send` );
	assert.equal( mock.calls[ 0 ].init.headers.Authorization, 'Bearer cf-token' );
	const body = JSON.parse( mock.calls[ 0 ].init.body );
	assert.equal( body.to, 'vlastnik@example.cz' );
	assert.deepEqual( body.from, { address: 'noreply@example.cz', name: 'Můj web' } );
	assert.equal( body.subject, 'Zkušební oznámení z webu Můj web' );
	assert.ok( body.text.length > 0 && body.html.startsWith( '<!DOCTYPE html>' ) );
	assert.equal( data.status.state.sentCount, 0, 'zkušební oznámení se nepočítá' );

	mock = createFetch( () => Response.json( { success: false, errors: [ { code: 10208, message: 'email.sending.error.email.recipient_plan_restricted' } ], messages: [], result: null }, { status: 403 } ) );
	data = await ( await admin( { DB: d1, [ EMAIL_TOKEN_VARIABLE ]: 'cf-token' }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( data.test.ok, false );
	assert.equal( data.test.error.code, NOTIFY_ERRORS.EMAIL_API );
	assert.equal( data.test.error.apiCode, 10208 );
	assert.match( data.test.error.message, /ověřená cílová adresa/ );

	data = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( data.test.error.code, NOTIFY_ERRORS.EMAIL_TOKEN_MISSING );
	assert.match( data.test.error.message, /EMAIL_SENDING_API_TOKEN/ );

	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.EMAIL } ), claims: claimsOf( { account: '' } ) } );
	data = await ( await admin( { DB: d1, [ EMAIL_TOKEN_VARIABLE ]: 'cf-token' }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( data.test.error.code, NOTIFY_ERRORS.NOT_CONFIGURED );
	assert.match( data.test.error.message, /ID účtu/ );

	mock = createFetch( () => {
		throw new TypeError( 'fetch failed' );
	} );
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.EMAIL } ) } );
	data = await ( await admin( { DB: d1, [ EMAIL_TOKEN_VARIABLE ]: 'cf-token' }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( data.test.error.code, NOTIFY_ERRORS.NETWORK );
} );

test( 'API: zkušební notifikace jde do prohlížeče zašifrovaná a s VAPID; zrušený odběr se smaže', { skip }, async () => {
	const { d1, database } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.PUSH } ) } );
	const userAgent = await createUserAgent();
	const gone = await createUserAgent();
	await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...userAgent.subscription }, label: 'Chrome' } } );
	let status = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/gone', ...gone.subscription }, label: 'Firefox' } } ) ).json();
	const mock = createFetch( ( url ) => new Response( null, { status: url.endsWith( '/gone' ) ? 410 : 201 } ) );
	const data = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( data.test.ok, true, JSON.stringify( data.test ) );
	assert.equal( data.test.delivered, 1 );
	assert.equal( data.test.removed, 1 );
	assert.equal( data.status.push.subscriptions.length, 1 );
	assert.equal( data.status.push.subscriptions[ 0 ].label, 'Chrome' );
	assert.ok( data.status.push.subscriptions[ 0 ].lastSuccessAt );

	const call = mock.calls.find( ( item ) => item.url.endsWith( '/ok' ) );
	assert.equal( call.init.headers[ 'Content-Encoding' ], 'aes128gcm' );
	assert.equal( call.init.headers.Topic, PUSH_TOPIC );
	assert.ok( Number( call.init.headers.TTL ) > 0 );
	const { claims, publicKey: vapidPublic } = await verifyVapid( call.init.headers.Authorization, 'https://fcm.googleapis.com' );
	assert.equal( vapidPublic, status.push.publicKey, 'k = veřejný klíč, se kterým se prohlížeč přihlásil' );
	assert.equal( claims.sub, SITE );
	const payload = JSON.parse( decoder.decode( await decryptPush( call.init.body, userAgent ) ) );
	assert.equal( payload.title, 'Zkušební oznámení z webu Můj web' );
	assert.equal( payload.tag, PUSH_TAG );
	assert.equal( payload.test, true );
	assert.equal( payload.url, settingsBody().filesUrl );
	assert.equal( payload.icon, settingsBody().iconUrl );

	// jen jeden prohlížeč; bez prohlížečů chyba
	status = data.status;
	const only = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'test', subscription: status.push.subscriptions[ 0 ].id }, fetchImpl: createFetch( () => new Response( null, { status: 201 } ) ).fetch } ) ).json();
	assert.equal( only.test.delivered, 1 );

	// [2026-12-08] zkouška jednoho prohlížeče je notifikace i s jiným uloženým způsobem (tlačítko „Vyzkoušet“ u prohlížeče)
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.EMAIL } ) } );
	const pushOnly = createFetch( () => new Response( null, { status: 201 } ) );
	const browser = await ( await admin( { DB: d1, [ EMAIL_TOKEN_VARIABLE ]: 'cf-token' }, { method: 'POST', body: { action: 'test', subscription: status.push.subscriptions[ 0 ].id }, fetchImpl: pushOnly.fetch } ) ).json();
	assert.equal( browser.test.method, METHODS.PUSH );
	assert.equal( browser.test.delivered, 1 );
	assert.deepEqual( pushOnly.calls.map( ( item ) => new URL( item.url ).origin ), [ 'https://fcm.googleapis.com' ], 'žádný e-mail, jen služba push' );
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.PUSH } ) } );
	database.exec( 'DELETE FROM upload_notify_subscriptions' );
	const none = await ( await admin( { DB: d1 }, { method: 'POST', body: { action: 'test' }, fetchImpl: mock.fetch } ) ).json();
	assert.equal( none.test.error.code, NOTIFY_ERRORS.NOT_CONFIGURED );
} );

// -----------------------------------------------------------------------------------------------------------------------------
// Oznámení po nahrání souborů (/api/upload)

test( 'oznámení vypnuté: nahrávání se fronty ani D1 nedotkne, žádná práce po odpovědi', { skip }, async () => {
	const { d1, database } = await createD1();
	const clock = createClock();
	const later = [];
	const response = await upload( uploadEnv( d1, createBucket() ), clock, later );
	assert.equal( response.status, 201 );
	assert.equal( later.length, 0 );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_notify_queue' ).count, 0 );
} );

test( 'tři soubory jedné dávky = jedno oznámení (webhook) až po posledním', { skip }, async () => {
	const { d1, database } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { webhookUrl: 'https://ha.example.cz/api/webhook/abc' } ) } );
	const clock = createClock();
	const later = [];
	const mock = createFetch();
	const env = uploadEnv( d1, createBucket() );
	for ( const [ index, name ] of [ 'a.pdf', 'b.pdf', 'c.pdf' ].entries() ) {
		clock.set( T0 + index );
		assert.equal( ( await upload( env, clock, later, { name, fetchImpl: mock } ) ).status, 201 );
	}
	assert.equal( later.length, 3 );
	assert.equal( clock.pending(), 3 );
	const results = await wakeAll( clock, later, [ T0 + DEBOUNCE_SECONDS, T0 + 1 + DEBOUNCE_SECONDS, T0 + 2 + DEBOUNCE_SECONDS ] );
	assert.deepEqual( results.map( ( result ) => result.reason ), [ 'waiting', 'waiting', 'sent' ] );
	assert.equal( mock.calls.length, 1 );
	const body = JSON.parse( mock.calls[ 0 ].init.body );
	assert.equal( body.count, 3 );
	assert.deepEqual( body.files.map( ( file ) => file.name ), [ 'a.pdf', 'b.pdf', 'c.pdf' ] );
	assert.equal( body.bytes, 3600 );
	assert.equal( body.title, '3 nové soubory na webu Můj web' );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_notify_queue' ).count, 0 );
	const state = row( database, 'SELECT last_sent_at, sent_count, failed_count, flushing_until, last_error FROM upload_notify' );
	assert.deepEqual( state, { last_sent_at: T0 + 2 + DEBOUNCE_SECONDS, sent_count: 1, failed_count: 0, flushing_until: 0, last_error: '' } );
} );

test( 'soubor, který se ještě nahrává, oznámení zdrží – nejdéle MAX_WAIT_SECONDS', { skip }, async () => {
	const { d1, database } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { webhookUrl: 'https://ha.example.cz/api/webhook/abc' } ) } );
	const clock = createClock();
	const later = [];
	const mock = createFetch();
	const env = uploadEnv( d1, createBucket() );
	await upload( env, clock, later, { name: 'hotovy.zip', fetchImpl: mock } );
	await trackUpload( env, { id: 'velky-soubor', time: T0 + 1 } ); // jiný návštěvník právě nahrává 100 MB
	let [ result ] = await wakeAll( clock, later, [ T0 + DEBOUNCE_SECONDS ] );
	assert.equal( result.reason, 'waiting' );
	assert.equal( mock.calls.length, 0 );
	result = await flushQueue( env, { now: T0 + MAX_WAIT_SECONDS - 1, fetch: mock.fetch } );
	assert.equal( result.reason, 'waiting' );
	result = await flushQueue( env, { now: T0 + MAX_WAIT_SECONDS, fetch: mock.fetch } );
	assert.equal( result.reason, 'sent' );
	assert.equal( JSON.parse( mock.calls[ 0 ].init.body ).count, 1 );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_notify_queue' ).count, 1, 'rozpracovaný soubor zůstal ve frontě' );
} );

test( 'nepovedené oznámení se zkusí znovu s dalším souborem a pošle i předchozí', { skip }, async () => {
	const { d1, database } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { webhookUrl: 'https://ha.example.cz/api/webhook/abc' } ) } );
	const clock = createClock();
	let later = [];
	let mock = createFetch( () => new Response( 'služba spí', { status: 503 } ) );
	const env = uploadEnv( d1, createBucket() );
	await upload( env, clock, later, { name: 'prvni.txt', fetchImpl: mock } );
	let [ result ] = await wakeAll( clock, later, [ T0 + DEBOUNCE_SECONDS ] );
	assert.equal( result.reason, 'failed' );
	assert.deepEqual( row( database, 'SELECT sent_count, failed_count, flushing_until FROM upload_notify' ), { sent_count: 0, failed_count: 1, flushing_until: 0 } );
	assert.match( row( database, 'SELECT last_error FROM upload_notify' ).last_error, /503: služba spí/ );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_notify_queue WHERE batch IS NULL' ).count, 1 );

	mock = createFetch();
	later = [];
	clock.set( T0 + 60 );
	await upload( env, clock, later, { name: 'druhy.txt', fetchImpl: mock } );
	[ result ] = await wakeAll( clock, later, [ T0 + 60 + DEBOUNCE_SECONDS ] );
	assert.equal( result.reason, 'sent' );
	assert.deepEqual( JSON.parse( mock.calls[ 0 ].init.body ).files.map( ( file ) => file.name ), [ 'prvni.txt', 'druhy.txt' ] );
	assert.deepEqual( row( database, "SELECT sent_count, failed_count, last_error = '' AS ok FROM upload_notify" ), { sent_count: 1, failed_count: 1, ok: 1 } );
} );

test( 'nahrání do R2 selže: soubor z fronty zmizí, oznámení za něj nepřijde', { skip }, async () => {
	const { d1, database } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { webhookUrl: 'https://ha.example.cz/api/webhook/abc' } ) } );
	const clock = createClock();
	const later = [];
	const mock = createFetch();
	assert.equal( ( await upload( uploadEnv( d1, createBucket( { failPut: true } ) ), clock, later, { fetchImpl: mock } ) ).status, 502 );
	const [ result ] = await wakeAll( clock, later, [ T0 + DEBOUNCE_SECONDS ] );
	assert.equal( result.reason, 'waiting' );
	assert.equal( mock.calls.length, 0 );
	assert.equal( row( database, 'SELECT COUNT(*) AS count FROM upload_notify_queue' ).count, 0 );
} );

test( 'notifikace po nahrání: název souboru a odesílatel, šifrovaně do prohlížeče', { skip }, async () => {
	const { d1 } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.PUSH } ) } );
	const userAgent = await createUserAgent();
	await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint: 'https://web.push.apple.com/abc', ...userAgent.subscription }, label: 'Safari' } } );
	const clock = createClock();
	const later = [];
	const mock = createFetch( () => new Response( null, { status: 201 } ) );
	await upload( uploadEnv( d1, createBucket() ), clock, later, { name: 'smlouva.pdf', size: 2_500_000, fetchImpl: mock } );
	const [ result ] = await wakeAll( clock, later, [ T0 + DEBOUNCE_SECONDS ] );
	assert.equal( result.reason, 'sent' );
	await verifyVapid( mock.calls[ 0 ].init.headers.Authorization, 'https://web.push.apple.com' );
	const payload = JSON.parse( decoder.decode( await decryptPush( mock.calls[ 0 ].init.body, userAgent ) ) );
	assert.equal( payload.title, 'Nový soubor na webu Můj web' );
	assert.equal( payload.body, 'smlouva.pdf (2,5 MB) – nepřihlášený návštěvník' );
	assert.equal( payload.count, 1 );
	assert.equal( payload.test, false );
} );

test( 'e-mail po nahrání: jeden e-mail za dávku přes Email Sending', { skip }, async () => {
	const { d1 } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.EMAIL } ) } );
	const clock = createClock();
	const later = [];
	const mock = createFetch( () => Response.json( { success: true, errors: [], messages: [], result: { delivered: [ 'vlastnik@example.cz' ] } } ) );
	const env = uploadEnv( d1, createBucket(), { [ EMAIL_TOKEN_VARIABLE ]: 'cf-token' } );
	await upload( env, clock, later, { name: 'jedna.txt', fetchImpl: mock } );
	await upload( env, clock, later, { name: 'dva.txt', fetchImpl: mock } ); // ve stejné sekundě
	const results = await wakeAll( clock, later, [ T0 + DEBOUNCE_SECONDS, T0 + DEBOUNCE_SECONDS ] );
	assert.deepEqual( results.map( ( item ) => item.reason ).sort(), [ 'sent', 'waiting' ] );
	assert.equal( mock.calls.length, 1 );
	const body = JSON.parse( mock.calls[ 0 ].init.body );
	assert.equal( body.subject, '2 nové soubory na webu Můj web' );
	assert.match( body.text, /jedna\.txt \(1,2 kB\)/ );
	assert.match( body.text, /dva\.txt/ );
} );

test( 'veřejné odkazy zapnuté: adresa souboru v notifikaci i ve webhooku, bez tabulky odkazů odejde oznámení bez ní', { skip }, async () => { // [2026-12-31]
	const { d1, database } = await createD1();
	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody( { method: METHODS.PUSH, webhookUrl: 'https://ha.example.cz/api/webhook/abc' } ) } );
	database.exec( "UPDATE upload_notify SET links_url = 'https://wp.example.cz/nastroj'" );
	const userAgent = await createUserAgent();
	await admin( { DB: d1 }, { method: 'POST', body: { action: 'subscribe', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...userAgent.subscription }, label: 'Chrome' } } );
	const clock = createClock();
	const env = uploadEnv( d1, createBucket(), { [ ORIGIN_VARIABLE ]: SITE } );
	const send = async ( time ) => {
		const later = [];
		const mock = createFetch( () => new Response( null, { status: 201 } ) );
		clock.set( time );
		assert.equal( ( await upload( env, clock, later, { name: 'smlouva.pdf', fetchImpl: mock } ) ).status, 201 );
		const [ result ] = await wakeAll( clock, later, [ time + DEBOUNCE_SECONDS ] );
		assert.equal( result.reason, 'sent' );
		return mock.calls[ 0 ].init.body;
	};
	const payload = JSON.parse( decoder.decode( await decryptPush( await send( T0 ), userAgent ) ) );
	const url = `${ SITE }/R2/${ row( database, 'SELECT token FROM upload_links' ).token }/smlouva.pdf`;
	assert.equal( payload.url, url );
	assert.deepEqual( payload.actions, [ { title: 'Odkazy ve WordPressu', url: 'https://wp.example.cz/nastroj' } ] );

	await admin( { DB: d1 }, { method: 'PUT', body: settingsBody() } );
	database.exec( 'DELETE FROM upload_links' );
	const body = JSON.parse( await send( T0 + 100 ) );
	assert.equal( body.files[ 0 ].url, `${ SITE }/R2/${ row( database, 'SELECT token FROM upload_links' ).token }/smlouva.pdf` );
	assert.equal( body.linksUrl, 'https://wp.example.cz/nastroj' );

	database.exec( 'DROP TABLE upload_links' );
	assert.equal( JSON.parse( await send( T0 + 200 ) ).files[ 0 ].url, null );
} );

test( 'bez migrace 0003 nebo s nedostupnou D1 se soubory přijímají dál', { skip }, async () => {
	const { d1, database } = await createD1();
	database.exec( 'DROP TABLE upload_notify; DROP TABLE upload_notify_queue' );
	const clock = createClock();
	const later = [];
	assert.equal( ( await upload( uploadEnv( d1, createBucket() ), clock, later ) ).status, 201 );
	assert.equal( later.length, 0 );
	const failing = await createD1( { failWhen: ( sql ) => sql.includes( 'upload_notify' ) } );
	assert.equal( ( await upload( uploadEnv( failing.d1, createBucket() ), clock, later ) ).status, 201 );
	assert.equal( later.length, 0 );
} );
