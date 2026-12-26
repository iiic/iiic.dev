/**
* [2026-12-24] Rozhraní skladové služby Shipmall (eLogist) pro expedici e-shopu (functions/_lib/shop-fulfilment-run.js).
* Je to jediné místo, které ví, jak Shipmall mluví: požadavky a odpovědi SOAP 1.1 podle veřejného popisu
* https://elogist.shipmall.cz/api/soap?wsdl (verze 1.27, přečteno 23. 12. 2026). Další skladová služba = další soubor se
* stejnými operacemi a zápis do SERVICES (shop-fulfilment-run.js).
*
* Přihlášení (HTTP Basic) je jen v tajných proměnných projektu Cloudflare Pages SHIPMALL_LOGIN a SHIPMALL_PASSWORD.
* Ve WordPressu je ID projektu a případně jiná adresa rozhraní (testovací prostředí Shipmallu).
*
* Co popis rozhraní neříká a jak se s tím počítá:
* - Hodnotu kódu úspěchu. Objednávka je přijatá, když odpověď obsahuje deliveryOrderStatus (potvrzení s číslem a stavem).
*   U zboží, kde potvrzení není, platí kód úspěchu z ProjectListGet (successCode).
* - Názvy stavů. Ukládají se tak, jak přijdou, a jejich význam se nastavuje ve WordPressu. Odeslání se pozná i bez nich –
*   balík má datum zpracování (packageSet.dateProcessed).
*
* Chyby mají druh (ERROR_KINDS): dočasné se zkusí znovu, odmítnuté čekají na člověka. uncertain = požadavek mohl službu
* změnit, i když odpověď nepřišla; objednávka se pak znovu neposílá, dokud se služba nezeptá, jestli ji už nemá.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/fulfilment.test.mjs. Popis: functions/README.md, „Expedice
* objednávek“.
*/

import { shortText } from './dashboard.js';

/** @type {String} rozhraní ostrého provozu */
export const SHIPMALL_API = 'https://elogist.shipmall.cz/api/soap';

/** @type {String} jmenný prostor zpráv a základ hlavičky SOAPAction */
export const SHIPMALL_NAMESPACE = 'http://www.comgate.cz/protocols/eLogist/v1.27';

/** @type {RegExp} adresy, na které smí jít přihlašovací údaje (\VARS\ESHOP_SALE::SHIPMALL_ENDPOINT_PATTERN) */
export const SHIPMALL_ENDPOINT_PATTERN = /^https:\/\/(?:[a-z0-9-]+\.)*(?:shipmall\.(?:cz|eu)|comgate\.cz)\/[A-Za-z0-9/._~-]*$/;

/** @type {String[]} tajné proměnné (\VARS\ESHOP_SALE::SHIPMALL_VARIABLES) */
export const SHIPMALL_VARIABLES = Object.freeze( [ 'SHIPMALL_LOGIN', 'SHIPMALL_PASSWORD' ] );

/** @type {Object<String, String>} druhy chyb */
export const ERROR_KINDS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured', // chybí tajná proměnná nebo ID projektu – služba se vůbec nevolala
	CREDENTIALS: 'credentials', // služba přihlášení odmítla
	TEMPORARY: 'temporary', // síť, přetížení, chyba serveru
	REJECTED: 'rejected', // služba požadavku rozuměla a odmítla ho
} );

/** @type {Number} ms */
const TIMEOUT_MS = 20000;

/** @type {Number} znaků odpovědi – ochrana proti zahlcení, stránka zásob nebo výdejních míst má stovky kB */
const MAX_RESPONSE_LENGTH = 4000000;

/** @type {String} */
const ENVELOPE_NAMESPACE = 'http://schemas.xmlsoap.org/soap/envelope/';

/** Chyba skladové služby */
export class ServiceError extends Error
{

	constructor ( /** @type {String} */ kind, /** @type {String} */ message, /** @type {Object} */ { uncertain = false, code = null } = {} )
	{
		super( message );
		this.name = 'ServiceError';
		this.kind = kind;
		this.uncertain = uncertain;
		this.code = code;
	}
}

// -----------------------------------------------------------------------------------------------------------------------------
// XML

