const SETTINGS_ELEMENT_ID='ddt-rychlost-webu-settings';
const ROOT_ID='ddt-rychlost-webu';
const DATA_MODULE='analytics-data.mjs';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONTROLS=Object.freeze({TOGGLE:'toggle',SELECT:'select',CHECKBOXES:'checkboxes',TEXT:'text',RUN:'run',CRUX:'crux'});
const ROWS=Object.freeze({RUN:'run',CRUX:'crux'});
const ON='on';
const OFF='off';
const RATING_SYMBOLS=Object.freeze({good:'●',ni:'▲',poor:'■'});
const PERFORMANCE='performance';
const TREND_POINTS=8;
const FATAL_CODES=Object.freeze(['pagespeed-quota','pagespeed-key-invalid','pagespeed-key-blocked','pagespeed-key-restricted','pagespeed-api-disabled','network','http','invalid']);
const importVerified=(fileName)=>new Promise((resolve,reject)=>
{
const script=[...document.querySelectorAll('script[type="module"][integrity]')].find((node)=>new URL(node.src).pathname.endsWith('/'+fileName));
const settle=()=>
{
if(script.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+script.src));
}else if(script.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(script.src));
}else{
return false;
}
return true;
};
if(!script){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+fileName));
}else if(!settle()){
script.addEventListener('load',settle,{once:true});
script.addEventListener('error',settle,{once:true});
}
});
class ToolError extends Error{
constructor(message,code='')
{
super(message);
this.code=code;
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
const formatNumber=function(number,options={})
{
try{
return new Intl.NumberFormat(settings.locale,options).format(number);
}catch{
return String(number);
}
};
const formatTime=function(date,options={dateStyle:'medium',timeStyle:'short'})
{
try{
return new Intl.DateTimeFormat(settings.locale,options).format(date);
}catch{
return date.toLocaleString();
}
};
const formatDay=(date)=>formatTime(new Date(date+'T12:00:00Z'),{dateStyle:'medium',timeZone:'UTC'});
const metricText=function(metric,value)
{
if(metric==='cls'){
return formatNumber(value,{minimumFractionDigits:2,maximumFractionDigits:2});
}
return value>=1000?text('seconds',formatNumber(value/1000,{minimumFractionDigits:1,maximumFractionDigits:1})):text('milliseconds',formatNumber(Math.round(value)));
};
const rating=function(metric,value,lab=false)
{
const[good,poor]=(lab?settings.labThresholds:settings.fieldThresholds)?.[metric]??[Infinity,Infinity];
return value<=good?'good':(value<=poor?'ni':'poor');
};
const scoreRating=(score)=>score>=settings.scoreGood?'good':(score>=settings.scoreAverage?'ni':'poor');
const rated=function(value,band,title='')
{
const symbol=element('span',[],[RATING_SYMBOLS[band]+' ']);
symbol.setAttribute('aria-hidden','true');
const node=element('span',[settings.classes.statePrefix+band],[symbol,value,element('span',[settings.classes.screenReader],[' ('+(settings.ratingLabels?.[band]??band)+')'])]);
if(title){
node.title=title;
}
return node;
};
const deviceLabel=function(device)
{
const strategy=Object.entries(settings.formFactors??{}).find(([,formFactor])=>formFactor===device)?.[0]??device;
return settings.strategyLabels?.[strategy]??strategy;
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
let response;
try{
response=await fetch(settings.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.actions[action],[settings.nonceName]:settings.nonces[action],...fields}),
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new ToolError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
const error=new ToolError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
error.status=response.status;
error.data=data?.data??null;
throw error;
}
return data.data;
};
const callApi=async function(token)
{
const timeout=Number(settings.runTimeout)*1000;
let response;
try{
response=await fetch(settings.endpoint,{
method:'POST',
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
throw new ToolError(codeText(data.error,String(data.message??'')),data.error);
}
throw new ToolError(response.status===404?text('notFound',settings.endpoint):text('http',response.status),'http');
}
if(!data||typeof data!=='object'||data.version===undefined||!data.result){
throw new ToolError(text('invalid'),'invalid');
}
return data;
};
const measure=async function(job,onEntry,auto={})
{
const fields={[settings.fields.url]:job.url,[settings.fields.strategy]:job.strategy};
if(auto.mode){
fields[settings.fields.auto]=auto.mode;
fields[settings.fields.reason]=auto.reason;
}
const token=await ajax('token',fields,'tokenRequest');
onEntry(token.entry);
let data;
try{
data=await callApi(token.token);
}catch(error){
const failed=await ajax('store',{[settings.fields.id]:token.id,[settings.fields.error]:error.code||'error',[settings.fields.message]:error.message},'storeFailed').catch(()=>null);
onEntry(failed?.entry);
throw error;
}
const stored=await ajax('store',{[settings.fields.id]:token.id,[settings.fields.result]:JSON.stringify(data.result)},'storeFailed');
onEntry(stored.entry);
return stored;
};
const runQueue=async function(jobs,limit,run,shouldStop=()=>false)
{
const results=[];
let next=0;
const worker=async()=>{
while(next<jobs.length&&!shouldStop()){
const job=jobs[next++];
try{
results.push({job,value:await run(job)});
}catch(error){
results.push({job,error});
}
}
};
await Promise.all(Array.from({length:Math.max(1,Math.min(limit,jobs.length))},worker));
return results;
};
const allJobs=()=>(settings.pages??[]).flatMap((page)=>(settings.strategies??[]).map((strategy)=>({url:page.url,label:page.label,strategy})));
const runKey=(strategy,url)=>strategy+' '+url;
const reportUrl=function(url,strategy)
{
const address=new URL(settings.reportUrl);
address.searchParams.set('url',url);
address.searchParams.set('form_factor',strategy);
return address.href;
};
class PageSpeedTool{
#root;
#latest=new Map();
#running=new Map();
#busy=false;
#stop=false;
#data=null;
constructor(root)
{
this.#root=root;
for(const result of Array.isArray(settings.latest)?settings.latest:[]){
this.#latest.set(runKey(result.strategy,result.url),result);
}
for(const row of root.querySelectorAll('['+settings.attributes.row+']')){
this.#wire(row);
}
this.#find(settings.attributes.reload)?.addEventListener('click',()=>this.#loadCrux(true));
this.#renderRun();
this.#renderCrux(null);
this.#loadCrux(false);
}
#find(attribute,value='')
{
return this.#root.querySelector(value?`[${attribute}="${CSS.escape(value)}"]`:`[${attribute}]`);
}
#stateCell(id)
{
return this.#find(settings.attributes.row,id)?.cells[1]??null;
}
#wideCell(id)
{
return this.#find(settings.attributes.wide,id)?.cells[0]??null;
}
#status(message)
{
this.#find(settings.attributes.status)?.replaceChildren(message);
}
#notice(className,content)
{
const box=this.#find(settings.attributes.notice);
box?.replaceChildren(...(content.length?[element('div',[settings.classes.notice,className,settings.classes.inline],[element('p',[],content)])]:[]));
}
#wire(row)
{
const id=row.getAttribute(settings.attributes.row);
const definition=settings.definitions?.[id];
const control=row.cells[2];
if(!definition||!control){
return;
}
switch(definition.control){
case CONTROLS.SELECT:{
const select=control.querySelector('select');
select?.addEventListener('change',()=>this.#save(id,select.value,()=>{
select.value=settings.settings[id];
}));
break;
}
case CONTROLS.TOGGLE:{
const button=control.querySelector('button');
button?.addEventListener('click',()=>this.#save(id,button.value));
break;
}
case CONTROLS.CHECKBOXES:{
const boxes=[...control.querySelectorAll('input[type="checkbox"]')];
const value=()=>boxes.filter((box)=>box.checked||box.value===PERFORMANCE).map((box)=>box.value).join(',');
for(const box of boxes){
box.addEventListener('change',()=>this.#save(id,value(),()=>{
const saved=String(settings.settings[id]??'').split(',');
for(const item of boxes){
item.checked=saved.includes(item.value);
}
}));
}
break;
}
case CONTROLS.TEXT:{
const form=control.querySelector('form');
const input=form?.querySelector('input');
form?.addEventListener('submit',(event)=>{
event.preventDefault();
this.#save(id,input.value);
});
break;
}
case CONTROLS.RUN:
control.querySelector('button')?.addEventListener('click',()=>this.#busy?this.#requestStop():this.#measureAll());
break;
case CONTROLS.CRUX:
control.querySelector('button')?.addEventListener('click',()=>this.#loadCrux(true));
break;
}
}
async #save(id,value,revert=()=>{})
{
const row=this.#find(settings.attributes.row,id);
const controls=[...(row?.cells[2]?.querySelectorAll('select, button, input')??[])];
const disabled=controls.map((node)=>node.disabled);
controls.forEach((node)=>{
node.disabled=true;
});
this.#status(text('saving'));
try{
const data=await ajax('setting',{[settings.fields.setting]:id,[settings.fields.value]:value},'settingFailed');
settings.settings[id]=data.value;
settings.pages=Array.isArray(data.pages)?data.pages:settings.pages;
settings.strategies=Array.isArray(data.strategies)?data.strategies:settings.strategies;
settings.categories=Array.isArray(data.categories)?data.categories:settings.categories;
this.#showSetting(id,data.value,data.label);
this.#addLogRow(data.entry);
this.#notice('',[]);
this.#status(text('saved'));
this.#renderRun();
}catch(error){
revert();
this.#notice(settings.classes.noticeError,[error instanceof ToolError?error.message:String(error)]);
this.#status('');
}finally{
controls.forEach((node,index)=>{
node.disabled=disabled[index];
});
}
}
#showSetting(id,value,label)
{
const definition=settings.definitions[id];
const cell=this.#stateCell(id);
cell?.replaceChildren(element('strong',[],[label]));
const row=this.#find(settings.attributes.row,id);
if(definition.control===CONTROLS.TOGGLE){
const on=value===ON;
cell?.classList.toggle(settings.classes.statePrefix+'on',on);
cell?.classList.toggle(settings.classes.statePrefix+'off',!on);
const button=row?.cells[2]?.querySelector('button');
if(button){
button.value=on?OFF:ON;
button.textContent=on?text('turnOff'):text('turnOn');
}
}
if(definition.control===CONTROLS.TEXT){
const input=row?.cells[2]?.querySelector('input');
if(input){
input.value=value;
}
}
}
#renderRun()
{
const cell=this.#wideCell(ROWS.RUN);
const jobs=allJobs();
const button=this.#find(settings.attributes.row,ROWS.RUN)?.cells[2]?.querySelector('button');
if(button){
button.textContent=this.#busy?text('measureStop'):text('measureAll',formatNumber(jobs.length));
button.disabled=!jobs.length;
}
const times=[...this.#latest.values()].map((result)=>Number(result.savedAt)||0);
const newest=times.length?Math.max(...times):0;
this.#stateCell(ROWS.RUN)?.replaceChildren(newest?text('lastMeasured',formatTime(new Date(newest*1000))):text('neverMeasured'));
if(!cell){
return;
}
if(!jobs.length){
cell.replaceChildren(element('p',[],[text('noPages')]));
return;
}
const categories=settings.categories??[PERFORMANCE];
const metrics=['lcp','tbt','cls'];
const head=element('tr',[],[
text('pageColumn'),text('deviceColumn'),
...categories.map((category)=>settings.categoryLabels?.[category]??category),
...metrics.map((metric)=>{
const name=element('abbr',[],[settings.texts.metricNames?.[metric]??metric]);
name.title=settings.texts.metricTitles?.[metric]??'';
return name;
}),
text('measuredColumn'),'',
].map((label)=>{
const th=element('th',[],[label]);
th.scope='col';
return th;
}));
const body=element('tbody');
for(const job of jobs){
const key=runKey(job.strategy,job.url);
const result=this.#latest.get(key)??null;
const state=this.#running.get(key)??'';
const page=element('th',[],[externalLink(job.url,job.label)]);
page.scope='row';
const measureButton=element('button',[settings.classes.button,settings.classes.buttonSmall],[text('measure')]);
measureButton.type='button';
measureButton.disabled=state==='measuring'||this.#busy;
measureButton.addEventListener('click',()=>this.#measureOne(job));
const cells=[
page,
element('td',[],[deviceLabel(job.strategy)]),
...categories.map((category)=>{
const score=result?.scores?.[category];
return element('td',[],[typeof score==='number'?rated(formatNumber(score),scoreRating(score)):'–']);
}),
...metrics.map((metric)=>{
const value=result?.metrics?.[metric];
return element('td',[],[typeof value==='number'?rated(metricText(metric,value),rating(metric,value,true)):'–']);
}),
element('td',[],[state==='measuring'?text('measuringOne'):(state?state:(result?formatTime(new Date(result.savedAt*1000)):text('notMeasured')))]),
element('td',[],[measureButton]),
];
body.append(element('tr',[],cells));
if(result){
const details=this.#details(job,result);
const detailsCell=element('td',[],[details]);
detailsCell.colSpan=cells.length;
body.append(element('tr',[],[detailsCell]));
}
}
cell.replaceChildren(
element('table',[settings.classes.widefat,settings.classes.results],[element('thead',[],[head]),body]),
element('p',[settings.classes.description],[text('labNote')]),
);
}
#details(job,result)
{
const content=[];
const opportunities=Array.isArray(result.opportunities)?result.opportunities:[];
content.push(element('h4',[],[text('opportunities')]));
content.push(opportunities.length
?element('ul',[],opportunities.map((item)=>element('li',[],[item.title,item.display?' – '+item.display:'',item.savingsMs>0?' ('+text('savings',metricText('lcp',item.savingsMs))+')':''])))
:element('p',[],[text('noOpportunities')]));
for(const[category,part]of Object.entries(result.failing??{})){
if(!part?.count){
continue;
}
const items=Array.isArray(part.items)?part.items:[];
content.push(element('h4',[],[text('failing',settings.categoryLabels?.[category]??category,formatNumber(part.count))]));
content.push(element('ul',[],[...items.map((item)=>element('li',[],[item.title])),...(part.count>items.length?[element('li',[],[text('failingMore',formatNumber(part.count-items.length))])]:[])]));
}
if(Array.isArray(result.warnings)&&result.warnings.length){
content.push(element('h4',[],[text('warnings')]),element('ul',[],result.warnings.map((warning)=>element('li',[],[warning]))));
}
const notes=[];
const fieldNames=settings.texts.fieldCategories??{};
if(result.field?.page||result.field?.origin){
notes.push(text('fieldNote',fieldNames[result.field.page??'none']??'',fieldNames[result.field.origin??'none']??''));
}
if(result.finalUrl&&result.finalUrl!==result.url){
notes.push(text('finalUrl',result.finalUrl));
}
if(result.keyless){
notes.push(text('keyless')+'.');
}
if(result.lighthouseVersion){
notes.push(text('lighthouse',result.lighthouseVersion)+'.');
}
const trend=(settings.history?.[runKey(job.strategy,job.url)]??[]).slice(-TREND_POINTS);
if(trend.length>1){
notes.push(text('scoreTrend',trend.map(([,score])=>formatNumber(score)).join(' → '))+'.');
}
content.push(element('p',[settings.classes.description],[notes.join(' '),notes.length?' ':'',externalLink(reportUrl(job.url,job.strategy),text('fullReport'))]));
return element('details',[],[element('summary',[],[text('details')]),...content]);
}
#remember(job,stored)
{
const key=runKey(job.strategy,job.url);
if(stored?.result){
this.#latest.set(key,stored.result);
}
if(Array.isArray(stored?.history)){
settings.history={...settings.history,[key]:stored.history};
}
}
async #measureOne(job)
{
const key=runKey(job.strategy,job.url);
this.#running.set(key,'measuring');
this.#renderRun();
try{
this.#remember(job,await measure(job,(entry)=>this.#addLogRow(entry)));
this.#running.delete(key);
this.#notice('',[]);
}catch(error){
this.#running.set(key,error instanceof ToolError?error.message:String(error));
this.#notice(settings.classes.noticeWarning,[error instanceof ToolError?error.message:String(error)]);
}
this.#renderRun();
}
async #measureAll()
{
const jobs=allJobs();
if(!jobs.length||this.#busy){
return;
}
this.#busy=true;
this.#stop=false;
let done=0;
let failed=0;
const progress=()=>this.#status(text('measuring',formatNumber(done+failed+1>jobs.length?jobs.length:done+failed+1),formatNumber(jobs.length)));
progress();
this.#renderRun();
await runQueue(jobs,Number(settings.concurrency)||1,async(job)=>{
const key=runKey(job.strategy,job.url);
this.#running.set(key,'measuring');
this.#renderRun();
try{
this.#remember(job,await measure(job,(entry)=>this.#addLogRow(entry)));
this.#running.delete(key);
done++;
}catch(error){
this.#running.set(key,error instanceof ToolError?error.message:String(error));
failed++;
if(!error?.code||FATAL_CODES.includes(error.code)){
this.#stop=true;
this.#notice(settings.classes.noticeWarning,[error.message]);
}
}
progress();
this.#renderRun();
},()=>this.#stop);
this.#busy=false;
this.#status(failed?text('measuredErrors',formatNumber(done),formatNumber(jobs.length),formatNumber(failed)):(this.#stop?text('stopped'):text('measured',formatNumber(done),formatNumber(jobs.length))));
this.#renderRun();
}
#requestStop()
{
this.#stop=true;
this.#status(text('stopped'));
}
async #loadCrux(fresh)
{
try{
this.#data??=await importVerified(DATA_MODULE);
}catch(error){
console.error('Rychlost webu:',error);
this.#notice(settings.classes.noticeError,[String(error?.message??error)]);
return;
}
this.#renderCrux(this.#data.getRecord(settings.source));
if(!fresh&&!this.#data.isStale(settings.source)){
return;
}
const button=this.#find(settings.attributes.row,ROWS.CRUX)?.cells[2]?.querySelector('button');
if(button){
button.disabled=true;
}
this.#status(text('cruxLoading'));
try{
const result=await this.#data.load(settings.source,{fresh});
this.#renderCrux(result.record);
this.#status(result.warning?text('cruxFailed',result.warning):'');
}catch(error){
this.#status(text('cruxFailed',this.#data.errorText(error)));
}finally{
if(button){
button.disabled=false;
}
}
}
#renderCrux(record)
{
const state=this.#stateCell(ROWS.CRUX);
state?.replaceChildren(record?.savedAt?text('cruxLoaded',formatTime(new Date(record.savedAt*1000))):text('cruxNever'));
const report=record?.report??null;
if(typeof report?.settings?.key==='boolean'){
document.querySelector('['+settings.attributes.key+']')?.replaceChildren(text(report.settings.key?'keySet':'keyMissing',settings.keySecret));
}
const cell=this.#wideCell(ROWS.CRUX);
if(!cell){
return;
}
const crux=report?.crux??null;
if(!crux){
cell.replaceChildren(element('p',[],[text('cruxNever')]));
return;
}
if(crux.error){
cell.replaceChildren(element('div',[settings.classes.notice,settings.classes.noticeWarning,settings.classes.inline],[element('p',[],[codeText(crux.error.code,String(crux.error.message??''))])]));
return;
}
const metrics=settings.fieldMetrics??[];
const head=element('tr',[],[text('pageColumn'),text('deviceColumn'),...metrics.map((metric)=>{
const name=element('abbr',[],[settings.texts.metricNames?.[metric]??metric]);
name.title=settings.texts.metricTitles?.[metric]??'';
return name;
})].map((label)=>{
const th=element('th',[],[label]);
th.scope='col';
return th;
}));
const body=element('tbody');
let period=null;
const addRow=(label,formFactor,data)=>{
const header=element('th',[],label);
header.scope='row';
if(!data||data.error){
const empty=element('td',[],[data?.error?.code==='crux-no-data'||!data?text('cruxNoData'):codeText(data.error.code,String(data.error.message??''))]);
empty.colSpan=metrics.length;
body.append(element('tr',[],[header,element('td',[],[deviceLabel(formFactor)]),empty]));
return;
}
period??=data.period;
body.append(element('tr',[],[header,element('td',[],[deviceLabel(formFactor)]),...metrics.map((metric)=>{
const value=data.metrics?.[metric];
if(typeof value?.p75!=='number'){
return element('td',[],['–']);
}
const shares=[value.good,value.ni,value.poor].map((part)=>typeof part==='number'?formatNumber(part,{style:'percent',maximumFractionDigits:0}):'–');
return element('td',[],[rated(metricText(metric,value.p75),rating(metric,value.p75),text('cruxShares',...shares))]);
})]));
};
for(const[formFactor,data]of Object.entries(crux.origin?.current??{})){
addRow([text('cruxSite')],formFactor,data);
}
for(const item of Array.isArray(crux.urls)?crux.urls:[]){
for(const[formFactor,data]of Object.entries(item.current??{})){
addRow([externalLink(item.url,(settings.pages??[]).find((page)=>page.url===item.url)?.label??item.url)],formFactor,data);
}
}
const notes=[];
if(period?.firstDate&&period?.lastDate){
notes.push(text('cruxPeriod',formatDay(period.firstDate),formatDay(period.lastDate)));
}
if(!(crux.urls??[]).length&&settings.settings?.crux_pages!==ON){
notes.push(text('cruxSkipped'));
}
if(crux.cachedAt){
notes.push(text('cruxCached',formatTime(new Date(crux.cachedAt))));
}
cell.replaceChildren(element('table',[settings.classes.widefat,settings.classes.results],[element('thead',[],[head]),body]),element('p',[settings.classes.description],[notes.join(' ')]));
}
#addLogRow(entry)
{
const body=this.#find(settings.attributes.log);
if(!body||!entry?.id){
return;
}
const row=element('tr',[],[entry.time,entry.user,entry.change,entry.result].map((value)=>element('td',[],[String(value??'')])));
row.dataset.id=entry.id;
const existing=[...body.rows].find((item)=>item.dataset.id===entry.id);
if(existing){
existing.replaceWith(row);
return;
}
for(const empty of[...body.rows].filter((item)=>item.cells.length===1)){
empty.remove();
}
body.prepend(row);
}
}
const wireDismiss=function()
{
const notice=document.getElementById(settings.noticeId);
const button=notice?.querySelector('['+settings.dismissAttribute+']');
button?.addEventListener('click',async()=>{
button.disabled=true;
try{
await ajax('dismiss',{[settings.fields.alerts]:button.getAttribute(settings.dismissAttribute)??''},'dismissFailed');
notice.remove();
}catch(error){
button.disabled=false;
button.after(' ',error instanceof ToolError?error.message:String(error));
}
});
};
let autoStarted=false;
const autoStatus=function(message,className='')
{
const notice=document.getElementById(settings.autoNoticeId);
if(!notice){
return;
}
notice.hidden=false;
if(className){
notice.classList.remove(settings.classes.noticeInfo);
notice.classList.add(className);
}
notice.querySelector('['+settings.statusAttribute+']')?.replaceChildren(message);
};
const runAuto=async function(reason)
{
const jobs=allJobs();
if(autoStarted||!jobs.length){
return;
}
autoStarted=true;
const progressKey=reason===settings.auto.deploy?'autoDeploy':'autoInterval';
let finished=0;
let measured=0;
const scores=[];
const run=async(job,mode)=>{
autoStatus(text(progressKey,formatNumber(Math.min(finished+1,jobs.length)),formatNumber(jobs.length)));
try{
const stored=await measure(job,()=>{},{mode,reason});
measured++;
const score=stored?.result?.scores?.[PERFORMANCE];
if(job.url===settings.pages[0]?.url&&typeof score==='number'){
scores.push(formatNumber(score)+' ('+deviceLabel(job.strategy)+')');
}
}finally{
finished++;
}
};
let stop=false;
try{
await run(jobs[0],settings.auto.start);
}catch(error){
if(error?.status===409){
autoStatus(text('autoLocked'));
return;
}
if(!error?.code||FATAL_CODES.includes(error.code)){
autoStatus(text('autoFailed',error instanceof ToolError?error.message:String(error)),settings.classes.noticeWarning);
return;
}
}
await runQueue(jobs.slice(1),Number(settings.concurrency)||1,async(job)=>{
try{
await run(job,settings.auto.next);
}catch(error){
stop||=!error?.code||FATAL_CODES.includes(error.code);
throw error;
}
},()=>stop);
autoStatus(text('autoDone',formatNumber(measured),formatNumber(jobs.length),scores.length?text('autoScores',scores.join(', ')):''),measured===jobs.length?settings.classes.noticeSuccess:settings.classes.noticeWarning);
};
const newestDeployment=function(record)
{
let newest='';
for(const items of Object.values(record?.history?.[settings.deploymentsSeries]??{})){
for(const item of Array.isArray(items)?items:[]){
if(typeof item?.[0]==='string'&&item[0]>newest){
newest=item[0];
}
}
}
return newest;
};
let scheduledDeployment='';
const onDeployment=function(deployment)
{
const time=Date.parse(deployment);
if(autoStarted||!deployment||deployment<=scheduledDeployment||deployment<=settings.measuredDeployment||!Number.isFinite(time)||time<=settings.lastRun*1000||Date.now()<settings.lockedUntil*1000){
return;
}
scheduledDeployment=deployment;
const wait=time+settings.delay*1000-Date.now();
if(wait>0){
autoStatus(text('autoWaiting',formatTime(new Date(time),{timeStyle:'short'})));
setTimeout(()=>runAuto(settings.auto.deploy),Math.min(wait,settings.delay*1000));
return;
}
runAuto(settings.auto.deploy);
};
const startDashboard=function()
{
wireDismiss();
if(settings.reason){
runAuto(settings.reason);
return;
}
if(!settings.afterDeploy){
return;
}
onDeployment(settings.deployment);
importVerified(DATA_MODULE).then((data)=>{
data.subscribe((id,record)=>{
if(id===settings.cloudflareSource){
onDeployment(newestDeployment(record));
}
});
}).catch(()=>{});
};
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
try{
settings=JSON.parse(settingsElement.textContent??'{}');
const root=document.getElementById(ROOT_ID);
if(settings.mode==='tool'&&root){
new PageSpeedTool(root);
}else if(settings.mode==='dashboard'){
startDashboard();
}
}catch(error){
console.error('Rychlost webu:',error);
}
}
