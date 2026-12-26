const SETTINGS_ELEMENT_ID='ddt-safe-browsing-settings';
const ROOT_ID='ddt-safe-browsing';
const MODES=Object.freeze({TOOL:'tool',EDITOR:'editor'});
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const THREAT_STATE='threat';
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
const template=Array.isArray(key)?settings.texts?.[key[0]]?.[key[1]]:settings.texts?.[key];
return String(template??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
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
const threatsText=(threats)=>(Array.isArray(threats)?threats:[]).map((threat)=>settings.threats?.[threat]??threat).join(', ');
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
const callApi=async function(token,body)
{
const timeout=Number(settings.timeout)*1000;
let response;
try{
response=await fetch(settings.endpoint,{
method:'POST',
headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
body,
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
if(!data||typeof data!=='object'||data.version!==settings.responseVersion||!Array.isArray(data.matches)){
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
class SafeBrowsingTool{
#root;
#results={site:null,links:null};
#busy='';
#stop=false;
constructor(root)
{
this.#root=root;
this.#results=settings.results??this.#results;
for(const row of root.querySelectorAll('['+settings.attributes.row+']')){
this.#wire(row);
}
this.#render();
if(settings.autoSite){
this.#status(text('autoChecking'));
this.#check(settings.kinds.site);
}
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
#rowOf(kind)
{
return kind===settings.kinds.site?settings.rows.site:settings.rows.links;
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
if(definition.control===settings.controls.toggle){
button.addEventListener('click',()=>this.#save(id,button.value));
return;
}
const kind=id===settings.rows.site?settings.kinds.site:settings.kinds.links;
button.addEventListener('click',()=>this.#busy===kind?this.#requestStop(kind):this.#check(kind));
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
const cell=this.#stateCell(id);
const on=data.value===settings.on;
cell?.replaceChildren(element('strong',[],[data.label]));
cell?.classList.toggle(settings.classes.statePrefix+'on',on);
cell?.classList.toggle(settings.classes.statePrefix+'off',!on);
if(button){
button.value=on?settings.off:settings.on;
button.textContent=on?text('turnOff'):text('turnOn');
}
this.#addLogRow(data.entry);
this.#notice('',[]);
this.#status(text('saved'));
}catch(error){
this.#notice(settings.classes.noticeError,[error instanceof ToolError?error.message:String(error)]);
this.#status('');
}finally{
if(button){
button.disabled=false;
}
}
}
#requestStop(kind)
{
this.#stop=true;
const button=this.#rowButton(this.#rowOf(kind));
if(button){
button.disabled=true;
}
}
async #check(kind)
{
if(this.#busy){
return;
}
this.#busy=kind;
this.#stop=false;
const row=this.#rowOf(kind);
const button=this.#rowButton(row);
const other=this.#rowButton(kind===settings.kinds.site?settings.rows.links:settings.rows.site);
if(button){
button.textContent=text('checkStop');
}
if(other){
other.disabled=true;
}
this.#notice('',[]);
this.#status(text(['collecting',kind]));
try{
const collected=await ajax('collect',{[settings.fields.kind]:kind},'checkFailed');
this.#addLogRow(collected.entry);
const urls=Array.isArray(collected.urls)?collected.urls:[];
if(collected.total>urls.length){
this.#notice(settings.classes.noticeWarning,[text('tooMany',formatNumber(urls.length),formatNumber(collected.total))]);
}
const batches=[];
for(let index=0;index<urls.length;index+=settings.batch){
batches.push(urls.slice(index,index+settings.batch));
}
const matches=[];
let checked=0;
let failure=null;
this.#status(text('checking',formatNumber(0),formatNumber(urls.length)));
await runQueue(batches,settings.concurrency,async(batch)=>{
try{
const token=await ajax('token',{[settings.fields.urls]:JSON.stringify(batch)},'tokenRequest');
const data=await callApi(token.token,token.body);
matches.push(...data.matches);
checked+=batch.length;
this.#status(text('checking',formatNumber(checked),formatNumber(urls.length)));
}catch(error){
failure??=error;
this.#stop=true;
}
},()=>this.#stop);
if(failure&&!checked){
await ajax('store',{[settings.fields.id]:collected.id,[settings.fields.error]:failure.code||'error',[settings.fields.message]:failure.message},'storeFailed').then((stored)=>this.#addLogRow(stored.entry)).catch(()=>{});
throw failure;
}
const stored=await ajax('store',{
[settings.fields.id]:collected.id,
[settings.fields.matches]:JSON.stringify(matches),
[settings.fields.checked]:String(checked),
},'storeFailed');
this.#addLogRow(stored.entry);
this.#results=stored.results??this.#results;
this.#render();
if(failure){
this.#notice(settings.classes.noticeError,[text('checkFailed',failure.message)]);
}else if(this.#stop){
this.#notice(settings.classes.noticeInfo,[text('stopped')]);
}else if(!urls.length){
this.#notice(settings.classes.noticeInfo,[text(['nothing',kind])]);
}
this.#status(text('checked',formatNumber(checked),formatNumber(matches.length)));
}catch(error){
this.#notice(settings.classes.noticeError,[error instanceof ToolError?text('checkFailed',error.message):String(error)]);
this.#status('');
if(!(error instanceof ToolError)){
console.error('Safe Browsing:',error);
}
}finally{
this.#busy='';
this.#stop=false;
if(button){
button.disabled=false;
button.textContent=text(['check',kind]);
}
if(other&&!(other===this.#rowButton(settings.rows.site)&&!settings.origin)){
other.disabled=false;
}
}
}
#render()
{
this.#renderSite();
this.#renderLinks();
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
#urlCell(url)
{
return[externalLink(url,url),' (',externalLink(settings.urls.transparency+encodeURIComponent(url),text('transparency')),')'];
}
#threatCell(threats)
{
return element('span',[settings.classes.statePrefix+THREAT_STATE],[threatsText(threats)]);
}
#renderSite()
{
const site=this.#results?.site??null;
this.#stateCell(settings.rows.site)?.replaceChildren(site?text('lastCheck',site.checked,formatNumber(site.count),formatNumber(site.matches.length)):text('neverChecked'));
const cell=this.#wideCell(settings.rows.site);
if(!cell){
return;
}
if(!site){
cell.replaceChildren();
return;
}
const parts=[];
if(site.count<site.total){
parts.push(element('p',[],[text('partial',formatNumber(site.count),formatNumber(site.total))]));
}
if(site.matches.length){
parts.push(element('p',[],[text('siteFound'),' ',externalLink(settings.urls.securityIssues,text('securityIssues'))]));
parts.push(this.#table([text('urlColumn'),text('threatColumn')],site.matches.map((match)=>[this.#urlCell(match.url),this.#threatCell(match.threats)])));
}else{
parts.push(element('p',[],[text('siteClean')]));
}
cell.replaceChildren(element('div',[settings.classes.results],parts));
}
#renderLinks()
{
const links=this.#results?.links??null;
let state=text('neverChecked');
if(links?.checkedAt){
state=text('lastCheck',links.checked,formatNumber(links.count),formatNumber(links.matches.length));
}else if(links){
state=text('editorOnly',links.updated);
}
this.#stateCell(settings.rows.links)?.replaceChildren(state);
const cell=this.#wideCell(settings.rows.links);
if(!cell){
return;
}
if(!links){
cell.replaceChildren();
return;
}
const parts=[];
if(links.checkedAt&&links.count<links.found){
parts.push(element('p',[],[text('partial',formatNumber(links.count),formatNumber(links.found))]));
}
if(links.matches.length){
const table=this.#table([text('urlColumn'),text('threatColumn'),text('whereColumn'),text('actionColumn')],links.matches.map((match)=>this.#linkCells(match)));
links.matches.forEach((match,index)=>{
table.tBodies[0].rows[index].dataset.url=match.url;
});
parts.push(table);
}else{
parts.push(element('p',[],[text('linksClean')]));
}
cell.replaceChildren(element('div',[settings.classes.results],parts));
}
#linkCells(match)
{
const where=[];
for(const post of match.posts??[]){
const anchor=element('a',[],[post.title]);
anchor.href=post.edit||post.view;
where.push(where.length?', ':'',anchor);
}
for(const comment of match.comments??[]){
const anchor=element('a',[],[text('editComment')]);
anchor.href=comment.edit||comment.view;
where.push(where.length?', ':'',text('comment',comment.author,comment.post),' (',anchor,')');
}
let action='';
if((match.posts??[]).length){
const button=element('button',[settings.classes.button,settings.classes.buttonSmall],[text('remove')]);
button.type='button';
button.addEventListener('click',()=>this.#remove(match,button));
action=button;
}else if(match.removed){
action=text('removed',new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(match.removed*1000)));
}else if((match.comments??[]).length){
action=text('commentsOnly');
}
return[this.#urlCell(match.url),this.#threatCell(match.threats),where,action];
}
async #remove(match,button)
{
const titles=(match.posts??[]).map((post)=>'„'+post.title+'“').join(', ');
let confirmed=false;
try{
confirmed=await confirmDialog(text('removeTitle'),text('removeQuestion',titles,match.url),text('remove'));
}catch(error){
this.#notice(settings.classes.noticeError,[text('removeFailed',String(error?.message??error))]);
return;
}
if(!confirmed){
return;
}
button.disabled=true;
button.textContent=text('removing');
try{
const data=await ajax('remove',{[settings.fields.url]:match.url},'removeFailed');
this.#addLogRow(data.entry);
this.#results=data.results??this.#results;
this.#renderLinks();
this.#notice(settings.classes.noticeSuccess,[text('removeDone',formatNumber((data.posts??[]).length))]);
}catch(error){
if(error?.data?.results){
this.#results=error.data.results;
this.#renderLinks();
}else{
button.disabled=false;
button.textContent=text('remove');
}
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
class EditorCheck{
#request=0;
constructor()
{
if(settings.blockEditor&&window.wp?.data){
let wasSaving=false;
window.wp.data.subscribe(()=>
{
const editor=window.wp.data.select('core/editor');
if(!editor){
return;
}
const saving=editor.isSavingPost()&&!editor.isAutosavingPost();
if(wasSaving&&!saving&&editor.didPostSaveRequestSucceed()){
this.#check();
}
wasSaving=saving;
});
}else if(!settings.blockEditor&&settings.checkOnLoad){
this.#check();
}
}
async #check()
{
const current=++this.#request;
const post={[settings.fields.post]:String(settings.postId)};
try{
const data=await ajax('post',post,'tokenRequest');
const result=data.count>0?await callApi(data.token,data.body):{matches:[]};
const stored=await ajax('postStore',{...post,[settings.fields.matches]:JSON.stringify(result.matches)},'tokenRequest');
if(current===this.#request){
this.#show(Array.isArray(stored.matches)?stored.matches:[],'');
}
}catch(error){
if(current===this.#request){
this.#show([],error instanceof ToolError?error.message:String(error?.message??error));
}
if(!(error instanceof ToolError)){
console.error('Safe Browsing:',error);
}
}
}
#show(matches,failure)
{
const message=failure?text('failed',failure):matches.length?text('found',matches.map((match)=>`${match.url} (${threatsText(match.threats)})`).join('; ')):'';
if(settings.blockEditor){
const notices=window.wp.data.dispatch('core/notices');
notices.removeNotice(settings.noticeId);
if(message){
notices.createNotice(failure?'warning':'error',message,{id:settings.noticeId,isDismissible:true});
}
return;
}
document.getElementById(settings.noticeId)?.remove();
if(!message){
return;
}
const notice=element('div',[settings.classes.notice,settings.classes.noticeError],[element('p',[],[message])]);
notice.id=settings.noticeId;
const anchor=document.querySelector('.wrap > .wp-header-end')??document.querySelector('.wrap > h1');
if(anchor){
anchor.after(notice);
}else{
document.querySelector('.wrap')?.prepend(notice);
}
}
}
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
settings=JSON.parse(settingsElement.textContent??'{}');
if(settings.mode===MODES.EDITOR){
new EditorCheck();
}else{
const root=document.getElementById(ROOT_ID);
if(root){
new SafeBrowsingTool(root);
}
}
}catch(error){
console.error('Safe Browsing:',error);
}
}
