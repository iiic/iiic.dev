/**
* [2026-12-17] Fediverzum z aplikací pro Mastodon – obrázky, videa a zvuk k příspěvkům (popis celku v mastodon.js).
*
*   POST /api/v2/media (i starší v1)      soubor v multipart/form-data (file, description, focus) → MediaAttachment
*   GET, PUT, DELETE /api/v1/media/<id>   údaje, popis a výřez, smazání nepoužitého
*   GET /api/activitypub/media/<soubor>   veřejný soubor – čtou ho jiné servery a aplikace (i po částech, Range)
*
* Soubory jsou v R2 (vazba UPLOADS – stejný bucket jako přijímání souborů a Micropub, klíče activitypub/…) a počítají se do
* stejné kvóty (upload-quota.js). Bez vazby web obrázky nenabízí (instance.configuration) a nahrání odmítne s vysvětlením.
*
* Metadata: fotka z telefonu v sobě mívá místo pořízení, proto se z JPEG, PNG a WebP vyřadí všechno, co není k zobrazení
* potřeba (Exif, XMP, IPTC, komentáře, připojené další snímky) – obraz se přitom nepřepočítává, jen se složí z původních
* bloků; u JPEG zůstane jen otočení. V MP4 a MOV se bloky s metadaty vynulují na místě. GIF, WebM a zvuk zůstávají, jak jsou.
* Náhledy web nedělá (Functions obrázky zmenšovat neumí) – aplikace stahují originál.
*
* Limity: paměť Function 128 MB – tělo se proto čte najednou a soubor je jen pohled do něj (request.formData() by ho držel
* dvakrát až třikrát); hledání konce souboru přeskakuje po délce oddělovače, ne po bajtech (limit CPU).
*
* Nahraný soubor, který se do příspěvku nedostal, smaže po dni úklid (purgeMedia()); po smazání příspěvku má soubor stejnou
* lhůtu, aby šlo použít „Smazat a přepsat“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/functions/), export ho kopíruje do repozitáře
* statického webu – upravovat ho ve šabloně. Testy: .site-checks/mastodon-more.test.mjs.
*/

import { limitedBytes, notConfiguredResponse } from './activitypub.js';
import { ApiError, createContext, json, recordId } from './mastodon.js';
import { BUCKET_BINDING } from './upload.js';
import { QuotaExceededError, QuotaUnavailableError, commitUpload, isQuotaActive, limitsOf, releaseUpload, reserveUpload } from './upload-quota.js';

/** @type {String} začátek klíčů v bucketu */
export const KEY_PREFIX = 'activitypub/';

/** @type {Object<String, Object>} typ obsahu → druh přílohy a přípona souboru */
export const TYPES = Object.freeze( {
	'image/jpeg': { type: 'image', extension: 'jpg' },
	'image/png': { type: 'image', extension: 'png' },
	'image/gif': { type: 'image', extension: 'gif' },
	'image/webp': { type: 'image', extension: 'webp' },
	'video/mp4': { type: 'video', extension: 'mp4' },
	'video/quicktime': { type: 'video', extension: 'mov' },
	'video/webm': { type: 'video', extension: 'webm' },
	'audio/mpeg': { type: 'audio', extension: 'mp3' },
	'audio/mp4': { type: 'audio', extension: 'm4a' },
	'audio/ogg': { type: 'audio', extension: 'ogg' },
	'audio/wav': { type: 'audio', extension: 'wav' },
	'audio/flac': { type: 'audio', extension: 'flac' },
	'audio/webm': { type: 'audio', extension: 'weba' },
} );

/** @type {Object<String, Number>} limity – aplikace je čtou z /api/v2/instance (stejné hodnoty jako Mastodon, jen video menší) */
export const LIMITS = Object.freeze( {
	ATTACHMENTS: 4, // v jednom příspěvku
	IMAGE_BYTES: 16 * 1000 * 1000,
	VIDEO_BYTES: 40 * 1000 * 1000, // i zvuk
	PIXELS: 33177600, // 7680 × 4320
	DESCRIPTION: 1500, // znaků
} );

/** @type {Number} bajtů požadavku nad velikost souboru (další pole formuláře) */
const MULTIPART_OVERHEAD = 64 * 1024;

/** @type {Number} s – jak dlouho nahraný soubor čeká na použití v příspěvku */
const UNUSED_SECONDS = 86400;

/** @type {Number} souborů smazaných jedním úklidem */
const PURGE_LIMIT = 50;

/** @type {RegExp} jméno souboru v adrese */
const FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|gif|webp|mp4|mov|webm|mp3|m4a|ogg|wav|flac|weba)$/;

/** @returns {Object|null} bucket R2, null = web ho nemá */
export const bucketOf = ( /** @type {Object} */ env ) => typeof env?.[ BUCKET_BINDING ]?.put === 'function' ? env[ BUCKET_BINDING ] : null;

// -----------------------------------------------------------------------------------------------------------------------------
// Tělo multipart/form-data

/** @returns {Uint8Array} */
const bytesOf = ( /** @type {String} */ text ) => new TextEncoder().encode( text );

/** @returns {String} znaky z bajtů (jeden bajt = jeden znak) */
const ascii = ( /** @type {Uint8Array} */ bytes, /** @type {Number} */ start, /** @type {Number} */ length ) => String.fromCharCode( ...bytes.subarray( start, start + length ) );

