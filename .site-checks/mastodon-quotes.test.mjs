/**
* [2026-12-17] Testy citací, přestěhovaných účtů, seskupených oznámení a veřejného profilu – přihlášení z aplikací pro Mastodon,
* část 3 (functions/_lib/mastodon-quotes.js, -move.js, -profile.js). Prostředí je v mastodon-fixture.mjs.
*
* Spuštění: node --test .site-checks/mastodon-quotes.test.mjs
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTOR, ALICE, BOB, CIZINEC, NOTES, OBJECT, SITE, T0, create, createSite, home, iso, noteBy, remoteActor, skip } from './mastodon-fixture.mjs';
import { handleNoteRequest } from '../functions/_lib/mastodon-actions.js';
import { SLOT_ATTRIBUTE, handleProfileRequest } from '../functions/_lib/mastodon-profile.js';
import { handleQuoteAuthorizationRequest } from '../functions/_lib/mastodon-quotes.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const QUOTES = SITE + '/api/activitypub/quotes/';
const policy = ( ...automatic ) => ( { interactionPolicy: { canQuote: { automaticApproval: automatic } } } );
const id = ( { document } ) => document.id;
const status = ( state, number ) => state.api( 'GET', 'v1/statuses/' + number );
const ofType = ( state, type ) => state.network.posts.filter( ( { body } ) => body.type === type );
const fetchNote = ( state, { uri } ) => state.call( handleNoteRequest, new Request( uri, { headers: { Accept: 'application/activity+json' } } ), { id: uri.split( '/' ).pop() } );

/** Příspěvek vzdáleného účtu doručený do schránky; vrací i Status */
const received = async ( state, remote, number, extra = {} ) => {
	const note = noteBy( remote, number, extra );
	state.network.documents.set( note.id, note );
	await state.receive( remote, create( remote, note ) );
	const { id: postId } = state.rows( 'SELECT id FROM ap_posts WHERE uri = ?', note.id )[ 0 ];
	return { note, status: await status( state, postId ) };
};

const authorization = ( remote, number, quoting, target ) => ( {
	id: `${ id( remote ) }/quote_authorizations/${ number }`, type: 'QuoteAuthorization', attributedTo: id( remote ), interactingObject: quoting, interactionTarget: target,
} );
const quoteRequest = ( remote, number, target, instrument ) => ( { id: `${ id( remote ) }/quote_requests/${ number }`, type: 'QuoteRequest', actor: id( remote ), object: target, instrument } );
const followOf = ( remote ) => ( { id: id( remote ) + '#f', type: 'Follow', actor: id( remote ), object: ACTOR } );

test( 'vlastní citace: žádost, souhlas, znovu poslaná poznámka, odvolání', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	await state.receive( BOB, followOf( BOB ) );
	const { note, status: alices } = await received( state, ALICE, 1, policy( PUBLIC ) );
	assert.deepEqual( alices.quote_approval, { automatic: [ 'public' ], manual: [], current_user: 'automatic' } );
	assert.equal( alices.quote, null );

	state.network.posts.length = 0;
	const mine = await state.api( 'POST', 'v1/statuses', { status: 'K tomuhle', quoted_status_id: alices.id } );
	assert.deepEqual( mine.quote, { state: 'pending', quoted_status: null } );
	assert.ok( !mine.content.includes( 'RE:' ), 'odkaz pro ostatní servery aplikace nevidí' );
	const [ { url, body: request } ] = ofType( state, 'QuoteRequest' );
	assert.equal( url, ALICE.document.inbox );
	assert.deepEqual( [ request.object, request.instrument.id, request.instrument.quote ], [ note.id, mine.uri, note.id ] );
	assert.ok( request.instrument.content.startsWith( `<p class="quote-inline">RE: <a href="${ note.url }">` ) );
	assert.equal( request.instrument.quoteAuthorization, undefined );
	assert.ok( ofType( state, 'Create' ).some( ( item ) => item.url === BOB.document.inbox ), 'sledující dostane poznámku hned' );

	// cizí server souhlas dát nemůže
	const accept = { id: id( ALICE ) + '#accepts/1', type: 'Accept', actor: id( ALICE ), object: request.id, result: id( ALICE ) + '/quote_authorizations/1' };
	await state.receive( BOB, { ...accept, id: id( BOB ) + '#a', actor: id( BOB ) } );
	assert.equal( ( await status( state, mine.id ) ).quote.state, 'pending' );
	await state.receive( ALICE, { ...accept, result: 'https://utok.example/1' } );
	assert.equal( ( await status( state, mine.id ) ).quote.state, 'pending', 'souhlas z jiné domény neplatí' );

	state.network.posts.length = 0;
	await state.receive( ALICE, accept );
	const accepted = await status( state, mine.id );
	assert.equal( accepted.quote.state, 'accepted' );
	assert.equal( accepted.quote.quoted_status.id, alices.id );
	assert.equal( accepted.edited_at, null, 'není to úprava textu' );
	const update = ofType( state, 'Update' ).find( ( item ) => item.url === BOB.document.inbox ).body;
	assert.equal( update.object.quoteAuthorization, accept.result );
	assert.equal( update.object.content, request.instrument.content );
	state.network.posts.length = 0;
	await state.receive( ALICE, accept );
	assert.equal( state.network.posts.length, 0, 'stejný souhlas podruhé nic neposílá' );
	assert.equal( ( await status( state, alices.id ) ).quotes_count, 1 );
	assert.deepEqual( ( await state.api( 'GET', `v1/statuses/${ alices.id }/quotes` ) ).map( ( item ) => item.id ), [ mine.id ] );

	// úprava textu citaci nechá
	const edited = await state.api( 'PUT', 'v1/statuses/' + mine.id, { status: 'K tomuhle lépe' } );
	assert.equal( edited.quote.state, 'accepted' );
	const source = ofType( state, 'Update' ).at( -1 ).body.object;
	assert.deepEqual( [ source.quote, source.quoteAuthorization ], [ note.id, accept.result ] );

	// autor citovaný příspěvek upravil
	await state.receive( ALICE, { id: note.id + '#u', type: 'Update', actor: id( ALICE ), object: { ...note, content: '<p>Jinak</p>', updated: iso( T0 ) } } );
	const [ notified ] = await state.api( 'GET', 'v1/notifications?types[]=quoted_update' );
	assert.deepEqual( [ notified.status.id, notified.account.acct ], [ mine.id, 'alice@mastodon.example' ] );

	// odvolaný souhlas
	await state.receive( BOB, { id: id( BOB ) + '#d', type: 'Delete', actor: id( BOB ), object: { id: accept.result, type: 'QuoteAuthorization' } } );
	assert.equal( ( await status( state, mine.id ) ).quote.state, 'accepted' );
	await state.receive( ALICE, { id: accept.result + '#delete', type: 'Delete', actor: id( ALICE ), object: { id: accept.result, type: 'QuoteAuthorization' } } );
	assert.deepEqual( ( await status( state, mine.id ) ).quote, { state: 'revoked', quoted_status: null } );
	assert.equal( ( await status( state, alices.id ) ).quotes_count, 0 );
} );

