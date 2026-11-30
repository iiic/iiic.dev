const SETTINGS_ELEMENT_ID='ddt-ikonky-odkazu-nastaveni';
const CELL_ATTRIBUTE='data-ddt-link-icons';
const SHOW_SECTION_ID='ddt-ikonka-odkazu';
const PRIVATE_SECTION_SELECTOR='#misc-publishing-actions .misc-pub-private';
const CLASS_NAMES=Object.freeze({
IMAGE:'ddt-link-icons-image',
INFO:'ddt-link-icons-info',
STATUS:'ddt-link-icons-status',
ERROR:'ddt-link-icons-error',
ROW_ACTION:'ddt_link_icons',
ROW_ACTIONS:'row-actions',
ROW_TITLE:'row-title',
BUTTON_LINK:'button-link',
SPINNER:'spinner',
SPINNER_ACTIVE:'is-active',
SCREEN_READER_TEXT:'screen-reader-text',
});
const STATE_IDLE='idle';
let settings={};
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
node.append(...content);
return node;
};
const ajax=async function(action,linkId,post)
{
const body=new URLSearchParams({action,[settings.fields.nonce]:settings.nonce,[settings.fields.linkId]:linkId});
const response=await fetch(post?settings.ajaxUrl:settings.ajaxUrl+'?'+body,post?{method:'POST',body,credentials:'same-origin'}:{credentials:'same-origin',cache:'no-store'});
const data=await response.json().catch(()=>null);
if(!response.ok||!data?.success){
throw new Error(data?.data?.message||String(response.status));
}
return data.data;
};
class LinkIconsRow
{
#linkId;
#cell;
#button;
#status;
#running=false;
#timer=null;
constructor(cell)
{
this.#cell=cell;
this.#linkId=cell.getAttribute(CELL_ATTRIBUTE);
this.#status=cell.querySelector('.'+CLASS_NAMES.STATUS);
const row=cell.closest('tr');
const actions=row?.querySelector('.'+CLASS_NAMES.ROW_ACTIONS);
if(!actions){
return;
}
this.#button=element('button',[CLASS_NAMES.BUTTON_LINK],[text('action')]);
this.#button.type='button';
const name=row.querySelector('.'+CLASS_NAMES.ROW_TITLE)?.textContent.trim()??'';
if(name!==''){
this.#button.setAttribute('aria-label',text('actionLabel',name));
}
this.#button.addEventListener('click',()=>this.#start());
actions.lastElementChild?.append(' | ');
actions.append(element('span',[CLASS_NAMES.ROW_ACTION],[this.#button]));
const startedAt=settings.running?.[this.#linkId];
if(startedAt){
this.#render({running:true,startedAt});
this.#schedule();
}
}
async #start()
{
if(this.#running){
return;
}
if(settings.problem){
this.#message(settings.problem,false);
return;
}
this.#render({running:true,startedAt:Date.now()});
try{
this.#render(await ajax(settings.actions.start,this.#linkId,true));
if(this.#running){
this.#schedule();
}
}catch(error){
this.#render({running:false,state:STATE_IDLE});
this.#message(text('requestFailed',error.message),false);
}
}
#schedule(delay=settings.pollInterval)
{
clearTimeout(this.#timer);
this.#timer=setTimeout(()=>this.#poll(),delay);
}
async #poll()
{
try{
const status=await ajax(settings.actions.status,this.#linkId,false);
this.#render(status);
if(status.running){
this.#schedule();
}
}catch(error){
this.#message(text('requestFailed',error.message),false);
this.#schedule(settings.pollInterval*3);
}
}
#render(status)
{
this.#running=Boolean(status?.running);
this.#button.textContent=text(this.#running?'actionRunning':'action');
if(this.#running){
this.#button.setAttribute('aria-disabled','true');
const seconds=status.startedAt?Math.max(0,Math.round((Date.now()-status.startedAt)/1000)):0;
this.#status?.classList.remove(CLASS_NAMES.ERROR);
this.#status?.replaceChildren(element('span',[CLASS_NAMES.SPINNER,CLASS_NAMES.SPINNER_ACTIVE]),text('running',seconds));
return;
}
this.#button.removeAttribute('aria-disabled');
if(!status||status.state===STATE_IDLE){
return;
}
if(status.column){
this.#renderColumn(status.column);
}
this.#message(status.message??'',Boolean(status.ok));
}
#message(message,ok)
{
this.#status?.classList.toggle(CLASS_NAMES.ERROR,!ok);
this.#status?.replaceChildren(message);
}
#renderColumn(column)
{
const image=this.#cell.querySelector('.'+CLASS_NAMES.IMAGE);
if(image){
if(column.image){
const img=element('img');
img.src=column.image.src;
if(column.image.srcset){
img.srcset=column.image.srcset;
img.sizes=column.image.sizes;
}
img.width=Number(column.image.width);
img.height=Number(column.image.height);
img.alt='';
img.title=column.title??'';
img.decoding='async';
image.replaceChildren(img);
}else{
const dash=element('span',[],['—']);
dash.setAttribute('aria-hidden','true');
image.replaceChildren(dash,element('span',[CLASS_NAMES.SCREEN_READER_TEXT],[column.empty??'']));
}
}
this.#cell.querySelector('.'+CLASS_NAMES.INFO)?.replaceChildren(...(column.info??[]).map((line)=>element('span',[],[String(line)])));
}
}
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
settings=JSON.parse(settingsElement.textContent);
}catch{
settings=null;
}
if(settings){
for(const cell of document.querySelectorAll('['+CELL_ATTRIBUTE+']')){
new LinkIconsRow(cell);
}
}
}
const showSection=document.getElementById(SHOW_SECTION_ID);
const privateSection=document.querySelector(PRIVATE_SECTION_SELECTOR);
if(showSection&&privateSection){
privateSection.after(showSection);
}