/** @returns {Function} hledání posloupnosti bajtů s přeskakováním (Horspool): ( bytes, od ) → index, -1 = není */
const finderOf = function ( /** @type {Uint8Array} */ needle )
{

	/** @type {Number} */
	const last = needle.length - 1;

	/** @type {Uint8Array} o kolik se posunout podle bajtu na konci okénka */
	const skips = new Uint8Array( 256 ).fill( Math.min( needle.length, 255 ) );

	for ( let index = 0; index < last; index++ ) {
		skips[ needle[ index ] ] = Math.min( last - index, 255 );
	}
	return ( /** @type {Uint8Array} */ bytes, /** @type {Number} */ from ) => {
		for ( let position = from; position + last < bytes.length; position += skips[ bytes[ position + last ] ] ) {

			/** @type {Number} */
			let index = last;

			while ( index >= 0 && bytes[ position + index ] === needle[ index ] ) {
				index--;
			}
			if ( index < 0 ) {
				return position;
			}
		}
		return -1;
	};
};

/**
* Části těla multipart/form-data jako pohledy do jeho bajtů (nic se nekopíruje).
*
* @returns {Object[]} { name, file (má jméno souboru?), contentType, bytes } – vyhodí ApiError
*/
export const multipartOf = function ( /** @type {Uint8Array} */ bytes, /** @type {String} */ contentType )
{

	/** @type {RegExpExecArray|null} */
	const match = /^multipart\/form-data\b.*?\bboundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec( contentType );

	if ( !match ) {
		throw new ApiError( 422, 'Soubor se posílá jako multipart/form-data.' );
	}

	/** @type {Uint8Array} */
	const delimiter = bytesOf( '\r\n--' + ( match[ 1 ] ?? match[ 2 ] ) );

	/** @type {Function} */
	const findDelimiter = finderOf( delimiter );

	/** @type {Function} */
	const findHeadersEnd = finderOf( bytesOf( '\r\n\r\n' ) );

	/** @type {Object[]} */
	const parts = [];

	/** @type {Number} první oddělovač stojí hned na začátku (bez konce řádku před sebou), případně za úvodním textem */
	const first = delimiter.subarray( 2 ).every( ( byte, index ) => bytes[ index ] === byte ) ? -2 : findDelimiter( bytes, 0 );

	if ( first === -1 ) {
		throw new ApiError( 400, 'Tělo požadavku nejde přečíst.' );
	}

	/** @type {Number} za oddělovačem */
	let position = first + delimiter.length;

	while ( ascii( bytes, position, 2 ) !== '--' ) {

		/** @type {Number} */
		const headersEnd = findHeadersEnd( bytes.subarray( position, position + 8192 ), 0 );

		/** @type {Number} */
		const end = headersEnd < 0 ? -1 : findDelimiter( bytes, position + headersEnd + 2 );

		if ( end < 0 || parts.length >= 20 ) {
			throw new ApiError( 400, 'Tělo požadavku nejde přečíst.' );
		}

		/** @type {String} */
		const headers = new TextDecoder().decode( bytes.subarray( position, position + headersEnd ) );

		/** @type {Number} */
		const content = position + headersEnd + 4;

		parts.push( {
			name: /^content-disposition:.*?;\s*name="([^"]*)"/im.exec( headers )?.[ 1 ] ?? '',
			file: /^content-disposition:.*?;\s*filename\*?=/im.test( headers ),
			contentType: ( /^content-type:\s*([^\s;]+)/im.exec( headers )?.[ 1 ] ?? '' ).toLowerCase(),
			bytes: bytes.subarray( content, Math.max( content, end ) ),
		} );
		position = end + delimiter.length;
	}
	return parts;
};

// -----------------------------------------------------------------------------------------------------------------------------
// Typ, rozměry a metadata

/** @returns {DataView} */
const viewOf = ( /** @type {Uint8Array} */ bytes ) => new DataView( bytes.buffer, bytes.byteOffset, bytes.byteLength );

/** @returns {Uint8Array} pole bajtů za sebou */
const concat = function ( /** @type {Uint8Array[]} */ parts )
{

	/** @type {Uint8Array} */
	const result = new Uint8Array( parts.reduce( ( sum, part ) => sum + part.length, 0 ) );

	/** @type {Number} */
	let offset = 0;

	for ( const part of parts ) {
		result.set( part, offset );
		offset += part.length;
	}
	return result;
};

