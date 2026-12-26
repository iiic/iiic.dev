/**
* [2026-12-09] Kontrola certifikátů a TLS živého statického webu. Spouští ji workflow .github/workflows/tls-check.yml každý
* den, ručně a po změně domény. Kontroluje doménu ze souboru CNAME, její variantu s www / bez www (když má v DNS adresu),
* doménu API z .github/hosting.env (řádek API_HOST, zapisuje ho export) a další domény z proměnné DDT_TLS_HOSTS nebo
* z parametrů příkazu. U každé ověří:
* - certifikát: důvěryhodnost a úplnost řetězce, shodu s doménou, expiraci (i mezilehlých certifikátů), sílu klíče
*   a podpisu, délku platnosti, vložené záznamy Certificate Transparency (SCT), Must-Staple,
* - zneplatnění (revokaci) všech certifikátů řetězce přímo u certifikační autority: seznam CRL (s ověřením podpisu)
*   a OCSP (dotaz i odpověď přiložená serverem, s ověřením podpisu), včetně důvodu (např. kompromitace klíče),
* - protokoly a šifry: TLS 1.3, zastaralé TLS 1.0/1.1, šifry bez forward secrecy, 3DES, NULL, slabé parametry DH,
* - HTTP: přesměrování http:// → https://, hlavičku Strict-Transport-Security, stav stránky,
* - DNS: záznamy CAA (smí CA, která certifikát vydala, pro doménu vydávat?),
* a pro doménu jednou (služby třetích stran, vypnout jde parametrem --skip-services / proměnnou DDT_TLS_SKIP_SERVICES):
* - uniklé klíče: veřejné klíče certifikátů webu i všech platných certifikátů domény z CT v databázi kompromitovaných
*   klíčů pwnedkeys.com,
* - Certificate Transparency (Cert Spotter): platné certifikáty domény a subdomén od CA, které web nepoužívá ani
*   nepovoluje CAA (možné zneužití), certifikáty zneplatněné kvůli kompromitaci klíče, nově vydané,
* - registraci domény (RDAP přes rdap.org): expiraci, pozastavení (hold), mazání, DNSSEC,
* - seznam HSTS preload (hstspreload.org),
* - [2026-12-23] Google Safe Browsing vlastního webu (úvodní stránka a stránky ze sitemapy) přes Pages Function
*   /api/safe-browsing – jen na Cloudflare Pages (CLOUDFLARE_PAGES=true v .github/hosting.env); klíč GOOGLE_API_KEY je
*   v tajných proměnných projektu Pages, workflow ho nepotřebuje. Nález = chyba (prohlížeče na stránky ukazují varování),
* a na hlavní doméně /.well-known/security.txt (pole Expires a Contact, RFC 9116).
*
* Úrovně: chyba (skript skončí kódem 1, workflow chybou a GitHub pošle e-mail), varování, doporučení, informace.
* Na GitHubu (GITHUB_ACTIONS) píše anotace a souhrn běhu (GITHUB_STEP_SUMMARY).
*
* Ručně (Node.js 22+, bez balíčků z npm):
*   node .site-checks/tls-check.mjs                    domény z CNAME a .github/hosting.env (+ DDT_TLS_HOSTS)
*   node .site-checks/tls-check.mjs example.cz host:8443   jen vypsané domény (i s portem)
*   node .site-checks/tls-check.mjs --skip-services    bez dotazů na Cert Spotter, pwnedkeys.com, RDAP, hstspreload.org a Safe Browsing
* Proměnné: DDT_TLS_HOSTS (další domény), DDT_TLS_CAS (další povolené CA jako domény z CAA, např. sectigo.com),
* DDT_TLS_SKIP_SERVICES=true, CERTSPOTTER_API_TOKEN (API klíč sslmate.com, bez něj 100 dotazů za hodinu).
* Testy (bez sítě): node --test .site-checks/tls-check.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import crypto from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ERROR = 'error';
export const WARNING = 'warning';
export const NOTICE = 'notice';
export const INFO = 'info';
const LEVEL_ORDER = [ ERROR, WARNING, NOTICE, INFO ];
const LEVEL_LABELS = { [ ERROR ]: 'CHYBA', [ WARNING ]: 'VAROVÁNÍ', [ NOTICE ]: 'DOPORUČENÍ', [ INFO ]: 'OK' };
const LEVEL_ICONS = { [ ERROR ]: '❌', [ WARNING ]: '⚠️', [ NOTICE ]: '💡', [ INFO ]: '✅' };

const DAY = 86400000;
export const LIMITS = Object.freeze( {
	// Expirace certifikátu podle délky platnosti (expiryLevel()): automatická obnova (Let's Encrypt, Google Trust Services
	// na Cloudflare i GitHub Pages) proběhne zhruba ve třetině zbývající platnosti, takže čtvrtina znamená zpožděnou obnovu.
	certificateErrorShare: 1 / 6, certificateErrorMaxDays: 14,
	certificateWarningShare: 1 / 4, certificateWarningMaxDays: 30,
	maxLifetimeDays: 398, // prohlížeče certifikáty s delší platností odmítají (od 1. 9. 2020)
	rsaMinBits: 2048,
	dhMinBits: 2048,
	domainErrorDays: 7, domainWarningDays: 30, // registrace domény (RDAP)
	securityTxtWarningDays: 30,
	hstsRecommendedSeconds: 31536000, // rok – i podmínka seznamu HSTS preload
	ctRecentDays: 7,
	ctMaxPages: 20,
	pwnedKeysMax: 30,
	timeout: 15000,
	downloadTimeout: 30000,
	maxDownloadBytes: 64 * 1024 * 1024, // seznamy CRL velkých CA mají desítky MB
	maxPageBytes: 256 * 1024,
	safeBrowsingMaxParts: 10, // [2026-12-23] části /api/safe-browsing (po 200 adresách – functions/_lib/safe-browsing.js)
	safeBrowsingListed: 10, // nebezpečných stránek vypsaných v hlášení
} );
const USER_AGENT = 'ddt-tls-check/1.0';
const SKIP_SERVICES_ARGUMENT = '--skip-services';
const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const CLOUDFLARE_TOOL = 'WordPress: Nástroje → Nastavení Cloudflare';
const CLOUDFLARE = 'cloudflare';
const GITHUB = 'github';
// Kde se co nastavuje – podle platformy, která doménu obsluhuje (platformOf(): hlavičky odpovědi, jinak .github/hosting.env).
const HINTS = Object.freeze( {
	https: { [ CLOUDFLARE ]: `${ CLOUDFLARE_TOOL } → Vždy používat HTTPS (Cloudflare: SSL/TLS → Edge Certificates → Always Use HTTPS)`, [ GITHUB ]: 'GitHub: Settings → Pages → Enforce HTTPS' },
	hsts: { [ CLOUDFLARE ]: `${ CLOUDFLARE_TOOL } → Strict-Transport-Security (Cloudflare: SSL/TLS → Edge Certificates → HSTS)`, [ GITHUB ]: 'GitHub Pages vlastní hlavičky nastavit neumí – HSTS jde přidat jen přes proxy (např. Cloudflare)' },
	tlsVersion: { [ CLOUDFLARE ]: `${ CLOUDFLARE_TOOL } → Minimální verze TLS (Cloudflare: SSL/TLS → Edge Certificates → Minimum TLS Version)`, [ GITHUB ]: 'na GitHub Pages to nastavit nejde' },
	ciphers: { [ CLOUDFLARE ]: 'Cloudflare: SSL/TLS → Edge Certificates → Cipher suites, jen s placeným Advanced Certificate Manager', [ GITHUB ]: 'na GitHub Pages to nastavit nejde' },
	renewal: { [ CLOUDFLARE ]: 'Cloudflare: SSL/TLS → Edge Certificates', [ GITHUB ]: 'GitHub: Settings → Pages (Custom domain, Enforce HTTPS)' },
	caa: { [ CLOUDFLARE ]: 'Cloudflare k vlastním záznamům CAA sám doplní CA, které pro Universal SSL používá', [ GITHUB ]: 'GitHub Pages používá Let\'s Encrypt' },
} );
const hint = ( topic, platform ) => HINTS[ topic ][ platform ] ?? Object.values( HINTS[ topic ] ).join( '; ' );

export function platformOf( headers, fallback = null ) // cloudflare / github / null podle hlaviček odpovědi webu
{
	const server = String( headers?.server ?? '' ).toLowerCase();
	if ( server === 'cloudflare' || headers?.[ 'cf-ray' ] ) {
		return CLOUDFLARE;
	}
	if ( server === 'github.com' || headers?.[ 'x-github-request-id' ] ) {
		return GITHUB;
	}
	return fallback;
}

export const OID = Object.freeze( {
	crlDistributionPoints: '2.5.29.31',
	authorityInfoAccess: '1.3.6.1.5.5.7.1.1',
	ocsp: '1.3.6.1.5.5.7.48.1',
	ocspBasic: '1.3.6.1.5.5.7.48.1.1',
	ocspSigning: '1.3.6.1.5.5.7.3.9',
	sctList: '1.3.6.1.4.1.11129.2.4.2',
	tlsFeature: '1.3.6.1.5.5.7.1.24',
	crlReason: '2.5.29.21',
	sha1: '1.3.14.3.2.26',
} );
// Podpisové algoritmy, které jde ověřit přes crypto.verify() (OID → hash; null = Ed25519/Ed448). RSA-PSS chybí – podpis
// s ním se hlásí jako neověřitelný, ne jako chybný.
const SIGNATURE_ALGORITHMS = Object.freeze( {
	'1.2.840.113549.1.1.4': [ 'md5WithRSAEncryption', 'md5' ],
	'1.2.840.113549.1.1.5': [ 'sha1WithRSAEncryption', 'sha1' ],
	'1.2.840.113549.1.1.11': [ 'sha256WithRSAEncryption', 'sha256' ],
	'1.2.840.113549.1.1.12': [ 'sha384WithRSAEncryption', 'sha384' ],
	'1.2.840.113549.1.1.13': [ 'sha512WithRSAEncryption', 'sha512' ],
	'1.2.840.10045.4.1': [ 'ecdsa-with-SHA1', 'sha1' ],
	'1.2.840.10045.4.3.2': [ 'ecdsa-with-SHA256', 'sha256' ],
	'1.2.840.10045.4.3.3': [ 'ecdsa-with-SHA384', 'sha384' ],
	'1.2.840.10045.4.3.4': [ 'ecdsa-with-SHA512', 'sha512' ],
	'1.3.101.112': [ 'Ed25519', null ],
	'1.3.101.113': [ 'Ed448', null ],
} );
const WEAK_HASHES = [ 'md5', 'sha1' ];
const REVOCATION_REASONS = Object.freeze( {
	0: 'neuveden', 1: 'kompromitace soukromého klíče (keyCompromise)', 2: 'kompromitace certifikační autority (cACompromise)',
	3: 'změna údajů (affiliationChanged)', 4: 'nahrazen jiným certifikátem (superseded)', 5: 'ukončení provozu (cessationOfOperation)',
	6: 'pozastaven (certificateHold)', 8: 'odebrán ze seznamu (removeFromCRL)', 9: 'odebrání oprávnění (privilegeWithdrawn)',
	10: 'kompromitace autority atributů (aACompromise)',
} );
const KEY_COMPROMISE = 1;
const CA_HINT = 'domény CA ze záznamu CAA, např. sectigo.com';
// Certifikační autority → domény pro záznam CAA (organizace O= ve vydavateli certifikátu). Přednost má issuer.caa_domains
// z Cert Spotteru, tahle tabulka je pro běh bez služeb a pro CA, které Cert Spotter nezná.
export const CA_DOMAINS = Object.freeze( [
	[ /let'?s encrypt/i, [ 'letsencrypt.org' ] ],
	[ /google trust services/i, [ 'pki.goog' ] ],
	[ /ssl\.com|ssl corporation/i, [ 'ssl.com' ] ],
	[ /sectigo|comodo|usertrust|zerossl/i, [ 'sectigo.com', 'comodoca.com', 'comodo.com', 'usertrust.com', 'trust-provider.com' ] ],
	[ /digicert|geotrust|thawte|rapidssl|symantec/i, [ 'digicert.com', 'geotrust.com', 'thawte.com', 'rapidssl.com', 'symantec.com', 'digitalcertvalidation.com' ] ],
	[ /globalsign/i, [ 'globalsign.com' ] ],
	[ /amazon/i, [ 'amazon.com', 'amazontrust.com', 'awstrust.com', 'amazonaws.com' ] ],
	[ /microsoft/i, [ 'microsoft.com' ] ],
	[ /buypass/i, [ 'buypass.com', 'buypass.no' ] ],
	[ /entrust/i, [ 'entrust.net', 'affirmtrust.com' ] ],
	[ /certum|asseco|unizeto/i, [ 'certum.pl', 'certum.eu' ] ],
	[ /actalis/i, [ 'actalis.it' ] ],
	[ /harica|hellenic academic/i, [ 'harica.gr' ] ],
] );
// CA, které hosting z .github/hosting.env používá sám (i záložní certifikáty) – bez záznamů CAA se jejich certifikáty
// v CT neberou jako podezřelé. Cloudflare Universal SSL: Let's Encrypt, Google Trust Services, SSL.com; GitHub Pages: Let's Encrypt.
const HOSTING_CAS = Object.freeze( {
	CLOUDFLARE_PAGES: [ 'letsencrypt.org', 'pki.goog', 'ssl.com' ],
	GITHUB_PAGES: [ 'letsencrypt.org' ],
} );
const AUTHORIZATION_ERRORS = Object.freeze( {
	CERT_HAS_EXPIRED: 'certifikát vypršel',
	CERT_NOT_YET_VALID: 'certifikát ještě neplatí',
	DEPTH_ZERO_SELF_SIGNED_CERT: 'certifikát je podepsaný sám sebou (nevydala ho důvěryhodná CA)',
	SELF_SIGNED_CERT_IN_CHAIN: 'řetězec končí nedůvěryhodnou kořenovou autoritou',
	UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'vydavatel certifikátu není důvěryhodný nebo server neposílá mezilehlý certifikát (neúplný řetězec)',
	UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'server neposílá mezilehlý certifikát (neúplný řetězec) – část prohlížečů stránku nenačte',
	CERT_REVOKED: 'certifikát je zneplatněný',
	CERT_SIGNATURE_FAILURE: 'podpis certifikátu nesedí',
	CERT_UNTRUSTED: 'certifikát není důvěryhodný',
	INVALID_CA: 'vydavatel není certifikační autorita',
	CERT_CHAIN_TOO_LONG: 'řetězec certifikátů je příliš dlouhý',
	ERR_TLS_CERT_ALTNAME_INVALID: 'certifikát nepatří k doméně',
} );

/* ---------- DER (ASN.1) – čtení a zápis bez knihoven ---------- */

