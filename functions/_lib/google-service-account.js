/**
* [2026-12-22] Klíč servisního účtu Google v tajné proměnné KEY_SECRET (Google Search Console pro WordPress): rozbor
* hodnoty s přesným popisem, co je špatně a co s tím, a načtení soukromého klíče pro podpis RS256.
*
* Používá ho functions/_lib/dashboard-search-console.js (API Search Console – nástroj Google Search Console a stránka
* Analytická data) i functions/_lib/dashboard.js (kontrola proměnné v části „Proměnné a tajné klíče“ widgetu Cloudflare
* na nástěnce). Nic neimportuje: import z dashboard.js by byl kruhový (dashboard-search-console.js importuje dashboard.js).
*
* Proč tolik případů: do proměnné se snadno vloží něco jiného než celý soubor klíče (ID klíče ze seznamu klíčů, jen
* soukromý klíč, e-mail servisního účtu, soubor klienta OAuth, první řádek souboru z výzvy wrangleru…) a Cloudflare
* hodnotu tajné proměnné nikomu neukáže – popis chyby je jediné vodítko.
*
* Popisy NESMÍ obsahovat nic z hodnoty: odpověď ukládá WordPress do databáze a ta jde do gitu. Říkají jen, čemu hodnota
* odpovídá, její délku a počet řádků, u neplatného JSON řádek a znak chyby. Výjimka je jen hodnota "type" (krátký název
* z malých písmen a podtržítek) – e-mail servisního účtu a ID projektu vrací rozbor odděleně, nejsou tajné.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md, „Google Search Console“.
*/

/** @type {String} tajná proměnná projektu Pages: JSON klíče servisního účtu Google (\VARS\SEARCH_CONSOLE::KEY_SECRET) */
export const KEY_SECRET = 'GOOGLE_SEARCH_CONSOLE_KEY';

/** @type {String} OAuth 2.0 – výměna podepsaného JWT za přístupový token (jinou adresu z klíče funkce nepřijme) */
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** @type {String} "type" souboru klíče servisního účtu */
export const SERVICE_ACCOUNT_TYPE = 'service_account';

/**
* [2026-12-19] Označení soukromého klíče v PEM (private_key v souboru klíče servisního účtu). Hranice se skládají
* (pemBoundary()), protože celé hranice BEGIN a END s pomlčkami v kódu hlásí gitleaks jako uniklý soukromý klíč
* (výchozí pravidlo private-key, workflow .github/workflows/secret-scan.yml) – tady i v testech.
* @type {String}
*/
export const PEM_LABEL = 'PRIVATE KEY';

/** @returns {String} hranice PEM soukromého klíče: kind = 'BEGIN' nebo 'END' */
export const pemBoundary = ( /** @type {String} */ kind ) => `-----${ kind } ${ PEM_LABEL }-----`;

/** @type {Object<String, String>} co s hodnotou je (problem v rozboru, keyError.problem v odpovědi API) */
export const KEY_PROBLEMS = Object.freeze( {
	FIRST_LINE: 'first-line', // jen „{“ – první řádek souboru (výzva wrangler pages secret put vezme jen první řádek)
	QUOTED: 'quoted', // JSON v uvozovkách, i zakódovaný jako text JSON ("{\"type\"…}")
	KEY_ID: 'key-id', // 40 šestnáctkových znaků – ID klíče (private_key_id, sloupec ID klíče u servisního účtu)
	ACCOUNT_ID: 'account-id', // jen číslo – jedinečné ID servisního účtu (client_id)
	EMAIL_ONLY: 'email-only', // jen e-mail servisního účtu (client_email)
	API_KEY: 'api-key', // klíč API Google (AIza…)
	OAUTH_CLIENT: 'oauth-client', // tajný klíč nebo soubor klienta OAuth (GOCSPX-…, client_secret_….json)
	PRIVATE_KEY_ONLY: 'private-key-only', // jen PEM soukromého klíče (hodnota private_key)
	FILE_NAME: 'file-name', // název nebo cesta k souboru (….json)
	NOT_JSON: 'not-json', // nezačíná „{“ a není ani base64
	BASE64_NOT_JSON: 'base64-not-json', // base64, ale po dekódování to není JSON
	TYPOGRAPHIC_QUOTES: 'typographic-quotes', // “ ” místo " (text prošel editorem)
	TRUNCATED: 'truncated', // začíná „{“, nekončí „}“
	INVALID_JSON: 'invalid-json', // začíná „{“ a končí „}“, ale není platný JSON (text od „{“ je po JSON.parse() vždy objekt)
	NO_TYPE: 'no-type', // objekt bez "type"
	WRONG_TYPE: 'wrong-type', // jiný "type" než service_account
	NO_EMAIL: 'no-client-email', // chybí nebo neplatný client_email
	NO_PRIVATE_KEY: 'no-private-key', // chybí private_key nebo to není PEM PKCS #8
	PKCS1: 'pkcs1', // private_key v PKCS #1 (RSA PRIVATE KEY) – převedený jiným nástrojem
	TOKEN_URI: 'token-uri', // token_uri jinam než TOKEN_URL
	UNREADABLE_KEY: 'unreadable-key', // PEM má správný tvar, ale WebCrypto ho nenačte (poškozený obsah)
} );

