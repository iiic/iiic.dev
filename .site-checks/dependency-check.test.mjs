/**
* [2026-12-25] Testy kontroly zranitelností závislostí (.site-checks/dependency-check.mjs) bez internetu: porovnání verzí
* a rozsahů, čtení zámků npm a Composeru, workflows, hlaviček pluginů a skriptů jádra WordPressu, rozpoznání knihoven
* podle Retire.js, převod záznamů databází, výjimky a celý běh nad dočasným repozitářem s podstrčenými odpověďmi služeb.
*
* Spouští ho workflow .github/workflows/dependency-check.yml před kontrolou a .site-checks/check-site.php (kontrola
* „testy-api“). Ručně: cd .site-checks && node --test dependency-check.test.mjs
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/), upravovat ho ve šabloně.
*/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	ERROR, WARNING, USED, CORE, DEVELOPMENT,
	compareVersions, affectedRange, resolveActionVersion, parseTags, npmLockPackages, composerPackages, workflowDependencies,
	goModule, wordpressHeader, coreScripts, compileRetire, detectLibraries, ownMatcher, fromOsv, fromRetire, fromWpVulnerability,
	mergeFindings, levelOf, parseIgnore, isIgnored, run,
} from './dependency-check.mjs';

const NOW = new Date( '2026-12-25T10:00:00Z' );
const COMMIT_A = 'a'.repeat( 40 );
const COMMIT_B = 'b'.repeat( 40 );

test( 'porovnání verzí', () => {
	assert.ok( compareVersions( '1.10.0', '1.9.9' ) > 0 );
	assert.ok( compareVersions( 'v2.0', '2.0.0' ) === 0 );
	assert.ok( compareVersions( '2.0.0-beta.2', '2.0.0' ) < 0 );
	assert.ok( compareVersions( '2.0.0-beta.10', '2.0.0-beta.2' ) > 0 );
	assert.ok( compareVersions( '1.2.3+sestaveni', '1.2.3' ) === 0 );
	assert.ok( compareVersions( '7.2', '7.1.5' ) > 0 );
} );

test( 'rozsahy verzí OSV', () => {
	const range = ( ...events ) => ( { ranges: [ { type: 'ECOSYSTEM', events } ] } );
	const affected = range( { introduced: '0' }, { fixed: '1.2.0' }, { introduced: '2.0.0' }, { fixed: '2.3.1' } );
	assert.deepEqual( affectedRange( '1.1.9', affected ), { fixed: '1.2.0' } );
	assert.equal( affectedRange( '1.2.0', affected ), null );
	assert.deepEqual( affectedRange( '2.3.0', affected ), { fixed: '2.3.1' } );
	assert.equal( affectedRange( '2.3.1', affected ), null );
	assert.deepEqual( affectedRange( '3.0.0', range( { introduced: '2.25.0' } ) ), { fixed: null } );
	assert.equal( affectedRange( '1.0.1', range( { introduced: '0' }, { last_affected: '1.0.0' } ) ), null );
	assert.deepEqual( affectedRange( '1.0.0', range( { introduced: '0' }, { last_affected: '1.0.0' } ) ), { fixed: null } );
	assert.deepEqual( affectedRange( '1.0.0', { versions: [ '1.0.0' ] } ), { fixed: null } );

	const lastKnown = ( introduced, last ) => ( { ...range( { introduced } ), database_specific: { last_known_affected_version_range: last } } );
	assert.deepEqual( affectedRange( '2.27.0', lastKnown( '2.26.11', '< 3.0.0' ) ), { fixed: null } );
	assert.equal( affectedRange( '3.0.0', lastKnown( '2.26.11', '< 3.0.0' ) ), null, 'github/codeql-action v4 a GHSA-vqf5-2xx6-9wfm' );
	assert.deepEqual( affectedRange( '1.2.3', lastKnown( '0', '<= 1.2.3' ) ), { fixed: null } );
	assert.equal( affectedRange( '1.2.4', lastKnown( '0', '<= 1.2.3' ) ), null );
	assert.deepEqual( affectedRange( '1.2.4', lastKnown( '0', 'neznámý tvar' ) ), { fixed: null }, 'nejasný rozsah se bere jako zranitelný' );
} );

