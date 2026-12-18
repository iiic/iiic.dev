/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – přestěhované účty (popis celku v mastodon.js).
*
* Když se někdo přestěhuje na jiný server, jeho starý server pošle sledujícím aktivitu Move (object = starý účet, target =
* nový). Věří se jí, jen když nový účet starý uvádí v alsoKnownAs – jinak by šlo sledující přesměrovat na cizí účet. Pak web:
* - začne nový účet sledovat se stejným nastavením (sdílení, zvonek), zařadí ho do stejných seznamů a starý sledovat přestane,
* - přenese zablokování a ztlumení (kromě případu, kdy web nový účet už sleduje),
* - do soukromé poznámky u nového účtu napíše, odkud přišel, a přidá poznámku od starého.
*
* Stěhování opačným směrem (sledující z dřívějšího účtu na účet webu) je na starém serveru: ten pošle Move svým sledujícím a jejich
* servery si ověří alsoKnownAs v profilu webu (volba „Fediverzum: dřívější účty“, \FUNCTIONS\ACTIVITYPUB\actorDocument()).
* Sledující pak přijdou jako obyčejné Follow.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-quotes.test.mjs.
*/

import { cleanUrl, idOf, idsOf } from './activitypub.js';
import { follow, unfollow } from './mastodon-actions.js';
import { block, mute, setNote } from './mastodon-relations.js';
import { fetchAccount, fetchRemote, ownAccount } from './mastodon-store.js';

/** @returns {Promise<Object|null>} vztah webu k účtu: sledování, blokování, ztlumení, poznámka */
const relationTo = ( /** @type {Object} */ context, /** @type {String} */ actor ) => context.db.prepare(
	'SELECT f.follow_id, f.boosts, f.notify, r.blocked, r.muted, r.mute_notifications, r.mute_until, r.note FROM ( SELECT ?1 AS actor ) asked LEFT JOIN ap_following f ON f.actor = asked.actor LEFT JOIN ap_relations r ON r.actor = asked.actor'
).bind( actor ).first();

/**
* Move: účet odesílatele se přestěhoval.
*
* @param {Object} facts údaje odesílatele (actorFacts())
* @returns {Promise<void>} nedostupný server nového účtu vyhodí chybu – schránka odmítne dočasně a Move přijde znovu
*/
export const handleMove = async function ( /** @type {Object} */ activity, facts, /** @type {Object} */ context )
{
	const { db, config, now } = context;

	/** @type {String} */
	const target = cleanUrl( idOf( activity.target ) );

	if ( idOf( activity.object ) !== facts.id || target === '' || target === facts.id ) {
		return; // přestěhovat jde jen sebe
	}

	/** @type {Object} */
	const previous = await relationTo( context, facts.id );

	if ( !previous.follow_id && !Number( previous.blocked ) && !Number( previous.muted ) && !previous.note ) {
		return; // web s ním nic nemá – nový účet ukáže profil (movedTo), až si ho někdo otevře
	}
	if ( target === config.actorId ) { // vlastní dřívější účet
		if ( previous.follow_id && idsOf( ( await ownAccount( context ) ).document.alsoKnownAs ).includes( facts.id ) ) {
			await unfollow( context, { actor: facts.id, inbox: facts.inbox } );
		}
		return;
	}

	/** @type {Object|null} vždycky čerstvý profil nového účtu */
	const document = await fetchRemote( context, target ).catch( ( error ) => {
		if ( error.status >= 400 && error.status < 500 ) {
			return null;
		}
		throw error;
	} );

	if ( !document || cleanUrl( idOf( document ) ) !== target || !idsOf( document.alsoKnownAs ).includes( facts.id ) ) {
		console.warn( `Move ${ facts.id } → ${ target }: nový účet starý neuvádí v alsoKnownAs.` );
		return;
	}

	/** @type {Object|null} */
	const account = await fetchAccount( context, target, { document } );

	if ( !account ) {
		return;
	}

	/** @type {Object} */
	const current = await relationTo( context, target );

	if ( previous.follow_id ) {
		if ( !current.follow_id && !Number( current.blocked ) ) {
			await follow( context, account, { boosts: Number( previous.boosts ) === 1, notify: Number( previous.notify ) === 1 } );
		}
		if ( !Number( current.blocked ) ) {
			await db.prepare( 'INSERT OR IGNORE INTO ap_list_accounts ( list, actor, created_at ) SELECT list, ?2, ?3 FROM ap_list_accounts WHERE actor = ?1' ).bind( facts.id, target, now ).run();
		}
		await unfollow( context, { actor: facts.id, inbox: facts.inbox } );
	}
	if ( Number( previous.blocked ) && !Number( current.blocked ) && !current.follow_id ) {
		await block( context, account );
	}
	if ( Number( previous.muted ) && !Number( current.muted ) && !current.follow_id && ( Number( previous.mute_until ) === 0 || Number( previous.mute_until ) > now ) ) {
		await mute( context, account, { notifications: Number( previous.mute_notifications ) === 1, duration: Number( previous.mute_until ) === 0 ? 0 : Number( previous.mute_until ) - now } );
	}

	/** @type {String} */
	const origin = `Přestěhováno z ${ facts.handle || facts.id }.`;

	if ( !( current.note ?? '' ).includes( origin ) ) {
		await setNote( context, account, [ origin, previous.note, current.note ].filter( Boolean ).join( '\n' ) );
	}
	await db.prepare( "UPDATE ap_accounts SET profile = json_set( profile, '$.moved', ?2 ) WHERE actor = ?1 AND fetched_at > 0" ).bind( facts.id, target ).run();
};
