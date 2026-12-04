/**
* [2026-12-04] Relace přihlášení přístupovým klíčem na statickém webu: cookie SESSION_COOKIE (náhodný token, HttpOnly)
* a tabulka sessions v databázi D1 (vazba DB, schéma v migrations/), kde je jen SHA-256 tokenu.
*
* Relaci zakládá a ruší API přihlašování (functions/api/auth/[[route]].js). Čte ji i přijímání souborů do R2
* (functions/_lib/upload.js) – s volbou „jen přihlášení“ smí soubor poslat jen návštěvník s platnou relací. Dřív byly
* readCookie() a getSession() jen v API přihlašování; dotaz na relaci je teď na jednom místě.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Popis: functions/README.md.
*/

import { sha256, toBase64Url } from './webauthn.js';

/** @type {String} __Host-: jen Secure, Path=/, bez Domain – cookie nejde podvrhnout ze subdomény */
export const SESSION_COOKIE = '__Host-ddt-session';

/** @type {RegExp} token relace: 32 náhodných bajtů v base64url */
export const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** @returns {Number} unixový čas v sekundách (sloupec sessions.expires_at) */
const unixNow = function ()
{
	return Math.floor( Date.now() / 1000 );
};

/** @returns {String|null} hodnota cookie z hlavičky Cookie, null = cookie v požadavku není */
export const readCookie = function ( /** @type {Request} */ request, /** @type {String} */ name )
{
	for ( const part of ( request.headers.get( 'Cookie' ) ?? '' ).split( ';' ) ) {

		/** @type {Number} */
		const index = part.indexOf( '=' );

		if ( index > -1 && part.slice( 0, index ).trim() === name ) {
			return part.slice( index + 1 ).trim();
		}
	}
	return null;
};

/**
* Platná relace z cookie požadavku.
*
* @returns {Promise<Object|null>} { tokenHash, credentialId, user: { id, displayName, createdAt } }, null = bez cookie,
*   s neplatným tokenem, nebo relace v databázi není (vypršela, odhlášení, smazaný účet)
*/
export const getSession = async function ( /** @type {Request} */ request, /** @type {Object} */ env )
{

	/** @type {String|null} */
	const token = readCookie( request, SESSION_COOKIE );

	if ( !token || !SESSION_TOKEN_PATTERN.test( token ) ) {
		return null;
	}

	/** @type {String} */
	const tokenHash = toBase64Url( await sha256( token ) );

	/** @type {Object|null} */
	const row = await env.DB.prepare(
		'SELECT s.credential_id, u.id, u.display_name, u.created_at FROM sessions AS s JOIN users AS u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
	).bind( tokenHash, unixNow() ).first();

	return row ? { tokenHash, credentialId: row.credential_id, user: { id: row.id, displayName: row.display_name, createdAt: row.created_at } } : null;
};
