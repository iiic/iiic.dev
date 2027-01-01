/**
* [2026-12-31] Hlídač neporušenosti webu (WAICT): ověří, že na živém webu je pořád to, co z tohoto repozitáře nasadil workflow
* site-checks.yml. Kontrola živého webu (live-check.mjs) běží jen po nasazení, pozdější změny si nevšimne. Prohlížeč s WAICT
* pozná vyměněný soubor, ale ne ten, ke kterému někdo na hostingu vyměnil i manifest. Repozitář na GitHubu je od hostingu
* oddělený, proto se web porovnává s ním.
* Spouští ho workflow .github/workflows/waict-watch.yml každé 4 hodiny, po nasazení a ručně. Jen čte (GET), nic nemění.
*
* Co ověří při každém běhu:
* - hlavička Integrity-Policy-WAICT-v1, manifest, na který ukazuje, a /.well-known/waict-enroll,
* - úvodní stránka a stránky s vlastním pravidlem (WordPress, Nástroje → WAICT; v _headers mají svůj blok), všechno, co načítají,
*   a service worker,
* - část ostatních souborů: skripty a styly se vystřídají za den, stránky, obrázky a zbytek za týden (isInTurn()). Celý web
*   naráz ne, protože stažené stránky Cloudflare počítá do návštěvnosti.
* U toho, co nesedí, podle historie repozitáře odliší jinou verzi webu od obsahu, který v repozitáři nikdy nebyl. Stránka
* s kontrolou HTML (mode-document) musí být stejná jako v commitu do posledního bajtu.
*
* Nasazený commit = poslední úspěšný běh site-checks.yml na výchozí větvi. Když se právě nasazuje, neudělá nic, web ověří běh
* po nasazení.
* Co nesedí, zkusí znovu (nejvýš ROUNDS× po PAUSE_MS). Chyba = kód 1 (workflow skončí chybou a GitHub pošle e-mail).
* Pro zápis do veřejného protokolu Sigstore předá další úloze workflow adresu a otisk manifestu (GITHUB_OUTPUT), jen když je
* web v pořádku, manifest v protokolu ještě není, repozitář je veřejný a zápis je zapnutý (WAICT_RECORD v .github/hosting.env).
*
*   node .site-checks/waict-watch.mjs                proti poslednímu commitu tohoto klonu
*   node .site-checks/waict-watch.mjs --no-wait      jen jeden pokus
*   node .site-checks/waict-watch.mjs --all          celý web, ne jen část
*   node .site-checks/waict-watch.mjs --origin=https://localhost:8443     jiná adresa se stejným webem
*
* Testy: .site-checks/waict-watch.test.mjs. Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/),
* upravovat ho ve šabloně.
*/

import { createHash } from 'node:crypto';
import { appendFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
	BLOCKED, ERROR, INFO, LIMITS, NOTICE, PAUSE_MS, ROUNDS, WAICT_DOCUMENT, WAICT_ENFORCE, WAICT_HEADER, WARNING,
	alterationOf, assetsOf, comparable, download, expectedHeaders, fileOf, firstDifference, gitIn, inParallel, isBlocked, isPublic, loadPath, parseHeaders, pathOf, plural, printReport, sameContent, wait, waictPolicy, waictProblems,
} from './live-check.mjs';
import { readRepository } from './tls-check.mjs';

export const PAUSE_BETWEEN_RUNS = 4 * 60 * 60 * 1000; // ms, jak často běží waict-watch.yml
const RUNS = { day: 6, week: 42 }; // plánovaných běhů
const CODE = /\.(?:js|mjs|css|wasm)$/; // soubory, které se zkontrolují každý den
const VERSIONS = 30; // kolik posledních verzí souboru se projde při hledání té, která je na webu

const TITLE = 'Hlídač neporušenosti webu (WAICT)';
const DEPLOYMENT = 'site-checks.yml'; // workflow, který web nasazuje
const ENROLL = '.well-known/waict-enroll'; // \FUNCTIONS\WAICT\enrollFile() šablony
const NOT_FOUND = '404.html';
const SERVICE_WORKER = 'sw.js';
const USER_AGENT = 'ddt-waict-watch/1.0';
const ROOT = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