test( 'verze akce GitHubu podle značky, commitu a větve', () => {
	const tags = parseTags( [
		`${ 'c'.repeat( 40 ) }\trefs/tags/v2`, `${ COMMIT_B }\trefs/tags/v2^{}`, // podepsaná značka: platí commit z řádku s ^{}
		`${ COMMIT_A }\trefs/tags/v2.9.0`, `${ COMMIT_B }\trefs/tags/v2.10.0`, `${ 'd'.repeat( 40 ) }\trefs/tags/v3`, `${ 'e'.repeat( 40 ) }\trefs/tags/v3.1.0`,
	].join( '\n' ) );
	assert.equal( tags.get( 'v2' ), COMMIT_B );
	assert.equal( resolveActionVersion( 'v2', tags ), '2.10.0' );
	assert.equal( resolveActionVersion( COMMIT_A, tags ), '2.9.0' );
	assert.equal( resolveActionVersion( 'v3', tags ), '3.1.0', 'značka v3 na jiném commitu než v3.1.0 – nejnovější 3.x' );
	assert.equal( resolveActionVersion( 'v1.2.3', new Map() ), '1.2.3' );
	assert.equal( resolveActionVersion( 'main', tags ), null );
	assert.equal( resolveActionVersion( 'f'.repeat( 40 ), tags ), null );
} );

test( 'zámek npm a Composeru', () => {
	const lock = { packages: {
		'': { version: '1.0.0' }, 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/@b/c': { version: '2.0.0', dev: true },
		'node_modules/prezdivka': { name: 'skutecny', version: '3.0.0' }, 'node_modules/odkaz': { link: true, resolved: 'slozka' },
	} };
	assert.deepEqual( npmLockPackages( lock, false ).map( ( { name, version, scope } ) => [ name, version, scope ] ), [ [ 'a', '1.0.0', USED ], [ '@b/c', '2.0.0', DEVELOPMENT ], [ 'skutecny', '3.0.0', USED ] ] );
	assert.equal( npmLockPackages( lock, true )[ 1 ].scope, USED );
	assert.deepEqual( composerPackages( { packages: [ { name: 'Tracy/Tracy', version: 'v2.5.2' }, { name: 'x/vetev', version: 'dev-master' } ], 'packages-dev': [ { name: 'x/dev', version: '1.0' } ] } ), [
		{ name: 'tracy/tracy', version: '2.5.2', scope: USED }, { name: 'x/dev', version: '1.0', scope: DEVELOPMENT },
	] );
	assert.deepEqual( composerPackages( [ { name: 'a/b', version: '1.0.0' } ] ).length, 1, 'installed.json Composeru 1 je samotné pole' );
	assert.equal( composerPackages( { packages: [ { name: 'a/b', version: '1.0.0' } ], 'dev-package-names': [ 'a/b' ] } )[ 0 ].scope, DEVELOPMENT );
} );

test( 'závislosti workflow', () => {
	const found = workflowDependencies( [
		'env:',
		'  NASTROJ: wrangler@4.168.0 # poznámka stara@1.0.0',
		"  GITLEAKS_VERSION: '8.30.1'",
		'jobs:',
		'      - uses: actions/checkout@v7',
		'        uses: "github/codeql-action/init@' + COMMIT_A + '" # v3.1.0',
		'    uses: ./.github/workflows/secret-scan.yml',
		'      # uses: stara/akce@v1',
		'        run: npx --yes @scope/nastroj@1.2.3-beta.1 --e-mail nekdo@example.com',
		'        run: curl -O "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/x.tar.gz"',
		'        run: curl -O https://github.com/a/b/releases/download/v${NEZNAMA}/x.tar.gz',
	].join( '\n' ) );
	assert.deepEqual( found.actions, [ { repository: 'actions/checkout', path: '', ref: 'v7', line: 5 }, { repository: 'github/codeql-action', path: '/init', ref: COMMIT_A, line: 6 } ] );
	assert.deepEqual( found.tools, [ { name: 'wrangler', version: '4.168.0', line: 2 }, { name: '@scope/nastroj', version: '1.2.3-beta.1', line: 9 } ] );
	assert.deepEqual( found.releases, [ { repository: 'gitleaks/gitleaks', version: '8.30.1', line: 10 }, { repository: 'a/b', version: null, line: 11 } ] );
	assert.equal( goModule( 'gitleaks/gitleaks', '8.30.1' ), 'github.com/gitleaks/gitleaks/v8' );
	assert.equal( goModule( 'a/b', '1.2.0' ), 'github.com/a/b' );
	assert.equal( goModule( 'FiloSottile/age', '1.4.0' ), 'filippo.io/age' );
} );

