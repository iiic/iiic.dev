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
addElement.addEventListener('click',function(event)
{
event.preventDefault();
event.stopPropagation();
const addElement=event.target;
if(frame){
frame.open();
return true;
}
frame=wp.media.frames.file_frame=wp.media({
title:settings.frameTitle,
button:{
text:settings.frameButtonText
},
multiple:true
});
frame.open();
frame.on('select',function()
{
const pictures={};
frame.state().get('selection').map(
function({attributes:picture})
{
const img=document.createElement('IMG');
img.src=picture.sizes.medium.url;
img.alt=picture.alt;
img.width=254;
img.setAttribute('sizes','(max-width: 254px) 100vw, 254px');
img.setAttribute('loading','lazy');
img.setAttribute('class','attachment-266x266 size-266x266');
img.setAttribute('srcset',
picture.sizes.medium.url+' '+picture.sizes.medium.width+'w '
+picture.sizes.thumbnail.url+' '+picture.sizes.thumbnail.width+'w '
+picture.sizes.full.url+' '+picture.sizes.full.width+'w'
);
pictures[picture.id]=img;
});
const keys=Object.keys(pictures);
if(keys.length){
removeElement.hidden=false;
addElement.textContent=keys.length===1?settings.changeThisImage:settings.changeThoseImages;
inputElement.value=keys.join();
while(canvasElement.firstChild){
canvasElement.removeChild(canvasElement.lastChild);
}
keys.forEach(function(key)
{
canvasElement.appendChild(pictures[key]);
});
}
});
frame.on('open',function()
{
const selection=frame.state().get('selection');
if(inputElement&&inputElement.value){
inputElement.value.split(',').forEach(function(id)
{
selection.add(wp.media.attachment(id));
});
}
});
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
