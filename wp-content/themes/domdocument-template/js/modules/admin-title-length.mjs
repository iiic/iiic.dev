const SETTINGS_ID='ddt-delka-titulku-nastaveni';
const METER_CLASS='ddt-title-length';
const THUMB_CLASS=METER_CLASS+'__thumb';
const PLACE_ATTRIBUTE='data-place';
const OVER_ATTRIBUTE='data-over';
const POSITION_PROPERTY='--ddt-title-length-position';
const LIMIT_PROPERTY='--ddt-title-length-limit';
const PLACES={
PANEL:'panel',
RENAME:'rename',
QUICK_EDIT:'quick-edit',
CLASSIC:'classic',
};
const EDITOR_STORE='core/editor';
const PANEL_HEADER='.editor-post-card-panel__header';
const RENAME_INPUT='.editor-action-modal__rename-post input[type="text"]';
const QUICK_EDIT_INPUT='#the-list .quick-edit-row input[name="post_title"]';
const QUICK_EDIT_ROW_ID=/^edit-(\d+)$/;
const CLASSIC_INPUT='#titlewrap > input#title';
const CLASSIC_POST_ID='post_ID';
const TEXTURIZE=[
[/\.\.\./g,'…'],
[/``/g,'“'],
[/''/g,'”'],
[/ \(tm\)/g,' ™'],
[/---/g,'—'],
[/(?<!xn)--/g,'–'],
];
const TAG=/<\/?[a-z!][^>]*>/gi;
const settings=readSettings();
if(settings){
if(window._wpLoadBlockEditor&&window.wp?.data){
window._wpLoadBlockEditor.then(()=>watch(window.wp.data));
}else{
watch(null);
}
}
function readSettings()
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return Number.isInteger(data?.max)&&Number.isInteger(data?.scale)&&data?.texts?data:null;
}catch{
return null;
}
}
function watch(data)
{
const shown=new WeakMap();
let frame=0;
let lastTitle=null;
const schedule=()=>{
if(!frame){
frame=window.requestAnimationFrame(sync);
}
};
if(data){
data.subscribe(()=>{
const title=data.select(EDITOR_STORE).getEditedPostAttribute('title');
if(title!==lastTitle){
lastTitle=title;
schedule();
}
});
}
document.addEventListener('input',(event)=>{
if(event.target instanceof HTMLInputElement&&event.target.matches([RENAME_INPUT,QUICK_EDIT_INPUT,CLASSIC_INPUT].join(', '))){
schedule();
}
},true);
new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});
schedule();
function sync()
{
frame=0;
const postId=data?data.select(EDITOR_STORE).getCurrentPostId():null;
if(data){
const title=data.select(EDITOR_STORE).getEditedPostAttribute('title')??'';
for(const header of document.querySelectorAll(PANEL_HEADER)){
place(header,PLACES.PANEL,title,postId);
}
}
for(const input of document.querySelectorAll(RENAME_INPUT)){
place(input,PLACES.RENAME,input.value,postId);
}
for(const input of document.querySelectorAll(QUICK_EDIT_INPUT)){
const rowId=QUICK_EDIT_ROW_ID.exec(input.closest('tr')?.id??'');
place(input.closest('label')??input,PLACES.QUICK_EDIT,input.value,rowId?Number(rowId[1]):null);
}
for(const input of document.querySelectorAll(CLASSIC_INPUT)){
const classicPostId=Number(document.getElementById(CLASSIC_POST_ID)?.value);
place(input.parentElement,PLACES.CLASSIC,input.value,Number.isInteger(classicPostId)&&classicPostId>0?classicPostId:null);
}
}
function place(anchor,where,postTitle,postId)
{
let meter=anchor.nextElementSibling;
const title=documentTitle(postTitle,postId);
if(meter?.classList.contains(METER_CLASS)){
if(shown.get(meter)!==title){
update(meter,title,postId);
}
return;
}
meter=createMeter(where);
update(meter,title,postId);
anchor.after(meter);
}
function update(meter,title,postId)
{
shown.set(meter,title);
const length=title.length;
const over=length>settings.max;
meter.style.setProperty(POSITION_PROPERTY,(Math.min(length/settings.scale,1)*100)+'%');
meter.toggleAttribute(OVER_ATTRIBUTE,over);
meter.setAttribute('aria-valuenow',String(length));
meter.setAttribute('aria-valuemax',String(Math.max(settings.scale,length)));
meter.setAttribute('aria-valuetext',format(settings.texts.value,length,settings.max));
meter.title=[
isFrontPage(postId)?settings.texts.frontPage:null,
format(over?settings.texts.over:settings.texts.within,length,settings.max,length-settings.max),
format(settings.texts.title,title),
].filter(Boolean).join('\n');
}
}
function createMeter(where)
{
const meter=document.createElement('div');
meter.className=METER_CLASS;
meter.setAttribute(PLACE_ATTRIBUTE,where);
meter.setAttribute('role','meter');
meter.setAttribute('aria-label',settings.texts.label);
meter.setAttribute('aria-valuemin','0');
meter.style.setProperty(LIMIT_PROPERTY,(Math.min(settings.max/settings.scale,1)*100)+'%');
const thumb=document.createElement('span');
thumb.className=THUMB_CLASS;
meter.append(thumb);
return meter;
}
function documentTitle(postTitle,postId)
{
if(isFrontPage(postId)){
return settings.frontPage.title;
}
let title=String(postTitle??'').trim();
for(const[pattern,replacement]of TEXTURIZE){
title=title.replace(pattern,replacement);
}
title=title.replace(TAG,'');
return title===''?settings.untitled:settings.before+title+settings.after;
}
function isFrontPage(postId)
{
return postId!==null&&settings.frontPage?.id===postId;
}
function format(text,...values)
{
return String(text).replace(/%(\d+)\$s/g,(match,index)=>String(values[index-1]??match));
}