const SAME = 'same'; // stejné jako v nasazeném commitu
const NEWER = 'newer'; // stejné jako v posledním commitu, který přes site-checks.yml (zatím) neprošel

const isPage = ( file ) => file.endsWith( '.html' );
const lines = ( buffer, separator = '\n' ) => ( buffer?.toString() ?? '' ).split( separator ).filter( Boolean );

export function isInTurn( file, time ) // je v tomhle běhu na řadě? O pořadí rozhoduje jen název, takže s ním nehnou soubory, které přibudou nebo zmizí
{
	const runs = CODE.test( file ) ? RUNS.day : RUNS.week;
	return createHash( 'sha256' ).update( file ).digest().readUInt32BE() % runs === Math.floor( time / PAUSE_BETWEEN_RUNS ) % runs;
}

async function lastDeployment( request, branch ) // → { commit, running } podle běhů DEPLOYMENT, null = GitHub neodpověděl
{
	const found = ( await request( `/actions/workflows/${ DEPLOYMENT }/runs?branch=${ encodeURIComponent( branch ) }&per_page=20` ) )?.workflow_runs;
	const runs = found?.filter( ( entry ) => entry.event !== 'pull_request' ).sort( ( a, b ) => Date.parse( b.run_started_at ) - Date.parse( a.run_started_at ) ); // i znovu spuštěný starší běh (Re-run) web nasadí
	return runs ? { commit: runs.find( ( entry ) => entry.conclusion === 'success' )?.head_sha ?? null, running: runs.length > 0 && runs[ 0 ].status !== 'completed' } : null;
}

