/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – zveřejnění příspěvku, naplánované příspěvky a konec anket (popis celku
* v mastodon.js).
*
* Functions nemají hodiny, které by něco spustily v daný čas. Co se má stát později, je v ap_scheduled a provede to tick():
* při načtení časové osy nebo oznámení v aplikaci, při každé aktivitě, která přijde do schránky, a nejpozději z rozesílání
* (workflow .github/workflows/activitypub-delivery.yml po 2 hodinách). Naplánovaný příspěvek tak vyjde o něco později, než je
* jeho čas – na webu, kam skoro nic nechodí, až o ty 2 hodiny.
*
* Co je na řadě, si volání nejdřív odloží o RETRY_SECONDS (souběžné volání to už nevezme) a řádek smaže až ve stejné
* transakci, ve které příspěvek vznikne – nic se neztratí ani nevyjde dvakrát.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-more.test.mjs.
*/

import { ApiError, MAX_CHARACTERS, json, recordId } from './mastodon.js';
import { createNote } from './mastodon-actions.js';
import { attachStatements, findMedia, mediaForPost, rowEntity } from './mastodon-media.js';
import { finishPoll, pollFrom } from './mastodon-polls.js';
import { quotedFor } from './mastodon-quotes.js';
import { findPost, findPostById, isoOf } from './mastodon-store.js';

/** @type {Number} s – nejbližší čas naplánovaného příspěvku (Mastodon totéž) */
const MIN_AHEAD_SECONDS = 300;

/** @type {Number} naplánovaných příspěvků najednou */
const MAX_SCHEDULED = 100;

/** @type {Number} s – za jak dlouho se zkusí znovu, co se nepovedlo (s každým pokusem o tolik později, nejvýš den) */
const RETRY_SECONDS = 600;

/** @type {Number} věcí provedených jedním voláním – zveřejnění i s rozesláním je kolem 30 dotazů D1, limit je 50 na volání */
const TICK_LIMIT = 1;

/** @returns {String} čí jsou přílohy naplánovaného příspěvku (ap_media.post) */
const ownerOf = ( /** @type {Number} */ id ) => `scheduled:${ id }`;

/**
* Zveřejní příspěvek z údajů, které poslala aplikace (hned, nebo z naplánovaných).
*
* @param {Object} fields { text, mediaIds, poll (z pollOfParameters()), parentId, visibility, spoiler, sensitive, language,
*   [2026-12-17] quotedId, quotePolicy }
* @param {Number|null} scheduled číslo naplánovaného příspěvku, null = nový
* @returns {Promise<Number>} číslo příspěvku
*/
export const publish = async function ( /** @type {Object} */ context, fields, scheduled = null )
{

	/** @type {Object|null} */
	const found = await findPostById( context, recordId( fields.parentId ) );

	/** @type {Object|null} u sdílení sdílený příspěvek */
	const parent = found?.boostOf ? await findPost( context, found.boostOf ) : found;

	if ( !parent && fields.parentId && scheduled === null ) {
		throw new ApiError( 404, 'Record not found' );
	}

	/** @type {Object|null} [2026-12-17] citovaný příspěvek, stejně jako parent */
	const chosen = fields.quotedId ? await findPostById( context, recordId( fields.quotedId ) ) : null;

	/** @type {Object|null} */
	const quote = chosen?.boostOf ? await findPost( context, chosen.boostOf ) : chosen;

	if ( !quote && fields.quotedId && ( scheduled === null || fields.text.trim() === '' && !fields.mediaIds.length ) ) {
		throw new ApiError( 404, 'Record not found' );
	}
	return createNote( context, {
		text: fields.text,
		parent,
		quote,
		quotePolicy: fields.quotePolicy ?? '',
		visibility: fields.visibility,
		spoiler: fields.spoiler,
		sensitive: fields.sensitive,
		language: fields.language,
		media: await mediaForPost( context, fields.mediaIds, scheduled === null ? '' : ownerOf( scheduled ) ),
		poll: pollFrom( fields.poll, context.now ),
		statements: scheduled === null ? [] : [ context.db.prepare( 'DELETE FROM ap_scheduled WHERE id = ?1' ).bind( scheduled ) ],
	} );
};

/** @returns {Number} čas z parametru scheduled_at v sekundách – vyhodí ApiError */
export const scheduledTime = function ( /** @type {Object} */ context, /** @type {String} */ value )
{

	/** @type {Number} */
	const at = Math.floor( Date.parse( value ) / 1000 );

	if ( !( at >= context.now + MIN_AHEAD_SECONDS ) ) {
		throw new ApiError( 422, 'Naplánovat jde příspěvek nejdřív za 5 minut.' );
	}
	return at;
};

/** @returns {Promise<Object[]>} ScheduledStatus z řádků ap_scheduled */
const scheduledEntities = async function ( /** @type {Object} */ context, /** @type {Object[]} */ rows )
{

	/** @type {Object[]} */
	const all = rows.map( ( row ) => ( { row, fields: JSON.parse( row.data ) } ) );

	/** @type {Map<String, Object>} */
	const media = new Map( ( await findMedia( context, all.flatMap( ( { fields } ) => fields.mediaIds.map( recordId ).filter( Boolean ) ) ) ).map( ( item ) => [ String( item.id ), item ] ) );

	return all.map( ( { row, fields } ) => ( {
		id: String( row.id ),
		scheduled_at: isoOf( Number( row.at ) ),
		params: {
			text: fields.text,
			poll: fields.poll ? { options: fields.poll.options, expires_in: String( fields.poll.expiresIn ), multiple: fields.poll.multiple, hide_totals: fields.poll.hideTotals } : null,
			media_ids: fields.mediaIds,
			sensitive: fields.sensitive,
			spoiler_text: fields.spoiler || null,
			visibility: fields.visibility,
			language: fields.language || null,
			in_reply_to_id: recordId( fields.parentId ), // číslo – jako Mastodon
			quoted_status_id: fields.quotedId || null, // [2026-12-17]
			quote_approval_policy: fields.quotePolicy || 'public',
			scheduled_at: null,
			idempotency: null,
			application_id: 0,
			with_rate_limit: false,
		},
		media_attachments: fields.mediaIds.map( ( id ) => media.get( id ) ).filter( Boolean ).map( ( item ) => rowEntity( context, item ) ),
	} ) );
};

