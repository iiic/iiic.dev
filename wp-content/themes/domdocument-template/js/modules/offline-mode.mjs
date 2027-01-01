const ATTRIBUTES=Object.freeze({
ROOT:'data-offline-mode',
SETTINGS:'data-offline-mode-settings',
FIELD:'data-offline-mode-field',
});
const FIELDS=Object.freeze({
SWITCH:'switch',
STATUS:'status',
PAGES:'pages',
COUNT:'count',
LIST:'list',
});
const MESSAGE_TYPE='ddt-offline';
const ANSWER_TIMEOUT=3000;
const CONCURRENCY=4;
const IMAGE_TIMEOUT=20000;
const REFRESH_AFTER=7*86400000;
const REFRESH_DELAY=2000;
const PROGRESS_INTERVAL=700;
const ORPHAN_AGE=3600000;
const SKIPPED_INITIATORS=['iframe','frame','embed','object','beacon','ping','navigation','video','audio','track'];
const CROSS_ORIGIN_INITIATORS=['img','image','css','link','input'];
const STORED_LINK_RELS=['stylesheet','icon','apple-touch-icon','manifest','modulepreload','preload'];
class OfflineError extends Error
{
constructor(code)
{
super(code);
this.code=code;
}
}
const readSettings=(root)=>
{
try{
const settings=JSON.parse(root.querySelector(`script[${ATTRIBUTES.SETTINGS}]`)?.textContent??'null');
return settings&&typeof settings.index==='string'&&settings.texts?settings:null;
}catch{
return null;
}
};
const wait=(milliseconds)=>new Promise((resolve)=>setTimeout(resolve,milliseconds));
const format=(text,...values)=>
{
let next=0;
return String(text).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:next++]??''));
};
class OfflineMode
{
constructor(roots,settings)
{
this.settings=settings;
this.texts=settings.texts;
this.lang=document.documentElement.lang||undefined;
const page=new URL(location.href);
this.pageKey=page.origin+page.pathname;
const base=settings.sites&&Object.hasOwn(settings.sites,location.hostname)?settings.sites[location.hostname]:'/';
this.bypass=(Array.isArray(settings.bypass)?settings.bypass:[]).map((path)=>location.origin+base+path);
this.skipped=(Array.isArray(settings.skip)?settings.skip:[]).map((path)=>location.origin+path);
this.workerFile=settings.file?new URL(base+settings.file,location.origin).href:'';
this.widgets=roots.map((root)=>({
root,
input:root.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.SWITCH}"]`),
status:root.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.STATUS}"]`),
pages:root.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.PAGES}"]`),
count:root.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.COUNT}"]`),
list:root.querySelector(`[${ATTRIBUTES.FIELD}="${FIELDS.LIST}"]`),
})).filter((widget)=>widget.input);
this.entry=null;
this.served=null;
this.busy=false;
this.channel='BroadcastChannel'in window?new BroadcastChannel(settings.index):null;
}
static ask(worker,message)
{
if(!worker){
return Promise.resolve(null);
}
return new Promise((resolve)=>
{
const channel=new MessageChannel();
const timer=setTimeout(()=>resolve(null),ANSWER_TIMEOUT);
channel.port1.onmessage=(event)=>
{
clearTimeout(timer);
resolve(event.data&&event.data.type===MESSAGE_TYPE?event.data:null);
};
worker.postMessage(Object.assign({type:MESSAGE_TYPE},message),[channel.port2]);
});
}
remind()
{
if(this.served!==null){
navigator.serviceWorker.controller?.postMessage({type:MESSAGE_TYPE,action:'served',savedAt:this.served});
}
}
static async usable(entry)
{
return Boolean(entry&&typeof entry.cache==='string'&&typeof entry.url==='string')&&await caches.has(entry.cache);
}
indexKey(cache)
{
return this.pageKey+'?'+cache;
}
cacheOfKey(request)
{
const name=new URL(request.url).search.slice(1);
return name.startsWith(this.settings.index+'-')?name:null;
}
async indexEntries(key=null)
{
if(!(await caches.has(this.settings.index))){
return[];
}
const index=await caches.open(this.settings.index);
const responses=key===null?await index.matchAll():await index.matchAll(key,{ignoreSearch:true});
const entries=[];
for(const response of responses){
const entry=await response.json().catch(()=>null);
if(await OfflineMode.usable(entry)){
entries.push(entry);
}
}
return entries.sort((a,b)=>(b.savedAt||0)-(a.savedAt||0));
}
async readEntry(key=this.pageKey)
{
return(await this.indexEntries(key))[0]??null;
}
async readEntries()
{
const seen=new Set();
return(await this.indexEntries()).filter((entry)=>!seen.has(entry.url)&&Boolean(seen.add(entry.url)));
}
async dropEntries(except=null)
{
if(!(await caches.has(this.settings.index))){
return;
}
const index=await caches.open(this.settings.index);
for(const request of await index.keys(this.pageKey,{ignoreSearch:true})){
if(request.url!==except){
await index.delete(request);
const name=this.cacheOfKey(request);
if(name){
await caches.delete(name);
}
}
}
}
async removeOrphans()
{
const prefix=this.settings.index+'-';
if(await caches.has(this.settings.index)){
const index=await caches.open(this.settings.index);
for(const request of await index.keys()){
const name=this.cacheOfKey(request);
if(!name||!(await caches.has(name))){
await index.delete(request);
}
}
}
const used=new Set((await this.readEntries()).map((entry)=>entry.cache));
for(const name of await caches.keys()){
const created=parseInt(name.slice(prefix.length).split('-')[0],36);
if(name.startsWith(prefix)&&!used.has(name)&&Number.isFinite(created)&&Date.now()-created>ORPHAN_AGE){
await caches.delete(name);
}
}
}
static locked(fn)
{
return navigator.locks?navigator.locks.request(MESSAGE_TYPE,fn):fn();
}
normalized(value)
{
let url;
try{
url=new URL(value,document.baseURI);
}catch{
return null;
}
if(url.protocol!=='https:'&&url.protocol!=='http:'){
return null;
}
url.hash='';
const address=url.href;
if(url.origin===location.origin&&(address===this.workerFile||[...this.bypass,...this.skipped].some((prefix)=>address.startsWith(prefix)))){
return null;
}
return address;
}
static srcsetUrls(value)
{
const urls=[];
let position=0;
while(position<value.length){
while(position<value.length&&/[\s,]/.test(value[position])){
position++;
}
let end=position;
while(end<value.length&&!/\s/.test(value[end])){
end++;
}
let url=value.slice(position,end);
position=end;
if(url.endsWith(',')){
url=url.replace(/,+$/,'');
}else{
let depth=0;
while(position<value.length&&(value[position]!==','||depth>0)){
depth+=value[position]==='('?1:(value[position]===')'&&depth>0?-1:0);
position++;
}
}
if(url){
urls.push(url);
}
}
return urls;
}
static async loadImages()
{
const pending=[];
for(const image of document.images){
if(image.loading==='lazy'){
image.loading='eager';
}
if(!image.complete){
pending.push(image.decode().catch(()=>null));
}
}
await Promise.race([Promise.all(pending),wait(IMAGE_TIMEOUT)]);
}
collectResources()
{
const urls=new Set();
const add=(value)=>
{
const url=value?this.normalized(value):null;
if(url){
urls.add(url);
}
};
for(const entry of performance.getEntriesByType('resource')){
if(SKIPPED_INITIATORS.includes(entry.initiatorType)){
continue;
}
const url=this.normalized(entry.name);
if(url&&(new URL(url).origin===location.origin||CROSS_ORIGIN_INITIATORS.includes(entry.initiatorType))){
urls.add(url);
}
}
for(const link of document.querySelectorAll('link[href]')){
if(STORED_LINK_RELS.some((rel)=>link.relList.contains(rel))){
add(link.href);
}
}
for(const script of document.querySelectorAll('script[src]')){
add(script.src);
}
for(const image of document.images){
add(image.currentSrc||image.src);
}
for(const video of document.querySelectorAll('video[poster]')){
add(video.poster);
}
urls.delete(this.pageKey);
urls.delete(location.href.split('#')[0]);
return[...urls].sort();
}
imageGroups()
{
const groups=[];
for(const image of document.images){
const urls=new Set();
const values=[image.currentSrc,image.src,...OfflineMode.srcsetUrls(image.getAttribute('srcset')||'')];
if(image.parentElement&&image.parentElement.localName==='picture'){
for(const source of image.parentElement.querySelectorAll(':scope > source[srcset]')){
values.push(...OfflineMode.srcsetUrls(source.getAttribute('srcset')||''));
}
}
for(const value of values){
const url=value?this.normalized(value):null;
if(url){
urls.add(url);
}
}
if(urls.size>1){
groups.push([...urls]);
}
}
return groups;
}
static comparableHtml(html)
{
const parsed=new DOMParser().parseFromString(html,'text/html');
for(const script of parsed.querySelectorAll('script')){
if((script.getAttribute('src')||'').includes('/cdn-cgi/')||/cdn-cgi|__CF\$/.test(script.textContent)){
script.remove();
}
}
for(const element of parsed.querySelectorAll('[nonce]')){
element.removeAttribute('nonce');
}
return parsed.documentElement.outerHTML;
}
async htmlChanged()
{
const stored=await caches.match(this.pageKey,{cacheName:this.entry.cache});
if(!stored){
return true;
}
let current;
try{
current=await fetch(location.href.split('#')[0],{cache:'force-cache',credentials:'same-origin'});
}catch{
return false;
}
if(current.status!==200){
return false;
}
return OfflineMode.comparableHtml(await stored.text())!==OfflineMode.comparableHtml(await current.text());
}
static async download(url)
{
const own=new URL(url).origin===location.origin;
const options=own
?{cache:'force-cache',credentials:'same-origin'}
:{cache:'force-cache',mode:'cors',credentials:'omit',referrerPolicy:'no-referrer'};
let response;
try{
response=await fetch(url,options);
}catch{
if(own){
return null;
}
try{
response=await fetch(url,Object.assign({},options,{cache:'reload'}));
}catch{
return null;
}
}
if(response.status!==200||response.type==='opaque'){
return null;
}
const size=(await response.clone().blob()).size;
return{response,size};
}
async snapshot(progress)
{
await OfflineMode.loadImages();
const resources=this.collectResources();
const name=this.settings.index+'-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);
const cache=await caches.open(name);
try{
let page;
try{
page=await fetch(location.href.split('#')[0],{cache:'force-cache',credentials:'same-origin'});
}catch{
throw new OfflineError('network');
}
if(page.status!==200||!/^text\/html/i.test(page.headers.get('content-type')||'')){
throw new OfflineError('network');
}
const unwanted=(Array.isArray(this.settings.withoutHeaders)?this.settings.withoutHeaders:[]).filter((name)=>page.headers.has(name));
if(page.redirected||unwanted.length>0){
const headers=new Headers(page.headers);
unwanted.forEach((name)=>headers.delete(name));
page=new Response(await page.blob(),{status:page.status,statusText:page.statusText,headers});
}
let bytes=(await page.clone().blob()).size;
let count=1;
let failed=0;
let foreign=0;
let done=0;
await cache.put(this.pageKey,page);
const queue=[...resources];
const worker=async()=>
{
while(queue.length){
const url=queue.shift();
const result=await OfflineMode.download(url);
if(result){
await cache.put(url,result.response);
bytes+=result.size;
count++;
}else if(new URL(url).origin===location.origin){
failed++;
}else{
foreign++;
}
progress(++done,resources.length);
}
};
await Promise.all(Array.from({length:Math.min(CONCURRENCY,resources.length)},worker));
return{
url:this.pageKey,
title:document.title,
cache:name,
savedAt:Date.now(),
count,
bytes,
failed,
foreign,
images:this.imageGroups(),
};
}catch(error){
await caches.delete(name).catch(()=>null);
throw error;
}
}
async save(quiet=false)
{
if(this.busy){
return;
}
if(!navigator.onLine||this.served!==null){
if(!quiet){
this.render(this.texts.offlineSave);
}
return;
}
this.busy=true;
if(!quiet){
this.render(this.texts.saving);
Promise.resolve().then(()=>navigator.storage?.persist?.()).catch(()=>null);
}
let shown=0;
try{
const entry=await OfflineMode.locked(async()=>
{
const snapshot=await this.snapshot((done,total)=>
{
if(!quiet&&(done===total||Date.now()-shown>PROGRESS_INTERVAL)){
shown=Date.now();
this.render(format(this.texts.progress,done,total));
}
});
const key=this.indexKey(snapshot.cache);
await(await caches.open(this.settings.index)).put(key,new Response(JSON.stringify(snapshot),{headers:{'Content-Type':'application/json'}}));
await this.dropEntries(key);
await this.removeOrphans().catch(()=>null);
return snapshot;
});
this.entry=entry;
this.busy=false;
this.channel?.postMessage({url:this.pageKey});
await this.render(quiet?null:this.savedText(entry,true));
}catch(error){
this.busy=false;
const code=error instanceof OfflineError?error.code:(error&&error.name==='QuotaExceededError'?'quota':'default');
if(quiet){
await this.render();
return;
}
await this.render(this.texts.errors[code]||this.texts.errors.default);
console.warn('Offline provoz:',error);
}
}
async remove()
{
if(this.busy){
return;
}
this.busy=true;
try{
await OfflineMode.locked(()=>this.dropEntries());
this.entry=null;
this.busy=false;
this.channel?.postMessage({url:this.pageKey});
await this.render(this.texts.removed);
}catch(error){
this.busy=false;
await this.render(this.texts.errors.default);
console.warn('Offline provoz:',error);
}
}
dateText(time)
{
return new Intl.DateTimeFormat(this.lang,{dateStyle:'medium',timeStyle:'short'}).format(new Date(time));
}
sizeText(bytes)
{
const megabytes=bytes>=1000000;
return new Intl.NumberFormat(this.lang,{style:'unit',unit:megabytes?'megabyte':'kilobyte',maximumFractionDigits:megabytes?1:0}).format(megabytes?bytes/1000000:Math.max(1,bytes/1000));
}
countText(forms,count)
{
const category=new Intl.PluralRules(this.lang).select(count);
return format(forms[category]??forms.other,new Intl.NumberFormat(this.lang).format(count));
}
savedText(entry,details=false)
{
if(!details){
return format(this.texts.savedAt,this.dateText(entry.savedAt));
}
const parts=[format(this.texts.saved,this.countText(this.texts.files,entry.count),this.sizeText(entry.bytes))];
if(entry.foreign){
parts.push(this.countText(this.texts.foreign,entry.foreign));
}
if(entry.failed){
parts.push(this.countText(this.texts.failed,entry.failed));
}
return parts.join(' ');
}
async render(message=null)
{
const text=message??(this.served!==null
?format(this.texts.served,this.dateText(this.served))
:(this.entry?this.savedText(this.entry):''));
const entries=await this.readEntries().catch(()=>[]);
for(const widget of this.widgets){
widget.input.checked=Boolean(this.entry);
widget.input.disabled=this.busy;
if(this.busy){
widget.root.setAttribute('aria-busy','true');
}else{
widget.root.removeAttribute('aria-busy');
}
if(widget.status){
widget.status.textContent=text;
if(this.served!==null&&navigator.onLine&&!this.busy){
widget.status.append(' ');
const reload=document.createElement('button');
reload.type='button';
reload.textContent=this.texts.reload;
reload.addEventListener('click',()=>location.reload());
widget.status.append(reload);
}
}
if(widget.pages&&widget.list){
widget.pages.hidden=entries.length===0;
if(widget.count){
widget.count.textContent=new Intl.NumberFormat(this.lang).format(entries.length);
}
widget.list.replaceChildren(...entries.map((entry)=>
{
const item=document.createElement('li');
const current=entry.url===this.pageKey;
const name=document.createElement(current?'strong':'a');
name.textContent=entry.title||entry.url;
if(current){
name.setAttribute('aria-current','page');
}else{
name.href=entry.url;
}
item.append(name,' ');
const time=document.createElement('small');
time.textContent='('+this.dateText(entry.savedAt)+')';
item.append(time);
return item;
}));
}
}
}
async start(state)
{
this.served=Number.isFinite(state.served)?state.served:null;
this.entry=await this.readEntry().catch(()=>null);
if(this.served===null&&this.entry&&!navigator.onLine){
this.served=this.entry.savedAt;
this.remind();
}
for(const widget of this.widgets){
widget.input.addEventListener('change',()=>
{
if(widget.input.checked){
this.save();
}else{
this.remove();
}
});
}
this.channel?.addEventListener('message',async()=>
{
if(!this.busy){
this.entry=await this.readEntry().catch(()=>null);
await this.render();
}
});
document.addEventListener('visibilitychange',()=>
{
if(document.visibilityState==='visible'){
this.remind();
}
});
addEventListener('online',()=>this.render());
addEventListener('offline',()=>this.render());
await this.render();
for(const widget of this.widgets){
widget.root.hidden=false;
}
if(this.served!==null){
OfflineMode.loadImages();
return;
}
if(!this.entry){
return;
}
const refresh=async()=>
{
if(this.entry&&navigator.onLine&&!this.busy&&(Date.now()-this.entry.savedAt>REFRESH_AFTER||await this.htmlChanged().catch(()=>false))){
await this.save(true);
}
};
if(document.readyState==='complete'){
setTimeout(refresh,REFRESH_DELAY);
}else{
addEventListener('load',()=>setTimeout(refresh,REFRESH_DELAY),{once:true});
}
}
}
const run=async()=>
{
const roots=[...document.querySelectorAll(`[${ATTRIBUTES.ROOT}]`)];
if(!roots.length||!('serviceWorker'in navigator)||!('caches'in window)||!window.isSecureContext){
return;
}
const settings=readSettings(roots[0]);
if(!settings){
return;
}
performance.setResourceTimingBufferSize?.(2000);
const registration=await navigator.serviceWorker.ready;
let state=await OfflineMode.ask(registration.active,{action:'state'});
if(!state||!state.offline){
await new Promise((resolve)=>navigator.serviceWorker.addEventListener('controllerchange',resolve,{once:true}));
state=await OfflineMode.ask(navigator.serviceWorker.controller,{action:'state'});
if(!state||!state.offline){
return;
}
}
await new OfflineMode(roots,settings).start(state);
};
run().catch((error)=>
{
console.warn('Offline provoz:',error);
});
