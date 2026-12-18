const SETTINGS_ID='ddt-service-worker-settings';
const MODE_ON='on';
const readSettings=()=>
{
try{
return JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
}catch{
return null;
}
};
const removeOwnWorker=async(settings)=>
{
const workerUrls=Object.values(settings.sites).map((base)=>new URL(base+settings.file,location.origin).href);
for(const registration of await navigator.serviceWorker.getRegistrations()){
const worker=registration.active??registration.waiting??registration.installing;
if(worker&&workerUrls.includes(worker.scriptURL)){
await registration.unregister();
}
}
if('caches'in window){
for(const name of await caches.keys()){
if(name.startsWith(settings.prefix)){
await caches.delete(name);
}
}
}
};
const start=async()=>
{
const settings=readSettings();
if(!settings?.sites||!('serviceWorker'in navigator)||!window.isSecureContext){
return;
}
const base=Object.hasOwn(settings.sites,location.hostname)?settings.sites[location.hostname]:null;
if(settings.mode===MODE_ON&&base!==null){
await navigator.serviceWorker.register(base+settings.file,{scope:base,updateViaCache:'none'});
return;
}
await removeOwnWorker(settings);
};
start().catch((error)=>
{
console.warn('Service worker:',error);
});