/** @returns {Promise<Object>} uloží příspěvek na později; ScheduledStatus */
export const schedule = async function ( /** @type {Object} */ context, /** @type {Object} */ fields, /** @type {Number} */ at )
{
	const { db, now } = context;

	if ( fields.text.trim() === '' && !fields.mediaIds.length && !fields.quotedId ) {
		throw new ApiError( 422, 'Příspěvek nemá žádný text.' );
	}
	if ( fields.quotedId ) {
		await quotedFor( context, await findPostById( context, recordId( fields.quotedId ) ), fields.visibility ); // co citovat nejde, ať se řekne hned
	}
	if ( [ ...fields.text ].length + [ ...fields.spoiler ].length > MAX_CHARACTERS ) {
		throw new ApiError( 422, `Příspěvek je delší než ${ MAX_CHARACTERS } znaků.` );
	}

	/** @type {Object[]} */
	const media = await mediaForPost( context, fields.mediaIds );

	/** @type {Object|null} */
	const row = await db.prepare( "INSERT INTO ap_scheduled ( kind, at, data, created_at ) SELECT 'status', ?1, ?2, ?3 WHERE ( SELECT COUNT(*) FROM ap_scheduled WHERE kind = 'status' ) < ?4 RETURNING *" ).bind( at, JSON.stringify( fields ), now, MAX_SCHEDULED ).first();

	if ( !row ) {
		throw new ApiError( 422, `Naplánovaných příspěvků může být nejvýš ${ MAX_SCHEDULED }.` );
	}
	if ( media.length ) {
		await db.batch( attachStatements( context, ownerOf( Number( row.id ) ), media ) );
	}
	return ( await scheduledEntities( context, [ row ] ) )[ 0 ];
};

/** @returns {Promise<Response>} GET v1/scheduled_statuses */
export const listScheduled = async function ( /** @type {Object} */ { context } )
{

	/** @type {Object} */
	const { results } = await context.db.prepare( "SELECT * FROM ap_scheduled WHERE kind = 'status' ORDER BY at LIMIT ?1" ).bind( MAX_SCHEDULED ).all();

	return json( await scheduledEntities( context, results ) );
};

/** @returns {Promise<Response>} GET, PUT (nový čas) a DELETE v1/scheduled_statuses/:id */
export const handleScheduledItem = async function ( /** @type {Object} */ { context, request, parameters, match } )
{
	const { db } = context;

	/** @type {Number} */
	const id = recordId( match[ 1 ] ) ?? 0;

	/** @type {Object|null} */
	const row = await db.prepare( "SELECT * FROM ap_scheduled WHERE id = ?1 AND kind = 'status'" ).bind( id ).first();

	if ( !row ) {
		throw new ApiError( 404, 'Record not found' );
	}
	if ( request.method === 'DELETE' ) {
		await db.batch( [ db.prepare( 'DELETE FROM ap_scheduled WHERE id = ?1' ).bind( id ), ...attachStatements( context, ownerOf( id ), [] ) ] );
		return json( {} );
	}
	if ( request.method === 'PUT' ) {
		row.at = scheduledTime( context, parameters.get( 'scheduled_at' ) );
		await db.prepare( 'UPDATE ap_scheduled SET at = ?2, attempts = 0 WHERE id = ?1' ).bind( id, row.at ).run();
	}
	return json( ( await scheduledEntities( context, [ row ] ) )[ 0 ] );
};

/**
* Provede, co je na řadě: zveřejní naplánovaný příspěvek, ukončí anketu. Chyba se jen zapíše do protokolu a zkusí se to znovu.
*
* @returns {Promise<Number>} kolik věcí bylo na řadě (0 = nic dalšího nezbývá)
*/
export const tick = async function ( /** @type {Object} */ context )
{
	const { db, now } = context;

	/** @type {Object} */
	const { results } = await db.prepare(
		`UPDATE ap_scheduled SET at = ?1 + ${ RETRY_SECONDS } * MIN( attempts + 1, 144 ), attempts = attempts + 1 WHERE id IN ( SELECT id FROM ap_scheduled WHERE at <= ?1 ORDER BY at, id LIMIT ${ TICK_LIMIT } ) RETURNING id, kind, ref, data`
	).bind( now ).all();

	for ( const row of results ) {
		try {
			if ( row.kind === 'poll' ) {
				await finishPoll( context, row.ref, [ db.prepare( 'DELETE FROM ap_scheduled WHERE id = ?1' ).bind( row.id ) ] );
			} else {
				await publish( context, JSON.parse( row.data ), Number( row.id ) );
			}
		} catch ( error ) {
			console.error( `Naplánované ${ row.kind } ${ row.id }: ${ error?.message ?? error }` );
		}
	}
	return results.length;
};