/** @type {RegExp} e-mail servisního účtu (…@….iam.gserviceaccount.com, ale i starší …@developer.gserviceaccount.com) */
const EMAIL_PATTERN = /^[^\s@]{1,200}@[a-z0-9.-]{1,200}$/i;

/** @type {RegExp} jen e-mail servisního účtu místo souboru */
const SERVICE_ACCOUNT_EMAIL_PATTERN = /^[^\s@"{}]{1,200}@[a-z0-9.-]{1,200}\.gserviceaccount\.com$/i;

/** @type {RegExp} soukromý klíč v PEM (PKCS #8) – hranice s obsahem mezi nimi */
const PEM_PATTERN = new RegExp( `${ pemBoundary( 'BEGIN' ) }[\\s\\S]+${ pemBoundary( 'END' ) }` );

/** @type {RegExp} začátek libovolného PEM soukromého klíče (PKCS #8, PKCS #1 „RSA“, „EC“, „ENCRYPTED“) – složené kvůli gitleaks */
const ANY_PEM_PATTERN = new RegExp( '-----BEGIN [A-Z ]{0,20}' + PEM_LABEL );

/** @type {RegExp} soukromý klíč RSA v PKCS #1 – Google ho nedává, vzniká převodem jiným nástrojem */
const PKCS1_PATTERN = new RegExp( '-----BEGIN RSA ' + PEM_LABEL );

/** @type {RegExp} ID klíče servisního účtu (private_key_id): 40 šestnáctkových znaků */
const KEY_ID_PATTERN = /^[0-9a-f]{40}$/i;

/** @type {RegExp} jedinečné ID servisního účtu (client_id, „Unique ID“): jen číslice */
const ACCOUNT_ID_PATTERN = /^\d{12,30}$/;

/** @type {RegExp} klíč API Google */
const API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{30,40}$/;

/** @type {RegExp} tajný klíč klienta OAuth (Client secret) */
const OAUTH_SECRET_PATTERN = /^GOCSPX-[0-9A-Za-z_-]{10,60}$/;

/** @type {RegExp} na začátku uvozovka a za ní „{“ */
const QUOTED_PATTERN = /^["'`„“”‚‘’«»]\s*\\?\{/;

/** @type {RegExp} typografické uvozovky (náhrada rovných v editoru) */
const TYPOGRAPHIC_QUOTES_PATTERN = /[“”„‟″]/;

/** @type {RegExp} název nebo cesta k souboru JSON */
const FILE_NAME_PATTERN = /\.json$/i;

/** @type {Number} znaků – název souboru je kratší */
const FILE_NAME_MAX_LENGTH = 300;

/** @type {RegExp} "type", který se smí objevit v popisu chyby (jinak by do databáze WordPressu mohl jít libovolný text) */
const TYPE_NAME_PATTERN = /^[a-z_]{1,40}$/;

/** @type {Object<String, String>} jiné druhy přihlašovacích údajů Google ("type") */
const OTHER_TYPES = Object.freeze( {
	authorized_user: 'přihlašovací údaje uživatele (soubor z gcloud auth application-default login)',
	external_account: 'federace identit (Workload Identity Federation) – soubor bez soukromého klíče',
	external_account_authorized_user: 'přihlášení uživatele přes federaci identit',
	impersonated_service_account: 'zosobnění servisního účtu přes jiný účet',
} );

/** @type {String} co do proměnné patří */
const WHOLE_FILE = 'Do proměnné patří celý obsah staženého souboru klíče (.json) beze změny: otevřete ho v Poznámkovém bloku, Ctrl+A, Ctrl+C a vložte ho v Cloudflare (projekt → Settings → Variables and Secrets → proměnná → Edit, typ Secret). Správná hodnota začíná „{“, končí „}“, má přes dva tisíce znaků a hned na začátku "type": "service_account".';

/** @type {String} odkud vzít nový soubor klíče */
const NEW_KEY = 'Soubor klíče servisního účtu se stáhne jen jednou, při vytvoření klíče (Google Cloud → IAM a správa → Servisní účty → účet → Klíče → Přidat klíč → Vytvořit nový klíč → JSON). Když ho už nemáte, vytvořte nový klíč a starý smažte.';

/** @type {String} jak zakódovat soubor do base64 */
const BASE64_HINT = 'Do base64 je potřeba zakódovat celý soubor klíče, v PowerShellu: [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\\cesta\\klic.json")). Jednodušší je vložit přímo obsah souboru.';

/** Chyba načtení soukromého klíče (importServiceAccountPrivateKey()) – problem = KEY_PROBLEMS. */
export class ServiceAccountKeyError extends Error {

	constructor ( /** @type {String} */ problem, /** @type {String} */ message )
	{
		super( message );
		this.name = 'ServiceAccountKeyError';
		this.problem = problem;
	}

}

/** @returns {String} */
const stringOf = function ( /** @type {*} */ value )
{
	return typeof value === 'string' ? value : '';
};

/** @returns {Boolean} obyčejný objekt (ne pole, ne null) */
const isObject = function ( /** @type {*} */ value )
{
	return Boolean( value ) && typeof value === 'object' && !Array.isArray( value );
};

/** @returns {Number} */
const lineCount = function ( /** @type {String} */ text )
{
	return text.split( /\r\n|\r|\n/ ).length;
};

/** @returns {String} „40 znaků“ – český tvar podle počtu */
const characters = function ( /** @type {Number} */ count )
{
	return `${ count } ${ count === 1 ? 'znak' : ( count >= 2 && count <= 4 ? 'znaky' : 'znaků' ) }`;
};

/** @returns {String} „hodnota má 40 znaků“, „… na 12 řádcích“ */
const sizeText = function ( /** @type {String} */ text, /** @type {Boolean} */ decoded = false )
{

	/** @type {Number} */
	const lines = lineCount( text );

	return `${ decoded ? 'po dekódování z base64 ' : '' }hodnota má ${ characters( text.length ) }${ lines > 1 ? ` na ${ lines } řádcích` : '' }`;
};

/** @returns {String} „ (chyba na 3. řádku, 15. znaku)“ podle pozice z chybové zprávy JSON.parse() – samotnou zprávu ne, V8 do ní dává kus textu */
const errorPlace = function ( /** @type {*} */ error, /** @type {String} */ text )
{

	/** @type {Number} */
	const position = Number( /position (\d+)/.exec( String( error?.message ?? '' ) )?.[ 1 ] ?? NaN );

	if ( !Number.isInteger( position ) || position < 0 || position > text.length ) {
		return '';
	}

	/** @type {String[]} */
	const before = text.slice( 0, position ).split( /\r\n|\r|\n/ );

	return ` (chyba na ${ before.length }. řádku, ${ before[ before.length - 1 ].length + 1 }. znaku)`;
};

/** @returns {String|null} text z base64 (UTF-8), null = není base64 nebo to není text */
const decodeBase64 = function ( /** @type {String} */ text )
{
	try {
		return new TextDecoder( 'utf-8', { fatal: true } ).decode( Uint8Array.from( atob( text.replace( /\s+/g, '' ) ), ( character ) => character.charCodeAt( 0 ) ) );
	} catch {
		return null;
	}
};

/** @returns {Array|null} [ problem, věty… ] pro hodnotu, která nezačíná „{“ a podobá se něčemu známému */
const recognizeOther = function ( /** @type {String} */ text )
{
	if ( QUOTED_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.QUOTED, `${ KEY_SECRET } je v uvozovkách – vložte obsah souboru bez uvozovek okolo (správná hodnota začíná přímo „{“).` ];
	}
	if ( KEY_ID_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.KEY_ID, `${ KEY_SECRET } má 40 šestnáctkových znaků – to je ID klíče (v Google Cloud sloupec „ID klíče“ / Key ID na kartě Klíče servisního účtu, v souboru private_key_id), ne klíč samotný.`, NEW_KEY ];
	}
	if ( ACCOUNT_ID_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.ACCOUNT_ID, `${ KEY_SECRET } je jen číslo (${ text.length } číslic) – to je jedinečné ID servisního účtu (Unique ID, v souboru client_id), ne klíč.`, NEW_KEY ];
	}
	if ( SERVICE_ACCOUNT_EMAIL_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.EMAIL_ONLY, `${ KEY_SECRET } obsahuje jen e-mail servisního účtu. Ten se přidává v Search Console (Nastavení → Uživatelé a oprávnění), do proměnné patří celý soubor klíče.`, NEW_KEY ];
	}
	if ( API_KEY_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.API_KEY, `${ KEY_SECRET } je klíč API Google (začíná „AIza“, Google Cloud → API a služby → Přihlašovací údaje → Klíče API). S ním Search Console API údaje o webu nevydá – potřebuje klíč servisního účtu.`, NEW_KEY ];
	}
	if ( OAUTH_SECRET_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.OAUTH_CLIENT, `${ KEY_SECRET } je tajný klíč klienta OAuth (Client secret, začíná „GOCSPX-“), ne klíč servisního účtu. Funkce se přihlašuje jako servisní účet, bez prohlížeče.`, NEW_KEY ];
	}
	if ( ANY_PEM_PATTERN.test( text ) ) {
		return [ KEY_PROBLEMS.PRIVATE_KEY_ONLY, `${ KEY_SECRET } obsahuje jen soukromý klíč (hodnotu private_key), ne celý soubor JSON – chybí v ní e-mail servisního účtu (client_email), bez kterého se funkce u Googlu nepřihlásí.`, WHOLE_FILE ];
	}
	if ( FILE_NAME_PATTERN.test( text ) && text.length <= FILE_NAME_MAX_LENGTH && lineCount( text ) === 1 ) {
		return [ KEY_PROBLEMS.FILE_NAME, `${ KEY_SECRET } vypadá jako název nebo cesta k souboru (končí „.json“) – do proměnné patří obsah souboru, ne jeho název.`, WHOLE_FILE ];
	}
	return null;
};

