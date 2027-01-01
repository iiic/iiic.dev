const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const SETTINGS_ELEMENT_ID='ddt-prijem-souboru-nastaveni';
const RESPONSE_VERSION=1;
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const ACCESS_SIGNED_IN='signed-in';
const AFTER_DROP=Object.freeze({
ASK:'ask',
UPLOAD:'upload',
});
const AFTER_FINISH=Object.freeze({
NONE:'none',
DIALOG:'dialog',
NOTIFICATION:'notification',
});
const OVERLAY_TIMEOUT=1000;
const FALLBACK_CONTENT_TYPE='application/octet-stream';
const STATES=Object.freeze({
WAITING:'waiting',
UPLOADING:'uploading',
DONE:'done',
ERROR:'error',
CANCELLED:'cancelled',
NOT_SENT:'not-sent',
});
const ERRORS=Object.freeze({
TOO_LARGE:'file-too-large',
EMPTY:'empty-file',
FOLDER:'folder',
TOO_MANY:'too-many-files',
BUSY:'busy',
NETWORK:'network',
UNAUTHENTICATED:'unauthenticated',
DISABLED:'upload-disabled',
WRONG_HOST:'wrong-host',
RATE_LIMITED:'rate-limited',
STORAGE_FULL:'storage-full',
MONTHLY_TRANSFER:'monthly-transfer-exceeded',
MONTHLY_UPLOADS:'monthly-uploads-exceeded',
UNKNOWN:'unknown',
});
const QUOTA_ERRORS=Object.freeze([ERRORS.STORAGE_FULL,ERRORS.MONTHLY_TRANSFER,ERRORS.MONTHLY_UPLOADS]);
const STATUS_ERRORS=Object.freeze([ERRORS.DISABLED,ERRORS.WRONG_HOST,ERRORS.RATE_LIMITED]);
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const element=[...document.querySelectorAll('script[type="module"][integrity]')].find((script)=>script.src===url);
const settle=()=>
{
if(element.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+url));
}else if(element.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(url));
}else{
return false;
}
return true;
};
if(!element){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+url));
}else if(!settle()){
element.addEventListener('load',settle,{once:true});
element.addEventListener('error',settle,{once:true});
}
});
class FileDropUpload
{
#settings;
#Dialogic;
#overlay;
#progress;
#overlayTimer=null;
#internalDrag=false;
#maxBytes;
#quota=null;
#view=null;
#running=false;
#cancelled=false;
#request=null;
#permissionRequest=null;
#language;
constructor(settings,Dialogic)
{
this.#settings=settings;
this.#Dialogic=Dialogic;
this.#maxBytes=Number(settings.maxBytes)||0;
this.#language=document.documentElement.lang||undefined;
this.#progress=settings.progress!==false;
this.#overlay=this.#createOverlay();
document.addEventListener('dragstart',()=>
{
this.#internalDrag=true;
document.addEventListener('mousemove',()=>{this.#internalDrag=false;},{once:true,passive:true});
});
document.addEventListener('dragend',()=>{this.#internalDrag=false;});
window.addEventListener('dragenter',(event)=>this.#onDragOver(event));
window.addEventListener('dragover',(event)=>this.#onDragOver(event));
window.addEventListener('drop',(event)=>this.#onDrop(event));
this.#overlay.addEventListener('dragleave',(event)=>
{
if(!(event.relatedTarget instanceof Node)||!this.#overlay.contains(event.relatedTarget)){
this.#hideOverlay();
}
});
}
#hasFiles(event)
{
return!this.#internalDrag&&[...(event.dataTransfer?.types??[])].includes('Files');
}
#onDragOver(event)
{
if(!this.#hasFiles(event)){
return;
}
event.preventDefault();
event.dataTransfer.dropEffect='copy';
this.#overlay.hidden=false;
clearTimeout(this.#overlayTimer);
this.#overlayTimer=setTimeout(()=>this.#hideOverlay(),OVERLAY_TIMEOUT);
}
#onDrop(event)
{
if(!this.#hasFiles(event)){
return;
}
event.preventDefault();
this.#hideOverlay();
const files=this.#filesOf(event.dataTransfer);
if(files.length){
this.#add(files);
}
}
#hideOverlay()
{
clearTimeout(this.#overlayTimer);
this.#overlayTimer=null;
this.#overlay.hidden=true;
}
#filesOf(dataTransfer)
{
const items=[...(dataTransfer.items??[])].filter((item)=>item.kind==='file');
if(!items.length){
return[...(dataTransfer.files??[])].map((file)=>({file,folder:false}));
}
return items.map((item)=>
{
const entry=typeof item.webkitGetAsEntry==='function'?item.webkitGetAsEntry():null;
return{file:item.getAsFile(),folder:entry?.isDirectory===true};
}).filter((item)=>item.file instanceof File);
}
#createOverlay()
{
const s=this.#settings;
const overlay=this.#create('div');
overlay.hidden=true;
if(s.visualDrop===false){
overlay.className=s.classes.overlayInvisible;
}else{
overlay.className=s.classes.overlay;
const hint=this.#create('p');
this.#fill(hint,s.texts.overlayHint,{size:this.#formatSize(this.#maxBytes)});
overlay.append(this.#create('p',s.texts.overlay),hint);
}
document.body.append(overlay);
return overlay;
}
#add(files)
{
const s=this.#settings;
if(this.#view&&!this.#running&&(!s.multiple||!this.#waiting().length)){
this.#reset(this.#view);
}
const view=this.#view??this.#open();
const busy=!s.multiple&&this.#running;
const tooMany=!s.multiple&&files.length>1;
const added=[];
for(const{file,folder}of files){
const entry=this.#createEntry(file);
added.push(entry);
view.entries.push(entry);
view.list.append(entry.item);
const reason=busy?ERRORS.BUSY:tooMany?ERRORS.TOO_MANY:folder?ERRORS.FOLDER:this.#rejectionOf(file);
if(reason){
this.#setError(entry,reason);
}
}
if(this.#running){
if(this.#isHiddenRun()){
this.#addToHiddenRun(view,added);
}
return;
}
const waiting=this.#waiting().length>0;
if(waiting&&s.afterDrop===AFTER_DROP.UPLOAD){
if(this.#progress){
this.#show(view);
}
this.#send();
return;
}
this.#show(view);
this.#updateButtons();
this.#setStatus(waiting?'':(tooMany?s.texts.onlyOne:s.texts.nothingToSend));
}
#isHiddenRun()
{
return this.#running&&!this.#progress;
}
#addToHiddenRun(view,added)
{
const s=this.#settings;
if(s.afterDrop===AFTER_DROP.UPLOAD&&added.some((entry)=>entry.state===STATES.WAITING)){
return;
}
for(const entry of added){
entry.asking=true;
}
const asking=view.entries.filter((entry)=>entry.asking);
view.list.replaceChildren(...asking.map((entry)=>entry.item));
this.#show(view);
this.#updateButtons();
this.#setStatus(asking.some((entry)=>entry.state===STATES.WAITING)?'':s.texts.nothingToSend);
}
#reset(view)
{
view.entries=[];
view.list.replaceChildren();
view.notice.replaceChildren();
view.status.textContent='';
}
#rejectionOf(file)
{
if(file.size===0){
return ERRORS.EMPTY;
}
return this.#maxBytes>0&&file.size>this.#maxBytes?ERRORS.TOO_LARGE:null;
}
#quotaOf(value)
{
if(!value||typeof value!=='object'){
return null;
}
const number=(item)=>Number.isFinite(item)&&item>=0?item:null;
return{storage:number(value.storage),monthlyBytes:number(value.monthlyBytes),monthlyOperations:number(value.monthlyOperations)};
}
#quotaRejectionOf(file)
{
const quota=this.#quota;
if(!quota){
return null;
}
if(quota.storage!==null&&file.size>quota.storage){
return ERRORS.STORAGE_FULL;
}
if(quota.monthlyBytes!==null&&file.size>quota.monthlyBytes){
return ERRORS.MONTHLY_TRANSFER;
}
return quota.monthlyOperations!==null&&quota.monthlyOperations<1?ERRORS.MONTHLY_UPLOADS:null;
}
#consumeQuota(size)
{
const quota=this.#quota;
if(quota){
const minus=(value,amount)=>value===null?null:Math.max(0,value-amount);
this.#quota={storage:minus(quota.storage,size),monthlyBytes:minus(quota.monthlyBytes,size),monthlyOperations:minus(quota.monthlyOperations,1)};
}
}
#open()
{
const s=this.#settings;
const intro=this.#create('p');
const parts=[intro];
if(s.access===ACCESS_SIGNED_IN){
const hint=this.#create('p',s.texts.signedInOnly);
hint.className=s.classes.hint;
parts.push(hint);
}
const list=this.#create('ul');
list.className=s.classes.list;
const notice=this.#create('div');
const status=this.#create('p');
status.setAttribute('role','status');
const buttons=this.#create('p');
buttons.className=s.classes.buttons;
parts.push(list,notice,status,buttons);
const view={dialog:null,parts,intro,list,notice,status,buttons,entries:[]};
this.#view=view;
this.#cancelled=false;
return view;
}
#show(view,result=false)
{
const s=this.#settings;
view.intro.replaceChildren();
this.#fill(view.intro,result?s.texts.resultIntro:s.texts.intro,{site:s.site});
if(view.dialog){
return;
}
const{scrollX,scrollY}=window;
const dialog=new this.#Dialogic(result?s.texts.resultTitle:s.texts.title,{requireInteraction:true,vibrate:0},s.dialogicSettingsId);
window.scrollTo({left:scrollX,top:scrollY,behavior:'instant'});
dialog.classList.add(s.classes.dialog);
const description=document.getElementById(dialog.getAttribute('aria-describedby')??'');
(description??dialog).append(...view.parts);
view.dialog=dialog;
dialog.addEventListener('close',()=>
{
if(view.dialog===dialog){
view.dialog=null;
this.#dismiss(view);
}
});
}
#hide(view)
{
const dialog=view.dialog;
view.dialog=null;
if(dialog?.open){
dialog.close();
}else if(dialog?.isConnected){
this.#Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
}
#close()
{
const view=this.#view;
if(view){
this.#hide(view);
this.#dismiss(view);
}
}
#dismiss(view)
{
if(this.#view!==view){
return;
}
if(this.#isHiddenRun()){
view.entries=view.entries.filter((entry)=>!entry.asking);
return;
}
this.#cancel();
this.#view=null;
}
#createEntry(file)
{
const c=this.#settings.classes;
const item=this.#create('li');
item.className=c.item;
const name=this.#create('span',file.name);
name.className=c.name;
const size=this.#create('span',this.#formatSize(file.size));
size.className=c.size;
const progress=this.#create('progress');
progress.className=c.progress;
progress.max=1;
progress.value=0;
const state=this.#create('span');
state.className=c.state;
item.append(name,' ',size,progress,state);
const entry={file,item,progress,stateElement:state,state:'',attempted:false,asking:false};
this.#setState(entry,STATES.WAITING);
return entry;
}
#updateButtons(focus=true)
{
const view=this.#view;
if(!view?.dialog){
return;
}
const t=this.#settings.texts;
const buttons=[];
const hiddenRun=this.#isHiddenRun();
if(this.#running&&!hiddenRun){
buttons.push(this.#button(t.cancel,()=>this.#cancel()));
if(this.#canOfferPermission()){
buttons.push(' ',this.#button(t.notifyMe,()=>
{
this.#askPermission();
this.#updateButtons(false);
}));
}
}else if(this.#waiting().some((entry)=>!hiddenRun||entry.asking)){
buttons.push(this.#button(t.send,()=>this.#send()),' ',this.#button(t.cancel,()=>this.#close()));
}else{
buttons.push(this.#button(t.close,()=>this.#close()));
}
view.buttons.replaceChildren(...buttons);
if(focus){
view.buttons.querySelector('button')?.focus({preventScroll:true});
}
}
#button(text,action)
{
const button=this.#create('button',text);
button.type='button';
button.addEventListener('click',action);
return button;
}
#setStatus(text)
{
if(this.#view){
this.#view.status.textContent=text;
}
}
#waiting()
{
return this.#view?this.#view.entries.filter((entry)=>entry.state===STATES.WAITING):[];
}
#queued()
{
return this.#waiting().filter((entry)=>!entry.asking);
}
async #send()
{
const view=this.#view;
const s=this.#settings;
this.#askPermission();
if(this.#isHiddenRun()){
for(const entry of view.entries){
entry.asking=false;
}
this.#hide(view);
return;
}
this.#cancelled=false;
this.#running=true;
if(!this.#progress){
this.#hide(view);
}
this.#updateButtons();
this.#setStatus(s.texts.checking);
view.notice.replaceChildren();
const status=await this.#fetchStatus();
view.status.textContent='';
if(this.#view!==view||this.#cancelled){
return this.#finish(view);
}
if(!status.ok){
const shown=STATUS_ERRORS.includes(status.error)&&s.texts.errors[status.error];
for(const entry of this.#queued()){
shown?this.#setError(entry,status.error):this.#setState(entry,STATES.NOT_SENT);
}
this.#setStatus(shown?'':s.texts.statusFailed);
return this.#finish(view);
}
const data=status.data;
this.#quota=this.#quotaOf(data.quota);
if(Number.isFinite(data.maxBytes)&&data.maxBytes>0&&(this.#maxBytes===0||data.maxBytes<this.#maxBytes)){
this.#maxBytes=data.maxBytes;
for(const entry of this.#waiting()){
const reason=this.#rejectionOf(entry.file);
if(reason){
this.#setError(entry,reason);
}
}
}
if(data.access===ACCESS_SIGNED_IN&&data.signedIn!==true){
this.#signInNeeded(view);
return this.#finish(view);
}
if(data.user?.displayName){
const signedIn=this.#create('p');
this.#fill(signedIn,s.texts.signedInAs,{name:String(data.user.displayName)});
view.notice.replaceChildren(signedIn);
}
window.addEventListener('beforeunload',this.#beforeUnload);
while(this.#view===view&&!this.#cancelled){
const entry=this.#queued()[0];
if(!entry){
break;
}
entry.attempted=true;
const overQuota=this.#quotaRejectionOf(entry.file);
if(overQuota){
this.#setError(entry,overQuota);
continue;
}
const result=await this.#upload(entry);
if(result===ERRORS.UNAUTHENTICATED){
this.#signInNeeded(view);
break;
}
}
window.removeEventListener('beforeunload',this.#beforeUnload);
return this.#finish(view,true);
}
async #fetchStatus()
{
try{
const response=await fetch(this.#settings.endpoint,{headers:{Accept:'application/json'},cache:'no-store',credentials:'same-origin'});
const data=await response.json().catch(()=>null);
if(!response.ok||!data||typeof data!=='object'){
return{ok:false,error:typeof data?.error==='string'?data.error:(response.status===429?ERRORS.RATE_LIMITED:null)};
}
if(data.version!==RESPONSE_VERSION){
console.warn('Přijímání souborů: API odpovídá ve verzi '+data.version+', modul zná '+RESPONSE_VERSION+'.');
}
return{ok:true,data};
}catch(error){
console.error('Přijímání souborů: API neodpovídá',error);
return{ok:false,error:null};
}
}
#signInNeeded(view)
{
const s=this.#settings;
const text=this.#create('p',s.texts.signInNeeded);
const parts=[text];
if(s.loginUrl){
const link=this.#create('a',s.texts.signIn);
link.href=new URL(s.loginUrl,location.href).href;
const paragraph=this.#create('p');
paragraph.append(link);
parts.push(paragraph);
}
view.notice.replaceChildren(...parts);
for(const entry of this.#queued()){
this.#setState(entry,STATES.NOT_SENT);
}
}
#upload(entry)
{
const s=this.#settings;
return new Promise((resolve)=>
{
const request=new XMLHttpRequest();
const url=new URL(s.endpoint,location.href);
url.searchParams.set(s.nameParameter,entry.file.name);
let result=ERRORS.NETWORK;
request.open('POST',url.href);
request.responseType='json';
request.setRequestHeader('Content-Type',entry.file.type||FALLBACK_CONTENT_TYPE);
request.setRequestHeader('Accept','application/json');
request.upload.addEventListener('progress',(event)=>
{
if(event.lengthComputable&&event.total>0){
this.#setProgress(entry,event.loaded/event.total);
}
});
request.addEventListener('load',()=>
{
if(request.status===201){
result=null;
this.#consumeQuota(Number(request.response?.file?.size)||entry.file.size);
this.#setProgress(entry,1);
this.#setState(entry,STATES.DONE);
return;
}
const code=typeof request.response?.error==='string'?request.response.error:null;
if(QUOTA_ERRORS.includes(code)){
this.#quota=this.#quotaOf(request.response.quota)??this.#quota;
}
result=code&&s.texts.errors[code]?code:({413:ERRORS.TOO_LARGE,401:ERRORS.UNAUTHENTICATED,404:ERRORS.DISABLED,429:ERRORS.RATE_LIMITED}[request.status]??ERRORS.UNKNOWN);
if(result===ERRORS.UNAUTHENTICATED){
this.#setState(entry,STATES.NOT_SENT);
}else{
this.#setError(entry,result,request.status);
}
});
request.addEventListener('error',()=>this.#setError(entry,ERRORS.NETWORK));
request.addEventListener('abort',()=>
{
result=STATES.CANCELLED;
this.#setState(entry,STATES.CANCELLED);
});
request.addEventListener('loadend',()=>
{
this.#request=null;
resolve(result);
});
this.#request=request;
this.#setState(entry,STATES.UPLOADING);
request.send(entry.file);
});
}
#cancel()
{
if(!this.#running){
return;
}
this.#cancelled=true;
this.#request?.abort();
for(const entry of this.#queued()){
this.#setState(entry,STATES.CANCELLED);
}
}
#finish(view,summary=false)
{
this.#running=false;
if(this.#view!==view){
return;
}
const entries=view.entries.filter((entry)=>!entry.asking);
if(!summary||!entries.some((entry)=>entry.attempted)){
this.#showResult(view);
return;
}
const s=this.#settings;
const sent=entries.filter((entry)=>entry.state===STATES.DONE).length;
const total=entries.length;
const notified=s.afterFinish===AFTER_FINISH.NOTIFICATION&&!this.#cancelled&&this.#notify(view,sent,total);
if(sent===total&&!this.#cancelled&&(s.afterFinish===AFTER_FINISH.NONE||notified)){
if(total===view.entries.length){
this.#close();
return;
}
view.entries=view.entries.filter((entry)=>entry.asking);
for(const entry of view.entries){
entry.asking=false;
}
return;
}
this.#showResult(view,this.#template(s.texts.summary,{done:String(sent),total:String(total)}));
}
#showResult(view,summary='')
{
const focused=document.activeElement;
const opening=!view.dialog;
if(!this.#progress){
for(const entry of view.entries){
entry.asking=false;
}
view.list.replaceChildren(...view.entries.map((entry)=>entry.item));
if(opening){
this.#show(view,true);
}
}
if(summary){
this.#setStatus(summary);
}
const typing=opening&&focused instanceof HTMLElement&&(focused.isContentEditable||focused.matches('input, textarea, select, iframe'));
this.#updateButtons(!typing);
if(typing){
focused.focus({preventScroll:true});
}
}
#notificationsWanted()
{
return this.#settings.afterFinish===AFTER_FINISH.NOTIFICATION&&typeof Notification==='function'&&window.isSecureContext;
}
#askPermission()
{
if(!this.#notificationsWanted()||Notification.permission!=='default'||this.#permissionRequest){
return;
}
let request;
try{
request=Promise.resolve(Notification.requestPermission());
}catch(error){
request=Promise.resolve();
}
this.#permissionRequest=request.catch(()=>null).then(()=>
{
this.#permissionRequest=null;
if(this.#running&&this.#progress){
this.#updateButtons(false);
}
});
}
#canOfferPermission()
{
return this.#settings.afterDrop===AFTER_DROP.UPLOAD&&Boolean(this.#settings.texts.notifyMe)
&&this.#notificationsWanted()&&Notification.permission==='default'&&!this.#permissionRequest;
}
#notify(view,sent,total)
{
const texts=this.#settings.texts.notification;
if(!texts||!this.#notificationsWanted()||Notification.permission!=='granted'){
return false;
}
const done=sent===total;
const values={done:String(sent),total:String(total),site:this.#settings.site,name:view.entries.find((entry)=>entry.attempted)?.file.name??''};
const icon=document.querySelector('link[rel~="icon"]')?.href;
try{
const notification=new Notification(this.#template(done?texts.titleDone:texts.titleFailed,values),{
body:this.#template(done?texts.bodyDone:texts.bodyFailed,values),
lang:this.#language??'',
...(icon?{icon}:{}),
});
notification.addEventListener('click',()=>
{
window.focus();
notification.close();
});
return true;
}catch(error){
console.warn('Přijímání souborů: oznámení prohlížeče nejde ukázat, zůstane okno se souhrnem.',error);
return false;
}
}
#beforeUnload=(event)=>
{
event.preventDefault();
event.returnValue='';
};
#setState(entry,state,text='')
{
const c=this.#settings.classes;
entry.item.classList.remove(c.statePrefix+entry.state);
entry.state=state;
entry.item.classList.add(c.statePrefix+state);
const states=this.#settings.texts.states;
const key=state===STATES.NOT_SENT?'notSent':state;
entry.stateElement.textContent=text||this.#template(states[key]??'',{percent:this.#formatPercent(entry.progress.value)});
entry.progress.hidden=!this.#progress||(state!==STATES.UPLOADING&&state!==STATES.DONE);
}
#setError(entry,code,status=0)
{
const errors=this.#settings.texts.errors;
const template=errors[code]??errors[ERRORS.UNKNOWN];
this.#setState(entry,STATES.ERROR,this.#template(template,{size:this.#formatSize(this.#maxBytes),status:String(status)}));
}
#setProgress(entry,fraction)
{
entry.progress.value=Math.min(1,Math.max(0,fraction));
if(entry.state===STATES.UPLOADING){
entry.stateElement.textContent=this.#template(this.#settings.texts.states.uploading,{percent:this.#formatPercent(entry.progress.value)});
}
}
#formatSize(bytes)
{
for(const[factor,unit]of[[1e9,'gigabyte'],[1e6,'megabyte'],[1e3,'kilobyte']]){
if(bytes>=factor){
return new Intl.NumberFormat(this.#language,{style:'unit',unit,unitDisplay:'short',maximumFractionDigits:1}).format(bytes/factor);
}
}
return new Intl.NumberFormat(this.#language,{style:'unit',unit:'byte',unitDisplay:'short'}).format(bytes);
}
#formatPercent(fraction)
{
return new Intl.NumberFormat(this.#language,{style:'percent',maximumFractionDigits:0}).format(fraction);
}
#template(template,values)
{
return String(template).replace(/\{(\w+)\}/g,(match,name)=>values[name]??match);
}
#fill(element,template,values)
{
String(template).split(/(\{\w+\})/).forEach((part)=>
{
const name=part.match(/^\{(\w+)\}$/)?.[1];
if(!name||!(name in values)){
element.append(part);
}else if(name==='site'||name==='name'){
element.append(this.#create('strong',values[name]));
}else{
element.append(values[name]);
}
});
}
#create(name,text='')
{
const element=document.createElement(name);
if(text){
element.textContent=text;
}
return element;
}
}
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
let settings=null;
try{
settings=JSON.parse(settingsElement?.textContent??'null');
}catch(error){
console.error('Nastavení přijímání souborů nejde přečíst:',error);
}
if(settings){
Promise.all(DIALOGIC_MODULES.map(importVerified))
.then((modules)=>new FileDropUpload(settings,modules[1].Dialogic))
.catch((error)=>console.error('Přijímání souborů přetažením nefunguje (soubor puštěný na stránku otevře prohlížeč):',error));
}