export function derNode( buffer, offset = 0 ) // jeden prvek: { tag, start, end, content, raw }
{
	if ( offset + 2 > buffer.length ) {
		throw new Error( 'DER: neúplná data' );
	}
	const tag = buffer[ offset ];
	if ( ( tag & 0x1f ) === 0x1f ) {
		throw new Error( 'DER: vícebajtová značka není podporovaná' );
	}
	let length = buffer[ offset + 1 ];
	let start = offset + 2;
	if ( length & 0x80 ) {
		const bytes = length & 0x7f;
		if ( bytes === 0 || bytes > 4 || start + bytes > buffer.length ) {
			throw new Error( 'DER: neplatná délka' );
		}
		length = 0;
		for ( let index = 0; index < bytes; index++ ) {
			length = length * 256 + buffer[ start + index ];
		}
		start += bytes;
	}
	const end = start + length;
	if ( end > buffer.length ) {
		throw new Error( 'DER: délka přesahuje data' );
	}
	return {
		tag, start, end, buffer,
		get content() { return buffer.subarray( start, end ); },
		get raw() { return buffer.subarray( offset, end ); },
	};
}

export function derChildren( node )
{
	const children = [];
	for ( let offset = node.start; offset < node.end; ) {
		const child = derNode( node.buffer, offset );
		if ( child.end > node.end ) {
			throw new Error( 'DER: prvek přesahuje rodiče' );
		}
		children.push( child );
		offset = child.end;
	}
	return children;
}

export function derOid( node )
{
	const parts = [];
	let value = 0n;
	for ( const byte of node.content ) {
		value = ( value << 7n ) | BigInt( byte & 0x7f );
		if ( !( byte & 0x80 ) ) {
			parts.push( value );
			value = 0n;
		}
	}
	const first = parts.shift() ?? 0n;
	const top = first < 80n ? first / 40n : 2n;
	return [ top, first - top * 40n, ...parts ].join( '.' );
}

export function derTime( node ) // UTCTime (0x17) nebo GeneralizedTime (0x18) → Date
{
	const text = node.content.toString( 'latin1' );
	const match = node.tag === 0x17
		? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec( text )
		: /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec( text );
	if ( !match || ( node.tag !== 0x17 && node.tag !== 0x18 ) ) {
		throw new Error( 'DER: neplatný čas ' + text );
	}
	let year = Number( match[ 1 ] );
	if ( node.tag === 0x17 ) {
		year += year >= 50 ? 1900 : 2000;
	}
	return new Date( Date.UTC( year, Number( match[ 2 ] ) - 1, Number( match[ 3 ] ), Number( match[ 4 ] ), Number( match[ 5 ] ), Number( match[ 6 ] ) ) );
}

export function normalizeSerial( value ) // sériové číslo jako hex malými písmeny bez úvodních nul (X509Certificate i DER)
{
	return String( value ).toLowerCase().replace( /[^0-9a-f]/g, '' ).replace( /^0+(?=.)/, '' );
}

const derLength = ( length ) => {
	if ( length < 0x80 ) {
		return Buffer.from( [ length ] );
	}
	const bytes = [];
	for ( let rest = length; rest > 0; rest = Math.floor( rest / 256 ) ) {
		bytes.unshift( rest & 0xff );
	}
	return Buffer.from( [ 0x80 | bytes.length, ...bytes ] );
};
const timeText = ( date, digits ) => date.toISOString().replace( /[-:T]/g, '' ).slice( 4 - digits, 14 ) + 'Z';
export const der = Object.freeze( {
	tlv: ( tag, ...parts ) => {
		const content = Buffer.concat( parts.flat().map( ( part ) => Buffer.from( part ) ) );
		return Buffer.concat( [ Buffer.from( [ tag ] ), derLength( content.length ), content ] );
	},
	sequence: ( ...parts ) => der.tlv( 0x30, ...parts ),
	set: ( ...parts ) => der.tlv( 0x31, ...parts ),
	integer: ( value ) => { // Buffer bez znaménka, číslo nebo BigInt (nezáporné)
		let bytes = Buffer.isBuffer( value ) ? value : Buffer.from( BigInt( value ).toString( 16 ).padStart( 2, '0' ).replace( /^(.(..)*)$/, '0$1' ), 'hex' );
		let first = 0;
		while ( first < bytes.length - 1 && bytes[ first ] === 0 && !( bytes[ first + 1 ] & 0x80 ) ) {
			first++;
		}
		bytes = bytes.subarray( first );
		return der.tlv( 0x02, bytes[ 0 ] & 0x80 ? Buffer.concat( [ Buffer.from( [ 0 ] ), bytes ] ) : bytes );
	},
	oid: ( text ) => {
		const numbers = text.split( '.' ).map( BigInt );
		const bytes = [];
		for ( const number of [ numbers[ 0 ] * 40n + numbers[ 1 ], ...numbers.slice( 2 ) ] ) {
			const chunk = [ Number( number & 0x7fn ) ];
			for ( let rest = number >> 7n; rest > 0n; rest >>= 7n ) {
				chunk.unshift( Number( rest & 0x7fn ) | 0x80 );
			}
			bytes.push( ...chunk );
		}
		return der.tlv( 0x06, Buffer.from( bytes ) );
	},
	null: () => Buffer.from( [ 0x05, 0x00 ] ),
	boolean: ( value ) => der.tlv( 0x01, Buffer.from( [ value ? 0xff : 0 ] ) ),
	enumerated: ( value ) => der.tlv( 0x0a, Buffer.from( [ value ] ) ),
	octetString: ( bytes ) => der.tlv( 0x04, bytes ),
	bitString: ( bytes ) => der.tlv( 0x03, Buffer.from( [ 0 ] ), bytes ),
	utf8: ( text ) => der.tlv( 0x0c, Buffer.from( text, 'utf8' ) ),
	utcTime: ( date ) => der.tlv( 0x17, Buffer.from( timeText( date, 2 ), 'latin1' ) ),
	generalizedTime: ( date ) => der.tlv( 0x18, Buffer.from( timeText( date, 4 ), 'latin1' ) ),
	context: ( number, ...parts ) => der.tlv( 0xa0 | number, ...parts ), // [n] složený (EXPLICIT i IMPLICIT SEQUENCE)
	contextPrimitive: ( number, bytes ) => der.tlv( 0x80 | number, bytes ), // [n] IMPLICIT jednoduchý (např. URI v GeneralName)
} );

/* ---------- certifikát, CRL, OCSP ---------- */

export function signatureAlgorithmOf( node ) // AlgorithmIdentifier → { oid, name, hash }
{
	const oid = derOid( derChildren( node )[ 0 ] );
	const known = SIGNATURE_ALGORITHMS[ oid ];
	return { oid, name: known ? known[ 0 ] : oid, hash: known ? known[ 1 ] : undefined };
}

export function verifySignature( algorithmNode, data, signatureNode, publicKey ) // true / false / null = algoritmus neumím ověřit
{
	const algorithm = signatureAlgorithmOf( algorithmNode );
	if ( algorithm.hash === undefined ) {
		return null;
	}
	try {
		return crypto.verify( algorithm.hash, data, publicKey, signatureNode.content.subarray( 1 ) );
	} catch {
		return false;
	}
}

export function parseCertificate( raw ) // údaje z DER certifikátu, které X509Certificate nedává
{
	const certificate = derNode( Buffer.from( raw ) );
	const [ tbs, algorithm ] = derChildren( certificate );
	const fields = derChildren( tbs );
	let index = fields[ 0 ].tag === 0xa0 ? 1 : 0;
	const serial = fields[ index++ ];
	index++; // podpis v TBS
	const issuer = fields[ index++ ];
	index++; // platnost
	index++; // subjekt
	const spki = fields[ index++ ];
	const extensions = new Map();
	for ( ; index < fields.length; index++ ) {
		if ( fields[ index ].tag !== 0xa3 ) {
			continue;
		}
		for ( const extension of derChildren( derChildren( fields[ index ] )[ 0 ] ) ) {
			const parts = derChildren( extension );
			extensions.set( derOid( parts[ 0 ] ), {
				critical: parts.length === 3 && parts[ 1 ].tag === 0x01 && parts[ 1 ].content[ 0 ] !== 0,
				value: parts[ parts.length - 1 ].content,
			} );
		}
	}
	return {
		serial: normalizeSerial( serial.content.toString( 'hex' ) ),
		serialBytes: Buffer.from( serial.content ),
		issuerName: Buffer.from( issuer.raw ),
		spki: Buffer.from( spki.raw ),
		publicKeyBits: Buffer.from( derChildren( spki )[ 1 ].content.subarray( 1 ) ), // BIT STRING bez bajtu nevyužitých bitů
		signatureAlgorithm: signatureAlgorithmOf( algorithm ),
		extensions,
	};
}