/**
* Typ souboru podle jeho prvních bajtů (přípona ani hlavička se za důkaz neberou).
*
* @param {String} declared typ z hlavičky – rozhoduje jen mezi zvukem a videem ve stejném obalu (WebM, MP4)
* @returns {String} typ z TYPES, '' = nepodporovaný
*/
export const contentTypeOf = function ( /** @type {Uint8Array} */ bytes, /** @type {String} */ declared = '' )
{

	/** @type {Boolean} */
	const audio = declared.startsWith( 'audio/' );

	if ( bytes[ 0 ] === 0xFF && bytes[ 1 ] === 0xD8 && bytes[ 2 ] === 0xFF ) {
		return 'image/jpeg';
	}
	if ( ascii( bytes, 0, 8 ) === '\x89PNG\r\n\x1A\n' ) {
		return 'image/png';
	}
	if ( /^GIF8[79]a$/.test( ascii( bytes, 0, 6 ) ) ) {
		return 'image/gif';
	}
	if ( ascii( bytes, 0, 4 ) === 'RIFF' ) {
		return { WEBP: 'image/webp', WAVE: 'audio/wav' }[ ascii( bytes, 8, 4 ) ] ?? '';
	}
	if ( ascii( bytes, 4, 4 ) === 'ftyp' ) {

		/** @type {String} */
		const brand = ascii( bytes, 8, 4 );

		if ( /^(?:avi[fs]|hei[cfmsx]|hev[cmsx]|mi[af]1|msf1|crx )$/.test( brand ) ) {
			return ''; // AVIF a HEIC – jiné servery ani prohlížeče je spolehlivě neukážou, aplikace je převede na JPEG
		}
		return /^M4[AB] $/.test( brand ) || audio ? 'audio/mp4' : brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
	}
	if ( ascii( bytes, 0, 4 ) === '\x1A\x45\xDF\xA3' ) {
		return audio ? 'audio/webm' : 'video/webm';
	}
	if ( ascii( bytes, 0, 4 ) === 'OggS' ) {
		return 'audio/ogg';
	}
	if ( ascii( bytes, 0, 4 ) === 'fLaC' ) {
		return 'audio/flac';
	}
	return ascii( bytes, 0, 3 ) === 'ID3' || ( bytes[ 0 ] === 0xFF && [ 0xFB, 0xFA, 0xF3, 0xF2 ].includes( bytes[ 1 ] ) ) ? 'audio/mpeg' : '';
};

/** @returns {Number} otočení 1–8 ze segmentu APP1 s Exif (1 = bez otočení) */
const orientationOf = function ( /** @type {Uint8Array} */ segment )
{
	if ( ascii( segment, 4, 6 ) !== 'Exif\0\0' || segment.length < 24 ) {
		return 1;
	}

	/** @type {DataView} TIFF za hlavičkou segmentu */
	const tiff = viewOf( segment.subarray( 10 ) );

	/** @type {Boolean} */
	const little = tiff.getUint16( 0 ) === 0x4949;

	/** @type {Number} */
	const directory = tiff.getUint32( 4, little );

	if ( directory + 2 > tiff.byteLength ) {
		return 1;
	}
	for ( let index = 0; index < tiff.getUint16( directory, little ); index++ ) {

		/** @type {Number} */
		const entry = directory + 2 + index * 12;

		if ( entry + 12 > tiff.byteLength ) {
			break;
		}
		if ( tiff.getUint16( entry, little ) === 0x0112 ) {

			/** @type {Number} */
			const value = tiff.getUint16( entry + 8, little );

			return value >= 1 && value <= 8 ? value : 1;
		}
	}
	return 1;
};

/** @returns {Uint8Array} segment APP1, ve kterém je jen otočení */
const orientationSegment = ( /** @type {Number} */ orientation ) => new Uint8Array( [ 0xFF, 0xE1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0 ] );

/** @returns {Object} JPEG bez metadat a bez dat za koncem obrázku (další snímky, pohyblivá fotka) */
const cleanJpeg = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {DataView} */
	const view = viewOf( bytes );

	/** @type {Uint8Array[]} */
	const parts = [];

	/** @type {Number} */
	let position = 2;

	/** @type {Number} */
	let orientation = 1;

	/** @type {Number[]} šířka a výška */
	let size = [ 0, 0 ];

	for ( ;; ) {
		while ( bytes[ position ] === 0xFF && bytes[ position + 1 ] === 0xFF ) {
			position++; // výplň před značkou
		}

		/** @type {Number} */
		const marker = bytes[ position + 1 ];

		if ( bytes[ position ] !== 0xFF || marker === undefined ) {
			throw new Error( 'JPEG: místo značky jsou jiná data' );
		}
		if ( marker === 0xD9 ) {
			break;
		}

		/** @type {Number} */
		const end = position + 2 + ( position + 4 <= bytes.length ? view.getUint16( position + 2 ) : 0 );

		if ( end < position + 4 || end > bytes.length ) {
			throw new Error( 'JPEG: segment přesahuje soubor' );
		}

		/** @type {Uint8Array} */
		const segment = bytes.subarray( position, end );

		position = end;
		if ( marker >= 0xC0 && marker <= 0xCF && ![ 0xC4, 0xC8, 0xCC ].includes( marker ) && segment.length >= 9 ) {
			size = [ viewOf( segment ).getUint16( 7 ), viewOf( segment ).getUint16( 5 ) ];
		}
		if ( marker === 0xE1 && orientation === 1 ) {
			orientation = orientationOf( segment );
		}

		/** @type {Boolean} APP0 (JFIF), APP14 (Adobe – barvy), profil ICC a všechno, co není APPn ani komentář */
		const needed = marker === 0xE0 || marker === 0xEE || ( marker === 0xE2 && ascii( segment, 4, 11 ) === 'ICC_PROFILE' ) || !( ( marker >= 0xE0 && marker <= 0xEF ) || marker === 0xFE );

		if ( needed ) {
			parts.push( segment );
		}
		if ( marker === 0xDA ) { // za hlavičkou skenu jsou obrazová data – končí značkou, která není 00 ani RSTn

			/** @type {Number} */
			const start = position;

			for ( ;; ) {
				position = bytes.indexOf( 0xFF, position );
				if ( position < 0 || position + 1 >= bytes.length ) {
					position = bytes.length; // neúplný soubor – konec doplní EOI
					break;
				}
				if ( bytes[ position + 1 ] === 0xFF ) {
					position++;
				} else if ( bytes[ position + 1 ] === 0 || ( bytes[ position + 1 ] >= 0xD0 && bytes[ position + 1 ] <= 0xD7 ) ) {
					position += 2;
				} else {
					break;
				}
			}
			parts.push( bytes.subarray( start, position ) );
			if ( position === bytes.length ) {
				break;
			}
		}
	}

	/** @type {Number} za JFIF, jestli tam je */
	const place = parts[ 0 ]?.[ 1 ] === 0xE0 ? 1 : 0;

	return {
		bytes: concat( [ bytes.subarray( 0, 2 ), ...parts.slice( 0, place ), ...orientation !== 1 ? [ orientationSegment( orientation ) ] : [], ...parts.slice( place ), new Uint8Array( [ 0xFF, 0xD9 ] ) ] ),
		width: size[ orientation >= 5 ? 1 : 0 ],
		height: size[ orientation >= 5 ? 0 : 1 ],
	};
};