/**
* Rozbor hodnoty tajné proměnné: klíč servisního účtu jako JSON (jak ho stáhne Google Cloud), nebo ten JSON v base64.
* Nic nevyhazuje.
*
* @returns {Object} { present: je hodnota, key: { email, privateKey (PEM PKCS #8), keyId, projectId } | null, problem:
*   KEY_PROBLEMS | null, message: popis chyby a co s ní | null }; prázdná hodnota = present false, key null, problem null
*/
export const inspectServiceAccountKey = function ( /** @type {*} */ value )
{

	/** @type {String} */
	const raw = String( value ?? '' ).trim();

	if ( raw === '' ) {
		return { present: false, key: null, problem: null, message: null };
	}

	/** @type {Function} výsledek s chybou: problem a věty popisu */
	const fail = ( /** @type {String} */ problem, /** @type {...String} */ ...sentences ) => ( { present: true, key: null, problem, message: sentences.filter( Boolean ).join( ' ' ) } );

	/** @type {String} */
	let text = raw;

	/** @type {Boolean} */
	let decoded = false;

	if ( !text.startsWith( '{' ) ) {

		/** @type {Array|null} */
		const recognized = recognizeOther( text );

		if ( recognized ) {
			return fail( ...recognized );
		}

		/** @type {String|null} */
		const fromBase64 = decodeBase64( text );

		if ( fromBase64 === null ) {
			return fail( KEY_PROBLEMS.NOT_JSON, `${ KEY_SECRET } není JSON (nezačíná „{“) ani JSON zakódovaný v base64 – ${ sizeText( text ) }.`, WHOLE_FILE );
		}
		if ( !fromBase64.trim().startsWith( '{' ) ) {
			return fail( KEY_PROBLEMS.BASE64_NOT_JSON, `${ KEY_SECRET } je zakódovaný v base64, ale po dekódování to není soubor JSON (nezačíná „{“) – ${ sizeText( text ) }.`, BASE64_HINT );
		}
		text = fromBase64.trim();
		decoded = true;
	}
	if ( text === '{' ) {
		return fail( KEY_PROBLEMS.FIRST_LINE, `${ KEY_SECRET } obsahuje jen „{“ – první řádek souboru klíče. Tak dopadne víceřádkový text vložený do výzvy příkazu wrangler pages secret put: ta vezme jen první řádek.`, WHOLE_FILE );
	}

	/** @type {*} */
	let parsed;

	try {
		parsed = JSON.parse( text );
	} catch ( error ) {
		if ( TYPOGRAPHIC_QUOTES_PATTERN.test( text ) ) {
			return fail( KEY_PROBLEMS.TYPOGRAPHIC_QUOTES, `${ KEY_SECRET } obsahuje typografické uvozovky (“ ” „) místo rovných (") – text prošel programem, který je „vylepšil“ (Word, poznámky, chat). Zkopírujte obsah přímo ze souboru otevřeného v Poznámkovém bloku.`, WHOLE_FILE );
		}
		if ( !text.endsWith( '}' ) ) {
			return fail( KEY_PROBLEMS.TRUNCATED, `${ KEY_SECRET } je useknutý: začíná „{“, ale nekončí „}“ – ${ sizeText( text, decoded ) }.`, WHOLE_FILE );
		}
		return fail( KEY_PROBLEMS.INVALID_JSON, `${ KEY_SECRET } začíná „{“ a končí „}“, ale není platný JSON${ errorPlace( error, text ) } – ${ sizeText( text, decoded ) }. Soubor byl upravený, nebo se při kopírování něco ztratilo či přidalo (např. vložený dvakrát).`, WHOLE_FILE );
	}
	if ( isObject( parsed.installed ) || isObject( parsed.web ) ) {
		return fail( KEY_PROBLEMS.OAUTH_CLIENT, `${ KEY_SECRET } je soubor klienta OAuth (client_secret_….json z Google Cloud → API a služby → Přihlašovací údaje → ID klienta OAuth), ne klíč servisního účtu. Funkce se přihlašuje jako servisní účet, bez prohlížeče.`, NEW_KEY );
	}
	if ( parsed.type === undefined ) {
		return fail( KEY_PROBLEMS.NO_TYPE, `${ KEY_SECRET } je objekt JSON bez údaje "type": "service_account" – není to soubor klíče servisního účtu, nebo z něj část chybí (${ sizeText( text, decoded ) }).`, WHOLE_FILE );
	}
	if ( parsed.type !== SERVICE_ACCOUNT_TYPE ) {

		/** @type {String} */
		const type = typeof parsed.type === 'string' && TYPE_NAME_PATTERN.test( parsed.type ) ? parsed.type : '';

		return fail( KEY_PROBLEMS.WRONG_TYPE, `${ KEY_SECRET } má ${ type ? `"type": "${ type }"` : 'neznámý "type"' } – ${ OTHER_TYPES[ type ] ?? 'jiný druh přihlašovacích údajů Google' }, ne klíč servisního účtu ("type": "service_account").`, NEW_KEY );
	}
	if ( !EMAIL_PATTERN.test( stringOf( parsed.client_email ) ) ) {
		return fail( KEY_PROBLEMS.NO_EMAIL, `${ KEY_SECRET } nemá platný client_email (e-mail servisního účtu) – soubor je upravený nebo neúplný.`, WHOLE_FILE );
	}

	/** @type {String} */
	const privateKey = stringOf( parsed.private_key );

	if ( !PEM_PATTERN.test( privateKey ) ) {
		if ( PKCS1_PATTERN.test( privateKey ) ) {
			return fail( KEY_PROBLEMS.PKCS1, `private_key v ${ KEY_SECRET } je ve formátu PKCS #1 (BEGIN RSA PRIVATE KEY) – funkce potřebuje PKCS #8 (BEGIN PRIVATE KEY), jak ho dává Google. Soubor byl převedený jiným nástrojem.`, NEW_KEY );
		}
		return fail( KEY_PROBLEMS.NO_PRIVATE_KEY, privateKey === ''
			? `${ KEY_SECRET } nemá private_key (soukromý klíč) – soubor je upravený nebo neúplný.`
			: `private_key v ${ KEY_SECRET } není soukromý klíč PEM (chybí řádky BEGIN PRIVATE KEY a END PRIVATE KEY) – soubor je upravený nebo neúplný.`, WHOLE_FILE );
	}
	if ( parsed.token_uri !== undefined && parsed.token_uri !== TOKEN_URL ) { // podepsaný JWT jinam neposílat
		return fail( KEY_PROBLEMS.TOKEN_URI, `${ KEY_SECRET } má token_uri jinou než ${ TOKEN_URL } – funkce podepsaný požadavek jinam nepošle. Soubor byl upravený, nebo nepochází z Google Cloud.`, NEW_KEY );
	}
	return {
		present: true,
		key: { email: parsed.client_email, privateKey, keyId: stringOf( parsed.private_key_id ), projectId: stringOf( parsed.project_id ) },
		problem: null,
		message: null,
	};
};