const collectUris = ( node, found = [] ) => {
	for ( const child of derChildren( node ) ) {
		if ( child.tag === 0x86 ) {
			found.push( child.content.toString( 'latin1' ) );
		} else if ( child.tag & 0x20 ) {
			collectUris( child, found );
		}
	}
	return found;
};

export function crlUrlsOf( info )
{
	const extension = info.extensions.get( OID.crlDistributionPoints );
	return extension ? collectUris( derNode( extension.value ) ).filter( ( url ) => /^https?:\/\//i.test( url ) ) : [];
}

export function ocspUrlsOf( info )
{
	const extension = info.extensions.get( OID.authorityInfoAccess );
	if ( !extension ) {
		return [];
	}
	return derChildren( derNode( extension.value ) )
		.map( derChildren )
		.filter( ( [ method, location ] ) => derOid( method ) === OID.ocsp && location?.tag === 0x86 )
		.map( ( [ , location ] ) => location.content.toString( 'latin1' ) )
		.filter( ( url ) => /^https?:\/\//i.test( url ) );
}

export function sctCountOf( info ) // počet záznamů SCT vložených do certifikátu (RFC 6962)
{
	const extension = info.extensions.get( OID.sctList );
	if ( !extension ) {
		return 0;
	}
	const data = derNode( extension.value ).content;
	const end = Math.min( data.length, 2 + data.readUInt16BE( 0 ) );
	let count = 0;
	for ( let offset = 2; offset + 2 <= end; count++ ) {
		offset += 2 + data.readUInt16BE( offset );
	}
	return count;
}

export function isMustStaple( info ) // rozšíření TLS Feature se status_request (5)
{
	const extension = info.extensions.get( OID.tlsFeature );
	return !!extension && derChildren( derNode( extension.value ) ).some( ( node ) => node.tag === 0x02 && normalizeSerial( node.content.toString( 'hex' ) ) === '5' );
}

export function parseCrl( raw )
{
	const list = derNode( Buffer.from( raw ) );
	const [ tbs, algorithm, signature ] = derChildren( list );
	const fields = derChildren( tbs );
	let index = fields[ 0 ].tag === 0x02 ? 1 : 0;
	index++; // podpis v TBS
	const issuer = fields[ index++ ];
	const thisUpdate = derTime( fields[ index++ ] );
	let nextUpdate = null;
	if ( fields[ index ] && ( fields[ index ].tag === 0x17 || fields[ index ].tag === 0x18 ) ) {
		nextUpdate = derTime( fields[ index++ ] );
	}
	const revoked = fields[ index ]?.tag === 0x30 ? fields[ index ] : null;
	return { tbs: tbs.raw, algorithm, signature, issuerName: Buffer.from( issuer.raw ), thisUpdate, nextUpdate, revoked };
}

export function findInCrl( crl, serial ) // { date, reason } nebo null
{
	if ( !crl.revoked ) {
		return null;
	}
	for ( const entry of derChildren( crl.revoked ) ) {
		const parts = derChildren( entry );
		if ( normalizeSerial( parts[ 0 ].content.toString( 'hex' ) ) !== serial ) {
			continue;
		}
		let reason = null;
		for ( const extension of parts[ 2 ] ? derChildren( parts[ 2 ] ) : [] ) {
			const items = derChildren( extension );
			if ( derOid( items[ 0 ] ) === OID.crlReason ) {
				reason = derNode( items[ items.length - 1 ].content ).content[ 0 ];
			}
		}
		return { date: derTime( parts[ 1 ] ), reason };
	}
	return null;
}

export function ocspRequestOf( info, issuerInfo ) // OCSPRequest (RFC 6960) pro jeden certifikát, CertID s SHA-1
{
	const sha1 = ( data ) => crypto.createHash( 'sha1' ).update( data ).digest();
	return der.sequence( der.sequence( der.sequence( der.sequence( der.sequence(
		der.sequence( der.oid( OID.sha1 ), der.null() ),
		der.octetString( sha1( info.issuerName ) ),
		der.octetString( sha1( issuerInfo.publicKeyBits ) ),
		der.tlv( 0x02, info.serialBytes ),
	) ) ) ) );
}

export function parseOcspResponse( raw, serial, issuer ) // issuer = X509Certificate vydavatele
{
	const parts = derChildren( derNode( Buffer.from( raw ) ) );
	const status = parts[ 0 ].content[ 0 ];
	if ( status !== 0 ) {
		const statuses = { 1: 'chybný dotaz', 2: 'vnitřní chyba', 3: 'zkuste později', 5: 'vyžaduje podpis', 6: 'neoprávněný dotaz' };
		return { problem: 'OCSP odpověděl stavem ' + ( statuses[ status ] ?? status ) };
	}
	const [ type, octets ] = derChildren( derChildren( parts[ 1 ] )[ 0 ] );
	if ( derOid( type ) !== OID.ocspBasic ) {
		return { problem: 'neznámý typ odpovědi OCSP' };
	}
	const [ tbs, algorithm, signature, certificates ] = derChildren( derNode( octets.content ) );
	const data = derChildren( tbs );
	const responses = data[ ( data[ 0 ].tag === 0xa0 ? 1 : 0 ) + 2 ]; // verze, responderID, producedAt
	for ( const single of derChildren( responses ) ) {
		const items = derChildren( single );
		if ( normalizeSerial( derChildren( items[ 0 ] )[ 3 ].content.toString( 'hex' ) ) !== serial ) {
			continue;
		}
		const result = { status: 'unknown', thisUpdate: derTime( items[ 2 ] ), nextUpdate: null, revokedAt: null, reason: null };
		if ( items[ 3 ]?.tag === 0xa0 ) {
			result.nextUpdate = derTime( derChildren( items[ 3 ] )[ 0 ] );
		}
		if ( items[ 1 ].tag === 0x80 ) {
			result.status = 'good';
		} else if ( items[ 1 ].tag === 0xa1 ) {
			const revoked = derChildren( items[ 1 ] );
			result.status = 'revoked';
			result.revokedAt = derTime( revoked[ 0 ] );
			result.reason = revoked[ 1 ] ? derChildren( revoked[ 1 ] )[ 0 ].content[ 0 ] : null;
		}
		result.verified = verifyOcspSignature( tbs.raw, algorithm, signature, certificates, issuer );
		return result;
	}
	return { problem: 'odpověď OCSP neobsahuje dotazovaný certifikát' };
}

function verifyOcspSignature( data, algorithm, signature, certificates, issuer ) // podepsal vydavatel, nebo jím pověřený responder (EKU OCSPSigning)
{
	const direct = verifySignature( algorithm, data, signature, issuer.publicKey );
	if ( direct !== false ) {
		return direct;
	}
	const list = certificates?.tag === 0xa0 ? derChildren( derChildren( certificates )[ 0 ] ) : [];
	for ( const node of list ) {
		let responder;
		try {
			responder = new crypto.X509Certificate( node.raw );
		} catch {
			continue;
		}
		const usages = responder.extKeyUsage ?? responder.keyUsage ?? [];
		if ( responder.checkIssued( issuer ) && responder.verify( issuer.publicKey ) && usages.includes( OID.ocspSigning ) ) {
			if ( verifySignature( algorithm, data, signature, responder.publicKey ) ) {
				return true;
			}
		}
	}
	return false;
}

/* ---------- pomocné funkce ---------- */

const plural = ( count, one, few, many ) => count + ' ' + ( count === 1 ? one : count >= 2 && count <= 4 ? few : many );
export const daysText = ( milliseconds ) => plural( Math.floor( milliseconds / DAY ), 'den', 'dny', 'dní' );
export const dateText = ( date ) => `${ date.getUTCDate() }. ${ date.getUTCMonth() + 1 }. ${ date.getUTCFullYear() }`;
const reasonText = ( reason ) => reason === null || reason === undefined ? '' : ', důvod: ' + ( REVOCATION_REASONS[ reason ] ?? reason );
const describeError = ( error ) => {
	const message = error?.cause?.message ?? error?.message ?? String( error );
	const code = error?.cause?.code ?? error?.code;
	return code && !message.includes( code ) ? `${ message } (${ code })` : message;
};
const HANDSHAKE_ERRORS = [ // důvody selhání spojení TLS (OpenSSL / Node.js) → čeština
	[ /unsupported protocol|protocol version|wrong ssl version/i, 'server umí jen zastaralé verze TLS (1.0/1.1), které prohlížeče už nepodporují' ],
	[ /dh key too small/i, 'server používá slabé parametry výměny klíčů DH' ],
	[ /handshake failure|no shared cipher|sslv3 alert/i, 'server nenabízí žádnou šifru, kterou podporují současné prohlížeče' ],
	[ /wrong version number|packet length too long|unexpected eof/i, 'na portu neběží TLS (HTTPS)' ],
	[ /ECONNREFUSED/, 'port neodpovídá (spojení odmítnuto)' ],
	[ /ETIMEDOUT|časový limit/i, 'vypršel časový limit spojení' ],
	[ /ECONNRESET/, 'server spojení ukončil' ],
	[ /unrecognized name/i, 'server doménu nezná (SNI)' ],
];
const handshakeErrorText = ( error ) => {
	const text = describeError( error );
	const known = HANDSHAKE_ERRORS.find( ( [ pattern ] ) => pattern.test( text ) );
	const reason = ( /SSL routines:[^:]*:([^:]+)/.exec( text ) ?? [] )[ 1 ] ?? error?.code ?? '';
	return known ? known[ 1 ] + ( reason ? ` (${ reason })` : '' ) : text;
};
const issuerField = ( name, field ) => ( new RegExp( '^' + field + '=(.*)$', 'm' ).exec( name ?? '' ) ?? [] )[ 1 ] ?? '';
const issuerLabel = ( certificate ) => {
	const organization = issuerField( certificate.issuer, 'O' );
	const commonName = issuerField( certificate.issuer, 'CN' );
	return organization && commonName ? `${ organization } (${ commonName })` : organization || commonName || certificate.issuer;
};
const subjectLabel = ( certificate ) => issuerField( certificate.subject, 'CN' ) || issuerField( certificate.subject, 'O' ) || certificate.subject;
const validFrom = ( certificate ) => certificate.validFromDate ?? new Date( certificate.validFrom );
const validTo = ( certificate ) => certificate.validToDate ?? new Date( certificate.validTo );
function sha256Hex( data )
{
	return crypto.createHash( 'sha256' ).update( data ).digest( 'hex' );
}

export function expiryLevel( notBefore, notAfter, now ) // podle podílu ze zbývající platnosti (krátké certifikáty se obnovují dřív)
{
	const left = notAfter - now;
	if ( left <= 0 ) {
		return ERROR;
	}
	const lifetime = Math.max( notAfter - notBefore, DAY );
	const errorAt = Math.min( lifetime * LIMITS.certificateErrorShare, LIMITS.certificateErrorMaxDays * DAY );
	const warningAt = Math.max( errorAt, Math.min( lifetime * LIMITS.certificateWarningShare, LIMITS.certificateWarningMaxDays * DAY ) );
	return left < errorAt ? ERROR : left < warningAt ? WARNING : INFO;
}

export function caaDomainsOf( issuer ) // vydavatel (X509Certificate.issuer) → domény CA pro záznam CAA
{
	const organization = issuerField( issuer, 'O' ) || issuer;
	return CA_DOMAINS.find( ( [ pattern ] ) => pattern.test( organization ) )?.[ 1 ] ?? [];
}

export function evaluateCaa( records, caDomains, wildcard = false ) // { restricted, allowed, list }
{
	const valueOf = ( value ) => String( value ).split( ';' )[ 0 ].trim().toLowerCase();
	const issue = records.filter( ( record ) => record.issue !== undefined ).map( ( record ) => valueOf( record.issue ) );
	const issueWild = records.filter( ( record ) => record.issuewild !== undefined ).map( ( record ) => valueOf( record.issuewild ) );
	const relevant = wildcard && issueWild.length ? issueWild : issue;
	if ( !relevant.length ) {
		return { restricted: false, allowed: true, list: [] };
	}
	const list = relevant.filter( Boolean );
	return { restricted: true, allowed: caDomains.some( ( domain ) => list.includes( domain ) ), list };
}

export function parseHsts( value )
{
	if ( value === undefined || value === null ) {
		return null;
	}
	const directives = {};
	for ( const part of String( value ).split( ',' )[ 0 ].split( ';' ) ) {
		const [ name, ...rest ] = part.split( '=' );
		if ( name.trim() ) {
			directives[ name.trim().toLowerCase() ] = rest.length ? rest.join( '=' ).trim().replace( /^"|"$/g, '' ) : true;
		}
	}
	const maxAge = /^\d+$/.test( String( directives[ 'max-age' ] ?? '' ) ) ? Number( directives[ 'max-age' ] ) : null;
	return { maxAge, includeSubDomains: 'includesubdomains' in directives, preload: 'preload' in directives };
}

export function parseSecurityTxt( text )
{
	const fields = {};
	for ( const line of String( text ).split( /\r?\n/ ) ) {
		const match = /^([A-Za-z-]+):\s*(.*?)\s*$/.exec( line );
		if ( match && match[ 2 ] !== '' ) {
			( fields[ match[ 1 ].toLowerCase() ] ??= [] ).push( match[ 2 ] );
		}
	}
	const expires = fields.expires?.[ 0 ] ? new Date( fields.expires[ 0 ] ) : null;
	return { expires: expires && !Number.isNaN( expires.getTime() ) ? expires : null, expiresText: fields.expires?.[ 0 ] ?? null, contact: fields.contact ?? [] };
}

export function normalizeHost( value ) // doména (i s portem) z adresy / textu, nebo null
{
	let text = String( value ?? '' ).trim().toLowerCase();
	if ( !text ) {
		return null;
	}
	if ( !/^[a-z][a-z0-9+.-]*:\/\//.test( text ) ) {
		text = 'https://' + text;
	}
	let url;
	try {
		url = new URL( text );
	} catch {
		return null;
	}
	if ( !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test( url.hostname ) || /^[0-9.]+$/.test( url.hostname ) ) {
		return null;
	}
	return url.port && url.port !== '443' ? `${ url.hostname }:${ url.port }` : url.hostname;
}

export const splitHost = ( host ) => {
	const [ name, port ] = host.split( ':' );
	return { name, port: port ? Number( port ) : 443 };
};

export function wwwVariant( host ) // druhá varianta hlavní domény: example.cz ↔ www.example.cz
{
	const { name, port } = splitHost( host );
	if ( port !== 443 ) {
		return null;
	}
	if ( name.startsWith( 'www.' ) ) {
		return name.slice( 4 ).includes( '.' ) ? name.slice( 4 ) : null;
	}
	return name.split( '.' ).length === 2 ? 'www.' + name : null;
}

export function registrableDomain( host ) // přibližně (bez seznamu veřejných sufixů): poslední dvě části
{
	return splitHost( host ).name.split( '.' ).slice( -2 ).join( '.' );
}

export function readRepository( root ) // domény a hosting z repozitáře statického webu
{
	const hosts = [];
	const hosting = {};
	const cname = join( root, 'CNAME' );
	if ( existsSync( cname ) ) {
		const host = normalizeHost( readFileSync( cname, 'utf8' ).split( /\r?\n/ )[ 0 ] );
		if ( host ) {
			hosts.push( { host, role: 'web' } );
		}
	}
	const env = join( root, '.github', 'hosting.env' );
	if ( existsSync( env ) ) {
		for ( const line of readFileSync( env, 'utf8' ).split( /\r?\n/ ) ) {
			const match = /^([A-Z_]+)=(.*)$/.exec( line.trim() );
			if ( match ) {
				hosting[ match[ 1 ] ] = match[ 2 ].trim();
			}
		}
	}
	const api = normalizeHost( hosting.API_HOST );
	if ( api ) {
		hosts.push( { host: api, role: 'API' } );
	}
	return { hosts, hosting };
}

const splitList = ( value ) => String( value ?? '' ).split( /[\s,]+/ ).filter( Boolean );

/* ---------- síť ---------- */

export function handshake( host, options = {} ) // jedno spojení TLS; certifikát se neodmítá (ověřuje se zvlášť)
{
	const { name, port } = splitHost( host );
	return new Promise( ( resolvePromise, reject ) => {
		let stapled = null;
		const socket = tls.connect( { host: name, port, servername: name, rejectUnauthorized: false, ...options } );
		socket.setTimeout( LIMITS.timeout, () => socket.destroy( Object.assign( new Error( 'vypršel časový limit spojení' ), { code: 'ETIMEDOUT' } ) ) );
		socket.once( 'OCSPResponse', ( response ) => {
			stapled = response?.length ? Buffer.from( response ) : null;
		} );
		socket.once( 'secureConnect', () => {
			const error = socket.authorizationError;
			const result = {
				authorized: socket.authorized,
				authorizationError: error ? String( error.code ?? error ) : null,
				protocol: socket.getProtocol(),
				cipher: socket.getCipher(),
				ephemeral: socket.getEphemeralKeyInfo(),
				alpn: socket.alpnProtocol || null,
				stapled,
				certificate: socket.getPeerX509Certificate(),
				address: socket.remoteAddress,
			};
			socket.destroy();
			resolvePromise( result );
		} );
		socket.once( 'error', ( error ) => {
			socket.destroy();
			reject( error );
		} );
	} );
}

async function accepts( host, options ) // přijme server spojení s těmito volbami? null = klient to vyzkoušet neumí
{
	try {
		return await handshake( host, { requestOCSP: false, ...options } );
	} catch ( error ) {
		// šifry, které Node.js (OpenSSL) vůbec nemá, nabídnout nejde – to není odpověď serveru
		return /no cipher match|ERR_SSL_NO_CIPHERS_AVAILABLE|no ciphers available/i.test( describeError( error ) ) ? null : false;
	}
}

let trusted = null;
const trustedRoots = () => { // důvěryhodné kořenové certifikáty Node.js (tls.rootCertificates) a SHA-256 jejich klíčů
	if ( !trusted ) {
		trusted = { certificates: [], keys: new Set() };
		for ( const pem of tls.rootCertificates ) {
			try {
				const certificate = new crypto.X509Certificate( pem );
				trusted.certificates.push( certificate );
				trusted.keys.add( sha256Hex( parseCertificate( certificate.raw ).spki ) );
			} catch {
				// certifikát, který neumím přečíst, se přeskočí
			}
		}
	}
	return trusted;
};

export function isTrustAnchor( certificate ) // kořenový certifikát: podepsaný sám sebou, nebo s klíčem důvěryhodné kořenové CA (křížový podpis)
{
	return certificate.checkIssued( certificate ) || trustedRoots().keys.has( sha256Hex( parseCertificate( certificate.raw ).spki ) );
}

// List → mezilehlé → kořen. Vydavatele připojuje Node.js (z řetězce od serveru a z důvěryhodných), poslední článek
// (např. křížově podepsaný kořen) ale někdy ne – pak se vydavatel hledá mezi důvěryhodnými kořenovými certifikáty.
export function chainOf( certificate, roots = trustedRoots().certificates )
{
	const chain = [ certificate ];
	while ( chain.length < 10 ) {
		const last = chain[ chain.length - 1 ];
		if ( last.checkIssued( last ) ) {
			break;
		}
		let issuer = last.issuerCertificate;
		if ( !issuer || issuer.fingerprint256 === last.fingerprint256 ) {
			issuer = roots.find( ( root ) => last.checkIssued( root ) && last.verify( root.publicKey ) );
		}
		if ( !issuer || chain.some( ( item ) => item.fingerprint256 === issuer.fingerprint256 ) ) {
			break;
		}
		chain.push( issuer );
	}
	return chain;
}

function pageRequest( url, tlsOptions = {} ) // stránka webu bez přesměrování a bez odmítnutí certifikátu
{
	return new Promise( ( resolvePromise, reject ) => {
		const client = url.startsWith( 'https:' ) ? https : http;
		const options = { method: 'GET', rejectUnauthorized: false, timeout: LIMITS.timeout, headers: { 'user-agent': USER_AGENT, accept: '*/*' } };
		const request = client.request( url, url.startsWith( 'https:' ) ? { ...options, ...tlsOptions } : options, ( response ) => {
			const chunks = [];
			let size = 0;
			response.on( 'data', ( chunk ) => {
				size += chunk.length;
				if ( size <= LIMITS.maxPageBytes ) {
					chunks.push( chunk );
				} else {
					response.destroy();
				}
			} );
			const finish = () => resolvePromise( { status: response.statusCode, headers: response.headers, body: Buffer.concat( chunks ) } );
			response.on( 'end', finish );
			response.on( 'close', finish );
		} );
		request.on( 'timeout', () => request.destroy( Object.assign( new Error( 'vypršel časový limit' ), { code: 'ETIMEDOUT' } ) ) );
		request.on( 'error', reject );
		request.end();
	} );
}

export async function download( url, { method = 'GET', headers = {}, body, maxBytes = LIMITS.maxDownloadBytes } = {} )
{
	const response = await fetch( url, { method, body, headers: { 'user-agent': USER_AGENT, ...headers }, redirect: 'follow', signal: AbortSignal.timeout( LIMITS.downloadTimeout ) } );
	const chunks = [];
	let size = 0;
	if ( response.body ) {
		for await ( const chunk of response.body ) {
			size += chunk.length;
			if ( size > maxBytes ) {
				throw new Error( `odpověď je větší než ${ Math.round( maxBytes / 1048576 ) } MB` );
			}
			chunks.push( chunk );
		}
	}
	return { status: response.status, ok: response.ok, headers: response.headers, body: Buffer.concat( chunks ) };
}

/* ---------- kontroly ---------- */

class Report
{
	items = [];

	add( subject, level, check, message )
	{
		this.items.push( { subject, level, check, message } );
	}

	count( level )
	{
		return this.items.filter( ( item ) => item.level === level ).length;
	}
}

// Stav zneplatnění jednoho certifikátu u CA: CRL a OCSP (+ odpověď přiložená serverem). Výsledek se sdílí mezi doménami
// se stejným certifikátem (context.revocations podle otisku), stažené CRL mezi certifikáty (context.crls podle adresy).
export async function revocationOf( certificate, issuer, stapled, context )
{
	const info = parseCertificate( certificate.raw );
	const issuerInfo = parseCertificate( issuer.raw );
	const sources = [];
	const problems = [];
	let revoked = null;
	const consider = ( source, status, date, reason ) => {
		if ( status === 'revoked' ) {
			revoked ??= { source, date, reason };
		}
		sources.push( source );
	};
	if ( stapled ) {
		try {
			const response = parseOcspResponse( stapled, info.serial, issuer );
			if ( response.problem ) {
				problems.push( 'přiložená odpověď OCSP: ' + response.problem );
			} else if ( response.verified === false ) {
				problems.push( 'přiložená odpověď OCSP má neplatný podpis' );
			} else {
				if ( response.nextUpdate && response.nextUpdate < context.now ) {
					problems.push( 'přiložená odpověď OCSP je prošlá (server ji neobnovuje)' );
				}
				consider( 'OCSP přiložená serverem', response.status, response.revokedAt, response.reason );
			}
		} catch ( error ) {
			problems.push( 'přiloženou odpověď OCSP nejde přečíst: ' + describeError( error ) );
		}
	}
	for ( const url of crlUrlsOf( info ).slice( 0, 2 ) ) {
		try {
			if ( !context.crls.has( url ) ) {
				context.crls.set( url, download( url ).then( ( response ) => {
					if ( !response.ok ) {
						throw new Error( 'HTTP ' + response.status );
					}
					return parseCrl( response.body );
				} ) );
			}
			const crl = await context.crls.get( url );
			if ( !crl.issuerName.equals( info.issuerName ) ) {
				problems.push( `CRL ${ url } vydal někdo jiný než vydavatel certifikátu` );
				continue;
			}
			const valid = verifySignature( crl.algorithm, crl.tbs, crl.signature, issuer.publicKey );
			if ( valid === false ) {
				problems.push( `CRL ${ url } má neplatný podpis` );
				continue;
			}
			if ( crl.nextUpdate && crl.nextUpdate < context.now ) {
				problems.push( `CRL ${ url } je prošlé (mělo se obnovit ${ dateText( crl.nextUpdate ) })` );
			}
			const entry = findInCrl( crl, info.serial );
			consider( 'CRL', entry ? 'revoked' : 'good', entry?.date, entry?.reason );
		} catch ( error ) {
			problems.push( `CRL ${ url }: ${ describeError( error ) }` );
		}
	}
	for ( const url of ocspUrlsOf( info ).slice( 0, 1 ) ) {
		try {
			const response = await download( url, { method: 'POST', body: ocspRequestOf( info, issuerInfo ), headers: { 'content-type': 'application/ocsp-request', accept: 'application/ocsp-response' }, maxBytes: 1048576 } );
			if ( !response.ok ) {
				throw new Error( 'HTTP ' + response.status );
			}
			const parsed = parseOcspResponse( response.body, info.serial, issuer );
			if ( parsed.problem ) {
				problems.push( `OCSP ${ url }: ${ parsed.problem }` );
			} else if ( parsed.verified === false ) {
				problems.push( `OCSP ${ url }: neplatný podpis odpovědi` );
			} else if ( parsed.status === 'unknown' ) {
				problems.push( `OCSP ${ url }: certifikát nezná` );
			} else {
				consider( 'OCSP', parsed.status, parsed.revokedAt, parsed.reason );
			}
		} catch ( error ) {
			problems.push( `OCSP ${ url }: ${ describeError( error ) }` );
		}
	}
	return { revoked, sources, problems, hasSources: crlUrlsOf( info ).length + ocspUrlsOf( info ).length > 0 };
}

async function checkHost( entry, context ) // jedna doména: certifikát, zneplatnění, protokoly, šifry, HTTP, CAA
{
	const { host, role } = entry;
	const subject = role ? `${ host } (${ role })` : host;
	const add = ( level, check, message ) => context.report.add( subject, level, check, message );
	const { name } = splitHost( host );

	try {
		const addresses = await dns.promises.lookup( name, { all: true } );
		add( INFO, 'DNS', addresses.map( ( address ) => address.address ).join( ', ' ) );
	} catch ( error ) {
		add( ERROR, 'DNS', `doména nemá v DNS adresu (${ error.code ?? describeError( error ) }) – web na ní není dostupný` );
		return;
	}

	let main;
	let legacyOptions = {}; // zastaralé nastavení klienta, když se běžné nespojí (i pro načtení stránky)
	try {
		main = await handshake( host, { requestOCSP: true, ALPNProtocols: [ 'h2', 'http/1.1' ] } );
	} catch ( error ) {
		// Současný klient (TLS 1.2+, bezpečné šifry) se nespojí – stejně dopadnou prohlížeče. Pro rozbor zbytku (certifikát,
		// zneplatnění…) se zkusí spojit ještě se zastaralými protokoly a šiframi.
		add( ERROR, 'TLS', `běžný prohlížeč se nespojí: ${ handshakeErrorText( error ) }` );
		try {
			legacyOptions = { minVersion: 'TLSv1', ciphers: 'ALL:@SECLEVEL=0' };
			main = await handshake( host, { requestOCSP: true, ...legacyOptions } );
			add( INFO, 'TLS', `spojení se zastaralým nastavením klienta: ${ main.protocol }, ${ main.cipher?.standardName ?? main.cipher?.name } – další kontroly z něj` );
		} catch {
			return;
		}
	}
	const certificate = main.certificate;
	const chain = chainOf( certificate );
	const info = parseCertificate( certificate.raw );
	const now = context.now;
	context.liveIssuers.push( ...caaDomainsOf( certificate.issuer ) );
	context.liveKeys.set( sha256Hex( info.spki ), subject );
	let page = null; // úvodní stránka přes HTTPS – podle hlaviček se pozná platforma (rady, kde co nastavit)
	try {
		page = await pageRequest( `https://${ host }/`, legacyOptions );
	} catch ( error ) {
		add( ERROR, 'HTTPS', 'úvodní stránka se nenačetla: ' + describeError( error ) );
	}
	const platform = platformOf( page?.headers, entry.platform ?? null );

	// certifikát webu
	const names = ( certificate.subjectAltName ?? '' ).split( /,\s*/ ).map( ( item ) => item.replace( /^DNS:/, '' ) ).filter( Boolean );
	const left = validTo( certificate ) - now;
	const level = expiryLevel( validFrom( certificate ), validTo( certificate ), now );
	const summary = `vydal ${ issuerLabel( certificate ) }, platí do ${ dateText( validTo( certificate ) ) }`;
	if ( !main.authorized ) {
		const reason = AUTHORIZATION_ERRORS[ main.authorizationError ] ?? `ověření selhalo (${ main.authorizationError })`;
		add( ERROR, 'Certifikát', `prohlížeče ho odmítnou: ${ reason } – ${ summary }` );
	}
	if ( !certificate.checkHost( name ) ) {
		add( ERROR, 'Certifikát', `nepatří k doméně ${ name } (pokrývá: ${ names.join( ', ' ) || certificate.subject })` );
	}
	if ( left <= 0 ) {
		add( ERROR, 'Expirace', `certifikát vypršel ${ dateText( validTo( certificate ) ) }` );
	} else if ( validFrom( certificate ) > now ) {
		add( ERROR, 'Expirace', `certifikát začne platit až ${ dateText( validFrom( certificate ) ) }` );
	} else if ( level !== INFO ) {
		add( level, 'Expirace', `certifikát vyprší za ${ daysText( left ) } (${ dateText( validTo( certificate ) ) }) – automatická obnova se nejspíš nepovedla (${ hint( 'renewal', platform ) })` );
	} else {
		add( INFO, 'Expirace', `zbývá ${ daysText( left ) } (do ${ dateText( validTo( certificate ) ) })` );
	}
	const lifetime = Math.round( ( validTo( certificate ) - validFrom( certificate ) ) / DAY );
	if ( lifetime > LIMITS.maxLifetimeDays ) {
		add( WARNING, 'Certifikát', `platnost ${ lifetime } dní je delší než ${ LIMITS.maxLifetimeDays } – prohlížeče takový certifikát odmítají` );
	}
	const key = certificate.publicKey;
	const keyDetails = key.asymmetricKeyDetails ?? {};
	let keyText = key.asymmetricKeyType;
	if ( key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss' ) {
		keyText = `RSA ${ keyDetails.modulusLength } b`;
		if ( keyDetails.modulusLength < LIMITS.rsaMinBits ) {
			add( ERROR, 'Klíč', `${ keyText } je slabý klíč (nejméně ${ LIMITS.rsaMinBits } b)` );
		}
	} else if ( key.asymmetricKeyType === 'ec' ) {
		keyText = `EC ${ keyDetails.namedCurve }`;
		if ( ![ 'prime256v1', 'secp384r1', 'secp521r1' ].includes( keyDetails.namedCurve ) ) {
			add( WARNING, 'Klíč', `${ keyText } – křivka, kterou prohlížeče nemusí podporovat` );
		}
	}
	const scts = sctCountOf( info );
	add( INFO, 'Certifikát', `${ summary }, klíč ${ keyText }, podpis ${ info.signatureAlgorithm.name }, SCT ${ scts }, pokrývá ${ names.join( ', ' ) }` );
	if ( scts === 0 ) {
		add( WARNING, 'Certificate Transparency', 'certifikát nemá vložené záznamy SCT – Chrome a Safari ho přijmou, jen když server SCT posílá jinak (rozšíření TLS, OCSP)' );
	}
	if ( isMustStaple( info ) && !main.stapled ) {
		add( ERROR, 'OCSP', 'certifikát vyžaduje přiloženou odpověď OCSP (Must-Staple), server ji neposílá – Firefox stránku nenačte' );
	}

	// řetězec: podpisy, expirace mezilehlých certifikátů
	chain.forEach( ( item, index ) => {
		const self = index > 0 && isTrustAnchor( item ); // kořenový: podpis se neověřuje (důvěra je v úložišti), SHA-1 ani expirace křížového podpisu nevadí
		const algorithm = parseCertificate( item.raw ).signatureAlgorithm;
		if ( !self && WEAK_HASHES.includes( algorithm.hash ) ) {
			add( ERROR, 'Řetězec', `${ index === 0 ? 'certifikát webu' : `mezilehlý certifikát „${ subjectLabel( item ) }“` } je podepsaný zastaralým ${ algorithm.name } – prohlížeče ho odmítají` );
		}
		if ( index > 0 && !self ) {
			const itemLevel = expiryLevel( validFrom( item ), validTo( item ), now );
			if ( itemLevel !== INFO ) {
				add( itemLevel, 'Řetězec', `mezilehlý certifikát „${ subjectLabel( item ) }“ ${ validTo( item ) <= now ? 'vypršel' : 'vyprší' } ${ dateText( validTo( item ) ) } – server posílá zastaralý řetězec` );
			}
		}
	} );
	add( INFO, 'Řetězec', chain.map( subjectLabel ).join( ' → ' ) );

	// zneplatnění všech certifikátů řetězce kromě kořenového
	for ( let index = 0; index < chain.length; index++ ) {
		const item = chain[ index ];
		if ( index > 0 && isTrustAnchor( item ) ) {
			break;
		}
		const label = index === 0 ? 'certifikát webu' : `mezilehlý certifikát „${ subjectLabel( item ) }“`;
		const issuer = chain[ index + 1 ];
		if ( !issuer ) {
			add( WARNING, 'Zneplatnění', `${ label }: chybí certifikát vydavatele, stav nejde ověřit` );
			continue;
		}
		if ( !context.revocations.has( item.fingerprint256 ) ) {
			context.revocations.set( item.fingerprint256, revocationOf( item, issuer, index === 0 ? main.stapled : null, context ) );
		}
		const result = await context.revocations.get( item.fingerprint256 );
		if ( result.revoked ) {
			add( ERROR, 'Zneplatnění', `${ label } je ZNEPLATNĚNÝ (${ result.revoked.source }${ result.revoked.date ? ' od ' + dateText( result.revoked.date ) : '' }${ reasonText( result.revoked.reason ) }) – prohlížeče ho mohou odmítnout; nechte vydat nový certifikát${ result.revoked.reason === KEY_COMPROMISE ? ' s novým klíčem' : '' }` );
		} else if ( result.sources.length ) {
			add( result.problems.length ? WARNING : INFO, 'Zneplatnění', `${ label }: nezneplatněný (${ [ ...new Set( result.sources ) ].join( ', ' ) })${ result.problems.length ? '; ' + result.problems.join( '; ' ) : '' }` );
		} else if ( result.hasSources || result.problems.length ) {
			add( WARNING, 'Zneplatnění', `${ label }: stav nejde ověřit – ${ result.problems.join( '; ' ) || 'žádný zdroj neodpověděl' }` );
		} else {
			add( WARNING, 'Zneplatnění', `${ label }: certifikát neuvádí CRL ani OCSP, stav nejde ověřit` );
		}
	}

	// protokoly a šifry
	const protocolInfo = `${ main.protocol }, ${ main.cipher?.standardName ?? main.cipher?.name }${ main.alpn ? ', ALPN ' + main.alpn : '' }${ main.stapled ? ', OCSP přiložená' : '' }`;
	const supports13 = await accepts( host, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' } );
	const supports12 = await accepts( host, { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } );
	const legacy = [];
	for ( const [ label, version ] of [ [ 'TLS 1.1', 'TLSv1.1' ], [ 'TLS 1.0', 'TLSv1' ] ] ) {
		if ( await accepts( host, { minVersion: version, maxVersion: version, ciphers: 'DEFAULT@SECLEVEL=0' } ) ) {
			legacy.push( label );
		}
	}
	add( INFO, 'Protokoly', `${ protocolInfo }; podporuje ${ [ supports13 && 'TLS 1.3', supports12 && 'TLS 1.2', ...legacy ].filter( Boolean ).join( ', ' ) }` );
	if ( !supports13 ) {
		add( WARNING, 'Protokoly', 'server neumí TLS 1.3 (rychlejší a bezpečnější navázání spojení)' );
	}
	if ( legacy.length ) {
		add( WARNING, 'Protokoly', `server přijímá zastaralé ${ legacy.join( ' a ' ) } (RFC 8996) – nastavte nejnižší verzi TLS 1.2 (${ hint( 'tlsVersion', platform ) })` );
	}
	if ( supports12 ) {
		const tls12 = { minVersion: 'TLSv1', maxVersion: 'TLSv1.2' };
		// 3DES, RC4 ani NULL Node.js (OpenSSL 3) nemá, takže je nabídnout nejde – prohlížeče také ne, server jen s nimi
		// odhalí už hlavní spojení („nenabízí žádnou šifru…“). Zkouška, kterou klient neumí, vrátí null a přeskočí se.
		const weak = [
			[ 'kRSA@SECLEVEL=0', platform ? INFO : NOTICE, `šifry bez forward secrecy (výměna klíčů RSA) – prohlížeče je nepoužijí, pokud server dává přednost ECDHE; odebrat je jde: ${ hint( 'ciphers', platform ) }` ],
		];
		for ( const [ ciphers, weakLevel, message ] of weak ) {
			const accepted = await accepts( host, { ...tls12, ciphers } );
			if ( accepted ) {
				add( weakLevel, 'Šifry', `server přijímá ${ message } (např. ${ accepted.cipher?.standardName ?? accepted.cipher?.name })` );
			}
		}
		const dhe = await accepts( host, { ...tls12, ciphers: 'kDHE@SECLEVEL=0' } );
		if ( dhe && dhe.ephemeral?.size && dhe.ephemeral.size < LIMITS.dhMinBits ) {
			add( WARNING, 'Šifry', `výměna klíčů DHE jen s ${ dhe.ephemeral.size } b (nejméně ${ LIMITS.dhMinBits } b) – útok Logjam` );
		}
	}

	// HTTP: přesměrování na https, HSTS, stav stránky
	const { port } = splitHost( host );
	if ( port === 443 ) {
		try {
			let url = `http://${ name }/`;
			let response;
			for ( let hop = 0; hop < 5; hop++ ) {
				response = await pageRequest( url );
				const location = response.headers.location;
				if ( response.status < 300 || response.status >= 400 || !location ) {
					break;
				}
				url = new URL( location, url ).href;
				if ( url.startsWith( 'https:' ) ) {
					break;
				}
			}
			if ( url.startsWith( 'https:' ) ) {
				add( INFO, 'HTTP', `http:// přesměrovává na ${ url }` );
			} else if ( response.status < 300 ) {
				add( ERROR, 'HTTP', `web jde načíst přes nešifrované http:// (stav ${ response.status }) – zapněte přesměrování na https:// (${ hint( 'https', platform ) })` );
			} else {
				add( WARNING, 'HTTP', `http:// nepřesměrovává na https:// (stav ${ response.status })` );
			}
		} catch ( error ) {
			add( INFO, 'HTTP', `port 80 neodpovídá (${ error.code ?? describeError( error ) }) – nešifrované HTTP nejde` );
		}
	}
	if ( page ) {
		const response = page;
		const hsts = parseHsts( response.headers[ 'strict-transport-security' ] );
		const preloaded = context.hstsPreload.get( registrableDomain( host ) );
		if ( response.status >= 500 ) {
			add( WARNING, 'HTTPS', `úvodní stránka vrací chybu ${ response.status }` );
		} else if ( response.status >= 300 && response.status < 400 ) {
			add( INFO, 'HTTPS', `úvodní stránka přesměrovává (${ response.status }) na ${ response.headers.location }` );
		} else {
			add( INFO, 'HTTPS', `úvodní stránka: stav ${ response.status }${ /h3=/.test( response.headers[ 'alt-svc' ] ?? '' ) ? ', HTTP/3 (Alt-Svc)' : '' }` );
		}
		if ( !hsts ) {
			add( preloaded ? INFO : platform === GITHUB ? NOTICE : WARNING, 'HSTS', preloaded
				? `bez hlavičky Strict-Transport-Security, ale ${ preloaded } je v seznamu HSTS preload – prohlížeče použijí jen HTTPS`
				: `chybí hlavička Strict-Transport-Security – prohlížeč může první návštěvu poslat nešifrovaně (${ hint( 'hsts', platform ) })` );
		} else if ( !hsts.maxAge ) {
			add( WARNING, 'HSTS', 'Strict-Transport-Security má max-age=0 nebo chybné – HSTS je tím vypnuté' );
		} else if ( hsts.maxAge < LIMITS.hstsRecommendedSeconds ) {
			add( NOTICE, 'HSTS', `max-age=${ hsts.maxAge } (${ daysText( hsts.maxAge * 1000 ) }) – doporučuje se aspoň rok (31536000)` );
		} else {
			add( INFO, 'HSTS', `max-age=${ hsts.maxAge }${ hsts.includeSubDomains ? ', includeSubDomains' : '' }${ hsts.preload ? ', preload' : '' }` );
		}
	}

	// CAA: smí CA, která certifikát vydala, pro doménu vydávat? (stromem nahoru až k doméně druhého řádu)
	try {
		let found = null;
		const labels = name.split( '.' );
		for ( let index = 0; index < labels.length - 1 && !found; index++ ) {
			const domain = labels.slice( index ).join( '.' );
			try {
				const records = await dns.promises.resolveCaa( domain );
				if ( records.length ) {
					found = { domain, records };
				}
			} catch ( error ) {
				if ( ![ 'ENODATA', 'ENOTFOUND', 'NOTFOUND', 'ENOTIMP' ].includes( error.code ) ) {
					throw error;
				}
			}
		}
		const domain = registrableDomain( host );
		if ( !found && context.caaMissing.has( domain ) ) {
			add( INFO, 'CAA', `doména nemá záznamy CAA (doporučení viz ${ context.caaMissing.get( domain ) })` );
		} else if ( !found ) {
			context.caaMissing.set( domain, host );
			add( NOTICE, 'CAA', `doména nemá záznamy CAA – certifikát pro ni může vydat kterákoli CA; záznamem CAA (např. 0 issue "${ caaDomainsOf( certificate.issuer )[ 0 ] ?? 'letsencrypt.org' }") to omezíte na ty, které hosting používá (${ hint( 'caa', platform ) })` );
		} else {
			const caDomains = caaDomainsOf( certificate.issuer );
			const result = evaluateCaa( found.records, caDomains, names.some( ( item ) => item.startsWith( '*.' ) ) && !names.includes( name ) );
			context.caaAllowed.push( ...result.list );
			context.caaRestricted ||= result.restricted;
			if ( result.restricted && !caDomains.length ) {
				add( NOTICE, 'CAA', `CAA na ${ found.domain } povoluje ${ result.list.join( ', ' ) || 'žádnou CA' }; CA certifikátu (${ issuerLabel( certificate ) }) neznám – zkontrolujte ručně` );
			} else if ( result.restricted && !result.allowed ) {
				add( ERROR, 'CAA', `CAA na ${ found.domain } povoluje jen ${ result.list.join( ', ' ) || 'žádnou CA' }, ale certifikát vydal ${ issuerLabel( certificate ) } (${ caDomains.join( ', ' ) }) – obnova certifikátu selže; doplňte záznam CAA` );
			} else {
				add( INFO, 'CAA', `${ found.domain }: ${ found.records.map( ( record ) => Object.entries( record ).filter( ( [ field ] ) => field !== 'critical' ).map( ( [ field, value ] ) => `${ field } "${ value }"` ).join( '' ) ).join( ', ' ) }` );
			}
		}
	} catch ( error ) {
		add( WARNING, 'CAA', `záznamy CAA nejde zjistit (${ error.code ?? describeError( error ) }) – CA v takovém případě certifikát nevydá` );
	}
}

async function checkDomain( domain, context ) // služby třetích stran: RDAP, Certificate Transparency, pwnedkeys
{
	const subject = `${ domain } (doména)`;
	const add = ( level, check, message ) => context.report.add( subject, level, check, message );
	const now = context.now;

	// registrace domény (RDAP)
	try {
		const response = await download( `https://rdap.org/domain/${ domain }`, { headers: { accept: 'application/rdap+json, application/json' }, maxBytes: 4 * 1048576 } );
		if ( response.status === 404 ) {
			add( INFO, 'Registrace domény', 'registr domény RDAP nepodporuje nebo doménu nezná' );
		} else if ( !response.ok ) {
			throw new Error( 'HTTP ' + response.status );
		} else {
			const data = JSON.parse( response.body.toString( 'utf8' ) );
			const status = ( data.status ?? [] ).map( ( item ) => String( item ).toLowerCase() );
			const expiration = ( data.events ?? [] ).find( ( event ) => event.eventAction === 'expiration' )?.eventDate;
			const bad = status.filter( ( item ) => /hold|redemption|pending ?delete|inactive|expired/.test( item ) );
			if ( bad.length ) {
				add( ERROR, 'Registrace domény', `stav domény: ${ bad.join( ', ' ) } – doména je pozastavená nebo propadá, web na ní nefunguje; řešte u registrátora` );
			}
			if ( expiration ) {
				const left = new Date( expiration ) - now;
				const level = left < LIMITS.domainErrorDays * DAY ? ERROR : left < LIMITS.domainWarningDays * DAY ? WARNING : INFO;
				add( level, 'Registrace domény', level === INFO
					? `zaplacená do ${ dateText( new Date( expiration ) ) } (zbývá ${ daysText( left ) }), stav: ${ status.join( ', ' ) || 'neuveden' }`
					: `registrace domény vyprší ${ dateText( new Date( expiration ) ) } (${ left > 0 ? 'za ' + daysText( left ) : 'už vypršela' }) – prodlužte ji u registrátora` );
			} else {
				add( INFO, 'Registrace domény', `registr datum expirace neuvádí, stav: ${ status.join( ', ' ) || 'neuveden' }` );
			}
			if ( data.secureDNS?.delegationSigned === true ) {
				add( INFO, 'DNSSEC', 'zapnutý (registr má záznam DS)' );
			} else if ( data.secureDNS?.delegationSigned === false ) {
				add( NOTICE, 'DNSSEC', 'vypnutý – podvržené odpovědi DNS mohou návštěvníky poslat jinam (Cloudflare: DNS → Settings → DNSSEC, pak záznam DS u registrátora)' );
			}
		}
	} catch ( error ) {
		add( WARNING, 'Registrace domény', 'RDAP (rdap.org) nejde zjistit: ' + describeError( error ) );
	}

	// Certificate Transparency (Cert Spotter): platné certifikáty domény a subdomén
	const keys = new Map( context.liveKeys );
	try {
		const issuances = [];
		let after = '';
		for ( let page = 0; page < LIMITS.ctMaxPages; page++ ) {
			const url = new URL( 'https://api.certspotter.com/v1/issuances' );
			url.searchParams.set( 'domain', domain );
			url.searchParams.set( 'include_subdomains', 'true' );
			for ( const field of [ 'dns_names', 'issuer', 'issuer.caa_domains', 'revocation' ] ) {
				url.searchParams.append( 'expand', field );
			}
			if ( after ) {
				url.searchParams.set( 'after', after );
			}
			const response = await download( url, { headers: { accept: 'application/json', ...( context.certspotterToken ? { authorization: 'Bearer ' + context.certspotterToken } : {} ) }, maxBytes: 16 * 1048576 } );
			if ( response.status === 429 ) {
				throw new Error( 'vyčerpaný limit dotazů Cert Spotter – bez API klíče (tajná hodnota CERTSPOTTER_API_TOKEN) je 100 za hodinu' );
			}
			if ( !response.ok ) {
				throw new Error( `HTTP ${ response.status } ${ response.body.toString( 'utf8' ).slice( 0, 200 ) }` );
			}
			const items = JSON.parse( response.body.toString( 'utf8' ) );
			if ( !Array.isArray( items ) || !items.length ) {
				break;
			}
			issuances.push( ...items );
			after = items[ items.length - 1 ].id;
		}
		const valid = issuances.filter( ( item ) => new Date( item.not_after ) > now );
		const allowed = new Set( [ ...context.liveIssuers, ...context.caaAllowed, ...context.extraCas, ...( context.caaRestricted ? [] : context.hostingCas ) ] );
		const byIssuer = {};
		const unexpected = new Map(); // CA → { names, count, newest, links } – jedno varování za CA, ne za certifikát
		for ( const item of valid ) {
			const issuer = item.issuer?.friendly_name ?? item.issuer?.name ?? '?';
			byIssuer[ issuer ] = ( byIssuer[ issuer ] ?? 0 ) + 1;
			if ( item.pubkey_sha256 && !item.revoked ) {
				keys.set( item.pubkey_sha256, ( item.dns_names ?? [] ).slice( 0, 3 ).join( ', ' ) );
			}
			const caDomains = item.issuer?.caa_domains ?? ( item.issuer?.name ? caaDomainsOf( item.issuer.name.replace( /,\s*/g, '\n' ) ) : [] );
			const names = ( item.dns_names ?? [] ).join( ', ' );
			const link = `https://crt.sh/?sha256=${ item.cert_sha256 }`;
			if ( !item.revoked && caDomains.length && !caDomains.some( ( caDomain ) => allowed.has( caDomain ) ) ) {
				const group = unexpected.get( issuer ) ?? { names: new Set(), count: 0, newest: null, link };
				( item.dns_names ?? [] ).forEach( ( dnsName ) => group.names.add( dnsName ) );
				group.count++;
				if ( !group.newest || new Date( item.not_before ) > group.newest ) {
					group.newest = new Date( item.not_before );
					group.link = link;
				}
				unexpected.set( issuer, group );
			}
			const reason = String( item.revocation?.reason ?? '' );
			if ( item.revoked && /key ?compromise|^1$/i.test( reason ) ) {
				add( WARNING, 'Certificate Transparency', `certifikát pro ${ names } (platný do ${ dateText( new Date( item.not_after ) ) }) byl zneplatněný kvůli kompromitaci klíče – zkontrolujte, že ho nic nepoužívá: ${ link }` );
			}
		}
		for ( const [ issuer, group ] of unexpected ) {
			const names = [ ...group.names ];
			add( WARNING, 'Certificate Transparency', `${ issuer }, kterou web nepoužívá${ context.caaRestricted ? ' a CAA nepovoluje' : '' }, vydala ${ plural( group.count, 'platný certifikát', 'platné certifikáty', 'platných certifikátů' ) } pro ${ names.slice( 0, 5 ).join( ', ' ) }${ names.length > 5 ? ` a ${ names.length - 5 } dalších` : '' } (nejnovější ${ dateText( group.newest ) }: ${ group.link }, všechny: https://crt.sh/?q=${ encodeURIComponent( domain ) }) – když o nich nevíte, může jít o zneužití domény; CA, kterou používáte, povolíte proměnnou DDT_TLS_CAS (${ CA_HINT })` );
		}
		const recent = valid.filter( ( item ) => now - new Date( item.not_before ) < LIMITS.ctRecentDays * DAY ).length;
		add( INFO, 'Certificate Transparency', `${ valid.length } platných certifikátů domény a subdomén (${ Object.entries( byIssuer ).map( ( [ issuer, count ] ) => `${ issuer } ${ count }×` ).join( ', ' ) || 'žádný' }), za posledních ${ LIMITS.ctRecentDays } dní vydáno ${ recent }` );
	} catch ( error ) {
		add( WARNING, 'Certificate Transparency', 'Cert Spotter nejde zjistit: ' + describeError( error ) );
	}

	// uniklé klíče: veřejné klíče (SHA-256 z SubjectPublicKeyInfo) v databázi pwnedkeys.com
	let checked = 0;
	const failures = [];
	for ( const [ hash, label ] of [ ...keys ].slice( 0, LIMITS.pwnedKeysMax ) ) {
		try {
			const response = await download( `https://v1.pwnedkeys.com/${ hash }`, { maxBytes: 1048576 } );
			if ( response.status === 200 ) {
				add( ERROR, 'Uniklé klíče', `soukromý klíč certifikátu pro ${ label } je veřejně známý (https://v1.pwnedkeys.com/${ hash }) – nechte vydat nový certifikát s novým klíčem a starý zneplatnit` );
			} else if ( response.status !== 404 ) {
				throw new Error( 'HTTP ' + response.status );
			}
			checked++;
		} catch ( error ) {
			failures.push( describeError( error ) );
		}
	}
	if ( failures.length ) {
		add( WARNING, 'Uniklé klíče', `pwnedkeys.com neodpověděl pro ${ failures.length } klíčů: ${ [ ...new Set( failures ) ].join( '; ' ) }` );
	}
	if ( checked ) {
		add( INFO, 'Uniklé klíče', `${ checked } veřejných klíčů (web${ keys.size > context.liveKeys.size ? ' a platné certifikáty z CT' : '' }) není v databázi kompromitovaných klíčů pwnedkeys.com` );
	}
}

async function checkSecurityTxt( host, context ) // RFC 9116: Expires (povinné, nesmí být prošlé) a Contact
{
	const subject = `${ host } (web)`;
	const add = ( level, message ) => context.report.add( subject, level, 'security.txt', message );
	try {
		const response = await pageRequest( `https://${ host }/.well-known/security.txt` );
		const type = String( response.headers[ 'content-type' ] ?? '' );
		if ( response.status !== 200 || !type.startsWith( 'text/plain' ) ) {
			add( NOTICE, `/.well-known/security.txt chybí (stav ${ response.status }${ type ? ', ' + type.split( ';' )[ 0 ] : '' }) – kontakt pro hlášení bezpečnostních chyb (RFC 9116); šablona ho vytvoří v Nástroje → Soubory .well-known` );
			return;
		}
		const parsed = parseSecurityTxt( response.body.toString( 'utf8' ) );
		if ( !parsed.contact.length ) {
			add( WARNING, 'chybí povinné pole Contact' );
		}
		if ( !parsed.expires ) {
			add( WARNING, parsed.expiresText ? `pole Expires „${ parsed.expiresText }“ není platné datum` : 'chybí povinné pole Expires' );
		} else if ( parsed.expires <= context.now ) {
			add( ERROR, `vypršel ${ dateText( parsed.expires ) } (pole Expires) – údaje v něm se nemají používat; aktualizujte ho (Nástroje → Soubory .well-known)` );
		} else if ( parsed.expires - context.now < LIMITS.securityTxtWarningDays * DAY ) {
			add( WARNING, `vyprší za ${ daysText( parsed.expires - context.now ) } (${ dateText( parsed.expires ) }) – prodlužte pole Expires (Nástroje → Soubory .well-known)` );
		} else {
			add( INFO, `platí do ${ dateText( parsed.expires ) }, kontakt: ${ parsed.contact.join( ', ' ) }` );
		}
	} catch ( error ) {
		add( WARNING, 'nejde stáhnout: ' + describeError( error ) );
	}
}

// [2026-12-23] Google Safe Browsing vlastního webu: Pages Function /api/safe-browsing (functions/_lib/safe-browsing.js) zná
// klíč Googlu a adresy ze sitemapy nasazeného webu, kontrolu dělí na části (?part=N) – bezplatný tarif Workers má 10 ms CPU.
export const SAFE_BROWSING_PATH = '/api/safe-browsing';
const SAFE_BROWSING_CHECK = 'Google Safe Browsing';
const SAFE_BROWSING_TOOL = 'WordPress: Nástroje → Safe Browsing';
const THREAT_LABELS = Object.freeze( {
	MALWARE: 'malware',
	SOCIAL_ENGINEERING: 'phishing / podvod',
	UNWANTED_SOFTWARE: 'nežádoucí software',
	POTENTIALLY_HARMFUL_APPLICATION: 'škodlivá aplikace',
} );
const SAFE_BROWSING_KEY_ERRORS = [ 'safe-browsing-key-invalid', 'safe-browsing-key-blocked', 'safe-browsing-key-restricted', 'safe-browsing-api-disabled' ];

export function safeBrowsingFindings( answers ) // odpovědi /api/safe-browsing po částech ({ status, data }) → [ { level, message } ]
{
	const first = answers[ 0 ];
	if ( !first || !first.data || typeof first.data !== 'object' || ( first.data.error === undefined && !Array.isArray( first.data.matches ) ) ) {
		return [ { level: NOTICE, message: `web nemá Pages Function ${ SAFE_BROWSING_PATH } (stav ${ first?.status ?? '–' }) – přidá ji export šablony domdocument-template; po nasazení se vlastní web kontroluje i tady` } ];
	}
	const failed = answers.find( ( answer ) => answer.data?.error !== undefined || !Array.isArray( answer.data?.matches ) );
	if ( failed ) {
		const code = String( failed.data?.error ?? `HTTP ${ failed.status }` );
		const message = String( failed.data?.message ?? '' ).slice( 0, 300 );
		if ( code === 'safe-browsing-key-missing' ) {
			return [ { level: NOTICE, message: `v projektu Cloudflare Pages chybí tajná proměnná GOOGLE_API_KEY (API key Googlu se zapnutým Safe Browsing API) – vlastní web se nekontroluje (${ SAFE_BROWSING_TOOL })` } ];
		}
		if ( SAFE_BROWSING_KEY_ERRORS.includes( code ) ) {
			return [ { level: WARNING, message: `klíč GOOGLE_API_KEY Safe Browsing nepovolí (${ code }${ message ? ': ' + message : '' }) – zapněte „Safe Browsing API“ v projektu Google Cloud a přidejte ho do omezení klíče (${ SAFE_BROWSING_TOOL })` } ];
		}
		return [ { level: WARNING, message: `kontrola se nepovedla (${ code }${ message ? ': ' + message : '' })` } ];
	}
	const findings = [];
	const matches = answers.flatMap( ( answer ) => answer.data.matches );
	const checked = answers.reduce( ( sum, answer ) => sum + ( Number( answer.data.checked ) || 0 ), 0 );
	const total = Number( first.data.total ) || checked;
	if ( matches.length ) {
		const listed = matches.slice( 0, LIMITS.safeBrowsingListed ).map( ( match ) => `${ match.url } (${ ( Array.isArray( match.threats ) ? match.threats : [] ).map( ( threat ) => THREAT_LABELS[ threat ] ?? threat ).join( ', ' ) })` );
		findings.push( { level: ERROR, message: `Google hlásí ${ plural( matches.length, 'stránku', 'stránky', 'stránek' ) } webu jako nebezpečné: ${ listed.join( '; ' ) }${ matches.length > listed.length ? `; a ${ matches.length - listed.length } dalších` : '' } – prohlížeče na nich ukazují varování; zjistěte, co na nich je (napadený obsah, nahraný soubor, odkaz), opravte to a v Google Search Console (Zabezpečení a ruční akce → Bezpečnostní problémy) požádejte o kontrolu` } );
	}
	if ( checked < total ) {
		findings.push( { level: NOTICE, message: `zkontrolováno jen ${ checked } z ${ total } adres webu (nejvýš ${ LIMITS.safeBrowsingMaxParts } částí)` } );
	}
	if ( !matches.length ) {
		findings.push( { level: INFO, message: `bez nálezu – ${ plural( checked, 'adresa', 'adresy', 'adres' ) } (úvodní stránka${ first.data.sitemap ? ' a stránky ze sitemapy' : '; sitemapa /wp-sitemap.xml se nenašla' })` } );
	}
	return findings;
}

async function checkSafeBrowsing( host, context )
{
	const subject = `${ host } (web)`;
	const answers = [];
	try {
		for ( let part = 0; part < LIMITS.safeBrowsingMaxParts; part++ ) {
			const response = await download( `https://${ host }${ SAFE_BROWSING_PATH }?part=${ part }`, { headers: { accept: 'application/json' }, maxBytes: 1048576 } );
			let data = null;
			try {
				data = JSON.parse( response.body.toString( 'utf8' ) );
			} catch {
				data = null;
			}
			answers.push( { status: response.status, data } );
			if ( !response.ok || !data || data.error !== undefined || part + 1 >= ( Number( data.parts ) || 1 ) ) {
				break;
			}
		}
	} catch ( error ) {
		answers.push( { status: 0, data: { error: 'request', message: describeError( error ) } } );
	}
	for ( const finding of safeBrowsingFindings( answers ) ) {
		context.report.add( subject, finding.level, SAFE_BROWSING_CHECK, finding.message );
	}
}

/* ---------- výstup ---------- */

const escapeData = ( text ) => String( text ).replace( /%/g, '%25' ).replace( /\r/g, '%0D' ).replace( /\n/g, '%0A' );
const escapeProperty = ( text ) => escapeData( text ).replace( /:/g, '%3A' ).replace( /,/g, '%2C' );
const escapeCell = ( text ) => String( text ).replace( /[\\|<>[\]*_`]/g, '\\$&' ).replace( /\r?\n/g, ' ' );

function printReport( report, { github, output, summaryFile, header } )
{
	const subjects = [ ...new Set( report.items.map( ( item ) => item.subject ) ) ];
	output( header );
	for ( const subject of subjects ) {
		output( '' );
		output( subject );
		for ( const item of report.items.filter( ( entry ) => entry.subject === subject ) ) {
			output( `  [${ LEVEL_LABELS[ item.level ] }] ${ item.check }: ${ item.message }` );
		}
	}
	const counts = `${ plural( report.count( ERROR ), 'chyba', 'chyby', 'chyb' ) }, ${ plural( report.count( WARNING ), 'varování', 'varování', 'varování' ) }, ${ plural( report.count( NOTICE ), 'doporučení', 'doporučení', 'doporučení' ) }`;
	output( '' );
	output( 'Výsledek: ' + counts );
	if ( github ) {
		for ( const item of report.items.filter( ( entry ) => entry.level !== INFO ) ) {
			output( `::${ item.level } title=${ escapeProperty( `${ item.subject } – ${ item.check }` ) }::${ escapeData( item.message ) }` );
		}
	}
	if ( summaryFile ) {
		const sorted = [ ...report.items ].sort( ( a, b ) => subjects.indexOf( a.subject ) - subjects.indexOf( b.subject ) || LEVEL_ORDER.indexOf( a.level ) - LEVEL_ORDER.indexOf( b.level ) );
		const lines = [ '## Kontrola certifikátů a TLS', '', header.replace( /^Kontrola certifikátů a TLS: /, '' ), '', `**${ counts }**`, '', '| | Adresa | Kontrola | Výsledek |', '|---|---|---|---|' ];
		for ( const item of sorted ) {
			lines.push( `| ${ LEVEL_ICONS[ item.level ] } | ${ escapeCell( item.subject ) } | ${ escapeCell( item.check ) } | ${ escapeCell( item.message ) } |` );
		}
		appendFileSync( summaryFile, lines.join( '\n' ) + '\n' );
	}
}

/* ---------- spuštění ---------- */

export async function run( { argv = process.argv.slice( 2 ), env = process.env, root = ROOT, now = new Date(), output = console.log } = {} )
{
	const skipServices = argv.includes( SKIP_SERVICES_ARGUMENT ) || /^(1|true|yes|ano)$/i.test( env.DDT_TLS_SKIP_SERVICES ?? '' );
	const github = env.GITHUB_ACTIONS === 'true';
	const explicit = argv.filter( ( argument ) => !argument.startsWith( '--' ) );
	const repository = readRepository( root );
	// platforma podle .github/hosting.env, když ji nejde poznat z hlaviček odpovědi (platformOf())
	const webPlatform = repository.hosting.GITHUB_PAGES === 'true' ? GITHUB : repository.hosting.CLOUDFLARE_PAGES === 'true' ? CLOUDFLARE : null;
	const platformFor = ( role ) => role === 'API' ? CLOUDFLARE : role === 'web' ? webPlatform : null;
	const entries = [];
	const add = ( host, role ) => {
		if ( host && !entries.some( ( entry ) => entry.host === host ) ) {
			entries.push( { host, role, platform: platformFor( role ) } );
		}
	};
	if ( explicit.length ) {
		explicit.forEach( ( value ) => add( normalizeHost( value ), '' ) );
	} else {
		repository.hosts.forEach( ( entry ) => add( entry.host, entry.role ) );
	}
	splitList( env.DDT_TLS_HOSTS ).forEach( ( value ) => add( normalizeHost( value ), '' ) );
	const notes = [];
	const main = entries.find( ( entry ) => entry.role === 'web' );
	const variant = main ? wwwVariant( main.host ) : null;
	if ( variant && !entries.some( ( entry ) => entry.host === variant ) ) {
		try {
			await dns.promises.lookup( variant );
			entries.splice( entries.indexOf( main ) + 1, 0, { host: variant, role: 'web' } );
			entries[ entries.indexOf( main ) + 1 ].platform = platformFor( 'web' );
		} catch {
			notes.push( `${ variant } nemá v DNS adresu – nekontroluji ji` );
		}
	}
	if ( !entries.length ) {
		output( ( github ? '::notice::' : '' ) + 'Není co kontrolovat: repozitář nemá soubor CNAME s vlastní doménou a žádná doména není zadaná (parametr nebo proměnná DDT_TLS_HOSTS).' );
		return 0;
	}

	const context = {
		now,
		report: new Report(),
		crls: new Map(),
		revocations: new Map(),
		liveIssuers: [],
		liveKeys: new Map(),
		caaAllowed: [],
		caaRestricted: false,
		caaMissing: new Map(), // doména → první adresa, u které se chybějící CAA nahlásilo
		extraCas: splitList( env.DDT_TLS_CAS ).map( ( value ) => value.toLowerCase() ),
		hostingCas: [ ...( repository.hosting.CLOUDFLARE_PAGES === 'true' ? HOSTING_CAS.CLOUDFLARE_PAGES : [] ), ...( repository.hosting.GITHUB_PAGES === 'true' ? HOSTING_CAS.GITHUB_PAGES : [] ) ],
		hstsPreload: new Map(),
		certspotterToken: env.CERTSPOTTER_API_TOKEN || '',
	};
	const domains = [ ...new Set( entries.map( ( entry ) => registrableDomain( entry.host ) ) ) ];
	if ( !skipServices ) {
		for ( const domain of domains ) {
			try {
				const response = await download( `https://hstspreload.org/api/v2/status?domain=${ encodeURIComponent( domain ) }`, { headers: { accept: 'application/json' }, maxBytes: 65536 } );
				const data = response.ok ? JSON.parse( response.body.toString( 'utf8' ) ) : null;
				if ( data?.status === 'preloaded' ) {
					context.hstsPreload.set( domain, data.preloadedDomain && data.preloadedDomain !== domain ? `celá doména .${ data.preloadedDomain }` : domain );
				}
			} catch {
				// bez hstspreload.org se chybějící HSTS hlásí jako varování
			}
		}
	}
	for ( const entry of entries ) {
		await checkHost( entry, context );
	}
	if ( main ) {
		await checkSecurityTxt( main.host, context );
		if ( !skipServices && repository.hosting.CLOUDFLARE_PAGES === 'true' ) { // [2026-12-23] Pages Functions jen na Cloudflare Pages
			await checkSafeBrowsing( main.host, context );
		}
	}
	if ( !skipServices ) {
		for ( const domain of domains ) {
			await checkDomain( domain, context );
			const preloaded = context.hstsPreload.get( domain );
			context.report.add( `${ domain } (doména)`, INFO, 'HSTS preload', preloaded ? `v seznamu HSTS preload (${ preloaded })` : 'není v seznamu HSTS preload (hstspreload.org)' );
		}
	}
	const header = `${ dateText( now ) } ${ now.toISOString().slice( 11, 16 ) } UTC – ${ entries.map( ( entry ) => entry.host ).join( ', ' ) }${ notes.length ? ' (' + notes.join( '; ' ) + ')' : '' }; služby třetích stran ${ skipServices ? 'vypnuté' : `zapnuté (Cert Spotter, pwnedkeys.com, RDAP, hstspreload.org${ repository.hosting.CLOUDFLARE_PAGES === 'true' ? ', Google Safe Browsing' : '' })` }`;
	printReport( context.report, { github, output, summaryFile: env.GITHUB_STEP_SUMMARY, header: 'Kontrola certifikátů a TLS: ' + header } );
	return context.report.count( ERROR ) ? 1 : 0;
}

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
