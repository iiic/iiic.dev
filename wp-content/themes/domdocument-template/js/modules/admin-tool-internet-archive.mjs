const SETTINGS_ELEMENT_ID='ddt-internet-archive-settings';
const ROOT_ID='ddt-internet-archive';
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONTROLS=Object.freeze({TOGGLE:'toggle',STATUS:'status',LINKS:'links'});
const ROWS=Object.freeze({STATUS:'status',LINKS:'links'});
const SAVE_SETTING='save';
const CONFIRM_VALUE='yes';
const GUIDE_ATTRIBUTE='data-open-unless-keys';
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const script=[...document.querySelectorAll('script[type="module"][integrity]')].find((node)=>node.src===url);
const settle=()=>
{
if(script.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+url));
}else if(script.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(url));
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
class ToolError extends Error{
constructor(message,code='')
{
super(message);
this.code=code;
}
}
let settings={};
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const codeText=function(code,message)
{
const template=settings.texts?.codes?.[code];
return template?String(template).replace('%s',message):(message||code);
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
const names=classNames.filter(Boolean);
if(names.length){
node.className=names.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
const externalLink=function(url,label)
{
const link=element('a',[],[label]);
link.href=url;
link.target='_blank';
link.rel='noopener noreferrer';
return link;
};
const formatNumber=function(number)
{
try{
return new Intl.NumberFormat(settings.locale).format(number);
}catch{
return String(number);
}
};
const formatTime=function(date,options={dateStyle:'medium',timeStyle:'short'})
{
try{
return new Intl.DateTimeFormat(settings.locale,options).format(date);
}catch{
return date.toLocaleString();
}
};
const formatSeconds=(seconds)=>Number(seconds)>0?formatTime(new Date(Number(seconds)*1000)):'';
const formatCopyTime=function(timestamp)
{
const parts=/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?$/.exec(String(timestamp));
if(!parts){
return String(timestamp);
}
const[,year,month,day,hour='0',minute='0',second='0']=parts;
return formatTime(new Date(Date.UTC(Number(year),Number(month)-1,Number(day),Number(hour),Number(minute),Number(second))),{dateStyle:'medium'});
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
const confirmButton=element('button',[settings.classes.button,settings.classes.buttonPrimary],[confirmLabel]);
confirmButton.type='submit';
confirmButton.value=CONFIRM_VALUE;
const cancelButton=element('button',[settings.classes.button],[text('cancel')]);
cancelButton.type='submit';
cancelButton.value='';
form.append(element('p',[],[message]),element('p',[settings.classes.dialogButtons],[confirmButton,cancelButton]));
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
let ajaxQueue=Promise.resolve();
const ajax=function(action,fields,errorKey)
{
const request=ajaxQueue.then(()=>ajaxNow(action,fields,errorKey));
ajaxQueue=request.catch(()=>{});
return request;
};
const ajaxNow=async function(action,fields,errorKey)
{
const timeout=Number(settings.timeout)*1000;
let response;
try{
response=await fetch(settings.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.actions[action],[settings.nonceName]:settings.nonces[action],...fields}),
signal:AbortSignal.timeout(timeout),
});
}catch(error){
throw new ToolError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
const error=new ToolError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
error.data=data?.data??null;
throw error;
}
return data.data;
};
const callApi=async function(token,body=null)
{
const timeout=Number(settings.timeout)*1000;
let response;
try{
response=await fetch(settings.endpoint,{
method:body===null?'GET':'POST',
headers:body===null?{Authorization:'Bearer '+token}:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
body:body??undefined,
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(timeout),
});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',Math.round(timeout/1000)):text('network',settings.endpoint),error?.name==='TimeoutError'?'timeout':'network');
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new ToolError(codeText(data.error,String(data.message??'')),data.error);
}
throw new ToolError(response.status===404?text('notFound',settings.endpoint):text('http',response.status),'http');
}
if(!data||typeof data!=='object'||data.version!==settings.responseVersion){
throw new ToolError(text('invalid'),'invalid');
}
return data;
};
const runQueue=async function(jobs,limit,run,shouldStop=()=>false)
{
const results=[];
let next=0;
const worker=async()=>{
while(next<jobs.length&&!shouldStop()){
const job=jobs[next++];
try{
results.push({job,value:await run(job)});
}catch(error){
results.push({job,error});
}
}
};
await Promise.all(Array.from({length:Math.max(1,Math.min(limit,jobs.length))},worker));
return results;
};
class InternetArchiveTool{
#root;
#links=null;
#busy=false;
#stop=false;
#loading=false;
constructor(root)
{
this.#root=root;
this.#links=settings.links??null;
for(const row of root.querySelectorAll('['+settings.attributes.row+']')){
this.#wire(row);
}
this.#find(settings.attributes.reload)?.addEventListener('click',()=>this.#loadStatus());
this.#renderLinks();
this.#loadStatus();
}
#find(attribute,value='')
{
return this.#root.querySelector(value?`[${attribute}="${CSS.escape(value)}"]`:`[${attribute}]`);
}
#stateCell(id)
{
return this.#find(settings.attributes.row,id)?.cells[1]??null;
}
#wideCell(id)
{
return this.#find(settings.attributes.wide,id)?.cells[0]??null;
}
#rowButton(id)
{
return this.#find(settings.attributes.row,id)?.cells[2]?.querySelector('button')??null;
}
#status(message)
{
this.#find(settings.attributes.status)?.replaceChildren(message);
}
#notice(className,content)
{
const box=this.#find(settings.attributes.notice);
box?.replaceChildren(...(content.length?[element('div',[settings.classes.notice,className,settings.classes.inline],[element('p',[],content)])]:[]));
}
#wire(row)
{
const id=row.getAttribute(settings.attributes.row);
const definition=settings.definitions?.[id];
const button=row.cells[2]?.querySelector('button');
if(!definition||!button){
return;
}
switch(definition.control){
case CONTROLS.TOGGLE:
button.addEventListener('click',()=>this.#save(id,button.value));
break;
case CONTROLS.STATUS:
button.addEventListener('click',()=>this.#loadStatus());
break;
case CONTROLS.LINKS:
button.addEventListener('click',()=>this.#busy?this.#requestStop():this.#checkLinks());
break;
}
}
async #save(id,value)
{
const button=this.#rowButton(id);
if(button){
button.disabled=true;
}
this.#status(text('saving'));
try{
const data=await ajax('setting',{[settings.fields.setting]:id,[settings.fields.value]:value},'settingFailed');
settings.settings[id]=data.value;
this.#showSetting(id,data.value,data.label);
this.#addLogRow(data.entry);
if(settings.settings[SAVE_SETTING]===settings.on&&!data.active){
this.#notice(settings.classes.noticeWarning,[text('saveInactive',(data.problems??[]).join('; '))]);
}else{
this.#notice('',[]);
}
this.#status(text('saved')+' '+text('exportHint'));
}catch(error){
this.#notice(settings.classes.noticeError,[error instanceof ToolError?error.message:String(error)]);
this.#status('');
}finally{
if(button){
button.disabled=false;
}
}
}
#showSetting(id,value,label)
{
const cell=this.#stateCell(id);
const on=value===settings.on;
cell?.replaceChildren(element('strong',[],[label]));
cell?.classList.toggle(settings.classes.statePrefix+'on',on);
cell?.classList.toggle(settings.classes.statePrefix+'off',!on);
const button=this.#rowButton(id);
if(button){
button.value=on?settings.off:settings.on;
button.textContent=on?text('turnOff'):text('turnOn');
}
}
async #loadStatus()
{
if(this.#loading){
return;
}
this.#loading=true;
const button=this.#rowButton(ROWS.STATUS);
if(button){
button.disabled=true;
}
this.#status(text('statusLoading'));
try{
const token=await ajax('token',{[settings.fields.purpose]:settings.purposes.status},'tokenRequest');
const status=await callApi(token.token);
this.#renderStatus(status);
this.#status(text('statusLoaded',formatTime(new Date())));
}catch(error){
const message=text('statusFailed',error instanceof ToolError?error.message:String(error));
this.#stateCell(ROWS.STATUS)?.replaceChildren('–');
this.#wideCell(ROWS.STATUS)?.replaceChildren(element('p',[],[message]));
this.#status(message);
if(!(error instanceof ToolError)){
console.error('Internet Archive:',error);
}
}finally{
this.#loading=false;
if(button){
button.disabled=false;
}
}
}
#renderStatus(status)
{
const[accessName,secretName]=settings.secrets;
const keyParts=[];
let keysWork=false;
if(!status.keys?.ok){
keyParts.push(codeText(status.keys?.error?.code??'',String(status.keys?.error?.message??'')));
}else if(status.account?.error){
keyParts.push(text('keysOk',accessName,secretName),' – ',codeText(status.account.error.code,String(status.account.error.message??'')));
}else{
keysWork=!!status.account;
keyParts.push(text('keysOk',accessName,secretName),status.account?'; '+text('keysAccount',formatNumber(status.account.available),formatNumber(status.account.processing)):'');
}
document.querySelector('['+settings.attributes.keys+']')?.replaceChildren(...keyParts);
if(keysWork){
document.querySelector('['+GUIDE_ATTRIBUTE+']')?.removeAttribute('open');
}
const cell=this.#wideCell(ROWS.STATUS);
const parts=[];
const manifest=status.manifest??{};
if(manifest.error){
parts.push(element('p',[],[codeText(manifest.error.code,String(manifest.error.message??''))]));
}else{
parts.push(element('p',[],[manifest.deployed?text('manifestDeployed',settings.manifestFile,formatNumber(manifest.pages),manifest.outlinks?text('manifestOptions'):''):text('manifestMissing',settings.manifestFile)]));
}
const archive=status.archive??{};
let summary='–';
if(archive.error){
parts.push(element('p',[],[codeText(archive.error.code,String(archive.error.message??''))]));
}else if(!archive.initialized){
parts.push(element('p',[],[text('notInitialized')]));
}else{
const counts=archive.counts??{};
const labels=settings.texts.counts??{};
summary=Object.keys(labels).filter((key)=>Number(counts[key])>0).map((key)=>labels[key]+' '+formatNumber(counts[key])).join(', ')||'–';
parts.push(element('p',[],[text('lastSync',formatSeconds(archive.lastSync))+(archive.lastSubmit?text('lastSubmit',formatSeconds(archive.lastSubmit)):'')+'.']));
if(archive.pausedUntil){
parts.push(element('p',[],[text('paused',formatSeconds(archive.pausedUntil),settings.texts.pauseReasons?.[archive.pauseReason]??archive.pauseReason)]));
}
parts.push(element('h4',[],[text('countsTitle')]),element('ul',[],Object.keys(labels).map((key)=>element('li',[],[labels[key]+': '+formatNumber(Number(counts[key])||0)]))));
parts.push(element('h4',[],[text('recentTitle')]));
parts.push(Array.isArray(archive.recent)&&archive.recent.length?this.#table([text('pageColumn'),text('resultColumn'),text('whenColumn')],archive.recent.map((item)=>[
externalLink(item.url,item.url),
[settings.texts.results?.[item.result]??item.result,item.capturedAt?[' – ',externalLink(settings.urls.copy+item.capturedAt+'/'+item.url,text('copy',formatCopyTime(item.capturedAt)))]:'',item.detail?' ('+item.detail+')':''],
formatSeconds(item.at),
])):element('p',[],[text('noRecent')]));
if(Array.isArray(archive.failed)&&archive.failed.length){
parts.push(element('h4',[],[text('failedTitle')]),this.#table([text('pageColumn'),text('resultColumn'),text('whenColumn')],archive.failed.map((item)=>[
externalLink(item.url,item.url),
[item.detail,' ('+text('attempts',formatNumber(item.attempts))+')'],
formatSeconds(item.at),
])));
}
}
if(settings.origin){
parts.push(element('p',[],[externalLink(settings.urls.wayback+settings.origin+'/*',text('allCopies'))]));
}
this.#stateCell(ROWS.STATUS)?.replaceChildren(summary);
cell?.replaceChildren(element('div',[settings.classes.results],parts));
}
#table(head,rows)
{
const headRow=element('tr',[],head.map((label)=>{
const cell=element('th',[],[label]);
cell.scope='col';
return cell;
}));
const body=element('tbody',[],rows.map((cells)=>element('tr',[],cells.map((content,index)=>{
const cell=element(index===0?'th':'td',[],[content]);
if(index===0){
cell.scope='row';
}
return cell;
}))));
return element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.results],[element('thead',[],[headRow]),body]);
}
#requestStop()
{
this.#stop=true;
const button=this.#rowButton(ROWS.LINKS);
if(button){
button.disabled=true;
}
}
async #checkLinks()
{
this.#busy=true;
this.#stop=false;
const button=this.#rowButton(ROWS.LINKS);
if(button){
button.textContent=text('checkStop');
}
this.#notice('',[]);
this.#status(text('collecting'));
let collected=null;
try{
collected=await ajax('links',{},'checkFailed');
this.#addLogRow(collected.entry);
const links=Array.isArray(collected.links)?collected.links:[];
if(collected.total>links.length){
this.#notice(settings.classes.noticeWarning,[text('tooManyLinks',formatNumber(links.length),formatNumber(collected.total))]);
}
const batches=[];
for(let index=0;index<links.length;index+=settings.batch){
batches.push(links.slice(index,index+settings.batch));
}
const results=[];
let done=0;
let failure=null;
this.#status(text('checking',formatNumber(0),formatNumber(links.length)));
await runQueue(batches,settings.concurrency,async(batch)=>{
try{
const token=await ajax('token',{[settings.fields.purpose]:settings.purposes.check,[settings.fields.links]:JSON.stringify(batch.map((link)=>({url:link.url,timestamp:link.timestamp})))},'tokenRequest');
const data=await callApi(token.token,token.body);
const byUrl=new Map(batch.map((link)=>[link.url,link]));
for(const result of Array.isArray(data.results)?data.results:[]){
results.push({...result,posts:byUrl.get(result.url)?.posts??[]});
}
done+=batch.length;
this.#status(text('checking',formatNumber(done),formatNumber(links.length)));
}catch(error){
failure??=error;
this.#stop=true;
}
},()=>this.#stop);
const states=settings.linkStates;
const count=(state)=>results.filter((result)=>result.state===state).length;
if(failure&&!results.length){
await ajax('store',{[settings.fields.id]:collected.id,[settings.fields.error]:failure.code||'error',[settings.fields.message]:failure.message},'storeFailed').then((stored)=>this.#addLogRow(stored.entry)).catch(()=>{});
throw failure;
}
const stored=await ajax('store',{
[settings.fields.id]:collected.id,
[settings.fields.results]:JSON.stringify(results.filter((result)=>result.state===states.dead||result.state===states.uncertain)),
[settings.fields.total]:String(results.length),
[settings.fields.ok]:String(count(states.ok)),
[settings.fields.skipped]:String(count(states.skipped)),
},'storeFailed');
this.#addLogRow(stored.entry);
this.#links=stored.links??null;
this.#renderLinks();
const summary=text('checked',formatNumber(results.length),formatNumber(count(states.ok)),formatNumber(count(states.dead)),formatNumber(count(states.uncertain)));
if(failure){
this.#notice(settings.classes.noticeError,[text('checkFailed',failure.message)]);
}else if(this.#stop){
this.#notice(settings.classes.noticeInfo,[text('stopped')]);
}else if(!links.length){
this.#notice(settings.classes.noticeInfo,[text('noLinks')]);
}
this.#status(summary);
}catch(error){
this.#notice(settings.classes.noticeError,[error instanceof ToolError?text('checkFailed',error.message):String(error)]);
this.#status('');
if(!(error instanceof ToolError)){
console.error('Internet Archive:',error);
}
}finally{
this.#busy=false;
this.#stop=false;
if(button){
button.disabled=false;
button.textContent=text('check');
}
}
}
#linkCodeText(result)
{
return String(settings.texts.linkCodes?.[result.code]??result.code).replace('%s',String(result.status||'–'));
}
#renderLinks()
{
const links=this.#links;
this.#stateCell(ROWS.LINKS)?.replaceChildren(links?text('lastCheck',links.checked,formatNumber(links.total),formatNumber(links.found||links.total),formatNumber(links.ok)):text('neverChecked'));
const cell=this.#wideCell(ROWS.LINKS);
if(!cell){
return;
}
if(!links){
cell.replaceChildren();
return;
}
const results=[...(links.results??[])].sort((a,b)=>(a.state===b.state?0:(a.state===settings.linkStates.dead?-1:1))||a.url.localeCompare(b.url));
if(!results.length){
cell.replaceChildren(element('p',[],[text('allOk')]));
return;
}
const table=this.#table([text('linkColumn'),text('postsColumn'),text('archiveColumn'),text('actionColumn')],results.map((result)=>this.#linkCells(result)));
results.forEach((result,index)=>{
table.tBodies[0].rows[index].dataset.url=result.url;
});
cell.replaceChildren(table);
}
#linkCells(result)
{
const state=element('span',[settings.classes.statePrefix+result.state],[settings.texts.states?.[result.state]??result.state]);
const link=[externalLink(result.url,result.url),element('br'),state,' – ',this.#linkCodeText(result),result.finalUrl?[' (',text('redirectedTo',result.finalUrl),')']:''];
const posts=(result.posts??[]).flatMap((post,index)=>{
const anchor=element('a',[],[post.title]);
anchor.href=post.edit||post.view;
return index?[', ',anchor]:[anchor];
});
const copy=result.archive
?[externalLink(result.archive,text('copy',formatCopyTime(result.archiveTimestamp)))]
:[result.archiveError?text('archiveError',result.archiveError):text('noCopy'),' – ',externalLink(settings.urls.wayback+result.url,text('searchWayback'))];
let action='';
if(result.replaced){
action=text('replaced',formatSeconds(result.replaced));
}else if(result.archive){
const button=element('button',[settings.classes.button,settings.classes.buttonSmall],[text('replace')]);
button.type='button';
button.addEventListener('click',()=>this.#replace(result,button));
action=button;
}
return[link,posts,copy,action];
}
async #replace(result,button)
{
const titles=(result.posts??[]).map((post)=>'„'+post.title+'“').join(', ');
let confirmed=false;
try{
confirmed=await confirmDialog(text('replaceTitle'),text('replaceQuestion',titles,result.url,result.archive),text('replace'));
}catch(error){
this.#notice(settings.classes.noticeError,[text('replaceFailed',String(error?.message??error))]);
return;
}
if(!confirmed){
return;
}
button.disabled=true;
button.textContent=text('replacing');
try{
const data=await ajax('replace',{[settings.fields.url]:result.url},'replaceFailed');
this.#addLogRow(data.entry);
if(this.#links&&data.result){
this.#links.results=this.#links.results.map((item)=>item.url===result.url?data.result:item);
}
this.#renderLinks();
this.#notice(settings.classes.noticeSuccess,[text('replaceDone',formatNumber((data.posts??[]).length))]);
}catch(error){
button.disabled=false;
button.textContent=text('replace');
this.#notice(settings.classes.noticeError,[error instanceof ToolError?error.message:String(error)]);
}
}
#addLogRow(entry)
{
const body=this.#find(settings.attributes.log);
if(!body||!entry?.id){
return;
}
const row=element('tr',[],[entry.time,entry.user,entry.change,entry.result].map((value)=>element('td',[],[String(value??'')])));
row.dataset.id=entry.id;
const existing=[...body.rows].find((item)=>item.dataset.id===entry.id);
if(existing){
existing.replaceWith(row);
return;
}
for(const empty of[...body.rows].filter((item)=>item.cells.length===1)){
empty.remove();
}
body.prepend(row);
}
}
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
settings=JSON.parse(settingsElement.textContent??'{}');
const root=document.getElementById(ROOT_ID);
if(root){
new InternetArchiveTool(root);
}
}catch(error){
console.error('Internet Archive:',error);
}
}