export async function run( {
	argv = process.argv.slice( 2 ),
	env = process.env,
	root = ROOT,
	fetch: fetchImpl = fetch,
	git = gitIn( root ),
	sleep = wait,
	output = console.log,
	now = Date.now,
} = {} )
{
	const github = !!env.GITHUB_ACTIONS;
	const started = now();
	const items = [];
	const add = ( level, check, message ) => items.push( { level, check, message } );
	const nothing = ( reason ) => {
		output( `${ github ? `::notice title=${ TITLE }::` : '' }Není co hlídat: ${ reason }.` );
		return 0;
	};
	let requests = 0;
	const load = ( address ) => {
		requests++;
		return download( fetchImpl, address, { 'User-Agent': USER_AGENT } );
	};
	const request = async ( path ) => { // rozhraní GitHubu pro tento repozitář, null = neodpovědělo
		const answer = await download( fetchImpl, `${ env.GITHUB_API_URL }/repos/${ env.GITHUB_REPOSITORY }${ path }`, { Accept: 'application/vnd.github+json', Authorization: `Bearer ${ env.GITHUB_TOKEN }`, 'User-Agent': USER_AGENT, 'X-GitHub-Api-Version': '2022-11-28' } );
		try {
			return answer.status === 200 ? JSON.parse( answer.body.toString() ) : null;
		} catch {
			return null;
		}
	};

	/* --- co má na webu být --- */

	const { hosts, hosting } = readRepository( root );
	const web = hosts.find( ( entry ) => entry.role === 'web' );
	if ( !web ) {
		return nothing( 'repozitář nemá soubor CNAME s vlastní doménou' );
	}
	const site = `https://${ web.host }`; // podle ní jsou adresy v _headers i v manifestu
	const origin = new URL( argv.find( ( argument ) => argument.startsWith( '--origin=' ) )?.slice( '--origin='.length ) || site ).origin;
	const head = lines( git( 'rev-parse', 'HEAD' ) )[ 0 ];
	const isKnown = ( commit ) => !!commit && git( 'cat-file', '-e', `${ commit }^{commit}` ) !== null;
	let deployed = env.NASAZENY_COMMIT; // běh po nasazení ho zná z události, ostatní se zeptají GitHubu
	if ( github && !deployed ) {
		const last = await lastDeployment( request, env.VETEV );
		if ( last?.running ) {
			return nothing( 'právě se nasazuje nová verze, web ověří běh po jejím nasazení' );
		}
		deployed = last?.commit;
	}
	const commit = isKnown( deployed ) ? deployed : head;
	if ( github && commit !== deployed ) {
		add( NOTICE, 'Nasazený commit', 'nejde zjistit, web se porovnává s posledním commitem' );
	}

	const contents = new Map();
	const own = ( file, from = commit ) => { // soubor z commitu, null = není v něm
		const name = `${ from }:${ file }`;
		if ( !contents.has( name ) ) {
			contents.set( name, git( 'cat-file', 'blob', name ) );
		}
		return contents.get( name );
	};
	const expectedPolicy = ( path, from = commit ) => {
		const values = expectedHeaders( parseHeaders( own( '_headers', from )?.toString() ?? '' ), new URL( site + path ) );
		return waictPolicy( values.filter( ( [ name ] ) => name === WAICT_HEADER ).map( ( [ , value ] ) => value ).join( ', ' ) );
	};
	const rules = parseHeaders( own( '_headers' )?.toString() ?? '' );
	const manifestAddress = rules.flatMap( ( rule ) => rule.set ).filter( ( [ name ] ) => name === WAICT_HEADER ).map( ( [ , value ] ) => waictPolicy( value )?.manifest ).find( Boolean ); // celá doména má jeden
	if ( !manifestAddress ) {
		return nothing( `commit ${ commit.slice( 0, 7 ) }, který je na webu, hlavičku ${ WAICT_HEADER } nemá` );
	}
	const manifestFile = fileOf( new URL( manifestAddress, site ).pathname );

	/* --- co se stáhne --- */

	const all = argv.includes( '--all' );
	const committed = lines( git( 'ls-tree', '-r', '-z', '--name-only', commit ), '\0' );
	const composed = new Set( committed.map( ( file ) => /^functions\/([^/]+)\//.exec( file )?.[ 1 ] ).filter( ( name ) => name && ![ '_lib', 'api' ].includes( name ) ) ); // stránky, které skládá Pages Function, se od souboru liší
	const files = new Set( committed.filter( ( file ) => isPublic( file ) && file !== NOT_FOUND && !composed.has( file.split( '/' )[ 0 ] ) ) );
	const ruled = rules // stránky s vlastním pravidlem: blok s jejich úplnou adresou, který hlavičku nastavuje nebo ruší
		.filter( ( { pattern, set, unset } ) => pattern.startsWith( `${ site }/` ) && !pattern.includes( '*' ) && ( unset.includes( WAICT_HEADER.toLowerCase() ) || set.some( ( [ name ] ) => name === WAICT_HEADER ) ) )
		.map( ( { pattern } ) => fileOf( pattern.slice( site.length ) ) ).filter( ( file ) => files.has( file ) ).map( pathOf );
	const targets = new Map(); // adresa → { group, path, file, answer, state }
	const target = ( group, path, file = fileOf( path.split( '?' )[ 0 ] ) ) => {
		if ( !targets.has( path ) ) {
			targets.set( path, { group, path, file, state: null } );
		}
	};
	const GROUPS = { home: 'Úvodní stránka a hlavička', pages: 'Stránky s vlastním pravidlem', manifest: 'Manifest', enroll: 'waict-enroll', assets: 'Soubory úvodní stránky a service worker', rest: 'Ostatní stránky a soubory' };
	target( GROUPS.home, '/' );
	ruled.forEach( ( path ) => target( GROUPS.pages, path ) ); // úvodní stránka zůstane ve své skupině
	if ( ruled.some( ( path ) => path !== '/' ) ) {
		GROUPS.assets = 'Soubory těchto stránek a service worker';
	}
	target( GROUPS.manifest, pathOf( manifestFile ), manifestFile );
	target( GROUPS.enroll, pathOf( ENROLL ), ENROLL );
	[ ...[ ...new Set( [ '/', ...ruled ] ) ].flatMap( ( path ) => assetsOf( own( fileOf( path ) )?.toString() ?? '', site + path ) ), pathOf( SERVICE_WORKER ) ].filter( ( path ) => files.has( fileOf( path.split( '?' )[ 0 ] ) ) ).forEach( ( path ) => target( GROUPS.assets, path ) );
	[ ...files ].filter( ( file ) => all || isInTurn( file, started ) ).forEach( ( file ) => target( GROUPS.rest, pathOf( file ), file ) );
	const entries = [ ...targets.values() ];

	/* --- porovnání --- */

	const livePolicy = ( { answer } ) => waictPolicy( answer.headers.get( WAICT_HEADER ) );
	const matches = ( entry, from ) => {
		const { path, file, answer } = entry;
		const expected = own( file, from );
		if ( expected === null ) {
			return answer.status === 404;
		}
		return answer.status === 200 && sameContent( file, answer.body, expected ) && ( !isPage( file ) || isDeepStrictEqual( livePolicy( entry ), expectedPolicy( path, from ) ) );
	};
	const inspect = async ( entry ) => {
		entry.answer = await loadPath( load, origin, entry.path );
		entry.state = matches( entry, commit ) ? SAME : head !== commit && matches( entry, head ) ? NEWER : null;
	};
	const named = ( line ) => { // „a1b2c3d 2026-12-24“ z git log
		const [ hash, date ] = line.split( ' ' );
		return `commitu ${ hash } (${ date.split( '-' ).reverse().map( Number ).join( '. ' ) })`;
	};
	const history = ( file, option, from = 'HEAD' ) => lines( git( '--literal-pathspecs', 'log', '--format=%h %cs', option, from, '--', file ) );
	const problemOf = ( entry ) => { // proč záznam nesedí → { reason, detail }
		const { path, file, answer } = entry;
		const expected = own( file );
		if ( answer.failure || isBlocked( answer ) ) {
			return { reason: answer.failure ?? BLOCKED };
		}
		if ( expected === null ) {
			return { reason: answer.status === 200 ? 'na webu je, ale v repozitáři není' : `odpověď ${ answer.status } místo 404` };
		}
		if ( answer.status !== 200 ) {
			return { reason: answer.status >= 300 && answer.status < 400 ? `přesměrovává na ${ answer.headers.get( 'location' ) }` : `odpověď ${ answer.status } místo 200` };
		}
		if ( !sameContent( file, answer.body, expected ) ) {
			const version = history( file, `--max-count=${ VERSIONS }` ).find( ( line ) => {
				const content = own( file, line.split( ' ' )[ 0 ] );
				return content && sameContent( file, answer.body, content );
			} );
			return version ? { reason: `jiná verze, z ${ named( version ) }` } : {
				reason: 'obsah, který v repozitáři nikdy nebyl',
				detail: isPage( file ) ? firstDifference( comparable( answer.body.toString() ), comparable( expected.toString() ) ) : `na webu ${ answer.body.length } B, v commitu ${ expected.length } B`,
			};
		}
		const live = livePolicy( entry ) ?? {};
		const wanted = expectedPolicy( path ) ?? {};
		if ( !live.manifest ) {
			return { reason: `chybí hlavička ${ WAICT_HEADER }, takže prohlížeče nic nekontrolují` };
		}
		if ( live.manifest !== wanted.manifest ) {
			const [ version ] = URL.canParse( live.manifest, site ) ? history( fileOf( new URL( live.manifest, site ).pathname ), '--diff-filter=A' ) : [];
			return { reason: `hlavička ukazuje na manifest${ version ? ` z ${ named( version ) }` : ', který v repozitáři nikdy nebyl' }`, detail: live.manifest };
		}
		const changed = [ ...new Set( [ ...Object.keys( live ), ...Object.keys( wanted ) ] ) ].filter( ( key ) => live[ key ] !== wanted[ key ] );
		return { reason: 'hlavička má jiné volby než v commitu', detail: changed.map( ( key ) => `${ key }: na webu ${ live[ key ] ?? 'není' }, v commitu ${ wanted[ key ] ?? 'není' }` ).join( '; ' ) };
	};

	/* --- pokusy --- */

	const [ home ] = entries;
	const rounds = argv.includes( '--no-wait' ) ? 1 : ROUNDS;
	for ( let round = 1; round <= rounds; round++ ) {
		const pending = entries.filter( ( entry ) => !entry.state );
		if ( !pending.length ) {
			break;
		}
		if ( round > 1 ) {
			output( `Ještě nesedí: ${ pending.length } – další pokus za ${ PAUSE_MS / 1000 } s (${ round }/${ rounds }).` );
			await sleep( PAUSE_MS );
		}
		await inParallel( pending.filter( ( entry ) => entry === home ), inspect );
		if ( isBlocked( home.answer ) ) {
			break; // ochrana Cloudflare by zastavila i ostatní požadavky
		}
		await inParallel( pending.filter( ( entry ) => entry !== home ), inspect );
	}

	/* --- výsledek --- */

	const answered = entries.filter( ( entry ) => entry.answer );
	const sourceOf = ( entry ) => entry.state === NEWER ? head : commit;
	const additions = new Map(); // nálezy ve stránkách, které porovnání s commitem uznalo → { level, check, text, paths }
	const note = ( level, check, text, path ) => {
		const key = `${ check }: ${ text }`;
		additions.set( key, { level, check, text, paths: [ ...( additions.get( key )?.paths ?? [] ), decodeURI( path ) ] } );
	};
	for ( const entry of answered.filter( ( item ) => item.state && isPage( item.file ) && item.answer.status === 200 ) ) {
		const { group, path, file, answer } = entry;
		const alteration = alterationOf( file, answer.body, own( file, sourceOf( entry ) ), expectedPolicy( path, sourceOf( entry ) )?.[ WAICT_DOCUMENT ] );
		if ( alteration ) {
			entry.isAltered = true;
			note( alteration.level, group, alteration.text, path );
		}
	}
	const confirmed = ( entry ) => { // odkdy je stránka s vlastním pravidlem stejná a její otisk
		const { path, file, answer } = entry;
		const [ change ] = history( file, '--max-count=1', sourceOf( entry ) );
		const isIdentical = answer.body.equals( own( file, sourceOf( entry ) ) ); // s nonce přijde pokaždé trochu jiná
		return `${ decodeURI( path ) } beze změny${ change ? ` od ${ named( change ) }` : '' }${ isIdentical ? `, SHA-256 ${ createHash( 'sha256' ).update( answer.body ).digest( 'hex' ) }` : '' }`;
	};
	for ( const group of Object.values( GROUPS ) ) {
		const members = answered.filter( ( entry ) => entry.group === group );
		const problems = members.filter( ( entry ) => !entry.state ).map( ( entry ) => ( { entry, ...problemOf( entry ) } ) );
		for ( const reason of new Set( problems.map( ( problem ) => problem.reason ) ) ) {
			const same = problems.filter( ( problem ) => problem.reason === reason );
			const names = same.slice( 0, LIMITS.listed ).map( ( { entry } ) => decodeURI( entry.path ) ).join( ', ' );
			const more = same.length > LIMITS.listed ? ` a další (${ same.length - LIMITS.listed })` : '';
			const detail = same.find( ( problem ) => problem.detail )?.detail;
			add( ERROR, group, reason === BLOCKED ? reason : `${ reason }: ${ names }${ more }${ detail ? ` (${ detail })` : '' }` );
		}
		const fine = members.filter( ( entry ) => entry.state && !entry.isAltered );
		if ( group === GROUPS.pages ) {
			fine.forEach( ( entry ) => add( INFO, group, confirmed( entry ) ) );
		} else if ( fine.length && !problems.length ) {
			const scope = group === GROUPS.rest ? all ? ', celý web' : ' (skripty a styly se vystřídají za den, zbytek za týden)' : '';
			add( INFO, group, fine.length === 1 && !scope ? `v pořádku: ${ decodeURI( fine[ 0 ].path ) }` : `${ fine.length } v pořádku${ scope }` );
		}
	}
	const newer = answered.filter( ( entry ) => entry.state === NEWER );
	if ( newer.length ) {
		add( WARNING, 'Verze webu', `na webu je novější commit ${ head.slice( 0, 7 ) }, i když workflow ${ DEPLOYMENT } naposledy nasadil ${ commit.slice( 0, 7 ) }. Nasadil ho jiný proces, třeba propojení Cloudflare Pages s repozitářem? ${ plural( newer.length, 'rozdíl', 'rozdíly', 'rozdílů' ) }, např. ${ decodeURI( newer[ 0 ].path ) }` );
	}

	let manifest = null;
	try {
		manifest = JSON.parse( own( manifestFile ).toString().split( '\n' ).slice( 0, -2 ).join( '\n' ) );
	} catch {
		// vadný nebo chybějící manifest hlásí check-site.php
	}
	for ( const entry of answered.filter( ( item ) => manifest && isPage( item.file ) && item.answer.status === 200 ) ) {
		const policy = livePolicy( entry );
		for ( const { category, text } of policy?.manifest === manifestAddress ? waictProblems( entry.answer.body.toString(), site + entry.path, policy, manifest ) : [] ) { // co do stránky přidal až server (sameContent() skripty od Cloudflare přeskakuje)
			note( policy[ category ] === WAICT_ENFORCE ? ERROR : WARNING, 'Kód navíc', `${ text } v manifestu není (${ category }=${ policy[ category ] })`, entry.path );
		}
	}
	additions.forEach( ( { level, check, text, paths } ) => add( level, check, `${ text }: ${ paths.slice( 0, LIMITS.listed ).join( ', ' ) }` ) );

	const errors = items.filter( ( item ) => item.level === ERROR );
	if ( errors.length ) {
		const last = github ? await lastDeployment( request, env.VETEV ) : null;
		if ( last?.running || ( last?.commit && last.commit !== commit ) ) {
			errors.forEach( ( item ) => { item.level = WARNING; } );
			add( NOTICE, 'Nasazený commit', 'během kontroly se začala nasazovat jiná verze – web ověří běh po jejím nasazení' );
		} else {
			add( NOTICE, 'Co s tím', `postup je v .site-checks/README.md, sekce „${ TITLE }“` );
		}
	}

	/* --- zápis do protokolu Sigstore (další úloha workflow) --- */

	const isManifestLive = targets.get( pathOf( manifestFile ) ).state === SAME;
	if ( github && !errors.length && isManifestLive ) {
		const name = 'Protokol Sigstore';
		const address = `${ site }${ pathOf( manifestFile ) }`;
		const digest = `sha256:${ createHash( 'sha256' ).update( own( manifestFile ) ).digest( 'hex' ) }`;
		const repository = hosting.WAICT_RECORD === 'true' ? await request( '' ) : null;
		const records = repository?.private === false ? ( await request( `/attestations/${ digest }` ) )?.attestations : null;
		if ( hosting.WAICT_RECORD !== 'true' ) {
			add( INFO, name, 'zápis je vypnutý (WordPress, Nástroje → WAICT)' );
		} else if ( repository?.private ) {
			add( NOTICE, name, 'nic se nezapisuje, protože repozitář není veřejný' );
		} else if ( !Array.isArray( records ) ) {
			add( WARNING, name, 'GitHub neodpověděl, jestli je manifest zapsaný – zkusí to další běh' );
		} else if ( records.length ) {
			add( INFO, name, 'otisk manifestu je zapsaný' );
		} else {
			add( INFO, name, 'otisk manifestu ještě zapsaný není, zapíše ho další úloha' );
			appendFileSync( env.GITHUB_OUTPUT, `record=true\nname=${ address }\ndigest=${ digest }\n` );
		}
	}

	printReport( items, {
		title: TITLE,
		header: `${ origin }/, commit ${ commit.slice( 0, 7 ) }, ${ plural( requests, 'požadavek', 'požadavky', 'požadavků' ) } za ${ Math.round( ( now() - started ) / 1000 ) } s`,
		github,
		output,
		summaryFile: env.GITHUB_STEP_SUMMARY,
	} );
	return items.some( ( item ) => item.level === ERROR ) ? 1 : 0;
}

const isMain = ( () => {
	try {
		return !!process.argv[ 1 ] && realpathSync( process.argv[ 1 ] ) === realpathSync( fileURLToPath( import.meta.url ) );
	} catch {
		return false;
	}
} )();
if ( isMain ) {
	process.exitCode = await run();
}
