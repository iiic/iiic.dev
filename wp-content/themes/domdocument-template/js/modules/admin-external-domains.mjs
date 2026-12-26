const SETTINGS_ELEMENT_ID='ddt-cizi-domeny-nastaveni';
const META_BOX_WAIT=250;
const META_BOX_WAIT_LIMIT=40;
const STATUS_DELAY=100;
const SIDEBAR_DELAY=300;
const settings=(()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return data?.attributes&&data?.texts&&data?.actions?data:null;
}catch{
return null;
}
})();
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const parseElement=(html)=>new DOMParser().parseFromString(html,'text/html').body.firstElementChild;
const request=async function(action,nonce,params={},method='GET')
{
const body=new URLSearchParams({action,[settings.nonceField]:nonce,...params});
const response=method==='GET'
?await fetch(settings.ajaxUrl+'?'+body.toString(),{credentials:'same-origin'})
:await fetch(settings.ajaxUrl,{method:'POST',body,credentials:'same-origin'});
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new Error(data?.data?.message??text('requestFailed',response.status));
}
return data.data;
};
const currentBox=()=>document.querySelector(`[${settings.attributes.box}]`);
const summaryOf=function(box)
{
try{
const summary=JSON.parse(box?.getAttribute(settings.attributes.summary)??'null');
return summary&&typeof summary==='object'?summary:null;
}catch{
return null;
}
};
const replaceBox=function(html)
{
const replacement=parseElement(html);
const box=currentBox();
if(!box||!(replacement instanceof HTMLElement)||!replacement.hasAttribute(settings.attributes.box)){
return null;
}
box.replaceWith(replacement);
return replacement;
};
const setStatus=function(box,message)
{
const status=box?.querySelector('.'+settings.classes.status);
if(status){
status.textContent='';
setTimeout(()=>{status.textContent=message;},STATUS_DELAY);
}
};
const notices=()=>(settings.blockEditor&&window.wp?.data?wp.data.dispatch('core/notices'):null);
const isVisible=(node)=>!!node&&(node.checkVisibility?.()??node.getClientRects().length>0);
const showBox=async function()
{
let postbox=document.getElementById(settings.metaBoxId);
if(!isVisible(postbox)){
wp.data.dispatch('core/edit-post')?.openGeneralSidebar?.('edit-post/document');
await new Promise((resolve)=>setTimeout(resolve,SIDEBAR_DELAY));
postbox=document.getElementById(settings.metaBoxId);
}
if(!postbox){
return;
}
if(postbox.classList.contains('closed')){
postbox.querySelector('.handlediv')?.click();
}
postbox.scrollIntoView({behavior:'smooth',block:'start'});
const target=postbox.querySelector(`[${settings.attributes.box}]`)??postbox;
target.setAttribute('tabindex','-1');
target.focus({preventScroll:true});
};
const updateNotice=function(summary)
{
const store=notices();
if(!store){
return;
}
const blocked=summary?.[settings.states.blocked]??[];
if(!blocked.length){
store.removeNotice(settings.noticeId);
return;
}
store.createWarningNotice(text('blocked',blocked.join(', ')),{
id:settings.noticeId,
isDismissible:true,
actions:[{label:text('show'),onClick:showBox}],
});
};
let changing=false;
const change=async function(button)
{
const box=button.closest(`[${settings.attributes.box}]`);
if(changing||!box){
return;
}
changing=true;
const value=button.getAttribute(settings.attributes.value)??'';
const params={
[settings.fields.operation]:button.getAttribute(settings.attributes.action)??'',
[settings.fields.type]:button.getAttribute(settings.attributes.type)??'',
[settings.fields.value]:value,
[settings.fields.list]:button.getAttribute(settings.attributes.list)??'',
[settings.fields.postId]:box.getAttribute(settings.attributes.box)??String(settings.postId),
};
const buttons=[...box.querySelectorAll(`button[${settings.attributes.action}]`)];
buttons.forEach((item)=>{item.disabled=true;});
box.setAttribute('aria-busy','true');
setStatus(box,text('working'));
try{
const data=await request(settings.actions.change,settings.nonces.change,params,'POST');
const message=String(data.message??'');
const replaced=data.html?replaceBox(String(data.html)):null;
const current=replaced??box;
setStatus(current,message);
if(replaced){
const next=[...replaced.querySelectorAll(`button[${settings.attributes.action}]`)].find((item)=>item.getAttribute(settings.attributes.value)===value);
const status=replaced.querySelector('.'+settings.classes.status);
status?.setAttribute('tabindex','-1');
(next??status)?.focus();
}
notices()?.createSuccessNotice(message,{type:'snackbar'});
updateNotice(summaryOf(current));
}catch(error){
setStatus(box,error.message);
notices()?.createWarningNotice(error.message,{type:'snackbar'});
}finally{
buttons.forEach((item)=>{item.disabled=false;});
box.removeAttribute('aria-busy');
changing=false;
}
};
class EditorWatcher{
#request=0;
constructor()
{
updateNotice(summaryOf(currentBox()));
let wasSaving=false;
wp.data.subscribe(()=>
{
const editor=wp.data.select('core/editor');
if(!editor){
return;
}
const saving=editor.isSavingPost()&&!editor.isAutosavingPost();
if(wasSaving&&!saving&&editor.didPostSaveRequestSucceed()){
this.#afterSave(editor.getCurrentPostId());
}
wasSaving=saving;
});
}
async #afterSave(postId)
{
const current=++this.#request;
for(let attempt=0;attempt<META_BOX_WAIT_LIMIT;attempt++){
await new Promise((resolve)=>setTimeout(resolve,META_BOX_WAIT));
if(current!==this.#request){
return;
}
if(!wp.data.select('core/edit-post')?.isSavingMetaBoxes?.()){
break;
}
}
await this.#refresh(postId||settings.postId,current);
}
async #refresh(postId,current)
{
const box=currentBox();
if(!box||!postId){
return;
}
const before=summaryOf(box);
box.setAttribute('aria-busy','true');
try{
const data=await request(settings.actions.report,settings.nonces.report,{[settings.fields.postId]:String(postId)});
if(current!==this.#request){
return;
}
const after=summaryOf(replaceBox(String(data.html??'')));
updateNotice(after);
const known=new Set(Object.values(before??{}).flat());
const fresh=(after?.[settings.states.unknown]??[]).filter((host)=>!known.has(host));
if(fresh.length){
notices()?.createInfoNotice(text('newUnknown',fresh.join(', ')),{type:'snackbar'});
}
}catch(error){
notices()?.createWarningNotice(error.message,{type:'snackbar'});
}finally{
box.removeAttribute('aria-busy');
}
}
}
if(settings){
if(settings.nonces?.change){
document.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest(`button[${settings.attributes.action}]`):null;
if(button instanceof HTMLButtonElement&&button.closest(`[${settings.attributes.box}]`)){
event.preventDefault();
change(button);
}
});
}
if(settings.blockEditor&&window.wp?.data){
new EditorWatcher();
}
}
