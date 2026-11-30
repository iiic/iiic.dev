const scrollButtonElement=document.getElementById('scroll-to-top');
if(scrollButtonElement){
window.addEventListener('scroll',function()
{
scrollButtonElement.hidden=(this.scrollY<400)?true:false;
});
}
const printButtonElement=document.getElementById('print');
if(printButtonElement){
printButtonElement.addEventListener('click',function()
{
window.print();
},{
capture:false,
once:false,
passive:true,
});
printButtonElement.disabled=false;
}
const headerInnerElement=document.querySelector('body>header .★');
const mq=window.matchMedia('(min-width: 992px)');
if(headerInnerElement&&mq.matches
&&(!navigator.userAgentData||(navigator.userAgentData&&!navigator.userAgentData.mobile))
){
const RESIZE_SQUARE_SIZE=16;
const BOTTOM_BORDER_SIZE=RESIZE_SQUARE_SIZE;
const RESIZE_POSSIBLE_CLASS_NAME='resize';
const RESIZING_CLASS_NAME='resizing';
const MIN_LAYOUT_HEIGHT=800;
const COOKIE_SUFFIX='; path=/; SameSite=Strict';
const menuElement=document.getElementById('menu');
if(menuElement){
menuElement.addEventListener('mouseenter',function()
{
menuElement.parentNode.style.overflow='visible';
});
menuElement.addEventListener('mouseleave',function()
{
menuElement.parentNode.style.overflow='hidden';
});
}
const widthCssRules=[];
[...document.styleSheets].forEach(function(cssss)
{
let rules=[];
try{
rules=cssss.cssRules;
}catch{}
[...rules].filter(
({selectorText})=>selectorText==='.★'
).forEach((rule)=>
{
widthCssRules.push(rule);
});
});
const removeResizeVisualization=()=>
{
document.body.classList.remove(RESIZING_CLASS_NAME);
}
headerInnerElement.parentElement.classList.add(RESIZE_POSSIBLE_CLASS_NAME);
widthCssRules.forEach(function({style:cssStyleDeclaration})
{
cssStyleDeclaration.setProperty('min-width',MIN_LAYOUT_HEIGHT+'px');
});
headerInnerElement.addEventListener('mousedown',function(event)
{
if(
event.offsetX>event.target.offsetWidth-RESIZE_SQUARE_SIZE
&&(
event.offsetY<event.target.offsetHeight-BOTTOM_BORDER_SIZE
&&event.offsetY+BOTTOM_BORDER_SIZE+RESIZE_SQUARE_SIZE>event.target.offsetHeight
)
){
document.body.classList.add(RESIZING_CLASS_NAME);
}
});
document.body.addEventListener('mouseup',removeResizeVisualization);
window.addEventListener('blur',removeResizeVisualization);
const observer=new MutationObserver(function(mutations)
{
mutations.filter(
({attributeName})=>attributeName==='style'
).forEach(function({target:htmlElement})
{
const width=htmlElement.style.width;
if(parseInt(width)>MIN_LAYOUT_HEIGHT){
widthCssRules.forEach(function({style:cssStyleDeclaration})
{
cssStyleDeclaration.setProperty('max-width',width);
const cookieDate=new Date;
cookieDate.setFullYear(cookieDate.getFullYear()+2);
document.cookie='width='+width+'; expires='+cookieDate.toUTCString()+';domain='+window.location.hostname+COOKIE_SUFFIX;
});
}
});
});
observer.observe(headerInnerElement,{
attributes:true
});
}
const replaceOnDocument=(instructions,target=document.body)=>
{
target.querySelectorAll("*:not(script):not(noscript):not(style)").forEach(
function({childNodes:[...nodes]})
{
nodes.filter(
({nodeType})=>nodeType===Node.TEXT_NODE
).forEach((textNode)=>
{
Object.keys(instructions).forEach(function(key)
{
textNode.textContent=textNode.textContent.replace(key,instructions[key]);
});
});
}
);
};
if(navigator.userAgent.toLowerCase().indexOf("android")>-1
||(navigator.userAgentData&&navigator.userAgentData.mobile&&navigator.userAgentData.isChrome)){
replaceOnDocument({
'⮝':'▲',
});
}
const location=window.document.location;
const article=document.querySelector('main :not(.tiles) article');
if(article&&!location.search&&location.pathname==='/'){
const COLLAPSED_CLASS_NAME='collapsed';
const CLICK_EVENT_TYPE='click';
const H1_NODE_NAME='H1';
const READ_MORE_ID='read-more';
const SETTINGS_ELEMENT_ID='common-settings';
const texts={
readMore:'read more',
};
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
Object.assign(texts,JSON.parse(settingsElement.textContent).texts);
}catch(error){
console.error(error);
}
}
const isCutWhenCollapsed=function()
{
article.classList.add(COLLAPSED_CLASS_NAME);
const isCut=article.scrollHeight>article.clientHeight;
article.classList.remove(COLLAPSED_CLASS_NAME);
return isCut;
};
const pinRelativeUrls=function()
{
const URL_ATTRIBUTE_NAMES=['href','src','srcset','action','formaction','poster','cite'];
const SRCSET_ATTRIBUTE_NAME='srcset';
const SKIPPED_ELEMENTS_SELECTOR='script, iframe, frame, embed, object, link[rel~="stylesheet" i]';
const NOT_RELATIVE_URL=/^(?:[a-z][a-z\d+.-]*:|\/|#|$)/i;
const SRCSET_CANDIDATE_URL=/(?<=^|,)(\s*)([^\s,]\S*?)(,*)(?=\s|$)/g;
const baseUrl=document.baseURI;
const pinUrl=function(url)
{
if(NOT_RELATIVE_URL.test(url)){
return url;
}
const absoluteUrl=new URL(url,baseUrl);
return absoluteUrl.origin===location.origin?absoluteUrl.pathname+absoluteUrl.search+absoluteUrl.hash:absoluteUrl.href;
};
const elementsSelector=URL_ATTRIBUTE_NAMES.map((name)=>'['+name+']').join(',');
const roots=[document,...[...document.querySelectorAll('template')].map(({content})=>content)];
roots.forEach(function(root)
{
root.querySelectorAll(elementsSelector).forEach(function(element)
{
if(element.matches(SKIPPED_ELEMENTS_SELECTOR)){
return;
}
URL_ATTRIBUTE_NAMES.forEach(function(name)
{
const value=element.getAttribute(name);
if(value===null){
return;
}
const pinnedValue=name===SRCSET_ATTRIBUTE_NAME
?value.replace(SRCSET_CANDIDATE_URL,(match,space,url,commas)=>space+pinUrl(url)+commas)
:pinUrl(value.trim());
if(pinnedValue!==value.trim()&&pinnedValue!==value){
element.setAttribute(name,pinnedValue);
}
});
});
});
};
const expandInPlace=function()
{
const bodyStyle=document.body.style;
const overflowAnchor=bodyStyle.overflowAnchor;
const articleTop=article.getBoundingClientRect().top;
const keepArticleTop=function()
{
const shift=article.getBoundingClientRect().top-articleTop;
if(Math.abs(shift)>=1){
window.scrollBy({top:shift,behavior:'instant'});
}
};
bodyStyle.overflowAnchor='none';
article.classList.remove(COLLAPSED_CLASS_NAME);
keepArticleTop();
window.requestAnimationFrame(function()
{
keepArticleTop();
bodyStyle.overflowAnchor=overflowAnchor;
});
};
const articleCanonical=article.querySelector('[itemprop~="url"]');
if(articleCanonical&&isCutWhenCollapsed()){
const collapseElements=[];
const eventListenerOptions={
capture:false,
once:true,
passive:false,
};
const removeCollapsed=function(event)
{
event.preventDefault();
event.stopPropagation();
pinRelativeUrls();
window.history.replaceState({},document.title,articleCanonical.href);
expandInPlace();
collapseElements.forEach(function(element)
{
element.removeEventListener(CLICK_EVENT_TYPE,removeCollapsed,eventListenerOptions);
if(element.nodeName===H1_NODE_NAME){
const titleAnchor=element.lastElementChild;
element.appendChild(titleAnchor.lastChild);
titleAnchor.remove();
}else if(element.id===READ_MORE_ID){
element.parentElement.removeChild(element);
}
});
};
article.classList.add(COLLAPSED_CLASS_NAME);
const title=document.querySelector('h1');
if(title){
const anchor=document.createElement('a');
anchor.href=articleCanonical.href;
anchor.appendChild(title.lastChild);
title.appendChild(anchor);
title.addEventListener(CLICK_EVENT_TYPE,removeCollapsed,eventListenerOptions);
collapseElements.push(title);
}
const allAnchors=article.querySelectorAll('a');
allAnchors.forEach(function(anchor)
{
if(anchor.href===articleCanonical.href){
anchor.addEventListener(CLICK_EVENT_TYPE,removeCollapsed,eventListenerOptions);
collapseElements.push(anchor);
}
});
const anchor=document.createElement('a');
anchor.href=articleCanonical.href;
const bold=document.createElement('b');
bold.appendChild(document.createTextNode(texts.readMore));
anchor.appendChild(bold);
anchor.id=READ_MORE_ID;
anchor.addEventListener(CLICK_EVENT_TYPE,removeCollapsed,eventListenerOptions);
collapseElements.push(anchor);
article.appendChild(anchor);
}
}
const shareButtons=navigator.canShare?document.querySelectorAll('#share-actions li > button'):[];
for(const shareButton of shareButtons){
shareButton.disabled=false;
shareButton.addEventListener('click',function(event)
{
const getTitle=function()
{
if(document.title){
return document.title;
}
const h1=document.querySelector('h1');
if(h1&&h1.innerText){
return h1.innerText;
}
return null;
};
const getDescription=function()
{
const CONTENT_ATTR_NAME='content';
const metaDescription=document.querySelector('meta[name="description"]');
if(metaDescription&&metaDescription.getAttribute(CONTENT_ATTR_NAME)){
return metaDescription.getAttribute(CONTENT_ATTR_NAME);
}
const articleDescription=document.querySelector('[itemprop="description"]');
if(articleDescription&&articleDescription.textContent){
return articleDescription.textContent;
}
return document.title;
};
const getURL=function()
{
const canonical=document.querySelector('link[rel="canonical"]');
if(canonical&&canonical.href){
return canonical.href;
}
return window.location.href;
};
navigator.share({
title:getTitle(),
text:getDescription(),
url:getURL(),
}).then(function()
{
if('Notific'in window){
new Notific('Díky za sdílení');
}
});
},{
capture:false,
once:false,
passive:true,
});
}
