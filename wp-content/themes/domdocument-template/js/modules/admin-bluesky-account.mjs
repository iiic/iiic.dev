const ROOT_ATTRIBUTE='data-ddt-bluesky-account';
const DID=/^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9](?:[a-z0-9.-]{0,250}[a-z0-9])?)$/;
const APP_PASSWORD=/^[a-z0-9]{4}(?:-[a-z0-9]{4}){3}$/i;
const HANDLE=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TIMEOUT=15000;
const format=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const PROFILE_URL=/^(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*)\/profile\//i;
const accountOf=function(value)
{
const account=value.trim().replace(PROFILE_URL,'').replace(/^(?:at:\/\/|@)/i,'').replace(/[/?#].*$/,'');
return account.startsWith('did:')?account:account.toLowerCase();
};
const clientOf=function(value)
{
const host=value.trim().match(PROFILE_URL)?.[1];
return host?`https://${host.toLowerCase()}/`:'';
};
const selectClient=function(select,client)
{
if(!select||client===''||select.value===client){
return'';
}
if(![...select.options].some((option)=>option.value===client)){
select.add(new Option(new URL(client).host,client));
}
select.value=client;
return select.selectedOptions[0].text;
};
const start=function(root)
{
const input=root.querySelector('input');
const status=root.querySelector(`[${ROOT_ATTRIBUTE}-status]`);
const json=root.querySelector('script[type="application/json"]');
if(!input||!status||!json){
return;
}
const{apiUrls,clientField,texts}=JSON.parse(json.textContent);
const clients=document.getElementById(clientField);
let running=null;
const say=(message)=>{
status.textContent=message;
};
const resolveHandle=async function(handle)
{
let problem='';
for(const apiUrl of apiUrls){
const url=new URL('com.atproto.identity.resolveHandle',apiUrl);
url.searchParams.set('handle',handle);
try{
const response=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(TIMEOUT)});
const data=await response.json().catch(()=>null);
if(response.ok&&DID.test(data?.did??'')){
return{did:data.did,problem:''};
}
if(response.status!==400&&response.status!==404){
problem||=`${url.host}: HTTP ${response.status}`;
}
}catch(error){
problem||=`${url.host}: ${error?.name==='TimeoutError'?`${TIMEOUT/1000} s`:String(error?.message??error)}`;
}
}
return{did:'',problem};
};
const lookUp=async function()
{
if(APP_PASSWORD.test(input.value.trim())){
input.value=input.defaultValue;
say(texts.password);
return false;
}
const account=accountOf(input.value);
const client=clientOf(input.value);
const done=(did,message)=>{
const name=selectClient(clients,client);
input.value=did;
say([message,name!==''?format(texts.client,name):''].filter(Boolean).join(' '));
return true;
};
if(account===''||DID.test(account)){
return done(account,'');
}
if(!HANDLE.test(account)){
say(texts.invalid);
return false;
}
say(texts.looking);
const{did,problem}=await resolveHandle(account);
if(did!==''){
return done(did,format(texts.found,account,did));
}
say(problem!==''?format(texts.failed,problem):format(texts.notFound,account));
return false;
};
const check=function()
{
running??=lookUp().finally(()=>{
running=null;
});
return running;
};
input.addEventListener('change',check);
input.form?.addEventListener('submit',(event)=>{
if(event.defaultPrevented||(running===null&&(input.value===input.defaultValue||input.value===''||DID.test(input.value)))){
return;
}
event.preventDefault();
const{submitter}=event;
check().then((ready)=>{
if(ready){
input.form.requestSubmit(submitter);
}else{
input.focus();
}
});
});
};
for(const root of document.querySelectorAll(`[${ROOT_ATTRIBUTE}]`)){
start(root);
}
