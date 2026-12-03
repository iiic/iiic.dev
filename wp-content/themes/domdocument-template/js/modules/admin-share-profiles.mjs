const SETTINGS_ELEMENT_ID='ddt-profily-nastaveni';
const ATTRIBUTES=Object.freeze({
INPUT:'data-ddt-share-profile',
RESULT:'data-ddt-share-profile-result',
CHECK:'data-ddt-share-profiles-check',
CHECK_STATUS:'data-ddt-share-profiles-check-status',
});
const CLASS_NAMES=Object.freeze({
RESULT:'ddt-share-profiles-result',
STATE_PREFIX:'is-',
SPINNER:'spinner',
SPINNER_ACTIVE:'is-active',
});
const STATES=Object.freeze({PENDING:'pending',ERROR:'error'});
let settings={};
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const ajax=async function(action,params,post,signal=null)
{
const body=new URLSearchParams({action,[settings.fields.nonce]:settings.nonce,[settings.fields.userId]:settings.userId,...params});
const response=await fetch(post?settings.ajaxUrl:settings.ajaxUrl+'?'+body,post?{method:'POST',body,credentials:'same-origin',signal}:{credentials:'same-origin',cache:'no-store',signal});
const data=await response.json().catch(()=>null);
if(!response.ok||!data?.success){
throw new Error(data?.data?.message||String(response.status));
}
return data.data;
};
const resultOf=function(id)
{
return document.querySelector(`[${ATTRIBUTES.RESULT}="${CSS.escape(id)}"]`);
};
const inputOf=function(id)
{
return document.querySelector(`input[${ATTRIBUTES.INPUT}="${CSS.escape(id)}"]`);
};
const displayUrl=function(url)
{
try{
const decoded=decodeURIComponent(url);
return/[\x00-\x1f\x7f]/.test(decoded)?url:decoded;
}catch{
return url;
}
};
const render=function(result,data)
{
result.className=`${CLASS_NAMES.RESULT} ${CLASS_NAMES.STATE_PREFIX}${data.state}`;
const content=[];
if(data.url){
const link=document.createElement('a');
link.href=data.url;
link.target='_blank';
link.rel='noopener noreferrer';
link.textContent=displayUrl(data.url);
content.push(link);
}
if(data.text){
const span=document.createElement('span');
span.textContent=data.text;
content.push(...(content.length?[' – ']:[]),span);
}
result.replaceChildren(...content);
};
const parsing=new WeakMap();
const validate=async function(input)
{
const id=input.getAttribute(ATTRIBUTES.INPUT);
const result=resultOf(id);
const value=input.value;
parsing.get(input)?.abort();
const controller=new AbortController();
parsing.set(input,controller);
try{
const data=await ajax(settings.actions.parse,{[settings.fields.network]:id,[settings.fields.value]:value},true,controller.signal);
if(input.value!==value){
return;
}
input.setCustomValidity(data.error??'');
input.setAttribute('aria-invalid',data.error?'true':'false');
if(result){
render(result,data);
}
}catch(error){
if(error?.name==='AbortError'){
return;
}
input.setCustomValidity('');
if(result){
render(result,{state:STATES.PENDING,url:'',text:text('parseFailed',error?.message??'')});
}
}
};
const apply=function(data)
{
for(const[id,profile]of Object.entries(data?.profiles??{})){
const input=inputOf(id);
const result=resultOf(id);
if(result&&(!input||input.value===input.defaultValue)){
render(result,profile);
}
}
};
const start=function()
{
const button=document.querySelector(`button[${ATTRIBUTES.CHECK}]`);
const status=document.querySelector(`[${ATTRIBUTES.CHECK_STATUS}]`);
if(!button||!status){
return;
}
const spinner=document.createElement('span');
spinner.className=CLASS_NAMES.SPINNER;
status.before(spinner);
let timer=0;
const finish=function(message)
{
clearTimeout(timer);
button.disabled=false;
spinner.classList.remove(CLASS_NAMES.SPINNER_ACTIVE);
status.textContent=message;
};
const poll=async function()
{
try{
const data=await ajax(settings.actions.status,{},false);
apply(data);
if(data.running){
timer=setTimeout(poll,settings.pollInterval);
return;
}
finish(data.message?text('failed',data.message):text('done'));
}catch(error){
finish(text('failed',error?.message??''));
}
};
const watch=function()
{
button.disabled=true;
spinner.classList.add(CLASS_NAMES.SPINNER_ACTIVE);
status.textContent=text('checking');
};
button.addEventListener('click',async function()
{
watch();
try{
const data=await ajax(settings.actions.check,{},true);
apply(data);
if(data.running){
timer=setTimeout(poll,settings.pollInterval);
}else{
finish(data.message?text('failed',data.message):text('done'));
}
}catch(error){
finish(text('failed',error?.message??''));
}
});
if(settings.running){
watch();
timer=setTimeout(poll,settings.pollInterval);
}
};
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
settings=JSON.parse(settingsElement.textContent??'{}');
}catch{
settings={};
}
if(settings.ajaxUrl){
for(const input of document.querySelectorAll(`input[${ATTRIBUTES.INPUT}]`)){
if(input.getAttribute('aria-invalid')==='true'){
input.setCustomValidity(resultOf(input.getAttribute(ATTRIBUTES.INPUT))?.textContent??'');
}
input.addEventListener('input',()=>input.setCustomValidity(''),{passive:true});
input.addEventListener('change',()=>validate(input),{passive:true});
}
const form=document.querySelector(`input[${ATTRIBUTES.INPUT}]`)?.form;
form?.addEventListener('submit',function(event)
{
const invalid=[...form.querySelectorAll(`input[${ATTRIBUTES.INPUT}]`)].find((input)=>input.validity.customError);
if(invalid){
event.preventDefault();
invalid.focus();
invalid.reportValidity();
}
});
start();
}
}
