const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const SETTINGS_ELEMENT_ID='ddt-dulezite-upozorneni-nastaveni';
const RENDERING_JAVASCRIPT='javascript';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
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
const readSettings=()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return typeof data?.key==='string'&&typeof data?.storageKey==='string'?data:null;
}catch(error){
console.error('Nastavení důležitého upozornění nejde přečíst:',error);
return null;
}
};
const isClosed=(settings)=>
{
try{
return sessionStorage.getItem(settings.storageKey)===settings.key;
}catch{
return false;
}
};
const rememberClosed=(settings)=>
{
try{
sessionStorage.setItem(settings.storageKey,settings.key);
}catch{
}
};
const markObsolete=(dialog,settings)=>
{
const status=dialog.querySelector('meta[itemprop="'+settings.statusItemprop+'"]');
if(status instanceof HTMLMetaElement){
status.content=settings.statusObsolete;
}
};
const watchServerDialog=(settings)=>
{
const dialog=document.getElementById(settings.dialogId);
if(!(dialog instanceof HTMLDialogElement)){
return;
}
if(isClosed(settings)){
dialog.remove();
return;
}
if(!('command'in HTMLButtonElement.prototype)){
dialog.querySelector('button[command]')?.addEventListener('click',()=>dialog.close());
}
dialog.addEventListener('close',()=>
{
markObsolete(dialog,settings);
rememberClosed(settings);
dialog.remove();
},{once:true});
};
const pageLoaded=()=>document.readyState==='complete'
?Promise.resolve()
:new Promise((resolve)=>window.addEventListener('load',()=>resolve(),{once:true}));
const setTime=(dialog,description,settings)=>
{
let time=dialog.querySelector('time[itemprop="'+settings.timeItemprop+'"]');
if(!time&&description){
time=document.createElement('time');
time.title=settings.timeTitle;
time.dateTime=new Date(settings.timestamp).toISOString();
time.setAttribute('itemprop',settings.timeItemprop);
time.className=settings.timeClass;
description.after(time);
}
if(time){
time.textContent=settings.dateText;
}
};
const openWithDialogic=async(settings)=>
{
if(isClosed(settings)){
return;
}
await pageLoaded();
const[,{Dialogic}]=await Promise.all(DIALOGIC_MODULES.map(importVerified));
const{scrollX,scrollY}=window;
const dialog=new Dialogic(settings.title,{
requireInteraction:true,
vibrate:0,
silent:true,
timestamp:settings.timestamp,
lang:settings.lang,
},settings.dialogicSettingsId);
window.scrollTo({left:scrollX,top:scrollY,behavior:'instant'});
dialog.classList.add(settings.dialogClass);
const description=document.getElementById(dialog.getAttribute('aria-describedby')??'');
const template=document.getElementById(settings.templateId);
if(description&&template instanceof HTMLTemplateElement){
description.append(template.content.cloneNode(true));
}
setTime(dialog,description,settings);
if(settings.url){
const link=document.createElement('link');
link.setAttribute('itemprop',settings.urlItemprop);
link.href=settings.url;
dialog.append(link);
}
let closed=false;
dialog.addEventListener('close',()=>
{
if(!closed){
closed=true;
rememberClosed(settings);
}
});
};
const settings=readSettings();
if(settings?.rendering===RENDERING_JAVASCRIPT){
openWithDialogic(settings).catch((error)=>console.error('Důležité upozornění se nezobrazilo:',error));
}else if(settings){
watchServerDialog(settings);
}
