const settingsElement=document.getElementById('multiple-images-settings');
const settings=settingsElement?JSON.parse(settingsElement.text):null;
const rootElement=document.getElementById(settings.rootElementId);
const addElement=rootElement.querySelector('.add');
const loadingElement=rootElement.querySelector('.loading');
const removeElement=rootElement.querySelector('.remove');
const inputElement=rootElement.querySelector('input');
const canvasElement=rootElement.querySelector('.canvas');
let frame=null;
loadingElement.hidden=true;
addElement.hidden=false;
const pictureElement=function(picture)
{
const sizes=['medium','thumbnail','full'].map((name)=>picture.sizes?.[name]).filter(Boolean);
const img=document.createElement('IMG');
img.src=sizes[0]?.url??picture.url;
img.alt=picture.alt||picture.title||'';
img.width=254;
img.setAttribute('loading','lazy');
img.setAttribute('class','attachment-266x266 size-266x266');
if(sizes.length>1){
img.setAttribute('sizes','(max-width: 254px) 100vw, 254px');
img.setAttribute('srcset',sizes.map(({url,width})=>url+' '+width+'w').join(', '));
}
return img;
};
addElement.addEventListener('click',function(event)
{
event.preventDefault();
event.stopPropagation();
if(frame){
frame.open();
return;
}
frame=wp.media.frames.file_frame=wp.media({
title:settings.frameTitle,
button:{
text:settings.frameButtonText
},
library:{
type:'image'
},
multiple:'add'
});
frame.on('select',function()
{
const pictures=frame.state().get('selection').toJSON().filter(({type})=>type==='image');
if(!pictures.length){
return;
}
removeElement.hidden=false;
addElement.textContent=pictures.length===1?settings.changeThisImage:settings.changeThoseImages;
inputElement.value=pictures.map(({id})=>id).join();
canvasElement.replaceChildren(...pictures.map(pictureElement));
});
frame.on('open',function()
{
const selection=frame.state().get('selection');
const attachments=inputElement.value.split(',').filter(Boolean).map((id)=>wp.media.attachment(Number(id)));
attachments.forEach((attachment)=>attachment.fetch());
selection.reset(attachments);
});
frame.open();
},{
capture:false,
once:false,
passive:false,
});
removeElement.addEventListener('click',function(event)
{
event.preventDefault();
event.stopPropagation();
const removeElement=event.target;
while(canvasElement.firstChild){
canvasElement.removeChild(canvasElement.lastChild);
}
inputElement.value='';
addElement.textContent=settings.addImages;
removeElement.hidden=true;
},{
capture:false,
once:false,
passive:false,
});
