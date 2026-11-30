"use strict";
const ContentTypeCheckerInternal=class
{
#settings={
testingFileExtensions:{
js:ContentTypeChecker.REPORT_TYPE.WARNING,
mjs:ContentTypeChecker.REPORT_TYPE.ALERT,
css:ContentTypeChecker.REPORT_TYPE.WARNING,
json:ContentTypeChecker.REPORT_TYPE.WARNING,
},
contentTypes:{
js:{
supported:[
'text/javascript'
],
deprecated:[
'application/javascript',
'application/ecmascript',
'text/ecmascript'
],
nonStandard:[
'application/x-ecmascript',
'application/x-javascript',
'text/javascript1.0',
'text/javascript1.1',
'text/javascript1.2',
'text/javascript1.3',
'text/javascript1.4',
'text/javascript1.5',
'text/jscript',
'text/livescript',
'text/x-ecmascript',
'text/x-javascript'
],
},
css:{
supported:[
'text/css'
],
},
json:{
supported:[
'application/json',
'application/ld+json',
'application/manifest+json',
'application/problem+json',
'application/schema+json',
'application/activity+json',
],
deprecated:[
'application/javascript',
'text/javascript',
'text/json'
],
},
},
modulesImportPath:'./modules',
texts:{
jsDeprecatedMimeType:'Javascript file extension ".${fileExtension}" is associated with content type ${contentType} (for example file ${pathToFile} ). This is marked as deprecated ( https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/MIME_types#textjavascript ) only proper mime type is now ${properJsFileType} .',
jsNonStandardMimeType:'Javascript file extension ".${fileExtension}" is associated with content type ${contentType} (for example file ${pathToFile} ). This is marked as non-standard ( https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/MIME_types#textjavascript ) only proper mime type is now ${properJsFileType} .',
jeErrorMimeType:'Javascript file extension ".${fileExtension}" (for example file ${pathToFile} ). Is NOT associated with content type for javascript. Only proper mime type is now ${properJsFileType} .',
universalDeprecatedMimeType:'File extension ".${fileExtension}" is associated with content type ${contentType} (for example file ${pathToFile} ). This is marked as deprecated.',
universalNonStandardMimeType:'File extension ".${fileExtension}" is associated with content type ${contentType} (for example file ${pathToFile} ). This is marked as non-standard.',
universalErrorMimeType:'Javascript file extension ".${fileExtension}" (for example file ${pathToFile} ). Is NOT associated with correct content type.',
properTypesSeparator:', ',
},
autoRun:true,
};
getSettings()
{
return this.#settings;
}
setSettings(newSettings={})
{
this.#settings=ContentTypeCheckerInternal.#deepAssign(this.#settings,newSettings);
}
#result=[];
getResult()
{
return this.#result;
}
setResult(result=[])
{
this.#result=result;
}
constructor(settingsElementId='content-type-checker-settings')
{
Object.defineProperty(this,'settings',{
configurable:true,
enumerable:true,
get:this.getSettings,
set:this.setSettings
});
Object.defineProperty(this,'result',{
configurable:false,
enumerable:false,
get:this.getResult,
set:this.setResult
});
const searchParams=new URL(import.meta.url).searchParams;
if(searchParams.has('settings')){
const jsonInString=(searchParams.get('settings'));
this.settings=JSON.parse(jsonInString);
}
const settingsElement=document.getElementById(settingsElementId);
if(settingsElement&&settingsElement instanceof HTMLScriptElement){
const jsonInElement=(settingsElement);
this.settings=JSON.parse(jsonInElement.text);
}
}
static #deepAssign(...customArgs)
{
let currentLevel={};
loopThroughAllCustomArgs:
customArgs.forEach((source)=>
{
if(source instanceof Array){
currentLevel=source;
}else if(source!==null){
loopThroughKeyValPairsObject:
Object.entries(source).forEach(([key,value])=>
{
if(value instanceof Object&&key in currentLevel){
value=ContentTypeCheckerInternal.#deepAssign(currentLevel[key],value);
}
currentLevel={...currentLevel,[key]:value};
});
}
});
return currentLevel;
}
propagateReport(testingItem,reportResult)
{
let message='';
if(testingItem.fileExtension==='js'||testingItem.fileExtension==='mjs'){
if(reportResult==='deprecated'){
message=this.settings.texts.jsDeprecatedMimeType;
}else if(reportResult==='nonStandard'){
message=this.settings.texts.jsNonStandardMimeType;
}else{
message=this.settings.texts.jeErrorMimeType;
}
}else{
if(reportResult==='deprecated'){
message=this.settings.texts.universalDeprecatedMimeType;
}else if(reportResult==='nonStandard'){
message=this.settings.texts.universalNonStandardMimeType;
}else{
message=this.settings.texts.universalErrorMimeType;
}
}
message=(message).interpolate({
fileExtension:testingItem.fileExtension,
contentType:testingItem.contentType,
pathToFile:testingItem.path,
properJsFileType:this.settings.contentTypes.js.supported.join(this.settings.texts.properTypesSeparator),
});
if(testingItem.reportingType===ContentTypeChecker.REPORT_TYPE.ALERT){
alert(message);
}else if(testingItem.reportingType===ContentTypeChecker.REPORT_TYPE.WARNING){
console.warn(message);
}
}
static getCleanedContentType(contentType)
{
const parts=contentType.split(';');
return parts[0].trimEnd();
}
reportSingleResult(testingItem)
{
const cleanedContentType=ContentTypeCheckerInternal.getCleanedContentType(testingItem.contentType);
let currentFileExtension=testingItem.fileExtension;
if(currentFileExtension==='mjs'){
currentFileExtension='js';
}
if(
this.settings.contentTypes[currentFileExtension].supported&&
this.settings.contentTypes[currentFileExtension].supported.includes(cleanedContentType)
){
return;
}else if(
this.settings.contentTypes[currentFileExtension].deprecated&&
this.settings.contentTypes[currentFileExtension].deprecated.includes(cleanedContentType)
){
this.propagateReport(testingItem,'deprecated');
}else if(
this.settings.contentTypes[currentFileExtension].nonStandard&&
this.settings.contentTypes[currentFileExtension].nonStandard.includes(cleanedContentType)
){
this.propagateReport(testingItem,'nonStandard');
}else{
this.propagateReport(testingItem,'error');
}
};
reportResults(testingResults)
{
const returnReport=[];
loopThroughAllResults:
testingResults.forEach((testingItem)=>
{
if(testingItem.reportingType===ContentTypeChecker.REPORT_TYPE.OBJECT){
delete testingItem.reportingType;
returnReport.push(testingItem);
}else{
this.reportSingleResult(testingItem);
}
});
if(returnReport.length){
return returnReport;
}
}
checkRequirements()
{
if(!this.settings){
throw new Error('Settings object is missing');
}
}
static async prepareFetches(testingFileExtensionsObject)
{
const promises=[];
loopThroughDocumentsFoundPaths:
testingFileExtensionsObject.forEach((testingItem)=>
{
promises.push(fetch(testingItem.path,{
method:'HEAD',
credentials:'omit',
cache:'no-store',
referrerPolicy:'no-referrer',
redirect:'follow',
mode:'cors'
}).then((response)=>
{
if(response&&response.ok&&response.status===200){
return response.headers.get('content-type');
}
throw new Error('Cannot fetch :(');
}).then((contentType)=>
{
if(contentType){
testingItem.contentType=contentType;
return testingItem;
}
throw new Error('Content type of file '+testingItem.path+' not found');
}).catch((error)=>
{
return Promise.reject(error);
})
);
});
return promises;
}
findPathToFirstFile(foundElements,fileExtension='mjs')
{
loopThroughDocumentsFoundElements:
for(const element of foundElements){
let path=''
if(element instanceof HTMLScriptElement){
const scriptElement=(element);
path=scriptElement.src;
}else if(element instanceof HTMLLinkElement){
const linkElement=(element);
path=linkElement.href;
}
if(path
&&(path.endsWith('.'+fileExtension)
||path.includes('.'+fileExtension+'?')
)
){
return path;
}
}
return null;
};
prepareTestingObject()
{
const testingFileExtensionsObject=[];
loopThroughPossibleFileExtensions:
Object.entries(this.settings.testingFileExtensions).forEach(([
fileExtension,
reportingType
])=>
{
let firstTestingFileSrc='';
let scriptElements=document.head.getElementsByTagName('script');
if(scriptElements.length){
firstTestingFileSrc=this.findPathToFirstFile(scriptElements,fileExtension)??'';
}
if(!firstTestingFileSrc){
firstTestingFileSrc=this.findPathToFirstFile(document.body.getElementsByTagName('script'),fileExtension)??'';
}
if(!firstTestingFileSrc){
firstTestingFileSrc=this.findPathToFirstFile(document.querySelectorAll('link[rel=preload], link[rel~=stylesheet]'),fileExtension)??'';
}
if(firstTestingFileSrc){
testingFileExtensionsObject.push({
fileExtension:fileExtension,
path:firstTestingFileSrc,
reportingType:reportingType,
contentType:''
});
}
});
return testingFileExtensionsObject;
}
static async loadExternalFunctions()
{
const resolveFromImportmap=(moduleName)=>
{
const importmapScripts=document.querySelectorAll('script[type="importmap"]');
for(const script of importmapScripts){
try{
const importmap=JSON.parse(script.text);
if(importmap.imports&&moduleName in importmap.imports){
const filePath=importmap.imports[moduleName];
const integrity=(importmap.integrity&&filePath in importmap.integrity)
?importmap.integrity[filePath]
:'';
return{path:filePath,integrity:integrity};
}
}catch{}
}
return{path:moduleName,integrity:''};
};
return Promise.all([
{name:'interpolate',appendInto:String},
].map(async({name,appendInto})=>
{
if(!Object.hasOwn(appendInto,name)){
const{path,integrity}=resolveFromImportmap(name);
const response=await fetch(path,{integrity});
if(!response.ok){
throw new Error('Integrity check failed for '+name);
}
const text=await response.text();
const blob=new Blob([text],{type:'application/javascript'});
const module=await import(URL.createObjectURL(blob));
return new module.append(appendInto);
}
}));
}
updatePathByBase()
{
const possibleBaseElement=document.head.querySelector('base');
if(possibleBaseElement&&possibleBaseElement.href){
this.settings.modulesImportPath=possibleBaseElement.href+this.settings.modulesImportPath;
}
}
async run()
{
this.checkRequirements();
this.updatePathByBase();
await ContentTypeChecker.loadExternalFunctions();
const testingObject=this.prepareTestingObject();
const promises=await ContentTypeCheckerInternal.prepareFetches(testingObject);
const testingResults=await Promise.all(promises);
return this.reportResults(testingResults);
}
}
/**
 * @class
 * @description Checks if (some important) files by extension have corresponding mime types
 * @extends ContentTypeCheckerInternal
 * @version 0.2
 * @since Q4 2026
 * @file content-type-checker.js
 * @license CC-BY-SA-4.0
 * @author ic<ic.czech+content-type-checker@gmail.com>
 * @returns {void|Array.<{ fileExtension: string, path: string; contentType: string; }>}
 */
class ContentTypeChecker extends ContentTypeCheckerInternal
{
constructor(settingsElementId='content-type-checker-settings')
{
super(...arguments);
if(this.settings.autoRun){
this.result=this.run();
}
}
};
Object.defineProperty(ContentTypeChecker,'REPORT_TYPE',{
value:{
ALERT:'alert',
WARNING:'warning',
OBJECT:'object',
},
configurable:false,
enumerable:true,
writable:false,
});
const ctc=new ContentTypeChecker();
const result=await ctc.result;
export{ContentTypeChecker,result};
