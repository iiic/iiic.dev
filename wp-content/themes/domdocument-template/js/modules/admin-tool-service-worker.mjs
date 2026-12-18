const SETTINGS_ELEMENT_ID='ddt-service-worker-admin-settings';
const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
let settings={};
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
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
if(classNames.length){
node.className=classNames.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
let dialogicPromise=null;
const getDialogic=function()
{
dialogicPromise??=Promise.all(DIALOGIC_MODULES.map(importVerified)).then((modules)=>modules[1].Dialogic);
dialogicPromise.catch(()=>
{
dialogicPromise=null;
});
return dialogicPromise;
};
const confirmDialog=async function(title,message,confirmLabel)
{
const Dialogic=await getDialogic();
return new Promise((resolve)=>
{
const form=element('form');
const confirmButton=element('button',[settings.classes.button,settings.classes.buttonPrimary],[confirmLabel]);
confirmButton.type='submit';
confirmButton.value=CONFIRM_VALUE;
const cancelButton=element('button',[settings.classes.button],[text('cancel')]);
cancelButton.type='submit';
cancelButton.value='';
form.append(element('p',[],[message]),element('p',[settings.classes.dialogButtons],[confirmButton,cancelButton]));
const{scrollX,scrollY}=window;
const dialog=new Dialogic(title,{requireInteraction:true,silent:true,vibrate:0},settings.dialogicSettingsId);
if(window.scrollX!==scrollX||window.scrollY!==scrollY){
window.scrollTo(scrollX,scrollY);
}
(document.getElementById(dialog.getAttribute('aria-describedby')??'')??dialog).append(form);
let answered=false;
const answer=(confirmed)=>
{
if(answered){
return;
}
answered=true;
resolve(confirmed);
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
};
form.addEventListener('submit',(event)=>
{
event.preventDefault();
answer(event.submitter instanceof HTMLButtonElement&&event.submitter.value===CONFIRM_VALUE);
});
dialog.addEventListener('close',()=>answer(false));
cancelButton.focus({preventScroll:true});
});
};
const startRuleForm=function(form)
{
const checkedValue=(name)=>form.querySelector(`input[name="${CSS.escape(name)}"]:checked`)?.value??'';
const update=()=>
{
const friendly=checkedValue(settings.fields.source)===settings.values.friendlyImages;
const networkOnly=checkedValue(settings.fields.strategy)===settings.values.networkOnly;
form.querySelectorAll(`[${settings.attributes.patterns}]`).forEach((row)=>
{
row.hidden=friendly;
});
form.querySelectorAll(`[${settings.attributes.storing}]`).forEach((row)=>
{
row.hidden=networkOnly;
});
};
form.addEventListener('change',update);
update();
};
const confirmed=new WeakSet();
document.addEventListener('submit',async(event)=>
{
const form=event.target;
const action=form instanceof HTMLFormElement?form.getAttribute(settings.attributes?.confirm??''):null;
if(!action||confirmed.has(form)){
return;
}
event.preventDefault();
let answer=false;
try{
answer=await confirmDialog(text('deleteTitle'),text('delete',form.getAttribute(settings.attributes.rule)??''),text('deleteButton'));
}catch(error){
console.error(error);
form.after(element('div',[settings.classes.notice,settings.classes.noticeError,settings.classes.inline],[element('p',[],[text('dialogsUnavailable')])]));
return;
}
if(answer){
confirmed.add(form);
form.requestSubmit();
}
});
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
settings=JSON.parse(settingsElement.textContent??'{}');
const form=document.getElementById(settings.formId)?.querySelector('form');
if(form instanceof HTMLFormElement){
startRuleForm(form);
}
}
