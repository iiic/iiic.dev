const ATTRIBUTES=Object.freeze({
ROOT:'data-passkey-login',
STATE:'data-passkey-state',
ACTION:'data-passkey-action',
FIELD:'data-passkey-field',
LIST:'data-passkey-list',
ITEM:'data-passkey-item',
STATUS:'data-passkey-status',
TEXTS:'data-passkey-texts',
SSO:'data-passkey-sso',
SSO_PANEL:'data-passkey-sso-panel',
APPS:'data-passkey-apps',
APP_LIST:'data-passkey-app-list',
APP_ITEM:'data-passkey-app-item',
APPS_EMPTY:'data-passkey-apps-empty',
});
const STATES=Object.freeze({
ANONYMOUS:'anonymous',
USER:'user',
});
const ACTIONS=Object.freeze({
LOGIN:'login',
REGISTER:'register',
LOGOUT:'logout',
PROFILE:'profile',
ADD_PASSKEY:'add-passkey',
REMOVE_PASSKEY:'remove-passkey',
DELETE_ACCOUNT:'delete-account',
SSO_CONTINUE:'sso-continue',
SSO_CANCEL:'sso-cancel',
REVOKE_APP:'revoke-app',
});
const FIELDS=Object.freeze({
DISPLAY_NAME:'displayName',
SUMMARY:'summary',
SSO_TARGET:'ssoTarget',
APP_NAME:'appName',
APP_SUMMARY:'appSummary',
});
const APP_REQUESTS=Object.freeze({
LIST:'list',
REVOKE:'revoke',
});
const APP_SILENT_ERRORS=Object.freeze(['not-configured','unauthenticated','wrong-host']);
const SSO=Object.freeze({
RETURN_PARAMETER:'return',
STATE_PARAMETER:'state',
ERROR_PARAMETER:'ddt_passkey_error',
CANCELLED:'cancelled',
STATE_PATTERN:/^[A-Za-z0-9_-]{16,128}$/,
});
const ERROR_CLASS='passkey-login-error';
const DEFAULT_API='/api/auth/';
const STORAGE_PREFIX='ddtPasskeyLogin:';
class ApiError extends Error{
constructor(code,message,status)
{
super(message);
this.code=code;
this.status=status;
}
}
const toBase64Url=function(buffer)
{
let binary='';
for(const byte of new Uint8Array(buffer)){
binary+=String.fromCharCode(byte);
}
return btoa(binary).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
};
const fromBase64Url=function(text)
{
return Uint8Array.from(atob(text.replaceAll('-','+').replaceAll('_','/')+'==='.slice((text.length+3)%4)),(character)=>character.charCodeAt(0));
};
const decodeCreationOptions=function(options)
{
return{
...options,
challenge:fromBase64Url(options.challenge),
user:{...options.user,id:fromBase64Url(options.user.id)},
excludeCredentials:(options.excludeCredentials??[]).map((credential)=>({...credential,id:fromBase64Url(credential.id)})),
};
};
const decodeRequestOptions=function(options)
{
return{
...options,
challenge:fromBase64Url(options.challenge),
allowCredentials:(options.allowCredentials??[]).map((credential)=>({...credential,id:fromBase64Url(credential.id)})),
};
};
const encodeCredential=function(credential)
{
const source=credential.response;
const response={clientDataJSON:toBase64Url(source.clientDataJSON)};
if(source.attestationObject){
response.attestationObject=toBase64Url(source.attestationObject);
response.transports=typeof source.getTransports==='function'?source.getTransports():[];
}else{
response.authenticatorData=toBase64Url(source.authenticatorData);
response.signature=toBase64Url(source.signature);
response.userHandle=source.userHandle?toBase64Url(source.userHandle):null;
}
return{
id:credential.id,
rawId:toBase64Url(credential.rawId),
type:credential.type,
authenticatorAttachment:credential.authenticatorAttachment??null,
response,
clientExtensionResults:typeof credential.getClientExtensionResults==='function'?credential.getClientExtensionResults():{},
};
};
const signal=function(method,details)
{
try{
const result=window.PublicKeyCredential?.[method]?.(details);
result?.catch?.(()=>{});
}catch{
}
};
const format=function(text,...values)
{
let index=0;
return String(text??'').replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
class PasskeyLogin{
root;
api;
texts={};
busy=false;
account=null;
sso=null;
appsUserId=null;
constructor(root)
{
this.root=root;
this.api=new URL(root.getAttribute(ATTRIBUTES.ROOT)||DEFAULT_API,location.href);
if(!this.api.pathname.endsWith('/')){
this.api.pathname+='/';
}
try{
this.texts=JSON.parse(root.querySelector(`script[${ATTRIBUTES.TEXTS}]`)?.textContent||'{}');
}catch{
this.texts={};
}
if(root.hasAttribute(ATTRIBUTES.SSO)){
this.sso=PasskeyLogin.readSsoRequest();
}
}
static readSsoRequest()
{
const parameters=new URLSearchParams(location.search);
const returnUrl=parameters.get(SSO.RETURN_PARAMETER);
const state=parameters.get(SSO.STATE_PARAMETER);
if(returnUrl===null&&state===null){
return null;
}
try{
const target=new URL(returnUrl??'');
if(['http:','https:'].includes(target.protocol)&&SSO.STATE_PATTERN.test(state??'')){
return{returnUrl:target.href,state,target:target.host};
}
}catch{
}
return{invalid:true};
}
get storageKey()
{
return STORAGE_PREFIX+this.api.href;
}
static isSupported()
{
return window.isSecureContext&&typeof window.PublicKeyCredential==='function'&&typeof navigator.credentials?.create==='function';
}
start()
{
if(!PasskeyLogin.isSupported()){
return;
}
this.root.addEventListener('click',(event)=>{
const button=event.target instanceof Element?event.target.closest(`button[${ATTRIBUTES.ACTION}]`):null;
if(button&&this.root.contains(button)){
this.run(button.getAttribute(ATTRIBUTES.ACTION),button);
}
});
this.root.addEventListener('submit',(event)=>{
if(event.target instanceof HTMLFormElement&&event.target.hasAttribute(ATTRIBUTES.ACTION)){
event.preventDefault();
this.run(event.target.getAttribute(ATTRIBUTES.ACTION),event.target);
}
});
this.root.addEventListener('toggle',(event)=>{
if(event.target instanceof HTMLDetailsElement&&event.target.open&&event.target.querySelector(`[${ATTRIBUTES.APPS}]`)){
this.loadApps();
}
},true);
window.addEventListener('storage',(event)=>{
if(event.key===this.storageKey&&!this.busy){
this.restore();
}
});
window.addEventListener('pageshow',(event)=>{
if(event.persisted&&!this.busy){
this.restore();
}
});
this.restore();
this.root.hidden=false;
if(this.sso?.invalid){
this.say(this.texts.errors?.ssoInvalid,true);
}
}
restore()
{
const remembered=this.readRemembered();
if(remembered){
this.render({user:remembered,passkeys:this.account?.passkeys??[]});
this.refresh();
}else{
this.account=null;
this.render(null);
}
}
async refresh()
{
try{
this.setAccount(await this.request('GET','me'));
}catch(error){
this.say(this.messageFor(error),true);
}
}
readRemembered()
{
try{
const value=JSON.parse(localStorage.getItem(this.storageKey)??'null');
return value&&typeof value.displayName==='string'?{displayName:value.displayName}:null;
}catch{
return null;
}
}
remember(user)
{
try{
if(user){
localStorage.setItem(this.storageKey,JSON.stringify({displayName:user.displayName}));
}else{
localStorage.removeItem(this.storageKey);
}
}catch{
}
}
async request(method,path,body=undefined)
{
const response=await fetch(new URL(path,this.api),{
method,
credentials:'include',
cache:'no-store',
headers:body===undefined?{}:{'Content-Type':'application/json'},
body:body===undefined?undefined:JSON.stringify(body),
});
let data={};
try{
data=await response.json();
}catch{
data={};
}
if(!response.ok){
throw new ApiError(data.error??(response.status===429?'rate-limited':'server-error'),data.message??'',response.status);
}
return data;
}
setAccount(data)
{
this.account=data?.user?data:null;
this.remember(this.account?.user??null);
this.render(this.account);
}
render(account)
{
for(const element of this.root.querySelectorAll(`[${ATTRIBUTES.STATE}]`)){
element.hidden=element.getAttribute(ATTRIBUTES.STATE)!==(account?.user?STATES.USER:STATES.ANONYMOUS);
}
this.renderSso(account);
this.renderAppsState(account);
if(!account?.user){
return;
}
for(const element of this.root.querySelectorAll(`[${ATTRIBUTES.FIELD}="${FIELDS.DISPLAY_NAME}"]`)){
if(element instanceof HTMLInputElement){
if(document.activeElement!==element){
element.value=account.user.displayName;
}
}else{
element.textContent=account.user.displayName;
}
}
this.renderPasskeys(account.passkeys??[]);
}
renderSso(account)
{
const active=Boolean(this.sso&&!this.sso.invalid);
for(const panel of this.root.querySelectorAll(`[${ATTRIBUTES.SSO_PANEL}]`)){
panel.hidden=!active;
}
if(!active){
return;
}
for(const element of this.root.querySelectorAll(`[${ATTRIBUTES.FIELD}="${FIELDS.SSO_TARGET}"]`)){
element.textContent=this.sso.target;
}
for(const button of this.root.querySelectorAll(`button[${ATTRIBUTES.ACTION}="${ACTIONS.SSO_CONTINUE}"]`)){
button.hidden=!account?.user||!account.user.id;
}
}
get appsSection()
{
return this.root.querySelector(`[${ATTRIBUTES.APPS}]`);
}
renderAppsState(account)
{
const section=this.appsSection;
if(!section){
return;
}
if(!account?.user?.id){
section.hidden=true;
section.querySelector(`[${ATTRIBUTES.APP_LIST}]`)?.replaceChildren();
this.appsUserId=null;
}else if(account.user.id!==this.appsUserId&&section.closest('details')?.open){
this.loadApps();
}
}
async requestApps(body)
{
const response=await fetch(new URL(this.appsSection?.getAttribute(ATTRIBUTES.APPS)||'/',location.href),{
method:'POST',
credentials:'same-origin',
cache:'no-store',
headers:{'Content-Type':'application/json'},
body:JSON.stringify(body),
});
let data={};
try{
data=await response.json();
}catch{
data={};
}
if(!response.ok){
throw new ApiError(data.error??(response.status===429?'rate-limited':response.status===404?'not-configured':'server-error'),data.error_description??data.message??'',response.status);
}
return data;
}
async loadApps()
{
const section=this.appsSection;
if(!section||!this.account?.user?.id){
return;
}
const userId=this.account.user.id;
try{
this.renderApps(await this.requestApps({action:APP_REQUESTS.LIST}),userId);
}catch(error){
section.hidden=true;
if(!(error instanceof ApiError&&APP_SILENT_ERRORS.includes(error.code))){
this.say(this.texts.apps?.loadFailed+' '+this.messageFor(error),true);
}
}
}
renderApps(data,userId)
{
const section=this.appsSection;
const list=section?.querySelector(`[${ATTRIBUTES.APP_LIST}]`)??null;
const template=section?.querySelector(`template[${ATTRIBUTES.APP_ITEM}]`)??null;
if(!section||!list||!template?.content.firstElementChild||this.account?.user?.id!==userId){
return;
}
const grants=Array.isArray(data?.grants)?data.grants.filter((grant)=>grant&&typeof grant.id==='string'):[];
const texts=this.texts.apps??{};
list.replaceChildren(...grants.map((grant)=>{
const item=template.content.firstElementChild.cloneNode(true);
const name=item.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.APP_NAME}"]`);
if(name){
name.textContent=String(grant.clientName||grant.clientHost||grant.clientId||'');
if(/^https?:\/\//i.test(String(grant.clientId??''))){
name.href=grant.clientId;
name.rel='noopener noreferrer';
}
}
const parts=[];
if(Number.isFinite(grant.grantedAt)){
parts.push(format(texts.granted,this.dateText(grant.grantedAt)));
}
if(Number.isFinite(grant.lastUsedAt)&&grant.lastUsedAt>0){
parts.push(format(texts.lastUsed,this.dateText(grant.lastUsedAt)));
}
if(Array.isArray(grant.scopes)&&grant.scopes.length){
parts.push(format(texts.scopes,grant.scopes.map((scope)=>texts.scopeNames?.[scope]??scope).join(', ')));
}
const summary=item.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.APP_SUMMARY}"]`);
if(summary){
summary.textContent=parts.join(', ');
}
const revoke=item.querySelector(`button[${ATTRIBUTES.ACTION}="${ACTIONS.REVOKE_APP}"]`);
if(revoke){
revoke.value=grant.id;
revoke.disabled=this.busy;
}
return item;
}));
const empty=section.querySelector(`[${ATTRIBUTES.APPS_EMPTY}]`);
if(empty){
empty.hidden=grants.length>0;
}
section.hidden=!data?.author&&grants.length===0;
this.appsUserId=userId;
}
async revokeApp(button)
{
const name=button.closest('li')?.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.APP_NAME}"]`)?.textContent??'';
const userId=this.account?.user?.id??'';
try{
this.renderApps(await this.requestApps({action:APP_REQUESTS.REVOKE,grant:button.value}),userId);
}catch(error){
if(error instanceof ApiError&&error.code==='not-found'){
await this.loadApps();
}
throw error;
}
this.say(format(this.texts.messages?.appRevoked,name));
}
dateText(seconds)
{
return new Intl.DateTimeFormat(document.documentElement.lang||undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(seconds*1000));
}
renderPasskeys(passkeys)
{
const list=this.root.querySelector(`[${ATTRIBUTES.LIST}]`);
const template=this.root.querySelector(`template[${ATTRIBUTES.ITEM}]`);
if(!list||!template?.content.firstElementChild){
return;
}
const dateFormat=new Intl.DateTimeFormat(document.documentElement.lang||undefined,{dateStyle:'medium',timeStyle:'short'});
const date=(seconds)=>dateFormat.format(new Date(seconds*1000));
const texts=this.texts.passkey??{};
list.replaceChildren(...passkeys.map((passkey,index)=>{
const item=template.content.firstElementChild.cloneNode(true);
const parts=[format(texts.created,String(index+1),date(passkey.createdAt))];
if(passkey.lastUsedAt){
parts.push(format(texts.lastUsed,date(passkey.lastUsedAt)));
}
if(passkey.backupEligible){
parts.push(texts.synced);
}
if(passkey.current){
parts.push(texts.current);
}
const summary=item.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.SUMMARY}"]`);
if(summary){
summary.textContent=parts.filter(Boolean).join(', ');
}
const remove=item.querySelector(`button[${ATTRIBUTES.ACTION}="${ACTIONS.REMOVE_PASSKEY}"]`);
if(remove){
remove.value=passkey.id;
remove.hidden=passkeys.length<2;
}
return item;
}));
}
say(message,isError=false)
{
const status=this.root.querySelector(`[${ATTRIBUTES.STATUS}]`);
if(status){
status.textContent=message??'';
status.classList.toggle(ERROR_CLASS,isError);
}
}
messageFor(error)
{
const errors=this.texts.errors??{};
if(error instanceof ApiError){
return errors[error.code]||error.message||errors.default;
}
if(error instanceof DOMException){
switch(error.name){
case'NotAllowedError':
case'AbortError':
return errors.cancelled;
case'InvalidStateError':
return errors.exists;
case'SecurityError':
return errors.security;
case'NotSupportedError':
return errors.unsupported;
}
}
if(error instanceof TypeError){
return errors.network;
}
return errors.default;
}
setBusy(busy)
{
this.busy=busy;
this.root.setAttribute('aria-busy',String(busy));
for(const control of this.root.querySelectorAll('button, input')){
control.disabled=busy;
}
}
async run(action,source)
{
if(this.busy){
return;
}
const messages=this.texts.messages??{};
const confirmations=this.texts.confirm??{};
if(action===ACTIONS.DELETE_ACCOUNT&&!confirm(confirmations.deleteAccount)){
return;
}
if(action===ACTIONS.REMOVE_PASSKEY&&!confirm(confirmations.removePasskey)){
return;
}
const formData=source instanceof HTMLFormElement?new FormData(source):null;
this.setBusy(true);
this.say('');
try{
switch(action){
case ACTIONS.LOGIN:
await this.login();
this.say(messages.loggedIn);
await this.continueSso(true);
break;
case ACTIONS.REGISTER:
await this.register(String(formData?.get(FIELDS.DISPLAY_NAME)??''));
source.reset();
this.say(messages.registered);
await this.continueSso(true);
break;
case ACTIONS.SSO_CONTINUE:
await this.continueSso(false);
break;
case ACTIONS.SSO_CANCEL:
this.cancelSso();
break;
case ACTIONS.REVOKE_APP:
await this.revokeApp(source);
break;
case ACTIONS.LOGOUT:
this.setAccount(await this.request('POST','logout'));
this.say(messages.loggedOut);
break;
case ACTIONS.PROFILE:
this.setAccount(await this.request('PATCH','me',{displayName:String(formData?.get(FIELDS.DISPLAY_NAME)??'')}));
this.signalAccount();
this.say(messages.profileSaved);
break;
case ACTIONS.ADD_PASSKEY:
await this.addPasskey();
this.say(messages.passkeyAdded);
break;
case ACTIONS.REMOVE_PASSKEY:
this.setAccount(await this.request('DELETE','passkeys/'+encodeURIComponent(source.value)));
this.signalAccount();
this.say(messages.passkeyRemoved);
break;
case ACTIONS.DELETE_ACCOUNT:{
const result=await this.request('DELETE','me');
for(const credentialId of result.deletedPasskeys??[]){
signal('signalUnknownCredential',{rpId:result.rpId,credentialId});
}
this.setAccount(result);
this.say(messages.accountDeleted);
break;
}
}
}catch(error){
if(error instanceof ApiError&&error.code==='unauthenticated'){
this.setAccount(null);
}
this.say(this.messageFor(error),true);
}finally{
this.setBusy(false);
}
}
async login()
{
const options=await this.request('POST','login/options',{});
this.say(this.texts.messages?.waiting);
const credential=await navigator.credentials.get({publicKey:decodeRequestOptions(options)});
try{
this.setAccount(await this.request('POST','login',{credential:encodeCredential(credential)}));
}catch(error){
if(error instanceof ApiError&&error.code==='unknown-credential'){
signal('signalUnknownCredential',{rpId:options.rpId,credentialId:credential.id});
}
throw error;
}
this.signalAccount();
}
async register(displayName)
{
const options=await this.request('POST','register/options',{displayName});
this.say(this.texts.messages?.waiting);
const credential=await navigator.credentials.create({publicKey:decodeCreationOptions(options)});
this.setAccount(await this.request('POST','register',{credential:encodeCredential(credential)}));
}
async addPasskey()
{
const options=await this.request('POST','passkeys/options',{});
this.say(this.texts.messages?.waiting);
const credential=await navigator.credentials.create({publicKey:decodeCreationOptions(options)});
this.setAccount(await this.request('POST','passkeys',{credential:encodeCredential(credential)}));
this.signalAccount();
}
async continueSso(onlyWhenRequested)
{
if(!this.sso||this.sso.invalid){
if(!onlyWhenRequested){
this.say(this.texts.errors?.ssoInvalid,true);
}
return;
}
this.say(format(this.texts.messages?.ssoRedirecting,this.sso.target));
const result=await this.request('POST','sso/token',{returnUrl:this.sso.returnUrl,state:this.sso.state});
location.assign(result.redirect);
}
cancelSso()
{
if(!this.sso||this.sso.invalid){
return;
}
const target=new URL(this.sso.returnUrl);
target.searchParams.set(SSO.ERROR_PARAMETER,SSO.CANCELLED);
location.assign(target.href);
}
signalAccount()
{
if(!this.account?.user){
return;
}
const{rpId,user,passkeys}=this.account;
signal('signalAllAcceptedCredentials',{rpId,userId:user.id,allAcceptedCredentialIds:passkeys.map((passkey)=>passkey.id)});
signal('signalCurrentUserDetails',{rpId,userId:user.id,name:user.displayName,displayName:user.displayName});
}
}
for(const root of document.querySelectorAll(`[${ATTRIBUTES.ROOT}]`)){
new PasskeyLogin(root).start();
}