/** @type {Set<String>} bloky PNG s metadaty */
const PNG_METADATA = new Set( [ 'eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME' ] );

/** @returns {Object} PNG bez metadat (animace APNG zůstává) */
const cleanPng = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {DataView} */
	const view = viewOf( bytes );

	/** @type {Uint8Array[]} */
	const parts = [ bytes.subarray( 0, 8 ) ];

	for ( let position = 8; position + 12 <= bytes.length; ) {

		/** @type {Number} */
		const end = position + 12 + view.getUint32( position );

		/** @type {String} */
		const type = ascii( bytes, position + 4, 4 );

		if ( end > bytes.length ) {
			throw new Error( 'PNG: blok přesahuje soubor' );
		}
		if ( !PNG_METADATA.has( type ) ) {
			parts.push( bytes.subarray( position, end ) );
		}
		position = type === 'IEND' ? bytes.length : end; // data za koncem obrázku pryč
	}
	return { bytes: concat( parts ), width: view.getUint32( 16 ), height: view.getUint32( 20 ) };
};

/** @returns {Object} WebP bez metadat */
const cleanWebp = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {DataView} */
	const view = viewOf( bytes );

	/** @type {Uint8Array[]} */
	const parts = [];

	/** @type {Number[]} */
	let size = [ 0, 0 ];

	for ( let position = 12; position + 8 <= bytes.length; ) {

		/** @type {String} */
		const type = ascii( bytes, position, 4 );

		/** @type {Number} */
		const length = view.getUint32( position + 4, true );

		/** @type {Number} délka bloku je sudá */
		const end = Math.min( bytes.length, position + 8 + length + length % 2 );

		if ( position + 8 + length > bytes.length ) {
			throw new Error( 'WebP: blok přesahuje soubor' );
		}

		/** @type {Uint8Array} */
		let chunk = bytes.subarray( position, end );

		/** @type {Number} začátek dat bloku */
		const data = position + 8;

		if ( type === 'VP8X' && length >= 10 ) {
			chunk = chunk.slice();
			chunk[ 8 ] &= 0xF3; // příznaky „je tu Exif“ a „je tu XMP“
			size = [ 1 + view.getUint16( data + 4, true ) + bytes[ data + 6 ] * 65536, 1 + view.getUint16( data + 7, true ) + bytes[ data + 9 ] * 65536 ];
		} else if ( type === 'VP8 ' && size[ 0 ] === 0 && length >= 10 ) {
			size = [ view.getUint16( data + 6, true ) & 0x3FFF, view.getUint16( data + 8, true ) & 0x3FFF ];
		} else if ( type === 'VP8L' && size[ 0 ] === 0 && length >= 5 ) {

			/** @type {Number} */
			const bits = view.getUint32( data + 1, true );

			size = [ 1 + ( bits & 0x3FFF ), 1 + ( ( bits >>> 14 ) & 0x3FFF ) ];
		}
		if ( type !== 'EXIF' && type !== 'XMP ' ) {
			parts.push( chunk );
		}
		position = end;
	}

	/** @type {Uint8Array} */
	const header = bytes.slice( 0, 12 );

	viewOf( header ).setUint32( 4, 4 + parts.reduce( ( sum, part ) => sum + part.length, 0 ), true );
	return { bytes: concat( [ header, ...parts ] ), width: size[ 0 ], height: size[ 1 ] };
};

