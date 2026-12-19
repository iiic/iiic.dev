const SETTINGS_ID='ddt-search-console-settings';
const PART_ATTRIBUTE='data-ddt-search-console';
const PARTS=Object.freeze({
CONNECTION:'connection',
SITES:'sites',
SITEMAPS:'sitemaps',
INSPECT:'inspect',
});
const ACTIONS=Object.freeze({
SUBMIT_SITEMAP:'submit-sitemap',
DELETE_SITEMAP:'delete-sitemap',
INSPECT:'inspect',
});
const DATA_MODULE='./analytics-data.mjs';
const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const settings=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'{}');
const classes=settings.classes??{};
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const script=[...document.querySelectorAll('script[type="module"][integrity]')].find((node)=>new URL(node.src).pathname===new URL(url).pathname);
const settle=()=>
{
if(script.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+url));
}else if(script.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(script.src));
}else{
return false;
}
return true;
};
if(!script){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+url));
}else if(!settle()){
script.addEventListener('load',settle,{once:true});
script.addEventListener('error',settle,{once:true});
}
});
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const enumText=function(group,value)
{
return String(settings.texts?.[group]?.[value]??value??'');
};
const codeText=function(error,message='')
{
const code=typeof error==='string'?error:error?.code;
const detail=typeof error==='string'?message:String(error?.message??'');
const template=settings.codes?.[code];
return template?String(template).replace('%s',detail):(detail||String(code??''));
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
const list=[classNames].flat().filter(Boolean);
if(list.length){
node.className=list.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
const button=function(label,onClick,primary=false)
{
const node=element('button',[classes.button,primary?classes.buttonPrimary:''],[label]);
node.type='button';
node.addEventListener('click',onClick);
return node;
};
const externalLink=function(url,label)
{
const anchor=element('a',[],[label,' ',element('span',classes.externalIcon),element('span',classes.screenReader,[text('newWindow')])]);
anchor.href=url;
anchor.target='_blank';
anchor.rel='noopener noreferrer';
anchor.querySelector('span')?.setAttribute('aria-hidden','true');
return anchor;
};
const notice=function(kind,content)
{
return element('div',[classes.notice,classes[kind],classes.inline],[element('p',[],content)]);
};
const formatNumber=function(value,options={})
{
return new Intl.NumberFormat(settings.locale,options).format(Number(value)||0);
};
const formatTime=function(value)
{
const time=typeof value==='number'?value*1000:Date.parse(String(value??''));
return Number.isFinite(time)?new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(time):'–';
};
const formatDate=function(date)
{
const time=Date.parse(String(date)+'T00:00:00Z');
return Number.isFinite(time)?new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeZone:'UTC'}).format(time):String(date);
};
const consoleUrl=function(base,property)
{
return base+'?resource_id='+encodeURIComponent(property);
};
const table=function(caption,head,rows,extraClasses=[])
{
return element('table',[classes.widefat,classes.striped,...extraClasses],[
element('caption',classes.screenReader,[caption]),
element('thead',[],[element('tr',[],head.map((label)=>{
const cell=element('th',[],[label]);
cell.scope='col';
return cell;
}))]),
element('tbody',[],rows.map((row)=>element('tr',[],row.map((value,index)=>{
const cell=element(index===0?'th':'td',[],[value].flat());
if(index===0){
cell.scope='row';
}
return cell;
})))),
]);
};
const stateRow=function(state,label,content)
{
const icon=element('span',[classes.dashicons,classes.icons?.[state]??'']);
icon.setAttribute('aria-hidden','true');
const header=element('th',[],[icon,label]);
header.scope='row';
return element('tr',[classes.statePrefix+state],[header,element('td',[],[element('p',[],[content].flat())])]);
};
let dialogicPromise=null;
const getDialogic=function()
{
dialogicPromise??=Promise.all(DIALOGIC_MODULES.map(importVerified)).then((modules)=>modules[1].Dialogic);
dialogicPromise.catch(()=>
{
dialogicPromise=null;
});
return dialogicPromise;
};
const confirmDialog=async function(title,message,confirmLabel)
{
const Dialogic=await getDialogic();
return new Promise((resolve)=>
{
const form=element('form');
const confirmButton=element('button',[classes.button,classes.buttonPrimary],[confirmLabel]);
confirmButton.type='submit';
confirmButton.value=CONFIRM_VALUE;
const cancelButton=element('button',[classes.button],[text('cancel')]);
cancelButton.type='submit';
cancelButton.value='';
form.append(element('p',[],[message]),element('p',[classes.dialogButtons],[confirmButton,cancelButton]));
const{scrollX,scrollY}=window;
const dialog=new Dialogic(title,{requireInteraction:true,silent:true,vibrate:0},settings.dialogicSettingsId);
if(window.scrollX!==scrollX||window.scrollY!==scrollY){
window.scrollTo(scrollX,scrollY);
}
(document.getElementById(dialog.getAttribute('aria-describedby')??'')??dialog).append(form);
let answered=false;
const answer=(confirmed)=>
{
if(answered){
return;
}
answered=true;
resolve(confirmed);
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
};
form.addEventListener('submit',(event)=>
{
event.preventDefault();
answer(event.submitter instanceof HTMLButtonElement&&event.submitter.value===CONFIRM_VALUE);
});
dialog.addEventListener('close',()=>answer(false));
cancelButton.focus({preventScroll:true});
});
};
const ajax=async function(fields)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new Error(text('tokenFailed',error?.name==='TimeoutError'?text('timeout'):String(error?.message??error)));
}
const data=await response.json().catch(()=>null);
if(!data?.success){
throw new Error(text('tokenFailed',data?.data?.message??text('http',response.status)));
}
return data.data;
};
const runAction=async function(kind,url)
{
const{token}=await ajax({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce,[settings.fields.kind]:kind,[settings.fields.url]:url});
let response;
try{
response=await fetch(settings.endpoint,{
method:'POST',
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new Error(error?.name==='TimeoutError'?text('timeout'):text('network',settings.endpoint));
}
const data=await response.json().catch(()=>null);
if(!response.ok){
throw new Error(typeof data?.error==='string'?codeText(data.error,String(data.message??'')):(response.status===404?text('notDeployed',settings.endpoint):text('http',response.status)));
}
return data??{};
};
let data=null;
let loadState={loading:false,error:null};
const sitemapState={busy:'',error:null,message:null};
const inspectState={busy:false,error:null,result:null,url:settings.homeUrl??''};
const parts=Object.fromEntries([...document.querySelectorAll('['+PART_ATTRIBUTE+']')].map((node)=>[node.getAttribute(PART_ATTRIBUTE),node]));
const recordOf=()=>data?.getRecord(settings.source)??null;
const consoleOf=()=>recordOf()?.report?.searchConsole??null;
const canWrite=function()
{
return(settings.fullPermissions??[]).includes(consoleOf()?.property?.permissionLevel);
};
const reload=async function(fresh)
{
loadState={loading:true,error:null};
render();
try{
const result=await data.load(settings.source,{fresh});
loadState={loading:false,error:result.warning};
}catch(error){
loadState={loading:false,error:data.errorText(error)};
}
render();
};
const connectionContent=function()
{
const record=recordOf();
const report=record?.report??null;
const sc=report?.searchConsole??null;
const content=[];
if(settings.problem){
content.push(notice('noticeWarning',[settings.problem]));
}
if(loadState.error){
content.push(notice('noticeError',[text('loadFailed',loadState.error)]));
}
const rows=[];
if(report){
const keySet=report.settings?.key===true;
rows.push(stateRow(keySet&&!report.settings?.keyError?'ok':'error',text('keyLabel'),[keySet?(report.settings?.keyError?codeText(report.settings.keyError):text('keySet',settings.keySecret)):text('keyMissing',settings.keySecret)]));
if(report.settings?.serviceAccount){
const email=element('code',[],[report.settings.serviceAccount]);
const copy=button(text('copy'),async()=>{
try{
await navigator.clipboard.writeText(report.settings.serviceAccount);
copy.textContent=text('copied');
}catch{
copy.textContent=text('copyFailed');
}
});
rows.push(stateRow('info',text('accountLabel'),[email,' ',copy,element('br'),element('small',[],[text('accountHint')])]));
}
const property=sc?.property?.siteUrl??report.target?.property??settings.property;
if(sc?.error){
rows.push(stateRow('error',text('propertyLabel'),[element('code',[],[property||'–']),' – ',codeText(sc.error),...(sc.error.code==='property-access'&&property?[' ',externalLink(consoleUrl(settings.links.users,property),text('openUsers'))]:[])]));
}else if(sc?.property){
rows.push(stateRow('ok',text('propertyLabel'),[element('code',[],[property]),' – ',text('permission',enumText('permissions',sc.property.permissionLevel)),' ',externalLink(consoleUrl(settings.links.console,property),text('openConsole'))]));
if(!canWrite()){
rows.push(stateRow('warning',text('writeLabel'),[text('writeMissing')]));
}
}
const errors=[];
if(sc&&!sc.error){
for(const[name,part]of[[text('partDays'),sc.days],[text('partSitemaps'),sc.sitemaps],[text('partSites'),sc.sites]]){
if(part?.error){
errors.push(name+': '+codeText(part.error));
}
}
for(const[period,top]of Object.entries(sc.top??{})){
for(const[name,part]of Object.entries(top??{})){
if(part?.error){
errors.push(text('partTop',period,name)+': '+codeText(part.error));
}
}
}
}
if(errors.length){
rows.push(stateRow('warning',text('partErrors'),[element('ul',[],errors.slice(0,6).map((item)=>element('li',[],[item])))]));
}
const window=sc?.window;
const saved=[text('savedAt',formatTime(Number(record.savedAt)))];
if(window?.lastDate){
saved.push(' ',text('lastDate',formatDate(window.lastDate)));
}
if(record.unsaved){
saved.push(' ',text('unsaved'));
}
rows.push(stateRow('info',text('savedLabel'),saved));
}else if(!loadState.loading&&!settings.problem){
content.push(element('p',[],[text('never')]));
}
if(rows.length){
content.push(element('table',[classes.widefat,classes.results],[element('caption',classes.screenReader,[text('connectionCaption')]),element('tbody',[],rows)]));
}
const reloadButton=button(loadState.loading?text('loading'):text('reload'),()=>reload(true));
reloadButton.disabled=loadState.loading||Boolean(settings.problem);
content.push(element('p',[classes.actions],[reloadButton,element('span',[],[loadState.loading?text('loadingHint'):''])]));
return content;
};
const sitesContent=function()
{
const sites=consoleOf()?.sites;
if(sites?.error){
return[notice('noticeError',[codeText(sites.error)])];
}
const items=Array.isArray(sites?.items)?sites.items:[];
if(!items.length){
return[element('p',[],[recordOf()?.report?.settings?.serviceAccount?text('noSites'):text('sitesUnknown')])];
}
const input=document.getElementById(settings.propertyInput);
const current=recordOf()?.report?.target?.property??settings.property;
const list=document.getElementById(settings.propertiesListId);
if(list){
list.replaceChildren(...items.map((item)=>{
const option=element('option');
option.value=item.siteUrl;
return option;
}));
}
return[table(text('sitesCaption'),[text('siteColumn'),text('permissionColumn'),''],items.map((item)=>{
const use=item.siteUrl===current?element('strong',[],[text('currentProperty')]):button(text('useProperty'),()=>{
if(input){
input.value=item.siteUrl;
input.focus();
input.dispatchEvent(new Event('input',{bubbles:true}));
use.replaceWith(element('span',[],[text('saveToApply')]));
}
});
use.disabled=!input||item.permissionLevel==='siteUnverifiedUser';
return[element('code',[],[item.siteUrl]),enumText('permissions',item.permissionLevel),[use]];
}))];
};
const sitemapAction=async function(kind,url)
{
if(kind===ACTIONS.DELETE_SITEMAP&&!await confirmDialog(text('deleteTitle'),text('deleteQuestion',url),text('deleteConfirm')).catch((error)=>{
sitemapState.error=String(error?.message??error);
render();
return false;
})){
return;
}
Object.assign(sitemapState,{busy:url,error:null,message:null});
render();
try{
await runAction(kind,url);
sitemapState.message=text(kind===ACTIONS.SUBMIT_SITEMAP?'submitted':'deleted',url);
sitemapState.busy='';
await reload(true);
}catch(error){
Object.assign(sitemapState,{busy:'',error:String(error?.message??error)});
render();
}
};
const sitemapsContent=function()
{
const sc=consoleOf();
const content=[];
if(sitemapState.message){
content.push(notice('noticeSuccess',[sitemapState.message]));
}
if(sitemapState.error){
content.push(notice('noticeError',[sitemapState.error]));
}
if(!sc||sc.error){
content.push(element('p',[],[text('sitemapsUnavailable')]));
return content;
}
const writable=canWrite();
if(sc.sitemaps?.error){
content.push(notice('noticeError',[codeText(sc.sitemaps.error)]));
}else{
const items=Array.isArray(sc.sitemaps?.items)?sc.sitemaps.items:[];
if(items.length){
content.push(table(text('sitemapsCaption'),[text('sitemapColumn'),text('sitemapType'),text('sitemapSubmitted'),text('sitemapDownloaded'),text('sitemapState'),text('sitemapUrls'),''],items.map((item)=>{
const states=[];
if(item.isPending){
states.push(text('pending'));
}
if(item.errors){
states.push(text('errors',formatNumber(item.errors)));
}
if(item.warnings){
states.push(text('warnings',formatNumber(item.warnings)));
}
const submitted=(item.contents??[]).reduce((sum,part)=>sum+(Number(part.submitted)||0),0);
const resubmit=button(text('resubmit'),()=>sitemapAction(ACTIONS.SUBMIT_SITEMAP,item.path));
const remove=button(text('delete'),()=>sitemapAction(ACTIONS.DELETE_SITEMAP,item.path));
resubmit.disabled=remove.disabled=!writable||sitemapState.busy!=='';
return[
externalLink(item.path,item.path),
[enumText('sitemapTypes',item.type),item.isSitemapsIndex?' '+text('sitemapIndex'):''].join(''),
formatTime(item.lastSubmitted),
formatTime(item.lastDownloaded),
states.length?states.join(', '):text('sitemapOk'),
submitted?formatNumber(submitted):'–',
[resubmit,' ',remove],
];
})));
}else{
content.push(element('p',[],[text('noSitemaps')]));
}
}
const form=element('form',[classes.actions]);
const id=settings.rootId+'-sitemap-url';
const input=element('input',[classes.regularText,classes.code]);
Object.assign(input,{type:'url',id,required:true,value:settings.sitemapUrl??'',spellcheck:false});
const label=element('label',[],[text('sitemapUrlLabel')]);
label.htmlFor=id;
const submit=element('button',[classes.button,classes.buttonPrimary],[sitemapState.busy===input.value&&sitemapState.busy!==''?text('sending'):text('submit')]);
submit.type='submit';
submit.disabled=!writable||sitemapState.busy!=='';
form.append(label,input,submit);
form.addEventListener('submit',(event)=>{
event.preventDefault();
sitemapAction(ACTIONS.SUBMIT_SITEMAP,input.value.trim());
});
content.push(form);
content.push(element('p',[classes.description],[writable?text('sitemapsNote'):text('writeMissing'),' ',externalLink(consoleUrl(settings.links.sitemaps,sc.property?.siteUrl??settings.property),text('openSitemaps'))]));
return content;
};
const inspectContent=function()
{
const content=[];
const form=element('form',[classes.actions]);
const id=settings.rootId+'-inspect-url';
const input=element('input',[classes.regularText,classes.code]);
Object.assign(input,{type:'url',id,required:true,value:inspectState.url,spellcheck:false});
input.addEventListener('input',()=>{
inspectState.url=input.value;
});
const label=element('label',[],[text('inspectLabel')]);
label.htmlFor=id;
const submit=element('button',[classes.button,classes.buttonPrimary],[inspectState.busy?text('inspecting'):text('inspect')]);
submit.type='submit';
submit.disabled=inspectState.busy||Boolean(settings.problem)||Boolean(consoleOf()?.error);
form.append(label,input,submit);
form.addEventListener('submit',async(event)=>{
event.preventDefault();
Object.assign(inspectState,{busy:true,error:null,url:input.value.trim()});
render(PARTS.INSPECT);
try{
const result=await runAction(ACTIONS.INSPECT,inspectState.url);
Object.assign(inspectState,{busy:false,result:{url:inspectState.url,...result.inspection}});
}catch(error){
Object.assign(inspectState,{busy:false,error:String(error?.message??error)});
}
render(PARTS.INSPECT);
parts[PARTS.INSPECT]?.querySelector('table, .'+classes.notice)?.focus?.();
});
content.push(form,element('p',[classes.description],[text('inspectNote')]));
if(inspectState.error){
content.push(notice('noticeError',[inspectState.error]));
}
const result=inspectState.result;
if(result){
const index=result.index??{};
const state={PASS:'ok',FAIL:'error',PARTIAL:'warning',NEUTRAL:'warning'}[index.verdict]??'info';
const rows=[
stateRow(state,text('inspectVerdict'),[enumText('verdicts',index.verdict??'VERDICT_UNSPECIFIED'),index.coverageState?' – '+index.coverageState:'']),
stateRow('info',text('inspectCrawl'),[index.lastCrawlTime?formatTime(index.lastCrawlTime):text('neverCrawled'),index.crawledAs?' ('+enumText('crawledAs',index.crawledAs)+')':'']),
stateRow(index.pageFetchState&&index.pageFetchState!=='SUCCESSFUL'?'warning':'info',text('inspectFetch'),[enumText('fetch',index.pageFetchState??'–')]),
stateRow(index.robotsTxtState==='DISALLOWED'?'error':'info',text('inspectRobots'),[enumText('robots',index.robotsTxtState??'–')]),
stateRow(index.indexingState&&index.indexingState!=='INDEXING_ALLOWED'?'error':'info',text('inspectIndexing'),[enumText('indexing',index.indexingState??'–')]),
];
if(index.googleCanonical||index.userCanonical){
const same=index.googleCanonical===index.userCanonical;
rows.push(stateRow(same||!index.googleCanonical?'info':'warning',text('inspectCanonical'),[text('canonicalGoogle',index.googleCanonical??'–'),element('br'),text('canonicalUser',index.userCanonical??'–')]));
}
if(index.sitemap?.length){
rows.push(stateRow('info',text('inspectSitemaps'),[index.sitemap.join(', ')]));
}
if(result.richResults){
rows.push(stateRow({PASS:'ok',FAIL:'error'}[result.richResults.verdict]??'warning',text('inspectRich'),[enumText('verdicts',result.richResults.verdict),': ',(result.richResults.items??[]).map((item)=>item.type+(item.issues?.length?' ('+item.issues.map((issue)=>issue.message).join('; ')+')':'')).join(', ')||'–']));
}
const resultTable=element('table',[classes.widefat,classes.results],[element('caption',[],[text('inspectCaption',result.url)]),element('tbody',[],rows)]);
resultTable.tabIndex=-1;
content.push(resultTable);
if(result.link){
content.push(element('p',[],[externalLink(result.link,text('openInspection'))]));
}
}
return content;
};
const BUILDERS={
[PARTS.CONNECTION]:connectionContent,
[PARTS.SITES]:sitesContent,
[PARTS.SITEMAPS]:sitemapsContent,
[PARTS.INSPECT]:inspectContent,
};
const render=function(only=null)
{
for(const[name,root]of Object.entries(parts)){
if(!BUILDERS[name]||(only&&only!==name)){
continue;
}
try{
root.replaceChildren(...BUILDERS[name]());
}catch(error){
console.error('Google Search Console, část '+name+':',error);
root.replaceChildren(notice('noticeError',[String(error?.message??error)]));
}
}
};
if(Object.keys(parts).length){
importVerified(DATA_MODULE).then((module)=>{
data=module;
data.subscribe((id)=>{
if(id===settings.source){
render();
}
});
render();
if(!settings.problem){
reload(false);
}
}).catch((error)=>{
console.error('Google Search Console:',error);
parts[PARTS.CONNECTION]?.replaceChildren(notice('noticeError',[String(error?.message??error)]));
});
}