test( 'vlastní citace: kdo smí citovat, odmítnutí, soukromé příspěvky, vlastní příspěvek', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const nobody = ( await received( state, ALICE, 1, policy( id( ALICE ) ) ) ).status;
	assert.equal( nobody.quote_approval.current_user, 'denied' );
	assert.match( ( await state.api( 'POST', 'v1/statuses', { status: 'x', quoted_status_id: nobody.id }, 422 ) ).error, /nepovolil/ );
	const followers = ( await received( state, ALICE, 2, policy( ALICE.document.followers ) ) ).status;
	assert.deepEqual( followers.quote_approval, { automatic: [ 'followers' ], manual: [], current_user: 'automatic' } );
	const bobs = ( await received( state, BOB, 1, { mentions: [ ACTOR ], ...policy( BOB.document.followers ) } ) ).status;
	assert.equal( bobs.quote_approval.current_user, 'unknown', 'Bobův profil web ještě nemá, jen jméno z podpisu' );
	await state.api( 'GET', 'v1/accounts/' + bobs.account.id );
	assert.deepEqual( ( await status( state, bobs.id ) ).quote_approval, { automatic: [ 'followers' ], manual: [], current_user: 'denied' }, 'web Boba nesleduje' );
	const manual = ( await received( state, ALICE, 3, { interactionPolicy: { canQuote: { manualApproval: [ PUBLIC ] } } } ) ).status;
	assert.deepEqual( manual.quote_approval, { automatic: [], manual: [ 'public' ], current_user: 'manual' } );
	const unknown = ( await received( state, ALICE, 4 ) ).status;
	assert.deepEqual( unknown.quote_approval, { automatic: [], manual: [], current_user: 'denied' }, 'server, který o citacích neví' );
	const secret = ( await received( state, ALICE, 5, { to: [ ALICE.document.followers ], cc: [], ...policy( PUBLIC ) } ) ).status;
	await state.api( 'POST', 'v1/statuses', { status: 'x', quoted_status_id: secret.id }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'x', quoted_status_id: '999' }, 404 );
	await state.api( 'POST', 'v1/statuses', { status: '', quoted_status_id: '' }, 422 );

	// odmítnutí
	const mine = await state.api( 'POST', 'v1/statuses', { status: '', quoted_status_id: manual.id } );
	assert.equal( mine.quote.state, 'pending' );
	const request = ofType( state, 'QuoteRequest' ).at( -1 ).body;
	await state.receive( ALICE, { id: id( ALICE ) + '#r', type: 'Reject', actor: id( ALICE ), object: request } );
	assert.equal( ( await status( state, mine.id ) ).quote.state, 'rejected' );

	// vlastní příspěvky: bez žádosti
	state.network.posts.length = 0;
	const first = await state.api( 'POST', 'v1/statuses', { status: 'První', visibility: 'private' } );
	const self = await state.api( 'POST', 'v1/statuses', { status: 'Druhý', quoted_status_id: first.id, visibility: 'public' } );
	assert.deepEqual( [ self.quote.state, self.quote.quoted_status.id, self.visibility ], [ 'accepted', first.id, 'private' ], 'příspěvek pro sledující se citací nedostane dál' );
	const third = await state.api( 'POST', 'v1/statuses', { status: 'Třetí', quoted_status_id: self.id, visibility: 'private' } );
	assert.deepEqual( third.quote.quoted_status.quote, { state: 'accepted', quoted_status_id: first.id }, 'citace v citaci je jen číslo' );
	assert.equal( ofType( state, 'QuoteRequest' ).length, 0 );
	const open = await state.api( 'POST', 'v1/statuses', { status: 'Veřejný' } );
	const quoting = await state.api( 'POST', 'v1/statuses', { status: 'Cituje veřejný', quoted_status_id: open.id } );
	assert.equal( ( await ( await fetchNote( state, quoting ) ).json() ).quote, open.uri );
	await state.api( 'DELETE', 'v1/statuses/' + open.id );
	assert.deepEqual( ( await status( state, quoting.id ) ).quote, { state: 'deleted', quoted_status: null } );
	const deleted = await ( await fetchNote( state, quoting ) ).json();
	assert.deepEqual( deleted.quote, { type: 'Tombstone' } );
	assert.ok( !deleted.content.includes( 'RE:' ) );

	// soukromá zpráva s cizí citací jen jejímu autorovi nebo s ním
	const quotable = ( await received( state, ALICE, 6, policy( PUBLIC ) ) ).status;
	await state.api( 'POST', 'v1/statuses', { status: '@bob@jiny.example podívej', visibility: 'direct', quoted_status_id: quotable.id }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: '@alice@mastodon.example podívej', visibility: 'direct', quoted_status_id: quotable.id } );
} );

