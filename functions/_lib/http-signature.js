/**
* [2026-12-10] Podpisy HTTP pro fediverzum (ActivityPub) – podepisování a ověřování požadavků tak, jak je používá Mastodon
* a většina fediverza: draft-cavage-http-signatures (hlavička Signature, algoritmus rsa-sha256 / hs2019 s klíčem RSA)
* a hlavička Digest s SHA-256 těla (docs.joinmastodon.org/spec/security/#http).
*
* - Odchozí požadavek (signedFetch()): POST podepisuje (request-target), host, date a digest, GET (request-target), host
*   a date – Mastodon s „authorized fetch“ (secure mode) bez podpisu nevydá ani profil účtu. Klíč je soukromý klíč RSA webu
*   v PKCS#8 PEM (tajná proměnná ACTIVITYPUB_PRIVATE_KEY, vytváří ho .site-checks/activitypub-keygen.mjs).
* - Příchozí požadavek (verifyRequest()): ověří, že podpis pokrývá cílovou adresu, host, čas a u těla jeho otisk, že čas
*   je v povoleném okně (Mastodon: 12 hodin zpět, 1 hodinu dopředu) a že tělo odpovídá hlavičce Digest. Veřejný klíč
*   odesílatele (SPKI i starší PKCS#1 „RSA PUBLIC KEY“) dodá volající – functions/_lib/activitypub-inbox.js.
*
* Novější podpisy podle RFC 9421 (Signature-Input) zatím ne: Mastodon je posílá jen serverům, které je ohlásí, jinak
* používá draft-cavage. Klíče Ed25519 (některé servery s hs2019) také ne – ve fediverzu se pro podpisy HTTP skoro nepoužívají.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/activitypub.test.mjs (i proti node:crypto).
*/

/** @type {String} algoritmus v odchozí hlavičce Signature (Mastodon přijímá rsa-sha256 i hs2019) */
export const SIGNATURE_ALGORITHM = 'rsa-sha256';

/** @type {Set<String>} algoritmy příchozích podpisů (bez uvedeného algoritmu = podle klíče, tedy RSA) */
const ACCEPTED_ALGORITHMS = new Set( [ 'rsa-sha256', 'hs2019' ] );

/** @type {String[]} podepsané hlavičky odchozího POST */
export const SIGNED_HEADERS_POST = Object.freeze( [ '(request-target)', 'host', 'date', 'digest' ] );

/** @type {String[]} podepsané hlavičky odchozího GET */
export const SIGNED_HEADERS_GET = Object.freeze( [ '(request-target)', 'host', 'date' ] );

/** @type {Number} sekund – jak starý smí podpis být (Mastodon EXPIRATION_WINDOW_LIMIT) */
export const MAX_AGE_SECONDS = 12 * 3600;

/** @type {Number} sekund – o kolik smí být čas odesílatele napřed (Mastodon CLOCK_SKEW_MARGIN) */
export const MAX_SKEW_SECONDS = 3600;

/** @type {Object} WebCrypto: RSASSA-PKCS1-v1_5 se SHA-256 (rsa-sha256) */
const RSA_ALGORITHM = Object.freeze( { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } );

/** @type {Uint8Array} DER AlgorithmIdentifier rsaEncryption (1.2.840.113549.1.1.1) s parametrem NULL */
const RSA_ALGORITHM_IDENTIFIER = new Uint8Array( [ 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00 ] );

/** @type {Object} kódy chyb ověření (verifyRequest()) – inbox je vrací v odpovědi 401 */
export const VERIFY_ERRORS = Object.freeze( {
	MISSING: 'signature-missing', // bez hlavičky Signature nebo nečitelná
	ALGORITHM: 'signature-algorithm', // jiný algoritmus než RSA se SHA-256
	HEADERS: 'signature-headers', // podpis nepokrývá (request-target), host, čas nebo u těla digest
	EXPIRED: 'signature-expired', // čas mimo povolené okno
	DIGEST: 'digest-mismatch', // tělo neodpovídá hlavičce Digest
	INVALID: 'signature-invalid', // podpis nesedí s klíčem
} );

/**
* @type {Number} nejdelší klíč v PEM: soukromý RSA se 4096 bity má 3 kB, veřejný necelý. [2026-12-26] Klíč z cizího serveru dřív
* limit neměl a úmyslně připravených 512 kB se četlo sedm vteřin.
*/
export const MAX_PEM_LENGTH = 8 * 1024;

