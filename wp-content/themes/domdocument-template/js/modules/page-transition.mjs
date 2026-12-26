const CLASS_NAMES=Object.freeze({
HEADING:'ddt-moving-heading',
PICTURE:'ddt-moving-picture',
CAPTION:'ddt-moving-caption',
BACK:'ddt-moving-back',
});
const SELECTORS=Object.freeze({
TILE:'.tiles > *',
TILE_LINK:':scope > :is(h2, h3) > a[href]',
TILE_PICTURE:'picture',
TILE_CAPTION:'figcaption',
ARTICLE_HEADING:'#article-heading',
ARTICLE_PICTURE:':scope > picture#image, :scope > #image > picture',
});
const isSamePage=function(first,second)
{
const[a,b]=[first,second].map((address)=>new URL(address));
return a.origin===b.origin&&a.pathname===b.pathname&&a.search===b.search;
};
const isInWindow=function(element)
{
const{top,right,bottom,left,width,height}=element.getBoundingClientRect();
return width>0&&height>0&&bottom>0&&right>0&&top<innerHeight&&left<innerWidth;
};
const tileParts=function(address)
{
for(const tile of document.querySelectorAll(SELECTORS.TILE)){
const link=tile.querySelector(SELECTORS.TILE_LINK);
if(link&&isSamePage(link.href,address)){
return{
[CLASS_NAMES.HEADING]:link.parentElement,
[CLASS_NAMES.PICTURE]:tile.querySelector(SELECTORS.TILE_PICTURE),
[CLASS_NAMES.CAPTION]:tile.querySelector(SELECTORS.TILE_CAPTION),
};
}
}
return null;
};
const articleParts=function()
{
const heading=document.querySelector(SELECTORS.ARTICLE_HEADING);
return heading?{
[CLASS_NAMES.HEADING]:heading,
[CLASS_NAMES.PICTURE]:heading.closest('header').parentElement.querySelector(SELECTORS.ARTICLE_PICTURE),
}:null;
};
const unmark=function()
{
const names=Object.values(CLASS_NAMES);
document.querySelectorAll(names.map((name)=>'.'+name).join()).forEach((element)=>element.classList.remove(...names));
};
let current=null;
const mark=function(viewTransition,otherPage,isLeaving)
{
unmark();
current=viewTransition;
if(!viewTransition){
return;
}
const tile=otherPage?tileParts(otherPage):null;
const isBack=isLeaving===(tile===null);
Object.entries(tile??articleParts()??{}).forEach(([name,element])=>
{
if(element&&isInWindow(element)){
element.classList.add(name);
element.classList.toggle(CLASS_NAMES.BACK,isBack);
}
});
const finish=()=>
{
if(current===viewTransition){
unmark();
}
};
viewTransition.finished.then(finish,finish);
};
addEventListener('pageswap',({viewTransition,activation})=>mark(viewTransition,activation?.entry?.url,true));
addEventListener('pagereveal',({viewTransition})=>mark(viewTransition,window.navigation?.activation?.from?.url,false));
