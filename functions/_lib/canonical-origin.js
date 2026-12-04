/**
* [2026-12-04] Zápisy do API jen na hlavní adrese webu – přijímání souborů (functions/_lib/upload.js) a API přihlašování
* (functions/api/auth/[[route]].js).
*
* Proč: projekt Cloudflare Pages odpovídá kromě vlastní domény i na <projekt>.pages.dev a na adrese každého nasazení
* (<hash>.<projekt>.pages.dev). Ty do zóny vlastní domény nepatří, takže na ně neplatí pravidla zóny – Rate limiting,
* pravidla WAF, režim Pod útokem. Kontrola hlavičky Origin to nezastaví: porovnává ji s adresou, na kterou požadavek
* přišel, a mimo prohlížeč si ji kdokoli nastaví. Bez této pojistky by šlo přes .pages.dev obejít každé omezení zóny.
* Stará nasazení mají svůj starý kód navždy – ta zavře jen přesměrování .pages.dev na vlastní doménu (Bulk Redirects,
* nástroj „Nastavení Cloudflare“ ve WordPressu, functions/README.md).
*
* CANONICAL_ORIGINS (wrangler.toml [vars], zapisuje export z WordPressu): adresy (origin) oddělené mezerou nebo čárkou –
* adresa webu s hostingem „web i API na Cloudflare Pages“ a adresa API, když je ve WordPressu vyplněná celou adresou.
* Prázdná nebo chybějící proměnná = pojistka vypnutá (dřívější chování). Lokální vývoj (localhost, 127.0.0.1, [::1] –
* `wrangler pages dev`) projde vždy: na Cloudflare požadavek s takovou adresou přijít nemůže.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/canonical-origin.test.mjs (i upload a přihlašování).
*/

/** @type {String} proměnná s hlavními adresami (\VARS\STATIC_EXPORT::CANONICAL_ORIGINS_VARIABLE) */
export const CANONICAL_ORIGINS_VARIABLE = 'CANONICAL_ORIGINS';

/** @type {String} kód chyby zápisu na jiné adrese – stejný v upload.js i v API přihlašování (texty: \FUNCTIONS\FILE_UPLOAD\moduleSettings(), \VARS\PASSKEY_LOGIN) */
export const WRONG_HOST = 'wrong-host';

/** @type {Set<String>} adresy lokálního vývoje (URL.hostname) */
const LOCAL_HOSTNAMES = new Set( [ 'localhost', '127.0.0.1', '[::1]' ] );

/** @returns {String} origin adresy http(s), '' = neplatná */
const originOf = function ( /** @type {String} */ value )
{
	try {

		/** @type {URL} */
		const url = new URL( value );

		return [ 'http:', 'https:' ].includes( url.protocol ) ? url.origin : '';
	} catch {
		return '';
	}
};

/** @returns {String[]} hlavní adresy z proměnné CANONICAL_ORIGINS_VARIABLE (bez neplatných) */
export const canonicalOriginsOf = function ( /** @type {Object} */ env )
{
	return [ ...new Set( String( env?.[ CANONICAL_ORIGINS_VARIABLE ] ?? '' ).split( /[\s,]+/ ).map( originOf ).filter( Boolean ) ) ];
};

/** @returns {Boolean} smí API na adrese požadavku zapisovat? (bez nastavené proměnné vždy) */
export const isCanonicalRequest = function ( /** @type {Request} */ request, /** @type {Object} */ env )
{

	/** @type {String[]} */
	const origins = canonicalOriginsOf( env );

	if ( !origins.length ) {
		return true;
	}

	/** @type {URL} */
	const url = new URL( request.url );

	return origins.includes( url.origin ) || LOCAL_HOSTNAMES.has( url.hostname );
};

/** @returns {String} text chyby s hlavní adresou */
export const wrongHostMessage = function ( /** @type {Object} */ env )
{
	return `Na této adrese API nic nepřijímá – použijte hlavní adresu webu: ${ canonicalOriginsOf( env ).join( ', ' ) }.`;
};
