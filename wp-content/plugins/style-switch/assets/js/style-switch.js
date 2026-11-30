"use strict";
class StyleSwitchInternal
{
#settings=StyleSwitch.DEFAULT_SETTINGS;
get settings()
{
return this.#settings;
}
set settings(newSettings)
{
this.#settings=(StyleSwitchInternal.#deepAssign(this.#settings,newSettings));
}
#rootElement=HTMLElement.prototype;
get rootElement()
{
return this.#rootElement;
}
set rootElement(rootElement)
{
if(rootElement&&rootElement instanceof HTMLElement){
this.#rootElement=rootElement;
}else{
throw new Error('Not a valid HTMLElement');
}
}
static #deepAssign(...customArgs)
{
let currentLevel=({});
loopThroughAllCustomArgs:
customArgs.forEach((source)=>
{
if(source instanceof Array){
currentLevel=(source);
}else if(source!==null){
loopThroughKeyValPairsObject:
Object.entries(source).forEach(([key,value])=>
{
if(value instanceof Object&&key in currentLevel){
value=StyleSwitchInternal.#deepAssign(currentLevel[key],value);
}
currentLevel=({...currentLevel,[key]:value});
});
}
});
return(currentLevel);
}
static getRoleFrom(styleLink)
{
const hasAlternate=styleLink.relList.contains(StyleSwitch.ROLE.ALTERNATE)
||styleLink.hasAttribute('data-'+StyleSwitch.ROLE.ALTERNATE);
const hasTitle=(('title'in styleLink)&&styleLink.title!=='')
||(styleLink.hasAttribute('data-title')&&styleLink.getAttribute('data-title')!=='');
if(hasAlternate&&hasTitle){
const possibleCloneOfPersistent=document.querySelector(
`link[rel=stylesheet][href="${CSS.escape(StyleSwitch.getOriginalHrefAttribute(styleLink))}"]:not([title])`
);
return possibleCloneOfPersistent?StyleSwitch.ROLE.ALTERNATE_CLONE:StyleSwitch.ROLE.ALTERNATE;
}else if(!hasAlternate&&hasTitle){
return StyleSwitch.ROLE.PREFERRED;
}
return StyleSwitch.ROLE.PERSISTENT;
}
static getOriginalHrefAttribute(possibleElement)
{
if(possibleElement){
if(possibleElement instanceof HTMLLinkElement){
const attributes=possibleElement.attributes;
const possibleHref=attributes.getNamedItem('href');
if(possibleHref){
return possibleHref.value;
}
}else if(possibleElement instanceof HTMLOptionElement||possibleElement instanceof HTMLInputElement){
return possibleElement.value;
}
}
return'';
}
static getSelectedPath(interestStyleSheets,transferredEvent)
{
const eventTarget=(transferredEvent.target);
if(!eventTarget){
return null;
}
if('type'in eventTarget&&eventTarget.type==='checkbox'&&interestStyleSheets.length===2){
if(eventTarget.checked){
return StyleSwitch.getOriginalHrefAttribute(interestStyleSheets[1].reference);
}else{
return StyleSwitch.getOriginalHrefAttribute(interestStyleSheets[0].reference);
}
}else{
return eventTarget.value;
}
}
static async deleteCookie(cookieSettings)
{
const deleteOptions={
name:cookieSettings.name,
path:cookieSettings.path,
};
await cookieStore.delete({...deleteOptions,partitioned:true});
return await cookieStore.delete(deleteOptions);
}
static async switchStyleEvent(interestStyleSheets,cookieSettings,event)
{
if(!(event.target&&'value'in event.target)){
return;
}
const cookieObject={};
const selectedPath=StyleSwitch.getSelectedPath(interestStyleSheets,event);
loopThroughLinkElements:
interestStyleSheets.forEach(function({reference})
{
const currentObject={};
const currentPath=StyleSwitch.getOriginalHrefAttribute(reference);
currentObject.disabled=selectedPath===currentPath?false:true;
if(
!event.isTrusted&&
selectedPath===currentPath&&
selectedPath===''
){
currentObject.byNakedDay=true;
}
cookieObject[currentPath]=currentObject;
});
return await cookieStore.set({
name:cookieSettings.name,
value:JSON.stringify(cookieObject),
expires:Date.now()+cookieSettings.timeBeforeExpire,
partitioned:cookieSettings.partitioned,
path:cookieSettings.path,
sameSite:cookieSettings.sameSite,
});
}
static setValueOnResultElementBy(cookieObject,outputFormat,rootElement)
{
const paths=Object.keys(cookieObject);
if(outputFormat===StyleSwitch.OUTPUT_FORMATS.SWITCH){
let checkedSideStyleSheet=paths[0];
if(checkedSideStyleSheet){
const possibleCheckboxElement=rootElement.querySelector('input[type=checkbox]');
const isChecked=cookieObject[checkedSideStyleSheet].disabled;
if(possibleCheckboxElement){
possibleCheckboxElement.checked=isChecked;
}
}
return;
}
loopThroughStyleSheetsPaths:
for(const path of paths){
const isDisabled=cookieObject[path].disabled;
if(isDisabled===false){
const possibleElement=rootElement.querySelector(`[value="${CSS.escape(path)}"]`);
StyleSwitch.setCurrentSelection(possibleElement);
}
}
}
static setCurrentChecked(rootElement,interestStyleSheets,currentlyActivatedPath=null)
{
const inputCheckboxElement=rootElement.querySelector('input[type=checkbox]');
if(inputCheckboxElement===null){
return;
}
if(interestStyleSheets.length===1){
if(interestStyleSheets[0].reference){
inputCheckboxElement.checked=true;
}
return;
}
let positionOfDefaultStyleSheet=0;
if(currentlyActivatedPath===null){
positionOfDefaultStyleSheet=StyleSwitch.findCurrentSelectionPosition(interestStyleSheets);
}else{
positionOfDefaultStyleSheet=StyleSwitch.findCurrentSelectionByPath(interestStyleSheets,currentlyActivatedPath);
}
inputCheckboxElement.checked=positionOfDefaultStyleSheet?true:false;
}
static setCurrentSelection(possibleElement)
{
if(possibleElement){
if(possibleElement instanceof HTMLOptionElement){
possibleElement.selected=true;
}else if(possibleElement instanceof HTMLInputElement){
possibleElement.checked=true;
}
}
}
static findDefaultSelection(rootElement)
{
let lastMediaPath=null;
let lastAlternateCloneOfPersistent=null;
const allPossibleChoices=rootElement.querySelectorAll('[value]');
loopThroughCreatedFormElements:
allPossibleChoices.forEach((element)=>
{
const possibleLinkElement=document.querySelector(`link[rel~=stylesheet][href="${CSS.escape(StyleSwitch.getOriginalHrefAttribute(element))}"][title]`);
if(possibleLinkElement){
if(possibleLinkElement.media&&window.matchMedia(possibleLinkElement.media).matches){
lastMediaPath=element;
}else{
const role=StyleSwitch.getRoleFrom(possibleLinkElement);
if(role===StyleSwitch.ROLE.ALTERNATE_CLONE){
lastAlternateCloneOfPersistent=element;
}
}
}
});
return lastMediaPath?lastMediaPath:lastAlternateCloneOfPersistent;
}
static findCurrentSelectionPosition(interestStyleSheets)
{
let lastMediaPathPosition=null;
let lastAlternateCloneOfPersistentPosition=0;
const interestStyleSheetsLength=interestStyleSheets.length;
loopThroughStyleSheetsWithRoles:
for(let i=0;i<interestStyleSheetsLength;i++){
const possibleLinkElement=interestStyleSheets[i].reference;
if(possibleLinkElement){
if(possibleLinkElement.media&&window.matchMedia(possibleLinkElement.media).matches){
lastMediaPathPosition=i;
}else if(interestStyleSheets[i].role===StyleSwitch.ROLE.ALTERNATE_CLONE){
lastAlternateCloneOfPersistentPosition=i;
}
}
}
return lastMediaPathPosition!==null?lastMediaPathPosition:lastAlternateCloneOfPersistentPosition;
}
static findCurrentSelectionByPath(interestStyleSheets,currentlyActivatedPath)
{
const interestStyleSheetsLength=interestStyleSheets.length;
loopThroughStyleSheetsWithRoles:
for(let i=0;i<interestStyleSheetsLength;i++){
const currentValue=StyleSwitch.getOriginalHrefAttribute(interestStyleSheets[i].reference);
if(currentValue===currentlyActivatedPath){
return i;
}
}
return 0;
}
static setDefaultOnResultElement(outputFormat,rootElement,interestStyleSheets)
{
if(outputFormat===StyleSwitch.OUTPUT_FORMATS.SWITCH){
StyleSwitch.setCurrentChecked(rootElement,interestStyleSheets,null);
}else{
const defaultSelectionElement=StyleSwitch.findDefaultSelection(rootElement);
StyleSwitch.setCurrentSelection(defaultSelectionElement);
}
}
static async preferredColorSchemeChangeListener(outputFormat,cookieSettings,changeBehavior,rootElement,interestStyleSheets,)
{
if(changeBehavior===StyleSwitch.PREFERRED_COLOR_SCHEME_CHANGE_BEHAVIOR.ONLY_WITHOUT_COOKIE){
const cookie=await cookieStore.get(cookieSettings.name);
if(cookie&&cookie.value){
return;
}
}
await StyleSwitch.deleteCookie(cookieSettings);
if(outputFormat===StyleSwitch.OUTPUT_FORMATS.SWITCH){
StyleSwitch.setCurrentChecked(rootElement,interestStyleSheets,null);
}else{
const defaultSelectionElement=StyleSwitch.findDefaultSelection(rootElement);
StyleSwitch.setCurrentSelection(defaultSelectionElement);
}
}
static cookieChangeListener(outputFormat,cookieName,rootElement,interestStyleSheets,event)
{
let possibleDeletedCookie=event.deleted.find(cookie=>cookie.name===cookieName);
const possibleChangedCookie=event.changed.find(cookie=>cookie.name===cookieName);
if(possibleChangedCookie){
if(possibleChangedCookie.value===''){
possibleDeletedCookie=true;
}else if(possibleChangedCookie.value){
try{
const cookieObject=JSON.parse(possibleChangedCookie.value);
StyleSwitch.setValueOnResultElementBy(cookieObject,outputFormat,rootElement);
}catch{
possibleDeletedCookie=true;
}
}
}
if(possibleDeletedCookie){
StyleSwitch.setDefaultOnResultElement(outputFormat,rootElement,interestStyleSheets);
}
}
constructor()
{
const settingsIdentifier=this.settings.settingsIdentifier;
if(settingsIdentifier in window){
const settingsFromWindow=(window)[settingsIdentifier];
if(settingsFromWindow&&typeof settingsFromWindow==='object'){
this.settings=settingsFromWindow.nodeType===Node.ELEMENT_NODE?JSON.parse(settingsFromWindow.text):settingsFromWindow;
}
}else{
const settingsElement=document.getElementById(settingsIdentifier);
if(settingsElement&&settingsElement instanceof HTMLScriptElement){
this.settings=JSON.parse(settingsElement.text);
}else{
const searchParams=new URL(import.meta.url).searchParams;
if(searchParams.has(settingsIdentifier)){
const jsonInString=searchParams.get(settingsIdentifier);
if(jsonInString){
this.settings=JSON.parse(jsonInString);
}
}
}
}
}
getCaptionAndTitleForSwitch(interestStyleSheets)
{
const caption=[];
const title=[];
const divider=this.settings.texts.switch.versusDividerForRadio;
loopThroughStyleSheetsWithRoles:
interestStyleSheets.forEach(({role,reference})=>
{
if(this.settings.resultSnippetAppearance.switch.useRolesAsTitle){
title.push(role);
}
if(reference){
const possibleDataTitle=reference.getAttribute('data-title');
if(reference.title){
caption.push(reference.title);
}else if(possibleDataTitle){
caption.push(possibleDataTitle);
}
}else{
caption.push(this.settings.texts.nakedStyleCaption);
}
});
if(this.settings.texts.switch.caption){
caption.length=0;
caption.push(this.settings.texts.switch.caption);
}else if(this.settings.texts.caption){
caption.length=0;
caption.push(this.settings.texts.caption);
}
if(this.settings.texts.switch.title){
title.length=0;
title.push(this.settings.texts.switch.title);
}
return{caption:caption.join(divider),title:title.join(divider)};
}
getCaptionForStyleSheet(possibleLinkElement)
{
if(!possibleLinkElement){
return this.settings.texts.nakedStyleCaption;
}
const linkElement=possibleLinkElement;
if(linkElement.title&&linkElement.title!==''){
return linkElement.title;
}
const possibleDataTitle=linkElement.getAttribute('data-title');
if(possibleDataTitle){
return possibleDataTitle;
}
return'';
}
getTitleForStyleSheet(role,outputFormat)
{
const useRole=outputFormat===StyleSwitch.OUTPUT_FORMATS.RADIOS
?this.settings.resultSnippetAppearance.radioList.useRoleAsItemTitle
:this.settings.resultSnippetAppearance.select.useRoleAsOptionTitle;
if(useRole){
return role;
}
return null;
}
}
/**
 * @class
 * @extends StyleSwitchInternal
 * @implements {Classes.StyleSwitch}
 * @version 1.4.2
 * @since Q4 2026
 * @file style-switch.mjs
 * @license CC-BY-SA-4.0
 * @author ic<ic.czech+style-switch@gmail.com>
 * @see {@link https://github.com/iiic/StyleSwitch|GitHub}
 * @see {@link https://iiic.dev/style-switch#github|homepage}
 * @returns {Function}
 */
