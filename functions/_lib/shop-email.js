/**
* [2026-12-23] Odesílání e-mailů e-shopu zákazníkům (functions/_lib/orders.js, orders-admin.js). Služba se vybírá ve
* WordPressu (E-shop → Nastavení prodeje), klíč služby je jen v tajné proměnné projektu Cloudflare Pages:
*
* - cloudflare: Cloudflare Email Sending přes REST API, tajná proměnná EMAIL_SENDING_API_TOKEN (stejná jako oznámení
*               o přijatých souborech, functions/_lib/upload-notify.js). Na tarifu Workers Free posílá jen na adresy ověřené
*               v účtu, pro zákazníky je potřeba Workers Paid (ověřeno 23. 12. 2026 v dokumentaci Email Service → Pricing).
* - resend:     https://resend.com/docs/api-reference/emails/send-email, tajná proměnná SHOP_EMAIL_API_KEY.
* - brevo:      https://developers.brevo.com/reference/sendtransacemail, tajná proměnná SHOP_EMAIL_API_KEY.
* - none:       e-maily se neposílají, zákazník má jen stránku objednávky.
*
* Doména odesílatele musí být u zvolené služby ověřená (záznamy SPF a DKIM v DNS). Neúspěch objednávku nikdy nezruší –
* výsledek se zapíše do historie objednávky.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/orders.test.mjs. Popis: functions/README.md, „Objednávky
* e-shopu“.
*/

import { EMAIL_API, EMAIL_API_HINTS, EMAIL_PATTERN, EMAIL_TOKEN_VARIABLE, errorText } from './upload-notify.js';

/** @type {Object<String, String>} služby (\VARS\ESHOP_SALE::EMAIL_…) */
export const PROVIDERS = Object.freeze( {
	NONE: 'none',
	CLOUDFLARE: 'cloudflare',
	RESEND: 'resend',
	BREVO: 'brevo',
} );

/** @type {String} tajná proměnná s klíčem služby Resend nebo Brevo (\VARS\ESHOP_SALE::EMAIL_KEY_VARIABLE) */
export const EMAIL_KEY_VARIABLE = 'SHOP_EMAIL_API_KEY';

/** @type {String} */
export const RESEND_API = 'https://api.resend.com/emails';

/** @type {String} */
export const BREVO_API = 'https://api.brevo.com/v3/smtp/email';

/** @type {Object<String, String>} kódy chyb (do historie objednávky a stavu ve WordPressu) */
export const EMAIL_ERRORS = Object.freeze( {
	NOT_CONFIGURED: 'not-configured', // vypnuté e-maily, chybí odesílatel nebo ID účtu Cloudflare
	KEY_MISSING: 'key-missing', // chybí tajná proměnná
	INVALID_RECIPIENT: 'invalid-recipient',
	REJECTED: 'rejected', // služba odpověděla chybou
	NETWORK: 'network',
} );

/** @type {Number} ms */
const SEND_TIMEOUT_MS = 10000;

/** @type {Number} znaků předmětu */
const SUBJECT_LENGTH = 200;

/** @returns {String} jméno tajné proměnné, kterou služba potřebuje ('' = žádnou) */
export const keyVariableOf = function ( /** @type {String} */ provider )
{
	switch ( provider ) {
		case PROVIDERS.CLOUDFLARE:
			return EMAIL_TOKEN_VARIABLE;
		case PROVIDERS.RESEND:
		case PROVIDERS.BREVO:
			return EMAIL_KEY_VARIABLE;
		default:
			return '';
	}
};

/** @returns {String} hodnota tajné proměnné, '' = chybí */
const keyOf = function ( /** @type {Object} */ env, /** @type {String} */ provider )
{

	/** @type {*} */
	const value = env?.[ keyVariableOf( provider ) ];

	return typeof value === 'string' ? value.trim() : '';
};

/** @returns {Boolean} je tajná proměnná zvolené služby nastavená? */
export const hasKey = ( /** @type {Object} */ env, /** @type {String} */ provider ) => keyOf( env, provider ) !== '';