/** @returns {Object} MP4 / MOV s vynulovanými bloky metadat (na místě), rozměry a délkou */
const cleanMovie = function ( /** @type {Uint8Array} */ bytes )
{

	/** @type {DataView} */
	const view = viewOf( bytes );

	/** @type {Object} */
	const result = { bytes, width: 0, height: 0, duration: 0 };

	/** Projde bloky od start do end; do moov a trak i dovnitř */
	const walk = ( /** @type {Number} */ start, /** @type {Number} */ end ) => {
		for ( let position = start; position + 8 <= end; ) {

			/** @type {Number} */
			let size = view.getUint32( position );

			/** @type {Number} */
			let header = 8;

			if ( size === 1 && position + 16 <= end ) {
				size = Number( view.getBigUint64( position + 8 ) );
				header = 16;
			} else if ( size === 0 ) {
				size = end - position; // poslední blok až do konce souboru
			}
			if ( size < header || position + size > end ) {
				return; // neúplný nebo poškozený soubor – víc se z něj přečíst nedá
			}

			/** @type {String} */
			const type = ascii( bytes, position + 4, 4 );

			/** @type {Number} */
			const data = position + header;

			/** @type {Number} */
			const next = position + size;

			if ( [ 'udta', 'meta', 'uuid' ].includes( type ) ) {
				bytes.set( bytesOf( 'free' ), position + 4 );
				bytes.fill( 0, data, next );
			} else if ( type === 'moov' || type === 'trak' ) {
				walk( data, next );
			} else if ( type === 'mvhd' && size >= header + 32 ) {

				/** @type {Boolean} 64bitové časy */
				const long = bytes[ data ] === 1;

				/** @type {Number} */
				const scale = view.getUint32( data + ( long ? 20 : 12 ) );

				/** @type {Number} */
				const length = long ? Number( view.getBigUint64( data + 24 ) ) : view.getUint32( data + 16 );

				result.duration = scale > 0 && length < 0xFFFFFFFF ? Math.round( length / scale * 1000 ) / 1000 : 0;
			} else if ( type === 'tkhd' && size >= header + 84 && result.width === 0 ) {

				/** @type {Number[]} rozměry v pevné řádové čárce 16.16 na konci bloku */
				const dimensions = [ view.getUint32( next - 8 ) / 65536, view.getUint32( next - 4 ) / 65536 ].map( Math.round );

				/** @type {Boolean} otočené o 90° (matice před rozměry: a = 0, b ≠ 0) */
				const rotated = view.getInt32( next - 44 ) === 0 && view.getInt32( next - 40 ) !== 0;

				[ result.width, result.height ] = rotated ? dimensions.reverse() : dimensions;
			}
			position = next;
		}
	};

	walk( 0, bytes.length );
	return result;
};

/**
* Soubor připravený k uložení: bez metadat, s rozměry a délkou.
*
* @returns {Object} { bytes, width, height, duration } – vyhodí chybu u poškozeného souboru
*/
export const prepareMedia = function ( /** @type {Uint8Array} */ bytes, /** @type {String} */ contentType )
{
	switch ( contentType ) {
		case 'image/jpeg':
			return { duration: 0, ...cleanJpeg( bytes ) };
		case 'image/png':
			return { duration: 0, ...cleanPng( bytes ) };
		case 'image/webp':
			return { duration: 0, ...cleanWebp( bytes ) };
		case 'image/gif':
			return { duration: 0, bytes, width: viewOf( bytes ).getUint16( 6, true ), height: viewOf( bytes ).getUint16( 8, true ) };
		case 'video/mp4':
		case 'video/quicktime':
		case 'audio/mp4':
			return cleanMovie( bytes );
		default:
			return { duration: 0, bytes, width: 0, height: 0 };
	}
};

// -----------------------------------------------------------------------------------------------------------------------------
// Přílohy v D1

/** @returns {String} popis pro nevidomé do limitu */
const descriptionOf = ( /** @type {*} */ value ) => [ ...String( value ?? '' ).trim() ].slice( 0, LIMITS.DESCRIPTION ).join( '' );

/** @type {RegExp} dvojice čísel „x,y“ – každé číslo jde přečíst jen jedním způsobem, jinak dlouhá řada číslic zdrží (2026-12-26 našel CodeQL) */
const FOCUS_PATTERN = /^\s*-?(?:\d+(?:\.\d+)?|\.\d+)\s*,\s*-?(?:\d+(?:\.\d+)?|\.\d+)\s*$/;

/** @returns {String} střed výřezu „x,y“ v mezích -1 až 1, '' = neuvedený nebo uprostřed */
const focusOf = function ( /** @type {*} */ value )
{

	/** @type {Number[]} */
	const numbers = FOCUS_PATTERN.test( String( value ?? '' ) ) ? String( value ).split( ',' ).map( ( number ) => Math.round( Math.max( -1, Math.min( 1, Number( number ) ) ) * 1000 ) / 1000 ) : [ 0, 0 ];

	return numbers.some( ( number ) => number !== 0 ) ? numbers.join( ',' ) : '';
};

/** @returns {Number[]|null} střed výřezu jako dvojice čísel */
export const focusPair = ( /** @type {*} */ focus ) => typeof focus === 'string' && focus !== '' ? focus.split( ',' ).map( Number ) : null;

/** @returns {Object} řádek ap_media → příloha, jak je v příspěvku (stejný tvar jako u cizích, attachmentOf() v mastodon-store.js) */
export const attachmentOfRow = function ( /** @type {Object} */ config, /** @type {Object} */ row )
{

	/** @type {String} */
	const url = config.mediaPrefix + row.file;

	return {
		id: Number( row.id ),
		type: row.type,
		mediaType: row.content_type,
		url,
		preview: row.type === 'image' ? url : '',
		description: row.description,
		blurhash: '',
		width: Number( row.width ),
		height: Number( row.height ),
		duration: Number( row.duration ),
		focus: row.focus,
	};
};

/** @returns {Promise<Object[]>} řádky příloh podle čísel ve stejném pořadí; neexistující chybí */
export const findMedia = async function ( /** @type {Object} */ context, /** @type {Number[]} */ ids )
{
	if ( !ids.length ) {
		return [];
	}

	/** @type {Object} */
	const { results } = await context.db.prepare( 'SELECT * FROM ap_media WHERE id IN ( SELECT value FROM json_each( ?1 ) )' ).bind( JSON.stringify( ids ) ).all();

	return ids.map( ( id ) => results.find( ( row ) => Number( row.id ) === id ) ).filter( Boolean );
};

