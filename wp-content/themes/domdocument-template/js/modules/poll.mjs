const ROOT_ATTRIBUTE='data-ddt-poll';
const CONFIG_ATTRIBUTE='data-ddt-poll-config';
const ACTION_ATTRIBUTE='data-ddt-poll-action';
const ANSWER_ATTRIBUTE='data-ddt-poll-answer';
const ACTION_RESULTS='results';
const ACTION_BACK='back';
const FIELD_ANSWER='answer';
const RESPONSE_VERSION=1;
const CLASSES=Object.freeze({
form:'ddt-poll-form',
results:'ddt-poll-results',
result:'ddt-poll-result',
resultBar:'ddt-poll-result-bar',
resultCount:'ddt-poll-result-count',
summary:'ddt-poll-summary',
status:'ddt-poll-status',
note:'ddt-poll-note',
chosen:'is-chosen',
error:'is-error',
closed:'is-closed',
});
const SHARE_PROPERTY='--ddt-poll-share';
const VISIBILITY_MARGIN='300px 0px';
const RESULTS_TTL=30000;
const TOKEN_MARGIN=30;
const configOf=function(root)
{
try{
const element=root.querySelector('script['+CONFIG_ATTRIBUTE+']');
const data=JSON.parse(element?.textContent??'null');
return data&&data.version===RESPONSE_VERSION&&typeof data.poll==='string'&&typeof data.api==='string'&&data.api!==''&&typeof data.definition==='string'&&data.texts?data:null;
}catch{
return null;
}
};
const plural=function(forms,count,locale)
{
const form=count===1?forms[0]:(count>=2&&count<=4?forms[1]:forms[2]);
return String(form??'%s').replace('%s',new Intl.NumberFormat(locale).format(count));
};
const format=function(template,...values)
{
let index=0;
return String(template).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const readStored=function(key)
{
try{
const data=JSON.parse(window.localStorage.getItem(key)??'null');
return data&&Array.isArray(data.answers)?data:null;
}catch{
return null;
}
};
const writeStored=function(key,value)
{
try{
if(value===null){
window.localStorage.removeItem(key);
}else{
window.localStorage.setItem(key,JSON.stringify(value));
}
}catch{
}
};
const sha256=async function(text)
{
const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
return[...new Uint8Array(digest)].map((byte)=>byte.toString(16).padStart(2,'0')).join('');
};
const fingerprint=async function()
{
const parts=[
navigator.languages?.join(',')??navigator.language??'',
navigator.platform??'',
navigator.userAgentData?.platform??'',
navigator.userAgentData?.mobile??'',
String(navigator.hardwareConcurrency??''),
String(navigator.deviceMemory??''),
String(navigator.maxTouchPoints??''),
[screen.width,screen.height,screen.colorDepth,window.devicePixelRatio].join('x'),
Intl.DateTimeFormat().resolvedOptions().timeZone??'',
String(new Date(2026,0,1).getTimezoneOffset())+'/'+String(new Date(2026,6,1).getTimezoneOffset()),
];
try{
const canvas=document.createElement('canvas');
canvas.width=240;
canvas.height=60;
const context=canvas.getContext('2d');
if(context){
context.textBaseline='top';
context.font='16px "Times New Roman", serif';
context.fillStyle='#f60';
context.fillRect(100,1,62,20);
context.fillStyle='#069';
context.fillText('Anketa ř ů 🗳️ 0.1',2,15);
context.fillStyle='rgba(102, 204, 0, 0.7)';
context.beginPath();
context.arc(50,30,20,0,Math.PI*2);
context.fill();
parts.push(canvas.toDataURL());
}
}catch{
parts.push('no-canvas');
}
try{
const gl=document.createElement('canvas').getContext('webgl');
const info=gl?.getExtension('WEBGL_debug_renderer_info');
parts.push(gl?String(gl.getParameter(info?info.UNMASKED_VENDOR_WEBGL:gl.VENDOR))+'|'+String(gl.getParameter(info?info.UNMASKED_RENDERER_WEBGL:gl.RENDERER)):'no-webgl');
}catch{
parts.push('no-webgl');
}
return sha256(parts.join('\n'));
};
class Poll{
#config;
#roots=[];
#storageKey;
#results=null;
#resultsAt=0;
#statusPromise=null;
#busy=false;
#voterToken=null;
#statusRequested=false;
constructor(config)
{
this.#config=config;
this.#storageKey=String(config.storageKeyPrefix??'ddt-poll:')+config.poll;
}
add(root)
{
this.#roots.push(root);
const form=root.querySelector('form.'+CLASSES.form);
form?.addEventListener('submit',(event)=>
{
event.preventDefault();
this.#vote(root,form);
});
form?.addEventListener('change',()=>this.#limitChoices(form));
root.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest('['+ACTION_ATTRIBUTE+']'):null;
if(!button||!root.contains(button)){
return;
}
if(button.getAttribute(ACTION_ATTRIBUTE)===ACTION_RESULTS){
this.#showResults(root);
}else if(button.getAttribute(ACTION_ATTRIBUTE)===ACTION_BACK){
this.#showForm([root]);
this.#message(root,'');
}
});
const stored=readStored(this.#storageKey);
if(this.#config.closed||stored){
this.#showResultsView([root]);
}else{
this.#prepareForm(root);
}
if(this.#results){
this.#render([root]);
}
}
needsStatus()
{
return this.#config.closed||readStored(this.#storageKey)!==null||this.#config.verification!=='fingerprint';
}
visible()
{
if(this.#statusRequested){
return;
}
this.#statusRequested=true;
this.#status().catch(()=>null);
}
#prepareForm(root)
{
const fieldset=root.querySelector('form.'+CLASSES.form+' fieldset');
if(!fieldset){
return;
}
if(this.#config.verification==='login'&&this.#config.loggedIn===false){
this.#loginNote(root);
return;
}
fieldset.disabled=false;
}
#loginNote(root)
{
const form=root.querySelector('form.'+CLASSES.form);
if(!form||form.querySelector('[data-ddt-poll-login]')){
return;
}
const paragraph=document.createElement('p');
paragraph.className=CLASSES.note;
paragraph.setAttribute('data-ddt-poll-login','');
paragraph.append(this.#text('loginNeeded'));
if(typeof this.#config.loginUrl==='string'&&this.#config.loginUrl!==''){
const link=document.createElement('a');
link.href=this.#config.loginUrl;
link.textContent=this.#text('login');
paragraph.append(' ',link);
}
form.append(paragraph);
}
#limitChoices(form)
{
const max=Number(this.#config.max)||0;
if(!this.#config.multiple||max<=0){
return;
}
const boxes=[...form.querySelectorAll('input[name="'+FIELD_ANSWER+'"]')];
const checked=boxes.filter((box)=>box.checked).length;
for(const box of boxes){
box.disabled=!box.checked&&checked>=max;
}
}
#showForm(roots)
{
for(const root of roots){
const form=root.querySelector('form.'+CLASSES.form);
const results=root.querySelector('.'+CLASSES.results);
if(form){
form.hidden=false;
this.#prepareForm(root);
}
if(results){
results.hidden=true;
}
}
}
#showResultsView(roots)
{
for(const root of roots){
const form=root.querySelector('form.'+CLASSES.form);
const results=root.querySelector('.'+CLASSES.results);
if(form&&results){
form.hidden=true;
results.hidden=false;
}
}
}
#text(key)
{
const value=this.#config.texts?.[key];
return typeof value==='string'?value:'';
}
#errorText(code)
{
const errors=this.#config.texts?.errors??{};
return String(errors[code]??errors.default??code);
}
async #wordpressVoter()
{
const source=this.#config.voterToken;
if(!source||typeof source.url!=='string'){
return'';
}
if(this.#voterToken&&this.#voterToken.expires-TOKEN_MARGIN>Date.now()/1000){
return this.#voterToken.token;
}
const body=new URLSearchParams();
body.set('action',String(source.action));
body.set(String(source.nonceName),String(source.nonce));
body.set(String(source.fieldPoll),String(source.pollId));
const response=await fetch(source.url,{method:'POST',body,credentials:'same-origin'});
const data=await response.json().catch(()=>null);
if(!response.ok||!data?.success||typeof data.data?.token!=='string'){
throw Object.assign(new Error('voter token'),{code:'invalid-token'});
}
this.#voterToken={token:data.data.token,expires:Number(data.data.expires)||0};
return this.#voterToken.token;
}
async #request(action,extra={})
{
const config=this.#config;
const body={action,definition:config.definition,...extra};
if(config.verification==='login'&&config.site==='wordpress'&&config.loggedIn){
body.voter=await this.#wordpressVoter();
}
let response;
try{
response=await fetch(config.api,{
method:'POST',
headers:{'Content-Type':'application/json'},
body:JSON.stringify(body),
credentials:config.site==='wordpress'?'omit':'include',
cache:'no-store',
});
}catch{
throw Object.assign(new Error('network'),{code:'network'});
}
const data=await response.json().catch(()=>null);
if(response.status===429){
throw Object.assign(new Error('rate-limited'),{code:'rate-limited'});
}
if(!response.ok||!data||data.version!==RESPONSE_VERSION){
const results=data?.results?.version===RESPONSE_VERSION?data.results:null;
throw Object.assign(new Error(String(data?.message??response.status)),{code:String(data?.error??'default'),results});
}
return data;
}
#status()
{
this.#statusPromise??=this.#request('status').then((data)=>
{
this.#apply(data);
return data;
}).catch((error)=>
{
if(error.results){
this.#apply(error.results);
}
for(const root of this.#roots){
if(!root.querySelector('.'+CLASSES.results)?.hidden){
this.#message(root,this.#errorText(error.code),true);
}
}
throw error;
}).finally(()=>
{
this.#statusPromise=null;
});
return this.#statusPromise;
}
#apply(data)
{
this.#results=data;
this.#resultsAt=Date.now();
if(data.voted===false&&readStored(this.#storageKey)){
writeStored(this.#storageKey,null);
}
this.#config.loggedIn=data.loggedIn??this.#config.loggedIn;
const showResults=data.closed||data.voted===true||readStored(this.#storageKey)!==null;
for(const root of this.#roots){
root.classList.toggle(CLASSES.closed,Boolean(data.closed));
if(showResults){
this.#showResultsView([root]);
}else if(data.loggedIn===false&&this.#config.verification==='login'){
this.#loginNote(root);
const fieldset=root.querySelector('form.'+CLASSES.form+' fieldset');
if(fieldset){
fieldset.disabled=true;
}
}
}
this.#render(this.#roots);
}
#render(roots)
{
const data=this.#results;
if(!data){
return;
}
const locale=String(this.#config.locale??document.documentElement.lang??'cs');
const percent=new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:0});
const ballots=Number(data.ballots)||0;
const chosen=new Set(readStored(this.#storageKey)?.answers??[]);
const votesForms=this.#config.texts?.votes??['%s','%s','%s'];
for(const root of roots){
for(const item of root.querySelectorAll('.'+CLASSES.result+'['+ANSWER_ATTRIBUTE+']')){
const id=item.getAttribute(ANSWER_ATTRIBUTE)??'';
const votes=Number(data.votes?.[id])||0;
const share=ballots>0?Math.min(1,votes/ballots):0;
const count=item.querySelector('.'+CLASSES.resultCount);
if(count){
count.textContent=format(this.#text('share')||'%1$s (%2$s)',percent.format(share),plural(votesForms,votes,locale))+(chosen.has(id)&&this.#text('yourVote')?' – '+this.#text('yourVote'):'');
}
item.querySelector('.'+CLASSES.resultBar)?.style.setProperty(SHARE_PROPERTY,String(share));
item.classList.toggle(CLASSES.chosen,chosen.has(id));
}
const summary=root.querySelector('.'+CLASSES.summary);
if(summary){
const parts=[ballots>0?plural(this.#config.texts?.ballots??['%s','%s','%s'],ballots,locale):this.#text('noBallots')];
if(data.closed){
parts.push(this.#text('closed'));
}else if(data.voted===true||chosen.size>0){
parts.push(this.#text('alreadyVoted'));
}
if(typeof data.user==='string'&&data.user!==''&&this.#config.verification==='login'){
parts.push(format(this.#text('loggedInAs'),data.user));
}
summary.textContent=parts.filter(Boolean).join(' ');
}
const back=root.querySelector('['+ACTION_ATTRIBUTE+'="'+ACTION_BACK+'"]');
if(back instanceof HTMLElement){
back.hidden=!(data.canVote&&chosen.size===0);
}
}
}
async #showResults(root)
{
this.#showResultsView([root]);
this.#render([root]);
const back=root.querySelector('['+ACTION_ATTRIBUTE+'="'+ACTION_BACK+'"]');
if(back instanceof HTMLElement&&!this.#config.closed){
back.hidden=false;
}
if(this.#results&&Date.now()-this.#resultsAt<RESULTS_TTL){
return;
}
this.#message(root,this.#text('loading'));
try{
await this.#status();
this.#message(root,'');
}catch{
}
}
async #vote(root,form)
{
if(this.#busy){
return;
}
const answers=[...form.querySelectorAll('input[name="'+FIELD_ANSWER+'"]:checked')].map((input)=>input.value);
const max=Number(this.#config.max)||0;
if(answers.length===0){
this.#message(root,this.#text('chooseOne'),true);
return;
}
if(this.#config.multiple&&max>0&&answers.length>max){
this.#message(root,plural(this.#config.texts?.chooseAtMost??['%s','%s','%s'],max,String(this.#config.locale??'cs')),true);
return;
}
this.#busy=true;
const fieldset=form.querySelector('fieldset');
if(fieldset){
fieldset.disabled=true;
}
this.#message(root,this.#text('sending'));
try{
const extra={answers};
if(this.#config.verification==='fingerprint'){
extra.fingerprint=await fingerprint().catch(()=>'');
}
const data=await this.#request('vote',extra);
writeStored(this.#storageKey,{answers,at:Date.now()});
this.#apply(data);
this.#message(root,this.#text('thanks'));
}catch(error){
const code=String(error?.code??'default');
if(error?.results){
if(code==='already-voted'){
writeStored(this.#storageKey,readStored(this.#storageKey)??{answers:[],at:Date.now()});
}
this.#apply(error.results);
this.#showResultsView(this.#roots);
this.#message(root,this.#errorText(code),code!=='already-voted'&&code!=='closed');
}else{
this.#message(root,this.#errorText(code),true);
if(code==='login-required'){
this.#config.loggedIn=false;
this.#loginNote(root);
}else if(fieldset){
fieldset.disabled=false;
}
}
}finally{
this.#busy=false;
}
}
#message(root,text,isError=false)
{
const status=root.querySelector('.'+CLASSES.status);
if(status){
status.textContent=text;
status.classList.toggle(CLASSES.error,isError&&text!=='');
}
}
}
const polls=new Map();
const pollOfRoot=new WeakMap();
const observer='IntersectionObserver'in window?new IntersectionObserver((entries)=>
{
for(const entry of entries){
if(entry.isIntersecting){
observer.unobserve(entry.target);
pollOfRoot.get(entry.target)?.visible();
}
}
},{rootMargin:VISIBILITY_MARGIN}):null;
const start=function()
{
for(const root of document.querySelectorAll('['+ROOT_ATTRIBUTE+']')){
if(!(root instanceof HTMLElement)||pollOfRoot.has(root)){
continue;
}
const config=configOf(root);
if(!config||config.poll!==root.getAttribute(ROOT_ATTRIBUTE)){
continue;
}
let poll=polls.get(config.poll);
if(!poll){
poll=new Poll(config);
polls.set(config.poll,poll);
}
pollOfRoot.set(root,poll);
poll.add(root);
if(poll.needsStatus()){
if(observer){
observer.observe(root);
}else{
poll.visible();
}
}
}
};
if(document.readyState==='loading'){
document.addEventListener('DOMContentLoaded',start,{once:true});
}else{
start();
}
