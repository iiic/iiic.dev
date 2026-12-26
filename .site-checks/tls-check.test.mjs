/**
* [2026-12-09] Testy kontroly certifikátů a TLS (.site-checks/tls-check.mjs) bez internetu: čtení a zápis DER, údaje
* z certifikátu (CRL, OCSP, SCT, Must-Staple), seznam CRL a odpověď OCSP s ověřením podpisu (vydavatel, pověřený responder,
* cizí klíč), dotaz OCSP, zneplatnění přes místní server CRL/OCSP, hranice expirace, CAA, platforma, HSTS, security.txt,
* domény z repozitáře a spojení TLS s místním serverem (neúplný řetězec, doplnění kořene, OCSP přiložená serverem).
* Certifikáty, CRL i odpovědi OCSP si testy vyrábí samy (der z tls-check.mjs + node:crypto), takže nezastarají.
*
* Spouští ho workflow .github/workflows/tls-check.yml před kontrolou živého webu a .site-checks/check-site.php (kontrola
* „testy-api“). Ručně: cd .site-checks && node --test tls-check.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import tls from 'node:tls';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ERROR, WARNING, NOTICE, INFO, OID,
	der, derNode, derChildren, derOid, derTime, normalizeSerial,
	parseCertificate, crlUrlsOf, ocspUrlsOf, sctCountOf, isMustStaple,
	parseCrl, findInCrl, verifySignature, ocspRequestOf, parseOcspResponse, revocationOf,
	expiryLevel, caaDomainsOf, evaluateCaa, platformOf, parseHsts, parseSecurityTxt,
	normalizeHost, splitHost, wwwVariant, registrableDomain, readRepository, handshake, chainOf, isTrustAnchor,
	safeBrowsingFindings,
} from './tls-check.mjs';

const DAY = 86400000;
const ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OCSP_SIGNING = OID.ocspSigning;

const keyPair = () => crypto.generateKeyPairSync( 'ec', { namedCurve: 'P-256' } );
const name = ( commonName ) => der.sequence( der.set( der.sequence( der.oid( '2.5.4.3' ), der.utf8( commonName ) ) ) );
const algorithm = () => der.sequence( der.oid( ECDSA_SHA256 ) );
const extension = ( oid, value, critical = false ) => der.sequence( der.oid( oid ), ...( critical ? [ der.boolean( true ) ] : [] ), der.octetString( value ) );
const uri = ( url ) => der.contextPrimitive( 6, Buffer.from( url, 'latin1' ) );
const pem = ( raw ) => `-----BEGIN CERTIFICATE-----\n${ Buffer.from( raw ).toString( 'base64' ).match( /.{1,64}/g ).join( '\n' ) }\n-----END CERTIFICATE-----\n`;

function makeCertificate( { serial, subject, issuer, key, signer, notBefore = new Date( Date.now() - DAY ), notAfter = new Date( Date.now() + 60 * DAY ), extensions = [], ca = false, dnsNames = [] } )
{
	const all = [ ...extensions ];
	if ( ca ) {
		all.push( extension( '2.5.29.19', der.sequence( der.boolean( true ) ), true ) ); // basicConstraints cA
	}
	if ( dnsNames.length ) {
		all.push( extension( '2.5.29.17', der.sequence( ...dnsNames.map( ( dnsName ) => der.contextPrimitive( 2, Buffer.from( dnsName ) ) ) ) ) );
	}
	const tbs = der.sequence(
		der.context( 0, der.integer( 2 ) ),
		der.integer( serial ),
		algorithm(),
		name( issuer ),
		der.sequence( der.utcTime( notBefore ), der.utcTime( notAfter ) ),
		name( subject ),
		key.publicKey.export( { type: 'spki', format: 'der' } ),
		...( all.length ? [ der.context( 3, der.sequence( ...all ) ) ] : [] ),
	);
	return der.sequence( tbs, algorithm(), der.bitString( crypto.sign( 'sha256', tbs, signer ) ) );
}

function makeCrl( { issuer, signer, thisUpdate = new Date( Date.now() - DAY ), nextUpdate = new Date( Date.now() + 6 * DAY ), revoked = [] } )
{
	const entries = revoked.map( ( entry ) => der.sequence(
		der.integer( entry.serial ),
		der.utcTime( entry.date ),
		...( entry.reason === undefined ? [] : [ der.sequence( der.sequence( der.oid( OID.crlReason ), der.octetString( der.enumerated( entry.reason ) ) ) ) ] ),
	) );
	const tbs = der.sequence( der.integer( 1 ), algorithm(), name( issuer ), der.utcTime( thisUpdate ), der.utcTime( nextUpdate ), ...( entries.length ? [ der.sequence( ...entries ) ] : [] ) );
	return der.sequence( tbs, algorithm(), der.bitString( crypto.sign( 'sha256', tbs, signer ) ) );
}

function makeOcspResponse( { serial, status = 'good', signer, certificates = [], thisUpdate = new Date( Date.now() - 3600000 ), nextUpdate = new Date( Date.now() + 3 * DAY ), revokedAt, reason, responseStatus = 0 } )
{
	if ( responseStatus !== 0 ) {
		return der.sequence( der.enumerated( responseStatus ) );
	}
	const certId = der.sequence( der.sequence( der.oid( OID.sha1 ), der.null() ), der.octetString( Buffer.alloc( 20 ) ), der.octetString( Buffer.alloc( 20 ) ), der.integer( serial ) );
	const certStatus = status === 'good'
		? der.contextPrimitive( 0, Buffer.alloc( 0 ) )
		: status === 'revoked'
			? der.context( 1, der.generalizedTime( revokedAt ), ...( reason === undefined ? [] : [ der.context( 0, der.enumerated( reason ) ) ] ) )
			: der.contextPrimitive( 2, Buffer.alloc( 0 ) );
	const single = der.sequence( certId, certStatus, der.generalizedTime( thisUpdate ), der.context( 0, der.generalizedTime( nextUpdate ) ) );
	const tbs = der.sequence( der.context( 2, der.octetString( Buffer.alloc( 20 ) ) ), der.generalizedTime( thisUpdate ), der.sequence( single ) );
	const basic = der.sequence( tbs, algorithm(), der.bitString( crypto.sign( 'sha256', tbs, signer ) ), ...( certificates.length ? [ der.context( 0, der.sequence( ...certificates ) ) ] : [] ) );
	return der.sequence( der.enumerated( 0 ), der.context( 0, der.sequence( der.oid( OID.ocspBasic ), der.octetString( basic ) ) ) );
}

// Testovací hierarchie: kořen → mezilehlý → list (+ pověřený responder OCSP a responder bez oprávnění).
function hierarchy( { crlUrl = 'http://crl.example.test/ca.crl', ocspUrl = 'http://ocsp.example.test', leafExtensions = [] } = {} )
{
	const keys = { root: keyPair(), intermediate: keyPair(), leaf: keyPair(), responder: keyPair(), stranger: keyPair() };
	const root = makeCertificate( { serial: 1, subject: 'DDT Test Root', issuer: 'DDT Test Root', key: keys.root, signer: keys.root.privateKey, ca: true } );
	const intermediate = makeCertificate( { serial: 2, subject: 'DDT Test CA', issuer: 'DDT Test Root', key: keys.intermediate, signer: keys.root.privateKey, ca: true } );
	const leaf = makeCertificate( {
		serial: Buffer.from( '00ff0123456789abcdef', 'hex' ), subject: 'localhost', issuer: 'DDT Test CA', key: keys.leaf, signer: keys.intermediate.privateKey, dnsNames: [ 'localhost' ],
		extensions: [
			extension( OID.crlDistributionPoints, der.sequence( der.sequence( der.context( 0, der.context( 0, uri( crlUrl ) ) ) ) ) ),
			extension( OID.authorityInfoAccess, der.sequence(
				der.sequence( der.oid( OID.ocsp ), uri( ocspUrl ) ),
				der.sequence( der.oid( '1.3.6.1.5.5.7.48.2' ), uri( 'http://ca.example.test/ca.cer' ) ),
			) ),
			...leafExtensions,
		],
	} );
	const responder = makeCertificate( { serial: 3, subject: 'DDT Test OCSP', issuer: 'DDT Test CA', key: keys.responder, signer: keys.intermediate.privateKey, extensions: [ extension( '2.5.29.37', der.sequence( der.oid( OCSP_SIGNING ) ) ) ] } );
	const plain = makeCertificate( { serial: 4, subject: 'DDT Test bez EKU', issuer: 'DDT Test CA', key: keys.responder, signer: keys.intermediate.privateKey } );
	const x509 = ( raw ) => new crypto.X509Certificate( raw );
	return { keys, root, intermediate, leaf, responder, plain, x509: { root: x509( root ), intermediate: x509( intermediate ), leaf: x509( leaf ) } };
}

test( 'DER: čtení a zápis (OID, celá čísla, čas, dlouhá délka, chybná data)', () => {
	for ( const oid of [ ECDSA_SHA256, '2.5.29.31', '1.3.6.1.4.1.11129.2.4.2', '2.999.1' ] ) {
		assert.equal( derOid( derNode( der.oid( oid ) ) ), oid );
	}
	assert.deepEqual( [ ...der.integer( 0x80 ) ], [ 0x02, 0x02, 0x00, 0x80 ] );
	assert.deepEqual( [ ...der.integer( 0 ) ], [ 0x02, 0x01, 0x00 ] );
	assert.deepEqual( [ ...der.integer( Buffer.from( '0000ff', 'hex' ) ) ], [ 0x02, 0x02, 0x00, 0xff ] );
	assert.deepEqual( [ ...der.integer( 0x123 ) ], [ 0x02, 0x02, 0x01, 0x23 ] );
	assert.equal( normalizeSerial( '00:FF:01' ), 'ff01' );
	assert.equal( normalizeSerial( '0' ), '0' );
	const date = new Date( Date.UTC( 2049, 11, 31, 23, 59, 58 ) );
	assert.equal( derTime( derNode( der.utcTime( date ) ) ).getTime(), date.getTime() );
	assert.equal( derTime( derNode( der.generalizedTime( date ) ) ).getTime(), date.getTime() );
	assert.equal( derTime( derNode( der.tlv( 0x17, Buffer.from( '500101000000Z' ) ) ) ).getUTCFullYear(), 1950 );
	const long = der.octetString( Buffer.alloc( 300, 7 ) );
	assert.deepEqual( [ ...long.subarray( 0, 4 ) ], [ 0x04, 0x82, 0x01, 0x2c ] );
	assert.equal( derNode( long ).content.length, 300 );
	assert.throws( () => derNode( long.subarray( 0, 100 ) ), /délka přesahuje/ );
	assert.throws( () => derChildren( derNode( der.sequence( Buffer.from( [ 0x04, 0x05, 0x01 ] ) ) ) ), /DER/ );
} );

test( 'certifikát: sériové číslo, CRL, OCSP, SCT a Must-Staple', () => {
	const sct = ( logByte ) => Buffer.concat( [ Buffer.from( [ 0 ] ), Buffer.alloc( 32, logByte ), Buffer.alloc( 8 ), Buffer.from( [ 0, 0 ] ), Buffer.from( [ 4, 3, 0, 2, 0xaa, 0xbb ] ) ] );
	const list = Buffer.concat( [ sct( 1 ), sct( 2 ) ].map( ( item ) => Buffer.concat( [ Buffer.from( [ item.length >> 8, item.length & 0xff ] ), item ] ) ) );
	const sctExtension = extension( OID.sctList, der.octetString( Buffer.concat( [ Buffer.from( [ list.length >> 8, list.length & 0xff ] ), list ] ) ) );
	const { leaf, x509, root } = hierarchy( { leafExtensions: [ sctExtension, extension( OID.tlsFeature, der.sequence( der.integer( 5 ) ) ) ] } );
	const info = parseCertificate( leaf );
	assert.equal( info.serial, normalizeSerial( x509.leaf.serialNumber ) );
	assert.equal( info.serial, 'ff0123456789abcdef' );
	assert.deepEqual( info.serialBytes, Buffer.from( '00ff0123456789abcdef', 'hex' ) );
	assert.deepEqual( crlUrlsOf( info ), [ 'http://crl.example.test/ca.crl' ] );
	assert.deepEqual( ocspUrlsOf( info ), [ 'http://ocsp.example.test' ] );
	assert.equal( sctCountOf( info ), 2 );
	assert.equal( isMustStaple( info ), true );
	assert.equal( info.signatureAlgorithm.name, 'ecdsa-with-SHA256' );
	assert.equal( crypto.createHash( 'sha256' ).update( info.spki ).digest( 'hex' ), crypto.createHash( 'sha256' ).update( x509.leaf.publicKey.export( { type: 'spki', format: 'der' } ) ).digest( 'hex' ) );
	const bare = parseCertificate( root );
	assert.deepEqual( [ crlUrlsOf( bare ), ocspUrlsOf( bare ), sctCountOf( bare ), isMustStaple( bare ) ], [ [], [], 0, false ] );
	assert.equal( x509.leaf.checkIssued( x509.intermediate ), true );
	assert.equal( x509.leaf.verify( x509.intermediate.publicKey ), true );
} );

test( 'CRL: podpis, zneplatněný certifikát a důvod', () => {
	const { keys, x509 } = hierarchy();
	const revokedAt = new Date( Date.UTC( 2026, 10, 17, 12, 0, 0 ) );
	const raw = makeCrl( { issuer: 'DDT Test CA', signer: keys.intermediate.privateKey, revoked: [ { serial: 77, date: revokedAt }, { serial: Buffer.from( 'ff0123456789abcdef', 'hex' ), date: revokedAt, reason: 1 } ] } );
	const crl = parseCrl( raw );
	assert.equal( verifySignature( crl.algorithm, crl.tbs, crl.signature, x509.intermediate.publicKey ), true );
	assert.equal( verifySignature( crl.algorithm, crl.tbs, crl.signature, x509.root.publicKey ), false, 'cizí klíč' );
	const tampered = Buffer.from( raw );
	tampered[ tampered.indexOf( Buffer.from( 'DDT Test CA' ) ) ] ^= 1;
	const broken = parseCrl( tampered );
	assert.equal( verifySignature( broken.algorithm, broken.tbs, broken.signature, x509.intermediate.publicKey ), false, 'změněný obsah' );
	assert.deepEqual( crl.issuerName, parseCertificate( x509.leaf.raw ).issuerName );
	assert.deepEqual( findInCrl( crl, 'ff0123456789abcdef' ), { date: revokedAt, reason: 1 } );
	assert.deepEqual( findInCrl( crl, '4d' ), { date: revokedAt, reason: null } );
	assert.equal( findInCrl( crl, '12' ), null );
	assert.ok( crl.nextUpdate > crl.thisUpdate );
	assert.equal( findInCrl( parseCrl( makeCrl( { issuer: 'DDT Test CA', signer: keys.intermediate.privateKey } ) ), '4d' ), null, 'CRL bez zneplatněných certifikátů' );
} );

test( 'OCSP: dotaz a odpověď (vydavatel, pověřený responder, responder bez oprávnění, cizí podpis)', () => {
	const { keys, responder, plain, x509 } = hierarchy();
	const info = parseCertificate( x509.leaf.raw );
	const issuerInfo = parseCertificate( x509.intermediate.raw );
	const sha1 = ( data ) => crypto.createHash( 'sha1' ).update( data ).digest();
	const certId = derChildren( derChildren( derChildren( derChildren( derChildren( derNode( ocspRequestOf( info, issuerInfo ) ) )[ 0 ] )[ 0 ] )[ 0 ] )[ 0 ] );
	assert.equal( derOid( derChildren( certId[ 0 ] )[ 0 ] ), OID.sha1 );
	assert.deepEqual( certId[ 1 ].content, sha1( info.issuerName ) );
	assert.deepEqual( certId[ 2 ].content, sha1( issuerInfo.publicKeyBits ) );
	assert.deepEqual( Buffer.from( certId[ 3 ].content ), info.serialBytes );

	const serial = Buffer.from( 'ff0123456789abcdef', 'hex' );
	const good = parseOcspResponse( makeOcspResponse( { serial, signer: keys.intermediate.privateKey } ), info.serial, x509.intermediate );
	assert.equal( good.status, 'good' );
	assert.equal( good.verified, true );
	assert.ok( good.nextUpdate > good.thisUpdate );
	const revokedAt = new Date( Date.UTC( 2026, 11, 1, 8, 30, 0 ) );
	const revoked = parseOcspResponse( makeOcspResponse( { serial, status: 'revoked', revokedAt, reason: 1, signer: keys.intermediate.privateKey } ), info.serial, x509.intermediate );
	assert.deepEqual( [ revoked.status, revoked.reason, revoked.revokedAt.getTime(), revoked.verified ], [ 'revoked', 1, revokedAt.getTime(), true ] );
	const delegated = parseOcspResponse( makeOcspResponse( { serial, signer: keys.responder.privateKey, certificates: [ responder ] } ), info.serial, x509.intermediate );
	assert.equal( delegated.verified, true, 'pověřený responder s EKU OCSPSigning od vydavatele' );
	assert.equal( parseOcspResponse( makeOcspResponse( { serial, signer: keys.responder.privateKey, certificates: [ plain ] } ), info.serial, x509.intermediate ).verified, false, 'responder bez EKU' );
	assert.equal( parseOcspResponse( makeOcspResponse( { serial, signer: keys.stranger.privateKey } ), info.serial, x509.intermediate ).verified, false, 'cizí klíč' );
	assert.equal( parseOcspResponse( makeOcspResponse( { serial, status: 'unknown', signer: keys.intermediate.privateKey } ), info.serial, x509.intermediate ).status, 'unknown' );
	assert.match( parseOcspResponse( makeOcspResponse( { serial: 5, signer: keys.intermediate.privateKey } ), info.serial, x509.intermediate ).problem, /neobsahuje/ );
	assert.match( parseOcspResponse( makeOcspResponse( { responseStatus: 3 } ), info.serial, x509.intermediate ).problem, /zkuste později/ );
} );

test( 'zneplatnění přes místní server CRL a OCSP (stažení, podpis, důvod, sdílená CRL)', async () => {
	let crlBody = null;
	let ocspBody = null;
	let crlRequests = 0;
	const server = http.createServer( ( request, response ) => {
		if ( request.url === '/ca.crl' ) {
			crlRequests++;
			response.writeHead( 200, { 'content-type': 'application/pkix-crl' } ).end( crlBody );
		} else if ( request.url === '/ocsp' && request.method === 'POST' ) {
			response.writeHead( 200, { 'content-type': 'application/ocsp-response' } ).end( ocspBody );
		} else {
			response.writeHead( 404 ).end();
		}
	} );
	await new Promise( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
	const base = `http://127.0.0.1:${ server.address().port }`;
	try {
		const { keys, x509 } = hierarchy( { crlUrl: base + '/ca.crl', ocspUrl: base + '/ocsp' } );
		const serial = Buffer.from( 'ff0123456789abcdef', 'hex' );
		const context = () => ( { now: new Date(), crls: new Map() } );
		crlBody = makeCrl( { issuer: 'DDT Test CA', signer: keys.intermediate.privateKey } );
		ocspBody = makeOcspResponse( { serial, signer: keys.intermediate.privateKey } );
		const shared = context();
		const clean = await revocationOf( x509.leaf, x509.intermediate, null, shared );
		assert.deepEqual( [ clean.revoked, clean.sources, clean.problems ], [ null, [ 'CRL', 'OCSP' ], [] ] );
		await revocationOf( x509.leaf, x509.intermediate, null, shared );
		assert.equal( crlRequests, 1, 'stejná CRL se stahuje jednou' );

		crlBody = makeCrl( { issuer: 'DDT Test CA', signer: keys.intermediate.privateKey, revoked: [ { serial, date: new Date( Date.now() - DAY ), reason: 1 } ] } );
		const revoked = await revocationOf( x509.leaf, x509.intermediate, null, context() );
		assert.equal( revoked.revoked.source, 'CRL' );
		assert.equal( revoked.revoked.reason, 1 );

		crlBody = makeCrl( { issuer: 'DDT Test CA', signer: keys.stranger.privateKey, revoked: [] } );
		ocspBody = makeOcspResponse( { serial, signer: keys.stranger.privateKey } );
		const forged = await revocationOf( x509.leaf, x509.intermediate, null, context() );
		assert.deepEqual( forged.sources, [] );
		assert.equal( forged.problems.length, 2 );
		assert.match( forged.problems.join( ' ' ), /CRL .* neplatný podpis.*OCSP .*neplatný podpis/ );

		crlBody = makeCrl( { issuer: 'DDT Test CA', signer: keys.intermediate.privateKey, nextUpdate: new Date( Date.now() - 3600000 ) } );
		const stapled = makeOcspResponse( { serial, status: 'revoked', revokedAt: new Date( Date.now() - DAY ), signer: keys.intermediate.privateKey } );
		const stale = await revocationOf( x509.leaf, x509.intermediate, stapled, context() );
		assert.equal( stale.revoked.source, 'OCSP přiložená serverem' );
		assert.match( stale.problems.join( ' ' ), /prošlé/ );
	} finally {
		server.close();
	}
} );

test( 'expirace podle délky platnosti certifikátu', () => {
	const now = new Date( Date.UTC( 2026, 11, 9 ) );
	const at = ( lifetimeDays, leftDays ) => expiryLevel( new Date( now - ( lifetimeDays - leftDays ) * DAY ), new Date( now.getTime() + leftDays * DAY ), now );
	assert.deepEqual( [ at( 90, 40 ), at( 90, 22 ), at( 90, 13 ), at( 90, -1 ) ], [ INFO, WARNING, ERROR, ERROR ] );
	assert.deepEqual( [ at( 45, 12 ), at( 45, 10 ), at( 45, 7 ) ], [ INFO, WARNING, ERROR ] );
	assert.deepEqual( [ at( 6, 3 ), at( 6, 1.2 ), at( 6, 0.5 ) ], [ INFO, WARNING, ERROR ], 'krátkodobé certifikáty Let\'s Encrypt' );
	assert.deepEqual( [ at( 397, 31 ), at( 397, 25 ), at( 397, 13 ) ], [ INFO, WARNING, ERROR ] );
} );

test( 'CAA, certifikační autority a platforma hostingu', () => {
	assert.deepEqual( caaDomainsOf( "C=US\nO=Let's Encrypt\nCN=E7" ), [ 'letsencrypt.org' ] );
	assert.deepEqual( caaDomainsOf( 'C=US\nO=Google Trust Services\nCN=WE1' ), [ 'pki.goog' ] );
	assert.deepEqual( caaDomainsOf( 'C=US\nO=SSL Corporation\nCN=Cloudflare TLS Issuing ECC CA 3' ), [ 'ssl.com' ] );
	assert.deepEqual( caaDomainsOf( 'CN=Neznámá CA' ), [] );
	const records = [ { critical: 0, issue: 'letsencrypt.org' }, { critical: 0, issue: 'pki.goog; validationmethods=dns-01' }, { critical: 0, iodef: 'mailto:security@example.cz' } ];
	assert.deepEqual( evaluateCaa( records, [ 'pki.goog' ] ), { restricted: true, allowed: true, list: [ 'letsencrypt.org', 'pki.goog' ] } );
	assert.equal( evaluateCaa( records, [ 'ssl.com' ] ).allowed, false );
	assert.deepEqual( evaluateCaa( [ { critical: 0, issue: ';' } ], [ 'letsencrypt.org' ] ), { restricted: true, allowed: false, list: [] } );
	assert.equal( evaluateCaa( [ { critical: 0, iodef: 'mailto:a@example.cz' } ], [ 'ssl.com' ] ).restricted, false );
	const wild = [ { critical: 0, issue: 'letsencrypt.org' }, { critical: 0, issuewild: 'pki.goog' } ];
	assert.equal( evaluateCaa( wild, [ 'pki.goog' ], true ).allowed, true );
	assert.equal( evaluateCaa( wild, [ 'pki.goog' ], false ).allowed, false );
	assert.equal( platformOf( { server: 'cloudflare' } ), 'cloudflare' );
	assert.equal( platformOf( { 'cf-ray': '8f00' } ), 'cloudflare' );
	assert.equal( platformOf( { server: 'GitHub.com' } ), 'github' );
	assert.equal( platformOf( { server: 'nginx' }, 'github' ), 'github' );
	assert.equal( platformOf( undefined ), null );
} );

test( 'HSTS a security.txt', () => {
	assert.equal( parseHsts( undefined ), null );
	assert.deepEqual( parseHsts( 'max-age=31536000; includeSubDomains; preload' ), { maxAge: 31536000, includeSubDomains: true, preload: true } );
	assert.deepEqual( parseHsts( 'max-age="600"' ), { maxAge: 600, includeSubDomains: false, preload: false } );
	assert.equal( parseHsts( 'max-age=0' ).maxAge, 0 );
	assert.equal( parseHsts( 'includeSubDomains' ).maxAge, null );
	assert.equal( parseHsts( 'max-age=100, max-age=200' ).maxAge, 100, 'platí první hlavička' );
	const signed = '-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n\nContact: mailto:security@example.cz\nContact: https://example.cz/kontakt\nExpires: 2027-06-30T22:00:00.000Z\nPreferred-Languages: cs, en\n-----BEGIN PGP SIGNATURE-----\n…\n';
	const parsed = parseSecurityTxt( signed );
	assert.deepEqual( parsed.contact, [ 'mailto:security@example.cz', 'https://example.cz/kontakt' ] );
	assert.equal( parsed.expires.toISOString(), '2027-06-30T22:00:00.000Z' );
	assert.deepEqual( parseSecurityTxt( 'Contact: mailto:a@example.cz\r\nExpires: zítra\r\n' ), { expires: null, expiresText: 'zítra', contact: [ 'mailto:a@example.cz' ] } );
} );

test( 'domény z repozitáře (CNAME, .github/hosting.env) a jejich úpravy', () => {
	assert.equal( normalizeHost( 'https://Example.CZ/cesta?x=1' ), 'example.cz' );
	assert.equal( normalizeHost( 'example.cz:443' ), 'example.cz' );
	assert.equal( normalizeHost( 'host.example.cz:8443' ), 'host.example.cz:8443' );
	assert.match( normalizeHost( 'čeština.cz' ), /^xn--[a-z0-9-]+\.cz$/, 'IDN jako punycode' );
	for ( const bad of [ '', '1.2.3.4', 'localhost', 'a b.cz', null ] ) {
		assert.equal( normalizeHost( bad ), null, String( bad ) );
	}
	assert.deepEqual( splitHost( 'host.cz:1010' ), { name: 'host.cz', port: 1010 } );
	assert.equal( wwwVariant( 'example.cz' ), 'www.example.cz' );
	assert.equal( wwwVariant( 'www.example.cz' ), 'example.cz' );
	assert.equal( wwwVariant( 'blog.example.cz' ), null );
	assert.equal( wwwVariant( 'example.cz:8443' ), null );
	assert.equal( registrableDomain( 'www.example.cz:8443' ), 'example.cz' );

	const root = mkdtempSync( join( tmpdir(), 'ddt-tls-' ) );
	try {
		assert.deepEqual( readRepository( root ), { hosts: [], hosting: {} } );
		writeFileSync( join( root, 'CNAME' ), 'www.example.cz\r\n' );
		mkdirSync( join( root, '.github' ) );
		writeFileSync( join( root, '.github', 'hosting.env' ), '# komentář\nHOSTING=github-pages-cloudflare-api\nGITHUB_PAGES=true\nCLOUDFLARE_PAGES=true\n# API\nAPI_HOST=auth.example.cz\n' );
		const repository = readRepository( root );
		assert.deepEqual( repository.hosts, [ { host: 'www.example.cz', role: 'web' }, { host: 'auth.example.cz', role: 'API' } ] );
		assert.equal( repository.hosting.GITHUB_PAGES, 'true' );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
} );

test( 'spojení TLS s místním serverem: neúplný řetězec, doplnění kořene, doména, OCSP přiložená serverem', async () => {
	const { keys, leaf, intermediate, root, x509 } = hierarchy();
	const stapled = makeOcspResponse( { serial: Buffer.from( 'ff0123456789abcdef', 'hex' ), signer: keys.intermediate.privateKey } );
	const server = tls.createServer( { key: keys.leaf.privateKey.export( { type: 'pkcs8', format: 'pem' } ), cert: pem( leaf ) + pem( intermediate ) }, ( socket ) => socket.end() );
	server.on( 'OCSPRequest', ( certificate, issuer, callback ) => callback( null, stapled ) );
	await new Promise( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
	try {
		const result = await handshake( `localhost:${ server.address().port }`, { host: '127.0.0.1', requestOCSP: true } );
		assert.equal( result.authorized, false, 'kořen testovací CA není důvěryhodný' );
		assert.equal( result.authorizationError, 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' );
		assert.equal( result.certificate.checkHost( 'localhost' ), 'localhost' );
		assert.equal( result.certificate.checkHost( 'example.cz' ), undefined );
		assert.deepEqual( result.stapled, stapled );
		assert.equal( parseOcspResponse( result.stapled, parseCertificate( result.certificate.raw ).serial, result.certificate.issuerCertificate ).verified, true );
		const chain = chainOf( result.certificate, [ x509.root ] );
		assert.deepEqual( chain.map( ( item ) => item.subject ), [ 'CN=localhost', 'CN=DDT Test CA', 'CN=DDT Test Root' ] );
		assert.equal( isTrustAnchor( chain[ 2 ] ), true, 'kořen podepsaný sám sebou' );
		assert.equal( isTrustAnchor( chain[ 1 ] ), false );
		assert.equal( chainOf( result.certificate, [] ).length, 2, 'bez známého kořene končí řetězec mezilehlým' );
		assert.equal( new crypto.X509Certificate( root ).checkIssued( new crypto.X509Certificate( root ) ), true );
	} finally {
		server.close();
	}
} );

test( 'úrovně hlášení', () => {
	assert.deepEqual( [ ERROR, WARNING, NOTICE, INFO ], [ 'error', 'warning', 'notice', 'info' ], 'odpovídají příkazům anotací GitHub Actions' );
} );

// [2026-12-23] Google Safe Browsing vlastního webu (odpovědi Pages Function /api/safe-browsing po částech)
test( 'Google Safe Browsing: nález, čistý web, chybějící klíč, Function není', () => {
	const part = ( matches, extra = {} ) => ( { status: 200, data: { version: 1, origin: 'https://web.example.cz', sitemap: true, part: 0, parts: 1, total: 3, checked: 3, invalid: 0, matches, ...extra } } );

	const clean = safeBrowsingFindings( [ part( [] ) ] );
	assert.deepEqual( clean.map( ( item ) => item.level ), [ INFO ] );
	assert.match( clean[ 0 ].message, /bez nálezu – 3 adresy \(úvodní stránka a stránky ze sitemapy\)/ );

	const found = safeBrowsingFindings( [
		part( [], { parts: 2, total: 250, checked: 200 } ),
		part( [ { url: 'https://web.example.cz/upload/x/', threats: [ 'MALWARE', 'SOCIAL_ENGINEERING' ] } ], { part: 1, parts: 2, total: 250, checked: 50 } ),
	] );
	assert.deepEqual( found.map( ( item ) => item.level ), [ ERROR ] );
	assert.match( found[ 0 ].message, /1 stránku webu jako nebezpečné: https:\/\/web\.example\.cz\/upload\/x\/ \(malware, phishing \/ podvod\)/ );

	const partial = safeBrowsingFindings( [ part( [], { parts: 12, total: 2400, checked: 200 } ) ] );
	assert.deepEqual( partial.map( ( item ) => item.level ), [ NOTICE, INFO ] );

	assert.equal( safeBrowsingFindings( [ { status: 503, data: { error: 'safe-browsing-key-missing', message: 'chybí' } } ] )[ 0 ].level, NOTICE );
	const disabled = safeBrowsingFindings( [ { status: 503, data: { error: 'safe-browsing-api-disabled', message: 'it is disabled' } } ] );
	assert.equal( disabled[ 0 ].level, WARNING );
	assert.match( disabled[ 0 ].message, /Safe Browsing API/ );
	assert.equal( safeBrowsingFindings( [ { status: 502, data: { error: 'safe-browsing-quota', message: 'Quota exceeded' } } ] )[ 0 ].level, WARNING );
	assert.equal( safeBrowsingFindings( [ { status: 0, data: { error: 'request', message: 'ECONNRESET' } } ] )[ 0 ].level, WARNING );
	const missing = safeBrowsingFindings( [ { status: 404, data: null } ] );
	assert.equal( missing[ 0 ].level, NOTICE );
	assert.match( missing[ 0 ].message, /nemá Pages Function/ );
} );
