const SETTINGS_ELEMENT_ID='ddt-prodej-nastaveni';
const ROOT_ATTRIBUTE='data-ddt-shop-admin';
const LIST_ATTRIBUTE='data-ddt-shop-list';
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const TOKEN_RESERVE=30;
const DEFAULT_FILTER='open';
const CLOSED_STATES=['done','cancelled'];
const STATE_CANCELLED='cancelled';
const PROVIDER_NONE='none';
const OPEN_STATES=['new','ready'];
const QUEUED_FULFILMENTS=['waiting','failed'];
const SENDABLE_FULFILMENTS=[...QUEUED_FULFILMENTS,'stopped','cancelled'];
const SYNC_ROUNDS=80;
const PRODUCTS_BATCH=5;
const CLASSES=Object.freeze({
filters:'ddt-shop-filters',
search:'ddt-shop-search',
flag:'ddt-shop-flag',
warn:'is-warning',
price:'ddt-shop-price',
columns:'ddt-shop-columns',
details:'ddt-shop-details',
address:'ddt-shop-address',
status:'ddt-shop-status',
actions:'ddt-shop-actions',
change:'ddt-shop-change',
total:'ddt-shop-total',
buttons:'ddt-shop-buttons',
});
const settings=(()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return data?.texts&&data?.classes&&typeof data.ajaxUrl==='string'?data:null;
}catch{
return null;
}
})();
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const script=[...document.querySelectorAll('script[type="module"][integrity]')].find((item)=>item.src===url);
const settle=()=>
{
if(script.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+url));
}else if(script.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(url));
}else{
return false;
}
return true;
};
if(!script){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+url));
}else if(!settle()){
script.addEventListener('load',settle,{once:true});
script.addEventListener('error',settle,{once:true});
}
});
const text=function(key,...values)
{
let index=0;
return String(settings.texts[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const element=function(tagName,attributes={},content=[])
{
const node=document.createElement(tagName);
for(const[name,value]of Object.entries(attributes)){
if(value!==null&&value!==undefined&&value!==false){
node.setAttribute(name,value===true?'':String(value));
}
}
node.append(...[content].flat(Infinity).filter((item)=>item!==null&&item!==undefined&&item!==''));
return node;
};
const button=function(label,className,onClick=null)
{
const node=element('button',{type:onClick?'button':'submit',class:className},[label]);
if(onClick){
node.addEventListener('click',()=>onClick(node));
}
return node;
};
const notice=(className,content)=>element('div',{class:settings.classes.notice+' '+className},[element('p',{},content)]);
const money=(amount,currency)=>new Intl.NumberFormat(settings.locale,{style:'currency',currency,trailingZeroDisplay:'stripIfInteger'}).format(amount/100);
const dateText=(seconds,withTime=true)=>new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',...withTime?{timeStyle:'short'}:{}}).format(new Date(seconds*1000));
const isSame=(wanted,stored)=>wanted!==null&&typeof wanted==='object'
?stored!==null&&typeof stored==='object'&&Object.keys(wanted).length===Object.keys(stored).length&&Object.entries(wanted).every(([name,value])=>isSame(value,stored[name]))
:wanted===stored;
const errorMessage=(error)=>error instanceof Error?error.message:String(error);
let dialogicPromise=null;
const getDialogic=function()
{
dialogicPromise??=Promise.all(DIALOGIC_MODULES.map(importVerified)).then((modules)=>modules[1].Dialogic);
dialogicPromise.catch(()=>
{
dialogicPromise=null;
});
return dialogicPromise;
};
const confirmDialog=async function(title,message,confirmLabel)
{
const Dialogic=await getDialogic();
return new Promise((resolve)=>
{
const confirmButton=button(confirmLabel,settings.classes.button+' '+settings.classes.buttonPrimary);
confirmButton.value=CONFIRM_VALUE;
const cancelButton=button(text('dismiss'),settings.classes.button);
cancelButton.value='';
const form=element('form',{},[element('p',{},[message]),element('p',{class:settings.classes.dialogButtons},[confirmButton,cancelButton])]);
const{scrollX,scrollY}=window;
const dialog=new Dialogic(title,{requireInteraction:true,silent:true,vibrate:0},settings.dialogicSettingsId);
if(window.scrollX!==scrollX||window.scrollY!==scrollY){
window.scrollTo(scrollX,scrollY);
}
(document.getElementById(dialog.getAttribute('aria-describedby')??'')??dialog).append(form);
let answered=false;
const answer=(confirmed)=>
{
if(answered){
return;
}
answered=true;
resolve(confirmed);
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
};
form.addEventListener('submit',(event)=>
{
event.preventDefault();
answer(event.submitter instanceof HTMLButtonElement&&event.submitter.value===CONFIRM_VALUE);
});
dialog.addEventListener('close',()=>answer(false));
cancelButton.focus({preventScroll:true});
});
};
let access=null;
const adminToken=async function()
{
if(access&&access.expires-TOKEN_RESERVE>Date.now()/1000){
return access;
}
const response=await fetch(settings.ajaxUrl,{method:'POST',body:new URLSearchParams({action:settings.action,[settings.nonceName]:settings.nonce}),credentials:'same-origin'});
const data=await response.json().catch(()=>null);
if(!data?.success||typeof data.data?.token!=='string'){
throw new Error(String(data?.data?.message??response.status));
}
access=data.data;
return access;
};
const callApi=async function(action,parameters={})
{
const{token,endpoint}=await adminToken();
let response;
try{
response=await fetch(endpoint,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({action,...parameters}),cache:'no-store',credentials:'omit'});
}catch{
throw new Error(text('network')+' '+text('not-deployed'));
}
const data=await response.json().catch(()=>null);
if(!response.ok){
if(data?.error==='not-migrated'||!data?.error){
throw new Error(text(data?.error??'not-deployed'));
}
throw new Error(text('failed',data.message??response.status));
}
if(data?.version!==settings.version){
throw new Error(text('versionMismatch'));
}
return data;
};
const initOrders=function(root)
{
const status=element('div',{class:CLASSES.status,role:'status'});
const view=element('div');
root.replaceChildren(status,view);
const state={filter:DEFAULT_FILTER,search:''};
let request=0;
const showStatus=(message,className='')=>
{
status.replaceChildren(...message===''?[]:[className===''?element('p',{},[message]):notice(className,[message])]);
};
const stateCell=(order)=>element('td',{},[
element('strong',{},[settings.statuses[order.status]??order.status]),
...[
order.status==='waiting'&&order.dueAt&&order.dueAt<Date.now()/1000?['overdue',true]:null,
order.withdrawn?['withdrawn',true]:null,
order.mailFailed?['mailFailed',true]:null,
order.anonymized?['anonymized',false]:null,
order.trouble?['troubleFlag',true]:null,
].filter(Boolean).map(([key,warning])=>[' ',element('span',{class:CLASSES.flag+(warning?' '+CLASSES.warn:'')},[text(key)])]),
order.fulfilment&&!order.trouble&&!['shipped','done','cancelled'].includes(order.status)?[' ',element('span',{class:CLASSES.flag},[settings.fulfilments[order.fulfilment]??order.fulfilment])]:'',
]);
const orderRow=(order)=>element('tr',{},[
element('td',{},[element('a',{href:'#'+order.id},[element('strong',{},[order.number])])]),
element('td',{},[dateText(order.createdAt)]),
element('td',{},[order.name||'–']),
stateCell(order),
element('td',{class:CLASSES.price},[order.pieces.toLocaleString(settings.locale)]),
element('td',{},[order.delivery,element('br'),order.payment]),
element('td',{class:CLASSES.price},[money(order.total,order.currency)]),
]);
const loadList=async(keepStatus=false)=>
{
const current=++request;
if(!keepStatus){
showStatus(text('loading'));
}
let data;
try{
data=await callApi('overview',state);
}catch(error){
if(current===request){
showStatus(errorMessage(error),settings.classes.error);
view.replaceChildren(element('p',{},[button(text('reload'),settings.classes.button,()=>loadList())]));
}
return;
}
if(current!==request){
return;
}
if(!keepStatus){
showStatus('');
}
const filters=element('ul',{class:CLASSES.filters},Object.entries(settings.filters).map(([name,label])=>
{
const item=button(label+' ',settings.classes.buttonLink,()=>
{
state.filter=name;
loadList();
});
item.append(element('span',{class:'count'},['('+(data.counts[name]??0).toLocaleString(settings.locale)+')']));
if(name===data.filter){
item.setAttribute('aria-current','true');
}
return element('li',{},[item]);
}));
const input=element('input',{type:'search',maxlength:100,value:state.search,placeholder:text('search'),'aria-label':text('search')});
const search=element('form',{class:CLASSES.search,role:'search'},[input,' ',button(text('searchButton'),settings.classes.button),' ',button(text('reload'),settings.classes.button,()=>loadList())]);
search.addEventListener('submit',(event)=>
{
event.preventDefault();
state.search=input.value.trim();
loadList();
});
const body=element('tbody',{},data.orders.map(orderRow));
const more=button(text('more'),settings.classes.button,async()=>
{
more.disabled=true;
try{
const next=await callApi('overview',{...state,before:data.orders.at(-1).id});
if(current!==request){
return;
}
data={...next,orders:next.orders.length?next.orders:data.orders};
body.append(...next.orders.map(orderRow));
more.hidden=!next.more;
}catch(error){
showStatus(errorMessage(error),settings.classes.error);
}
more.disabled=false;
});
more.hidden=!data.more;
view.replaceChildren(filters,search,...data.orders.length
?[
element('table',{class:settings.classes.table},[
element('thead',{},[element('tr',{},[['number'],['date'],['customer'],['state'],['pieces',CLASSES.price],['deliveryAndPayment'],['price',CLASSES.price]].map(([key,className])=>element('th',{scope:'col',class:className},[text(key)])))]),
body,
]),
element('p',{},[more]),
]
:[element('p',{},[text('none')])]);
};
const row=(label,value,className=null)=>element('div',{class:className},[element('dt',{},[label]),element('dd',{},[value])]);
const addressText=(address)=>[address.name,address.street,[address.postcode,address.city].filter(Boolean).join(' '),address.country?settings.countries[address.country]??address.country:''].filter(Boolean).join('\n');
const section=(title,content)=>element('section',{},[element('h2',{},[title]),content]);
const goodsTable=(order)=>element('table',{class:settings.classes.table},[
element('thead',{},[element('tr',{},[element('th',{scope:'col'},[text('goods')]),...['quantity','unitPrice','price'].map((key)=>element('th',{scope:'col',class:CLASSES.price},[text(key)]))])]),
element('tbody',{},[
...order.items.map((item)=>element('tr',{},[
element('td',{},[item.url?element('a',{href:item.url},[item.name]):item.name,item.sku?element('code',{},[item.sku]):'']),
element('td',{class:CLASSES.price},[item.quantity.toLocaleString(settings.locale)]),
element('td',{class:CLASSES.price},[money(item.price,order.currency)]),
element('td',{class:CLASSES.price},[money(item.total,order.currency)]),
])),
...[['delivery',order.delivery],['payment',order.payment]].map(([key,service])=>element('tr',{},[
element('td',{colspan:3},[text(key)+': '+service.name]),
element('td',{class:CLASSES.price},[service.price>0?money(service.price,order.currency):text('free')]),
])),
]),
element('tfoot',{},[
element('tr',{class:CLASSES.total},[element('th',{colspan:3,scope:'row'},[text('total')]),element('td',{class:CLASSES.price},[element('strong',{},[money(order.total,order.currency)])])]),
...order.vat.map((item)=>element('tr',{},[element('td',{colspan:3},[text('vatRow',item.rate.toLocaleString(settings.locale))]),element('td',{class:CLASSES.price},[money(item.vat,order.currency)])])),
]),
]);
const customerSection=(order)=>
{
const customer=order.customer;
if(!customer){
return section(text('customer'),[element('p',{},[text('anonymized')])]);
}
const billing=customer.billing;
return section(text('customer'),[
element('dl',{class:CLASSES.details},[
row(text('name'),customer.name),
row(text('email'),element('a',{href:'mailto:'+customer.email},[customer.email])),
customer.phone?row(text('phone'),element('a',{href:'tel:'+customer.phone.replace(/[^\d+]/g,'')},[customer.phone])):'',
customer.branch?row(text('branch'),element('span',{class:CLASSES.address},[addressText(customer.branch),' ',element('code',{},[customer.branch.id])])):'',
customer.street?row(text(customer.branch?'customerAddress':'deliveryAddress'),element('span',{class:CLASSES.address},[addressText(customer)])):'',
billing?row(text('billingAddress'),element('span',{class:CLASSES.address},[[addressText(billing),billing.companyId?text('companyId')+': '+billing.companyId:'',billing.vatId?text('vatId')+': '+billing.vatId:''].filter(Boolean).join('\n')])):'',
order.note?row(text('customerNote'),element('span',{class:CLASSES.address},[order.note])):'',
]),
]);
};
const changeSection=(order)=>
{
const select=element('select',{},Object.entries(settings.states).map(([value,label])=>element('option',{value,selected:value===order.state},[label])));
const paid=element('input',{type:'checkbox',checked:order.paid});
const tracking=element('input',{type:'text',maxlength:300,class:settings.classes.regularText,value:order.tracking??''});
const note=element('textarea',{rows:3,maxlength:2000});
note.value=order.adminNote??'';
const notify=element('input',{type:'checkbox',checked:settings.email.provider!==PROVIDER_NONE&&!order.anonymized});
notify.disabled=settings.email.provider===PROVIDER_NONE||order.anonymized;
const message=element('textarea',{rows:2,maxlength:2000});
message.disabled=notify.disabled;
const save=button(text('save'),settings.classes.button+' '+settings.classes.buttonPrimary);
const field=(key,input)=>element('p',{},[element('label',{},[text(key),input])]);
const check=(input,label)=>element('p',{},[element('label',{},[input,' ',label])]);
const form=element('form',{class:CLASSES.change},[
field('state',select),
check(paid,[text('paid'),order.paidAt?' ('+text('paidAt',dateText(order.paidAt))+')':'']),
field('trackingLabel',tracking),
field('adminNote',note),
check(notify,[settings.email.provider===PROVIDER_NONE?text('emailOff'):text('notify')]),
field('message',message),
element('p',{},[save]),
]);
form.addEventListener('submit',async(event)=>
{
event.preventDefault();
save.disabled=true;
showStatus(text('loading'));
try{
const result=await callApi('update',{id:order.id,updatedAt:order.updatedAt,set:{state:select.value,paid:paid.checked,tracking:tracking.value,adminNote:note.value},notify:notify.checked,message:message.value});
renderDetail(result);
if(result.note){
showStatus(text('saved')+' '+result.note,settings.classes.warning);
}else if(result.mail&&!result.mail.ok){
showStatus(text('savedMailFailed',result.mail.error?.message??''),settings.classes.warning);
}else{
showStatus(text(result.mail?'savedMail':'saved'),settings.classes.success);
}
}catch(error){
save.disabled=false;
showStatus(errorMessage(error),settings.classes.error);
}
status.scrollIntoView({block:'nearest'});
});
return section(text('change'),[form]);
};
const run=async(node,action)=>
{
node.disabled=true;
try{
await action();
}catch(error){
showStatus(errorMessage(error),settings.classes.error);
}
node.disabled=false;
status.scrollIntoView({block:'nearest'});
};
const actions=(order)=>element('p',{class:CLASSES.actions},[
order.token&&settings.orderUrl?element('a',{href:settings.orderUrl+'#'+order.token,target:'_blank',rel:'noopener noreferrer',class:settings.classes.button},[text('customerLink')]):'',
!order.anonymized&&settings.email.provider!==PROVIDER_NONE?button(text('resend'),settings.classes.button,(node)=>run(node,async()=>
{
showStatus(text('loading'));
const result=await callApi('resend',{id:order.id});
renderDetail(result);
showStatus(result.mail?.ok?text('resent'):text('resendFailed',result.mail?.error?.message??''),result.mail?.ok?settings.classes.success:settings.classes.error);
})):'',
!order.anonymized&&CLOSED_STATES.includes(order.state)?button(text('anonymize'),settings.classes.button+' '+settings.classes.buttonDelete,(node)=>run(node,async()=>
{
if(await confirmDialog(text('anonymizeTitle'),text('anonymizeText',order.number),text('anonymize'))){
renderDetail(await callApi('anonymize',{id:order.id}));
showStatus(text('saved'),settings.classes.success);
}
})):'',
order.state===STATE_CANCELLED?button(text('delete'),settings.classes.button+' '+settings.classes.buttonDelete,(node)=>run(node,async()=>
{
if(await confirmDialog(text('deleteTitle'),text('deleteText',order.number),text('delete'))){
await callApi('delete',{id:order.id});
showStatus(text('deleted'),settings.classes.success);
history.replaceState(null,'',location.pathname+location.search);
await loadList(true);
}
})):'',
]);
let unconfirmed=0;
const fulfilmentSection=(order)=>
{
const handed=order.fulfilment;
const open=OPEN_STATES.includes(order.state);
if(!handed&&(!settings.service||!open||order.delivery.kind==='pickup')){
return'';
}
if(!handed&&!order.fulfilmentReady){
return section(text('fulfilmentTitle'),[element('p',{class:settings.classes.description},[text('fulfilNoCarrier')])]);
}
const change=(action,parameters,message,failure)=>async()=>
{
showStatus(text('loading'));
const result=await callApi(action,{id:order.id,...parameters});
unconfirmed=action==='fulfil-cancel'&&result.note?order.id:0;
renderDetail(result);
showStatus(result.note?failure.replace('%s',result.note):message(),result.note?settings.classes.error:settings.classes.success);
};
const action=(label,perform,dialog=null,className='')=>button(text(label),settings.classes.button+className,(node)=>run(node,async()=>
{
if(!dialog||await confirmDialog(text(dialog[0]),text(dialog[1],order.number),text(label))){
await perform();
}
}));
const buttons=[];
if(settings.service&&order.fulfilmentReady&&open&&!order.anonymized&&(!handed||SENDABLE_FULFILMENTS.includes(handed.state))){
buttons.push(action(handed?'fulfilAgain':'fulfil',change('fulfil',{},()=>text('fulfilled'),text('fulfilFailed')),order.status==='waiting'?['fulfilTitle','fulfilText']:null,handed&&handed.state!=='failed'?'':' '+settings.classes.buttonPrimary));
}
if(settings.service&&handed){
if(QUEUED_FULFILMENTS.includes(handed.state)){
buttons.push(action('fulfilStop',change('fulfil-cancel',{},()=>text('fulfilStopped'),'%s')));
}
if(handed.state==='sent'&&order.fulfilmentCancel&&(open||order.state===STATE_CANCELLED)){
buttons.push(action('fulfilCancel',change('fulfil-cancel',{},()=>text('fulfilCancelled'),'%s'),['fulfilCancelTitle','fulfilCancelText']));
}
if(handed.state==='sent'&&(open||order.state===STATE_CANCELLED)||unconfirmed===order.id){
buttons.push(action('fulfilConfirm',change('fulfil-cancel',{confirmed:true},()=>text('fulfilCancelled'),'%s'),['fulfilConfirmTitle','fulfilConfirmText']));
}
}
return section(text('fulfilmentTitle'),[
handed?element('dl',{class:CLASSES.details},[
row(text('fulfilmentState'),[element('strong',{},[settings.fulfilments[handed.state]??handed.state]),handed.state==='sent'&&handed.sentAt?' ('+dateText(handed.sentAt)+')':'']),
handed.error?row(text('fulfilmentError'),handed.error):'',
handed.nextAt?row(text('fulfilmentNext'),dateText(handed.nextAt)):'',
handed.id?row(text('fulfilmentId'),handed.id):'',
handed.status?row(text('fulfilmentStatus'),handed.status):'',
handed.problem?row(text('fulfilmentProblem'),element('strong',{},[handed.problem])):'',
]):'',
settings.service&&handed&&handed.codAmount!==null&&handed.codAmount!==order.total?element('p',{},[element('strong',{},[text('codDifferent',money(handed.codAmount,order.currency),money(order.total,order.currency))])]):'',
settings.service&&handed?.state==='sent'&&!order.fulfilmentCancel&&(open||order.state===STATE_CANCELLED)?element('p',{class:settings.classes.description},[text('fulfilManualCancel')]):'',
buttons.length?element('p',{class:CLASSES.buttons},buttons):'',
]);
};
const renderDetail=function({order,events})
{
const tracking=order.tracking?row(text('tracking'),/^https:\/\//.test(order.tracking)?element('a',{href:order.tracking,target:'_blank',rel:'noopener noreferrer'},[order.tracking]):order.tracking):'';
const heading=element('h2',{tabindex:-1},[text('heading',order.number)]);
view.replaceChildren(
element('p',{},[element('a',{href:'#'},['← '+text('back')])]),
heading,
...order.withdrawal?[element('div',{class:settings.classes.notice+' '+settings.classes.warning},[
element('p',{},[element('strong',{},[text('withdrawalTitle')]),' ('+dateText(order.withdrawal.at)+')']),
element('p',{class:CLASSES.address},[[order.withdrawal.name,order.withdrawal.email,text('withdrawalScope')+': '+(order.withdrawal.scope||text('withdrawalAll'))].filter(Boolean).join('\n')]),
element('p',{},[text('withdrawalHelp')]),
])]:[],
element('div',{class:CLASSES.columns},[
element('div',{},[
element('dl',{class:CLASSES.details},[
row(text('state'),element('strong',{},[settings.statuses[order.status]??order.status])),
row(text('date'),dateText(order.createdAt)),
order.status==='waiting'&&order.dueAt?row(text('due'),dateText(order.dueAt,false)):'',
tracking,
]),
goodsTable(order),
customerSection(order),
]),
element('div',{},[
fulfilmentSection(order),
changeSection(order),
section(text('history'),[element('ul',{},events.map((event)=>element('li',{},[dateText(event.at)+' – '+String(settings.events[event.type]??event.type).replace('%s',({state:settings.states,fulfilment:settings.fulfilments}[event.type]??{})[event.detail]??event.detail)])))]),
]),
]),
actions(order),
);
heading.focus({preventScroll:true});
};
const route=async function()
{
const id=/^#(\d{1,15})$/.exec(location.hash)?.[1];
if(!id){
await loadList();
return;
}
const current=++request;
showStatus(text('loading'));
try{
const data=await callApi('detail',{id:Number(id)});
if(current===request){
showStatus('');
renderDetail(data);
}
}catch(error){
if(current===request){
showStatus(errorMessage(error),settings.classes.error);
view.replaceChildren(element('p',{},[element('a',{href:'#'},['← '+text('back')])]));
}
}
};
addEventListener('hashchange',route);
route();
};
const statusListeners=[];
const initEmail=function(root)
{
const output=element('div');
const status=element('div',{class:CLASSES.status,role:'status'});
root.replaceChildren(output,status);
const showStatus=(message,className='')=>
{
status.replaceChildren(...message===''?[]:[className===''?element('p',{},[message]):notice(className,[message])]);
};
const isCurrent=(stored)=>Object.entries(settings.email).every(([name,value])=>isSame(value,stored?.[name]));
const render=function(data)
{
statusListeners.forEach((listener)=>listener(data));
const provider=settings.email.provider;
const current=Boolean(data.updatedAt)&&isCurrent(data.settings);
const key=data.keys?.[provider]??null;
const lines=[
[current,text(current?'emailCurrent':data.updatedAt?'emailDifferent':'emailNever')],
provider===PROVIDER_NONE?[true,text('emailOff')]:null,
key?[key.present,text(key.present?'emailKeyPresent':'emailKeyMissing',key.variable)]:null,
settings.email.ownerNotify&&data.notifyMethod===PROVIDER_NONE?[false,text('notifyMethodNone')]:null,
data.catalog?[true,text('catalogPresent',data.catalog.products.toLocaleString(settings.locale))]:[false,text('catalogMissing')],
].filter(Boolean);
const send=button(text('emailSend'),settings.classes.button+(current?'':' '+settings.classes.buttonPrimary),async(node)=>
{
node.disabled=true;
showStatus(text('loading'));
try{
render(await callApi('settings',{settings:settings.email}));
showStatus(text('emailSent'),settings.classes.success);
}catch(error){
node.disabled=false;
showStatus(errorMessage(error),settings.classes.error);
}
});
send.disabled=!settings.emailValid;
const to=element('input',{type:'email',maxlength:254,class:settings.classes.regularText,value:settings.testEmail??''});
const test=button(text('emailTest'),settings.classes.button,async(node)=>
{
if(to.value.trim()===''||!to.reportValidity()){
to.focus();
return;
}
node.disabled=true;
showStatus(text('loading'));
try{
const{mail}=await callApi('test-email',{to:to.value.trim()});
showStatus(mail.ok?text('emailTestOk'):text('emailTestFailed',mail.error?.message??''),mail.ok?settings.classes.success:settings.classes.error);
}catch(error){
showStatus(errorMessage(error),settings.classes.error);
}
node.disabled=false;
});
to.addEventListener('keydown',(event)=>
{
if(event.key==='Enter'){
event.preventDefault();
test.click();
}
});
output.replaceChildren(
element('ul',{},lines.map(([ok,line])=>element('li',{class:ok?null:CLASSES.warn},[(ok?'✓ ':'⚠ ')+line]))),
element('p',{},[send]),
element('p',{class:settings.classes.description},[text(settings.emailValid?'emailUnsaved':'emailInvalid')]),
...current&&provider!==PROVIDER_NONE?[element('p',{},[element('label',{},[text('emailTestTo')+' ',to]),' ',test])]:[],
);
};
const load=async function()
{
showStatus(text('loading'));
try{
render(await callApi('status'));
showStatus('');
}catch(error){
showStatus(errorMessage(error),settings.classes.warning);
output.replaceChildren(element('p',{},[button(text('reload'),settings.classes.button,load)]));
}
};
load();
};
const fillSuggestions=function(service)
{
const option=(value,label='')=>element('option',{value,label:label===''||label===value?null:label});
const lists=(name)=>document.querySelectorAll('datalist['+LIST_ATTRIBUTE+'="'+name+'"]');
for(const list of lists('projects')){
list.replaceChildren(...(service.projects??[]).map((project)=>option(project.id,project.name)));
}
for(const list of lists('carriers')){
list.replaceChildren(...(service.carriers??[]).map((carrier)=>option(carrier.id,carrier.name)));
}
for(const list of lists('services')){
const carrier=list.closest('fieldset')?.querySelector('input[name$="[carrier]"]');
const fill=()=>list.replaceChildren(...((service.carriers??[]).find((item)=>item.id===carrier?.value.trim())?.services??[]).map((item)=>option(item.name)));
if(carrier){
carrier.oninput=fill;
}
fill();
}
};
const initFulfilment=function(root)
{
const output=element('div');
const status=element('div',{class:CLASSES.status,role:'status'});
const products=element('div');
root.replaceChildren(output,status,products);
const showStatus=(message,className='')=>
{
status.replaceChildren(...message===''?[]:[className===''?element('p',{},[message]):notice(className,[message])]);
};
const run=async(node,action)=>
{
node.disabled=true;
try{
await action();
}catch(error){
showStatus(errorMessage(error),settings.classes.error);
}
node.disabled=false;
};
const publish=(data)=>statusListeners.forEach((listener)=>listener(data));
const check=async()=>
{
showStatus(text('loading'));
const result=await callApi('fulfilment-check');
publish(result);
showStatus(result.note?result.note:text('serviceChecked'),result.note?settings.classes.error:settings.classes.success);
};
const synchronize=async()=>
{
let result=null;
for(let round=1;round<=SYNC_ROUNDS&&(!result||result.more);round++){
showStatus(text('serviceSyncing',round));
result=await callApi('fulfilment-sync',{force:round===1});
if(result.busy||result.note){
break;
}
}
publish(await callApi('status'));
showStatus(result.note||text(result.busy?'serviceBusy':result.more?'serviceContinues':'serviceSynced'),result.note?settings.classes.error:result.busy?settings.classes.warning:settings.classes.success);
};
const statusesSection=(statuses)=>
{
const selects=new Map(statuses.map((item)=>[item.status,element('select',{'aria-label':item.status},Object.entries(settings.statusActions).map(([value,label])=>element('option',{value,selected:value===item.action},[label])))]));
return[
element('h3',{},[text('statusesTitle')]),
element('p',{class:settings.classes.description},[text('statusesHelp')]),
...selects.size?[
element('table',{class:settings.classes.table},[
element('thead',{},[element('tr',{},['statusesStatus','statusesAction'].map((key)=>element('th',{scope:'col'},[text(key)])))]),
element('tbody',{},[...selects].map(([name,select])=>element('tr',{},[element('td',{},[element('code',{},[name])]),element('td',{},[select])]))),
]),
element('p',{},[button(text('statusesSave'),settings.classes.button,(node)=>run(node,async()=>
{
showStatus(text('loading'));
publish(await callApi('fulfilment-statuses',{statuses:Object.fromEntries([...selects].map(([name,select])=>[name,select.value]))}));
showStatus(text('saved'),settings.classes.success);
}))]),
]:[element('p',{},[text('statusesNone')])],
];
};
const loadProducts=async(notes=new Map())=>
{
const{products:list,counted}=await callApi('fulfilment-stock');
const known=list.some((product)=>product.stored!==null);
const number=(value)=>value===null?'–':value.toLocaleString(settings.locale);
const boxes=new Map();
const create=button(text('productsCreate'),settings.classes.button,(node)=>run(node,async()=>
{
const ids=[...boxes].filter(([,box])=>box.checked).map(([id])=>id);
if(!ids.length||!await confirmDialog(text('productsCreateTitle'),text('productsCreateText',ids.length),text('productsCreate'))){
return;
}
const failed=new Map();
for(let index=0;index<ids.length;index+=PRODUCTS_BATCH){
showStatus(text('productsCreating',index,ids.length));
for(const{id,note}of(await callApi('fulfilment-products',{ids:ids.slice(index,index+PRODUCTS_BATCH)})).results){
if(note){
failed.set(id,note);
}
}
}
await loadProducts(failed);
showStatus(failed.size?text('productsFailed',failed.size):text('productsCreated'),failed.size?settings.classes.error:settings.classes.success);
}));
const refresh=()=>
{
create.disabled=![...boxes.values()].some((box)=>box.checked);
};
const rows=list.map((product)=>
{
const box=element('input',{type:'checkbox',checked:notes.has(product.id)||known&&product.stored===null,'aria-label':text('productsSelect',product.name)});
box.addEventListener('change',refresh);
boxes.set(product.id,box);
return element('tr',{},[
element('td',{},[box]),
element('td',{},[product.name,known&&product.stored===null?[' ',element('span',{class:CLASSES.flag+' '+CLASSES.warn},[text('productsUnknown')])]:'',notes.has(product.id)?element('p',{class:CLASSES.warn},[notes.get(product.id)]):'']),
element('td',{},[element('code',{},[product.code])]),
...[number(product.stored),number(product.expected),counted&&product.unlimited?text('productsUnlimited'):number(product.stock??(counted?0:null))].map((value)=>element('td',{class:CLASSES.price},[value])),
]);
});
refresh();
products.replaceChildren(
element('h3',{},[text('productsTitle')]),
element('p',{class:settings.classes.description},[text(known?'productsHelp':'productsOff')]),
element('table',{class:settings.classes.table},[
element('thead',{},[element('tr',{},[element('td'),...[['productsName'],['productsCode'],['productsStored',CLASSES.price],['productsExpected',CLASSES.price],['productsFree',CLASSES.price]].map(([key,className])=>element('th',{scope:'col',class:className},[text(key)]))])]),
element('tbody',{},rows),
]),
element('p',{},[create]),
);
};
const render=function(data)
{
const report=data.fulfilment;
if(!report||data.settings?.fulfilment?.provider!==settings.email.fulfilment.provider){
output.replaceChildren(element('ul',{},[element('li',{class:CLASSES.warn},['⚠ '+text('serviceNotSent')])]));
products.replaceChildren();
return;
}
const{service,trouble}=report;
const stored=data.settings.fulfilment;
if(service){
fillSuggestions(service);
}
const project=settings.service.project;
const warnings=[
report.missing.length?text('serviceMissing',report.missing.join(', ')):'',
report.block?text('serviceBlocked',dateText(report.block.until),report.block.message):report.error?text('serviceError',dateText(report.errorAt),report.error):'',
service?.projects?.length&&project!==''&&!service.projects.some((item)=>item.id===project)?text('serviceProjectUnknown',project):'',
].filter(Boolean);
const branches=Object.values(stored.carriers).some((item)=>item.branches);
const focused=output.contains(document.activeElement)?document.activeElement.textContent:null;
const line=(key,value)=>element('div',{},[element('dt',{},[text(key)]),element('dd',{},[value])]);
output.replaceChildren(
...warnings.length?[element('ul',{},warnings.map((message)=>element('li',{class:CLASSES.warn},['⚠ '+message])))]:[],
element('dl',{class:CLASSES.details},[
line('serviceFinished',report.finishedAt?dateText(report.finishedAt):text('serviceNever')),
line('serviceStock',!stored.stock?text('serviceStockOff'):report.stockAt?text('serviceStockValue',report.stockCount.toLocaleString(settings.locale),dateText(report.stockAt)):text('serviceStockEmpty')),
branches?line('serviceBranches',report.branchesCount?report.branchesCount.toLocaleString(settings.locale):text('serviceBranchesNone')):'',
trouble.failed+trouble.stuck+trouble.problems>0?line('serviceTrouble',element('strong',{},[text('serviceTroubleValue',trouble.failed,trouble.stuck,trouble.problems)])):'',
service?line('serviceProjects',service.projects.map((item)=>item.id+(item.name&&item.name!==item.id?' ('+item.name+')':'')).join(', ')||'–'):'',
service?line('serviceCarriers',service.carriers.map((item)=>item.name||item.id).join(', ')||'–'):'',
]),
element('p',{class:CLASSES.buttons},[
button(text('serviceCheck'),settings.classes.button+(service?'':' '+settings.classes.buttonPrimary),(node)=>run(node,check)),
button(text('serviceSync'),settings.classes.button,(node)=>run(node,synchronize)),
button(text('productsLoad'),settings.classes.button,(node)=>run(node,async()=>
{
showStatus(text('loading'));
await loadProducts();
showStatus('');
})),
]),
...statusesSection(report.statuses),
);
if(focused!==null){
[...output.querySelectorAll('button')].find((node)=>node.textContent===focused)?.focus({preventScroll:true});
}
};
statusListeners.push(render);
};
if(settings){
const inits={orders:initOrders,fulfilment:initFulfilment,email:initEmail};
for(const[name,init]of Object.entries(inits)){
document.querySelectorAll('['+ROOT_ATTRIBUTE+'="'+name+'"]').forEach(init);
}
}
