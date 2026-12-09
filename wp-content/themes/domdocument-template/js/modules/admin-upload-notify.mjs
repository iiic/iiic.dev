const SETTINGS_ELEMENT_ID='ddt-oznameni-souboru-nastaveni';
const ROOT_ID='ddt-oznameni-souboru';
const PART_ATTRIBUTE='data-upload-notify';
const PARTS=Object.freeze({
STATUS:'status',
REMOTE:'remote',
WEBHOOK:'webhook',
PUSH:'push',
SUBSCRIPTIONS:'subscriptions',
ACTIONS:'actions',
});
const ACTION_ATTRIBUTE='data-upload-notify-action';
const ACTIONS=Object.freeze({
SYNC:'sync',
TEST:'test',
RELOAD:'reload',
WEBHOOK_SAVE:'webhook-save',
WEBHOOK_DELETE:'webhook-delete',
SUBSCRIBE:'subscribe',
});
const METHODS=Object.freeze({NONE:'none',EMAIL:'email',PUSH:'push',WEBHOOK:'webhook'});
const COMPARED=['method','email','sender','siteName','siteUrl','filesUrl','iconUrl','account'];
const SENT=['method','email','sender','siteName','siteUrl','filesUrl','iconUrl'];
const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const TITLE_ATTRIBUTE='data-upload-notify-title';
const TOKEN_MARGIN=30;
const WORKER_TIMEOUT=15000;
const STATES=Object.freeze({OK:'success',INFO:'info',WARNING:'warning',ERROR:'error'});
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
class PageError extends Error{
constructor(message,code='')
{
super(message);
this.code=code;
}
}
let settings={};
let root=null;
let remote=null;
let thisBrowserId=null;
let tokenCache=null;
let busy=false;
const text=function(key,...values)
{
const template=String(settings.texts?.[key]??key);
let index=0;
return template.replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const formatNumber=function(value)
{
try{
return new Intl.NumberFormat(settings.locale).format(value);
}catch{
return String(value);
}
};
const plural=function(key,count)
{
const forms=settings.texts?.[key]??{};
let category='other';
try{
category=new Intl.PluralRules(settings.locale).select(count);
}catch{
category=count===1?'one':'other';
}
return String(forms[category]??forms.other??key).replace('%s',formatNumber(count));
};
const codeText=function(code,message)
{
const template=settings.texts?.codes?.[code];
return template?String(template).replace('%s',message):(message||code);
};
const formatTime=function(seconds)
{
const date=new Date(seconds*1000);
try{
return new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(date);
}catch{
return date.toLocaleString();
}
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
if(classNames.length){
node.className=classNames.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
const link=function(href,label)
{
const anchor=element('a',[],[label]);
anchor.href=href;
anchor.target='_blank';
anchor.rel='noopener noreferrer';
return anchor;
};
const notice=function(state,content)
{
return element('div',[settings.classes.notice,settings.classes['notice'+state.charAt(0).toUpperCase()+state.slice(1)],settings.classes.inline],[element('p',[],[content])]);
};
const part=(name)=>root.querySelector(`[${PART_ATTRIBUTE}="${name}"]`);
const button=(action)=>root.querySelector(`button[${ACTION_ATTRIBUTE}="${action}"]`);
const stringOf=(value)=>typeof value==='string'?value:'';
const timeOf=(value)=>Number.isInteger(value)&&value>0?value:null;
const setStatus=function(content,state=null)
{
part(PARTS.STATUS).replaceChildren(state?notice(state,content):element('p',[settings.classes.description],[content]));
};
const selectedMethod=function()
{
const select=document.getElementById(settings.fields.method);
return select instanceof HTMLSelectElement?select.value:settings.desired.method;
};
const fromBase64Url=function(value)
{
const base64=value.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-value.length%4)%4);
return Uint8Array.from(atob(base64),(character)=>character.charCodeAt(0));
};
const subscriptionIdOf=async function(endpoint)
{
const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(endpoint));
return[...new Uint8Array(digest)].map((byte)=>byte.toString(16).padStart(2,'0')).join('').slice(0,32);
};
const browserName=function()
{
const agent=navigator.userAgent;
const browser=[[/Edg\//,'Edge'],[/OPR\//,'Opera'],[/Firefox\//,'Firefox'],[/SamsungBrowser\//,'Samsung Internet'],[/Chrome\//,'Chrome'],[/Safari\//,'Safari']].find(([pattern])=>pattern.test(agent))?.[1]??'Prohlížeč';
const system=[[/Android/,'Android'],[/iPhone|iPad|iPod/,'iOS'],[/Windows/,'Windows'],[/Mac OS X|Macintosh/,'macOS'],[/CrOS/,'ChromeOS'],[/Linux/,'Linux']].find(([pattern])=>pattern.test(agent))?.[1]??'';
return system?`${browser} (${system})`:browser;
};
const pushSupported=()=>window.isSecureContext&&'serviceWorker'in navigator&&'PushManager'in window&&'Notification'in window;
const ajax=async function(fields,errorKey)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new PageError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new PageError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
}
return data.data;
};
const getToken=async function()
{
if(tokenCache&&tokenCache.expires-TOKEN_MARGIN>Date.now()/1000){
return tokenCache.token;
}
const data=await ajax({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce},'tokenRequest');
if(typeof data?.token!=='string'){
throw new PageError(text('tokenRequest',text('invalid')));
}
tokenCache={token:data.token,expires:Number(data.expires)||0};
return data.token;
};
const networkErrorText=async function()
{
const options={cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'};
try{
const response=await fetch(settings.endpoint,{...options,signal:AbortSignal.timeout(settings.timeout)});
return response.status===404?text('notFound',settings.endpoint):text('network',settings.endpoint);
}catch{
}
try{
await fetch(settings.endpoint,{...options,mode:'no-cors',signal:AbortSignal.timeout(settings.timeout)});
return text('redirected',settings.endpoint);
}catch{
return text('network',settings.endpoint);
}
};
const api=async function(method,body=null)
{
const token=await getToken();
let response;
try{
response=await fetch(settings.endpoint,{
method,
headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
body:body?JSON.stringify(body):undefined,
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new PageError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):await networkErrorText());
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new PageError(codeText(data.error,String(data.message??'')),data.error);
}
throw new PageError(response.status===404?text('notFound',settings.endpoint):text('http',response.status));
}
if(!data||typeof data!=='object'||Array.isArray(data)){
throw new PageError(text('invalid'));
}
if(data.version!==settings.version){
throw new PageError(text('version'));
}
return data;
};
const statusOf=function(data)
{
if(data?.version!==settings.version||!data.settings||typeof data.settings!=='object'||!data.push||!data.state){
throw new PageError(text('invalid'));
}
const source=data.settings;
return{
settings:{
method:Object.values(METHODS).includes(source.method)?source.method:METHODS.NONE,
email:stringOf(source.email),
sender:stringOf(source.sender),
siteName:stringOf(source.siteName),
siteUrl:stringOf(source.siteUrl),
filesUrl:stringOf(source.filesUrl),
iconUrl:stringOf(source.iconUrl),
account:stringOf(source.account),
webhook:source.webhook&&typeof source.webhook==='object'?{hint:stringOf(source.webhook.hint),format:stringOf(source.webhook.format)}:null,
updatedAt:timeOf(source.updatedAt),
},
emailToken:{variable:stringOf(data.emailToken?.variable),present:data.emailToken?.present===true},
push:{
publicKey:stringOf(data.push.publicKey),
limit:Number(data.push.limit)||0,
subscriptions:(Array.isArray(data.push.subscriptions)?data.push.subscriptions:[]).filter((item)=>/^[0-9a-f]{32}$/.test(stringOf(item?.id))).map((item)=>({
id:item.id,
label:stringOf(item.label),
host:stringOf(item.host),
createdAt:timeOf(item.createdAt),
lastSuccessAt:timeOf(item.lastSuccessAt),
lastError:stringOf(item.lastError),
lastErrorAt:timeOf(item.lastErrorAt),
})),
},
state:{
lastAttemptAt:timeOf(data.state.lastAttemptAt),
lastSentAt:timeOf(data.state.lastSentAt),
lastMethod:stringOf(data.state.lastMethod),
lastError:stringOf(data.state.lastError),
sentCount:Number(data.state.sentCount)||0,
failedCount:Number(data.state.failedCount)||0,
waiting:Number(data.state.waiting)||0,
uploading:Number(data.state.uploading)||0,
},
};
};
const comparable=function(key,value)
{
const string=String(value??'').trim();
if(key.endsWith('Url')&&string!==''){
try{
return new URL(string).href;
}catch{
return string;
}
}
return string.replace(/[\p{Cc}\p{Cf}]+/gu,' ').replace(/\s+/gu,' ').trim();
};
const differences=function()
{
if(!remote){
return[];
}
return COMPARED.filter((key)=>comparable(key,settings.desired[key])!==comparable(key,remote.settings[key])).map((key)=>settings.texts.fieldNames?.[key]??key);
};
const desiredBody=()=>Object.fromEntries(SENT.map((key)=>[key,settings.desired[key]??'']));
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
let Dialogic;
try{
Dialogic=await getDialogic();
}catch(error){
console.error(error);
throw new PageError(text('dialogsUnavailable'));
}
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
const updateVisibility=function()
{
const method=selectedMethod();
for(const id of[settings.fields.email,settings.fields.sender]){
document.getElementById(id)?.closest('tr')?.toggleAttribute('hidden',method!==METHODS.EMAIL);
}
if(settings.problem){
return;
}
part(PARTS.WEBHOOK).hidden=!remote||method!==METHODS.WEBHOOK;
part(PARTS.PUSH).hidden=!remote||(method!==METHODS.PUSH&&!remote.push.subscriptions.length);
part(PARTS.ACTIONS).hidden=false;
};
const remoteFindings=function()
{
const findings=[];
const add=(state,content)=>findings.push(notice(state,content));
const{settings:stored,state}=remote;
const methodName=(method)=>settings.texts.methods?.[method]??method;
add(STATES.INFO,stored.updatedAt?[text('remoteMethod',methodName(stored.method)),' ',text('remoteUpdated',formatTime(stored.updatedAt))]:text('remoteNever'));
if(selectedMethod()!==settings.desired.method){
add(STATES.WARNING,text('unsavedMethod'));
}
const changed=differences();
add(changed.length?STATES.WARNING:STATES.OK,changed.length?text('differs',changed.join(', ')):text('inSync'));
if(settings.desired.method===METHODS.EMAIL){
if(remote.emailToken.present){
add(STATES.OK,text('emailTokenPresent'));
}else{
add(STATES.ERROR,[text('emailTokenMissing'),' ',link(settings.links.apiTokens,text('linkApiTokens')),' · ',link(settings.links.pagesVariables,text('linkPagesVariables'))]);
}
add(STATES.INFO,[text('emailSetup'),' ',link(settings.links.emailSending,text('linkEmailSending')),' · ',link(settings.links.emailRouting,text('linkEmailRouting'))]);
}
if(settings.desired.method===METHODS.WEBHOOK){
add(stored.webhook?STATES.OK:STATES.WARNING,stored.webhook?text('webhookStored',stored.webhook.hint,settings.texts.webhookFormats?.[stored.webhook.format]??stored.webhook.format):text('webhookNone'));
}
if(settings.desired.method===METHODS.PUSH&&!remote.push.subscriptions.length){
add(STATES.WARNING,text('pushWithoutBrowsers'));
}
const history=[];
if(state.lastAttemptAt&&state.lastError){
history.push(text('lastFailed',formatTime(state.lastAttemptAt),methodName(state.lastMethod),state.lastError));
}else if(state.lastSentAt){
history.push(text('lastSent',formatTime(state.lastSentAt),methodName(state.lastMethod)));
}else{
history.push(text('neverSent'));
}
if(state.sentCount||state.failedCount){
history.push(text('counts',formatNumber(state.sentCount),formatNumber(state.failedCount)));
}
if(state.waiting){
history.push(plural('waiting',state.waiting));
}
if(state.uploading){
history.push(plural('uploading',state.uploading));
}
add(state.lastAttemptAt&&state.lastError?STATES.WARNING:STATES.INFO,history.join(' '));
return findings;
};
const subscriptionItem=function(item)
{
const label=item.label||item.host;
const details=[];
if(item.host&&item.label){
details.push(item.host);
}
if(item.createdAt){
details.push(text('subscriptionAdded',formatTime(item.createdAt)));
}
if(item.lastSuccessAt){
details.push(text('subscriptionSuccess',formatTime(item.lastSuccessAt)));
}
if(item.lastError){
details.push(text('subscriptionError',item.lastErrorAt?formatTime(item.lastErrorAt):'',item.lastError));
}
const test=element('button',[settings.classes.button],[text('testHere')]);
test.type='button';
test.setAttribute('aria-label',text('testHereLabel',label));
test.addEventListener('click',()=>run(()=>sendTest(item.id)));
const remove=element('button',[settings.classes.buttonLink],[text('remove')]);
remove.type='button';
remove.setAttribute('aria-label',text('removeLabel',label));
remove.addEventListener('click',()=>run(()=>removeSubscription(item,label)));
return element('li',[],[
element('strong',[],[label]),
item.id===thisBrowserId?[' ',text('thisBrowser')]:null,
details.length?[' – ',details.join(' · ')]:null,
' ',test,' ',remove,
]);
};
const render=function()
{
if(!remote){
return;
}
part(PARTS.REMOTE).replaceChildren(...remoteFindings());
const subscriptions=remote.push.subscriptions;
const list=part(PARTS.SUBSCRIPTIONS);
list.replaceChildren(...subscriptions.map(subscriptionItem));
let title=list.previousElementSibling;
if(!title?.hasAttribute(TITLE_ATTRIBUTE)){
title=element('p');
title.setAttribute(TITLE_ATTRIBUTE,'');
list.before(title);
}
title.textContent=subscriptions.length?text('subscriptionsTitle',formatNumber(subscriptions.length),formatNumber(remote.push.limit)):text('subscriptionsNone');
const subscribe=button(ACTIONS.SUBSCRIBE);
subscribe.dataset.label??=subscribe.textContent;
subscribe.textContent=subscriptions.some((item)=>item.id===thisBrowserId)?text('resubscribe'):subscribe.dataset.label;
button(ACTIONS.WEBHOOK_DELETE).hidden=!remote.settings.webhook;
button(ACTIONS.SYNC).classList.toggle(settings.classes.buttonPrimary,differences().length>0);
updateVisibility();
};
const setBusy=function(value)
{
busy=value;
for(const node of root.querySelectorAll('button')){
node.disabled=value;
}
};
const run=async function(action,errorKey='saveFailed')
{
if(busy){
return;
}
setBusy(true);
try{
await action();
}catch(error){
if(error instanceof PageError){
setStatus(text(errorKey,error.message),STATES.ERROR);
}else{
console.error(error);
setStatus(text('unexpectedError'),STATES.ERROR);
}
}finally{
setBusy(false);
}
};
const getRegistration=async function()
{
if(!pushSupported()){
return null;
}
try{
return await navigator.serviceWorker.getRegistration(new URL(settings.serviceWorker.scope,location.href).href)??null;
}catch{
return null;
}
};
const detectThisBrowser=async function()
{
thisBrowserId=null;
try{
const subscription=await(await getRegistration())?.pushManager.getSubscription();
if(subscription?.endpoint){
thisBrowserId=await subscriptionIdOf(subscription.endpoint);
}
}catch(error){
console.warn(error);
}
};
const load=async function(afterSave=false)
{
setStatus(text('loading'));
const[data]=await Promise.all([api('GET'),detectThisBrowser()]);
remote=statusOf(data);
render();
if(afterSave&&differences().length&&settings.desired.method===selectedMethod()){
await sync('autoSynced');
return;
}
setStatus(text('loaded',formatTime(Math.floor(Date.now()/1000))));
};
const sync=async function(doneKey='synced',extra={})
{
setStatus(text('syncing'));
remote=statusOf(await api('PUT',{...desiredBody(),...extra}));
render();
setStatus(text(doneKey),STATES.OK);
};
const saveWebhook=async function()
{
const input=document.getElementById(settings.webhookInputId);
const value=input instanceof HTMLInputElement?input.value.trim():'';
if(value===''){
throw new PageError(text('webhookEmpty'));
}
let url=null;
try{
url=new URL(value);
}catch{
url=null;
}
if(!url||url.protocol!=='https:'||url.username!==''||url.password!==''){
throw new PageError(text('webhookInvalid'));
}
setStatus(text('webhookSaving'));
remote=statusOf(await api('PUT',{...desiredBody(),webhookUrl:value}));
input.value='';
render();
setStatus(text('webhookSaved'),STATES.OK);
};
const deleteWebhook=async function()
{
if(!await confirmDialog(text('webhookDeleteTitle'),text('webhookDeleteMessage',remote?.settings.webhook?.hint??''),text('webhookDeleteConfirm'))){
return;
}
remote=statusOf(await api('PUT',{...desiredBody(),webhookUrl:''}));
render();
setStatus(text('webhookDeleted'),STATES.OK);
};
const activated=function(registration)
{
if(registration.active){
return Promise.resolve();
}
const worker=registration.installing??registration.waiting;
if(!worker){
return Promise.reject(new PageError(text('subscribeFailed','service worker')));
}
return new Promise((resolve,reject)=>
{
const timer=setTimeout(()=>reject(new PageError(text('subscribeFailed',text('timeout',Math.round(WORKER_TIMEOUT/1000))))),WORKER_TIMEOUT);
worker.addEventListener('statechange',()=>
{
if(worker.state==='activated'){
clearTimeout(timer);
resolve();
}else if(worker.state==='redundant'){
clearTimeout(timer);
reject(new PageError(text('subscribeFailed','service worker redundant')));
}
});
});
};
const sameBytes=function(buffer,bytes)
{
if(!buffer){
return false;
}
const view=new Uint8Array(buffer);
return view.length===bytes.length&&view.every((byte,index)=>byte===bytes[index]);
};
const subscribe=async function()
{
if(!pushSupported()){
throw new PageError(text('pushUnsupported'));
}
if(!remote?.push.publicKey){
throw new PageError(text('pushNoKey'));
}
let permission=Notification.permission;
if(permission==='default'){
permission=await Notification.requestPermission();
}
if(permission!=='granted'){
throw new PageError(text(permission==='denied'?'pushDenied':'pushDismissed'));
}
setStatus(text('subscribing'));
let subscription;
try{
const registration=await navigator.serviceWorker.register(settings.serviceWorker.url,{scope:settings.serviceWorker.scope,updateViaCache:'none'});
await activated(registration);
const key=fromBase64Url(remote.push.publicKey);
subscription=await registration.pushManager.getSubscription();
if(subscription&&!sameBytes(subscription.options?.applicationServerKey??null,key)){
await subscription.unsubscribe();
subscription=null;
}
subscription??=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
}catch(error){
if(error instanceof PageError){
throw error;
}
console.error(error);
throw new PageError(text('subscribeFailed',String(error?.message??error)));
}
const json=subscription.toJSON();
const label=text('browserLabel',browserName(),settings.userName).replace(/\s+–\s*$/,'');
remote=statusOf(await api('POST',{action:'subscribe',subscription:{endpoint:json.endpoint,keys:{p256dh:json.keys?.p256dh??'',auth:json.keys?.auth??''}},label}));
thisBrowserId=await subscriptionIdOf(json.endpoint);
render();
setStatus(text('subscribed'),STATES.OK);
};
const removeSubscription=async function(item,label)
{
if(!await confirmDialog(text('removeTitle'),text('removeMessage',label),text('removeConfirm'))){
return;
}
remote=statusOf(await api('POST',{action:'unsubscribe',id:item.id}));
if(item.id===thisBrowserId){
try{
await(await(await getRegistration())?.pushManager.getSubscription())?.unsubscribe();
}catch(error){
console.warn(error);
}
thisBrowserId=null;
}
render();
setStatus(text('removed'),STATES.OK);
};
const sendTest=async function(subscription=null)
{
if(!remote){
return;
}
if(!subscription&&remote.settings.method===METHODS.NONE){
throw new PageError(text('testNone'));
}
if(!subscription&&differences().length){
throw new PageError(text('testNeedsSync'));
}
setStatus(text('testing'));
const data=await api('POST',subscription?{action:'test',subscription}:{action:'test'});
remote=statusOf(data.status);
render();
const result=data.test??{};
if(result.ok!==true){
setStatus(text('testFailed',stringOf(result.error?.message)||text('invalid')),STATES.ERROR);
return;
}
const details={
[METHODS.EMAIL]:()=>text('testEmail',formatNumber(Number(result.delivered)||0),formatNumber(Number(result.queued)||0)),
[METHODS.PUSH]:()=>text('testPush',formatNumber(Number(result.delivered)||0),formatNumber(Number(result.failed)||0),formatNumber(Number(result.removed)||0)),
[METHODS.WEBHOOK]:()=>text('testWebhook'),
}[result.method];
setStatus(text('testOk',details?details():result.method),Number(result.failed)>0?STATES.WARNING:STATES.OK);
};
const init=function()
{
root=document.getElementById(ROOT_ID);
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(!root||!settingsElement){
return;
}
try{
settings=JSON.parse(settingsElement.textContent);
}catch(error){
console.error(error);
return;
}
document.getElementById(settings.fields.method)?.addEventListener('change',()=>
{
updateVisibility();
render();
});
updateVisibility();
if(settings.problem||!settings.endpoint){
return;
}
root.addEventListener('click',(event)=>
{
const target=event.target instanceof Element?event.target.closest(`button[${ACTION_ATTRIBUTE}]`):null;
if(!target||!root.contains(target)){
return;
}
event.preventDefault();
const action={
[ACTIONS.SYNC]:()=>sync(),
[ACTIONS.TEST]:()=>sendTest(),
[ACTIONS.RELOAD]:()=>load(),
[ACTIONS.WEBHOOK_SAVE]:()=>saveWebhook(),
[ACTIONS.WEBHOOK_DELETE]:()=>deleteWebhook(),
[ACTIONS.SUBSCRIBE]:()=>subscribe(),
}[target.getAttribute(ACTION_ATTRIBUTE)];
if(action){
run(action,target.getAttribute(ACTION_ATTRIBUTE)===ACTIONS.RELOAD?'loadFailed':'saveFailed');
}
});
document.getElementById(settings.webhookInputId)?.addEventListener('keydown',(event)=>
{
if(event.key==='Enter'){
event.preventDefault();
run(saveWebhook);
}
});
part(PARTS.ACTIONS).hidden=false;
run(()=>load(settings.saved===true),'loadFailed');
};
init();
