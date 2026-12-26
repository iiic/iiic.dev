const SETTINGS_ELEMENT_ID='ddt-browser-reports-settings';
const ROOT_ID='ddt-browser-reports';
const MODES=Object.freeze({TOOL:'tool',DASHBOARD:'dashboard'});
const VALUE_STATES=Object.freeze({ENFORCE:'enforce',REPORT:'report',QUIET:'quiet',LIMIT:'limit'});
class ToolError extends Error{
constructor(message,code='',status=0)
{
super(message);
this.code=code;
this.status=status;
}
}
let settings={};
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const codeText=function(code,message)
{
const template=settings.texts?.codes?.[code];
return template?String(template).replace('%s',message):(message||code);
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
const names=classNames.filter(Boolean);
if(names.length){
node.className=names.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
const externalLink=function(url,label)
{
const link=element('a',[],[label]);
link.href=url;
link.target='_blank';
link.rel='noopener noreferrer';
return link;
};
const formatNumber=function(number)
{
try{
return new Intl.NumberFormat(settings.locale).format(number);
}catch{
return String(number);
}
};
const formatTime=function(seconds)
{
try{
return new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(seconds*1000));
}catch{
return new Date(seconds*1000).toISOString();
}
};
const formatDay=function(day)
{
try{
return new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeZone:'UTC'}).format(new Date(day+'T00:00:00Z'));
}catch{
return day;
}
};
let ajaxQueue=Promise.resolve();
const ajax=function(action,fields,errorKey)
{
const request=ajaxQueue.then(()=>ajaxNow(action,fields,errorKey));
ajaxQueue=request.catch(()=>{});
return request;
};
const ajaxNow=async function(action,fields,errorKey)
{
const timeout=Number(settings.ajaxTimeout)*1000;
let response;
try{
response=await fetch(settings.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.actions[action],[settings.nonceName]:settings.nonces[action],...fields}),
signal:AbortSignal.timeout(timeout),
});
}catch(error){
throw new ToolError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new ToolError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))),'',response.status);
}
return data.data;
};
const callApi=async function(token)
{
const timeout=Number(settings.timeout)*1000;
let response;
try{
response=await fetch(settings.endpoint,{
method:'GET',
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(timeout),
});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',Math.round(timeout/1000)):text('network',settings.endpoint),error?.name==='TimeoutError'?'timeout':'network');
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new ToolError(codeText(data.error,String(data.message??'').slice(0,300)),data.error,response.status);
}
throw new ToolError(response.status===404?text('notFound',settings.endpoint):text('http',response.status),'http',response.status);
}
if(!data||typeof data!=='object'||data.version!==settings.responseVersion){
throw new ToolError(text('invalid'),'invalid');
}
return data;
};
const fetchReports=async function(purpose,fields={})
{
const token=await ajax('token',{[settings.fields.purpose]:purpose,...fields},'tokenRequest');
return callApi(token.token);
};
class BrowserReportsTool{
#root;
#busy=false;
constructor(root)
{
this.#root=root;
for(const row of root.querySelectorAll('['+settings.attributes.row+']')){
this.#wire(row);
}
const cell=this.#stateCell(settings.rows.overview);
cell?.replaceChildren(text('notLoaded'));
if(settings.autoLoad){
this.#load();
}
}
#find(attribute,value='')
{
return this.#root.querySelector(value?`[${attribute}="${CSS.escape(value)}"]`:`[${attribute}]`);
}
#stateCell(id)
{
return this.#find(settings.attributes.row,id)?.cells[1]??null;
}
#status(message)
{
this.#find(settings.attributes.status)?.replaceChildren(message);
}
#notice(className,content)
{
this.#find(settings.attributes.notice)?.replaceChildren(...(content.length?[element('div',[settings.classes.notice,className,settings.classes.inline],[element('p',[],content)])]:[]));
}
#wire(row)
{
const id=row.getAttribute(settings.attributes.row);
const definition=settings.definitions?.[id];
const control=row.cells[2];
if(!definition||!control){
return;
}
if(definition.control===settings.controls.toggle){
const button=control.querySelector('button');
button?.addEventListener('click',()=>this.#save(id,button.value));
}else if(definition.control===settings.controls.select){
const select=control.querySelector('select');
select?.addEventListener('change',()=>this.#save(id,select.value));
}else if(definition.control===settings.controls.overview){
control.querySelector('button')?.addEventListener('click',()=>this.#load());
}
}
async #save(id,value)
{
const control=this.#find(settings.attributes.row,id)?.cells[2]?.querySelector('button, select')??null;
if(control){
control.disabled=true;
}
this.#status(text('saving'));
try{
const data=await ajax('setting',{[settings.fields.setting]:id,[settings.fields.value]:value},'settingFailed');
settings.settings[id]=data.value;
const cell=this.#stateCell(id);
const extra=cell?[...cell.querySelectorAll('p')]:[];
cell?.replaceChildren(element('strong',[],[data.label]),...extra);
if(settings.definitions[id].control===settings.controls.toggle){
const on=data.value===settings.on;
cell?.classList.toggle(settings.classes.statePrefix+'on',on);
cell?.classList.toggle(settings.classes.statePrefix+'off',!on);
if(control){
control.value=on?settings.off:settings.on;
control.textContent=on?text('turnOff'):text('turnOn');
}
}
this.#updateCsp(data.csp);
this.#addLogRow(data.entry);
if(settings.settings[settings.rows.receive]===settings.on&&!data.active&&Array.isArray(data.problems)&&data.problems.length){
this.#notice(settings.classes.noticeWarning,[text('saveInactive',data.problems.join('; '))]);
}else if(data.entry){
this.#notice(settings.classes.noticeInfo,[text('exportHint')]);
}
this.#status(text('saved'));
}catch(error){
if(control instanceof HTMLSelectElement){
control.value=settings.settings[id];
}
this.#notice(settings.classes.noticeError,[error instanceof ToolError?error.message:String(error)]);
this.#status('');
}finally{
if(control){
control.disabled=false;
}
}
}
#updateCsp(csp)
{
const cell=this.#stateCell(settings.rows.csp);
if(!cell||!csp||typeof csp.label!=='string'){
return;
}
cell.replaceChildren(element('strong',[],[csp.label]),element('p',[settings.classes.description],[String(csp.text??'')]));
cell.classList.toggle(settings.classes.statePrefix+'on',csp.reports===true);
cell.classList.toggle(settings.classes.statePrefix+'off',csp.reports!==true);
}
async #load()
{
if(this.#busy){
return;
}
this.#busy=true;
const control=this.#find(settings.attributes.row,settings.rows.overview)?.cells[2]??null;
const select=control?.querySelector('select')??null;
const button=control?.querySelector('button')??null;
const days=Number(select?.value??settings.periods?.[1]??7);
for(const node of[select,button]){
if(node){
node.disabled=true;
}
}
this.#status(text('loading'));
const cell=this.#find(settings.attributes.wide,settings.rows.overview)?.cells[0]??null;
try{
const data=await fetchReports(settings.purposes.overview,{[settings.fields.days]:String(days)});
this.#render(cell,data);
this.#stateCell(settings.rows.overview)?.replaceChildren(element('strong',[],[text('loaded',formatTime(Math.floor(Date.now()/1000)))]));
this.#status('');
await ajax('seen',{},'storeFailed').catch(()=>null);
}catch(error){
cell?.replaceChildren(element('div',[settings.classes.notice,settings.classes.noticeError,settings.classes.inline],[element('p',[],[error instanceof ToolError?text('loadFailed',error.message):text('unexpectedError')])]));
this.#status('');
if(!(error instanceof ToolError)){
console.error('Hlášení prohlížečů:',error);
}
}finally{
this.#busy=false;
for(const node of[select,button]){
if(node){
node.disabled=false;
}
}
}
}
#table(head,rows)
{
const headRow=element('tr',[],head.map((label)=>{
const cell=element('th',[],[label]);
cell.scope='col';
return cell;
}));
const body=element('tbody',[],rows.map((cells)=>element('tr',[],cells.map((content,index)=>{
const cell=element(index===0?'th':'td',[],[content]);
if(index===0){
cell.scope='row';
}
return cell;
}))));
return element('table',[settings.classes.widefat,settings.classes.striped],[element('thead',[],[headRow]),body]);
}
#typeLabel(type,disposition)
{
const name=String(settings.typeNames?.[type]??type);
const how=settings.dispositionNames?.[disposition]??'';
const state=settings.quietTypes?.includes(type)?VALUE_STATES.QUIET:disposition===VALUE_STATES.REPORT?VALUE_STATES.REPORT:disposition===VALUE_STATES.ENFORCE?VALUE_STATES.ENFORCE:'';
return element('span',[state?settings.classes.statePrefix+state:''],[how?text('typeWithHow',name,how):name]);
}
#periodLabel(days)
{
return days===1?text('periodToday'):text('periodDays',formatNumber(days));
}
#render(cell,data)
{
if(!cell){
return;
}
const perDay=Array.isArray(data.perDay)?data.perDay:[];
const totals=Array.isArray(data.totals)?data.totals:[];
const items=Array.isArray(data.items)?data.items:[];
const sum=(key)=>perDay.reduce((total,day)=>total+(Number(day?.[key])||0),0);
const parts=[element('p',[],[element('strong',[],[text('summary',this.#periodLabel(Number(data.days)),formatNumber(sum('received')),formatNumber(sum('stored')),formatNumber(sum('ignored')))])])];
for(const day of perDay){
if(Number(day.received)>=Number(data.limits?.daily)){
parts.push(element('p',[settings.classes.statePrefix+VALUE_STATES.LIMIT],[text('limitReached',formatDay(day.day),formatNumber(day.received))]));
}else if(Number(day.keys)>=Number(data.limits?.keys)){
parts.push(element('p',[settings.classes.statePrefix+VALUE_STATES.LIMIT],[text('keysReached',formatDay(day.day),formatNumber(day.keys))]));
}
}
if(!totals.length){
parts.push(element('p',[],[text('noReports')]));
}else{
parts.push(element('h4',[],[text('totalsTitle')]));
parts.push(this.#table([text('typeColumn'),text('countColumn'),text('kindsColumn'),text('lastColumn')],totals.map((total)=>[
this.#typeLabel(String(total.type),String(total.disposition)),formatNumber(Number(total.count)),formatNumber(Number(total.kinds)),formatTime(Number(total.lastAt)),
])));
parts.push(element('h4',[],[text('itemsTitle')]));
parts.push(this.#table([text('typeColumn'),text('pageColumn'),text('targetColumn'),text('detailColumn'),text('sourceColumn'),text('browserColumn'),text('countColumn'),text('lastColumn')],items.map((item)=>this.#itemCells(item,String(data.origin??settings.origin??'')))));
if(data.truncated){
parts.push(element('p',[settings.classes.description],[text('truncated',formatNumber(items.length))]));
}
}
if(perDay.length>1){
parts.push(element('h4',[],[text('perDayTitle')]));
parts.push(this.#table([text('dayColumn'),text('receivedColumn'),text('storedColumn'),text('ignoredColumn')],[...perDay].reverse().map((day)=>[
formatDay(String(day.day)),formatNumber(Number(day.received)),formatNumber(Number(day.stored)),formatNumber(Number(day.ignored)),
])));
}
cell.replaceChildren(element('div',[settings.classes.results],parts));
}
#itemCells(item,origin)
{
const page=String(item.document??'');
const pageCell=page.startsWith('/')&&/^https:\/\//.test(origin)?externalLink(origin+page,element('code',[],[page])):element('code',[],[page]);
const detail=[item.detail?element('code',[],[String(item.detail)]):''];
if(item.note){
const note=element('span',[settings.classes.description],[String(item.note)]);
note.lang='en';
detail.push(note);
}
return[
this.#typeLabel(String(item.type),String(item.disposition)),
pageCell,
item.target?element('code',[],[String(item.target)]):'',
detail,
item.source?element('code',[],[String(item.source)]):'',
String(settings.browserNames?.[item.browser]??item.browser??''),
formatNumber(Number(item.count)),
formatTime(Number(item.lastAt)),
];
}
#addLogRow(entry)
{
const body=this.#find(settings.attributes.log);
if(!body||!entry?.id){
return;
}
const row=element('tr',[],[entry.time,entry.user,entry.change,entry.result].map((value)=>element('td',[],[String(value??'')])));
row.dataset.id=entry.id;
for(const empty of[...body.rows].filter((item)=>item.cells.length===1)){
empty.remove();
}
body.prepend(row);
}
}
const showAlerts=function(alerts)
{
const notice=document.getElementById(settings.noticeId);
const list=notice?.querySelector('['+settings.listAttribute+']');
if(!notice||!list||!alerts.length){
return;
}
list.replaceChildren(...alerts.map((alert)=>element('li',[],[String(alert)])));
notice.hidden=false;
};
const checkReports=async function()
{
let data;
try{
data=await fetchReports(settings.purposes.check);
}catch(error){
await ajax('store',{[settings.fields.error]:error?.code||'error',[settings.fields.message]:String(error?.message??error)},'storeFailed').catch(()=>null);
return;
}
const stored=await ajax('store',{[settings.fields.result]:JSON.stringify(data)},'storeFailed').catch(()=>null);
showAlerts(Array.isArray(stored?.alerts)?stored.alerts:[]);
};
const wireDismiss=function()
{
const notice=document.getElementById(settings.noticeId);
const button=notice?.querySelector('['+settings.dismissAttribute+']');
button?.addEventListener('click',async()=>{
button.disabled=true;
try{
await ajax('seen',{},'dismissFailed');
notice.remove();
}catch(error){
button.disabled=false;
button.after(' ',error instanceof ToolError?error.message:String(error));
}
});
};
const startDashboard=function()
{
wireDismiss();
if(settings.due){
checkReports().catch((error)=>console.error('Hlášení prohlížečů:',error));
}
};
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
settings=JSON.parse(settingsElement.textContent??'{}');
if(settings.mode===MODES.DASHBOARD){
startDashboard();
}else{
const root=document.getElementById(ROOT_ID);
if(root){
new BrowserReportsTool(root);
}
}
}catch(error){
console.error('Hlášení prohlížečů:',error);
}
}
