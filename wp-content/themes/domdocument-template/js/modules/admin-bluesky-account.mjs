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
const accountOf=function(value)
{
const account=value.trim().replace(/^(?:at:\/\/|(?:https?:\/\/)?(?:www\.)?bsky\.app\/profile\/|@)/i,'').replace(/[/?#].*$/,'');
return account.startsWith('did:')?account:account.toLowerCase();
};
const start=function(root)
{
const input=root.querySelector('input');
const status=root.querySelector(`[${ROOT_ATTRIBUTE}-status]`);
const json=root.querySelector('script[type="application/json"]');
if(!input||!status||!json){
return;
}
const{apiUrl,texts}=JSON.parse(json.textContent);
let running=null;
const say=(message)=>{
status.textContent=message;
};
const lookUp=async function()
{
if(APP_PASSWORD.test(input.value.trim())){
input.value=input.defaultValue;
say(texts.password);
return false;
}
const account=accountOf(input.value);
if(account===''||DID.test(account)){
input.value=account;
say('');
return true;
}
if(!HANDLE.test(account)){
say(texts.invalid);
return false;
}
say(texts.looking);
const url=new URL('com.atproto.identity.resolveHandle',apiUrl);
url.searchParams.set('handle',account);
try{
const response=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(TIMEOUT)});
const data=await response.json().catch(()=>null);
if(response.ok&&DID.test(data?.did??'')){
input.value=data.did;
say(format(texts.found,account,data.did));
return true;
}
say(response.status===400||response.status===404?format(texts.notFound,account):format(texts.failed,`HTTP ${response.status}`));
}catch(error){
say(format(texts.failed,error?.name==='TimeoutError'?`${TIMEOUT/1000} s`:String(error?.message??error)));
}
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