test( 've skutečných workflows repozitáře pozná každou cizí akci', () => {
	const directory = join( import.meta.dirname, '..', '.github', 'workflows' );
	for ( const file of readdirSync( directory ).filter( ( name ) => /\.ya?ml$/.test( name ) ) ) {
		const text = readFileSync( join( directory, file ), 'utf8' );
		const expected = text.split( '\n' ).filter( ( line ) => /^\s*(?:- )?uses: (?!\.\/)/.test( line ) ).length;
		assert.equal( workflowDependencies( text ).actions.length, expected, file );
	}
} );

test( 'hlavička pluginu a šablony', () => {
	assert.deepEqual( wordpressHeader( '<?php\n/**\n * Plugin Name:       Můj plugin\n * Version: 1.2.3\n * Author URI: https://example.com/\n * Update URI: false\n */' ), { name: 'Můj plugin', version: '1.2.3', updateUri: 'false', addresses: [ 'https://example.com/' ] } );
	assert.equal( wordpressHeader( '/*\r\nTheme Name: Vzhled\r\nVersion: 1.5\r\n*/' ).version, '1.5' );
	assert.equal( wordpressHeader( '<?php echo 1;' ), null );
} );

test( 'skripty jádra WordPressu', () => {
	const found = coreScripts( "\t\t'react' => array(),\n\t\t'react'                       => '18.3.1.1', // poznámka\n\t$scripts->add( 'jquery-core', \"/wp-includes/js/jquery/jquery$suffix.js\", array(), '3.7.1' );\n\t$scripts->add( 'wp-util', '/x.js', array(), false, 1 );\n\t$scripts->add( 'neznamy', '/x.js', array(), '1.0.0' );" );
	assert.deepEqual( found, [ { name: 'jquery', version: '3.7.1', line: 3 }, { name: 'react', version: '18.3.1', line: 2 } ] );
} );

test( 'rozpoznání knihovny podle Retire.js', () => {
	const libraries = compileRetire( RETIRE );
	assert.deepEqual( libraries.map( ( library ) => library.name ), [ 'knihovna', 'moment' ] );
	const detect = ( name, text ) => detectLibraries( name, text, libraries ).map( ( item ) => [ item.library.name, item.version ] );
	assert.deepEqual( detect( 'knihovna-1.2.3.min.js', '' ), [ [ 'knihovna', '1.2.3' ] ] );
	assert.deepEqual( detect( 'x.js', '/*! Knihovna v1.4.0 | MIT */' ), [ [ 'knihovna', '1.4.0' ] ] );
	assert.deepEqual( detect( 'x.js', 'obsah podle otisku' ), [ [ 'knihovna', '0.9.0' ] ] );
	assert.deepEqual( detect( 'x.js', 'const knihovna = 1;' ), [] );
	assert.equal( fromRetire( RETIRE.knihovna.vulnerabilities[ 0 ], '1.4.0' ), null );
	assert.equal( fromRetire( RETIRE.knihovna.vulnerabilities[ 0 ], '0.9.0' ), null, 'pod atOrAbove' );
	assert.deepEqual( fromRetire( RETIRE.knihovna.vulnerabilities[ 0 ], '1.2.3' ).ids, [ 'CVE-2026-0001', 'GHSA-aaaa-aaaa-aaaa' ] );
} );

