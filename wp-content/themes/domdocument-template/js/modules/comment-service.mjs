const SERVICE_ATTRIBUTE='data-comment-service';
const DISQUS='disqus';
const REMARK42='remark42';
const ACTIVITYPUB='activitypub';
const IMMEDIATE=new Set([ACTIVITYPUB]);
const WEBFINGER_TIMEOUT=8000;
const DARK_SCHEME_MEDIA='(prefers-color-scheme: dark)';
const PRELOAD_MARGIN='800px 0px';
const appendScript=function(src,isModule=false)
{
const script=document.createElement('script');
if(isModule){
script.type='module';
}
script.src=src;
script.async=true;
(document.head||document.body).append(script);
return script;
};
const parseAccount=function(text)
{
let value=text.trim().replace(/^acct:/i,'');
let user='';
let host='';
if(/^https?:\/\//i.test(value)){
try{
const url=new URL(value);
const match=url.pathname.match(/^\/@([^/@]+)\/?$/);
host=url.host;
user=match?match[1]:'';
}catch{
return null;
}
}else{
const parts=value.replace(/^@/,'').split('@');
if(parts.length>2){
return null;
}
[user,host]=parts.length===2?parts:['',parts[0]];
}
if(user!==''&&!/^[A-Za-z0-9_.-]{1,64}$/.test(user)){
return null;
}
try{
const url=new URL(`https://${host}`);
if(url.pathname!=='/'||url.search!==''||url.hash!==''||url.username!==''||!url.hostname.includes('.')||/[^a-z0-9.:-]/.test(url.host)){
return null;
}
return{user,host:url.host};
}catch{
return null;
}
};
const interactionUrl=async function(account,target,data)
{
const fallback=`https://${account.host}${data.interactionPath}${encodeURIComponent(target)}`;
if(account.user===''){
return fallback;
}
const controller=new AbortController();
const timer=setTimeout(()=>controller.abort(),WEBFINGER_TIMEOUT);
try{
const response=await fetch(`https://${account.host}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${account.user}@${account.host}`)}`,{
headers:{Accept:'application/jrd+json, application/json'},
credentials:'omit',
referrerPolicy:'no-referrer',
signal:controller.signal,
});
if(response.ok){
const jrd=await response.json();
const link=(Array.isArray(jrd?.links)?jrd.links:[]).find((item)=>item?.rel===data.subscribeRel&&typeof item.template==='string'&&item.template.includes('{uri}'));
if(link){
const url=new URL(link.template.replace('{uri}',encodeURIComponent(target)));
if(url.protocol==='https:'){
return url.href;
}
}
}
}catch{
}finally{
clearTimeout(timer);
}
return fallback;
};
const starters={
[DISQUS]:function(element)
{
const data=element.dataset;
window.disqus_config=function()
{
this.page.url=data.url;
this.page.identifier=data.identifier;
this.page.title=data.title;
};
appendScript(`https://${data.shortname}.disqus.com/embed.js`).setAttribute('data-timestamp',String(Date.now()));
},
[REMARK42]:function(element)
{
const data=element.dataset;
const config={
host:data.host,
site_id:data.siteId,
url:data.url,
page_title:data.pageTitle,
locale:data.locale||'en',
theme:data.theme||(window.matchMedia(DARK_SCHEME_MEDIA).matches?'dark':'light'),
components:['embed'],
};
if(data.maxShownComments){
config.max_shown_comments=Number(data.maxShownComments);
}
window.remark_config=config;
appendScript(`${data.host}/web/embed.mjs`,true);
},
[ACTIVITYPUB]:function(element)
{
const data=element.dataset;
const part=(name)=>element.querySelector(`[${data.partAttribute}="${name}"]`);
const form=part('form');
const input=form?.elements.namedItem(data.inputName)??null;
if(!form||!(input instanceof HTMLInputElement)){
return;
}
const status=part('status');
const targetBox=part('target');
let target=data.object;
try{
input.value=localStorage.getItem(data.storageKey)??'';
}catch{
}
form.hidden=false;
for(const button of document.querySelectorAll(`[${data.replyToAttribute}]`)){
button.hidden=false;
button.addEventListener('click',function()
{
target=button.getAttribute(data.replyToAttribute);
part('name').textContent=button.closest('article')?.querySelector('.p-nickname')?.textContent??'';
targetBox.hidden=false;
status.textContent='';
element.open=true;
element.scrollIntoView({block:'center'});
input.focus({preventScroll:true});
});
}
part('cancel').addEventListener('click',function()
{
target=data.object;
targetBox.hidden=true;
input.focus();
});
form.addEventListener('submit',async function(event)
{
event.preventDefault();
const account=parseAccount(input.value);
if(!account){
status.textContent=data.textInvalid;
input.focus();
return;
}
try{
localStorage.setItem(data.storageKey,input.value.trim());
}catch{
}
status.textContent=account.user!==''?data.textLooking:data.textOpening;
const url=await interactionUrl(account,target,data);
status.textContent=data.textOpening;
window.location.assign(url);
});
},
};
for(const element of document.querySelectorAll(`[${SERVICE_ATTRIBUTE}]`)){
const start=starters[element.getAttribute(SERVICE_ATTRIBUTE)];
if(!start){
continue;
}
if(IMMEDIATE.has(element.getAttribute(SERVICE_ATTRIBUTE))||!('IntersectionObserver'in window)){
start(element);
continue;
}
const observer=new IntersectionObserver(function(entries)
{
if(entries.some((entry)=>entry.isIntersecting)){
observer.disconnect();
start(element);
}
},{rootMargin:PRELOAD_MARGIN});
observer.observe(element);
}
