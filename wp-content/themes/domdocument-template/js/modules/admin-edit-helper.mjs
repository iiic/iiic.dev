const SETTINGS_ELEMENT_ID='varsAdminIndexNowSettings';
const NOTIFIC_MODULE='./notific/0.4.0/notific.mjs';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const OUTCOMES=Object.freeze({
SUCCESS:'success',
FAILURE:'failure',
UNKNOWN:'unknown',
});
const ATTEMPT_ERRORS=Object.freeze({NETWORK:'network-error',TIMEOUT:'timeout'});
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
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
const settings=JSON.parse(settingsElement.textContent);
const texts=settings.texts;
const notificClass=importVerified(NOTIFIC_MODULE).then((module)=>module.Notific).catch((error)=>
{
console.warn('IndexNow: oznámení Notific nejsou k dispozici, výsledek je jen na tlačítku.',error);
return null;
});
const fill=(template,values={})=>String(template??'').replace(/\{(\w+)\}/g,(match,name)=>String(values[name]??''));
const hostOf=function(address)
{
try{
return new URL(address).host;
}catch{
return String(address??'');
}
};
const statusLabel=function(status,statusText='')
{
const reason=statusText||texts.reasons[String(status)]||'';
return fill(texts.http,{status})+(reason?' '+reason:'');
};
const meaningOf=(status)=>texts.meanings[String(status)]??texts.meanings[String(status).charAt(0)+'xx']??'';
const attemptText=(attempt)=>attempt.error
?fill(texts.attemptErrors[attempt.error]??texts.attemptErrors[ATTEMPT_ERRORS.NETWORK],{endpoint:hostOf(attempt.endpoint)})
:hostOf(attempt.endpoint)+' '+statusLabel(attempt.status,attempt.statusText);
const fromApi=function(data)
{
const attempts=Array.isArray(data.attempts)?data.attempts:[];
const parts=[];
if(data.status>0){
parts.push(fill(texts.status,{endpoint:hostOf(data.endpoint),status:statusLabel(data.status,data.statusText)})+' '+meaningOf(data.status));
if(data.location){
parts.push(fill(texts.location,{location:data.location}));
}
if(data.detail){
parts.push(fill(texts.detail,{detail:data.detail}));
}
if(attempts.length>1){
parts.push(fill(texts.attempts,{attempts:attempts.slice(0,-1).map(attemptText).join(', ')}));
}
}else{
parts.push(fill(texts.noResponse,{attempts:attempts.map(attemptText).join(', ')}));
}
parts.push(fill(texts.url,{url:data.url}));
const label=data.status>0?statusLabel(data.status,data.statusText)+' – '+hostOf(data.endpoint):'';
return data.ok
?{outcome:OUTCOMES.SUCCESS,title:texts.titles.success,body:parts.join(' '),button:texts.sent,buttonTitle:label}
:{outcome:OUTCOMES.FAILURE,title:texts.titles.failure,body:parts.join(' '),button:data.status>0?fill(texts.failedStatus,{status:data.status}):texts.failed,buttonTitle:label};
};
const fromDirect=function(origin,pageUrl,reason)
{
if(!origin){
return{
outcome:OUTCOMES.FAILURE,
title:texts.titles.failure,
body:fill(texts.unreachable,{endpoints:settings.endpoints.map(hostOf).join(', ')})+' '+reason+' '+fill(texts.url,{url:pageUrl}),
button:texts.failed,
buttonTitle:'',
};
}
return{
outcome:OUTCOMES.UNKNOWN,
title:texts.titles.unknown,
body:fill(texts.unknownStatus,{endpoint:hostOf(origin)})+' '+reason+' '+fill(texts.url,{url:pageUrl}),
button:texts.sent,
buttonTitle:texts.sentTitle.replace('%s',origin),
};
};
const shuffled=function(items)
{
const result=[...items];
for(let i=result.length-1;i>0;i--){
const j=Math.floor(Math.random()*(i+1));
[result[i],result[j]]=[result[j],result[i]];
}
return result;
};
const submitDirect=async function(pageUrl)
{
for(const endpoint of shuffled(settings.endpoints)){
const url=new URL(endpoint);
url.searchParams.set('url',pageUrl);
url.searchParams.set('key',settings.key);
if(settings.keyLocation){
url.searchParams.set('keyLocation',settings.keyLocation);
}
try{
await fetch(url.href,{
method:'GET',
mode:'no-cors',
credentials:'omit',
cache:'no-store',
referrerPolicy:'no-referrer',
});
return url.origin;
}catch(error){
}
}
return null;
};
const requestToken=async function(postId)
{
let response;
try{
response=await fetch(settings.api.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.api.action,[settings.api.nonceName]:settings.api.nonce,[settings.api.postField]:postId}),
signal:AbortSignal.timeout(settings.api.timeout),
});
}catch(error){
throw new Error(error?.name==='TimeoutError'?texts.timeout:String(error?.message??error));
}
const data=await response.json().catch(()=>null);
if(!data?.success||typeof data.data?.token!=='string'){
throw new Error(data?.data?.message??(data===null||typeof data!=='object'?texts.tokenRejected:fill(texts.http,{status:response.status})));
}
return data.data.token;
};
const submitViaApi=async function(token)
{
const host=hostOf(settings.api.endpoint);
let response;
try{
response=await fetch(settings.api.endpoint,{
method:'POST',
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.api.timeout),
});
}catch(error){
throw new Error(error?.name==='TimeoutError'?fill(texts.apiTimeout,{host}):fill(texts.apiNetwork,{host}));
}
const data=await response.json().catch(()=>null);
if(response.ok&&data?.version===settings.api.responseVersion){
return data;
}
if(typeof data?.error==='string'){
throw new Error(fill(texts.apiError,{host,status:response.status,message:String(data.message??data.error)}));
}
throw new Error(fill(texts.apiNotDeployed,{host,status:response.status}));
};
const send=async function(button)
{
const pageUrl=button.value;
if(!settings.api){
return fromDirect(await submitDirect(pageUrl),pageUrl,settings.apiProblem);
}
let token;
try{
token=await requestToken(button.getAttribute(settings.postAttribute)??'');
}catch(error){
return{outcome:OUTCOMES.FAILURE,title:texts.titles.failure,body:fill(texts.tokenFailed,{message:error.message})+' '+fill(texts.url,{url:pageUrl}),button:texts.failed,buttonTitle:''};
}
try{
return fromApi(await submitViaApi(token));
}catch(error){
console.warn('IndexNow: Pages Function neodpověděla, posílám přímo z prohlížeče.',error);
return fromDirect(await submitDirect(pageUrl),pageUrl,fill(texts.apiFallback,{problem:error.message}));
}
};
const notify=async function(result)
{
const Notific=await notificClass;
if(Notific){
new Notific(result.title,{body:result.body});
}else{
console.info('IndexNow: '+result.title+' – '+result.body);
}
};
document.addEventListener('click',function(event)
{
const button=event.target instanceof Element?event.target.closest('button.'+settings.buttonClass):null;
if(!button||button.disabled||!button.value){
return;
}
button.disabled=true;
button.textContent=texts.sending;
send(button).catch((error)=>({
outcome:OUTCOMES.FAILURE,
title:texts.titles.failure,
body:String(error?.message??error),
button:texts.failed,
buttonTitle:'',
})).then(function(result)
{
button.textContent=result.button;
if(result.buttonTitle){
button.title=result.buttonTitle;
}
button.disabled=result.outcome!==OUTCOMES.FAILURE;
notify(result);
});
});
}
