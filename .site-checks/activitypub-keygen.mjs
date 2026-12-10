/**
* [2026-12-10] Klíče a token pro účet webu ve fediverzu (ActivityPub, functions/_lib/activitypub*.js). Vypíše:
* - veřejný klíč RSA 2048 (PEM, SubjectPublicKeyInfo) – do WordPressu: Nastavení → Standalone template parts & options →
*   „Fediverzum: veřejný klíč (PEM)“; export ho dá do profilu účtu (activitypub/actor.json),
* - soukromý klíč (PEM, PKCS#8) – tajná proměnná ACTIVITYPUB_PRIVATE_KEY projektu Cloudflare Pages (podpisy HTTP),
* - náhodný token rozesílání – tajná proměnná ACTIVITYPUB_DELIVERY_TOKEN projektu Pages a stejná hodnota jako tajemství
*   repozitáře ACTIVITYPUB_DELIVERY_TOKEN na GitHubu (workflow .github/workflows/activitypub-delivery.yml).
* Klíče vzniknou jen v tomto procesu, nikam se neukládají ani neposílají. Soukromý klíč a token do WordPressu nepatří
* (jeho databáze jde do gitu) ani do repozitáře.
*
*   node .site-checks/activitypub-keygen.mjs            klíče i token
*   node .site-checks/activitypub-keygen.mjs --token    jen nový token (výměna tokenu, klíče zůstávají)
*
* Nový pár klíčů = servery fediverza si nový veřejný klíč stáhnou z profilu, až podpis se starým nesedí (export a nasazení
* musí proběhnout před výměnou tajné proměnné, jinak podpisy chvíli neprojdou). Popis: functions/README.md, „Fediverzum
* (ActivityPub)“.
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { generateKeyPairSync, randomBytes } from 'node:crypto';

/** @type {Number} bitů klíče RSA (Mastodon kratší nepřijme, delší zbytečně zpomaluje podpisy) */
const KEY_BITS = 2048;

/** @type {String} token rozesílání: 32 náhodných bajtů v base64url */
const token = randomBytes( 32 ).toString( 'base64url' );

if ( !process.argv.includes( '--token' ) ) {
	const { publicKey, privateKey } = generateKeyPairSync( 'rsa', {
		modulusLength: KEY_BITS,
		publicKeyEncoding: { type: 'spki', format: 'pem' },
		privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
	} );
	console.log( 'Veřejný klíč – WordPress, Nastavení → Standalone template parts & options → „Fediverzum: veřejný klíč (PEM)“ (vložit celý blok):' );
	console.log( publicKey );

	/** @type {String} soukromý klíč na jednom řádku s \n místo konců řádků – výzva wrangleru čte jen jeden řádek (functions/_lib/http-signature.js \n zpět převede) */
	const oneLine = privateKey.trim().replace( /\n/g, '\\n' );

	console.log( 'Soukromý klíč – tajná proměnná ACTIVITYPUB_PRIVATE_KEY projektu Cloudflare Pages, jedna z možností:' );
	console.log( '  a) administrace Cloudflare: Workers & Pages → projekt → Settings → Variables and Secrets → Add → typ Secret – vložit celý blok:' );
	console.log( privateKey );
	console.log( '  b) npx wrangler pages secret put ACTIVITYPUB_PRIVATE_KEY – na výzvu vložit tento jeden řádek:' );
	console.log( oneLine );
	console.log( '\nLokálně (wrangler pages dev): řádek do souboru .dev.vars v kořeni repozitáře (git ho ignoruje):' );
	console.log( `ACTIVITYPUB_PRIVATE_KEY="${ oneLine }"\n` );
}
console.log( 'Token rozesílání – stejná hodnota na dvou místech:' );
console.log( '  1. tajná proměnná ACTIVITYPUB_DELIVERY_TOKEN projektu Cloudflare Pages (npx wrangler pages secret put ACTIVITYPUB_DELIVERY_TOKEN),' );
console.log( '  2. tajemství repozitáře na GitHubu: Settings → Secrets and variables → Actions → New repository secret → ACTIVITYPUB_DELIVERY_TOKEN.' );
console.log( token );