test( 'cizí citace vlastního příspěvku: souhlas, dokument schválení, oznámení, odvolání', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const mine = await state.api( 'POST', 'v1/statuses', { status: 'Citujte' } );
	assert.deepEqual( mine.quote_approval, { automatic: [ 'public' ], manual: [], current_user: 'automatic' } );
	assert.deepEqual( ( await ( await fetchNote( state, mine ) ).json() ).interactionPolicy, { canQuote: { automaticApproval: [ PUBLIC ] } } );

	const quoting = noteBy( ALICE, 1, { quote: mine.uri } );
	state.network.posts.length = 0;
	await state.receive( ALICE, quoteRequest( ALICE, 1, mine.uri, quoting ) );
	const [ { url, body: answer } ] = state.network.posts;
	assert.equal( url, ALICE.document.inbox );
	assert.deepEqual( [ answer.type, answer.object.id, answer.object.object, answer.object.instrument ], [ 'Accept', id( ALICE ) + '/quote_requests/1', mine.uri, quoting.id ] );
	assert.ok( answer.result.startsWith( QUOTES ) );
	const authorize = ( uri ) => state.call( handleQuoteAuthorizationRequest, new Request( uri ), { id: uri.split( '/' ).pop() } );
	const proof = await authorize( answer.result );
	assert.match( proof.headers.get( 'Content-Type' ), /activity\+json/ );
	const document = await proof.json();
	assert.deepEqual( [ document.id, document.type, document.attributedTo, document.interactingObject, document.interactionTarget ], [ answer.result, 'QuoteAuthorization', ACTOR, quoting.id, mine.uri ] );
	assert.equal( ( await authorize( QUOTES + '1' ) ).status, 404 );
	assert.equal( ( await authorize( QUOTES + 'nic' ) ).status, 404 );

	// Create přijde potom – stav zůstane
	await state.receive( ALICE, create( ALICE, quoting ) );
	const [ notified ] = await state.api( 'GET', 'v1/notifications?types[]=quote' );
	assert.equal( notified.account.acct, 'alice@mastodon.example' );
	assert.deepEqual( [ notified.status.quote.state, notified.status.quote.quoted_status.id ], [ 'accepted', mine.id ] );
	assert.equal( ( await status( state, mine.id ) ).quotes_count, 1 );

	// stejná žádost podruhé, žádost bez citace, cizí příspěvek, článek
	state.network.posts.length = 0;
	await state.receive( ALICE, quoteRequest( ALICE, 2, mine.uri, quoting ) );
	assert.equal( state.network.posts[ 0 ].body.result, answer.result );
	assert.equal( ( await state.api( 'GET', 'v1/notifications?types[]=quote' ) ).length, 1 );
	state.network.posts.length = 0;
	await state.receive( ALICE, quoteRequest( ALICE, 3, mine.uri, noteBy( ALICE, 3 ) ) );
	await state.receive( ALICE, quoteRequest( ALICE, 4, mine.uri, noteBy( BOB, 4, { quote: mine.uri } ) ) );
	await state.receive( ALICE, quoteRequest( ALICE, 5, NOTES + '123', noteBy( ALICE, 5, { quote: NOTES + '123' } ) ) );
	assert.equal( state.network.posts.length, 0 );
	const article = noteBy( BOB, 6, { quote: OBJECT( 5 ) } );
	state.network.documents.set( article.id, article );
	await state.receive( BOB, quoteRequest( BOB, 6, OBJECT( 5 ), article.id ) );
	assert.equal( state.network.posts[ 0 ].body.type, 'Accept', 'článek smí citovat každý, příspěvek se stáhne' );

	// odvolání
	state.network.posts.length = 0;
	const revoked = await state.api( 'POST', `v1/statuses/${ mine.id }/quotes/${ notified.status.id }/revoke` );
	assert.deepEqual( revoked.quote, { state: 'revoked', quoted_status: null } );
	const [ removal ] = ofType( state, 'Delete' );
	assert.equal( removal.url, ALICE.document.inbox );
	assert.deepEqual( [ removal.body.object.id, removal.body.object.type ], [ answer.result, 'QuoteAuthorization' ] );
	assert.equal( ( await authorize( answer.result ) ).status, 404 );
	state.network.posts.length = 0;
	await state.receive( ALICE, quoteRequest( ALICE, 7, mine.uri, quoting ) );
	assert.equal( state.network.posts[ 0 ].body.type, 'Reject', 'odvolaná citace se znovu neschválí' );
	await state.api( 'POST', `v1/statuses/${ notified.status.id }/quotes/${ mine.id }/revoke`, null, 403 );
	await state.api( 'POST', `v1/statuses/${ mine.id }/quotes/${ mine.id }/revoke`, null, 404 );
} );

