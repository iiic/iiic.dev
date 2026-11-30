async function resetCssStyleSheets(
cookie=null,
actionType='changed'
)
{
let useNakedStyle=false;
if(!cookie){
cookie=await cookieStore.get('stylesheets');
}
if(cookie&&actionType==='deleted'){
const allStyleLinkElements=document.querySelectorAll('link[rel~=stylesheet]');
if(allStyleLinkElements){
allStyleLinkElements.forEach(function(link)
{
if(link.hasAttribute('data-alternate')){
link.rel='alternate stylesheet';
link.removeAttribute('data-alternate');
}
if(link.hasAttribute('data-title')){
link.title=link.getAttribute('data-title')??'';
link.removeAttribute('data-title');
}
if(link.hasAttribute('data-media')){
link.media=link.getAttribute('data-media')??'';
link.removeAttribute('data-media');
}
link.disabled=link.rel.match('alternate')?true:false;
});
}
return;
}else if(!cookie||!cookie.value){
return;
}
const styles=JSON.parse(cookie.value);
Object.keys(styles).forEach(function(path)
{
if(path===''&&styles[path].disabled===false){
useNakedStyle=true;
}
const link=document.querySelector(`link[rel~=stylesheet][href*="${path}"]`);
if(link){
const isAlternate=link.rel.includes('alternate');
link.disabled=styles[path].disabled;
if(link.disabled){
if(link.hasAttribute('data-alternate')){
link.rel='alternate stylesheet';
link.removeAttribute('data-alternate');
}
if(link.hasAttribute('data-title')){
link.title=link.getAttribute('data-title')??'';
link.removeAttribute('data-title');
}
if(link.hasAttribute('data-media')){
link.media=link.getAttribute('data-media')??'';
link.removeAttribute('data-media');
}
}else{
if(isAlternate){
link.setAttribute('data-alternate','');
link.rel='stylesheet';
}
if(link.title){
link.setAttribute('data-title',link.title);
link.removeAttribute('title');
}
if(link.media){
if(window.matchMedia(link.media).matches){
if(link.hasAttribute('data-title')){
link.title=link.getAttribute('data-title')??'';
link.removeAttribute('data-title');
}
}else{
link.setAttribute('data-media',link.media);
link.removeAttribute('media');
}
}
}
}
});
const persistentStyleSheets=document.querySelectorAll('link[rel=stylesheet]:not([title])');
if(!persistentStyleSheets){
return;
}
persistentStyleSheets.forEach(function(link)
{
link.disabled=useNakedStyle;
});
}
resetCssStyleSheets();
cookieStore.addEventListener('change',function(event)
{
const possibleChangedCookie=event.changed.find(cookie=>cookie.name==='stylesheets');
let possibleDeletedCookie=event.deleted.find(cookie=>cookie.name==='stylesheets');
if(possibleChangedCookie){
if(possibleChangedCookie.value===''){
possibleDeletedCookie=true;
}else if(possibleChangedCookie.value){
return resetCssStyleSheets(possibleChangedCookie,'changed');
}
}
if(possibleDeletedCookie){
return resetCssStyleSheets((possibleDeletedCookie),'deleted');
}
});