/**
* Přílohy pro příspěvek: existují, nejsou jinde, je jich nejvýš LIMITS.ATTACHMENTS a video ani zvuk se s ničím nemíchá.
*
* @param {String[]} ids čísla příloh z aplikace
* @param {String} post ID příspěvku (nebo scheduled:<číslo>), kterému přílohy smí už patřit; '' = nový
* @param {Object[]} changes změny popisů a výřezů při úpravě příspěvku: [ { id, description, focus } ]
* @returns {Promise<Object[]>} řádky ap_media – vyhodí ApiError
*/
export const mediaForPost = async function ( /** @type {Object} */ context, ids, post = '', changes = [] )
{

	/** @type {String[]} */
	const wanted = [ ...new Set( ids.map( String ) ) ];

	if ( wanted.length > LIMITS.ATTACHMENTS ) {
		throw new ApiError( 422, `V příspěvku můžou být nejvýš ${ LIMITS.ATTACHMENTS } přílohy.` );
	}

	/** @type {Object[]} */
	const rows = await findMedia( context, wanted.map( recordId ).filter( Boolean ) );

	if ( rows.length !== wanted.length || rows.some( ( row ) => row.post !== '' && row.post !== post ) ) {
		throw new ApiError( 422, 'Některou z příloh web nezná – nahrajte ji znovu.' );
	}
	if ( rows.length > 1 && rows.some( ( row ) => row.type !== 'image' ) ) {
		throw new ApiError( 422, 'Video nebo zvuk musí být v příspěvku jediná příloha.' );
	}
	for ( const change of changes ) {

		/** @type {Object|undefined} */
		const row = rows.find( ( item ) => Number( item.id ) === recordId( change.id ) );

		if ( row ) {
			row.description = change.description !== undefined ? descriptionOf( change.description ) : row.description;
			row.focus = change.focus !== undefined ? focusOf( change.focus ) : row.focus;
		}
	}
	return rows;
};

/** @returns {Object[]} příkazy D1: přílohy patří příspěvku, ostatní, které mu patřily, se uvolní */
export const attachStatements = ( /** @type {Object} */ context, /** @type {String} */ post, /** @type {Object[]} */ rows ) => [
	context.db.prepare( "UPDATE ap_media SET post = '', created_at = ?2 WHERE post = ?1 AND id NOT IN ( SELECT value FROM json_each( ?3 ) )" ).bind( post, context.now, JSON.stringify( rows.map( ( row ) => Number( row.id ) ) ) ),
	...rows.length ? [ context.db.prepare(
		"UPDATE ap_media SET post = ?1, description = ( SELECT value ->> 'description' FROM json_each( ?2 ) WHERE value ->> 'id' = ap_media.id ), focus = ( SELECT value ->> 'focus' FROM json_each( ?2 ) WHERE value ->> 'id' = ap_media.id ) "
		+ "WHERE id IN ( SELECT value ->> 'id' FROM json_each( ?2 ) )"
	).bind( post, JSON.stringify( rows.map( ( row ) => ( { id: Number( row.id ), description: row.description, focus: row.focus } ) ) ) ) ] : [],
];

/** @returns {Promise<void>} smaže soubory z R2 i jejich řádky; bez bucketu nebo po chybě R2 řádky zůstanou na příště */
const removeMedia = async function ( /** @type {Object} */ context, /** @type {Object[]} */ rows )
{

	/** @type {Object|null} */
	const bucket = bucketOf( context.env );

	if ( rows.length && bucket ) {
		await bucket.delete( rows.map( ( row ) => KEY_PREFIX + row.file ) );
		await context.db.prepare( 'DELETE FROM ap_media WHERE id IN ( SELECT value FROM json_each( ?1 ) )' ).bind( JSON.stringify( rows.map( ( row ) => Number( row.id ) ) ) ).run();
	}
};

/** @returns {Promise<void>} úklid: soubory, které den nikdo nepoužil (nedopsaný nebo smazaný příspěvek) */
export const purgeMedia = async function ( /** @type {Object} */ context )
{

	/** @type {Object} */
	const { results } = await context.db.prepare( "SELECT id, file FROM ap_media WHERE post = '' AND created_at < ?1 LIMIT ?2" ).bind( context.now - UNUSED_SECONDS, PURGE_LIMIT ).all();

	await removeMedia( context, results );
};

/** @returns {Promise<void>} smaže soubory, které už nejsou v žádném příspěvku, hned (smazání příspěvku s delete_media) */
export const removeUnusedMedia = async ( /** @type {Object} */ context, /** @type {Number[]} */ ids ) => removeMedia( context, ( await findMedia( context, ids ) ).filter( ( row ) => row.post === '' ) );

// -----------------------------------------------------------------------------------------------------------------------------
// API

/** @returns {Object} MediaAttachment z přílohy příspěvku */
export const mediaEntity = function ( /** @type {Object} */ attachment, /** @type {String} */ id )
{

	/** @type {Object} */
	const size = attachment.width && attachment.height ? { width: attachment.width, height: attachment.height, size: `${ attachment.width }x${ attachment.height }`, aspect: attachment.width / attachment.height } : {};

	/** @type {Object} */
	const original = { ...size, ...attachment.duration ? { duration: attachment.duration } : {} };

	/** @type {Number[]|null} */
	const focus = focusPair( attachment.focus );

	return {
		id,
		type: attachment.type,
		url: attachment.url,
		preview_url: attachment.preview || null,
		remote_url: attachment.url,
		preview_remote_url: null,
		text_url: null,
		meta: {
			...focus ? { focus: { x: focus[ 0 ], y: focus[ 1 ] } } : {},
			...Object.keys( original ).length ? { original } : {},
			...size.width ? { small: size } : {},
		},
		description: attachment.description || null,
		blurhash: attachment.blurhash || null,
	};
};

