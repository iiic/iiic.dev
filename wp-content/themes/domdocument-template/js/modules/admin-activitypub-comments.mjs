const ROOT_ATTRIBUTE='data-ddt-activitypub-comments';
const LAZY_EVENT='ddt-dashboard-widget-loaded';
const TOKEN_MARGIN=30;
const started=new WeakSet();
const boxes=[];
let running=null;
class SyncError extends Error{}
const format=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?[sd]/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const settingsOf=()=>boxes[0]?.settings??{};
const text=(key,...values)=>format(settingsOf().texts?.[key]??key,...values);
const formatNumber=function(value)
{
try{
return new Intl.NumberFormat(document.documentElement.lang||undefined).format(value);
}catch{
return String(value);
}
};
const setStatus=function(message)
{
for(const{root}of boxes){
const status=root.querySelector(`[${ROOT_ATTRIBUTE}-status]`);
if(status){
status.textContent=message;
}
}
};
const setBusy=function(busy)
{
for(const{root}of boxes){
const button=root.querySelector(`[${ROOT_ATTRIBUTE}-load]`);
if(button){
button.disabled=busy;
}
}
};
const showReload=function()
{
for(const{root}of boxes){
const link=root.querySelector(`[${ROOT_ATTRIBUTE}-reload]`);
if(link){
link.hidden=false;
}
}
};
const ajax=async function(fields)
{
const settings=settingsOf();
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new SyncError(error?.name==='TimeoutError'?text('timeout'):String(error?.message??error));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new SyncError(data?.data?.message??(response.ok?text('invalidJson'):text('httpStatus',response.status)));
}
return data.data;
};
const requestToken=async function()
{
const settings=settingsOf();
const data=await ajax({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce});
if(typeof data?.token!=='string'||!Number.isInteger(data?.expires)||!Number.isInteger(data?.cursor?.since)||typeof data?.cursor?.after!=='string'){
throw new SyncError(text('invalidJson'));
}
return data;
};
const fetchPage=async function(token,cursor)
{
const settings=settingsOf();
const url=new URL(settings.endpoint);
url.searchParams.set('since',String(cursor.since));
url.searchParams.set('after',cursor.after);
url.searchParams.set('limit',String(settings.pageSize));
let response;
try{
response=await fetch(url,{
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new SyncError(error?.name==='TimeoutError'?text('timeout'):text('network'));
}
const body=await response.text();
let data=null;
try{
data=JSON.parse(body);
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
const template=settings.texts?.apiErrors?.[data.error];
throw new SyncError(template?format(template,String(data.message??'')):String(data.message??data.error));
}
throw new SyncError(text('httpStatus',response.status));
}
if(!data||typeof data!=='object'||Array.isArray(data)){
throw new SyncError(text('invalidJson'));
}
return body;
};
const summaryText=function(summary)
{
const settings=settingsOf();
return(settings.summaryKeys??[])
.filter((key)=>Number(summary?.[key])>0)
.map((key)=>format(settings.texts?.summary?.[key]??key,formatNumber(Number(summary[key]))))
.join(', ');
};
const sync=function()
{
if(running){
return running;
}
running=(async()=>{
const settings=settingsOf();
setBusy(true);
setStatus(text('loading'));
try{
let access=await requestToken();
let cursor=access.cursor;
let summary={};
let more=false;
let changed=false;
for(let round=1;round<=settings.maxRounds;round++){
if(Date.now()/1000>access.expires-TOKEN_MARGIN){
access=await requestToken();
}
if(round>1){
setStatus(text('progress',round));
}
const page=await fetchPage(access.token,cursor);
const result=await ajax({action:settings.importAction,[settings.nonceName]:settings.importNonce,[settings.fieldPage]:page,[settings.fieldRound]:String(round)});
summary=result?.summary??{};
more=result?.more===true;
cursor={since:Number(result?.state?.since)||0,after:String(result?.state?.after??'')};
changed=changed||(settings.summaryKeys??[]).some((key)=>key!=='skipped'&&Number(result?.page?.[key])>0);
if(!more){
break;
}
}
const parts=summaryText(summary);
setStatus((parts!==''?text('done',parts):text('nothing'))+(more?' '+text('more',settings.maxRounds):''));
if(changed){
showReload();
}
}catch(error){
setStatus(text('failed',error instanceof SyncError?error.message:String(error?.message??error)));
}finally{
setBusy(false);
running=null;
}
})();
return running;
};
const start=function()
{
let auto=false;
for(const root of document.querySelectorAll(`[${ROOT_ATTRIBUTE}]`)){
if(started.has(root)){
continue;
}
const json=root.querySelector('script[type="application/json"]');
if(!json){
continue;
}
started.add(root);
let settings;
try{
settings=JSON.parse(json.textContent);
}catch{
continue;
}
boxes.push({root,settings});
root.querySelector(`[${ROOT_ATTRIBUTE}-load]`)?.addEventListener('click',sync);
auto=auto||settings.auto===true;
}
if(auto){
sync();
}
};
start();
document.addEventListener(LAZY_EVENT,start);
