const ATTRIBUTES=Object.freeze({
ROOT:'data-ddt-indieauth',
PART:'data-ddt-indieauth-part',
FIELD:'data-ddt-indieauth-field',
ACTION:'data-ddt-indieauth-action',
SCOPE:'data-ddt-indieauth-scope',
TEXTS:'data-ddt-indieauth-texts',
MASTODON:'data-ddt-indieauth-mastodon',
FLOW:'data-ddt-indieauth-flow',
PASSKEY_ROOT:'data-passkey-login',
PASSKEY_STATE:'data-passkey-state',
});
const PARTS=Object.freeze({
LOADING:'loading',
ERROR:'error',
LOGIN:'login',
NOT_AUTHOR:'not-author',
REQUEST:'request',
REDIRECT:'redirect',
UNSUPPORTED:'unsupported',
DONE:'done',
});
const FIELDS=Object.freeze({
ERROR:'error',
CLIENT_NAME:'client-name',
CLIENT_HOST:'client-host',
REDIRECT_HOST:'redirect-host',
ME:'me',
USER:'user',
UNSUPPORTED:'unsupported',
});
const ACTIONS=Object.freeze({
CHECK:'check',
APPROVE:'approve',
DENY:'deny',
});
const FLOWS=Object.freeze({
MICROPUB:'micropub',
MASTODON:'mastodon',
});
const FLOW_PARAMETER='ddt_flow';
const PASSKEY_STATE_USER='user';
const TIMEOUT=15000;
class IndieAuthConsent{
constructor(root)
{
this.root=root;
this.query=location.search;
this.flow=new URLSearchParams(this.query).get(FLOW_PARAMETER)===FLOWS.MASTODON&&root.getAttribute(ATTRIBUTES.MASTODON)?FLOWS.MASTODON:FLOWS.MICROPUB;
this.endpoint=(this.flow===FLOWS.MASTODON?root.getAttribute(ATTRIBUTES.MASTODON):root.getAttribute(ATTRIBUTES.ROOT))||'/api/indieauth/consent';
this.texts={};
this.busy=false;
this.signedIn=null;
try{
this.texts=JSON.parse(root.querySelector(`script[${ATTRIBUTES.TEXTS}]`)?.textContent??'{}');
}catch{
this.texts={};
}
}
part(name)
{
return this.root.querySelector(`[${ATTRIBUTES.PART}="${name}"]`);
}
show(name)
{
for(const element of this.root.querySelectorAll(`:scope > [${ATTRIBUTES.PART}]`)){
element.hidden=element.getAttribute(ATTRIBUTES.PART)!==name;
}
}
fill(name,text)
{
for(const element of this.root.querySelectorAll(`[${ATTRIBUTES.FIELD}="${name}"]`)){
element.textContent=text;
}
}
error(message)
{
this.fill(FIELDS.ERROR,message);
this.show(PARTS.ERROR);
}
async request(action,extra={})
{
let response;
try{
response=await fetch(this.endpoint,{
method:'POST',
headers:{'Content-Type':'application/json',Accept:'application/json'},
body:JSON.stringify({action,query:this.query,...extra}),
credentials:'same-origin',
cache:'no-store',
signal:AbortSignal.timeout(TIMEOUT),
});
}catch{
throw new Error(this.texts.network??'Network error');
}
const data=await response.json().catch(()=>null);
if(!response.ok||!data){
throw new Error(typeof data?.error_description==='string'&&data.error_description?data.error_description:(this.texts.failed??'Error'));
}
return data;
}
async check()
{
if(this.busy){
return;
}
if(!new URLSearchParams(this.query).has('client_id')){
this.error(this.texts.noRequest??'');
return;
}
this.busy=true;
this.show(PARTS.LOADING);
try{
const data=await this.request(ACTIONS.CHECK);
if(!data.user){
this.show(PARTS.LOGIN);
}else if(!data.author){
this.fill(FIELDS.USER,String(data.user.displayName??''));
this.show(PARTS.NOT_AUTHOR);
}else{
this.showRequest(data);
}
}catch(error){
this.error(error.message);
}finally{
this.busy=false;
}
}
showRequest(data)
{
const request=data.request??{};
this.fill(FIELDS.CLIENT_NAME,String(data.client?.name||request.clientHost||''));
this.fill(FIELDS.CLIENT_HOST,String(request.clientHost??''));
this.fill(FIELDS.ME,String(data.me??''));
this.fill(FIELDS.REDIRECT_HOST,String(request.redirectHost??''));
const redirect=this.part(PARTS.REDIRECT);
if(redirect){
redirect.hidden=!(data.verified&&request.redirectHost!==request.clientHost);
}
const grantable=Array.isArray(request.scopes?.grantable)?request.scopes.grantable:[];
for(const item of this.root.querySelectorAll(`[${ATTRIBUTES.SCOPE}]`)){
item.hidden=!grantable.includes(item.getAttribute(ATTRIBUTES.SCOPE));
const checkbox=item.querySelector('input[type="checkbox"]');
if(checkbox){
checkbox.checked=!item.hidden;
checkbox.disabled=item.hidden||this.flow===FLOWS.MASTODON;
}
}
const unsupported=Array.isArray(request.scopes?.unsupported)?request.scopes.unsupported:[];
this.fill(FIELDS.UNSUPPORTED,unsupported.join(', '));
const unsupportedPart=this.part(PARTS.UNSUPPORTED);
if(unsupportedPart){
unsupportedPart.hidden=unsupported.length===0;
}
this.show(PARTS.REQUEST);
this.part(PARTS.REQUEST)?.querySelector(`[${ATTRIBUTES.ACTION}="${ACTIONS.APPROVE}"]`)?.focus({preventScroll:true});
}
async decide(action)
{
if(this.busy){
return;
}
this.busy=true;
const scopes=[...this.root.querySelectorAll(`[${ATTRIBUTES.SCOPE}]:not([hidden]) input[type="checkbox"]:checked`)].map((checkbox)=>checkbox.value);
for(const button of this.root.querySelectorAll(`[${ATTRIBUTES.ACTION}]`)){
button.disabled=true;
}
try{
const data=await this.request(action,action===ACTIONS.APPROVE?{scopes}:{});
if(typeof data.redirect!=='string'){
throw new Error(this.texts.failed??'Error');
}
this.show(PARTS.DONE);
location.assign(data.redirect);
}catch(error){
this.error(error.message);
}finally{
this.busy=false;
for(const button of this.root.querySelectorAll(`[${ATTRIBUTES.ACTION}]`)){
button.disabled=false;
}
}
}
widgetSignedIn()
{
const visible=[...document.querySelectorAll(`[${ATTRIBUTES.PASSKEY_ROOT}] [${ATTRIBUTES.PASSKEY_STATE}]`)].filter((element)=>!element.hidden);
return visible.length===0?null:visible.some((element)=>element.getAttribute(ATTRIBUTES.PASSKEY_STATE)===PASSKEY_STATE_USER);
}
init()
{
this.root.hidden=false;
for(const element of document.querySelectorAll(`[${ATTRIBUTES.FLOW}]`)){
element.hidden=element.getAttribute(ATTRIBUTES.FLOW)!==this.flow;
}
this.part(PARTS.REQUEST)?.addEventListener('submit',(event)=>{
event.preventDefault();
this.decide(ACTIONS.APPROVE);
});
this.root.querySelector(`[${ATTRIBUTES.ACTION}="${ACTIONS.DENY}"]`)?.addEventListener('click',()=>this.decide(ACTIONS.DENY));
this.signedIn=this.widgetSignedIn();
for(const widget of document.querySelectorAll(`[${ATTRIBUTES.PASSKEY_ROOT}]`)){
new MutationObserver(()=>{
const signedIn=this.widgetSignedIn();
if(signedIn!==null&&signedIn!==this.signedIn){
const first=this.signedIn===null;
this.signedIn=signedIn;
if(!first){
this.check();
}else if(signedIn&&!this.part(PARTS.LOGIN)?.hidden){
this.check();
}
}
}).observe(widget,{attributes:true,attributeFilter:['hidden'],subtree:true});
}
this.check();
}
}
for(const root of document.querySelectorAll(`[${ATTRIBUTES.ROOT}]`)){
new IndieAuthConsent(root).init();
}
