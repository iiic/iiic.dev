const SETTINGS_ELEMENT_ID='ddt-nastenka-odlozene-nastaveni';
const BOX_SELECTOR='.postbox';
const CLOSED_CLASS='closed';
const STATES=Object.freeze({
WAITING:'waiting',
LOADING:'loading',
DONE:'done',
});
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
const settings=settingsElement?JSON.parse(settingsElement.textContent??'{}'):null;
const fill=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const isVisible=(box)=>!box.classList.contains(CLOSED_CLASS)&&box.getClientRects().length>0;
const request=async function(id)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.action,[settings.nonceName]:settings.nonce,[settings.field]:id}),
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new Error(error?.name==='TimeoutError'?fill(settings.texts.timeout,Math.round(settings.timeout/1000)):String(error?.message??error));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success||typeof data.data?.html!=='string'){
throw new Error(data?.data?.message??(response.ok?settings.texts.invalid:fill(settings.texts.http,response.status)));
}
return{html:data.data.html,modules:typeof data.data.modules==='string'?data.data.modules:''};
};
const addModules=function(html)
{
const template=document.createElement('template');
template.innerHTML=html;
const present=new Set([...document.scripts].map((script)=>script.src).filter(Boolean));
for(const original of template.content.querySelectorAll('script')){
const source=original.getAttribute('src');
if(source!==null&&present.has(new URL(source,document.baseURI).href)){
continue;
}
const script=document.createElement('script');
for(const{name,value}of original.attributes){
script.setAttribute(name,value);
}
script.text=original.text;
document.body.append(script);
if(source!==null){
present.add(script.src);
}
}
};
const watch=function(placeholder)
{
const id=placeholder.getAttribute(settings.attribute)??'';
const box=placeholder.closest(BOX_SELECTOR);
const status=placeholder.querySelector('['+settings.attribute+'-status]');
if(id===''||!box||!status){
return;
}
let state=STATES.WAITING;
let pending=null;
const insert=function(result)
{
state=STATES.DONE;
observer.disconnect();
const template=document.createElement('template');
template.innerHTML=result.html;
placeholder.replaceWith(template.content);
addModules(result.modules);
document.dispatchEvent(new CustomEvent(settings.event,{detail:{id,box}}));
};
const load=async function()
{
if(state!==STATES.WAITING){
return;
}
if(pending){
insert(pending);
return;
}
state=STATES.LOADING;
status.replaceChildren(settings.texts.loading);
try{
const result=await request(id);
if(isVisible(box)){
insert(result);
}else{
pending=result;
state=STATES.WAITING;
}
}catch(error){
state=STATES.WAITING;
const retry=document.createElement('button');
retry.type='button';
retry.className=settings.classes.retry;
retry.textContent=settings.texts.retry;
retry.addEventListener('click',load);
status.replaceChildren(fill(settings.texts.failed,error?.message??String(error)),' ',retry);
}
};
const observer=new MutationObserver(()=>
{
if(state===STATES.WAITING&&isVisible(box)){
load();
}
});
observer.observe(box,{attributes:true,attributeFilter:['class','style']});
if(isVisible(box)){
load();
}
};
if(settings){
for(const placeholder of document.querySelectorAll('['+settings.attribute+']')){
watch(placeholder);
}
}