test( 'vlastní kód podle adresy', () => {
	const isOwn = ownMatcher( [ 'example.cz' ], 'Autor' );
	assert.ok( isOwn( [ 'https://www.example.cz/plugin' ] ) );
	assert.ok( isOwn( [ undefined, 'git+https://github.com/autor/knihovna.git' ] ) );
	assert.ok( isOwn( [ 'git+ssh://git@github.com/autor/knihovna.git' ] ) );
	assert.ok( !isOwn( [ 'https://neexample.cz/', 'https://github.com/jiny/autor', '', null ] ) );
	assert.ok( !ownMatcher( [], '' )( [ 'https://github.com/' ] ) );
} );

test( 'záznamy WPVulnerability', () => {
	const record = ( operator ) => ( { uuid: 'u', name: 'x', operator, source: [ { id: 'abc', link: 'https://a.example/' }, { id: 'CVE-2026-1', link: 'https://b.example/', description: '[en] popis' } ], impact: { cvss3: { severity: 'critical' } } } );
	const finding = fromWpVulnerability( record( { max_version: '5.3.2', max_operator: 'lt' } ), '5.3.1' );
	assert.deepEqual( [ finding.ids[ 0 ], finding.severity, finding.fixed, finding.summary, finding.url ], [ 'CVE-2026-1', 'critical', '5.3.2', 'popis', 'https://b.example/' ] );
	assert.equal( fromWpVulnerability( record( { max_version: '5.3.2', max_operator: 'lt' } ), '5.3.2' ), null );
	assert.equal( fromWpVulnerability( record( { max_version: '5.3.2', max_operator: 'le' } ), '5.3.2' ).fixed, null );
	assert.equal( fromWpVulnerability( record( { min_version: '2.0', min_operator: 'ge', max_version: '3.0', max_operator: 'lt' } ), '1.9' ), null );
	assert.ok( fromWpVulnerability( { source: [], impact: [], uuid: 'jadro' }, '6.4.1' ), 'jádro nemá operator' );
} );

test( 'spojení nálezů a úroveň', () => {
	const finding = ( ids, severity, extra = {} ) => ( { ids, severity, fixed: null, malware: false, ...extra } );
	const merged = mergeFindings( [ finding( [ 'GHSA-1', 'CVE-1' ], 'low' ), null, finding( [ 'CVE-1' ], 'high', { fixed: '2.0' } ), finding( [ 'CVE-2' ], 'critical' ) ] );
	assert.deepEqual( merged.map( ( item ) => [ item.ids[ 0 ], item.severity, item.fixed ] ), [ [ 'CVE-2', 'critical', null ], [ 'GHSA-1', 'low', '2.0' ] ] );
	assert.equal( levelOf( finding( [], 'moderate' ), USED ), ERROR );
	assert.equal( levelOf( finding( [], null ), USED ), ERROR, 'bez závažnosti = střední' );
	assert.equal( levelOf( finding( [], 'low' ), USED ), WARNING );
	assert.equal( levelOf( finding( [], 'moderate' ), USED, 'high' ), WARNING );
	assert.equal( levelOf( finding( [], 'critical' ), CORE ), WARNING );
	assert.equal( levelOf( finding( [], null, { malware: true } ), DEVELOPMENT ), ERROR, 'škodlivý balíček je chyba vždy' );
	assert.equal( fromOsv( { id: 'GHSA-1', withdrawn: '2026-01-01T00:00:00Z' }, { ecosystem: 'npm', name: 'a', version: '1.0.0' } ), null );
} );

test( 'výjimky', () => {
	const { rules, problems } = parseIgnore( '# komentář\n\nGHSA-aaaa  balicek  do 2027-01-31  # důvod\n* tinymce\nCVE-1\n*\nGHSA-b x do zitra\nCVE-2 do 2026-12-24' );
	assert.deepEqual( rules.map( ( rule ) => [ rule.id, rule.name, rule.until ] ), [ [ 'GHSA-AAAA', 'balicek', '2027-01-31' ], [ '*', 'tinymce', null ], [ 'CVE-1', null, null ], [ 'CVE-2', null, '2026-12-24' ] ] );
	assert.deepEqual( problems.map( ( problem ) => problem.line ), [ 6, 7 ] );
	const ignored = ( ids, name, now = NOW ) => isIgnored( { ids }, { name }, rules, now );
	assert.ok( ignored( [ 'x', 'ghsa-aaaa' ], 'balicek' ) );
	assert.ok( ignored( [ 'ghsa-aaaa' ], 'balicek', new Date( '2027-01-31T23:00:00Z' ) ), 'poslední den ještě platí' );
	assert.ok( !ignored( [ 'ghsa-aaaa' ], 'balicek', new Date( '2027-02-01T00:00:00Z' ) ) );
	assert.ok( !ignored( [ 'ghsa-aaaa' ], 'jiny' ) );
	assert.ok( ignored( [ 'cokoli' ], 'TinyMCE' ) );
	assert.ok( !ignored( [ 'CVE-2' ], 'balicek' ), 'prošlá výjimka' );
} );