test( 'kdo smí citovat vlastní příspěvek: při psaní, změna, soukromý příspěvek', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.receive( BOB, followOf( BOB ) );
	const mine = await state.api( 'POST', 'v1/statuses', { status: 'Jen sledující', quote_approval_policy: 'followers' } );
	assert.deepEqual( mine.quote_approval.automatic, [ 'followers' ] );
	const ask = async ( remote, number ) => {
		state.network.posts.length = 0;
		await state.receive( remote, quoteRequest( remote, number, mine.uri, noteBy( remote, number, { quote: mine.uri } ) ) );
		return state.network.posts[ 0 ].body.type;
	};
	assert.equal( await ask( ALICE, 1 ), 'Reject' );
	assert.equal( await ask( BOB, 1 ), 'Accept' );
	state.network.posts.length = 0;
	const closed = await state.api( 'PUT', `v1/statuses/${ mine.id }/interaction_policy`, { quote_approval_policy: 'nobody' } );
	assert.deepEqual( closed.quote_approval, { automatic: [], manual: [], current_user: 'automatic' } );
	assert.equal( closed.edited_at, null );
	assert.deepEqual( ofType( state, 'Update' )[ 0 ].body.object.interactionPolicy, { canQuote: { automaticApproval: [ ACTOR ] } } );
	assert.equal( await ask( BOB, 2 ), 'Reject' );
	assert.equal( await ask( BOB, 1 ), 'Accept', 'schválená citace platí dál' );
	await state.api( 'PUT', `v1/statuses/${ mine.id }/interaction_policy`, { quote_approval_policy: 'public' } );
	assert.equal( await ask( ALICE, 2 ), 'Accept' );
	await state.api( 'PUT', `v1/statuses/${ mine.id }/interaction_policy`, { quote_approval_policy: 'nesmysl' }, 422 );
	await state.api( 'POST', 'v1/statuses', { status: 'x', quote_approval_policy: 'nesmysl' }, 422 );
	const hidden = await state.api( 'POST', 'v1/statuses', { status: 'Pro sledující', visibility: 'private', quote_approval_policy: 'public' } );
	assert.deepEqual( hidden.quote_approval.automatic, [] );
	const edited = await state.api( 'PUT', 'v1/statuses/' + mine.id, { status: 'Jinak', quote_approval_policy: 'followers' } );
	assert.deepEqual( edited.quote_approval.automatic, [ 'followers' ] );
	const policyOnly = await state.api( 'PUT', 'v1/statuses/' + mine.id, { status: 'Jinak', quote_approval_policy: 'nobody' } );
	assert.deepEqual( [ policyOnly.quote_approval.automatic, policyOnly.edited_at ], [ [], edited.edited_at ] );
	assert.equal( ( await state.api( 'GET', 'v1/accounts/verify_credentials' ) ).source.quote_policy, 'public' );
	assert.equal( ( await state.api( 'GET', 'v1/preferences' ) )[ 'posting:default:quote_policy' ], 'public' );
} );

test( 'cizí citace cizího příspěvku: ověření souhlasu, staré citace odkazem, citace sebe sama', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const bobs = noteBy( BOB, 1 );
	state.network.documents.set( bobs.id, bobs );
	const quoting = noteBy( ALICE, 1, { quote: bobs.id, quoteAuthorization: `${ id( BOB ) }/quote_authorizations/1`, content: `<p class="quote-inline">RE: <a href="${ bobs.url }">x</a></p><p>Souhlas</p>` } );
	const proof = authorization( BOB, 1, quoting.id, bobs.id );
	state.network.documents.set( proof.id, proof );
	await state.receive( ALICE, create( ALICE, quoting ) );
	const byUri = async ( { id: uri } ) => ( await home( state ) ).find( ( item ) => item.uri === uri );
	const shown = await byUri( quoting );
	assert.deepEqual( [ shown.quote.state, shown.quote.quoted_status.account.acct ], [ 'accepted', 'bob@jiny.example' ] );
	assert.match( shown.content, /class="quote-inline"/ );

	// souhlas s jinou citací, bez souhlasu, starý způsob (jen quoteUri)
	const forged = noteBy( ALICE, 2, { quote: bobs.id, quoteAuthorization: proof.id } );
	await state.receive( ALICE, create( ALICE, forged ) );
	assert.equal( ( await byUri( forged ) ).quote.state, 'rejected' );
	const waiting = noteBy( ALICE, 3, { quote: bobs.id } );
	await state.receive( ALICE, create( ALICE, waiting ) );
	assert.equal( ( await byUri( waiting ) ).quote.state, 'pending' );
	const later = authorization( BOB, 3, waiting.id, bobs.id );
	state.network.documents.set( later.id, later );
	await state.receive( ALICE, { id: waiting.id + '#u', type: 'Update', actor: id( ALICE ), object: { ...waiting, quoteAuthorization: later.id } } );
	assert.equal( ( await byUri( waiting ) ).quote.state, 'accepted' );
	const legacy = noteBy( ALICE, 4, { quoteUri: bobs.id } );
	await state.receive( ALICE, create( ALICE, legacy ) );
	assert.equal( ( await byUri( legacy ) ).quote, null );

	// citace sebe sama nepotřebuje souhlas; smazaný citovaný příspěvek
	const self = noteBy( ALICE, 5, { quote: quoting.id } );
	await state.receive( ALICE, create( ALICE, self ) );
	const nested = await byUri( self );
	assert.equal( nested.quote.state, 'accepted' );
	assert.deepEqual( Object.keys( nested.quote.quoted_status.quote ), [ 'state', 'quoted_status_id' ] );
	await state.receive( ALICE, { id: quoting.id + '#d', type: 'Delete', actor: id( ALICE ), object: { id: quoting.id, type: 'Tombstone' } } );
	assert.deepEqual( ( await byUri( self ) ).quote, { state: 'deleted', quoted_status: null } );

	// ztlumený a zablokovaný autor citovaného příspěvku
	const bob = shown.quote.quoted_status.account;
	await state.api( 'POST', `v1/accounts/${ bob.id }/mute` );
	assert.equal( ( await byUri( waiting ) ).quote.state, 'muted_account' );
	await state.api( 'POST', `v1/accounts/${ bob.id }/block` );
	assert.equal( ( await byUri( waiting ) ).quote.state, 'blocked_account' );
} );