/** @type {Object<String, String>} */
const ESCAPES = Object.freeze( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&apos;' } );

/** @type {Object<String, String>} */
const ENTITIES = Object.freeze( { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' } );

/** @returns {String} text do XML; znaky, které XML 1.0 nedovoluje, vynechá */
export const escapeXml = ( /** @type {*} */ value ) => String( value ).toWellFormed().replace( /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '' ).replace( /[&<>"']/g, ( character ) => ESCAPES[ character ] );

/**
* Prvek XML. Obsah: pole = potomci (už hotové XML), jinak text. null a undefined = prvek vůbec nebude (nepovinné údaje).
*
* @returns {String}
*/
export const element = function ( /** @type {String} */ name, /** @type {*} */ content, /** @type {Object<String, String>} */ attributes = {} )
{
	if ( content === null || content === undefined ) {
		return '';
	}

	/** @type {String} */
	const start = name + Object.entries( attributes ).map( ( [ attribute, value ] ) => ` ${ attribute }="${ escapeXml( value ) }"` ).join( '' );

	return `<${ start }>${ Array.isArray( content ) ? content.join( '' ) : escapeXml( content ) }</${ name }>`;
};

/** @returns {String} */
const decode = ( /** @type {String} */ text ) => text.includes( '&' ) ? text.replace( /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, ( match, hex, decimal, name ) => {

	/** @type {Number} */
	const code = hex ? parseInt( hex, 16 ) : Number( decimal );

	return name ? ENTITIES[ name ] ?? match : code > 0 && code <= 0x10FFFF ? String.fromCodePoint( code ) : '';
} ) : text;

/** @type {RegExp} jeden kousek XML: komentář, CDATA, instrukce, značka, text */
const TOKEN_PATTERN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/gy;

/**
* Malý čtenář XML pro odpovědi SOAP – Workers nemají DOMParser. Jmenné prostory neřeší: jméno prvku je bez předpony.
* Neplatné XML a DOCTYPE (entity z cizích zdrojů) odmítne.
*
* @returns {Object} { name, attributes, children, text }
*/
export const parseXml = function ( /** @type {String} */ source )
{

	/** @type {Object} */
	const root = { name: '', attributes: {}, children: [], text: '' };

	/** @type {Object[]} otevřené prvky, poslední je nejhlubší */
	const stack = [ root ];

	/** @type {String} */
	const text = source.replace( /^\uFEFF/, '' );

	TOKEN_PATTERN.lastIndex = 0;
	while ( TOKEN_PATTERN.lastIndex < text.length ) {

		/** @type {RegExpExecArray|null} */
		const token = TOKEN_PATTERN.exec( text );

		if ( !token ) {
			throw new SyntaxError( 'Odpověď není platné XML.' );
		}

		/** @type {Object} */
		const parent = stack[ stack.length - 1 ];

		const [ , cdata, closing, qualified, attributes, selfClosing, characters ] = token;

		if ( cdata !== undefined ) {
			parent.text += cdata;
		} else if ( characters !== undefined ) {
			parent.text += decode( characters );
		} else if ( qualified !== undefined ) {

			/** @type {String} */
			const name = qualified.slice( qualified.indexOf( ':' ) + 1 );

			if ( closing ) {
				if ( stack.length < 2 || parent.name !== name ) {
					throw new SyntaxError( 'Odpověď není platné XML.' );
				}
				stack.pop();
				continue;
			}

			/** @type {Object} */
			const node = { name, attributes: {}, children: [], text: '' };

			for ( const [ , attribute, double, single ] of attributes.matchAll( /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g ) ) {
				node.attributes[ attribute.slice( attribute.indexOf( ':' ) + 1 ) ] = decode( double ?? single );
			}
			parent.children.push( node );
			if ( !selfClosing ) {
				stack.push( node );
			}
		}
	}
	if ( stack.length !== 1 || root.children.length !== 1 ) {
		throw new SyntaxError( 'Odpověď není platné XML.' );
	}
	return root.children[ 0 ];
};

/** @returns {Object|null} první potomek toho jména */
const child = ( /** @type {Object|null} */ node, /** @type {String} */ name ) => node?.children.find( ( item ) => item.name === name ) ?? null;

/** @returns {Object[]} */
const childrenOf = ( /** @type {Object|null} */ node, /** @type {String} */ name ) => node?.children.filter( ( item ) => item.name === name ) ?? [];

/** @returns {String} text potomka bez okrajových mezer, '' = chybí */
const valueOf = ( /** @type {Object|null} */ node, /** @type {String} */ name ) => ( child( node, name )?.text ?? '' ).trim();

/** @returns {Number} celé číslo, jinak 0 */
const countOf = ( /** @type {Object|null} */ node, /** @type {String} */ name ) => Math.max( 0, Math.trunc( Number( valueOf( node, name ) ) ) || 0 );

/** @returns {Number} čas v sekundách, 0 = chybí nebo je neplatný */
const timeOf = ( /** @type {String} */ value ) => Math.floor( Date.parse( value ) / 1000 ) || 0;

/** @returns {String} čas pro xs:dateTime v UTC */
export const dateTimeOf = ( /** @type {Number} */ time ) => new Date( time * 1000 ).toISOString().replace( /\.\d+Z$/, 'Z' );

/** @returns {String} částka pro xs:decimal ze setin */
const decimalOf = ( /** @type {Number} */ amount ) => ( amount / 100 ).toFixed( 2 );

// -----------------------------------------------------------------------------------------------------------------------------
// Volání

/** @returns {String[]} tajné proměnné, které chybí */
export const missingVariables = ( /** @type {Object} */ env ) => SHIPMALL_VARIABLES.filter( ( name ) => typeof env?.[ name ] !== 'string' || env[ name ].trim() === '' );

/** @returns {String} přihlášení HTTP Basic (UTF-8) */
const authorization = function ( /** @type {Object} */ env )
{

	/** @type {Uint8Array} */
	const bytes = new TextEncoder().encode( SHIPMALL_VARIABLES.map( ( name ) => env[ name ].trim() ).join( ':' ) );

	return 'Basic ' + btoa( String.fromCharCode( ...bytes ) );
};

/** @returns {String} požadavek jako obálka SOAP */
export const envelope = ( /** @type {String} */ operation, /** @type {String[]} */ content ) => '<?xml version="1.0" encoding="UTF-8"?>' + element( 'soap:Envelope', [ element( 'soap:Body', [ element( operation, content, { xmlns: SHIPMALL_NAMESPACE } ) ] ) ], { 'xmlns:soap': ENVELOPE_NAMESPACE } );

/**
* Zavolá operaci.
*
* @param {Object} service { env, settings: { endpoint }, fetch }
* @param {Boolean} changes operace něco zakládá nebo mění – ztracená odpověď je pak nejistý výsledek
* @returns {Promise<Object>} { body (prvek <Operace>Response), code, description, pages }
*/
const call = async function ( /** @type {Object} */ service, /** @type {String} */ operation, /** @type {String[]} */ content = [], /** @type {Boolean} */ changes = false )
{

	/** @type {String[]} */
	const missing = missingVariables( service.env );

	if ( missing.length ) {
		throw new ServiceError( ERROR_KINDS.NOT_CONFIGURED, `V Cloudflare chybí tajná proměnná ${ missing.join( ' a ' ) } s přihlášením do Shipmallu.` );
	}

	/** @type {String} */
	const endpoint = service.settings.endpoint || SHIPMALL_API;

	if ( !SHIPMALL_ENDPOINT_PATTERN.test( endpoint ) ) {
		throw new ServiceError( ERROR_KINDS.NOT_CONFIGURED, 'Adresa rozhraní nepatří Shipmallu.' );
	}

	/** @type {Response} */
	let response;

	/** @type {String} */
	let text;

	try {
		response = await ( service.fetch ?? fetch )( endpoint, {
			method: 'POST',
			headers: { Authorization: authorization( service.env ), 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${ SHIPMALL_NAMESPACE }/${ operation }"`, Accept: 'text/xml' },
			body: envelope( operation, content ),
			redirect: 'manual', // přihlášení nesmí odejít na jinou adresu
			signal: AbortSignal.timeout( TIMEOUT_MS ),
		} );
		text = await response.text();
	} catch ( error ) {
		throw new ServiceError( ERROR_KINDS.TEMPORARY, `Shipmall neodpověděl (${ shortText( error?.message ?? error ) }).`, { uncertain: changes } );
	}
	if ( response.status === 401 || response.status === 403 ) {
		throw new ServiceError( ERROR_KINDS.CREDENTIALS, `Shipmall odmítl přihlášení (odpověď ${ response.status }). Zkontrolujte tajné proměnné ${ SHIPMALL_VARIABLES.join( ' a ' ) } v Cloudflare.` );
	}
	if ( text.length > MAX_RESPONSE_LENGTH ) {
		throw new ServiceError( ERROR_KINDS.TEMPORARY, 'Odpověď Shipmallu je příliš velká.', { uncertain: changes } );
	}

	/** @type {Object|null} */
	let body = null;

	try {
		body = child( parseXml( text ), 'Body' )?.children[ 0 ] ?? null;
	} catch {
		// stránka s chybou místo XML – rozhodne stav odpovědi
	}

	if ( body?.name === 'Fault' ) {

		/** @type {String} */
		const reason = shortText( valueOf( body, 'faultstring' ) || 'bez popisu' );

		if ( /client/i.test( valueOf( body, 'faultcode' ) ) ) {
			throw new ServiceError( ERROR_KINDS.REJECTED, `Shipmall požadavek odmítl: ${ reason }` );
		}
		throw new ServiceError( ERROR_KINDS.TEMPORARY, `Shipmall ohlásil chybu: ${ reason }`, { uncertain: changes } );
	}
	if ( !response.ok || body?.name !== operation + 'Response' ) {
		throw new ServiceError( ERROR_KINDS.TEMPORARY, `Shipmall neodpověděl podle popisu rozhraní (odpověď ${ response.status }).`, { uncertain: changes && response.status !== 429 } );
	}

	/** @type {Object|null} */
	const result = child( body, 'result' );

	return { body, code: Number( valueOf( result, 'code' ) ), description: valueOf( result, 'description' ), pages: countOf( result, 'totalPages' ) };
};

/** @returns {String} ID projektu z nastavení – bez něj jdou načíst jen projekty, dopravci a sklad */
const projectOf = function ( /** @type {Object} */ service )
{
	if ( service.settings.project === '' ) {
		throw new ServiceError( ERROR_KINDS.NOT_CONFIGURED, 'V Nastavení prodeje chybí ID projektu Shipmallu.' );
	}
	return service.settings.project;
};

/** @returns {ServiceError} odmítnutí s důvodem, který služba napsala */
const rejected = ( /** @type {Object} */ answer ) => new ServiceError( ERROR_KINDS.REJECTED, `Shipmall: ${ shortText( answer.description || 'bez popisu' ) } (kód ${ answer.code })`, { code: answer.code } );

/** @returns {String[]} stránkování požadavku */
const pagination = ( /** @type {Number} */ page, /** @type {Number} */ size ) => [ element( 'pageSize', size ), element( 'page', page ) ];

/** @returns {Boolean} je za touhle stránkou další? Bez počtu stránek v odpovědi rozhodne plná stránka. */
const hasMore = ( /** @type {Object} */ answer, /** @type {Number} */ page, /** @type {Number} */ size, /** @type {Number} */ count ) => answer.pages > 0 ? page < answer.pages : count >= size;

// -----------------------------------------------------------------------------------------------------------------------------
// Převody

/** @returns {String} telefon v mezinárodním tvaru, když jde poznat */
export const phoneOf = function ( /** @type {String} */ value, /** @type {String} */ country )
{

	/** @type {String} */
	const digits = value.replace( /\D+/g, '' );

	if ( digits === '' ) {
		return '';
	}
	if ( value.trim().startsWith( '+' ) ) {
		return '+' + digits;
	}
	if ( digits.startsWith( '00' ) ) {
		return '+' + digits.slice( 2 );
	}
	if ( country === 'CZ' && digits.length === 9 ) {
		return '+420' + digits;
	}
	if ( country === 'SK' && digits.length === 10 && digits.startsWith( '0' ) ) {
		return '+421' + digits.slice( 1 );
	}
	return digits;
};

/**
* Sledování zásilky: odkaz, když v něm je číslo zásilky (carrierWeb může být i jen úvodní stránka dopravce), jinak čísla.
*
* @returns {String}
*/
const trackingOf = function ( /** @type {String} */ web, /** @type {String[]} */ numbers )
{
	return URL.canParse( web ) && new URL( web ).protocol === 'https:' && numbers.some( ( number ) => web.includes( number ) || web.includes( encodeURIComponent( number ) ) ) ? web : numbers.join( ', ' );
};

/** @returns {Object} { number, project, id, status, changed, tracking, processed, problem } */
const shipmentOf = function ( /** @type {Object} */ node )
{

	/** @type {Object[]} */
	const sets = childrenOf( node, 'packageSet' );

	/** @type {String[]} čísla zásilek objednávky, případně jednotlivých balíků */
	const numbers = [ ...new Set( [ ...childrenOf( node, 'trackingNo' ).map( ( item ) => item.text.trim() ), ...sets.flatMap( ( set ) => childrenOf( set, 'package' ).map( ( item ) => valueOf( item, 'trackingNo' ) ) ) ].filter( Boolean ) ) ];

	return {
		number: valueOf( node, 'orderId' ),
		project: valueOf( node, 'projectId' ),
		id: valueOf( node, 'sysOrderId' ),
		status: valueOf( node, 'status' ),
		changed: timeOf( valueOf( node, 'changed' ) ),
		tracking: trackingOf( valueOf( node, 'carrierWeb' ), numbers ),
		processed: sets.some( ( set ) => valueOf( set, 'dateProcessed' ) !== '' ),
		problem: valueOf( node, 'problem' ),
	};
};

// -----------------------------------------------------------------------------------------------------------------------------
// Operace – stejné musí mít každá skladová služba. První parametr service = { env, settings, fetch }.

/** @returns {Promise<Object>} { projects: [ { id, name } ], successCode } */
const projects = async function ( /** @type {Object} */ service )
{

	/** @type {Object} */
	const answer = await call( service, 'ProjectListGet' );

	/** @type {Object[]} */
	const list = childrenOf( answer.body, 'project' ).map( ( item ) => ( { id: valueOf( item, 'projectId' ), name: valueOf( item, 'name' ) } ) );

	if ( !list.length ) {
		throw rejected( answer );
	}
	return { projects: list, successCode: answer.code };
};

/** @returns {Promise<Object[]>} [ { id, name, services: [ { name, branches } ] } ] */
const carriers = async function ( /** @type {Object} */ service )
{

	/** @type {Object} */
	const answer = await call( service, 'CarrierListGet' );

	return childrenOf( answer.body, 'carrier' ).map( ( item ) => ( {
		id: valueOf( item, 'carrierId' ),
		name: valueOf( item, 'name' ),
		services: childrenOf( item, 'service' ).map( ( option ) => ( { name: valueOf( option, 'name' ), branches: /^(?:true|1)$/.test( valueOf( option, 'hasBranches' ) ) } ) ),
	} ) );
};

/** @returns {Promise<Object>} { items: [ { id, name, street, city, country, url } ], more } */
const branches = async function ( /** @type {Object} */ service, /** @type {Object} */ { carrier, option, page, size } )
{

	/** @type {Object} */
	const answer = await call( service, 'BranchListGet', [ element( 'carrierId', carrier ), element( 'service', option || null ), ...pagination( page, size ) ] );

	/** @type {Object[]} */
	const nodes = childrenOf( answer.body, 'branch' );

	return {
		items: nodes.map( ( item ) => ( { id: valueOf( item, 'branchId' ), name: valueOf( item, 'name' ), street: valueOf( item, 'street' ), city: valueOf( item, 'city' ), country: valueOf( item, 'country' ), url: valueOf( item, 'url' ) } ) ),
		more: hasMore( answer, page, size, nodes.length ),
	};
};

/**
* Předá objednávku skladu.
*
* @param {Object} shipment { number, createdAt, name, street, city, postcode, country, phone, email, carrier, option,
*                            branch, cod: { amount, currency }|null, items: [ { code, quantity } ] }
* @returns {Promise<Object>} jako shipmentOf()
*/
const send = async function ( /** @type {Object} */ service, /** @type {Object} */ shipment )
{

	/** @type {Object} */
	const answer = await call( service, 'DeliveryOrder', [
		element( 'projectId', projectOf( service ) ),
		element( 'orderId', shipment.number ),
		element( 'orderDateTime', dateTimeOf( shipment.createdAt ) ),
		element( 'recipient', [
			element( 'name', shipment.name ),
			element( 'address', [
				element( 'street', shipment.street ),
				element( 'city', shipment.city ),
				element( 'postcode', shipment.postcode ),
				element( 'country', shipment.country ),
			] ),
			element( 'phone', phoneOf( shipment.phone, shipment.country ) || null ),
			element( 'email', shipment.email || null ),
		] ),
		element( 'shipping', [
			element( 'carrierId', shipment.carrier ),
			element( 'service', shipment.option || null ),
			element( 'branchId', shipment.branch || null ),
			shipment.cod ? element( 'cod', decimalOf( shipment.cod.amount ), { currency: shipment.cod.currency } ) : '',
		] ),
		element( 'orderItems', shipment.items.map( ( item ) => element( 'orderItem', [ element( 'productId', item.code ), element( 'quantity', item.quantity ) ] ) ) ),
	], true );

	/** @type {Object|null} */
	const status = child( answer.body, 'deliveryOrderStatus' );

	if ( !status ) {
		throw rejected( answer );
	}
	return shipmentOf( status );
};

/** @returns {Promise<Object|null>} jako shipmentOf(), null = služba objednávku nezná */
const find = async function ( /** @type {Object} */ service, /** @type {String} */ number )
{
	try {

		/** @type {Object|null} */
		const status = child( ( await call( service, 'DeliveryOrderStatusGet', [ element( 'projectId', projectOf( service ) ), element( 'orderId', number ) ] ) ).body, 'deliveryOrderStatus' );

		return status ? shipmentOf( status ) : null;
	} catch ( error ) {
		if ( error instanceof ServiceError && error.kind === ERROR_KINDS.REJECTED ) {
			return null;
		}
		throw error;
	}
};

/** @returns {Promise<Object>} { items: [ jako shipmentOf() ], more } – objednávky změněné od after do before (s) */
const news = async function ( /** @type {Object} */ service, /** @type {Object} */ { after, before, page, size } )
{

	/** @type {Object} */
	const answer = await call( service, 'DeliveryOrderStatusGetNews', [ element( 'projectId', projectOf( service ) ), element( 'afterDateTime', dateTimeOf( after ) ), element( 'beforeDateTime', dateTimeOf( before ) ), ...pagination( page, size ) ] );

	/** @type {Object[]} */
	const nodes = childrenOf( answer.body, 'deliveryOrderStatus' );

	return { items: nodes.map( shipmentOf ), more: hasMore( answer, page, size, nodes.length ) };
};

/** @returns {Promise<Object>} jako shipmentOf() – zruší objednávku (status = hodnota stavu, kterou sdělí Shipmall) */
const cancel = async function ( /** @type {Object} */ service, /** @type {String} */ number, /** @type {String} */ status )
{

	/** @type {Object} */
	const answer = await call( service, 'DeliveryOrderStatusSet', [ element( 'projectId', projectOf( service ) ), element( 'orderId', number ), element( 'status', status ) ], true );

	/** @type {Object|null} */
	const node = child( answer.body, 'deliveryOrderStatus' );

	if ( !node ) {
		throw rejected( answer );
	}
	return shipmentOf( node );
};

/** @returns {Promise<Object>} { items: [ { code, available, stored, expected } ], more } – after null = celý sklad, jinak změny od té doby */
const stock = async function ( /** @type {Object} */ service, /** @type {Object} */ { after, page, size } )
{

	/** @type {Object} varianty dohromady – web je neprodává samostatně */
	const answer = after === null
		? await call( service, 'StockInventoryGet', [ element( 'subset', 'ALL' ), element( 'disregardVariants', 'true' ), ...pagination( page, size ) ] )
		: await call( service, 'StockInventoryGetNews', [ element( 'afterDateTime', dateTimeOf( after ) ), element( 'disregardVariants', 'true' ), ...pagination( page, size ) ] );

	/** @type {Object[]} */
	const nodes = childrenOf( child( answer.body, 'stockInventory' ), 'product' );

	return {
		items: nodes.map( ( item ) => ( { code: ( item.attributes.productId ?? '' ).trim(), available: countOf( item, 'available' ), stored: countOf( item, 'stored' ), expected: countOf( item, 'expected' ) } ) ),
		more: hasMore( answer, page, size, nodes.length ),
	};
};

/** @returns {Promise<Object[]>} dobírky vybrané od data: [ { number, amount, currency } ] jen z nastaveného projektu */
const payments = async function ( /** @type {Object} */ service, /** @type {Number} */ after )
{

	/** @type {String} */
	const project = projectOf( service );

	return childrenOf( ( await call( service, 'ReceivedPaymentsGet', [ element( 'afterDate', dateTimeOf( after ).slice( 0, 10 ) ) ] ) ).body, 'payment' )
		.filter( ( item ) => valueOf( item, 'projectId' ) === project )
		.map( ( item ) => ( { number: valueOf( item, 'orderId' ), amount: Math.round( Number( valueOf( item, 'amount' ) ) * 100 ), currency: valueOf( item, 'currency' ) } ) );
};

/** Založí nebo upraví zboží ve skladu; successCode = kód úspěchu z projects() */
const updateProduct = async function ( /** @type {Object} */ service, /** @type {Object} */ { code, name, barcode, unit }, /** @type {Number} */ successCode )
{

	/** @type {Object} */
	const answer = await call( service, 'ProductUpdate', [ element( 'productId', code ), element( 'barcode', barcode || null ), element( 'name', name ), element( 'quantityUnit', unit ) ], true );

	if ( answer.code !== successCode ) {
		throw rejected( answer );
	}
};

/** @type {Object} */
export const shipmall = Object.freeze( { name: 'Shipmall', missingVariables, projects, carriers, branches, send, find, news, cancel, stock, payments, updateProduct } );
