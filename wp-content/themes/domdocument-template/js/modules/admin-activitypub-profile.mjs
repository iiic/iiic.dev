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
for(const wrapper of document.querySelectorAll(`[${ATTRIBUTE}]`)){
prepare((wrapper));
}