test( 'citovaný příspěvek, který nejde stáhnout, a starší příspěvek bez údaje o citování', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	const quoting = noteBy( ALICE, 1, { quote: 'https://jiny.example/pryc', quoteAuthorization: 'https://jiny.example/a/1' } );
	await state.receive( ALICE, create( ALICE, quoting ) );
	for ( let number = 0; number < 4; number++ ) {
		await home( state );
	}
	const before = state.network.requests.length;
	const [ shown ] = await home( state );
	assert.equal( shown.quote.state, 'pending' );
	assert.equal( state.network.requests.length, before, 'po několika pokusech se už neptá' );

	const { note, status: old } = await received( state, ALICE, 2, policy( PUBLIC ) );
	state.database.prepare( "UPDATE ap_posts SET data = json_remove( data, '$.quoting' ) WHERE uri = ?" ).run( note.id );
	assert.equal( ( await home( state ) ).find( ( item ) => item.id === old.id ).quote_approval.current_user, 'denied' );
	assert.equal( ( await status( state, old.id ) ).quote_approval.current_user, 'automatic', 'při otevření se zjistí' );
} );

test( 'naplánovaný příspěvek s citací', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const first = await state.api( 'POST', 'v1/statuses', { status: 'První' } );
	const scheduled = await state.api( 'POST', 'v1/statuses', { status: 'Později', quoted_status_id: first.id, quote_approval_policy: 'nobody', scheduled_at: iso( T0 + 900 ) } );
	assert.deepEqual( [ scheduled.params.quoted_status_id, scheduled.params.quote_approval_policy ], [ first.id, 'nobody' ] );
	state.now = T0 + 1000;
	await home( state );
	const [ published ] = await home( state );
	assert.deepEqual( [ published.quote?.quoted_status.id, published.quote_approval.automatic ], [ first.id, [] ] );
} );

const moved = remoteActor( 'https://novy.example', 'alice', { alsoKnownAs: [ id( ALICE ) ] } );
const move = ( target, extra = {} ) => ( { id: id( ALICE ) + '#move', type: 'Move', actor: id( ALICE ), object: id( ALICE ), target, ...extra } );

test( 'přestěhovaný účet: sledování, nastavení, seznam a poznámka přejdou na nový', { skip }, async () => {
	const state = await createSite();
	await state.login();
	const alice = await state.follow( ALICE );
	await state.api( 'POST', `v1/accounts/${ alice.id }/follow`, { reblogs: false, notify: true } );
	await state.api( 'POST', `v1/accounts/${ alice.id }/note`, { comment: 'Známe se' } );
	const list = await state.api( 'POST', 'v1/lists', { title: 'Přátelé' } );
	await state.api( 'POST', `v1/lists/${ list.id }/accounts`, { account_ids: [ alice.id ] } );
	state.network.posts.length = 0;

	// nový účet starý neuvádí; cizí účet přestěhovat nejde
	state.network.documents.set( id( moved ), { ...moved.document, alsoKnownAs: [ id( BOB ) ] } );
	await state.receive( ALICE, move( id( moved ) ) );
	state.network.documents.set( id( moved ), moved.document );
	await state.receive( ALICE, move( id( moved ), { object: id( BOB ) } ) );
	assert.equal( state.network.posts.length, 0 );

	await state.receive( ALICE, move( id( moved ) ) );
	assert.deepEqual( state.network.posts.map( ( { url, body } ) => body.type + ' ' + url ).sort(), [ 'Follow ' + moved.document.inbox, 'Undo ' + ALICE.document.inbox ] );
	assert.deepEqual( state.rows( 'SELECT actor, state, boosts, notify FROM ap_following' ), [ { actor: id( moved ), state: 'requested', boosts: 0, notify: 1 } ] );
	const [ fresh ] = await state.api( 'GET', `v1/lists/${ list.id }/accounts` );
	assert.equal( fresh.acct, 'alice@novy.example' );
	const [ relation ] = await state.api( 'GET', 'v1/accounts/relationships?id[]=' + fresh.id );
	assert.equal( relation.note, 'Přestěhováno z @alice@mastodon.example.\nZnáme se' );
	state.network.documents.set( id( ALICE ), { ...ALICE.document, movedTo: id( moved ) } ); // starý server to má v profilu dřív, než pošle Move
	assert.equal( ( await state.api( 'GET', 'v1/accounts/' + alice.id ) ).moved.id, fresh.id );
	assert.equal( fresh.moved, undefined );

	state.network.posts.length = 0;
	await state.receive( ALICE, move( id( moved ), { id: id( ALICE ) + '#move2' } ) );
	assert.equal( state.network.posts.length, 0, 'podruhé už není co převést' );
	assert.equal( ( await state.api( 'GET', 'v1/accounts/relationships?id[]=' + fresh.id ) )[ 0 ].note, relation.note );
} );