/* ---------- celý běh nad dočasným repozitářem ---------- */

const RETIRE = {
	'retire-example': { vulnerabilities: [ { below: '9' } ], extractors: { filename: [ '(§§version§§)' ] } },
	knihovna: {
		vulnerabilities: [ { atOrAbove: '1.0.0', below: '1.4.0', severity: 'medium', identifiers: { summary: 'XSS', CVE: [ 'CVE-2026-0001' ], githubID: 'GHSA-aaaa-aaaa-aaaa' }, info: [ 'https://example.com/' ] } ],
		extractors: { filename: [ 'knihovna-(§§version§§)(\\.min)?\\.js' ], filecontent: [ '/\\*! Knihovna v(§§version§§)', '(neplatný výraz' ], hashes: { ce54bd2563e33b80e2a3c3c1dccf4d5e4b1b2d4e: '0.0.0' } },
	},
	'moment.js': { npmname: 'moment', vulnerabilities: [], extractors: { filecontent: [ '//! version : (§§version§§)' ] } },
};
RETIRE.knihovna.extractors.hashes[ ( await import( 'node:crypto' ) ).createHash( 'sha1' ).update( 'obsah podle otisku' ).digest( 'hex' ) ] = '0.9.0';

const advisory = ( id, ecosystem, name, fixed, severity = 'HIGH' ) => ( { id, aliases: [], summary: `Chyba | v ${ name }`, database_specific: { severity }, affected: [ { package: { ecosystem, name }, ranges: [ { type: 'SEMVER', events: [ { introduced: '0' }, { fixed } ] } ] } ] } );
const ADVISORIES = [
	advisory( 'GHSA-npm', 'npm', 'derava', '1.1.0' ), advisory( 'GHSA-strom', 'npm', 'ze-stromu', '9.0.0' ), advisory( 'GHSA-akce', 'GitHub Actions', 'cizi/akce', '2.5.0' ),
	advisory( 'GHSA-dev', 'npm', 'vyvojova', '5.0.0', 'CRITICAL' ), advisory( 'GHSA-jadro', 'npm', 'jquery', '4.0.0' ),
];

function makeNetwork( { fail = [], stable = 'latest', tags = { v2: '2.5.0' } } = {} )
{
	const sent = [];
	return { sent, network: {
		gitFiles: async ( root ) => readdirSync( root, { recursive: true, withFileTypes: true } ).filter( ( entry ) => entry.isFile() ).map( ( entry ) => join( entry.parentPath, entry.name ).slice( root.length + 1 ).replaceAll( '\\', '/' ) ).concat( 'smazany.js' ),
		remoteOwner: async () => 'autor',
		remoteTags: async () => new Map( Object.entries( tags ).flatMap( ( [ name, version ], index ) => [ [ name, String( index ).repeat( 40 ) ], [ 'v' + version, String( index ).repeat( 40 ) ] ] ) ),
		npxTree: async ( tool ) => ( { packages: { [ `node_modules/${ tool.name }` ]: { version: tool.version }, 'node_modules/ze-stromu': { version: '8.0.0' } } } ),
		requestJson: async ( url, body ) => {
			sent.push( url + ' ' + JSON.stringify( body ) );
			if ( fail.some( ( host ) => url.includes( host ) ) ) {
				throw new Error( 'HTTP 503' );
			}
			if ( url.endsWith( 'querybatch' ) ) {
				return { results: body.queries.map( ( query ) => {
					const vulns = ADVISORIES.filter( ( { affected: [ item ] } ) => item.package.ecosystem === query.package.ecosystem && item.package.name === query.package.name && ( !query.version || affectedRange( query.version, item ) ) ).map( ( { id } ) => ( { id } ) );
					return vulns.length ? { vulns } : {};
				} ) };
			}
			const id = /\/vulns\/(.+)$/.exec( url )?.[ 1 ];
			if ( id ) {
				return ADVISORIES.find( ( item ) => item.id === id );
			}
			if ( url.includes( 'stable-check' ) ) {
				return { '7.1': 'insecure', '7.2': stable, '7.3': stable === 'latest' ? 'outdated' : 'latest' };
			}
			if ( url.includes( 'wpvulnerability' ) ) {
				const closed = url.includes( '/plugin/zavreny/' );
				return { error: 0, data: { closed: closed ? 1 : 0, closed_reason: closed ? 'security-issue' : null, vulnerability: null } };
			}
			return RETIRE;
		},
	} };
}