/** @returns {Object} MediaAttachment nahraného souboru */
export const rowEntity = ( /** @type {Object} */ context, /** @type {Object} */ row ) => mediaEntity( attachmentOfRow( context.config, row ), String( row.id ) );

/** @returns {Promise<Response>} POST v1/media, v2/media */
export const handleUpload = async function ( /** @type {Object} */ { context, request } )
{
	const { env, db, now } = context;

	/** @type {Object|null} */
	const bucket = bucketOf( env );

	if ( !bucket ) {
		throw new ApiError( 422, 'Web nemá úložiště pro soubory (bucket R2) – ve WordPressu zapněte přijímání souborů nebo publikování z aplikací (Micropub) a web znovu nasaďte.' );
	}

	/** @type {Number} */
	const limit = LIMITS.VIDEO_BYTES + MULTIPART_OVERHEAD;

	/** @type {Number} */
	const declared = Number( request.headers.get( 'Content-Length' ) ?? NaN );

	/** @type {Uint8Array|null} se známou délkou najednou (bez kopie po kouscích) */
	const body = declared <= limit ? new Uint8Array( await request.arrayBuffer() ) : await limitedBytes( request, limit );

	if ( body === null || body.length > limit ) {
		throw new ApiError( 413, `Soubor je větší než ${ LIMITS.VIDEO_BYTES / 1000000 } MB.` );
	}

	/** @type {Object[]} */
	const parts = multipartOf( body, request.headers.get( 'Content-Type' ) ?? '' );

	/** @type {Object|undefined} */
	const file = parts.find( ( part ) => part.name === 'file' );

	/** @type {String} */
	const contentType = file ? contentTypeOf( file.bytes, file.contentType ) : '';

	if ( contentType === '' ) {
		throw new ApiError( 422, file ? 'Tenhle typ souboru web neumí – pošlete obrázek JPEG, PNG, GIF nebo WebP, video MP4, MOV nebo WebM, nebo zvuk.' : 'V požadavku chybí soubor (file).' );
	}

	const { type, extension } = TYPES[ contentType ];

	if ( type === 'image' && file.bytes.length > LIMITS.IMAGE_BYTES ) {
		throw new ApiError( 422, `Obrázek je větší než ${ LIMITS.IMAGE_BYTES / 1000000 } MB.` );
	}

	/** @type {Object} */
	let media;

	try {
		media = prepareMedia( file.bytes, contentType );
	} catch ( error ) {
		console.warn( `Nahraný soubor (${ contentType }): ${ error?.message ?? error }` );
		throw new ApiError( 422, 'Soubor je poškozený.' );
	}
	if ( media.width * media.height > LIMITS.PIXELS ) {
		throw new ApiError( 422, 'Obrázek má moc velké rozměry – nejvýš 33 megapixelů.' );
	}

	/** @returns {String} textové pole formuláře */
	const field = ( /** @type {String} */ name ) => {

		/** @type {Object|undefined} */
		const part = parts.find( ( item ) => item.name === name && !item.file );

		return part ? new TextDecoder().decode( part.bytes ) : '';
	};

	/** @type {String} */
	const uuid = crypto.randomUUID();

	/** @type {Object} */
	const row = {
		id: now * 1000000 + crypto.getRandomValues( new Uint32Array( 1 ) )[ 0 ] % 1000000,
		file: `${ uuid }.${ extension }`,
		type,
		content_type: contentType,
		width: media.width,
		height: media.height,
		duration: media.duration,
		description: descriptionOf( field( 'description' ) ),
		focus: focusOf( field( 'focus' ) ),
	};

	/** @type {Object} */
	const limits = limitsOf( env );

	/** @type {Object|null} */
	let reservation = null;

	if ( isQuotaActive( limits ) ) {
		try {
			reservation = await reserveUpload( { db, bucket, limits, bytes: media.bytes.length, time: now, id: uuid } );
		} catch ( error ) {
			if ( error instanceof QuotaExceededError ) {
				throw new ApiError( 422, 'Úložiště webu pro soubory je plné nebo vyčerpalo měsíční limit.' );
			}
			if ( error instanceof QuotaUnavailableError ) {
				throw new ApiError( 503, 'Kvótu úložiště teď nejde ověřit – zkuste to za chvíli.' );
			}
			throw error;
		}
	}
	try {
		await bucket.put( KEY_PREFIX + row.file, media.bytes, { httpMetadata: { contentType }, customMetadata: { source: 'mastodon' } } );
	} catch ( error ) {
		console.error( error );
		if ( reservation ) {
			await releaseUpload( db, reservation ).catch( ( releaseError ) => console.error( releaseError ) );
		}
		throw new ApiError( 503, 'Soubor se nepodařilo uložit do R2 – zkuste to později.' );
	}
	if ( reservation ) {
		await commitUpload( db, reservation, media.bytes.length ).catch( ( error ) => console.error( 'Kvóta: soubor se nezapočítal', error ) );
	}
	await db.prepare( 'INSERT INTO ap_media ( id, file, type, content_type, size, width, height, duration, description, focus, created_at ) VALUES ( ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 )' )
		.bind( row.id, row.file, row.type, row.content_type, media.bytes.length, row.width, row.height, row.duration, row.description, row.focus, now ).run();
	return json( rowEntity( context, row ) );
};

