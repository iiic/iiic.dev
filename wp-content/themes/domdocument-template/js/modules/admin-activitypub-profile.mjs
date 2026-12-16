const ATTRIBUTE='data-ddt-activitypub-image';
const PARTS=Object.freeze({
PREVIEW:ATTRIBUTE+'-preview',
CHOOSE:ATTRIBUTE+'-choose',
REMOVE:ATTRIBUTE+'-remove',
MESSAGE:ATTRIBUTE+'-message',
TYPES:ATTRIBUTE+'-types',
INVALID:ATTRIBUTE+'-invalid',
TITLE:ATTRIBUTE+'-title',
});
const setPreview=function(wrapper,url)
{
const preview=wrapper.querySelector(`[${PARTS.PREVIEW}]`);
if(!preview){
return;
}
preview.replaceChildren();
if(url){
const image=document.createElement('img');
image.src=url;
image.alt='';
image.height=Number(preview.getAttribute(PARTS.PREVIEW))||64;
image.decoding='async';
preview.append(image);
}
};
const prepare=function(wrapper)
{
const input=wrapper.querySelector('input');
const choose=wrapper.querySelector(`[${PARTS.CHOOSE}]`);
const remove=wrapper.querySelector(`[${PARTS.REMOVE}]`);
const message=wrapper.querySelector(`[${PARTS.MESSAGE}]`);
if(!input||!choose||!remove){
return;
}
if(input.id&&choose.id){
document.querySelector(`label[for="${CSS.escape(input.id)}"]`)?.setAttribute('for',choose.id);
}
const types=(wrapper.getAttribute(PARTS.TYPES)??'').split(' ').filter(Boolean);
let frame=null;
choose.addEventListener('click',function()
{
const media=window.wp?.media;
if(typeof media!=='function'){
return;
}
if(!frame){
frame=media({
title:choose.getAttribute(PARTS.TITLE)??choose.textContent,
library:{type:'image'},
multiple:false,
button:{text:choose.textContent},
});
frame.on('open',function()
{
const id=Number(input.value);
const selection=frame.state().get('selection');
selection.reset(id>0?[media.attachment(id)]:[]);
});
frame.on('select',function()
{
const attachment=frame.state().get('selection').first()?.toJSON();
if(!attachment?.id){
return;
}
if(types.length&&!types.includes(attachment.mime)){
if(message){
message.textContent=' '+(wrapper.getAttribute(PARTS.INVALID)??'');
}
choose.focus();
return;
}
input.value=String(attachment.id);
setPreview(wrapper,attachment.sizes?.medium?.url??attachment.url??'');
remove.hidden=false;
if(message){
message.textContent='';
}
choose.focus();
});
}
frame.open();
});
remove.addEventListener('click',function()
{
input.value='0';
setPreview(wrapper,'');
remove.hidden=true;
if(message){
message.textContent='';
}
choose.focus();
});
};
const FIELDS_ATTRIBUTE='data-ddt-activitypub-fields';
const FIELDS_TOKENS=Object.freeze({
INDEX:'{index}',
NUMBER:'{number}',
});
const FIRST_FIELD_NUMBER=2;
const isBlankRow=function(row)
{
return[...row.querySelectorAll('input')].every((input)=>input.value.trim()==='');
};
const prepareFields=function(wrapper)
{
const template=wrapper.querySelector('template');
if(!template){
return;
}
const addRow=function(index)
{
const fragment=template.content.cloneNode(true);
for(const input of fragment.querySelectorAll('input')){
input.name=input.name.replace(FIELDS_TOKENS.INDEX,String(index));
input.setAttribute('aria-label',(input.getAttribute('aria-label')??'').replace(FIELDS_TOKENS.NUMBER,String(index+FIRST_FIELD_NUMBER)));
}
template.before(fragment);
};
const update=function()
{
const rows=[...wrapper.querySelectorAll(':scope > p')];
while(rows.length>1&&isBlankRow(rows.at(-1))&&isBlankRow(rows.at(-2))&&!rows.at(-1).contains(document.activeElement)){
rows.pop().remove();
}
if(!rows.length||!isBlankRow(rows.at(-1))){
addRow(rows.length);
}
};
wrapper.addEventListener('input',update);
update();
};
for(const wrapper of document.querySelectorAll(`[${ATTRIBUTE}]`)){
prepare((wrapper));
}
for(const wrapper of document.querySelectorAll(`[${FIELDS_ATTRIBUTE}]`)){
prepareFields((wrapper));
}