test( 'přestěhovaný účet: zablokování, cizí účet, nedostupný server, vlastní dřívější účet', { skip }, async () => {
	const state = await createSite();
	await state.login();
	state.network.documents.set( id( moved ), moved.document );
	const find = async ( name ) => ( await state.api( 'GET', 'v2/search?type=accounts&resolve=true&q=' + name ) ).accounts[ 0 ];
	const alice = await find( '@alice@mastodon.example' );
	await state.receive( ALICE, move( id( moved ) ) );
	assert.equal( state.rows( 'SELECT actor FROM ap_accounts WHERE actor = ?', id( moved ) ).length, 0, 'o stěhování účtu, se kterým nic nemá, se web nestará' );
	await state.api( 'POST', `v1/accounts/${ alice.id }/block` );
	await state.receive( ALICE, move( id( moved ) ) );
	const [ relation ] = await state.api( 'GET', 'v1/accounts/relationships?id[]=' + ( await find( '@alice@novy.example' ) ).id );
	assert.equal( relation.blocking, true );

	// server nového účtu neexistuje (404) – sledování zůstane
	const other = await createSite();
	await other.login();
	await other.follow( ALICE );
	await other.receive( ALICE, move( 'https://neodpovida.example/users/alice' ) );
	assert.equal( other.rows( 'SELECT actor FROM ap_following' ).length, 1 );

	// vlastní dřívější účet se přestěhoval sem
	other.network.posts.length = 0;
	await other.receive( ALICE, move( ACTOR, { id: id( ALICE ) + '#m3' } ) );
	assert.equal( other.network.posts.length, 0, 'bez zápisu v profilu webu nic' );
	other.files.files.get( '/activitypub/actor.json' ).alsoKnownAs = [ id( ALICE ) ];
	await other.receive( ALICE, move( ACTOR, { id: id( ALICE ) + '#m4' } ) );
	assert.deepEqual( other.network.posts.map( ( { body } ) => body.type ), [ 'Undo' ] );
} );

test( 'seskupená oznámení (v2)', { skip }, async () => {
	const state = await createSite();
	state.now = Math.ceil( T0 / 43200 ) * 43200 + 100; // celé v jednom úseku
	await state.login();
	const first = await state.api( 'POST', 'v1/statuses', { status: 'Jedna' } );
	const second = await state.api( 'POST', 'v1/statuses', { status: 'Dva' } );
	const likeOf = ( remote, { uri } ) => state.receive( remote, { id: `${ id( remote ) }#like-${ uri.split( '/' ).pop() }`, type: 'Like', actor: id( remote ), object: uri } );
	await likeOf( ALICE, first );
	await likeOf( BOB, first );
	await likeOf( CIZINEC, second );
	await state.receive( ALICE, create( ALICE, noteBy( ALICE, 1, { mentions: [ ACTOR ], replyTo: first.uri } ) ) );

	const result = await state.api( 'GET', 'v2/notifications?grouped_types[]=favourite&grouped_types[]=reblog&grouped_types[]=follow' );
	assert.deepEqual( result.notification_groups.map( ( group ) => [ group.type, group.notifications_count, group.sample_account_ids.length ] ), [ [ 'mention', 1, 1 ], [ 'favourite', 1, 1 ], [ 'favourite', 2, 2 ] ] );
	const group = result.notification_groups[ 2 ];
	assert.equal( group.status_id, first.id );
	assert.equal( typeof group.most_recent_notification_id, 'number' );
	assert.ok( Number( group.page_min_id ) < Number( group.page_max_id ) );
	assert.equal( group.page_max_id, String( group.most_recent_notification_id ) );
	assert.ok( result.notification_groups.every( ( item ) => item.sample_account_ids.every( ( number ) => result.accounts.some( ( account ) => account.id === number ) ) && result.statuses.some( ( one ) => one.id === item.status_id ) ) );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).filter( ( item ) => item.group_key === group.group_key ).length, 2 );
	assert.deepEqual( await state.api( 'GET', 'v2/notifications/unread_count' ), { count: 3 } );
	assert.deepEqual( await state.api( 'GET', 'v1/notifications/unread_count' ), { count: 4 } );

	assert.equal( ( await state.api( 'GET', 'v2/notifications?grouped_types[]=follow' ) ).notification_groups.length, 4, 'aplikace chce seskupit jen sledování' );
	assert.equal( ( await state.api( 'GET', `v2/notifications?max_id=${ result.notification_groups[ 1 ].page_min_id }` ) ).notification_groups.length, 1 );
	assert.deepEqual( ( await state.api( 'GET', `v2/notifications/${ group.group_key }/accounts` ) ).map( ( account ) => account.username ), [ 'bob', 'alice' ] );
	assert.equal( ( await state.api( 'GET', `v2/notifications/${ group.group_key }` ) ).notification_groups[ 0 ].notifications_count, 2 );
	const mention = result.notification_groups[ 0 ].group_key;
	assert.match( mention, /^ungrouped-\d+$/ );
	assert.deepEqual( await state.api( 'POST', `v2/notifications/${ mention }/dismiss` ), {} );
	await state.api( 'POST', `v2/notifications/${ group.group_key }/dismiss` );
	assert.equal( ( await state.api( 'GET', 'v1/notifications' ) ).length, 1 );
	await state.api( 'GET', 'v2/notifications/' + group.group_key, null, 404 );
	await state.api( 'GET', 'v2/notifications/nesmysl-1', null, 404 );
} );

