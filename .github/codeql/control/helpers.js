/** [2026-12-26] Pomocné funkce k úmyslným chybám v api.js: část chyb se projeví až tady, protože stejně je rozdělený i kód ve functions/. */

export const contextOf = ( { env } ) => ( { db: env.DB } );

export const signatureOf = ( { headers, now } ) => now ? headers.get( 'Signature' ) : null;

export const databaseRow = ( { db }, id ) => db.prepare( `SELECT * FROM t WHERE id = '${ id }'` ).first(); // CodeQL: cloudflare/sql-injection

export const attribute = ( text ) => String( text ).replaceAll( '&', '&amp;' ).replaceAll( '<', '&lt;' ).replaceAll( '"', '&quot;' );

export const page = ( title ) => new Response( `<!doctype html><title>${ title }</title>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } } ); // CodeQL: cloudflare/reflected-xss

export const download = ( address, { fetch: fetchImpl = fetch } ) => fetchImpl( address, { redirect: 'follow' } ); // CodeQL: cloudflare/request-forgery

export const handle = async ( { request, env }, run ) => Response.json( await run( env, new URL( request.url ) ) );

export const readText = async function ( message, limit )
{
	const reader = message.body.getReader();
	const decoder = new TextDecoder();
	let text = '';

	for ( let size = 0; ; ) {
		const { done, value } = await reader.read();
		if ( done ) {
			return text + decoder.decode();
		}
		size += value.length;
		if ( size > limit ) {
			throw new Error( 'moc velké' );
		}
		text += decoder.decode( value, { stream: true } );
	}
};

export const readJson = async ( request ) => JSON.parse( await readText( request, 1000 ) );
