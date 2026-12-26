const DATA_ATTRIBUTE='data-ddt-analytics-data';
const TOKEN_REUSE=60000;
let settings={texts:{},sources:{}};
const records=new Map();
const merged=new WeakSet();
const scan=function()
{
for(const element of document.querySelectorAll('script[type="application/json"]['+DATA_ATTRIBUTE+']')){
if(merged.has(element)){
continue;
}
merged.add(element);
try{
const part=JSON.parse(element.textContent??'{}');
settings={...settings,...part,texts:{...settings.texts,...part.texts},sources:{...settings.sources,...part.sources}};
for(const source of Object.values(part.sources??{})){
const known=records.get(source?.id);
if(source?.record&&!(known&&Number(known.savedAt)>=Number(source.record.savedAt))){
records.set(source.id,source.record);
}
}
}catch(error){
console.error('Analytická data: neplatné nastavení',error);
}
}
};
scan();
const inFlight=new Map();
const listeners=new Set();
export class AnalyticsDataError extends Error{}
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const codeText=function(code,message)
{
const template=settings.texts?.codes?.[code];
return template?String(template).replace('%s',message):(message||code);
};
export const getSource=function(id)
{
scan();
return settings.sources[id]??null;
};
export const getSources=function()
{
scan();
return Object.values(settings.sources);
};
export const getRecord=function(id)
{
scan();
return records.get(id)??null;
};
export const isStale=function(id)
{
const record=getRecord(id);
const source=getSource(id);
return!record||!source||(Number(record.savedAt)+Number(source.maxAge))*1000<=Date.now()||(source.personal===true&&record.personal===undefined);
};
export const subscribe=function(callback)
{
listeners.add(callback);
return()=>listeners.delete(callback);
};
export const errorText=function(error)
{
return error instanceof AnalyticsDataError?error.message:String(error?.message??error);
};
let sharedToken=null;
const getToken=function()
{
if(sharedToken&&sharedToken.expires>Date.now()){
return sharedToken.token;
}
const token=requestToken();
sharedToken={token,expires:Date.now()+TOKEN_REUSE};
token.catch(()=>{
sharedToken=null;
});
return token;
};
export const resetToken=function()
{
sharedToken=null;
};
const ajax=async function(fields,errorKey)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new AnalyticsDataError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new AnalyticsDataError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
}
return data.data;
};
const requestToken=async function()
{
const data=await ajax({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce},'tokenRequest');
if(typeof data?.token!=='string'){
throw new AnalyticsDataError(text('tokenRequest',text('invalid')));
}
return data.token;
};
const fetchReport=async function(source)
{
const token=await getToken();
let response;
try{
response=await fetch(source.endpoint,{
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new AnalyticsDataError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):text('network',source.endpoint));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new AnalyticsDataError(codeText(data.error,String(data.message??'')));
}
throw new AnalyticsDataError(response.status===404?text('notFound',source.endpoint):text('http',response.status));
}
if(!data||typeof data!=='object'||Array.isArray(data)||data.version===undefined){
throw new AnalyticsDataError(text('invalid'));
}
return data;
};
const storeReport=async function(source,report)
{
const data=await ajax({action:settings.storeAction,[settings.nonceName]:settings.storeNonce,source:source.id,report:JSON.stringify(report)},'storeFailed');
if(!data?.record||typeof data.record!=='object'){
throw new AnalyticsDataError(text('storeFailed',text('invalid')));
}
return data.record;
};
export const load=function(id,{fresh=false}={})
{
const source=getSource(id);
if(!source){
return Promise.reject(new AnalyticsDataError(text('unavailable',id)));
}
if(source.problem){
return Promise.reject(new AnalyticsDataError(text('unavailable',source.problem)));
}
if(!fresh&&!isStale(id)){
return Promise.resolve({record:getRecord(id),fresh:false,warning:null});
}
if(inFlight.has(id)){
return inFlight.get(id);
}
const promise=(async()=>{
const fetched=await fetchReport(source);
const personalKey=settings.personalKey||'personal';
const{[personalKey]:personal,...report}=fetched;
let record;
let warning=null;
try{
record=await storeReport(source,report);
}catch(error){
warning=errorText(error);
record={history:{},...getRecord(id),source:id,savedAt:Math.floor(Date.now()/1000),report,unsaved:true};
}
if(personal!==undefined){
record={...record,personal};
}
records.set(id,record);
for(const listener of listeners){
try{
listener(id,record);
}catch(error){
console.error('Analytická data:',error);
}
}
return{record,fresh:true,warning};
})().finally(()=>inFlight.delete(id));
inFlight.set(id,promise);
return promise;
};
