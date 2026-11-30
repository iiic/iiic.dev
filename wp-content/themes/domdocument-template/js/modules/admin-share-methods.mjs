const ATTRIBUTES=Object.freeze({
LIST:'data-ddt-share-methods-list',
INDEX:'data-ddt-share-methods-index',
FIELD:'data-ddt-share-methods-field',
ACTION:'data-ddt-share-methods-action',
SHOW_FOR:'data-ddt-share-methods-show-for',
LABEL:'data-ddt-share-methods-label',
MEDIA_TITLE:'data-ddt-share-methods-media-title',
COLOR_LABEL:'data-ddt-share-methods-color-label',
BASE_LABEL:'data-ddt-share-methods-base-label',
});
const ACTIONS=Object.freeze({UP:'up',DOWN:'down',REMOVE:'remove',ADD:'add',MEDIA:'media'});
const FIELDS=Object.freeze({ID:'id',NAME:'name',ORDER:'order',ICON:'icon'});
const CLASS_NAMES=Object.freeze({
METHOD:'ddt-share-methods-method',
METHOD_NEW:'is-new',
COLOR:'ddt-share-methods-color',
COLOR_EMPTY:'is-empty',
HIDE_IF_JS:'hide-if-js',
});
const STORAGE_KEY='ddt-share-methods-open';
const HEX_COLOR=/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const list=document.querySelector(`[${ATTRIBUTES.LIST}]`);
const fieldOf=function(parent,field)
{
return parent.querySelector(`[${ATTRIBUTES.FIELD}="${field}"]`);
};
const buttonOf=function(parent,action)
{
return parent.querySelector(`button[${ATTRIBUTES.ACTION}="${action}"]`);
};
const sectionsOf=function()
{
return[...list.querySelectorAll(`:scope > .${CLASS_NAMES.METHOD}`)];
};
const updateVisibility=function(section)
{
for(const row of section.querySelectorAll(`[${ATTRIBUTES.SHOW_FOR}]`)){
const[field,values]=row.getAttribute(ATTRIBUTES.SHOW_FOR).split('=');
const control=fieldOf(section,field);
const value=control?.type==='checkbox'?(control.checked?control.value:''):control?.value;
row.hidden=control?!values.split(' ').includes(value):false;
}
};
const updateLabels=function(section)
{
const name=fieldOf(section,FIELDS.NAME)?.value.trim()||fieldOf(section,FIELDS.ID)?.value.trim()||section.getAttribute(ATTRIBUTES.LABEL);
for(const button of section.querySelectorAll(`button[${ATTRIBUTES.ACTION}]`)){
if(!button.hasAttribute(ATTRIBUTES.BASE_LABEL)){
button.setAttribute(ATTRIBUTES.BASE_LABEL,button.getAttribute('aria-label')??button.textContent);
}
button.setAttribute('aria-label',`${button.getAttribute(ATTRIBUTES.BASE_LABEL)}: ${name}`);
}
};
const renumber=function()
{
const sections=sectionsOf();
sections.forEach((section,index)=>{
const order=fieldOf(section,FIELDS.ORDER);
if(order){
order.value=String(index+1);
}
const up=buttonOf(section,ACTIONS.UP);
const down=buttonOf(section,ACTIONS.DOWN);
if(up){
up.disabled=index===0;
}
if(down){
down.disabled=index===sections.length-1;
}
});
};
const moveSection=function(section,action)
{
const sibling=action===ACTIONS.UP?section.previousElementSibling:section.nextElementSibling;
if(!sibling){
return;
}
if(action===ACTIONS.UP){
sibling.before(section);
}else{
sibling.after(section);
}
renumber();
const same=buttonOf(section,action);
(same&&!same.disabled?same:buttonOf(section,action===ACTIONS.UP?ACTIONS.DOWN:ACTIONS.UP))?.focus();
};
const removeSection=function(section)
{
const next=section.nextElementSibling??section.previousElementSibling;
section.remove();
renumber();
(next?.querySelector('summary')??document.querySelector(`button[${ATTRIBUTES.ACTION}="${ACTIONS.ADD}"]`))?.focus();
};
const addColorPicker=function(wrapper)
{
const text=wrapper.querySelector('input[type="text"]');
if(!text||wrapper.querySelector('input[type="color"]')){
return;
}
const picker=document.createElement('input');
picker.type='color';
picker.setAttribute('aria-label',wrapper.getAttribute(ATTRIBUTES.COLOR_LABEL)??'');
const sync=function()
{
const value=text.value.trim();
const isHex=HEX_COLOR.test(value);
if(isHex){
picker.value=value.length===4?'#'+[...value.slice(1)].map((digit)=>digit+digit).join(''):value;
}
picker.classList.toggle(CLASS_NAMES.COLOR_EMPTY,!isHex);
};
sync();
text.addEventListener('input',sync,{passive:true});
picker.addEventListener('input',function()
{
text.value=picker.value;
picker.classList.remove(CLASS_NAMES.COLOR_EMPTY);
},{passive:true});
wrapper.append(picker);
};
const chooseImage=function(button)
{
const input=fieldOf(button.closest('td'),FIELDS.ICON);
const media=window.wp?.media;
if(!input||typeof media!=='function'){
return;
}
const title=button.getAttribute(ATTRIBUTES.MEDIA_TITLE)??'';
const frame=media({title,library:{type:'image'},multiple:false,button:{text:button.textContent}});
frame.on('select',function()
{
const attachment=frame.state().get('selection').first()?.toJSON();
if(attachment?.url){
input.value=attachment.url;
input.dispatchEvent(new Event('input',{bubbles:true}));
}
button.focus();
});
frame.open();
};
const prepareSection=function(section)
{
updateVisibility(section);
updateLabels(section);
for(const wrapper of section.querySelectorAll(`.${CLASS_NAMES.COLOR}`)){
addColorPicker(wrapper);
}
const mediaButton=buttonOf(section,ACTIONS.MEDIA);
if(mediaButton&&typeof window.wp?.media!=='function'){
mediaButton.disabled=true;
}
};
if(list){
const prefix=list.getAttribute(ATTRIBUTES.LIST);
const template=list.querySelector(`:scope > .${CLASS_NAMES.METHOD}.${CLASS_NAMES.METHOD_NEW}`);
template?.remove();
let nextIndex=template?Number(template.getAttribute(ATTRIBUTES.INDEX)):sectionsOf().length;
const addSection=function()
{
if(!template){
return;
}
const index=nextIndex++;
const from=String(template.getAttribute(ATTRIBUTES.INDEX));
const section=template.cloneNode(true);
section.setAttribute(ATTRIBUTES.INDEX,String(index));
section.classList.remove(CLASS_NAMES.HIDE_IF_JS);
section.open=true;
for(const field of section.querySelectorAll('[name]')){
field.name=field.name.replace(`${prefix}[${from}]`,`${prefix}[${index}]`);
}
const idFrom=`-${from}-`;
for(const element of section.querySelectorAll('[id]')){
element.id=element.id.replace(idFrom,`-${index}-`);
}
for(const label of section.querySelectorAll('label[for]')){
label.htmlFor=label.htmlFor.replace(idFrom,`-${index}-`);
}
list.append(section);
prepareSection(section);
renumber();
fieldOf(section,FIELDS.ID)?.focus();
};
list.addEventListener('click',function(event)
{
const button=event.target.closest(`button[${ATTRIBUTES.ACTION}]`);
const section=button?.closest(`.${CLASS_NAMES.METHOD}`);
if(!button||!section){
return;
}
const action=button.getAttribute(ATTRIBUTES.ACTION);
if(action===ACTIONS.UP||action===ACTIONS.DOWN){
moveSection(section,action);
}else if(action===ACTIONS.REMOVE){
removeSection(section);
}else if(action===ACTIONS.MEDIA){
chooseImage(button);
}
});
list.addEventListener('change',function(event)
{
const section=event.target.closest(`.${CLASS_NAMES.METHOD}`);
if(section&&event.target.matches('select, input[type="checkbox"]')){
updateVisibility(section);
}
},{passive:true});
list.addEventListener('input',function(event)
{
const section=event.target.closest(`.${CLASS_NAMES.METHOD}`);
const field=event.target.getAttribute(ATTRIBUTES.FIELD);
if(section&&(field===FIELDS.NAME||field===FIELDS.ID)){
updateLabels(section);
}
},{passive:true});
document.querySelector(`button[${ATTRIBUTES.ACTION}="${ACTIONS.ADD}"]`)?.addEventListener('click',addSection);
try{
const open=JSON.parse(sessionStorage.getItem(STORAGE_KEY)??'[]');
sessionStorage.removeItem(STORAGE_KEY);
for(const id of Array.isArray(open)?open:[]){
const section=document.getElementById(id);
if(section&&section.parentElement===list){
section.open=true;
}
}
}catch{
}
list.closest('form')?.addEventListener('submit',function()
{
try{
sessionStorage.setItem(STORAGE_KEY,JSON.stringify(sectionsOf().filter((section)=>section.open&&section.id).map((section)=>section.id)));
}catch{
}
},{passive:true});
sectionsOf().forEach(prepareSection);
renumber();
}
