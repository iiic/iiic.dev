/**
* [2026-12-26] Testy v prohlížečích: známé nálezy. Test kvůli nim nespadne, jen je uvede v souhrnu běhu. Nový nález chybou je.
*
* Sem patří jen to, o čem víte a co se teď opravovat nebude – vždy s důvodem (reason). Co se v běhu neobjeví, na to souhrn
* upozorní a položku můžete smazat.
*
* Soubor pochází ze šablony domdocument-template (static-export/repository/.site-checks/browser-tests/), upravovat ho ve šabloně.
*/

/** Chyby na stránce: pattern = výraz, který odpovídá textu nálezu, browsers = jen v těchto prohlížečích. */
export const KNOWN_PROBLEMS = [
	{
		pattern: /cookieStore/,
		browsers: [ 'webkit' ],
		reason: 'Přepínač vzhledu StyleSwitch potřebuje CookieStore API. WebKit z Playwrightu ho má v Linuxu, ve Windows ne (Safari od verze 18.4).',
		optional: true, // na GitHubu (Linux) se objevit nemá
	},
	{
		pattern: /^uříznutý obsah: <(?:a|code|samp)> /,
		reason: 'Telefon: dlouhá adresa nebo kód v textu článku se nezalomí, na pravém kraji se uřízne a posunout k němu nejde.',
	},
];

/**
* Přístupnost: rule = pravidlo axe-core a k němu colors (dvojice „text na pozadí“ jako v nálezu), nebo selector (výraz CSS,
* kterému prvek odpovídá). Barvy šablony se nastavují ve WordPressu, Vzhled → Přizpůsobit.
*/
export const KNOWN_ACCESSIBILITY = [
	{
		rule: 'color-contrast',
		colors: [ '#999999 na #ffffff', '#999999 na #ebf5fe' ],
		reason: 'Světlý vzhled: druhotný text (--color-text-secondary, #999999) má kontrast 2,84.',
	},
	{
		rule: 'color-contrast',
		colors: [ '#4a78dd na #1b1b1b', '#1b1b1b na #4a78dd' ],
		reason: 'Tmavý vzhled: odkazy a tlačítka (--color, #4a78dd) mají kontrast 4,11, jen kousek pod hranicí 4,5.',
	},
	{
		rule: 'color-contrast',
		colors: [ '#4a78dd na #134161', '#4a78dd na #0d5c91' ],
		reason: 'Tmavý vzhled: odkazy v tabulkách a v rámečku s licencí mají na modrém pozadí kontrast 2,56 a 1,69.',
	},
	{
		rule: 'color-contrast',
		colors: [ '#1b1b1b na #e0484f' ],
		reason: 'Tmavý vzhled: červený štítek v textu článku má kontrast 4,27.',
	},
	{
		rule: 'color-contrast',
		selector: '[class^="hljs-"]',
		reason: 'Zvýrazněný kód: barvy jsou pro světlé pozadí, v tmavém vzhledu jsou klíčová slova a řetězce skoro nečitelné (1,24).',
	},
	{
		rule: 'link-name',
		selector: 'a.p-name',
		reason: 'Stránka autora: odkaz se jménem je prázdný, když autor nemá ve WordPressu vyplněné jméno a příjmení.',
	},
	{
		rule: 'scrollable-region-focusable',
		selector: 'pre',
		reason: 'Ukázky kódu širší než článek nejde v Safari posouvat klávesnicí (chybí tabindex="0"), Chrome a Firefox to umí samy.',
	},
];
