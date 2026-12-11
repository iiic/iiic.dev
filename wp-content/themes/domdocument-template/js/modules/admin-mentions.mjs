const ROOT_ATTRIBUTE='data-ddt-mentions';
const TOKEN_MARGIN=30;
const MAX_POLLS=400;
class SyncError extends Error{}
const format=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?[sd]/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const root=document.querySelector(`[${ROOT_ATTRIBUTE}]`);
let settings={};
try{
settings=JSON.parse(root?.querySelector('script[type="application/json"]')?.textContent??'{}');
}catch{
settings={};
}
const text=(key,...values)=>format(settings.texts?.[key]??key,...values);
const formatNumber=function(value)
{
try{
return new Intl.NumberFormat(document.documentElement.lang||undefined).format(value);
}catch{
return String(value);
}
};
const wait=(milliseconds)=>new Promise((resolve)=>setTimeout(resolve,milliseconds));
const setStatus=function(message)
{
const status=root?.querySelector(`[${ROOT_ATTRIBUTE}-status]`);
if(status){
status.textContent=message;
}
};
const setBusy=function(busy)
{
const button=root?.querySelector(`[${ROOT_ATTRIBUTE}-load]`);
if(button){
button.disabled=busy;
}
};
const showReload=function()
{
const link=root?.querySelector(`[${ROOT_ATTRIBUTE}-reload]`);
if(link){
link.hidden=false;
}
};
const summaryText=function(summary,keys,texts)
{
return(keys??[])
.filter((key)=>Number(summary?.[key])>0)
.map((key)=>format(texts?.[key]??key,formatNumber(Number(summary[key]))))
.join(', ');
};
const ajax=async function(fields)
{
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
const data=await ajax({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce});
if(typeof data?.token!=='string'||!Number.isInteger(data?.expires)||!Number.isInteger(data?.cursor?.since)||!Number.isInteger(data?.cursor?.after)){
throw new SyncError(text('invalidJson'));
}
return data;
};
const fetchPage=async function(token,cursor)
{
const url=new URL(settings.endpoint);
url.searchParams.set('since',String(cursor.since));
url.searchParams.set('after',String(cursor.after));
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
const importMentions=async function()
{
let access=await requestToken();
let cursor=access.cursor;
let summary={};
let more=false;
let full=false;
for(let round=1;round<=settings.maxRounds;round++){
if(Date.now()/1000>access.expires-TOKEN_MARGIN){
access=await requestToken();
}
if(round>1){
setStatus(text('progress',round));
}
const page=await fetchPage(access.token,cursor);
const result=await ajax({action:settings.importAction,[settings.nonceName]:settings.importNonce,[settings.fieldPage]:page,[settings.fieldRound]:String(round)});
summary=result?.summary??summary;
more=result?.more===true;
full=result?.full===true;
cursor={since:Number(result?.state?.since)||0,after:Number(result?.state?.after)||0};
if(!more){
break;
}
}
const parts=summaryText(summary,settings.importKeys,settings.texts?.importSummary);
return(parts!==''?text('loaded',parts):text('nothing'))+(full?' '+text('full'):(more?' '+text('more',settings.maxRounds):''));
};
const followJob=async function(status)
{
let current=status;
for(let poll=0;current?.running&&poll<MAX_POLLS;poll++){
setStatus(text('verifying',formatNumber(Number(current.remaining)||0)));
await wait(settings.pollInterval);
current=await ajax({action:settings.statusAction,[settings.nonceName]:settings.verifyNonce});
}
if(current?.running){
return text('verifying',formatNumber(Number(current.remaining)||0));
}
if(current?.ok===false){
throw new SyncError(text('verifyFailed',String(current.message??'')));
}
const summary=current?.summary??{};
const parts=summaryText(summary,settings.verifyKeys,settings.texts?.verifySummary);
if((settings.verifyKeys??[]).some((key)=>key!=='skipped'&&key!=='rejected'&&key!=='retry'&&Number(summary[key])>0)){
showReload();
}
const remaining=Number(current?.remaining)||0;
return(parts!==''?text('verified',parts):text('verifiedNothing'))+(remaining>0?' '+text('remaining',formatNumber(remaining)):'');
};
const verify=async function()
{
const status=await ajax({action:settings.verifyAction,[settings.nonceName]:settings.verifyNonce});
if(status?.empty===true){
return'';
}
return followJob(status);
};
let running=null;
const sync=function()
{
if(running){
return running;
}
running=(async()=>{
setBusy(true);
setStatus(text('loading'));
let imported='';
try{
imported=await importMentions();
setStatus(imported);
const verified=await verify();
setStatus(verified!==''?imported+' '+verified:imported);
}catch(error){
const message=error instanceof SyncError?error.message:String(error?.message??error);
setStatus(imported!==''?imported+' '+message:text('failed',message));
}finally{
setBusy(false);
running=null;
}
})();
return running;
};
const follow=function()
{
running=(async()=>{
setBusy(true);
try{
setStatus(await followJob({running:true,remaining:0}));
}catch(error){
setStatus(error instanceof SyncError?error.message:String(error?.message??error));
}finally{
setBusy(false);
running=null;
}
})();
return running;
};
if(root&&settings.ajaxUrl){
root.querySelector(`[${ROOT_ATTRIBUTE}-load]`)?.addEventListener('click',sync);
if(settings.jobRunning===true){
follow();
}else if(settings.auto===true){
sync();
}
}
