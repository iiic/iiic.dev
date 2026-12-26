/**
* [2026-12-24] Napodobenina skladové služby Shipmall pro testy (.site-checks/fulfilment.test.mjs) – v paměti, bez internetu.
* Odpovídá tvarem zpráv podle https://elogist.shipmall.cz/api/soap?wsdl (verze 1.27). Kódy a názvy stavů si vymýšlí: popis
* je neuvádí a kód na nich nesmí záviset.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { SHIPMALL_NAMESPACE, dateTimeOf, element, parseXml } from '../functions/_lib/shop-shipmall.js';

/** @type {Number} vymyšlený kód úspěchu */
export const SUCCESS = 1000;

const child = ( node, name ) => node?.children.find( ( item ) => item.name === name ) ?? null;
const value = ( node, name ) => child( node, name )?.text ?? null;

/**
* @param {Object} options now() → čas v sekundách, login, password
* @returns {Object} { fetch, calls: [ { operation, body, xml } ], responses, orders, stock, branches, carriers, payments, products, failures }
*/
export const createShipmall = function ( { now = () => Math.floor( Date.now() / 1000 ), login = 'obchod', password = 'tajné:heslo' } = {} )
{
	const service = {
		calls: [],
		responses: [],
		orders: new Map(), // číslo → { number, status, changed, tracking: [], web, processed, problem, cod, currency, request }
		stock: new Map(), // kód → { stored, allocated, expected, changed }
		branches: [], // { carrier, service, id, name, street, city, country, url }
		carriers: [ { id: 'PPLCZ', name: 'PPL CZ', services: [ [ 'Business', false ] ] }, { id: 'ZASILKOVNA', name: 'Zásilkovna', services: [ [ 'Na adresu', false ], [ 'Osobní odběr', true ] ] } ],
		projects: [ { id: 'web', name: 'Web & e-shop' } ],
		payments: [], // { project, number, date, amount, currency }
		products: new Map(),
		failures: [], // co má místo odpovědi přijít na další volání: ( operation ) → Response | throw; undefined = normální odpověď
		reject: null, // ( zásilka ) → důvod odmítnutí
	};

	const respond = ( operation, content, { code = SUCCESS, description = 'OK', paging = [] } = {} ) => {
		const xml = '<?xml version=\'1.0\' encoding=\'UTF-8\'?>\n<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>'
			+ element( `ns2:${ operation }Response`, [ element( 'ns2:result', [ element( 'ns2:code', code ), element( 'ns2:description', description ), ...paging ] ), ...content ], { 'xmlns:ns2': SHIPMALL_NAMESPACE } )
			+ '</S:Body></S:Envelope>';
		service.responses.push( { operation, xml } );
		return new Response( xml, { headers: { 'Content-Type': 'text/xml;charset=utf-8' } } );
	};

	const fault = ( code, reason ) => new Response( `<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body><S:Fault><faultcode>S:${ code }</faultcode><faultstring>${ reason }</faultstring></S:Fault></S:Body></S:Envelope>`, { status: 500, headers: { 'Content-Type': 'text/xml' } } );

	const statusXml = ( order ) => element( 'ns2:deliveryOrderStatus', [
		element( 'ns2:projectId', order.project ),
		element( 'ns2:orderId', order.number ),
		element( 'ns2:changed', dateTimeOf( order.changed ).replace( 'Z', '+00:00' ) ),
		element( 'ns2:status', order.status ),
		element( 'ns2:carrierId', order.carrier ),
		element( 'ns2:carrierWeb', order.web || null ),
		...order.tracking.map( ( number ) => element( 'ns2:trackingNo', number ) ),
		element( 'ns2:sysOrderId', order.id ),
		element( 'ns2:problem', order.problem || null ),
		...order.processed ? [ element( 'ns2:packageSet', [ element( 'ns2:dateProcessed', dateTimeOf( order.changed ).slice( 0, 10 ) ), element( 'ns2:paidByCard', 'false' ), element( 'ns2:package', [ element( 'ns2:sysPackageId', order.id + 1 ), ...order.tracking.slice( 0, 1 ).map( ( number ) => element( 'ns2:trackingNo', number ) ) ] ) ] ) ] : [],
	] );

	const page = ( body, items ) => {
		const size = Number( value( body, 'pageSize' ) );
		const number = Number( value( body, 'page' ) );
		return { items: items.slice( ( number - 1 ) * size, number * size ), paging: [ element( 'ns2:totalItems', items.length ), element( 'ns2:totalPages', Math.max( 1, Math.ceil( items.length / size ) ) ), element( 'ns2:pageSize', size ), element( 'ns2:page', number ) ] };
	};

	const stockXml = ( entries ) => element( 'ns2:stockInventory', entries.map( ( [ code, item ] ) => element( 'ns2:product', [ element( 'ns2:stored', item.stored ), element( 'ns2:expected', item.expected ?? 0 ), element( 'ns2:allocated', item.allocated ?? 0 ), element( 'ns2:available', item.stored - ( item.allocated ?? 0 ) ), element( 'ns2:aside', 0 ), element( 'ns2:demanded', 0 ) ], { productId: code } ) ) );

	const operations = {
		ProjectListGet: () => respond( 'ProjectListGet', service.projects.map( ( item ) => element( 'ns2:project', [ element( 'ns2:projectId', item.id ), element( 'ns2:name', item.name ) ] ) ) ),
		CarrierListGet: () => respond( 'CarrierListGet', service.carriers.map( ( item ) => element( 'ns2:carrier', [ element( 'ns2:carrierId', item.id ), element( 'ns2:name', item.name ), ...item.services.map( ( [ name, branches ] ) => element( 'ns2:service', [ element( 'ns2:name', name ), element( 'ns2:hasBranches', String( branches ) ) ] ) ) ] ) ) ),
		BranchListGet: ( body ) => {
			const { items, paging } = page( body, service.branches.filter( ( item ) => item.carrier === value( body, 'carrierId' ) && ( value( body, 'service' ) ?? item.service ) === item.service ) );
			return respond( 'BranchListGet', items.map( ( item ) => element( 'ns2:branch', [ element( 'ns2:branchId', item.id ), element( 'ns2:name', item.name ), element( 'ns2:street', item.street ), element( 'ns2:city', item.city ), element( 'ns2:country', item.country ), element( 'ns2:url', item.url ?? null ) ] ) ), { paging } );
		},
		DeliveryOrder: ( body ) => {
			const shipping = child( body, 'shipping' );
			const recipient = child( body, 'recipient' );
			const address = child( recipient, 'address' );
			const request = {
				number: value( body, 'orderId' ),
				project: value( body, 'projectId' ),
				date: value( body, 'orderDateTime' ),
				name: value( recipient, 'name' ),
				street: value( address, 'street' ),
				city: value( address, 'city' ),
				postcode: value( address, 'postcode' ),
				country: value( address, 'country' ),
				phone: value( recipient, 'phone' ),
				email: value( recipient, 'email' ),
				carrier: value( shipping, 'carrierId' ),
				service: value( shipping, 'service' ),
				branch: value( shipping, 'branchId' ),
				cod: value( shipping, 'cod' ),
				currency: child( shipping, 'cod' )?.attributes.currency ?? null,
				items: child( body, 'orderItems' ).children.map( ( item ) => [ value( item, 'productId' ), Number( value( item, 'quantity' ) ) ] ),
			};
			const reason = service.reject?.( request ) ?? ( service.orders.has( request.number ) ? `Objednávka ${ request.number } už existuje` : '' );
			if ( reason ) {
				return respond( 'DeliveryOrder', [], { code: 4000, description: reason } );
			}
			const order = { number: request.number, project: request.project, carrier: request.carrier, id: 70000 + service.orders.size, status: 'NOVA', changed: now(), tracking: [], web: '', processed: false, problem: '', request };
			service.orders.set( request.number, order );
			for ( const [ code, quantity ] of request.items ) {
				const item = service.stock.get( code );
				if ( item ) {
					Object.assign( item, { allocated: ( item.allocated ?? 0 ) + quantity, changed: now() } );
				}
			}
			return respond( 'DeliveryOrder', [ statusXml( order ) ] );
		},
		DeliveryOrderStatusGet: ( body ) => {
			const order = service.orders.get( value( body, 'orderId' ) );
			return order ? respond( 'DeliveryOrderStatusGet', [ statusXml( order ) ] ) : respond( 'DeliveryOrderStatusGet', [], { code: 4040, description: 'Objednávka neexistuje' } );
		},
		DeliveryOrderStatusGetNews: ( body ) => {
			const time = ( name ) => Date.parse( value( body, name ) ) / 1000;
			const { items, paging } = page( body, [ ...service.orders.values() ].filter( ( order ) => order.changed >= time( 'afterDateTime' ) && order.changed <= time( 'beforeDateTime' ) ) );
			return respond( 'DeliveryOrderStatusGetNews', items.map( statusXml ), { paging } );
		},
		DeliveryOrderStatusSet: ( body ) => {
			const order = service.orders.get( value( body, 'orderId' ) );
			if ( !order || order.processed || value( body, 'status' ) !== 'STORNO' ) {
				return respond( 'DeliveryOrderStatusSet', [], { code: 4001, description: 'Stav už změnit nejde' } );
			}
			Object.assign( order, { status: 'STORNO', changed: now() } );
			return respond( 'DeliveryOrderStatusSet', [ statusXml( order ) ] );
		},
		StockInventoryGet: ( body ) => {
			const { items, paging } = page( body, [ ...service.stock ] );
			return respond( 'StockInventoryGet', [ stockXml( items ) ], { paging } );
		},
		StockInventoryGetNews: ( body ) => {
			const { items, paging } = page( body, [ ...service.stock ].filter( ( [ , item ] ) => ( item.changed ?? 0 ) >= Date.parse( value( body, 'afterDateTime' ) ) / 1000 ) );
			return respond( 'StockInventoryGetNews', items.length ? [ stockXml( items ) ] : [], { paging } );
		},
		ReceivedPaymentsGet: ( body ) => respond( 'ReceivedPaymentsGet', service.payments.filter( ( item ) => item.date >= value( body, 'afterDate' ) ).map( ( item ) => element( 'ns2:payment', [ element( 'ns2:projectId', item.project ), element( 'ns2:orderId', item.number ), element( 'ns2:date', item.date ), element( 'ns2:amount', item.amount ), element( 'ns2:currency', item.currency ) ] ) ) ),
		ProductUpdate: ( body ) => {
			if ( value( body, 'name' ).length > 60 ) {
				return respond( 'ProductUpdate', [], { code: 4002, description: 'Název je příliš dlouhý' } );
			}
			service.products.set( value( body, 'productId' ), { name: value( body, 'name' ), barcode: value( body, 'barcode' ), unit: value( body, 'quantityUnit' ) } );
			return respond( 'ProductUpdate', [] );
		},
	};

	service.fault = fault;
	service.fetch = async ( url, init ) => {
		const operation = init.headers.SOAPAction.replaceAll( '"', '' ).split( '/' ).pop();
		service.calls.push( { operation, url: String( url ), xml: init.body } );
		const failure = service.failures.shift()?.( operation, init );
		if ( failure ) {
			return failure;
		}
		if ( init.headers.Authorization !== 'Basic ' + Buffer.from( `${ login }:${ password }`, 'utf8' ).toString( 'base64' ) ) {
			return new Response( 'Unauthorized', { status: 401 } );
		}
		return operations[ operation ]( child( parseXml( init.body ), 'Body' ).children[ 0 ] );
	};
	service.count = ( operation ) => service.calls.filter( ( call ) => call.operation === operation ).length;
	return service;
};