/** @type {TextEncoder} */
const encoder = new TextEncoder();

// -----------------------------------------------------------------------------------------------------------------------------
// Base64 a PEM

/** @returns {String} base64 bajtů */
export const toBase64 = function ( /** @type {Uint8Array|ArrayBuffer} */ bytes )
{

	/** @type {Uint8Array} */
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array( bytes );

	/** @type {String} */
	let binary = '';

	for ( let index = 0; index < view.length; index += 0x8000 ) {
		binary += String.fromCharCode( ...view.subarray( index, index + 0x8000 ) );
	}
	return btoa( binary );
};

/** @returns {Uint8Array|null} bajty z base64 (i bez zarovnání), null = neplatné */
export const fromBase64 = function ( /** @type {String} */ value )
{
	try {

		/** @type {String} */
		const binary = atob( String( value ).replace( /\s+/g, '' ) );

		return Uint8Array.from( binary, ( character ) => character.charCodeAt( 0 ) );
	} catch {
		return null;
	}
};

/** @returns {Object|null} { label, der } z PEM (první blok), null = neplatné */
export const pemToDer = function ( /** @type {String} */ pem )
{

	/** @type {String} */
	const text = String( pem ?? '' );

	if ( text.length > MAX_PEM_LENGTH ) {
		return null;
	}

	/** @type {Array|null} */
	const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec( text );

	/** @type {Uint8Array|null} */
	const der = match ? fromBase64( match[ 2 ] ) : null;

	return der && der.length ? { label: match[ 1 ], der } : null;
};

/** @returns {String} PEM s řádky po 64 znacích */
export const derToPem = function ( /** @type {Uint8Array|ArrayBuffer} */ der, /** @type {String} */ label )
{
	return `-----BEGIN ${ label }-----\n${ toBase64( der ).replace( /.{64}(?=.)/g, '$&\n' ) }\n-----END ${ label }-----\n`;
};

/** @returns {Uint8Array} délka prvku DER */
const derLength = function ( /** @type {Number} */ length )
{
	if ( length < 0x80 ) {
		return new Uint8Array( [ length ] );
	}

	/** @type {Number[]} */
	const bytes = [];

	for ( let rest = length; rest > 0; rest = Math.floor( rest / 256 ) ) {
		bytes.unshift( rest % 256 );
	}
	return new Uint8Array( [ 0x80 | bytes.length, ...bytes ] );
};

/** @returns {Uint8Array} prvek DER: značka, délka, obsah */
const derElement = function ( /** @type {Number} */ tag, /** @type {Uint8Array[]} */ parts )
{

	/** @type {Number} */
	const size = parts.reduce( ( sum, part ) => sum + part.length, 0 );

	/** @type {Uint8Array} */
	const length = derLength( size );

	/** @type {Uint8Array} */
	const element = new Uint8Array( 1 + length.length + size );

	element[ 0 ] = tag;
	element.set( length, 1 );

	/** @type {Number} */
	let offset = 1 + length.length;

	for ( const part of parts ) {
		element.set( part, offset );
		offset += part.length;
	}
	return element;
};

/** @returns {Uint8Array} SubjectPublicKeyInfo z klíče RSA ve formátu PKCS#1 (RSAPublicKey) */
const spkiFromPkcs1 = ( /** @type {Uint8Array} */ pkcs1 ) => derElement( 0x30, [ RSA_ALGORITHM_IDENTIFIER, derElement( 0x03, [ new Uint8Array( [ 0 ] ), pkcs1 ] ) ] );

// -----------------------------------------------------------------------------------------------------------------------------
// Klíče

/** @type {Map<String, Promise<CryptoKey>>} načtené klíče (jeden izolát Workers vyřizuje víc požadavků – import jen jednou) */
const keyCache = new Map();

/** @type {Number} nejvýš klíčů v keyCache (veřejné klíče cizích účtů) */
const KEY_CACHE_LIMIT = 64;