async function runOn( files, { env = {}, argv = [], ...options } = {} )
{
	const root = mkdtempSync( join( tmpdir(), 'dependency-check-test-' ) );
	try {
		for ( const [ name, content ] of Object.entries( files ) ) {
			mkdirSync( dirname( join( root, name ) ), { recursive: true } );
			writeFileSync( join( root, name ), typeof content === 'string' ? content : JSON.stringify( content ) );
		}
		const { sent, network } = makeNetwork( options );
		const lines = [];
		const summary = join( root, 'souhrn.md' );
		const code = await run( { argv: [ `--root=${ root }`, ...argv ], env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary, ...env }, now: NOW, output: ( line ) => lines.push( line ), network } );
		return { code, sent, text: lines.join( '\n' ), summary: readFileSync( summary, 'utf8' ) };
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}

const lockOf = ( name, version, extra = {} ) => ( { lockfileVersion: 3, packages: { '': {}, [ `node_modules/${ name }` ]: { version, ...extra } } } );
const plugin = ( name, extra = '' ) => `<?php\n/*\nPlugin Name: ${ name }\nVersion: 1.0\n${ extra }*/`;

test( 'běh: repozitář bez nálezu končí úspěchem', async () => {
	const { code, text, summary } = await runOn( { 'package-lock.json': lockOf( 'derava', '1.1.0' ), '.github/workflows/a.yml': 'steps:\n  - uses: cizi/akce@v2\n' } );
	assert.equal( code, 0, text );
	assert.match( text, /žádná známá zranitelnost/ );
	assert.match( summary, /derava 1\.1\.0/ );
	assert.match( summary, /cizi\/akce 2\.5\.0/ );
} );

test( 'běh: nálezy v npm, nástroji npx, akci a zkopírované knihovně', async () => {
	const { code, text, summary } = await runOn( {
		'.site-checks/package-lock.json': lockOf( 'derava', '1.0.0', { dev: true } ),
		'.github/workflows/a.yml': 'env:\n  NASTROJ: nastroj@1.0.0\nsteps:\n  - uses: cizi/akce@v2\n',
		'js/knihovna.js': '/*! Knihovna v1.2.3 */',
	}, { tags: { v2: '2.4.9' } } );
	assert.equal( code, 1 );
	for ( const pattern of [
		/::error file=\.site-checks\/package-lock\.json,line=1,title=derava 1\.0\.0::.*GHSA-npm \(vysoká, opraveno v 1\.1\.0\)/,
		/::error file=\.github\/workflows\/a\.yml,line=2,title=ze-stromu 8\.0\.0::.*přes nastroj@1\.0\.0/,
		/::error file=\.github\/workflows\/a\.yml,line=4,title=cizi\/akce 2\.4\.9::/,
		/::error file=js\/knihovna\.js,title=knihovna 1\.2\.3::.*CVE-2026-0001/,
	] ) {
		assert.match( text, pattern );
	}
	assert.match( summary, /Chyba \\\| v derava/, 'svislítko z databáze nesmí rozbít tabulku' );
} );