/** HTMLRewriter jen pro testy: umí jediný prvek <section data-ddt-fediverse-posts="…">; skutečný běží ve wrangleru a v workerd */
class FakeRewriter {
	on ( selector, { element } ) {
		assert.equal( selector, `[${ SLOT_ATTRIBUTE }]` );
		this.handler = element;
		return this;
	}
	transform ( response ) {
		const body = response.text().then( ( html ) => html.replace( new RegExp( `<section ${ SLOT_ATTRIBUTE }="([^"]*)">.*?</section>`, 's' ), ( match, value ) => {
			let content = '';
			this.handler( { getAttribute: () => value.replaceAll( '&quot;', '"' ), removeAttribute () {}, setInnerContent: ( inner, options ) => {
				assert.equal( options.html, true );
				content = inner;
			} } );
			return `<section>${ content }</section>`;
		} ) );
		return new Response( new ReadableStream( { async start ( controller ) {
			controller.enqueue( new TextEncoder().encode( await body ) );
			controller.close();
		} } ), { status: response.status, headers: response.headers } );
	}
}

const TEXTS = { locale: 'cs', timeZone: 'Europe/Prague', texts: { pinned: 'Připnuto', edited: 'upraveno', thread: 'pokračování', sensitive: 'Citlivý obsah', votes: 'hlasů: %s', pollEnds: 'Končí', pollEnded: 'Skončilo', quoted: 'Cituje', likes: 'Oblíbené: %s', replies: 'Odpovědi: %s', older: 'Starší', newest: 'Nejnovější', empty: 'Zatím nic.', navigation: 'Stránky' } };