/** @returns {Promise<CryptoKey>} klíč z mezipaměti nebo nově načtený */
const cachedKey = function ( /** @type {String} */ cacheKey, /** @type {Function} */ load )
{
	if ( !keyCache.has( cacheKey ) ) {
		if ( keyCache.size >= KEY_CACHE_LIMIT ) {
			keyCache.delete( keyCache.keys().next().value );
		}

		/** @type {Promise<CryptoKey>} */
		const promise = load();

		promise.catch( () => keyCache.delete( cacheKey ) );
		keyCache.set( cacheKey, promise );
	}
	return keyCache.get( cacheKey );
};

/**
* Veřejný klíč RSA k ověření podpisu: PEM „PUBLIC KEY“ (SPKI) nebo „RSA PUBLIC KEY“ (PKCS#1, starší servery).
*
* @returns {Promise<CryptoKey>} vyhodí chybu u neplatného klíče
*/
export const importPublicKey = function ( /** @type {String} */ pem )
{
	return cachedKey( 'public:' + pem, async () => {

		/** @type {Object|null} */
		const parsed = pemToDer( pem );

		if ( !parsed || ![ 'PUBLIC KEY', 'RSA PUBLIC KEY' ].includes( parsed.label ) ) {
			throw new Error( 'Veřejný klíč není PEM „PUBLIC KEY“ ani „RSA PUBLIC KEY“.' );
		}

		/** @type {Uint8Array} */
		const spki = parsed.label === 'RSA PUBLIC KEY' ? spkiFromPkcs1( parsed.der ) : parsed.der;

		return crypto.subtle.importKey( 'spki', spki, RSA_ALGORITHM, false, [ 'verify' ] );
	} );
};

