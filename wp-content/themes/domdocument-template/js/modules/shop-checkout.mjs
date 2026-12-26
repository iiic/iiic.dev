const SETTINGS_ELEMENT_ID='ddt-prodej-stranka';
const PAGE_ATTRIBUTE='data-ddt-shop-page';
const PART_ATTRIBUTE='data-ddt-shop-part';
const DELIVERY_ATTRIBUTE='data-ddt-shop-delivery';
const PAYMENT_ATTRIBUTE='data-ddt-shop-payment';
const PAGE_CART='cart';
const STORAGE_KEY='ddt-shop-cart';
const STORAGE_VERSION=1;
const CHANGE_EVENT='ddt-shop-change';
const NONCE_KEY='ddt-shop-nonce';
const THANKS_KEY='ddt-shop-thanks';
const TOKEN_PATTERN=/^#([A-Za-z0-9_-]{32})$/;
const CATALOG_ERRORS=['price-changed','unavailable','invalid-delivery','invalid-payment'];
const SEARCH_DELAY=400;
const SEARCH_MIN_LENGTH=2;
const CLASSES=Object.freeze({
summary:'ddt-shop-summary',
total:'ddt-shop-total',
price:'ddt-shop-price',
hint:'ddt-shop-hint',
field:'ddt-shop-field',
fields:'ddt-shop-fields',
form:'ddt-shop-form',
submit:'ddt-shop-submit',
notice:'ddt-shop-notice',
image:'ddt-shop-image',
name:'ddt-shop-name',
quantity:'ddt-shop-quantity',
unavailable:'is-unavailable',
plain:'ddt-shop-plain',
bank:'ddt-shop-bank',
qr:'ddt-shop-qr',
copy:'ddt-shop-copy',
address:'ddt-shop-address',
error:'is-error',
});
const settings=(()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return data?.texts&&typeof data.api==='string'?data:null;
}catch{
return null;
}
})();
const root=document.querySelector('['+PAGE_ATTRIBUTE+']');
const text=function(key,...values)
{
let index=0;
return String(settings.texts[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const hasText=(key)=>Object.hasOwn(settings.texts,key);
const part=(name)=>root.querySelector('['+PART_ATTRIBUTE+'="'+name+'"]');
const element=function(tagName,attributes={},content=[])
{
const node=document.createElement(tagName);
for(const[name,value]of Object.entries(attributes)){
if(value!==null&&value!==undefined){
node.setAttribute(name,String(value));
}
}
node.append(...[content].flat(Infinity).filter((item)=>item!==null&&item!==undefined&&item!==''));
return node;
};
const localUrl=function(url)
{
const parsed=new URL(url,location.href);
return parsed.pathname+parsed.search+parsed.hash;
};
const money=function(amount,currency)
{
return new Intl.NumberFormat(settings.locale,{style:'currency',currency,trailingZeroDisplay:'stripIfInteger'}).format(amount/100);
};
const dateText=(seconds,withTime=false)=>new Intl.DateTimeFormat(settings.locale,{dateStyle:'long',...withTime?{timeStyle:'short'}:{}}).format(new Date(seconds*1000));
const row=(label,value,className=null)=>element('div',{class:className},[element('dt',{},[label]),element('dd',{},[value])]);
const setStatus=function(message,isError=false)
{
const status=part('status');
status.textContent=message;
status.classList.toggle(CLASSES.error,isError);
};
const callApi=async function(body)
{
const response=await fetch(settings.api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),credentials:'omit',cache:'no-store'});
const data=await response.json().catch(()=>null);
return{ok:response.ok&&data?.version===settings.version,status:response.status,data};
};
const errorText=(data,status)=>hasText('error-'+data?.error)?text('error-'+data.error):text('failed',data?.message??status);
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
return;
}
document.dispatchEvent(new CustomEvent(CHANGE_EVENT));
};
const sessionValue=function(key,value=undefined)
{
try{
if(value===null){
sessionStorage.removeItem(key);
}else if(value!==undefined){
sessionStorage.setItem(key,value);
}
return sessionStorage.getItem(key);
}catch{
return null;
}
};
let catalog=null;
let sending=null;
const stock=new Map();
const branches={delivery:'',chosen:null,request:0,timer:0};
const loadCatalog=async function()
{
const response=await fetch(localUrl(settings.catalog),{cache:'no-store'});
const data=await response.json().catch(()=>null);
if(!response.ok||data?.version!==settings.catalogVersion||data.open===false||!data.products){
throw new Error(text('closed'));
}
return data;
};
const checkoutForm=()=>part('form');
const checkedValue=(name)=>checkoutForm().querySelector('input[name="'+name+'"]:checked')?.value??'';
const chosen=(name)=>catalog[name==='delivery'?'deliveries':'payments'].find((item)=>item.id===checkedValue(name))??null;
const deliveryPrice=(delivery,itemsTotal)=>Number.isInteger(delivery.freeFrom)&&itemsTotal>=delivery.freeFrom?0:delivery.price;
const vatSummary=function(amounts)
{
const totals=new Map();
for(const{rate,total}of amounts){
if(typeof rate==='number'&&total>0){
totals.set(rate,(totals.get(rate)??0)+total);
}
}
return[...totals].sort((first,second)=>second[0]-first[0]).map(([rate,total])=>({rate,vat:total-Math.round(total/(1+rate/100))}));
};
const quote=function()
{
const lines=readCart().map(({id,quantity})=>
{
const product=Object.hasOwn(catalog.products,String(id))?catalog.products[String(id)]:null;
const free=stock.get(id)??null;
return{id,quantity:Math.min(quantity,settings.maxQuantity),product,free,soldOut:free===0,buyable:product?.buyable===true&&free!==0};
});
const items=lines.filter((line)=>line.buyable);
const itemsTotal=items.reduce((sum,line)=>sum+line.product.price*line.quantity,0);
const delivery=chosen('delivery');
const payment=delivery?.payments.includes(chosen('payment')?.id)?chosen('payment'):null;
const shipping=delivery?deliveryPrice(delivery,itemsTotal):0;
const services=shipping+(payment?.price??0);
return{
lines,items,itemsTotal,delivery,payment,shipping,
total:itemsTotal+services,
vat:catalog.vat?vatSummary([...items.map((line)=>({rate:line.product.vatRate,total:line.product.price*line.quantity})),{rate:catalog.deliveryVatRate,total:services}]):[],
};
};
const setQuantity=function(id,quantity)
{
writeCart(readCart().map((item)=>item.id===id?{id,quantity}:item).filter((item)=>item.quantity>0));
};
const renderLine=function(line)
{
const name=line.product?.name??text('missingProduct',line.id);
const most=line.free===null?settings.maxQuantity:Math.min(settings.maxQuantity,line.free);
const input=element('input',{type:'number',min:1,max:most,step:1,value:line.quantity,inputmode:'numeric','aria-label':text('quantity',name)});
input.addEventListener('change',()=>
{
const quantity=Math.min(most,Math.max(1,Math.round(Number(input.value))||1));
input.value=String(quantity);
setQuantity(line.id,quantity);
});
const remove=element('button',{type:'button',class:CLASSES.plain,'aria-label':text('removeItem',name)},[text('remove')]);
remove.addEventListener('click',()=>
{
setQuantity(line.id,0);
(part('items').querySelector('button')??part('empty').querySelector('a'))?.focus();
});
return element('li',{'data-id':line.id,class:line.buyable?null:CLASSES.unavailable},[
element('span',{class:CLASSES.image},[line.product?.image?element('img',{src:localUrl(line.product.image),alt:'',loading:'lazy'}):'']),
element('span',{class:CLASSES.name},[
line.product?.url?element('a',{href:localUrl(line.product.url)},[name]):element('span',{},[name]),
element('small',{class:CLASSES.hint},[line.buyable?text('pieceOf',money(line.product.price,catalog.currency)):text(line.soldOut?'soldOut':'unavailable')]),
line.buyable&&line.free!==null&&line.quantity>=line.free?element('small',{class:line.quantity>line.free?CLASSES.hint+' '+CLASSES.error:CLASSES.hint},[text('stockLeft',line.free)]):'',
]),
element('span',{class:CLASSES.quantity},[line.buyable?input:'']),
element('span',{class:CLASSES.price},[line.buyable?money(line.product.price*line.quantity,catalog.currency):'']),
remove,
]);
};
const renderLines=function(lines)
{
const list=part('items');
const active=document.activeElement;
const focused=active instanceof HTMLInputElement&&list.contains(active)?active.closest('li')?.dataset.id:null;
list.replaceChildren(...lines.map(renderLine));
if(focused){
list.querySelector('li[data-id="'+focused+'"] input')?.focus();
}
};
const loadStock=async function()
{
const items=readCart().map((item)=>item.id);
if(settings.preview||catalog.stock!==true||!items.length){
return;
}
const result=await callApi({action:'stock',items}).catch(()=>null);
if(result?.ok){
setStock(result.data.stock);
renderCart();
}
};
const setStock=function(counts)
{
for(const[id,free]of Object.entries(counts??{})){
stock.set(Number(id),Number.isInteger(free)?free:null);
}
};
const renderBranches=function(found)
{
const list=branches.chosen&&!found.some((branch)=>branch.id===branches.chosen.id)?[branches.chosen,...found]:found;
part('branch-list').replaceChildren(...list.map((branch)=>
{
const input=element('input',{type:'radio',name:'branch',value:branch.id,required:''});
input.checked=branch.id===branches.chosen?.id;
input.addEventListener('change',()=>
{
branches.chosen=branch;
});
return element('li',{},[
element('label',{},[input,' ',element('span',{},[branch.name])]),
element('small',{class:CLASSES.hint},[
[branch.street,branch.city].filter(Boolean).join(', '),
/^https:\/\//.test(branch.url??'')?[' · ',element('a',{href:branch.url,target:'_blank',rel:'noopener noreferrer','aria-label':text('branchDetailOf',branch.name)},[text('branchDetail')])]:'',
]),
]);
}));
};
const searchBranches=async function()
{
clearTimeout(branches.timer);
if(settings.preview){
part('branch-status').textContent=text('branchPreview');
return;
}
const search=part('branch-search').value.trim();
const request=++branches.request;
if(search.length<SEARCH_MIN_LENGTH){
renderBranches([]);
part('branch-status').textContent=text(branches.chosen?'branchFound':'branchPrompt');
return;
}
part('branch-status').textContent=text('branchLoading');
const result=await callApi({action:'branches',delivery:branches.delivery,search}).catch(()=>null);
if(request!==branches.request){
return;
}
const found=result?.ok?result.data.branches:[];
renderBranches(found);
part('branch-status').textContent=found.length
?text('branchFound')+(result.data.more?' '+text('branchMore'):'')
:text(result?.ok?'branchNone':'branchFailed');
};
const renderBranchPicker=function(delivery)
{
const picker=part('branch');
if(!picker){
return;
}
const shown=delivery?.kind===settings.branch;
picker.hidden=picker.disabled=!shown;
if(shown&&branches.delivery!==delivery.id){
Object.assign(branches,{delivery:delivery.id,chosen:null});
renderBranches([]);
searchBranches();
}
};
const renderChoices=function(result)
{
const form=checkoutForm();
const freeText=(price)=>price>0?money(price,catalog.currency):text('free');
for(const item of form.querySelectorAll('['+DELIVERY_ATTRIBUTE+']')){
const delivery=catalog.deliveries.find((entry)=>entry.id===item.getAttribute(DELIVERY_ATTRIBUTE));
item.hidden=!delivery;
item.querySelector('input').disabled=!delivery;
if(delivery){
const price=deliveryPrice(delivery,result.itemsTotal);
item.querySelector('.'+CLASSES.price).textContent=freeText(price)+(price>0&&Number.isInteger(delivery.freeFrom)?' ('+text('freeFrom',money(delivery.freeFrom,catalog.currency))+')':'');
}
}
const available=[];
for(const item of form.querySelectorAll('['+PAYMENT_ATTRIBUTE+']')){
const payment=catalog.payments.find((entry)=>entry.id===item.getAttribute(PAYMENT_ATTRIBUTE));
const input=item.querySelector('input');
const possible=Boolean(payment)&&(!result.delivery||result.delivery.payments.includes(payment.id));
item.hidden=!possible;
input.disabled=!possible;
if(!possible){
input.checked=false;
}else{
item.querySelector('.'+CLASSES.price).textContent=freeText(payment.price);
available.push(input);
}
}
if(result.delivery&&available.length===1){
available[0].checked=true;
}
part('payment-note').hidden=Boolean(result.delivery);
const pickup=result.delivery?.kind===settings.pickup;
const address=part('address');
address.hidden=pickup;
address.disabled=pickup;
part('address-title').textContent=text(result.delivery?.kind===settings.branch?'customerAddress':'deliveryAddress');
renderBranchPicker(result.delivery);
const countries=result.delivery?.countries.length?result.delivery.countries:catalog.countries;
const select=form.elements.namedItem('country');
for(const option of select.options){
option.hidden=option.disabled=!countries.includes(option.value);
}
if(!countries.includes(select.value)){
select.value=countries[0]??'';
}
};
const renderSummary=function(result)
{
const price=(amount)=>amount>0?money(amount,catalog.currency):text('free');
part('summary').replaceChildren(
...result.items.map((line)=>row(line.quantity+' × '+line.product.name,money(line.product.price*line.quantity,catalog.currency))),
...result.delivery?[row(result.delivery.name,price(result.shipping))]:[],
...result.payment?[row(result.payment.name,price(result.payment.price))]:[],
row(text('total'),[money(result.total,catalog.currency),result.delivery&&result.payment?'':element('small',{class:CLASSES.hint},[text('chooseDelivery')])],CLASSES.total),
...result.vat.map((item)=>row(text('vatRow',new Intl.NumberFormat(settings.locale).format(item.rate)),money(item.vat,catalog.currency),CLASSES.hint)),
);
};
const renderCart=function(withLines=true)
{
let result=quote();
part('empty').hidden=result.lines.length>0;
part('content').hidden=result.lines.length===0;
if(result.lines.length===0){
return;
}
if(withLines){
renderLines(result.lines);
}
renderChoices(result);
result=quote();
renderSummary(result);
checkoutForm().querySelector('button[type="submit"]').disabled=result.items.length===0||Boolean(sending);
};
const setFormError=(message)=>
{
part('error').textContent=message;
};
const checkPostcodes=function()
{
const elements=checkoutForm().elements;
for(const prefix of['','billing.']){
const input=elements.namedItem(prefix+'postcode');
const local=['CZ','SK'].includes(elements.namedItem(prefix+'country').value);
input.setCustomValidity(local&&input.value.trim()!==''&&!/^\d{3} ?\d{2}$/.test(input.value.trim())?text('postcode'):'');
}
};
const orderData=function()
{
const form=checkoutForm();
const result=quote();
const value=(name)=>String(form.elements.namedItem(name)?.value??'').trim();
const address=(prefix)=>Object.fromEntries(['street','city','postcode','country'].map((name)=>[name,value(prefix+name)]));
return{
action:'create',
items:result.items.map(({id,quantity})=>({id,quantity})),
delivery:result.delivery?.id??'',
...result.delivery?.kind===settings.branch?{branch:checkedValue('branch')}:{},
payment:result.payment?.id??'',
customer:{
name:value('name'),
email:value('email'),
phone:value('phone'),
...result.delivery?.kind===settings.pickup?{}:address(''),
billing:part('billing-switch').checked?{name:value('billing.name'),companyId:value('billing.companyId'),vatId:value('billing.vatId'),...address('billing.')}:null,
},
note:value('note'),
terms:form.elements.namedItem('terms').checked,
total:result.total,
website:value('website'),
};
};
const requestKey=async function(data)
{
const nonce=sessionValue(NONCE_KEY)??sessionValue(NONCE_KEY,crypto.randomUUID())??crypto.randomUUID();
const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(nonce+JSON.stringify(data))));
const hex=[...digest.slice(0,16)].map((byte)=>byte.toString(16).padStart(2,'0')).join('');
return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
};
const markFields=function(fields)
{
const elements=checkoutForm().elements;
for(const name of fields){
const input=elements.namedItem(name);
if(input instanceof HTMLElement&&'setCustomValidity'in input){
input.setCustomValidity(text('field'));
input.addEventListener('input',()=>input.setCustomValidity(''),{once:true});
}
}
checkoutForm().reportValidity();
};
const sendOrder=async function()
{
const data=orderData();
setFormError(text('sending'));
part('error').classList.remove(CLASSES.error);
let result;
try{
result=await callApi({...data,key:await requestKey(data)});
}catch{
part('error').classList.add(CLASSES.error);
setFormError(text('network'));
return;
}
if(result.ok&&typeof result.data.token==='string'){
sessionValue(NONCE_KEY,null);
sessionValue(THANKS_KEY,result.data.number);
writeCart([]);
location.assign(localUrl(settings.orderUrl).replace(/#.*$/,'')+'#'+result.data.token);
return;
}
part('error').classList.add(CLASSES.error);
setFormError(errorText(result.data,result.status));
if(CATALOG_ERRORS.includes(result.data?.error)){
catalog=await loadCatalog().catch(()=>catalog);
renderCart();
}else if(result.data?.error==='out-of-stock'){
setStock(result.data.stock);
renderCart();
}else if(result.data?.error==='invalid-branch'&&part('branch')){
branches.chosen=null;
renderBranches([]);
searchBranches();
part('branch-search').focus();
}else if(Array.isArray(result.data?.fields)){
markFields(result.data.fields);
}
};
const isComplete=function()
{
const result=quote();
const over=result.items.find((line)=>line.free!==null&&line.quantity>line.free);
const withoutBranch=result.delivery?.kind===settings.branch&&checkedValue('branch')==='';
if(!over&&!withoutBranch){
return true;
}
part('error').classList.add(CLASSES.error);
setFormError(text(over?'error-out-of-stock':'branchFound'));
(over?part('items').querySelector('li[data-id="'+over.id+'"] input'):part('branch-search'))?.focus();
return false;
};
const initCart=async function()
{
const form=checkoutForm();
setStatus(text('loading'));
try{
catalog=await loadCatalog();
}catch(error){
setStatus(error instanceof TypeError?text('network'):error.message,true);
return;
}
setStatus('');
const billing=part('billing');
const toggleBilling=()=>
{
billing.hidden=billing.disabled=!part('billing-switch').checked;
};
part('billing-switch').addEventListener('change',toggleBilling);
form.addEventListener('change',(event)=>
{
setFormError('');
checkPostcodes();
if(['delivery','payment'].includes(event.target.name)){
renderCart(false);
}
});
form.addEventListener('input',checkPostcodes);
form.addEventListener('submit',(event)=>
{
event.preventDefault();
if(settings.preview){
part('preview')?.scrollIntoView({block:'center'});
return;
}
if(sending||!isComplete()){
return;
}
sending=sendOrder().finally(()=>
{
sending=null;
renderCart(false);
});
renderCart(false);
});
const search=part('branch-search');
search?.addEventListener('input',()=>
{
clearTimeout(branches.timer);
branches.timer=setTimeout(searchBranches,SEARCH_DELAY);
});
search?.addEventListener('keydown',(event)=>
{
if(event.key==='Enter'&&!event.isComposing){
event.preventDefault();
searchBranches();
}
});
const deliveries=form.querySelectorAll('input[name="delivery"]');
if(deliveries.length===1){
deliveries[0].checked=true;
}
document.addEventListener(CHANGE_EVENT,()=>renderCart());
addEventListener('pageshow',(event)=>
{
if(event.persisted){
renderCart();
}
});
toggleBilling();
renderCart();
checkPostcodes();
loadStock();
};
const QR_ECC_LENGTH=[0,10,16,26,18,24,16,18,22,22,26,30,22,22,24,24,28,28,26,26,26];
const QR_BLOCKS=[0,1,1,1,2,2,4,4,4,5,5,5,8,9,9,10,10,11,13,14,16];
const QR_MASKS=[
(y,x)=>(x+y)%2===0,
(y)=>y%2===0,
(y,x)=>x%3===0,
(y,x)=>(x+y)%3===0,
(y,x)=>(Math.floor(x/3)+Math.floor(y/2))%2===0,
(y,x)=>x*y%2+x*y%3===0,
(y,x)=>(x*y%2+x*y%3)%2===0,
(y,x)=>((x+y)%2+x*y%3)%2===0,
];
const qrMultiply=function(first,second)
{
let result=0;
for(let bit=7;bit>=0;bit--){
result=result<<1^(result>>>7)*0x11D;
result^=(second>>>bit&1)*first;
}
return result;
};
const qrRemainder=function(data,length)
{
const divisor=Array(length).fill(0);
divisor[length-1]=1;
let power=1;
for(let round=0;round<length;round++){
for(let index=0;index<length;index++){
divisor[index]=qrMultiply(divisor[index],power)^(divisor[index+1]??0);
}
power=qrMultiply(power,2);
}
const result=Array(length).fill(0);
for(const byte of data){
const factor=byte^result.shift();
result.push(0);
divisor.forEach((coefficient,index)=>
{
result[index]^=qrMultiply(coefficient,factor);
});
}
return result;
};
const qrCapacity=function(version)
{
let modules=(16*version+128)*version+64;
if(version>=2){
const align=Math.floor(version/7)+2;
modules-=(25*align-10)*align-55;
if(version>=7){
modules-=36;
}
}
return Math.floor(modules/8);
};
const qrInterleave=function(data,version)
{
const blocks=QR_BLOCKS[version];
const eccLength=QR_ECC_LENGTH[version];
const capacity=qrCapacity(version);
const shortBlocks=blocks-capacity%blocks;
const shortLength=Math.floor(capacity/blocks)-eccLength;
const parts=[];
let offset=0;
for(let index=0;index<blocks;index++){
const bytes=data.slice(offset,offset+=shortLength+(index<shortBlocks?0:1));
parts.push({bytes,ecc:qrRemainder(bytes,eccLength)});
}
const result=[];
for(let index=0;index<=shortLength;index++){
parts.forEach((block)=>index<block.bytes.length&&result.push(block.bytes[index]));
}
for(let index=0;index<eccLength;index++){
parts.forEach((block)=>result.push(block.ecc[index]));
}
return result;
};
const qrPenalty=function(modules)
{
const size=modules.length;
let result=0;
let dark=0;
for(const line of[...modules,...modules.map((unused,x)=>modules.map((values)=>values[x]))]){
let run=1;
for(let index=1;index<=size;index++){
if(index<size&&line[index]===line[index-1]){
run++;
}else{
result+=run>=5?run-2:0;
run=1;
}
}
const bits='0000'+line.map(Number).join('')+'0000';
result+=40*['10111010000','00001011101'].reduce((count,pattern)=>
{
for(let index=bits.indexOf(pattern);index!==-1;index=bits.indexOf(pattern,index+1)){
count++;
}
return count;
},0);
}
for(let y=0;y<size;y++){
for(let x=0;x<size;x++){
dark+=Number(modules[y][x]);
if(y>0&&x>0&&modules[y][x]===modules[y-1][x]&&modules[y][x]===modules[y][x-1]&&modules[y][x]===modules[y-1][x-1]){
result+=3;
}
}
}
return result+10*Math.max(0,Math.ceil(Math.abs(dark*20-size*size*10)/(size*size))-1);
};
export const qrMatrix=function(content)
{
const bytes=[...new TextEncoder().encode(content)];
const countBits=(version)=>version<10?8:16;
const dataLength=(version)=>qrCapacity(version)-QR_ECC_LENGTH[version]*QR_BLOCKS[version];
let version=1;
while(version<QR_BLOCKS.length&&4+countBits(version)+bytes.length*8>dataLength(version)*8){
version++;
}
if(version===QR_BLOCKS.length){
return null;
}
let bits='0100'+bytes.length.toString(2).padStart(countBits(version),'0')+bytes.map((byte)=>byte.toString(2).padStart(8,'0')).join('');
bits+='0'.repeat(Math.min(4,dataLength(version)*8-bits.length));
bits+='0'.repeat((8-bits.length%8)%8);
const data=bits.match(/.{8}/g).map((byte)=>parseInt(byte,2));
for(let pad=0xEC;data.length<dataLength(version);pad^=0xEC^0x11){
data.push(pad);
}
const size=version*4+17;
const modules=Array.from({length:size},()=>Array(size).fill(false));
const reserved=Array.from({length:size},()=>Array(size).fill(false));
const set=(x,y,value)=>
{
if(x>=0&&y>=0&&x<size&&y<size){
modules[y][x]=value;
reserved[y][x]=true;
}
};
for(let index=0;index<size;index++){
set(6,index,index%2===0);
set(index,6,index%2===0);
}
for(const[centerX,centerY]of[[3,3],[size-4,3],[3,size-4]]){
for(let y=-4;y<=4;y++){
for(let x=-4;x<=4;x++){
const distance=Math.max(Math.abs(x),Math.abs(y));
set(centerX+x,centerY+y,distance!==2&&distance!==4);
}
}
}
const alignCount=version===1?0:Math.floor(version/7)+2;
const alignStep=alignCount?Math.ceil((version*4+4)/(alignCount*2-2))*2:0;
const align=Array.from({length:alignCount},(unused,index)=>index===0?6:size-7-(alignCount-1-index)*alignStep);
align.forEach((centerY,row)=>align.forEach((centerX,column)=>
{
if(row===0&&column===0||row===0&&column===alignCount-1||row===alignCount-1&&column===0){
return;
}
for(let y=-2;y<=2;y++){
for(let x=-2;x<=2;x++){
set(centerX+x,centerY+y,Math.max(Math.abs(x),Math.abs(y))!==1);
}
}
}));
const drawFormat=(mask)=>
{
let remainder=mask;
for(let round=0;round<10;round++){
remainder=remainder<<1^(remainder>>>9)*0x537;
}
const format=(mask<<10|remainder)^0x5412;
const bit=(index)=>(format>>>index&1)===1;
for(let index=0;index<=5;index++){
set(8,index,bit(index));
}
set(8,7,bit(6));
set(8,8,bit(7));
set(7,8,bit(8));
for(let index=9;index<15;index++){
set(14-index,8,bit(index));
}
for(let index=0;index<8;index++){
set(size-1-index,8,bit(index));
}
for(let index=8;index<15;index++){
set(8,size-15+index,bit(index));
}
set(8,size-8,true);
};
drawFormat(0);
if(version>=7){
let remainder=version;
for(let round=0;round<12;round++){
remainder=remainder<<1^(remainder>>>11)*0x1F25;
}
const information=version<<12|remainder;
for(let index=0;index<18;index++){
const value=(information>>>index&1)===1;
const near=size-11+index%3;
const far=Math.floor(index/3);
set(near,far,value);
set(far,near,value);
}
}
const codewords=qrInterleave(data,version);
let position=0;
for(let right=size-1;right>=1;right-=2){
if(right===6){
right=5;
}
for(let vertical=0;vertical<size;vertical++){
for(const x of[right,right-1]){
const y=(right+1&2)===0?size-1-vertical:vertical;
if(!reserved[y][x]&&position<codewords.length*8){
modules[y][x]=(codewords[position>>>3]>>>7-(position&7)&1)===1;
position++;
}
}
}
}
const applyMask=(mask)=>
{
for(let y=0;y<size;y++){
for(let x=0;x<size;x++){
if(!reserved[y][x]&&QR_MASKS[mask](y,x)){
modules[y][x]=!modules[y][x];
}
}
}
};
let best=0;
let lowest=Infinity;
for(let mask=0;mask<QR_MASKS.length;mask++){
applyMask(mask);
drawFormat(mask);
const penalty=qrPenalty(modules);
if(penalty<lowest){
best=mask;
lowest=penalty;
}
applyMask(mask);
}
applyMask(best);
drawFormat(best);
return modules;
};
const qrImage=function(content)
{
const modules=content===''?null:qrMatrix(content);
if(!modules){
return null;
}
const NAMESPACE='http://www.w3.org/2000/svg';
const border=4;
const size=modules.length+border*2;
const svg=document.createElementNS(NAMESPACE,'svg');
svg.setAttribute('viewBox','0 0 '+size+' '+size);
svg.setAttribute('shape-rendering','crispEdges');
svg.setAttribute('role','img');
svg.setAttribute('aria-label',text('qr'));
const background=document.createElementNS(NAMESPACE,'rect');
background.setAttribute('width',String(size));
background.setAttribute('height',String(size));
background.setAttribute('fill','#fff');
const path=document.createElementNS(NAMESPACE,'path');
path.setAttribute('fill','#000');
path.setAttribute('d',modules.flatMap((line,y)=>line.map((dark,x)=>dark?'M'+(x+border)+' '+(y+border)+'h1v1h-1z':'')).join(''));
svg.append(background,path);
return svg;
};
let token='';
let mailed=false;
const copy=async function(value)
{
try{
await navigator.clipboard.writeText(value);
setStatus(text('copied'));
}catch{
setStatus(text('copyFailed'),true);
}
};
const copyButton=function(label,value,description=null)
{
const button=element('button',{type:'button',class:CLASSES.plain,'aria-label':description},[label]);
button.addEventListener('click',()=>copy(value));
return button;
};
const multiline=(value)=>element('p',{class:CLASSES.address},[value]);
const addressText=function(address)
{
let country=String(address.country??'');
try{
country=country===''?'':new Intl.DisplayNames([settings.locale],{type:'region'}).of(country)??country;
}catch{
}
return[address.name,address.street,[address.postcode,address.city].filter(Boolean).join(' '),country].filter(Boolean).join('\n');
};
const renderBank=function(bank,order)
{
if(!bank){
return[];
}
const copied=(label,shown,value)=>row(label,[shown+' ',copyButton(text('copy'),value,text('copyItem',label))],CLASSES.copy);
const image=qrImage(String(bank.code??''));
return[
element('h2',{},[text('transferTitle')]),
element('div',{class:CLASSES.bank},[
element('dl',{class:CLASSES.summary},[
copied(text('amount'),money(bank.amount,order.currency),(bank.amount/100).toFixed(2)),
bank.account?copied(text('account'),bank.account,bank.account):'',
copied('IBAN',bank.iban.replace(/(.{4})(?=.)/g,'$1 '),bank.iban),
bank.bic?row('BIC (SWIFT)',bank.bic):'',
bank.owner?row(text('accountOwner'),bank.owner):'',
copied(text('symbol'),bank.symbol,bank.symbol),
order.dueAt?row(text('due'),dateText(order.dueAt)):'',
]),
image?element('figure',{class:CLASSES.qr},[image,element('figcaption',{},[text('qr')])]):'',
]),
element('p',{class:CLASSES.hint},[text('afterPayment')]),
];
};
const renderContent=function(order)
{
const price=(amount)=>amount>0?money(amount,order.currency):text('free');
return[
element('h2',{},[text('orderContent')]),
element('dl',{class:CLASSES.summary},[
...order.items.map((item)=>row([item.quantity+' × ',item.url?element('a',{href:localUrl(item.url)},[item.name]):item.name,item.sku?' ('+item.sku+')':''],money(item.total,order.currency))),
row(order.delivery.name,price(order.delivery.price)),
row(order.payment.name,price(order.payment.price)),
row(text('total'),money(order.total,order.currency),CLASSES.total),
...order.vat.map((item)=>row(text('vatRow',new Intl.NumberFormat(settings.locale).format(item.rate)),money(item.vat,order.currency),CLASSES.hint)),
]),
settings.vat?'':element('p',{class:CLASSES.hint},[text('notVatPayer')]),
];
};
const renderCustomer=function(order)
{
const customer=order.customer;
if(!customer){
return[element('p',{class:CLASSES.hint},[text('anonymized')])];
}
const billing=customer.billing;
return[
customer.branch?[element('h2',{},[text('branch')]),multiline(addressText(customer.branch))]:[],
customer.street?[element('h2',{},[text(customer.branch?'customerAddress':'deliveryAddress')]),multiline(addressText(customer))]:[],
billing?[element('h2',{},[text('billingAddress')]),multiline([addressText(billing),billing.companyId?text('companyId')+': '+billing.companyId:'',billing.vatId?text('vatId')+': '+billing.vatId:''].filter(Boolean).join('\n'))]:[],
order.note?[element('h2',{},[text('customerNote')]),multiline(order.note)]:[],
].flat();
};
const withdrawField=(label,input)=>element('p',{class:CLASSES.field},[element('label',{},[element('span',{},[label]),input])]);
const withdrawForm=function(order,onBack)
{
const name=element('input',{type:'text',required:'',minlength:2,maxlength:100,autocomplete:'name',value:order.customer?.name??''});
const email=element('input',{type:'email',required:'',maxlength:254,autocomplete:'email',value:order.customer?.email??''});
const scope=element('textarea',{rows:3,maxlength:1000});
const confirm=element('button',{type:'submit'},[text('withdrawConfirm')]);
const back=element('button',{type:'button',class:CLASSES.plain},[text('withdrawBack')]);
const message=element('p',{role:'alert'});
const form=element('form',{class:CLASSES.form},[
element('div',{class:CLASSES.fields},[withdrawField(text('withdrawName'),name),withdrawField(text('withdrawEmail'),email)]),
withdrawField(text('withdrawScope'),scope),
message,
element('p',{class:CLASSES.submit},[confirm,' ',back]),
]);
back.addEventListener('click',()=>onBack());
form.addEventListener('submit',async(event)=>
{
event.preventDefault();
confirm.disabled=back.disabled=true;
message.textContent=text('withdrawSending');
try{
const result=await callApi({action:'withdraw',token,name:name.value.trim(),email:email.value.trim(),scope:scope.value.trim()});
if(result.ok){
renderOrder(result.data.order,result.data.bank??null);
setStatus(text('withdrawDone'));
part('status').scrollIntoView({block:'center'});
return;
}
message.textContent=errorText(result.data,result.status);
}catch{
message.textContent=text('network');
}
confirm.disabled=back.disabled=false;
});
return form;
};
const renderWithdrawal=function(order)
{
if(order.withdrawal){
return[
element('h2',{},[text('withdrawTitle')]),
element('dl',{class:CLASSES.summary},[
row(text('withdrawnAt'),dateText(order.withdrawal.at,true)),
row(text('name'),order.withdrawal.name??''),
row(text('email'),order.withdrawal.email??''),
row(text('withdrawalScope'),order.withdrawal.scope||text('withdrawalAll')),
]),
settings.withdrawalText?multiline(settings.withdrawalText):'',
];
}
if(!order.canWithdraw){
return[];
}
const open=element('button',{type:'button'},[text('withdrawOpen')]);
const box=element('div',{},[open]);
open.addEventListener('click',()=>
{
const form=withdrawForm(order,()=>
{
box.replaceChildren(open);
open.focus();
});
box.replaceChildren(form);
form.querySelector('input').focus();
});
return[
element('h2',{},[text('withdrawTitle')]),
element('p',{},[text('withdrawText'),order.withdrawUntil?' '+text('withdrawUntil',dateText(order.withdrawUntil)):'']),
box,
];
};
const renderOrder=function(order,bank)
{
const content=part('content');
const tracking=order.tracking?row(text('tracking'),/^https:\/\//.test(order.tracking)?element('a',{href:order.tracking,target:'_blank',rel:'noopener noreferrer'},[order.tracking]):order.tracking):'';
content.replaceChildren(...[
element('h2',{},[text('heading',order.number)]),
element('dl',{class:CLASSES.summary},[
row(text('state'),text('state_'+order.status),CLASSES.total),
row(text('created'),dateText(order.createdAt,true)),
tracking,
]),
element('p',{class:CLASSES.notice},[mailed&&order.customer?.email?text('keepLinkMail',order.customer.email):text('keepLink'),' ',copyButton(text('copyLink'),location.href)]),
...renderBank(bank,order),
...renderContent(order),
...renderCustomer(order),
...renderWithdrawal(order),
settings.seller?[element('h2',{},[text('seller')]),multiline(settings.seller)]:[],
order.termsUrl?element('p',{},[element('a',{href:localUrl(order.termsUrl)},[text('terms')])]):'',
].flat(Infinity).filter(Boolean));
content.hidden=false;
};
const initOrder=async function()
{
token=TOKEN_PATTERN.exec(location.hash)?.[1]??'';
part('content').hidden=true;
if(token===''){
setStatus(text(location.hash.length>1?'notFound':'noToken'),location.hash.length>1);
return;
}
setStatus(text('loading'));
const requested=token;
let result;
try{
result=await callApi({action:'status',token});
}catch{
setStatus(text('network'),true);
return;
}
if(requested!==token){
return;
}
if(!result.ok){
setStatus(result.data?.error==='order-not-found'?text('notFound'):errorText(result.data,result.status),true);
return;
}
const thanks=sessionValue(THANKS_KEY)===result.data.order.number;
sessionValue(THANKS_KEY,null);
setStatus(thanks?text('thanks'):'');
mailed=result.data.mailed===true;
renderOrder(result.data.order,result.data.bank??null);
};
if(settings&&root){
if(settings.page===PAGE_CART){
initCart();
}else{
initOrder();
addEventListener('hashchange',initOrder);
}
}