test( 'běh: WordPress, vlastní kód se neposílá', async () => {
	const { code, sent, text } = await runOn( {
		'wp-includes/version.php': "<?php\n$wp_version = '7.2';\n",
		'wp-includes/script-loader.php': "<?php\n$scripts->add( 'jquery-core', '/x.js', array(), '3.7.1' );",
		'wp-content/plugins/cizi/cizi.php': plugin( 'Cizí' ),
		'wp-content/plugins/hello.php': plugin( 'Hello Dolly' ),
		'wp-content/plugins/tajny/tajny.php': plugin( 'Tajný', 'Author URI: https://example.cz/\n' ),
		'wp-content/plugins/mimo/mimo.php': plugin( 'Mimo', 'Update URI: false\n' ),
		'wp-content/themes/vlastni/style.css': '/*\nTheme Name: Vlastní\nTheme URI: https://github.com/autor/vlastni\nVersion: 1.0\n*/',
		'wp-content/themes/cizi-sablona/style.css': '/*\nTheme Name: Cizí šablona\nVersion: 1.0\n*/',
		'wp-content/themes/cizi-sablona/package-lock.json': lockOf( 'vyvojova', '1.0.0', { dev: true } ),
		'js/lib/package.json': { name: '@autor/tajna-knihovna', version: '1.0.0', repository: { url: 'git+https://github.com/autor/x.git' } },
	}, { env: { DDT_DEPENDENCIES_OWN: 'example.cz' } } );
	assert.equal( code, 0, text );
	const requests = sent.join( '\n' );
	assert.match( requests, /\/plugin\/cizi\// );
	assert.match( requests, /\/plugin\/hello-dolly\// );
	assert.match( requests, /\/theme\/cizi-sablona\// );
	assert.match( requests, /\/core\/7\.2\// );
	assert.doesNotMatch( requests, /tajn|vlastni|mimo|example\.cz/i );
	assert.match( text, /::warning .*title=jquery 3\.7\.1::.*přibaleno v jádře/ );
	assert.match( text, /::warning .*title=vyvojova 1\.0\.0::.*jen pro vývoj/ );
} );

test( 'běh: nebezpečná verze WordPressu a stažený plugin', async () => {
	const { code, text } = await runOn( { 'wp-includes/version.php': "<?php\n$wp_version = '7.1';\n", 'wp-content/plugins/zavreny/zavreny.php': plugin( 'Zavřený' ) } );
	assert.equal( code, 1 );
	assert.match( text, /::error .*title=WordPress 7\.1::.*aktualizujte na 7\.2/ );
	assert.match( text, /::error .*title=zavreny 1\.0::.*security-issue/ );
} );

test( 'běh: výjimky přeskočí nález, nepotřebná se ohlásí', async () => {
	const files = { 'package-lock.json': lockOf( 'derava', '1.0.0' ), '.github/dependency-ignore.txt': 'GHSA-npm derava do 2027-01-01 # čeká na opravu\nGHSA-stara\n' };
	const { code, text } = await runOn( files, { argv: [ '--ignore=.github/dependency-ignore.txt' ] } );
	assert.equal( code, 0, text );
	assert.match( text, /přeskočeno podle výjimek: 1/ );
	assert.match( text, /::notice file=\.github\/dependency-ignore\.txt,line=2,.*už není potřeba/ );
	assert.equal( ( await runOn( files ) ).code, 1, 'bez --ignore platí jen .site-checks/dependency-ignore.txt' );
} );

test( 'běh: nedostupné služby', async () => {
	const files = { 'package-lock.json': lockOf( 'derava', '1.1.0' ), 'wp-includes/version.php': "<?php\n$wp_version = '7.2';\n" };
	const osv = await runOn( files, { fail: [ 'osv.dev' ] } );
	assert.equal( osv.code, 1, 'bez OSV kontrola neproběhla – nesmí skončit zeleně' );
	const others = await runOn( files, { fail: [ 'wpvulnerability', 'wordpress.org', 'githubusercontent' ] } );
	assert.equal( others.code, 0 );
	assert.equal( others.text.match( /^::warning /gm ).length, 4 ); // Retire.js, stav verze, zranitelnosti jádra, script-loader.php
} );