class StyleSwitch extends StyleSwitchInternal
{
static get PREFERRED_COLOR_SCHEME_CHANGE_BEHAVIOR()
{
return{
NEVER:('never'),
ALWAYS:('always'),
ONLY_WITHOUT_COOKIE:('onlyWithoutCookie'),
};
}
static get OUTPUT_FORMATS()
{
return{
SWITCH:('switch'),
SELECT:('select'),
RADIOS:('radioList'),
};
}
static get ROLE()
{
return{
PERSISTENT:('persistent'),
PREFERRED:('preferred'),
ALTERNATE:('alternate'),
ALTERNATE_CLONE:('alternate (clone of persistent)'),
};
}
static get RESERVED_ELEMENT_NAMES()
{
return{
ANNOTATION_XML:('annotation-xml'),
COLOR_PROFILE:('color-profile'),
FONT_FACE:('font-face'),
FONT_FACE_SRC:('font-face-src'),
FONT_FACE_URI:('font-face-uri'),
FONT_FACE_FORMAT:('font-face-format'),
FONT_FACE_NAME:('font-face-name'),
MISSING_GLYPH:('missing-glyph'),
};
}
#autoRunResult=Promise.resolve(null);
get autoRunResult()
{
return this.#autoRunResult;
}
constructor()
{
super();
if(this.settings.autoRun){
this.#autoRunResult=this.run();
}
}
checkRequirements()
{
if(!('cookieStore'in window)){
throw new Error('Your browser not support cookieStore API ( https://developer.mozilla.org/en-US/docs/Web/API/CookieStore ) StyleSwitch cannot continue :(');
}
if(!this.settings){
throw new Error('Settings object is missing');
}
if(this.settings.customElementName){
const name=this.settings.customElementName;
if(name!==name.toLowerCase()||!name.includes('-')||Object.values(StyleSwitch.RESERVED_ELEMENT_NAMES).some(reservedName=>reservedName===name)){
console.warn('Invalid customElementName: "'+name+'". Custom element name must be lowercase, contain at least one hyphen, and must not be a reserved name. This setting was reset to empty string.');
this.settings.customElementName='';
}
}
}
prepareRootElement()
{
const possibleRootElement=document.querySelector(this.settings.rootElementQS);
if(possibleRootElement){
this.rootElement=possibleRootElement;
}else if(this.settings.customElementName){
const possibleCustomElements=document.querySelector(this.settings.customElementName);
if(possibleCustomElements){
this.rootElement=possibleCustomElements;
}else{
this.rootElement=document.createElement(this.settings.resultSnippetAppearance.defaultResultSnippetElement);
}
}else{
this.rootElement=document.createElement(this.settings.resultSnippetAppearance.defaultResultSnippetElement);
}
}
async getCurrentlyActivatedStyleSheetsPath()
{
let foundPath=null;
let byNakedDay=false;
const cookie=await cookieStore.get(this.settings.cookie.name);
if(cookie&&cookie.value){
try{
const styles=JSON.parse(cookie.value);
const paths=Object.keys(styles);
loopThroughStyleSheetsPaths:
for(const path of paths){
const isDisabled=styles[path].disabled;
const isSetByNakedDay=styles[path].byNakedDay;
if(isDisabled===false){
foundPath=path;
if(isSetByNakedDay){
byNakedDay=true;
}
break;
}
}
}catch{
await StyleSwitch.deleteCookie(this.settings.cookie);
}
}
return{currentlyActivatedPath:foundPath,byNakedDay:byNakedDay};
}
getCleanedStyleSheetsObject()
{
const styleLinks=document.querySelectorAll(this.settings.styleLinksQSA);
const styleSheetPaths=new Set();
const result=[];
if(styleLinks){
loopThroughLinkElements:
styleLinks.forEach(function(styleLink)
{
const role=StyleSwitch.getRoleFrom(styleLink);
if(role!==StyleSwitch.ROLE.PERSISTENT&&!styleSheetPaths.has(styleLink.href)){
styleSheetPaths.add(styleLink.href);
result.push({
role:role,
reference:styleLink
});
}
});
}
if(this.settings.nakedStyle.use&&this.settings.texts.nakedStyleCaption){
result.push({
role:StyleSwitch.ROLE.ALTERNATE,
reference:null
});
}
if(this.settings.resultSnippetAppearance.reverseOrder){
result.reverse();
}
return result;
}
determineTypeOfOutputElement(interestStyleSheets)
{
if(interestStyleSheets.length<=1){
return null;
}
if(StyleSwitch.OUTPUT_FORMATS.SWITCH===this.settings.resultSnippetAppearance.outputFormat&&interestStyleSheets.length===2){
return StyleSwitch.OUTPUT_FORMATS.SWITCH;
}else if(StyleSwitch.OUTPUT_FORMATS.RADIOS===this.settings.resultSnippetAppearance.outputFormat){
return StyleSwitch.OUTPUT_FORMATS.RADIOS;
}else{
return StyleSwitch.OUTPUT_FORMATS.SELECT;
}
}
createSwitch(interestStyleSheets,currentlyActivatedPath=null)
{
const id=this.settings.resultSnippetAppearance.idPrefix+Math.random().toString(36);
const labelElement=document.createElement('label');
const captionElement=document.createElement(this.settings.resultSnippetAppearance.switch.captionElementName);
const inputElement=document.createElement('input');
const visualSwitchElement=document.createElement('span');
const stateElement=document.createElement('span');
const statusOnElement=document.createElement(this.settings.resultSnippetAppearance.switch.statusElementName);
const statusOffElement=document.createElement(this.settings.resultSnippetAppearance.switch.statusElementName);
const{caption,title}=this.getCaptionAndTitleForSwitch(interestStyleSheets);
labelElement.htmlFor=id;
labelElement.classList.add(this.settings.resultSnippetAppearance.switch.labelClassName);
labelElement.title=title;
captionElement.appendChild(document.createTextNode(caption));
inputElement.type='checkbox';
inputElement.id=id;
inputElement.role='switch';
inputElement.addEventListener('change',StyleSwitch.switchStyleEvent.bind(null,interestStyleSheets,this.settings.cookie),{
capture:false,
once:false,
passive:true
});
visualSwitchElement.classList.add(this.settings.resultSnippetAppearance.switch.visualSwitchClassName);
stateElement.classList.add(this.settings.resultSnippetAppearance.switch.stateClassName);
statusOnElement.classList.add('boolean','on');
statusOnElement.ariaHidden='true';
statusOnElement.appendChild(document.createTextNode(this.settings.texts.switch.stateOnCaption));
statusOffElement.classList.add('boolean','off');
statusOffElement.ariaHidden='true';
statusOffElement.appendChild(document.createTextNode(this.settings.texts.switch.stateOffCaption));
labelElement.appendChild(captionElement);
labelElement.appendChild(inputElement);
labelElement.appendChild(visualSwitchElement);
stateElement.appendChild(statusOnElement);
stateElement.appendChild(statusOffElement);
labelElement.appendChild(stateElement);
this.rootElement.appendChild(labelElement);
StyleSwitch.setCurrentChecked(this.rootElement,interestStyleSheets,currentlyActivatedPath);
}
createRadioList(interestStyleSheets,currentlyActivatedPath=null)
{
const id=this.settings.resultSnippetAppearance.idPrefix+Math.random().toString(36);
const captionElement=document.createElement(this.settings.resultSnippetAppearance.radioList.captionElementName);
const ulElement=document.createElement('ul');
const groupCaption=this.settings.texts.radioList.caption?this.settings.texts.radioList.caption:this.settings.texts.caption;
captionElement.id=id;
captionElement.appendChild(document.createTextNode(groupCaption));
ulElement.role='radiogroup';
ulElement.setAttribute('aria-labelledby',id);
ulElement.tabIndex=0;
loopThroughStyleSheetsWithRoles:
interestStyleSheets.forEach(({role,reference})=>
{
const liElement=document.createElement('li');
const labelElement=document.createElement('label');
const radioElement=document.createElement('input');
const currentCaption=this.getCaptionForStyleSheet(reference);
const currentTitle=this.getTitleForStyleSheet(role,StyleSwitch.OUTPUT_FORMATS.RADIOS);
const currentValue=StyleSwitch.getOriginalHrefAttribute(reference);
const currentIsChecked=currentlyActivatedPath===currentValue?true:false;
radioElement.type='radio';
radioElement.name=id;
radioElement.value=currentValue;
radioElement.checked=currentIsChecked;
radioElement.addEventListener('change',StyleSwitch.switchStyleEvent.bind(null,interestStyleSheets,this.settings.cookie),{
capture:false,
once:false,
passive:true
});
labelElement.appendChild(radioElement);
labelElement.appendChild(document.createTextNode(currentCaption));
liElement.appendChild(labelElement);
liElement.title=currentTitle??'';
ulElement.appendChild(liElement);
});
this.rootElement.appendChild(captionElement);
if(currentlyActivatedPath===null){
const defaultSelectionElement=StyleSwitch.findDefaultSelection(ulElement);
StyleSwitch.setCurrentSelection(defaultSelectionElement);
}
this.rootElement.appendChild(ulElement);
}
createSelect(interestStyleSheets,currentlyActivatedPath=null)
{
let possibleOptGroupForStyles=null;
let possibleOptGroupForNaked=null;
const id=this.settings.resultSnippetAppearance.idPrefix+Math.random().toString(36);
const labelElement=document.createElement('label');
const captionElement=document.createElement(this.settings.resultSnippetAppearance.select.captionElementName);
const selectElement=document.createElement('select');
const selectCaption=this.settings.texts.select.caption?this.settings.texts.select.caption:this.settings.texts.caption;
if(this.settings.texts.select.optGroupLabelForStyles){
possibleOptGroupForStyles=document.createElement('optgroup');
possibleOptGroupForStyles.label=this.settings.texts.select.optGroupLabelForStyles;
}
if(this.settings.texts.select.otpGroupLabelForNaked){
possibleOptGroupForNaked=document.createElement('optgroup');
possibleOptGroupForNaked.label=this.settings.texts.select.otpGroupLabelForNaked;
}
labelElement.htmlFor=id;
captionElement.appendChild(document.createTextNode(selectCaption));
selectElement.id=id;
selectElement.addEventListener('change',StyleSwitch.switchStyleEvent.bind(null,interestStyleSheets,this.settings.cookie),{
capture:false,
once:false,
passive:true
});
loopThroughStyleSheetsWithRoles:
interestStyleSheets.forEach(({role,reference})=>
{
const optionElement=document.createElement('option');
const currentCaption=this.getCaptionForStyleSheet(reference);
const currentTitle=this.getTitleForStyleSheet(role,StyleSwitch.OUTPUT_FORMATS.SELECT);
const currentValue=StyleSwitch.getOriginalHrefAttribute(reference);
const currentIsSelected=currentlyActivatedPath===currentValue?true:false;
optionElement.selected=currentIsSelected;
optionElement.title=currentTitle??'';
optionElement.value=currentValue;
optionElement.appendChild(document.createTextNode(currentCaption));
if(possibleOptGroupForStyles&&reference){
possibleOptGroupForStyles.appendChild(optionElement);
}else if(possibleOptGroupForNaked&&!reference){
possibleOptGroupForNaked.appendChild(optionElement);
}else{
selectElement.appendChild(optionElement);
}
});
if(possibleOptGroupForStyles){
selectElement.appendChild(possibleOptGroupForStyles);
}
if(possibleOptGroupForNaked){
selectElement.appendChild(possibleOptGroupForNaked);
}
labelElement.appendChild(captionElement);
labelElement.appendChild(selectElement);
if(currentlyActivatedPath===null){
const defaultSelectionElement=StyleSwitch.findDefaultSelection(labelElement);
StyleSwitch.setCurrentSelection(defaultSelectionElement);
}
this.rootElement.appendChild(labelElement);
}
async celebrateNakedDay(interestStyleSheets)
{
const today=new Date();
const currentMonth=today.getMonth();
const currentDay=today.getDate();
if(
this.settings.nakedStyle.use&&
this.settings.nakedStyle.celebrateNakedDay.switchAutomatically&&
currentMonth===this.settings.nakedStyle.celebrateNakedDay.monthNumber&&
currentDay===this.settings.nakedStyle.celebrateNakedDay.dayNumber
){
const fakeChangeEvent=new Event('change');
Object.defineProperty(fakeChangeEvent,'target',{
value:{
value:'',
},
configurable:true,
enumerable:false,
writable:true,
});
await StyleSwitch.switchStyleEvent(interestStyleSheets,this.settings.cookie,fakeChangeEvent);
return true;
}
return false;
}
async cancelNakedDay(byNakedDay)
{
if(byNakedDay){
const today=new Date();
const currentMonth=today.getMonth();
const currentDay=today.getDate();
if(
currentMonth!==this.settings.nakedStyle.celebrateNakedDay.monthNumber||
currentDay!==this.settings.nakedStyle.celebrateNakedDay.dayNumber
){
await StyleSwitch.deleteCookie(this.settings.cookie);
return true;
}
}
return false;
}
swapSelectionOnCookieChange(outputFormat,interestStyleSheets)
{
if(!this.rootElement){
return;
}
const cookieName=this.settings.cookie.name;
const rootElement=this.rootElement;
cookieStore.addEventListener('change',StyleSwitch.cookieChangeListener.bind(null,outputFormat,cookieName,rootElement,interestStyleSheets),{
capture:false,
once:false,
passive:true
});
}
swapSelectionOnPreferredColorSchemeChange(outputFormat,currentlyActivatedPath,interestStyleSheets)
{
if(this.settings.resultSnippetAppearance.preferredColorSchemeChangeBehavior===StyleSwitch.PREFERRED_COLOR_SCHEME_CHANGE_BEHAVIOR.NEVER){
return;
}
if(
this.settings.resultSnippetAppearance.preferredColorSchemeChangeBehavior===StyleSwitch.PREFERRED_COLOR_SCHEME_CHANGE_BEHAVIOR.ONLY_WITHOUT_COOKIE&&
currentlyActivatedPath!==null
){
return;
}
const cookieSettings=this.settings.cookie;
const changeBehavior=this.settings.resultSnippetAppearance.preferredColorSchemeChangeBehavior;
const rootElement=this.rootElement;
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change',StyleSwitch.preferredColorSchemeChangeListener.bind(null,outputFormat,cookieSettings,changeBehavior,rootElement,interestStyleSheets),{
capture:false,
once:false,
passive:true
});
}
async run()
{
this.checkRequirements();
this.prepareRootElement();
let{currentlyActivatedPath,byNakedDay}=await this.getCurrentlyActivatedStyleSheetsPath();
const interestStyleSheets=this.getCleanedStyleSheetsObject();
if(await this.celebrateNakedDay(interestStyleSheets)){
currentlyActivatedPath='';
}
if(await this.cancelNakedDay(byNakedDay)){
currentlyActivatedPath=null;
}
const outputFormat=this.determineTypeOfOutputElement(interestStyleSheets);
if(outputFormat===StyleSwitch.OUTPUT_FORMATS.SWITCH){
this.createSwitch(interestStyleSheets,currentlyActivatedPath);
}else if(outputFormat===StyleSwitch.OUTPUT_FORMATS.RADIOS){
this.createRadioList(interestStyleSheets,currentlyActivatedPath);
}else if(outputFormat===StyleSwitch.OUTPUT_FORMATS.SELECT){
this.createSelect(interestStyleSheets,currentlyActivatedPath);
}else{
return null;
}
this.swapSelectionOnCookieChange(outputFormat,interestStyleSheets);
this.swapSelectionOnPreferredColorSchemeChange(outputFormat,currentlyActivatedPath,interestStyleSheets);
return this.rootElement;
}
};
Object.defineProperty(StyleSwitch,'DEFAULT_SETTINGS',{
get:function()
{
return{
settingsIdentifier:'styleSwitchSettings',
customElementName:'style-switch',
styleLinksQSA:'link[rel~=stylesheet]',
rootElementQS:'#style-switch',
cookie:{
name:'stylesheets',
timeBeforeExpire:365*24*60*60*1000,
partitioned:true,
path:'/',
sameSite:('strict'),
},
texts:{
caption:'Style switch',
nakedStyleCaption:'Without style (naked HTML)',
switch:{
caption:'',
title:'',
versusDividerForRadio:' / ',
stateOnCaption:'on',
stateOffCaption:'off',
},
select:{
caption:'',
optGroupLabelForStyles:'',
otpGroupLabelForNaked:'',
},
radioList:{
caption:'',
}
},
nakedStyle:{
use:false,
celebrateNakedDay:{
switchAutomatically:false,
monthNumber:3,
dayNumber:9
}
},
resultSnippetAppearance:{
idPrefix:'style-switch-result-',
defaultResultSnippetElement:'div',
outputFormat:StyleSwitch.OUTPUT_FORMATS.SELECT,
preferredColorSchemeChangeBehavior:StyleSwitch.PREFERRED_COLOR_SCHEME_CHANGE_BEHAVIOR.ONLY_WITHOUT_COOKIE,
reverseOrder:false,
switch:{
useRolesAsTitle:true,
labelClassName:'switch',
captionElementName:('strong'),
visualSwitchClassName:'visual',
stateClassName:'state',
statusElementName:('small'),
},
select:{
useRoleAsOptionTitle:true,
captionElementName:'strong',
},
radioList:{
captionElementName:'h3',
useRoleAsItemTitle:true,
},
},
autoRun:true,
};
},
configurable:false,
enumerable:true,
});
const ss=new StyleSwitch();
let result=null;
try{
result=await ss.autoRunResult;
}catch(error){
console.error(error);
}
export{StyleSwitch,result};