/** @returns {Promise<Response>} GET, PUT a DELETE v1/media/:id */
export const handleMediaItem = async function ( /** @type {Object} */ { context, request, parameters, match } )
{

	/** @type {Object|undefined} */
	const row = ( await findMedia( context, [ recordId( match[ 1 ] ) ?? 0 ] ) )[ 0 ];

	if ( !row ) {
		throw new ApiError( 404, 'Record not found' );
	}
	if ( request.method === 'DELETE' ) {
		if ( row.post !== '' ) {
			throw new ApiError( 422, 'Soubor je v příspěvku – smaže se s ním.' );
		}
		await removeMedia( context, [ row ] );
		return json( {} );
	}
	if ( request.method === 'PUT' ) {
		row.description = parameters.has( 'description' ) ? descriptionOf( parameters.get( 'description' ) ) : row.description;
		row.focus = parameters.has( 'focus' ) ? focusOf( parameters.get( 'focus' ) ) : row.focus;
		await context.db.prepare( 'UPDATE ap_media SET description = ?2, focus = ?3 WHERE id = ?1' ).bind( row.id, row.description, row.focus ).run();
	}
	return json( rowEntity( context, row ) );
};

// -----------------------------------------------------------------------------------------------------------------------------
// /api/activitypub/media/<soubor>

/** @returns {Object|null} { offset, length } z hlavičky Range (jeden úsek), null = celý soubor, offset -1 = mimo soubor */
const rangeOf = function ( /** @type {String|null} */ header, /** @type {Number} */ size )
{

	/** @type {RegExpExecArray|null} */
	const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec( header ?? '' );

	if ( !match || ( match[ 1 ] === '' && match[ 2 ] === '' ) ) {
		return null;
	}

	/** @type {Number} */
	const start = match[ 1 ] === '' ? Math.max( 0, size - Number( match[ 2 ] ) ) : Number( match[ 1 ] );

	/** @type {Number} */
	const end = match[ 1 ] === '' || match[ 2 ] === '' ? size - 1 : Math.min( size - 1, Number( match[ 2 ] ) );

	return start > end ? { offset: -1, length: 0 } : { offset: start, length: end - start + 1 };
};

/**
* GET /api/activitypub/media/<soubor> – adresa je náhodná a veřejná (i u příspěvku jen pro sledující – jako u Mastodonu).
*
* @param {Object} event kontext Pages Function ({ request, env, params: { file } })
* @returns {Promise<Response>}
*/
export const handleMediaFileRequest = async function ( event, /** @type {Object} */ options = {} )
{
	const { request, env, params } = event;

	if ( !createContext( event, options ) ) {
		return notConfiguredResponse();
	}

	/** @type {Object} */
	const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

	if ( request.method !== 'GET' && request.method !== 'HEAD' ) {
		return new Response( null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } } );
	}

	/** @type {String} */
	const name = String( [ params?.file ?? '' ].flat()[ 0 ] ?? '' );

	/** @type {Object|null} */
	const bucket = bucketOf( env );

	/** @type {Object|null} */
	const head = FILE_PATTERN.test( name ) && bucket ? await bucket.head( KEY_PREFIX + name ) : null;

	/** @returns {Response} */
	const missing = () => new Response( 'Soubor neexistuje.\n', { status: 404, headers: { ...headers, 'Content-Type': 'text/plain; charset=UTF-8' } } );

	if ( !head ) {
		return missing();
	}

	/** @type {Object|null} */
	const range = request.method === 'GET' ? rangeOf( request.headers.get( 'Range' ), head.size ) : null;

	if ( range?.offset === -1 ) {
		return new Response( null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${ head.size }` } } );
	}

	/** @type {String} */
	const contentType = String( head.httpMetadata?.contentType ?? '' );

	/** @type {Object} */
	const fileHeaders = {
		'Access-Control-Allow-Origin': '*',
		'Content-Type': TYPES[ contentType ] ? contentType : 'application/octet-stream',
		'Accept-Ranges': 'bytes',
		'Cache-Control': 'public, max-age=31536000, immutable',
		'X-Content-Type-Options': 'nosniff',
		'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
		'Cross-Origin-Resource-Policy': 'cross-origin',
		...head.httpEtag ? { ETag: head.httpEtag } : {},
	};

	if ( head.httpEtag && request.headers.get( 'If-None-Match' ) === head.httpEtag ) {
		return new Response( null, { status: 304, headers: fileHeaders } );
	}

	/** @type {Object|null} */
	const object = request.method === 'GET' ? await bucket.get( KEY_PREFIX + name, range ? { range } : {} ) : null;

	if ( request.method === 'GET' && !object ) {
		return missing();
	}
	return new Response( object?.body ?? null, {
		status: range ? 206 : 200,
		headers: { ...fileHeaders, 'Content-Length': String( range ? range.length : head.size ), ...range ? { 'Content-Range': `bytes ${ range.offset }-${ range.offset + range.length - 1 }/${ head.size }` } : {} },
	} );
};
