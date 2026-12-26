const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const SETTINGS_ELEMENT_ID='ddt-externi-clanek-nastaveni';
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
class ExternalArticleLinks
{
#settings;
#Dialogic;
#dialog=null;
constructor(settings,Dialogic)
{
this.#settings=settings;
this.#Dialogic=Dialogic;
document.addEventListener('click',(event)=>this.#onClick(event));
}
#onClick(event)
{
if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey){
return;
}
const attributes=this.#settings.attributes;
const link=event.target instanceof Element?event.target.closest('a['+attributes.url+']'):null;
const url=link?.getAttribute(attributes.url)??'';
if(!link||!/^https?:\/\//i.test(url)){
return;
}
try{
this.#open(url,link.getAttribute(attributes.site)??'',link.getAttribute(attributes.host)??'',link);
event.preventDefault();
}catch(error){
console.warn('Okno s upozorněním se neotevřelo, odkaz vede na stránku s upozorněním:',error);
}
}
#open(url,site,host,opener)
{
const s=this.#settings;
this.#close();
const{scrollX,scrollY}=window;
const dialog=new this.#Dialogic(s.texts.title,{requireInteraction:true,vibrate:0},s.dialogicSettingsId);
window.scrollTo({left:scrollX,top:scrollY,behavior:'instant'});
dialog.classList.add(s.classes.dialog);
this.#dialog=dialog;
const text=this.#create('p');
this.#fill(text,s.texts.text,{site:site||host,host});
const hint=this.#create('p');
hint.className=s.classes.hint;
this.#fill(hint,s.texts.hint,{site:site||host,host});
const buttons=this.#create('p');
buttons.className=s.classes.buttons;
const go=this.#create('a',s.texts.continue);
go.href=url;
go.rel='external';
go.className=s.classes.continue;
const stay=this.#create('button',s.texts.stay);
stay.type='button';
stay.addEventListener('click',()=>this.#close());
buttons.append(go,' ',stay);
const description=document.getElementById(dialog.getAttribute('aria-describedby')??'');
(description??dialog).append(text,hint,buttons);
let closed=false;
dialog.addEventListener('close',()=>
{
if(!closed){
closed=true;
if(this.#dialog===dialog){
this.#dialog=null;
}
if(opener.isConnected){
opener.focus({preventScroll:true});
}
}
});
go.focus({preventScroll:true});
}
#close()
{
const dialog=this.#dialog;
if(!dialog){
return;
}
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
this.#Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
this.#dialog=null;
}
#fill(element,template,values)
{
template.split(/(\{(?:site|host)\})/).forEach((part)=>
{
const name=part.match(/^\{(site|host)\}$/)?.[1];
element.append(name?this.#create('strong',values[name]??''):part);
});
}
#create(name,text='')
{
const element=document.createElement(name);
if(text){
element.textContent=text;
}
return element;
}
}
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
let settings=null;
try{
settings=JSON.parse(settingsElement?.textContent??'null');
}catch(error){
console.error('Nastavení odkazů na převzaté články nejde přečíst:',error);
}
if(settings){
Promise.all(DIALOGIC_MODULES.map(importVerified))
.then((modules)=>new ExternalArticleLinks(settings,modules[1].Dialogic))
.catch((error)=>console.error('Odkazy na převzaté články fungují bez okna (jako bez JavaScriptu):',error));
}
