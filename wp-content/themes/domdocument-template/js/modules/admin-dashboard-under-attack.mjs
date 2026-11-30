const SETTINGS_ELEMENT_ID='ddt-nastenka-pod-utokem-nastaveni';
const NOTICE_ID='ddt-cloudflare-pod-utokem';
const ATTRIBUTES=Object.freeze({
ITEMS:'data-under-attack-zones',
CHECKED:'data-under-attack-checked',
});
const ajax=async function(settings,fields)
{
const response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
const data=await response.json();
if(!data?.success){
throw new Error(data?.data?.message??'admin-ajax.php: HTTP '+response.status);
}
return data.data;
};
const refresh=async function(settings,notice)
{
const{token}=await ajax(settings,{action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce});
const response=await fetch(settings.endpoint,{
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
if(!response.ok){
throw new Error(settings.endpoint+': HTTP '+response.status);
}
const report=await response.json();
const data=await ajax(settings,{action:settings.stateAction,[settings.nonceName]:settings.stateNonce,[settings.reportField]:JSON.stringify(report)});
notice.querySelector('['+ATTRIBUTES.ITEMS+']')?.replaceChildren(...(Array.isArray(data.items)?data.items:[]).map((item)=>
{
const element=document.createElement('li');
element.textContent=String(item);
return element;
}));
const checked=notice.querySelector('['+ATTRIBUTES.CHECKED+']');
if(checked){
checked.textContent=String(data.checked??'');
}
notice.hidden=!data.underAttack;
};
const notice=document.getElementById(NOTICE_ID);
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(notice&&settingsElement){
refresh(JSON.parse(settingsElement.textContent??'{}'),notice).catch((error)=>console.warn('Režim Pod útokem: stav z Cloudflare se nepodařilo ověřit, platí uložený –',error?.message??error));
}
