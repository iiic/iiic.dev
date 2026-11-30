const CHECKER_MODULE='./content-type-checker.js?v0.2';
const LOADED_ATTRIBUTE='data-module-loaded';
const MODULE_FAILED_ATTRIBUTE='data-module-failed';
const SETTINGS_ELEMENT_ID='content-type-checker-settings';
const OUTPUT_ELEMENT_ID='ddt-content-type-check';
const NOTICE_ERROR_CLASS='notice-error';
const NOTICE_WARNING_CLASS='notice-warning';
const FAILED_ATTRIBUTE='data-failed';
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const element=[...document.querySelectorAll('script[type="module"][integrity]')].find((script)=>script.src===url);
const settle=()=>
{
if(element.hasAttribute(MODULE_FAILED_ATTRIBUTE)){
reject(new Error('knihovna kontroly neprošla kontrolou integrity (SRI) nebo se nenačetla: '+url));
}else if(element.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(url));
}else{
return false;
}
return true;
};
if(!element){
reject(new Error('ve stránce chybí <script type="module" integrity> pro '+url));
}else if(!settle()){
element.addEventListener('load',settle,{once:true});
element.addEventListener('error',settle,{once:true});
}
});
const output=document.getElementById(OUTPUT_ELEMENT_ID);
const show=(messages,isError)=>
{
if(!output||!messages.length){
return;
}
const list=output.querySelector('ul')??output.appendChild(document.createElement('ul'));
for(const message of messages){
const item=document.createElement('li');
item.textContent=message;
list.append(item);
}
output.classList.add(isError?NOTICE_ERROR_CLASS:NOTICE_WARNING_CLASS);
output.hidden=false;
};
const showFailure=(error)=>
{
console.warn(error);
show([`${output?.getAttribute(FAILED_ATTRIBUTE)??''} ${error?.message??String(error)}`.trim()],false);
};
const ContentTypeChecker=await importVerified(CHECKER_MODULE).then((module)=>module.ContentTypeChecker,(error)=>
{
showFailure(error);
return null;
});
class DashboardContentTypeChecker extends(ContentTypeChecker??class{})
{
problems=[];
propagateReport(testingItem,reportResult)
{
const texts=this.settings.texts;
const isJavascript=testingItem.fileExtension==='js'||testingItem.fileExtension==='mjs';
let message=isJavascript?texts.jeErrorMimeType:texts.universalErrorMimeType;
if(reportResult==='deprecated'){
message=isJavascript?texts.jsDeprecatedMimeType:texts.universalDeprecatedMimeType;
}else if(reportResult==='nonStandard'){
message=isJavascript?texts.jsNonStandardMimeType:texts.universalNonStandardMimeType;
}
message=message.interpolate({
fileExtension:testingItem.fileExtension,
contentType:testingItem.contentType,
pathToFile:testingItem.path,
properJsFileType:this.settings.contentTypes.js.supported.join(texts.properTypesSeparator),
});
this.problems.push({level:testingItem.reportingType??ContentTypeChecker.REPORT_TYPE.WARNING,message});
console.warn(message);
}
}
if(ContentTypeChecker){
const checker=new DashboardContentTypeChecker(SETTINGS_ELEMENT_ID);
checker.run()
.then(()=>
{
show(checker.problems.map((problem)=>problem.message),checker.problems.some((problem)=>problem.level===ContentTypeChecker.REPORT_TYPE.ALERT));
})
.catch(showFailure);
}