/** @returns {String} text bez e-mailových adres – odpověď služby jde do historie objednávky, ta osobní údaje nemá */
export const withoutAddresses = ( /** @type {String} */ text ) => text.replace( /[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '…' );

/** @returns {Error} */
const emailError = function ( /** @type {String} */ code, /** @type {String} */ message )
{

	/** @type {Error} */
	const error = new Error( withoutAddresses( message ) );

	error.code = code;
	return error;
};

/** @returns {Object} { url, init } – požadavek na zvolenou službu */
export const emailRequest = function ( /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {String} */ key )
{

	/** @type {String} jméno odesílatele bez znaků, které by rozbily tvar „Jméno <adresa>“ */
	const senderName = settings.senderName.replace( /[<>"\\\r\n]+/g, ' ' ).trim();

	/** @type {String} */
	const subject = [ ...message.subject.replace( /[\r\n]+/g, ' ' ) ].slice( 0, SUBJECT_LENGTH ).join( '' );

	/** @type {Object} */
	const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };

	switch ( settings.provider ) {
		case PROVIDERS.CLOUDFLARE:
			return {
				url: EMAIL_API.replace( '{account}', settings.account ),
				init: {
					method: 'POST',
					headers: { ...headers, Authorization: `Bearer ${ key }` },
					body: JSON.stringify( {
						to: message.to,
						from: { address: settings.sender, ...senderName ? { name: senderName } : {} },
						...settings.replyTo ? { reply_to: settings.replyTo } : {},
						subject,
						text: message.text,
						html: message.html,
					} ),
				},
			};
		case PROVIDERS.RESEND:
			return {
				url: RESEND_API,
				init: {
					method: 'POST',
					headers: { ...headers, Authorization: `Bearer ${ key }`, ...message.key ? { 'Idempotency-Key': message.key } : {} },
					body: JSON.stringify( {
						from: senderName ? `${ senderName } <${ settings.sender }>` : settings.sender,
						to: [ message.to ],
						...settings.replyTo ? { reply_to: settings.replyTo } : {},
						subject,
						text: message.text,
						html: message.html,
					} ),
				},
			};
		default: // PROVIDERS.BREVO
			return {
				url: BREVO_API,
				init: {
					method: 'POST',
					headers: { ...headers, 'api-key': key },
					body: JSON.stringify( {
						sender: { email: settings.sender, ...senderName ? { name: senderName } : {} },
						to: [ { email: message.to } ],
						...settings.replyTo ? { replyTo: { email: settings.replyTo } } : {},
						subject,
						textContent: message.text,
						htmlContent: message.html,
					} ),
				},
			};
	}
};

/** @returns {String} důvod odmítnutí z odpovědi služby */
const rejectionText = function ( /** @type {String} */ provider, /** @type {Number} */ status, /** @type {*} */ data )
{
	if ( provider === PROVIDERS.CLOUDFLARE ) {

		/** @type {Object} */
		const first = Array.isArray( data?.errors ) ? data.errors[ 0 ] ?? {} : {};

		return EMAIL_API_HINTS[ first.code ] ?? `Cloudflare Email Sending odpověděl ${ status }${ first.message ? ': ' + first.message : '' }.`;
	}

	/** @type {String} */
	const name = provider === PROVIDERS.RESEND ? 'Resend' : 'Brevo';

	return `${ name } odpověděl ${ status }${ typeof data?.message === 'string' && data.message !== '' ? ': ' + data.message : '' }.`;
};

/**
* Pošle jeden e-mail.
*
* @param {Object} settings { provider, sender, senderName, replyTo, account }
* @param {Object} message { to, subject, text, html, key (stejný klíč = služba podruhé neodešle, jen Resend) }
* @param {Object} options { fetch }
* @returns {Promise<Object>} { ok, error: { code, message } | null }
*/
export const sendShopEmail = async function ( /** @type {Object} */ env, /** @type {Object} */ settings, /** @type {Object} */ message, /** @type {Object} */ options = {} )
{
	try {
		if ( !Object.values( PROVIDERS ).includes( settings.provider ) || settings.provider === PROVIDERS.NONE ) {
			throw emailError( EMAIL_ERRORS.NOT_CONFIGURED, 'Posílání e-mailů je vypnuté.' );
		}
		if ( !EMAIL_PATTERN.test( settings.sender ) ) {
			throw emailError( EMAIL_ERRORS.NOT_CONFIGURED, 'Chybí e-mail odesílatele – doplňte ho v Nastavení prodeje a pošlete nastavení na Cloudflare.' );
		}
		if ( settings.provider === PROVIDERS.CLOUDFLARE && !/^[0-9a-f]{32}$/.test( settings.account ) ) {
			throw emailError( EMAIL_ERRORS.NOT_CONFIGURED, 'Chybí ID účtu Cloudflare – vyplňte ho ve WordPressu a pošlete nastavení prodeje znovu.' );
		}
		if ( !EMAIL_PATTERN.test( message.to ) ) {
			throw emailError( EMAIL_ERRORS.INVALID_RECIPIENT, 'Příjemce nemá platnou e-mailovou adresu.' );
		}

		/** @type {String} */
		const key = keyOf( env, settings.provider );

		if ( key === '' ) {
			throw emailError( EMAIL_ERRORS.KEY_MISSING, `Chybí tajná proměnná ${ keyVariableOf( settings.provider ) } v nastavení projektu Cloudflare Pages.` );
		}

		/** @type {Object} */
		const { url, init } = emailRequest( settings, message, key );

		/** @type {Response} */
		let response;

		try {
			response = await ( options.fetch ?? fetch )( url, { ...init, signal: AbortSignal.timeout( SEND_TIMEOUT_MS ) } );
		} catch ( error ) {
			throw emailError( EMAIL_ERRORS.NETWORK, error?.name === 'TimeoutError' ? `Služba neodpověděla do ${ SEND_TIMEOUT_MS / 1000 } s.` : `Službu nejde zavolat: ${ errorText( error?.message ?? error ) }` );
		}

		/** @type {*} */
		const data = await response.json().catch( () => null );

		if ( !response.ok || ( settings.provider === PROVIDERS.CLOUDFLARE && data?.success !== true ) ) {
			throw emailError( EMAIL_ERRORS.REJECTED, rejectionText( settings.provider, response.status, data ) );
		}
		if ( settings.provider === PROVIDERS.CLOUDFLARE && Array.isArray( data.result?.permanent_bounces ) && data.result.permanent_bounces.length ) {
			throw emailError( EMAIL_ERRORS.REJECTED, 'Schránka příjemce zprávu odmítla.' );
		}
		return { ok: true, error: null };
	} catch ( error ) {
		if ( !error?.code ) {
			console.error( error );
		}
		return { ok: false, error: { code: String( error?.code ?? EMAIL_ERRORS.NETWORK ), message: errorText( error?.message ?? error ) } };
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Text zprávy

/** @returns {String} text pro HTML */
const escape = ( /** @type {*} */ value ) => String( value ).replace( /&/g, '&amp;' ).replace( /</g, '&lt;' ).replace( />/g, '&gt;' ).replace( /"/g, '&quot;' );

/** @returns {String} text s odřádkováním pro HTML */
const escapeLines = ( /** @type {*} */ value ) => escape( value ).replace( /\r?\n/g, '<br>' );

/**
* Zpráva jako prostý text i HTML ze stejných částí. Část: { text } odstavec, { heading } nadpis, { rows: [ [ popis, hodnota ], … ] }
* tabulka údajů, { link: { label, url } } tlačítko, { note } drobný text.
*
* @returns {Object} { text, html }
*/
export const renderEmail = function ( /** @type {String} */ subject, /** @type {Object[]} */ parts, /** @type {String} */ language )
{

	/** @type {String[]} */
	const text = [];

	/** @type {String[]} */
	const html = [];

	for ( const part of parts ) {
		if ( part.heading !== undefined ) {
			text.push( String( part.heading ).toUpperCase() );
			html.push( `<h2 style="font-size:18px;margin:24px 0 8px">${ escape( part.heading ) }</h2>` );
		} else if ( part.rows ) {
			text.push( part.rows.map( ( [ label, value ] ) => `${ label }: ${ value }` ).join( '\n' ) );
			html.push( '<table style="border-collapse:collapse;width:100%">' + part.rows.map( ( [ label, value, strong ] ) =>
				`<tr><td style="padding:6px 12px 6px 0;border-bottom:1px solid #ddd;vertical-align:top">${ escapeLines( label ) }</td>`
				+ `<td style="padding:6px 0;border-bottom:1px solid #ddd;vertical-align:top;text-align:right${ strong ? ';font-weight:bold' : '' }">${ escapeLines( value ) }</td></tr>` ).join( '' ) + '</table>' );
		} else if ( part.link ) {
			text.push( `${ part.link.label }:\n${ part.link.url }` );
			html.push( `<p style="margin:16px 0"><a href="${ escape( part.link.url ) }">${ escape( part.link.label ) }</a></p>` );
		} else if ( part.note !== undefined ) {
			if ( String( part.note ).trim() !== '' ) {
				text.push( String( part.note ) );
				html.push( `<p style="margin:12px 0;color:#555;font-size:14px">${ escapeLines( part.note ) }</p>` );
			}
		} else if ( part.text !== undefined && String( part.text ).trim() !== '' ) {
			text.push( String( part.text ) );
			html.push( `<p style="margin:12px 0">${ escapeLines( part.text ) }</p>` );
		}
	}
	return {
		text: text.join( '\n\n' ) + '\n',
		html: `<!DOCTYPE html><html lang="${ escape( language ) }"><head><meta charset="utf-8"><title>${ escape( subject ) }</title></head>`
			+ `<body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#222;max-width:640px;margin:0 auto;padding:16px">${ html.join( '' ) }</body></html>`,
	};
};