/**
* Soukromý klíč RSA pro RS256 z PEM PKCS #8 (private_key). Chyba = ServiceAccountKeyError (UNREADABLE_KEY).
*
* @returns {Promise<CryptoKey>}
*/
export const importServiceAccountPrivateKey = async function ( /** @type {String} */ pem )
{
	try {

		/** @type {String} */
		const base64 = pem.replaceAll( pemBoundary( 'BEGIN' ), '' ).replaceAll( pemBoundary( 'END' ), '' ).replace( /\\n|\s+/g, '' );

		return await crypto.subtle.importKey( 'pkcs8', Uint8Array.from( atob( base64 ), ( character ) => character.charCodeAt( 0 ) ), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [ 'sign' ] );
	} catch ( error ) {

		/** @type {String} název chyby WebCrypto (DataError…) – zpráva ani klíč do popisu nejdou */
		const reason = /^[A-Za-z]{1,40}$/.test( String( error?.name ?? '' ) ) ? error.name : 'chyba';

		throw new ServiceAccountKeyError( KEY_PROBLEMS.UNREADABLE_KEY, `Soukromý klíč (private_key) v ${ KEY_SECRET } má správný tvar, ale nejde načíst (${ reason }) – jeho obsah je poškozený. ${ WHOLE_FILE }` );
	}
};

/**
* Kontrola pro přehled proměnných (functions/_lib/dashboard.js): rozbor a k tomu načtení soukromého klíče.
* Soukromý klíč ve výsledku není.
*
* @returns {Promise<Object|null>} null = hodnota chybí; { valid: true, serviceAccount, projectId } | { valid: false, problem, message }
*/
export const checkServiceAccountKey = async function ( /** @type {*} */ value )
{

	/** @type {Object} */
	const result = inspectServiceAccountKey( value );

	if ( !result.present ) {
		return null;
	}
	if ( result.key === null ) {
		return { valid: false, problem: result.problem, message: result.message };
	}
	try {
		await importServiceAccountPrivateKey( result.key.privateKey );
	} catch ( error ) {
		return { valid: false, problem: error?.problem ?? KEY_PROBLEMS.UNREADABLE_KEY, message: String( error?.message ?? error ) };
	}
	return { valid: true, serviceAccount: result.key.email, projectId: result.key.projectId || null };
};