/**
* Soukromý klíč webu: PEM „PRIVATE KEY“ (PKCS#8, RSA). „RSA PRIVATE KEY“ (PKCS#1 z `openssl genrsa` starších verzí)
* WebCrypto neumí – chyba radí převod.
*
* @returns {Promise<CryptoKey>}
*/
export const importPrivateKey = function ( /** @type {String} */ pem )
{
	return cachedKey( 'private:' + pem, async () => {

		/** @type {Object|null} */
		const parsed = pemToDer( String( pem ?? '' ).replace( /\\n/g, '\n' ) ); // vložený s \n místo konců řádků

		if ( !parsed || parsed.label !== 'PRIVATE KEY' ) {
			throw new Error( parsed?.label === 'RSA PRIVATE KEY'
				? 'Soukromý klíč je ve formátu PKCS#1 – převeďte ho: openssl pkcs8 -topk8 -nocrypt -in klic.pem (nebo vytvořte nový přes .site-checks/activitypub-keygen.mjs).'
				: 'Soukromý klíč není PEM „PRIVATE KEY“ (PKCS#8) – vytvořte ho přes .site-checks/activitypub-keygen.mjs.' );
		}
		return crypto.subtle.importKey( 'pkcs8', parsed.der, RSA_ALGORITHM, false, [ 'sign' ] );
	} );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Podpis

/** @returns {Promise<String>} hodnota hlavičky Digest: SHA-256=<base64> */
export const digestOf = async function ( /** @type {Uint8Array|String} */ body )
{
	return 'SHA-256=' + toBase64( await crypto.subtle.digest( 'SHA-256', typeof body === 'string' ? encoder.encode( body ) : body ) );
};

/**
* Hlavička Signature (draft-cavage): keyId="…",algorithm="…",headers="…",signature="…" a volitelně created / expires.
*
* @returns {Object|null} { keyId, algorithm, headers: String[], signature: Uint8Array, created, expires }, null = nečitelná
*/
export const parseSignature = function ( /** @type {String|null} */ header )
{
	if ( typeof header !== 'string' || header.length > 8192 ) {
		return null;
	}

	/** @type {Object} */
	const values = {};

	for ( const [ , name, quoted, plain ] of header.matchAll( /([A-Za-z]+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g ) ) {
		values[ name.toLowerCase() ] = quoted ?? plain;
	}

	/** @type {Uint8Array|null} */
	const signature = values.signature ? fromBase64( values.signature ) : null;

	if ( !values.keyid || !signature || !signature.length ) {
		return null;
	}
	return {
		keyId: values.keyid,
		algorithm: String( values.algorithm ?? '' ).toLowerCase(),
		headers: String( values.headers ?? 'date' ).toLowerCase().trim().split( /\s+/ ), // bez headers= jen date (specifikace)
		signature,
		created: /^\d+$/.test( values.created ?? '' ) ? Number( values.created ) : null,
		expires: /^\d+(?:\.\d+)?$/.test( values.expires ?? '' ) ? Number( values.expires ) : null,
	};
};

/**
* Podepisovaný text: pro každou hlavičku řádek „název: hodnota“.
*
* @param {String[]} names podepsané hlavičky (malými písmeny)
* @param {Object} parts { method, url (URL), headers (Headers), created, expires }
* @returns {String|null} null = některá hlavička v požadavku chybí
*/
export const signingString = function ( names, { method, url, headers, created = null, expires = null } )
{

	/** @type {String[]} */
	const lines = [];

	for ( const name of names ) {
		if ( name === '(request-target)' ) {
			lines.push( `${ name }: ${ method.toLowerCase() } ${ url.pathname }${ url.search }` );
		} else if ( name === '(created)' || name === '(expires)' ) {

			/** @type {Number|null} */
			const value = name === '(created)' ? created : expires;

			if ( value === null ) {
				return null;
			}
			lines.push( `${ name }: ${ value }` );
		} else {

			/** @type {String|null} */
			const value = name === 'host' ? headers.get( 'host' ) ?? url.host : headers.get( name ); // Workers hlavičku Host mají, Request v Node ne

			if ( value === null ) {
				return null;
			}
			lines.push( `${ name }: ${ value.trim() }` );
		}
	}
	return lines.join( '\n' );
};

/**
* Hlavičky podepsaného požadavku na url: Date, u těla Digest a Content-Type, Signature. Host doplní fetch z adresy.
*
* @param {Object} options { method, url, body (String|null), keyId, privateKey (CryptoKey), now (Date), contentType, accept }
* @returns {Promise<Headers>}
*/
export const signedHeaders = async function ( { method = 'GET', url, body = null, keyId, privateKey, now = new Date(), contentType = '', accept = '' } )
{

	/** @type {URL} */
	const target = new URL( url );

	/** @type {Headers} */
	const headers = new Headers();

	headers.set( 'Host', target.host );
	headers.set( 'Date', now.toUTCString() );
	if ( body !== null ) {
		headers.set( 'Digest', await digestOf( body ) );
		if ( contentType ) {
			headers.set( 'Content-Type', contentType );
		}
	}
	if ( accept ) {
		headers.set( 'Accept', accept );
	}

	/** @type {String[]} */
	const names = body !== null ? SIGNED_HEADERS_POST : SIGNED_HEADERS_GET;

	/** @type {ArrayBuffer} */
	const signature = await crypto.subtle.sign( RSA_ALGORITHM, privateKey, encoder.encode( signingString( names, { method, url: target, headers } ) ) );

	headers.set( 'Signature', `keyId="${ keyId }",algorithm="${ SIGNATURE_ALGORITHM }",headers="${ names.join( ' ' ) }",signature="${ toBase64( signature ) }"` );
	headers.delete( 'Host' ); // fetch ji nastaví sám (Workers vlastní Host nepřijmou)
	return headers;
};

/**
* Podepsaný požadavek (fetch s hlavičkami ze signedHeaders()).
*
* @param {Object} options jako signedHeaders() + fetch (pro testy), userAgent, timeoutMs
* @returns {Promise<Response>}
*/
export const signedFetch = async function ( options )
{

	/** @type {Headers} */
	const headers = await signedHeaders( options );

	if ( options.userAgent ) {
		headers.set( 'User-Agent', options.userAgent );
	}
	return ( options.fetch ?? fetch )( options.url, {
		method: options.method ?? 'GET',
		headers,
		body: options.body ?? undefined,
		redirect: 'manual', // přesměrování by podpis (request-target, host) zneplatnilo – volající ho vyhodnotí sám
		signal: AbortSignal.timeout( options.timeoutMs ?? 10000 ),
	} );
};

// -----------------------------------------------------------------------------------------------------------------------------
// Ověření

/** @returns {Boolean} obsahuje hlavička Digest SHA-256 s hodnotou expected? (víc algoritmů oddělených čárkou) */
const digestMatches = function ( /** @type {String|null} */ header, /** @type {String} */ expected )
{

	/** @type {String} */
	const wanted = expected.slice( 'SHA-256='.length );

	return String( header ?? '' ).split( ',' ).some( ( item ) => {

		/** @type {Number} */
		const separator = item.indexOf( '=' );

		return separator > 0 && item.slice( 0, separator ).trim().toUpperCase() === 'SHA-256' && item.slice( separator + 1 ).trim() === wanted;
	} );
};

/**
* Předběžná kontrola podpisu bez klíče: tvar hlavičky, algoritmus, podepsané hlavičky, čas a Digest. Volající pak podle
* keyId najde klíč a zavolá verifyParsed().
*
* @param {Object} parts { method, url (URL), headers (Headers), body (Uint8Array|null), now (sekundy) }
* @returns {Promise<Object>} { ok: true, parsed } nebo { ok: false, error: kód z VERIFY_ERRORS, message }
*/
export const checkRequest = async function ( { method, url, headers, body = null, now = Math.floor( Date.now() / 1000 ) } )
{

	/** @type {Object|null} */
	const parsed = parseSignature( headers.get( 'signature' ) );

	if ( !parsed ) {
		return { ok: false, error: VERIFY_ERRORS.MISSING, message: 'Požadavek nemá čitelnou hlavičku Signature.' };
	}
	if ( parsed.algorithm !== '' && !ACCEPTED_ALGORITHMS.has( parsed.algorithm ) ) {
		return { ok: false, error: VERIFY_ERRORS.ALGORITHM, message: `Algoritmus podpisu ${ parsed.algorithm } web nepodporuje (jen rsa-sha256 / hs2019 s klíčem RSA).` };
	}

	/** @type {Boolean} */
	const hasBody = body !== null && body.length > 0;

	/** @type {Boolean} */
	const timed = parsed.headers.includes( 'date' ) || parsed.headers.includes( '(created)' );

	if ( !parsed.headers.includes( '(request-target)' ) || !parsed.headers.includes( 'host' ) || !timed || ( hasBody && !parsed.headers.includes( 'digest' ) ) ) {
		return { ok: false, error: VERIFY_ERRORS.HEADERS, message: 'Podpis musí pokrývat (request-target), host, date (nebo (created)) a u těla digest.' };
	}

	/** @type {Number|null} */
	let time = parsed.headers.includes( '(created)' ) ? parsed.created : null;

	if ( parsed.headers.includes( 'date' ) ) {

		/** @type {Number} */
		const date = Date.parse( headers.get( 'date' ) ?? '' );

		time = Number.isFinite( date ) ? Math.floor( date / 1000 ) : null;
	}
	if ( time === null || time < now - MAX_AGE_SECONDS || time > now + MAX_SKEW_SECONDS || ( parsed.expires !== null && parsed.expires < now ) ) {
		return { ok: false, error: VERIFY_ERRORS.EXPIRED, message: 'Čas podpisu chybí nebo je mimo povolené okno (12 hodin zpět, 1 hodina dopředu).' };
	}
	if ( hasBody && !digestMatches( headers.get( 'digest' ), await digestOf( body ) ) ) {
		return { ok: false, error: VERIFY_ERRORS.DIGEST, message: 'Tělo požadavku neodpovídá hlavičce Digest.' };
	}
	if ( signingString( parsed.headers, { method, url, headers, created: parsed.created, expires: parsed.expires } ) === null ) {
		return { ok: false, error: VERIFY_ERRORS.HEADERS, message: 'V požadavku chybí některá z podepsaných hlaviček.' };
	}
	return { ok: true, parsed };
};

/**
* Ověří podpis (po checkRequest()) veřejným klíčem v PEM.
*
* @param {Object} parsed výsledek parseSignature()
* @param {Object} parts { method, url (URL), headers (Headers) }
* @returns {Promise<Boolean>}
*/
export const verifyParsed = async function ( parsed, { method, url, headers }, /** @type {String} */ publicKeyPem )
{

	/** @type {String|null} */
	const text = signingString( parsed.headers, { method, url, headers, created: parsed.created, expires: parsed.expires } );

	if ( text === null ) {
		return false;
	}
	try {
		return await crypto.subtle.verify( RSA_ALGORITHM, await importPublicKey( publicKeyPem ), parsed.signature, encoder.encode( text ) );
	} catch {
		return false;
	}
};