const profile = async ( state, { query = '', shell = null, env = state.env, method = 'GET' } = {} ) => {
	const next = async () => shell ?? new Response( `<!DOCTYPE html><h1>Profil</h1><section ${ SLOT_ATTRIBUTE }="${ JSON.stringify( TEXTS ).replaceAll( '"', '&quot;' ) }"><p>Náhradní text</p></section><p>konec</p>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"x"', 'Cache-Control': 'public, max-age=3600' } } );
	const response = await state.call( ( event, options ) => handleProfileRequest( { ...event, env, next }, { ...options, Rewriter: FakeRewriter } ), new Request( SITE + '/fediverzum/' + query, { method } ) );
	return { response, html: await response.text() };
};

test( 'veřejný profil: které příspěvky ukáže a jak', { skip }, async () => {
	const state = await createSite();
	assert.match( ( await profile( state ) ).html, /<section><p>Zatím nic\.<\/p><\/section><p>konec/ );
	await state.login();
	await state.follow( ALICE );
	const write = ( fields ) => {
		state.now += 60;
		return state.api( 'POST', 'v1/statuses', fields );
	};
	const first = await write( { status: 'První <script>alert(1)</script> & text' } );
	await write( { status: 'Pokračování', in_reply_to_id: first.id, visibility: 'unlisted' } );
	await write( { status: 'Jen pro sledující', visibility: 'private' } );
	await write( { status: '@alice@mastodon.example soukromá zpráva', visibility: 'direct' } );
	const { status: alices } = await received( state, ALICE, 1, { ...policy( PUBLIC ), content: `<p>${ 'Dlouhý text '.repeat( 50 ) }</p>` } );
	await write( { status: '@alice@mastodon.example odpověď cizímu', in_reply_to_id: alices.id } );
	await state.api( 'POST', `v1/statuses/${ alices.id }/reblog` );
	await write( { status: 'Pod varováním', spoiler_text: 'Pozor <b>' } );
	await write( { status: 'Anketa', poll: { options: [ 'Ano', 'Ne' ], expires_in: 600 } } );
	const quoting = await write( { status: 'S citací', quoted_status_id: alices.id } );
	await state.receive( ALICE, { id: id( ALICE ) + '#like', type: 'Like', actor: id( ALICE ), object: first.uri } );
	await state.api( 'POST', `v1/statuses/${ first.id }/pin` );

	const waiting = await profile( state );
	assert.equal( waiting.response.headers.get( 'Cache-Control' ), 'public, max-age=60' );
	assert.equal( waiting.response.headers.get( 'ETag' ), null );
	assert.equal( ( waiting.html.match( /<article/g ) ).length, 5 );
	assert.ok( waiting.html.includes( `Cituje <a href="${ alices.url }"` ) );
	assert.ok( !/Jen pro sledující|soukromá zpráva|odpověď cizímu|alert\(1\)<\/script>|Náhradní text/.test( waiting.html ) );
	assert.ok( waiting.html.indexOf( 'První &lt;script&gt;' ) < waiting.html.indexOf( 'S citací' ), 'připnutý je první' );
	assert.match( waiting.html, /<small>Připnuto · <a href="[^"]+"><time datetime="[^"]+">[^<]+<\/time><\/a><\/small>/ );
	assert.match( waiting.html, /Odpovědi: 1 · Oblíbené: 1/ );
	assert.match( waiting.html, /<details><summary>Pozor &lt;b&gt;<\/summary><p>Pod varováním<\/p><\/details>/ );
	assert.match( waiting.html, /<li>Ano – hlasů: 0<\/li><li>Ne – hlasů: 0<\/li><\/ul><p><small>Končí <time/ );
	assert.ok( waiting.html.includes( `<a href="${ first.uri }">pokračování</a>` ) );

	const request = ofType( state, 'QuoteRequest' )[ 0 ].body;
	await state.receive( ALICE, { id: id( ALICE ) + '#a', type: 'Accept', actor: id( ALICE ), object: request.id, result: id( ALICE ) + '/quote_authorizations/1' } );
	const { html } = await profile( state );
	const [ , excerpt, author ] = /<blockquote cite="[^"]+"><p>([^<]*)<\/p><footer><a href="[^"]+" rel="nofollow noopener">([^<]*)<\/a>/.exec( html );
	assert.ok( excerpt.endsWith( '…' ) && [ ...excerpt ].length === 301 );
	assert.equal( author, 'Alice (@alice@mastodon.example)' );
	await state.receive( ALICE, { id: id( ALICE ) + '#d', type: 'Delete', actor: id( ALICE ), object: { id: id( ALICE ) + '/quote_authorizations/1', type: 'QuoteAuthorization' } } );
	assert.ok( !( await profile( state ) ).html.includes( alices.url ), 'po odvolání souhlasu nezůstane ani odkaz' );
	assert.equal( ( await status( state, quoting.id ) ).quote.state, 'revoked' );
} );

test( 'veřejný profil: stránkování, vypnuto, chyba D1, jiná odpověď než stránka', { skip }, async () => {
	const state = await createSite();
	await state.login();
	for ( let number = 1; number <= 45; number++ ) {
		state.now += 60;
		await state.api( 'POST', 'v1/statuses', { status: `Příspěvek č. ${ number }.` } );
	}
	const seen = [];
	let query = '';
	for ( let round = 0; round < 3; round++ ) {
		const { html, response } = await profile( state, { query } );
		seen.push( ...[ ...html.matchAll( /Příspěvek č\. (\d+)\./g ) ].map( ( match ) => Number( match[ 1 ] ) ) );
		assert.equal( response.headers.get( 'X-Robots-Tag' ), round === 0 ? null : 'noindex' );
		assert.equal( html.includes( 'Nejnovější' ), round > 0 );
		query = /\?max_id=\d+/.exec( html )?.[ 0 ] ?? '';
		assert.equal( query === '', round === 2 );
	}
	assert.deepEqual( seen, Array.from( { length: 45 }, ( value, index ) => 45 - index ) );
	assert.match( ( await profile( state, { query: '?max_id=nesmysl' } ) ).html, /Příspěvek č\. 45\./ );

	assert.match( ( await profile( state, { env: {} } ) ).html, /Náhradní text/ );
	assert.match( ( await profile( state, { method: 'POST' } ) ).html, /Náhradní text/ );
	const redirect = await profile( state, { shell: new Response( null, { status: 308, headers: { Location: '/fediverzum/' } } ) } );
	assert.equal( redirect.response.status, 308 );
	state.database.exec( 'DROP TABLE ap_quote_grants; ALTER TABLE ap_posts RENAME TO ap_posts_old' );
	const broken = await profile( state );
	assert.match( broken.html, /Náhradní text/ );
	assert.equal( broken.response.headers.get( 'Cache-Control' ), 'no-store' );
} );

test( 'limity: citace při 60 serverech sledujících, osa plná citací', { skip }, async () => {
	const state = await createSite();
	await state.login();
	await state.follow( ALICE );
	for ( let number = 0; number < 60; number++ ) {
		state.database.prepare( 'INSERT INTO ap_followers ( actor, inbox, shared_inbox, follow_id, handle, created_at ) VALUES ( ?, ?, ?, ?, ?, ? )' ).run( `https://s${ number }.example/u`, `https://s${ number }.example/u/inbox`, '', `https://s${ number }.example/f`, `@u@s${ number }.example`, T0 );
	}
	const { status: alices } = await received( state, ALICE, 100, policy( PUBLIC ) );
	const mine = await state.api( 'POST', 'v1/statuses', { status: '@bob@jiny.example #štítek', quoted_status_id: alices.id } );
	await state.receive( ALICE, { id: id( ALICE ) + '#a', type: 'Accept', actor: id( ALICE ), object: ofType( state, 'QuoteRequest' )[ 0 ].body.id, result: id( ALICE ) + '/quote_authorizations/1' } );
	assert.equal( ( await status( state, mine.id ) ).quote.state, 'accepted' );
	for ( let number = 0; number < 20; number++ ) {
		const target = noteBy( BOB, 500 + number );
		const quoting = noteBy( ALICE, 200 + number, { quote: target.id, quoteAuthorization: `${ id( BOB ) }/quote_authorizations/${ number }` } );
		state.network.documents.set( target.id, target );
		state.network.documents.set( `${ id( BOB ) }/quote_authorizations/${ number }`, authorization( BOB, number, quoting.id, target.id ) );
		await state.receive( ALICE, create( ALICE, quoting ) );
	}
	state.database.exec( "UPDATE ap_posts SET quote_state = 'pending', attempts = 0 WHERE quote_of LIKE 'https://jiny.example/%'" );
	state.database.exec( "DELETE FROM ap_posts WHERE actor = 'https://jiny.example/users/bob'" );
	for ( let number = 0; number < 8; number++ ) {
		await home( state, '?limit=40' );
	}
	assert.equal( ( await home( state, '?limit=40' ) ).filter( ( item ) => item.quote?.state === 'accepted' ).length, 21 );
} );
