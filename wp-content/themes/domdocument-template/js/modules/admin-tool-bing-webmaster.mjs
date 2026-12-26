const SETTINGS_ID='ddt-bing-webmaster-settings';
const DATA_MODULE='./analytics-data.mjs';
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const MODES=Object.freeze({TOOL:'tool',DASHBOARD:'dashboard'});
const CONFIRM_VALUE='yes';
const ERROR_CODES=Object.freeze({
SITE_MISSING:'bing-site-missing',
SITE_UNVERIFIED:'bing-site-unverified',
});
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
const list=[classNames].flat(Infinity).filter(Boolean);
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
const icon=element('span',classes.externalIcon);
icon.setAttribute('aria-hidden','true');
const anchor=element('a',[],[label,' ',icon,element('span',classes.screenReader,[text('newWindow')])]);
anchor.href=url;
anchor.target='_blank';
anchor.rel='noopener noreferrer';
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
const portalUrl=function(base,site)
{
return site?base+'?siteUrl='+encodeURIComponent(site):base;
};
const table=function(caption,head,rows)
{
return element('table',[classes.widefat,classes.striped],[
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
const ajax=async function(kind,fields,failedText)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.actions[kind],[settings.nonceName]:settings.nonces[kind],...fields}),
signal:AbortSignal.timeout(settings.timeout*1000),
});
}catch(error){
throw new Error(text(failedText,error?.name==='TimeoutError'?text('timeout'):String(error?.message??error)));
}
const data=await response.json().catch(()=>null);
if(!data?.success){
throw new Error(text(failedText,data?.data?.message??text('http',response.status)));
}
return data.data;
};
const runAction=async function(kind,url)
{
const{token}=await ajax('token',{[settings.fields.kind]:kind,[settings.fields.url]:url},'tokenFailed');
let response;
try{
response=await fetch(settings.endpoint,{
method:'POST',
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout*1000),
});
}catch(error){
throw new Error(error?.name==='TimeoutError'?text('timeout'):text('network',settings.endpoint));
}
const data=await response.json().catch(()=>null);
if(!response.ok){
throw new Error(typeof data?.error==='string'?codeText(data.error,String(data.message??'')):(response.status===404?text('notDeployed',settings.endpoint):text('http',response.status)));
}
if(data?.version!==settings.responseVersion){
throw new Error(text('invalid'));
}
return data;
};
const logBody=document.querySelector('['+settings.attributes?.log+']');
const prependLogRow=function(view)
{
if(!logBody||!view){
return;
}
for(const row of[...logBody.querySelectorAll('tr:not([data-id])')]){
row.remove();
}
const row=element('tr',[],[view.time,view.user,view.change,view.result].map((value)=>element('td',[],[value])));
row.dataset.id=view.id;
logBody.prepend(row);
};
const logAction=async function(kind,url,ok,message='')
{
if(!(settings.loggedKinds??[]).includes(kind)){
return;
}
try{
const result=await ajax('log',{[settings.fields.kind]:kind,[settings.fields.url]:url,[settings.fields.result]:ok?settings.logOk:settings.logError,[settings.fields.message]:message},'logFailed');
prependLogRow(result.entry);
}catch(error){
showNotice('noticeWarning',[String(error?.message??error)]);
}
};
let data=null;
let loadState={loading:false,error:null};
const siteState={busy:'',message:null};
const sitemapState={busy:'',error:null,message:null,feeds:null};
const urlState={busy:false,error:null,result:null,url:settings.homeUrl??''};
const parts=Object.fromEntries([...document.querySelectorAll('['+settings.attributes?.part+']')].map((node)=>[node.getAttribute(settings.attributes.part),node]));
const statusNode=document.querySelector('['+settings.attributes?.status+']');
const noticeBox=document.querySelector('['+settings.attributes?.notice+']');
const showNotice=function(kind,content)
{
noticeBox?.replaceChildren(notice(kind,content));
};
const recordOf=()=>data?.getRecord(settings.source)??null;
const bingOf=()=>recordOf()?.report?.bing??null;
const siteEntryOf=function()
{
const bing=bingOf();
if(bing?.site){
return bing.site;
}
return(bing?.sites?.items??[]).find((item)=>item.url===settings.site)??null;
};
const isReady=()=>Boolean(bingOf()?.site?.verified)&&!bingOf()?.error;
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
sitemapState.feeds=null;
render();
markSeen();
};
let seenSavedAt=settings.seenSavedAt??null;
const markSeen=async function()
{
const record=recordOf();
if(!record||record.unsaved||!isReady()||!Array.isArray(bingOf()?.issues?.items)||Number(record.savedAt)===seenSavedAt){
return;
}
seenSavedAt=Number(record.savedAt);
try{
await ajax('seen',{},'seenFailed');
}catch(error){
console.warn('Bing Webmaster Tools – chyby procházení se nepodařilo označit jako viděné:',error);
}
};
const settingRows=Object.fromEntries([...document.querySelectorAll('['+settings.attributes?.row+']')].map((row)=>[row.getAttribute(settings.attributes.row),row]));
const saveSetting=async function(setting,value)
{
const row=settingRows[setting];
const controls=row?[...row.querySelectorAll('select, input, button')]:[];
controls.forEach((control)=>{
control.disabled=true;
});
if(statusNode){
statusNode.textContent=text('saving');
}
try{
const result=await ajax('setting',{[settings.fields.setting]:setting,[settings.fields.value]:value},'saveFailed');
const state=row?.querySelector('td');
state?.replaceChildren(element('strong',[],[result.label]));
prependLogRow(result.entry);
if(statusNode){
statusNode.textContent=result.entry?text('saved',result.label):text('unchanged');
}
noticeBox?.replaceChildren();
const siteChanged=result.site!==settings.site;
Object.assign(settings,{site:result.site,problem:result.problem,file:result.file});
if(setting===settings.settingIds.codes){
const input=row?.querySelector('input');
if(input){
input.value=(result.value??[]).join(' ');
}
}
if(siteChanged){
Object.assign(urlState,{result:null,error:null,url:settings.site});
Object.assign(sitemapState,{message:null,error:null,feeds:null});
siteState.message=null;
if(data&&!settings.problem){
data.resetToken();
await reload(true);
return true;
}
}
render();
return true;
}catch(error){
if(statusNode){
statusNode.textContent='';
}
showNotice('noticeError',[String(error?.message??error)]);
return false;
}finally{
controls.forEach((control)=>{
control.disabled=false;
});
}
};
const bindSettingRows=function()
{
const siteSelect=settingRows[settings.settingIds?.site]?.querySelector('select');
siteSelect?.addEventListener('change',()=>saveSetting(settings.settingIds.site,siteSelect.value));
const codesRow=settingRows[settings.settingIds?.codes];
const input=codesRow?.querySelector('input');
const save=codesRow?.querySelector('button');
save?.addEventListener('click',()=>saveSetting(settings.settingIds.codes,input?.value??''));
input?.addEventListener('keydown',(event)=>{
if(event.key==='Enter'){
event.preventDefault();
saveSetting(settings.settingIds.codes,input.value);
}
});
};
const updateSiteChoices=function()
{
const select=settingRows[settings.settingIds?.site]?.querySelector('select');
if(!select){
return;
}
const known=new Set([...select.options].map((option)=>option.value));
for(const item of bingOf()?.sites?.items??[]){
if(item?.url&&!known.has(item.url)&&item.url!==settings.defaultSite){
const option=element('option',[],[item.url]);
option.value=item.url;
select.append(option);
known.add(item.url);
}
}
};
const siteAction=async function(kind)
{
Object.assign(siteState,{busy:kind,message:null});
render(settings.parts.connection);
let ok=false;
let message='';
try{
const result=await runAction(kind,settings.site);
if(kind===settings.kinds.verifySite&&result.verified!==true){
message=text('notVerified',settings.site);
siteState.message={kind:'noticeWarning',text:message};
}else{
ok=true;
siteState.message={kind:'noticeSuccess',text:text(kind===settings.kinds.addSite?'added':'verified',settings.site)};
}
}catch(error){
message=String(error?.message??error);
siteState.message={kind:'noticeError',text:message};
}
siteState.busy='';
await logAction(kind,settings.site,ok,message);
await reload(true);
};
const siteRow=function()
{
const bing=bingOf();
const code=bing?.error?.code;
const entry=siteEntryOf();
const siteCode=element('code',[],[settings.site||'–']);
if(entry?.verified&&!bing?.error){
return[stateRow('ok',text('siteLabel'),[siteCode,' – ',text('siteVerified'),' ',externalLink(portalUrl(settings.links.portal,settings.site),text('openPortal'))])];
}
if(code===ERROR_CODES.SITE_MISSING){
const add=button(siteState.busy===settings.kinds.addSite?text('adding'):text('addSite'),()=>siteAction(settings.kinds.addSite),true);
add.disabled=siteState.busy!=='';
return[stateRow('warning',text('siteLabel'),[siteCode,' – ',text('siteMissing'),element('br'),element('small',[],[text('siteMissingHint')]),element('br'),add])];
}
if(code===ERROR_CODES.SITE_UNVERIFIED||(entry&&!entry.verified)){
const content=[siteCode,' – ',text('siteUnverified'),element('br'),element('small',[],[text('siteUnverifiedHint')])];
const stored=settings.file?.codes??[];
if(entry?.code){
content.push(element('br'),text('codeFromBing',''),element('code',[],[entry.code]),' ');
if(stored.includes(entry.code)){
content.push(element('em',[],[text('codeStored')]));
}else{
content.push(button(text('useCode'),()=>saveSetting(settings.settingIds.codes,[...stored,entry.code].join(' '))));
}
}
const verify=button(siteState.busy===settings.kinds.verifySite?text('verifying'):text('verifySite'),()=>siteAction(settings.kinds.verifySite),true);
verify.disabled=siteState.busy!=='';
content.push(element('br'),verify);
if(settings.file?.urls?.static&&stored.length){
content.push(' ',externalLink(settings.file.urls.static,text('fileCheck')));
}
return[stateRow('warning',text('siteLabel'),content)];
}
if(bing?.error){
return[stateRow('error',text('siteLabel'),[siteCode,' – ',codeText(bing.error)])];
}
return[];
};
const connectionContent=function()
{
const record=recordOf();
const report=record?.report??null;
const bing=report?.bing??null;
const content=[];
if(settings.problem){
content.push(notice('noticeWarning',[settings.problem]));
}
if(loadState.error){
content.push(notice('noticeError',[text('loadFailed',loadState.error)]));
}
if(siteState.message){
content.push(notice(siteState.message.kind,[siteState.message.text]));
}
const rows=[];
if(report){
const keySet=report.settings?.key===true;
const keyError=report.settings?.keyError;
rows.push(stateRow(keySet&&!keyError?'ok':'error',text('keyLabel'),[keySet?(keyError?codeText(keyError):text('keySet',settings.keySecret)):text('keyMissing',settings.keySecret)]));
if(keySet&&!keyError){
rows.push(...siteRow());
const others=(bing?.sites?.items??[]).filter((item)=>item.url!==settings.site).map((item)=>item.url);
if(others.length){
rows.push(stateRow('info',text('siteLabel'),[text('otherSites',others.join(', '))]));
}
}
const errors=[];
if(bing&&!bing.error){
for(const name of['days','crawl','feeds','issues']){
if(bing[name]?.error){
errors.push((settings.texts?.partNames?.[name]??name)+': '+codeText(bing[name].error));
}
}
const firstTop=Object.values(bing.top??{})[0]??{};
for(const name of['queries','pages']){
if(firstTop[name]?.error){
errors.push((settings.texts?.partNames?.[name]??name)+': '+codeText(firstTop[name].error));
}
}
}
if(errors.length){
rows.push(stateRow('warning',text('partErrors'),[element('ul',[],errors.map((item)=>element('li',[],[item])))]));
}
const saved=[text('savedAt',formatTime(Number(record.savedAt)))];
if(bing?.window?.lastDate){
saved.push(' ',text('lastDate',formatDate(bing.window.lastDate)));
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
reloadButton.disabled=loadState.loading||Boolean(settings.problem)||siteState.busy!=='';
content.push(element('p',[classes.actions],[reloadButton,' ',element('span',[],[loadState.loading?text('loadingHint'):''])]));
return content;
};
const sitemapAction=async function(kind,url)
{
if(kind===settings.kinds.removeFeed&&!await confirmDialog(text('removeTitle'),text('removeQuestion',url),text('removeConfirm')).catch((error)=>{
sitemapState.error=String(error?.message??error);
render(settings.parts.sitemaps);
return false;
})){
return;
}
Object.assign(sitemapState,{busy:url,error:null,message:null});
render(settings.parts.sitemaps);
try{
const result=await runAction(kind,url);
sitemapState.message=text(kind===settings.kinds.submitFeed?'submitted':'removed',url);
if(result.feeds&&!result.feeds.error){
sitemapState.feeds=result.feeds;
}
sitemapState.busy='';
await logAction(kind,url,true);
}catch(error){
Object.assign(sitemapState,{busy:'',error:String(error?.message??error)});
await logAction(kind,url,false,sitemapState.error);
}
render(settings.parts.sitemaps);
};
const sitemapsContent=function()
{
const content=[];
if(sitemapState.message){
content.push(notice('noticeSuccess',[sitemapState.message]));
}
if(sitemapState.error){
content.push(notice('noticeError',[sitemapState.error]));
}
if(!isReady()){
content.push(element('p',[],[text('sitemapsUnavailable')]));
return content;
}
const feeds=sitemapState.feeds??bingOf()?.feeds;
if(feeds?.error){
content.push(notice('noticeError',[codeText(feeds.error)]));
}else{
const items=Array.isArray(feeds?.items)?feeds.items:[];
if(items.length){
content.push(table(text('sitemapsCaption'),[text('sitemapColumn'),text('sitemapType'),text('sitemapState'),text('sitemapSubmitted'),text('sitemapCrawled'),text('sitemapUrls'),''],items.map((item)=>{
const resubmit=button(sitemapState.busy===item.url?text('sending'):text('resubmit'),()=>sitemapAction(settings.kinds.submitFeed,item.url));
const remove=button(text('remove'),()=>sitemapAction(settings.kinds.removeFeed,item.url));
resubmit.disabled=remove.disabled=sitemapState.busy!=='';
return[
externalLink(item.url,item.url),
item.type??'–',
item.status??'–',
formatTime(item.submitted),
formatTime(item.lastCrawled),
item.urlCount?formatNumber(item.urlCount):'–',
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
const submit=element('button',[classes.button,classes.buttonPrimary],[text('submit')]);
submit.type='submit';
submit.disabled=sitemapState.busy!=='';
form.append(label,' ',input,' ',submit);
form.addEventListener('submit',(event)=>{
event.preventDefault();
sitemapAction(settings.kinds.submitFeed,input.value.trim());
});
content.push(form);
content.push(element('p',[classes.description],[text('sitemapsNote'),' ',externalLink(portalUrl(settings.links.sitemaps,settings.site),text('openSitemaps'))]));
return content;
};
const urlContent=function()
{
const form=element('form',[classes.actions]);
const id=settings.rootId+'-url';
const input=element('input',[classes.regularText,classes.code]);
Object.assign(input,{type:'url',id,required:true,value:urlState.url,spellcheck:false});
input.addEventListener('input',()=>{
urlState.url=input.value;
});
const label=element('label',[],[text('urlLabel')]);
label.htmlFor=id;
const submit=element('button',[classes.button,classes.buttonPrimary],[urlState.busy?text('checking'):text('check')]);
submit.type='submit';
submit.disabled=urlState.busy||Boolean(settings.problem)||!isReady();
form.append(label,' ',input,' ',submit);
form.addEventListener('submit',async(event)=>{
event.preventDefault();
Object.assign(urlState,{busy:true,error:null,result:null,url:input.value.trim()});
render(settings.parts.url);
try{
const result=await runAction(settings.kinds.urlInfo,urlState.url);
Object.assign(urlState,{busy:false,result:result.urlInfo??null});
}catch(error){
Object.assign(urlState,{busy:false,error:String(error?.message??error)});
}
render(settings.parts.url);
parts[settings.parts.url]?.querySelector('table, .'+classes.notice)?.focus?.();
});
const content=[form,element('p',[classes.description],[text('urlNote')])];
if(urlState.error){
content.push(notice('noticeError',[urlState.error]));
}
const result=urlState.result;
if(result&&result.found===false){
content.push(notice('noticeWarning',[text('urlUnknown')]));
}else if(result){
const status=Number(result.httpStatus)||0;
const rows=[
stateRow(status>=200&&status<300?'ok':(status>=400?'error':'warning'),text('urlStatus'),[status?String(status):'–']),
stateRow('info',text('urlDiscovered'),[formatTime(result.discovered)]),
stateRow('info',text('urlCrawled'),[formatTime(result.lastCrawled)]),
stateRow('info',text('urlSize'),[result.documentSize?text('bytes',formatNumber(result.documentSize)):'–']),
stateRow('info',text('urlAnchors'),[formatNumber(result.anchorCount)]),
];
if(result.childUrls){
rows.push(stateRow('info',text('urlChildren'),[formatNumber(result.childUrls)]));
}
const resultTable=element('table',[classes.widefat,classes.results],[element('caption',[],[text('urlCaption',result.url)]),element('tbody',[],rows)]);
resultTable.tabIndex=-1;
content.push(resultTable);
}
return content;
};
const issuesContent=function()
{
if(!isReady()){
return[element('p',[],[text('issuesUnavailable')])];
}
const issues=bingOf()?.issues;
if(issues?.error){
return[notice('noticeError',[codeText(issues.error)])];
}
const items=Array.isArray(issues?.items)?issues.items:[];
if(!items.length){
return[element('p',[],[text('issuesNone')])];
}
const content=[table(text('issuesCaption'),[text('issueUrl'),text('issueCode'),text('issueKinds'),text('issueLinks')],items.map((item)=>[
/^https?:\/\//.test(item.url)?externalLink(item.url,item.url):item.url,
item.httpCode?String(item.httpCode):'–',
(item.issues??[]).map((name)=>settings.issueLabels?.[name]??name).join(', ')||'–',
formatNumber(item.inLinks),
]))];
if(Number(issues.total)>items.length){
content.push(element('p',[classes.description],[text('issuesMore',formatNumber(items.length),formatNumber(issues.total))]));
}
content.push(element('p',[classes.description],[text('issuesNote')]));
return content;
};
const BUILDERS={
[settings.parts?.connection]:connectionContent,
[settings.parts?.sitemaps]:sitemapsContent,
[settings.parts?.url]:urlContent,
[settings.parts?.issues]:issuesContent,
};
const render=function(only=null)
{
updateSiteChoices();
for(const[name,root]of Object.entries(parts)){
if(!BUILDERS[name]||(only&&only!==name)){
continue;
}
try{
root.replaceChildren(...BUILDERS[name]());
}catch(error){
console.error('Bing Webmaster Tools, část '+name+':',error);
root.replaceChildren(notice('noticeError',[String(error?.message??error)]));
}
}
};
const runDashboard=async function()
{
const noticeNode=document.getElementById(settings.noticeId??'');
const list=noticeNode?.querySelector('['+settings.attributes?.alerts+']');
const dismiss=noticeNode?.querySelector('['+settings.attributes?.dismiss+']');
dismiss?.addEventListener('click',async()=>{
dismiss.disabled=true;
try{
await ajax('seen',{},'seenFailed');
noticeNode.remove();
}catch(error){
dismiss.disabled=false;
console.warn('Bing Webmaster Tools – Skrýt:',error);
}
});
if(!settings.due||!noticeNode||!list){
return;
}
try{
const module=await importVerified(DATA_MODULE);
const result=await module.load(settings.source);
if(result.warning){
return;
}
const{items}=await ajax('alerts',{},'alertsFailed');
const texts=Array.isArray(items)?items:[];
list.replaceChildren(...texts.map((item)=>element('li',[],[String(item)])));
noticeNode.hidden=texts.length===0;
}catch(error){
console.warn('Bing Webmaster Tools – obnovení údajů na nástěnce:',error);
}
};
if(settings.mode===MODES.DASHBOARD){
runDashboard();
}else if(Object.keys(parts).length){
bindSettingRows();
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
console.error('Bing Webmaster Tools:',error);
parts[settings.parts.connection]?.replaceChildren(notice('noticeError',[String(error?.message??error)]));
});
}
