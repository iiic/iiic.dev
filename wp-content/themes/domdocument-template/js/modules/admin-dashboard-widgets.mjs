const SETTINGS_ELEMENT_ID='ddt-nastenka-nastaveni';
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
const settings=settingsElement?JSON.parse(settingsElement.textContent??''):null;
if(settings){
const adminBarItem=document.querySelector(settings.adminBarItem);
const adminBarLink=document.querySelector(settings.adminBarLink);
const startButtons=[...document.querySelectorAll('['+settings.attributes.start+']')];
const runningNotices=[...document.querySelectorAll('['+settings.attributes.running+']')];
const finishedNotices=[...document.querySelectorAll('['+settings.attributes.finished+']')];
if(adminBarLink instanceof HTMLAnchorElement){
for(const button of startButtons){
button.addEventListener('click',(event)=>
{
if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey){
return;
}
event.preventDefault();
adminBarLink.click();
});
}
}
if(adminBarItem){
let running=adminBarItem.classList.contains(settings.runningClass);
const render=function()
{
for(const notice of runningNotices){
notice.hidden=!running;
}
for(const button of startButtons){
button.hidden=running;
}
};
new MutationObserver(()=>
{
const now=adminBarItem.classList.contains(settings.runningClass);
if(now===running){
return;
}
running=now;
render();
if(!running){
for(const notice of finishedNotices){
notice.hidden=false;
}
}
}).observe(adminBarItem,{attributes:true,attributeFilter:['class']});
render();
}
}
