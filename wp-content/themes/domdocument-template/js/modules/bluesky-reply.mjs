const ROOT_ATTRIBUTE='data-ddt-bluesky-reply';
const PART_ATTRIBUTE='data-ddt-bluesky-reply-part';
const SERVICE_ATTRIBUTE='data-ddt-bluesky-reply-service';
const TO_ATTRIBUTE='data-ddt-bluesky-reply-to';
const MODES=Object.freeze({FORM:'form',LOGIN:'login'});
const FIELDS=Object.freeze({TEXT:'text',ACCOUNT:'account'});
const POST_COLLECTION='app.bsky.feed.post';
const TIMEOUT=20000;
const EXPIRY_MARGIN=60000;
const REQUEST_MAX_AGE=3600000;
const TAG_MAX_LENGTH=64;
const DATABASE='ddt-bluesky-reply';
const DATABASE_STORE='values';
const KEYS=Object.freeze({SESSION:'session',DRAFT:'draft',REQUEST:'request:'});
const CODE_EXPIRED='expired';
class ReplyError extends Error
{
constructor(message,code='',status=0)
{
super(message);
this.code=code;
this.status=status;
}
}
let settings={};
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?[sd]/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const listOf=(value)=>Array.isArray(value)?value:[];
const isHttps=(value)=>typeof value==='string'&&URL.canParse(value)&&new URL(value).protocol==='https:';
const bytesOf=(value)=>new TextEncoder().encode(value);
const base64url=(data)=>btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
const randomString=()=>base64url(crypto.getRandomValues(new Uint8Array(32)));
const digest=async(value)=>base64url(await crypto.subtle.digest('SHA-256',bytesOf(value)));
const segmenter=new Intl.Segmenter('und',{granularity:'grapheme'});
const lengthOf=(value)=>[...segmenter.segment(value)].length;
class Store
{
static async #run(mode,action)
{
const database=await new Promise((resolve,reject)=>{
const opening=indexedDB.open(DATABASE,1);
opening.onupgradeneeded=()=>opening.result.createObjectStore(DATABASE_STORE);
opening.onsuccess=()=>resolve(opening.result);
opening.onerror=()=>reject(opening.error);
});
try{
return await new Promise((resolve,reject)=>{
const transaction=database.transaction(DATABASE_STORE,mode);
const result=action(transaction.objectStore(DATABASE_STORE));
transaction.oncomplete=()=>resolve(result.result);
transaction.onabort=()=>reject(transaction.error);
transaction.onerror=()=>reject(transaction.error);
});
}finally{
database.close();
}
}
static get(key)
{
return Store.#run('readonly',(store)=>store.get(key)).catch(()=>undefined);
}
static async set(key,value)
{
try{
await Store.#run('readwrite',(store)=>store.put(value,key));
}catch{
throw new ReplyError(text('storage'));
}
}
static delete(key)
{
return Store.#run('readwrite',(store)=>store.delete(key)).catch(()=>undefined);
}
static take(key)
{
return Store.#run('readwrite',(store)=>{
const result=store.get(key);
store.delete(key);
return result;
}).catch(()=>undefined);
}
static async cleanUp()
{
const keys=await Store.#run('readonly',(store)=>store.getAllKeys(IDBKeyRange.bound(KEYS.REQUEST,`${KEYS.REQUEST}￿`))).catch(()=>[]);
for(const key of keys){
if(!((await Store.get(key))?.createdAt>Date.now()-REQUEST_MAX_AGE)){
await Store.delete(key);
}
}
}
}
const request=async function(url,options={})
{
const{host}=new URL(url);
try{
const response=await fetch(url,{
...options,
headers:{Accept:'application/json',...options.headers},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
redirect:'error',
signal:AbortSignal.timeout(TIMEOUT),
});
return{ok:response.ok,status:response.status,data:await response.json().catch(()=>null),nonce:response.headers.get('DPoP-Nonce')};
}catch(error){
throw new ReplyError(text(error?.name==='TimeoutError'?'timeout':'network',host));
}
};
const getJson=async function(url)
{
const{ok,status,data}=await request(String(url));
if(!ok||!data||typeof data!=='object'){
throw new ReplyError(text('httpStatus',new URL(url).host,status),String(data?.error??''),status);
}
return data;
};
class Signer
{
#nonces=new Map();
constructor(keys)
{
this.keys=keys;
}
static async create()
{
const{privateKey,publicKey}=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
return new Signer({privateKey,publicKey});
}
async #proof(method,url,token)
{
const{kty,crv,x,y}=await crypto.subtle.exportKey('jwk',this.keys.publicKey);
const nonce=this.#nonces.get(url.origin);
const content=[
{typ:'dpop+jwt',alg:'ES256',jwk:{kty,crv,x,y}},
{
jti:randomString(),
htm:method,
htu:url.origin+url.pathname,
iat:Math.floor(Date.now()/1000),
...(nonce?{nonce}:{}),
...(token?{ath:await digest(token)}:{}),
},
].map((part)=>base64url(bytesOf(JSON.stringify(part)))).join('.');
return`${content}.${base64url(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},this.keys.privateKey,bytesOf(content)))}`;
}
async post(address,body,token='')
{
const url=new URL(address);
const isForm=body instanceof URLSearchParams;
for(let attempt=0;;attempt++){
const response=await request(url.href,{
method:'POST',
headers:{
...(isForm?{}:{'Content-Type':'application/json'}),
...(token?{Authorization:`DPoP ${token}`}:{}),
DPoP:await this.#proof('POST',url,token),
},
body:isForm?body:JSON.stringify(body),
});
if(response.nonce){
this.#nonces.set(url.origin,response.nonce);
}
if(attempt>0||response.data?.error!=='use_dpop_nonce'){
return response;
}
}
}
}
const HANDLE=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DID=/^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9](?:[a-z0-9.-]{0,250}[a-z0-9])?)$/;
const resolveHandle=async function(handle)
{
let failure=null;
for(const base of listOf(settings.apiUrls)){
try{
const{did}=await getJson(`${base}com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`);
if(DID.test(did)){
return did;
}
}catch(error){
failure=error.status===400?failure:error;
}
}
if(failure){
throw failure;
}
return null;
};
const accountOf=async function(input)
{
const value=input.trim();
const name=(value.match(/^https?:\/\/[^/]+\/profile\/([^/?#]+)/i)?.[1]??value).replace(/^at:\/\//i,'').replace(/^@/,'');
if(DID.test(name)){
return name;
}
const handle=name.toLowerCase();
if(!HANDLE.test(handle)){
throw new ReplyError(text('accountInvalid'));
}
const did=await resolveHandle(handle);
if(!did){
throw new ReplyError(text('accountNotFound',handle));
}
return did;
};
const identityOf=async function(did)
{
const web='did:web:';
const data=await getJson(did.startsWith(web)?`https://${did.slice(web.length)}/.well-known/did.json`:settings.plcUrl+did);
const server=listOf(data.service).find((item)=>item?.type==='AtprotoPersonalDataServer')?.serviceEndpoint;
if(data.id!==did||!isHttps(server)){
throw new ReplyError(text('noServer'));
}
const alias=String(listOf(data.alsoKnownAs).find((item)=>String(item).startsWith('at://'))??'');
return{pds:new URL(server).origin,handle:alias.slice('at://'.length)};
};
const issuerOf=async function(pds)
{
const issuer=listOf((await getJson(`${pds}/.well-known/oauth-protected-resource`)).authorization_servers)[0];
if(!isHttps(issuer)){
throw new ReplyError(text('unsupported',new URL(pds).host));
}
return issuer;
};
const authorizationServer=async function(issuer)
{
const data=await getJson(new URL('/.well-known/oauth-authorization-server',issuer));
const server={
issuer,
par:data.pushed_authorization_request_endpoint,
authorize:data.authorization_endpoint,
token:data.token_endpoint,
revoke:isHttps(data.revocation_endpoint)?data.revocation_endpoint:'',
};
if(data.issuer!==issuer||![server.par,server.authorize,server.token].every(isHttps)||!listOf(data.scopes_supported).includes('atproto')){
throw new ReplyError(text('unsupported',new URL(issuer).host));
}
return server;
};
const getRecord=async function(uri)
{
const[repo,collection,rkey]=uri.slice('at://'.length).split('/');
const{pds}=await identityOf(repo);
try{
return await getJson(`${pds}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({repo,collection,rkey})}`);
}catch(error){
throw error.code==='RecordNotFound'?new ReplyError(text('postGone')):error;
}
};
const startLogin=async function(login,draft,returnTo,report)
{
let{issuer}=login;
let hint='';
if(!issuer){
hint=await accountOf(login.account);
const{pds}=await identityOf(hint);
report(text('connecting',new URL(pds).host));
issuer=await issuerOf(pds);
}
const server=await authorizationServer(issuer);
const{host}=new URL(issuer);
report(text('opening',host));
const signer=await Signer.create();
const state=randomString();
const verifier=randomString();
const{ok,status,data}=await signer.post(server.par,new URLSearchParams({
client_id:settings.clientId,
redirect_uri:settings.redirectUri,
response_type:'code',
response_mode:'fragment',
scope:settings.scope,
state,
code_challenge:await digest(verifier),
code_challenge_method:'S256',
...(hint?{login_hint:hint}:{}),
}));
if(!ok||typeof data?.request_uri!=='string'){
throw new ReplyError(text('httpStatus',host,data?.error_description??data?.error??status));
}
await Store.cleanUp();
await Store.set(KEYS.REQUEST+state,{createdAt:Date.now(),server,verifier,keys:signer.keys,returnTo,draft});
const url=new URL(server.authorize);
url.searchParams.set('client_id',settings.clientId);
url.searchParams.set('request_uri',data.request_uri);
location.assign(url);
};
const createSession=async function(answer,{server,verifier,keys})
{
if(answer.get('iss')!==server.issuer){
throw new ReplyError(text('wrongServer'));
}
if(answer.has('error')){
throw new ReplyError(answer.get('error')==='access_denied'?text('denied'):text('loginFailed',answer.get('error_description')??answer.get('error')));
}
const{ok,status,data}=await new Signer(keys).post(server.token,new URLSearchParams({
grant_type:'authorization_code',
code:answer.get('code')??'',
redirect_uri:settings.redirectUri,
client_id:settings.clientId,
code_verifier:verifier,
}));
if(!ok||typeof data?.access_token!=='string'||String(data.token_type).toLowerCase()!=='dpop'||!DID.test(data.sub)||!String(data.scope).split(' ').includes('atproto')){
throw new ReplyError(text('loginFailed',data?.error_description??data?.error??status));
}
const{pds,handle}=await identityOf(data.sub);
if(await issuerOf(pds)!==server.issuer){
throw new ReplyError(text('wrongServer'));
}
await Store.set(KEYS.SESSION,{
did:data.sub,
handle:handle||data.sub,
pds,
issuer:server.issuer,
revoke:server.revoke,
token:data.access_token,
keys,
expiresAt:Date.now()+(Number(data.expires_in)||300)*1000,
});
};
const finishLogin=async function(root)
{
const part=(name)=>root.querySelector(`[${PART_ATTRIBUTE}="${name}"]`);
const status=part('status');
const answer=new URLSearchParams(location.hash.slice(1));
status.hidden=false;
history.replaceState(null,'',location.pathname);
try{
const login=answer.has('state')?await Store.take(KEYS.REQUEST+answer.get('state')):undefined;
if(!login){
throw new ReplyError(text('noRequest'));
}
const returnTo=new URL(login.returnTo,location.origin);
part('back-link').href=returnTo.href;
part('back').hidden=false;
await Store.set(KEYS.DRAFT,{...login.draft,path:returnTo.pathname});
await createSession(answer,login);
location.replace(returnTo);
}catch(error){
status.textContent=error instanceof ReplyError?error.message:text('loginFailed',error?.message??error);
}
};
const facetsOf=async function(content)
{
const facets=[];
const add=(start,part,feature)=>{
const byteStart=bytesOf(content.slice(0,start)).length;
facets.push({index:{byteStart,byteEnd:byteStart+bytesOf(part).length},features:[feature]});
};
for(const match of content.matchAll(/https?:\/\/[^\s<>"]+/gu)){
let url=match[0].replace(/[.,;:!?…“”'*]+$/u,'');
while(url.endsWith(')')&&url.split(')').length>url.split('(').length){
url=url.slice(0,-1).replace(/[.,;:!?…“”'*]+$/u,'');
}
if(URL.canParse(url)){
add(match.index,url,{$type:'app.bsky.richtext.facet#link',uri:url});
}
}
for(const match of content.matchAll(/(?<=^|\s)#([^\s#]+)/gu)){
const tag=match[1].replace(/[^\p{L}\p{N}\p{M}_]+$/u,'');
if(/[^\p{N}]/u.test(tag)&&lengthOf(tag)<=TAG_MAX_LENGTH){
add(match.index,`#${tag}`,{$type:'app.bsky.richtext.facet#tag',tag});
}
}
for(const match of content.matchAll(/(?<=^|[\s(])@((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?)/giu)){
const did=await resolveHandle(match[1].toLowerCase()).catch(()=>null);
if(did){
add(match.index,match[0],{$type:'app.bsky.richtext.facet#mention',did});
}
}
return facets.sort((a,b)=>a.index.byteStart-b.index.byteStart);
};
const sendReply=async function(session,to,content)
{
const{host}=new URL(session.pds);
const{uri,cid,value}=await getRecord(to);
const parent={uri,cid};
const facets=await facetsOf(content);
const language=document.documentElement.lang;
const record={
$type:POST_COLLECTION,
text:content,
...(facets.length?{facets}:{}),
reply:{root:value?.reply?.root??parent,parent},
...(language?{langs:[language]}:{}),
createdAt:new Date().toISOString(),
};
let response;
try{
response=await new Signer(session.keys).post(`${session.pds}/xrpc/com.atproto.repo.createRecord`,{repo:session.did,collection:POST_COLLECTION,record},session.token);
}catch{
throw new ReplyError(text('unknown',host));
}
const{ok,status,data}=response;
if(status===401){
throw new ReplyError(text('expired'),CODE_EXPIRED,status);
}
if(!ok||typeof data?.uri!=='string'){
throw new ReplyError(text('refused',host,data?.message??data?.error??status),String(data?.error??''),status);
}
return data.uri;
};
class ReplyForm
{
constructor(root)
{
this.root=root;
this.form=root.querySelector('form');
this.textarea=this.form.elements.namedItem(FIELDS.TEXT);
this.account=this.form.elements.namedItem(FIELDS.ACCOUNT);
this.target={to:settings.post,name:''};
this.session=null;
}
part(name)
{
return this.root.querySelector(`[${PART_ATTRIBUTE}="${name}"]`);
}
report(message)
{
this.part('status').textContent=message;
}
setBusy(busy)
{
this.form.setAttribute('aria-busy',String(busy));
for(const control of this.form.elements){
control.disabled=busy;
}
}
showCount()
{
this.part('count').textContent=text('count',lengthOf(this.textarea.value.trim()),settings.maxLength);
}
setTarget(to,name='')
{
this.target={to,name};
this.part('name').textContent=name;
this.part('target').hidden=to===settings.post;
}
async showSession()
{
const session=await Store.get(KEYS.SESSION);
this.session=session?.expiresAt>Date.now()+EXPIRY_MARGIN?session:null;
if(session&&!this.session){
await Store.delete(KEYS.SESSION);
}
this.part('login').hidden=this.session!==null;
this.part('user').hidden=this.session===null;
this.part('handle').textContent=this.session?`@${this.session.handle}`:'';
}
reveal(focused)
{
this.root.open=true;
this.form.scrollIntoView({block:'center'});
focused.focus({preventScroll:true});
}
async restoreDraft()
{
const draft=await Store.get(KEYS.DRAFT);
if(draft?.path!==location.pathname){
return;
}
await Store.delete(KEYS.DRAFT);
this.textarea.value=draft.text;
this.setTarget(draft.to,draft.name);
if(this.session){
this.report(text('ready'));
}
this.form.hidden=false;
this.reveal(draft.text&&this.session?this.part('send'):this.textarea);
}
async run(action)
{
if(this.form.getAttribute('aria-busy')==='true'){
return;
}
this.setBusy(true);
try{
await action();
}catch(error){
this.report(error instanceof ReplyError?error.message:String(error?.message??error));
if(error?.code===CODE_EXPIRED){
await Store.delete(KEYS.SESSION);
await this.showSession();
}
}finally{
this.setBusy(false);
}
}
login(login)
{
return this.run(async()=>{
this.report(login.issuer?text('connecting',new URL(login.issuer).host):'');
await startLogin(login,{text:this.textarea.value,...this.target},`${location.pathname}${location.search}#${this.root.id}`,(message)=>this.report(message));
});
}
logout()
{
return this.run(async()=>{
const{session}=this;
await Store.delete(KEYS.SESSION);
await this.showSession();
this.report(text('loggedOut'));
if(session?.revoke){
await new Signer(session.keys).post(session.revoke,new URLSearchParams({client_id:settings.clientId,token:session.token})).catch(()=>null);
}
});
}
send()
{
return this.run(async()=>{
const content=this.textarea.value.trim();
const length=lengthOf(content);
await this.showSession();
if(!this.session){
throw new ReplyError(text('expired'));
}
if(length===0||length>settings.maxLength){
throw new ReplyError(length===0?text('empty'):text('tooLong',length,settings.maxLength));
}
this.report(text('sending'));
const uri=await sendReply(this.session,this.target.to,content);
const client=listOf(settings.services).find(({issuer})=>issuer===this.session.issuer)?.client??settings.client;
const link=document.createElement('a');
link.href=`${client}profile/${this.session.did}/post/${uri.split('/').at(-1)}`;
link.rel='external';
link.textContent=text('sentLink');
this.part('status').replaceChildren(text('sent'),' ',link);
this.textarea.value='';
this.setTarget(settings.post);
this.showCount();
});
}
async start()
{
for(const button of this.form.querySelectorAll(`[${SERVICE_ATTRIBUTE}]`)){
button.addEventListener('click',()=>this.login({issuer:button.getAttribute(SERVICE_ATTRIBUTE)}));
}
this.part('login-account').addEventListener('click',()=>this.login({account:this.account.value}));
this.part('logout').addEventListener('click',()=>this.logout());
this.part('cancel').addEventListener('click',()=>{
this.setTarget(settings.post);
this.textarea.focus();
});
this.textarea.addEventListener('input',()=>this.showCount());
this.form.addEventListener('submit',(event)=>{
event.preventDefault();
this.send();
});
this.account.addEventListener('keydown',(event)=>{
if(event.key==='Enter'){
event.preventDefault();
this.login({account:this.account.value});
}
});
for(const button of document.querySelectorAll(`[${TO_ATTRIBUTE}]`)){
button.hidden=false;
button.addEventListener('click',()=>{
this.setTarget(button.getAttribute(TO_ATTRIBUTE),button.closest('article')?.querySelector('.p-nickname')?.textContent??'');
this.report('');
this.reveal(this.textarea);
});
}
window.addEventListener('pageshow',({persisted})=>{
if(persisted){
this.setBusy(false);
this.report('');
this.showSession();
}
});
await this.showSession();
await this.restoreDraft();
this.showCount();
this.form.hidden=false;
}
}
const root=document.querySelector(`[${ROOT_ATTRIBUTE}]`);
settings=JSON.parse(root.querySelector('script[type="application/json"]').textContent);
if(root.getAttribute(ROOT_ATTRIBUTE)===MODES.LOGIN){
finishLogin(root);
}else if(location.origin===new URL(settings.redirectUri).origin){
new ReplyForm(root).start();
}
