const SETTINGS_ELEMENT_ID='varsAdminIndexNowSettings';
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
const settings=JSON.parse(settingsElement.textContent);
const shuffled=function(items)
{
const result=[...items];
for(let i=result.length-1;i>0;i--){
const j=Math.floor(Math.random()*(i+1));
[result[i],result[j]]=[result[j],result[i]];
}
return result;
};
const submit=async function(pageUrl)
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
document.addEventListener('click',function(event)
{
const button=event.target instanceof Element?event.target.closest('button.'+settings.buttonClass):null;
if(!button||button.disabled||!button.value){
return;
}
button.disabled=true;
button.textContent=settings.texts.sending;
submit(button.value).then(function(origin)
{
if(origin){
button.textContent=settings.texts.sent;
button.title=settings.texts.sentTitle.replace('%s',origin);
}else{
button.textContent=settings.texts.failed;
button.disabled=false;
}
});
});
}
