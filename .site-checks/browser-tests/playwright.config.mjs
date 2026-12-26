/**
* [2026-12-26] Testy v prohlížečích: nastavení Playwrightu. Spouští je workflow .github/workflows/browser-tests.yml, ručně
* příkazy z .site-checks/README.md, sekce „Testy v prohlížečích“.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

import { defineConfig } from '@playwright/test';
import { join } from 'node:path';
import { ORIGIN, PORT, RESULTS } from './site.mjs';

const isWorkflow = Boolean( process.env.GITHUB_ACTIONS );
const ACCESSIBILITY = 'accessibility.spec.mjs'; // nálezy na prohlížeči nezávisí, stačí jeden

export default defineConfig( {
	testMatch: '*.spec.mjs',
	outputDir: join( RESULTS, 'vysledky' ),
	fullyParallel: true,
	forbidOnly: isWorkflow,
	retries: 1, // co podruhé projde, je v souhrnu jako varování
	workers: isWorkflow ? 3 : '40%',
	timeout: 60000,
	expect: { timeout: 10000 },
	reporter: [ [ './reporter.mjs' ], [ 'html', { outputFolder: join( RESULTS, 'zprava' ), open: 'never' } ] ],
	use: {
		baseURL: ORIGIN,
		proxy: { server: `http://127.0.0.1:${ PORT + 1 }` }, // server.mjs
		ignoreHTTPSErrors: true, // místní kopie má certifikát, který si vystavila sama
		serviceWorkers: 'block', // požadavky workeru by testy neviděly; worker má vlastní test
		locale: 'cs-CZ',
		timezoneId: 'Europe/Prague',
		navigationTimeout: 45000,
		trace: 'retain-on-failure', // průběh i se snímky stránky
	},
	projects: [
		// bez parametru by Chromium kvůli certifikátu odmítl service worker
		{ name: 'chromium', use: { browserName: 'chromium', launchOptions: { args: [ '--ignore-certificate-errors' ] } } },
		{ name: 'firefox', use: { browserName: 'firefox' }, testIgnore: ACCESSIBILITY },
		{ name: 'webkit', use: { browserName: 'webkit' }, testIgnore: ACCESSIBILITY },
	],
	webServer: {
		command: 'node server.mjs',
		url: `https://127.0.0.1:${ PORT }/`,
		ignoreHTTPSErrors: true,
		timeout: 180000, // i se stažením wrangleru a migracemi databáze
		reuseExistingServer: !isWorkflow, // ručně jde server nechat běžet (node server.mjs) a testy opakovat rychleji
	},
} );
