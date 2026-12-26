const SETTINGS_ELEMENT_ID='ddt-prodej-nastaveni';
const ADD_ATTRIBUTE='data-ddt-shop-add';
const STOCK_ATTRIBUTE='data-ddt-shop-stock';
const STOCK_BATCH=50;
const STORAGE_KEY='ddt-shop-cart';
const STORAGE_VERSION=1;
const CHANGE_EVENT='ddt-shop-change';
const FEEDBACK_TIME=2500;
const CLASSES=Object.freeze({pill:'ddt-shop-pill',count:'ddt-shop-count',live:'ddt-shop-live',added:'is-added',soldOut:'is-sold-out'});
const settings=(()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return data?.texts&&typeof data.cartUrl==='string'?data:null;
}catch{
return null;
}
})();
const text=(key,value='')=>String(settings.texts[key]??key).replace('%s',String(value));
const localUrl=function(url)
{
const parsed=new URL(url,location.href);
return parsed.pathname+parsed.search+parsed.hash;
};
const readCart=function()
{
try{
const data=JSON.parse(localStorage.getItem(STORAGE_KEY)??'null');
return data?.version===STORAGE_VERSION&&Array.isArray(data.items)
?data.items.filter((item)=>Number.isInteger(item?.id)&&item.id>0&&Number.isInteger(item.quantity)&&item.quantity>0).map(({id,quantity})=>({id,quantity}))
:[];
}catch{
return[];
}
};
const writeCart=function(items)
{
try{
localStorage.setItem(STORAGE_KEY,JSON.stringify({version:STORAGE_VERSION,items}));
}catch{
return false;
}
document.dispatchEvent(new CustomEvent(CHANGE_EVENT));
return true;
};
const live=document.createElement('p');
let pill=null;
const countBadge=function()
{
const badge=document.createElement('span');
badge.className=CLASSES.count;
return badge;
};
const cartLinks=function()
{
const cart=new URL(settings.cartUrl,location.href).pathname;
return[...document.querySelectorAll('a[href]')].filter((link)=>link!==pill&&!link.hasAttribute(ADD_ATTRIBUTE)&&link.origin===location.origin&&link.pathname===cart);
};
const refresh=function()
{
const count=readCart().reduce((sum,item)=>sum+item.quantity,0);
if(count>0&&!pill&&settings.page===''){
pill=document.createElement('a');
pill.className=CLASSES.pill;
pill.href=localUrl(settings.cartUrl);
pill.append('🛒 '+text('cart')+' ',countBadge());
document.body.append(pill);
}
if(pill){
pill.hidden=count===0;
}
for(const link of[...cartLinks(),...pill?[pill]:[]]){
let badge=link.querySelector('.'+CLASSES.count);
if(!badge&&count>0){
badge=countBadge();
link.append(' ',badge);
}
if(badge){
badge.hidden=count===0;
badge.textContent=count.toLocaleString();
badge.title=text('count',count);
}
}
};
const stock=new Map();
const renderStock=function()
{
for(const node of document.querySelectorAll('['+STOCK_ATTRIBUTE+']')){
const free=stock.get(Number(node.getAttribute(STOCK_ATTRIBUTE)));
if(Number.isInteger(free)){
node.textContent=free===0?text('soldOut'):free>settings.stockShownMax?text('stockMore',settings.stockShownMax):text('stock',free);
node.classList.toggle(CLASSES.soldOut,free===0);
}
}
for(const link of document.querySelectorAll('['+ADD_ATTRIBUTE+']')){
const soldOut=stock.get(Number(link.getAttribute(ADD_ATTRIBUTE)))===0;
link.classList.toggle(CLASSES.soldOut,soldOut);
if(soldOut){
link.setAttribute('aria-disabled','true');
}else{
link.removeAttribute('aria-disabled');
}
}
};
const loadStock=async function()
{
const ids=[...new Set([...document.querySelectorAll('['+ADD_ATTRIBUTE+']')].map((link)=>Number(link.getAttribute(ADD_ATTRIBUTE))))].filter((id)=>Number.isInteger(id)&&id>0);
for(let index=0;index<ids.length;index+=STOCK_BATCH){
try{
const response=await fetch(settings.stockApi,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'stock',items:ids.slice(index,index+STOCK_BATCH)}),credentials:'omit',cache:'no-store'});
const data=response.ok?await response.json():null;
if(data?.version!==settings.version||!data.stock){
return;
}
for(const[id,free]of Object.entries(data.stock)){
stock.set(Number(id),Number.isInteger(free)?free:null);
}
}catch{
return;
}
renderStock();
}
};
const feedback=new WeakMap();
const confirmAdded=function(link,label,message)
{
const target=link.querySelector('b')??link;
const previous=feedback.get(link);
const original=previous?.label??target.textContent;
clearTimeout(previous?.timer);
target.textContent=label;
link.classList.add(CLASSES.added);
live.textContent='';
live.textContent=message;
feedback.set(link,{label:original,timer:setTimeout(()=>
{
target.textContent=original;
link.classList.remove(CLASSES.added);
feedback.delete(link);
},FEEDBACK_TIME)});
};
const add=function(link)
{
const id=Number(link.getAttribute(ADD_ATTRIBUTE));
if(!Number.isInteger(id)||id<1){
return;
}
const items=readCart();
const item=items.find((entry)=>entry.id===id);
const free=stock.get(id);
if(Number.isInteger(free)&&(item?.quantity??0)>=free){
confirmAdded(link,text(free===0?'soldOut':'addedButton',item?.quantity??0),text(free===0?'soldOut':'stockFull'));
return;
}
if(item&&item.quantity>=settings.maxQuantity){
confirmAdded(link,text('addedButton',item.quantity),text('tooMany'));
return;
}
if(!item&&items.length>=settings.maxItems){
confirmAdded(link,text('full'),text('full'));
return;
}
if(item){
item.quantity++;
}else{
items.push({id,quantity:1});
}
if(writeCart(items)){
confirmAdded(link,'✓ '+text('addedButton',item?.quantity??1),text('added'));
}else{
confirmAdded(link,text('storage'),text('storage'));
}
};
if(settings){
live.className=CLASSES.live;
live.setAttribute('role','status');
document.body.append(live);
document.addEventListener('click',(event)=>
{
const link=event.target instanceof Element?event.target.closest('['+ADD_ATTRIBUTE+']'):null;
if(!link||event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey){
return;
}
event.preventDefault();
add(link);
});
document.addEventListener(CHANGE_EVENT,refresh);
addEventListener('storage',(event)=>
{
if(event.key===STORAGE_KEY||event.key===null){
document.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}
});
addEventListener('pageshow',(event)=>event.persisted&&refresh());
refresh();
if(settings.stockApi){
loadStock();
}
}
