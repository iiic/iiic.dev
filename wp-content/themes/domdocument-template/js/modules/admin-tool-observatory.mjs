const SETTINGS_ELEMENT_ID='ddt-http-observatory-settings';
const ROOT_ID='ddt-http-observatory';
const MODES=Object.freeze({TOOL:'tool',DASHBOARD:'dashboard'});
const DATA_MODULE='analytics-data.mjs';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const TEST_STATES=Object.freeze({PASS:'pass',FAIL:'fail',NONE:'none',WORSE:'worse'});
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const script=[...document.querySelectorAll('script[type="module"][integrity]')].find((node)=>node.src===url);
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
const formatModifier=(value)=>value>0?'+'+formatNumber(value):value<0?'\u2212'+formatNumber(-value):'0';
const htmlText=function(html)
{
if(typeof html!=='string'||!html.trim()){
return'';
}
const body=new DOMParser().parseFromString(html,'text/html').body;
for(const hidden of[...body.querySelectorAll('script, style, template, noscript')]){
hidden.remove();
}
for(const code of[...body.querySelectorAll('code')]){
code.replaceWith('`'+(code.textContent??'').replaceAll('`','')+'`');
}
const value=(body.textContent??'').replace(/\s+/g,' ').trim();
return value==='None'?'':value;
};
const codeParts=(value)=>String(value).split('`').map((part,index)=>index%2?element('code',[],[part]):part);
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
const error=new ToolError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))),'',response.status);
error.data=data?.data??null;
throw error;
}
return data.data;
};
const callObservatory=async function(method,path,target)
{
const timeout=Number(settings.timeout)*1000;
let response;
try{
response=await fetch(settings.apiUrl+path+'?host='+encodeURIComponent(target),{
method,
headers:{Accept:'application/json'},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(timeout),
});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',Math.round(timeout/1000)):text('network',new URL(settings.apiUrl).host),error?.name==='TimeoutError'?'timeout':'network');
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
const template=settings.texts?.codes?.[data.error];
const message=String(data.message??'').slice(0,200);
throw new ToolError(template?String(template).replace('%s',message||data.error):(message||data.error),data.error,response.status);
}
throw new ToolError(text('http',response.status),'http',response.status);
}
if(!data||typeof data!=='object'){
throw new ToolError(text('invalid'),'invalid');
}
return data;
};
const buildResult=function(summary,tests)
{
const result={
id:summary.id,
scannedAt:String(summary.scanned_at??''),
grade:summary.grade,
score:summary.score,
algorithm:summary.algorithm_version,
statusCode:summary.status_code,
passed:summary.tests_passed,
failed:summary.tests_failed,
quantity:summary.tests_quantity,
tests:{},
};
for(const[name,test]of Object.entries(tests??{})){
if(!test||typeof test!=='object'){
continue;
}
result.tests[name]={
pass:typeof test.pass==='boolean'?test.pass:null,
result:String(test.result??''),
modifier:Number.isInteger(test.score_modifier)?test.score_modifier:0,
description:htmlText(test.score_description),
recommendation:htmlText(test.recommendation),
link:typeof test.link==='string'?test.link:'',
};
}
return result;
};
const scanSite=async function(reason,auto='',onEntry=null)
{
const started=await ajax('start',{[settings.fields.reason]:reason,...(auto?{[settings.fields.auto]:auto}:{})},'startFailed');
onEntry?.(started.entry);
let result;
try{
const summary=await callObservatory('POST',settings.scanPath,started.target);
if(!Number.isInteger(summary.id)||typeof summary.grade!=='string'||!Number.isInteger(summary.score)){
throw new ToolError(text('invalid'),'invalid');
}
let tests=null;
try{
const analyzed=await callObservatory('GET',settings.analyzePath,started.target);
if(analyzed?.scan?.id===summary.id&&analyzed.tests&&typeof analyzed.tests==='object'){
tests=analyzed.tests;
}
}catch{
tests=null;
}
result=buildResult(summary,tests);
}catch(error){
const stored=await ajax('store',{[settings.fields.id]:started.id,[settings.fields.error]:error?.code||'error',[settings.fields.message]:String(error?.message??error)},'storeFailed').catch(()=>null);
if(stored?.entry){
onEntry?.(stored.entry);
}
throw error;
}
const stored=await ajax('store',{[settings.fields.id]:started.id,[settings.fields.result]:JSON.stringify(result)},'storeFailed');
onEntry?.(stored.entry);
return{started,stored};
};
class ObservatoryTool{
#root;
#view={latest:null,changes:{worse:[],better:[],algorithm:false},history:[]};
#busy=false;
constructor(root)
{
this.#root=root;
this.#view=settings.view??this.#view;
for(const row of root.querySelectorAll('['+settings.attributes.row+']')){
this.#wire(row);
}
this.#render();
if(settings.autoFirst){
this.#scan(settings.reasons.first);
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
const box=this.#find(settings.attributes.notice);
box?.replaceChildren(...(content.length?[element('div',[settings.classes.notice,className,settings.classes.inline],content.some((part)=>part instanceof HTMLElement&&part.tagName!=='A'&&part.tagName!=='CODE')?content:[element('p',[],content)])]:[]));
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
}else{
control.querySelector('button')?.addEventListener('click',()=>this.#scan(settings.reasons.manual));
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
cell?.replaceChildren(element('strong',[],[data.label]));
if(settings.definitions[id].control===settings.controls.toggle){
const on=data.value===settings.on;
cell?.classList.toggle(settings.classes.statePrefix+'on',on);
cell?.classList.toggle(settings.classes.statePrefix+'off',!on);
if(control){
control.value=on?settings.off:settings.on;
control.textContent=on?text('turnOff'):text('turnOn');
}
}
this.#addLogRow(data.entry);
this.#notice('',[]);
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
async #scan(reason)
{
if(this.#busy){
return;
}
this.#busy=true;
const button=this.#find(settings.attributes.row,settings.rows.scan)?.cells[2]?.querySelector('button')??null;
if(button){
button.disabled=true;
}
this.#notice('',[]);
this.#status(text(reason===settings.reasons.first?'firstScan':'scanning',settings.target));
try{
const{stored}=await scanSite(reason,'',(entry)=>this.#addLogRow(entry));
this.#view=stored.view??this.#view;
this.#render();
const latest=this.#view.latest;
const alerts=Array.isArray(stored.alerts)?stored.alerts:[];
if(alerts.length){
this.#notice(settings.classes.noticeWarning,[element('p',[],[element('strong',[],[text('worse')])]),element('ul',[],alerts.map((alert)=>element('li',[],[alert])))]);
}else if(latest){
this.#notice(settings.classes.noticeSuccess,[text('scanDone',latest.summary)]);
}
this.#status('');
}catch(error){
this.#notice(settings.classes.noticeError,[error instanceof ToolError?text('scanFailed',error.message):text('unexpectedError')]);
this.#status('');
if(!(error instanceof ToolError)){
console.error('HTTP Observatory:',error);
}
}finally{
this.#busy=false;
if(button){
button.disabled=false;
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
return element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.results],[element('thead',[],[headRow]),body]);
}
#testCells(test)
{
const state=test.pass===true?TEST_STATES.PASS:test.pass===false?TEST_STATES.FAIL:TEST_STATES.NONE;
const title=[element('strong',[],[test.title])];
if(test.hint){
title.push(element('span',[settings.classes.description],[test.hint]));
}
const mozilla=element('div',[],[]);
mozilla.lang='en';
if(test.description){
mozilla.append(element('p',[],codeParts(test.description)));
}
if(test.recommendation){
const recommendation=element('p',[],[element('strong',[],[text('recommendation')]),' ',...codeParts(test.recommendation)]);
recommendation.querySelector('strong').lang=document.documentElement.lang||'';
mozilla.append(recommendation);
}
const cells=[title,element('span',[settings.classes.statePrefix+state],[text(state)]),formatModifier(test.modifier),mozilla];
if(test.link){
const more=externalLink(test.link,text('more'));
more.lang=document.documentElement.lang||'';
mozilla.append(element('p',[],[more]));
}
return cells;
}
#render()
{
const latest=this.#view?.latest??null;
this.#stateCell(settings.rows.scan)?.replaceChildren(latest?element('strong',[],[text('lastScan',latest.summary,latest.saved,latest.reason)]):text('neverScanned'));
const cell=this.#find(settings.attributes.wide,settings.rows.scan)?.cells[0]??null;
if(!cell){
return;
}
if(!latest){
cell.replaceChildren();
return;
}
const parts=[];
const grade=element('span',[settings.classes.statePrefix+'grade'],[latest.grade]);
parts.push(element('p',[],[
grade,' ',element('strong',[],[latest.summary]),
latest.statusCode&&latest.statusCode!==200?' ('+text('statusCode',latest.statusCode)+')':'',
' – ',externalLink(latest.details,text('details')),', ',externalLink(settings.scoringUrl,text('scoring')),
]));
const changes=this.#view.changes??{};
if(changes.algorithm){
parts.push(element('p',[],[text('algorithm')]));
}
if(changes.worse?.length){
parts.push(element('p',[settings.classes.statePrefix+TEST_STATES.WORSE],[text('worse')]),element('ul',[],changes.worse.map((change)=>element('li',[],[change]))));
}
if(changes.better?.length){
parts.push(element('p',[],[text('better')]),element('ul',[],changes.better.map((change)=>element('li',[],[change]))));
}
if(!changes.algorithm&&!changes.worse?.length&&!changes.better?.length&&(this.#view.history??[]).length>1){
parts.push(element('p',[],[text('same')]));
}
if(latest.tests?.length){
parts.push(this.#table([text('testColumn'),text('resultColumn'),text('pointsColumn'),text('textColumn')],latest.tests.map((test)=>this.#testCells(test))));
}else{
parts.push(element('p',[],[text('noTests')]));
}
const history=this.#view.history??[];
if(history.length>1){
parts.push(element('h4',[],[text('historyTitle')]));
parts.push(this.#table([text('timeColumn'),text('gradeColumn'),text('scoreColumn'),text('testsColumn'),text('reasonColumn')],history.map((entry)=>[entry.time,entry.grade,formatNumber(entry.score),entry.tests,entry.reason])));
}
cell.replaceChildren(element('div',[settings.classes.results],parts));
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
let autoStarted=false;
const autoStatus=function(message,className='')
{
const notice=document.getElementById(settings.autoNoticeId);
if(!notice){
return;
}
notice.hidden=false;
if(className){
notice.classList.remove(settings.classes.noticeInfo,settings.classes.noticeSuccess,settings.classes.noticeWarning,settings.classes.noticeError);
notice.classList.add(className);
}
notice.querySelector('['+settings.statusAttribute+']')?.replaceChildren(message);
};
const runAuto=async function(reason)
{
if(autoStarted){
return;
}
autoStarted=true;
autoStatus(text('autoRunning',settings.reasonLabels?.[reason]??reason));
try{
const{stored}=await scanSite(reason,settings.autoStart);
const alerts=Array.isArray(stored.alerts)?stored.alerts:[];
const summary=stored.view?.latest?.summary??'';
if(alerts.length){
autoStatus(text('autoDone',summary)+' '+text('autoWorse',alerts.join('; ')),settings.classes.noticeWarning);
}else{
autoStatus(text('autoDone',summary),settings.classes.noticeSuccess);
}
}catch(error){
if(error?.status===409){
autoStatus(text('autoLocked'));
return;
}
autoStatus(text('autoFailed',error instanceof ToolError?error.message:String(error?.message??error)),settings.classes.noticeWarning);
if(!(error instanceof ToolError)){
console.error('HTTP Observatory:',error);
}
}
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
if(autoStarted||!deployment||deployment<=scheduledDeployment||deployment<=settings.scannedDeployment||!Number.isFinite(time)||time<=settings.lastScan*1000||Date.now()<settings.lockedUntil*1000){
return;
}
scheduledDeployment=deployment;
const wait=time+settings.delay*1000-Date.now();
if(wait>0){
autoStatus(text('autoWaiting',new Intl.DateTimeFormat(settings.locale,{timeStyle:'short'}).format(new Date(time))));
setTimeout(()=>runAuto(settings.reasons.deploy),Math.min(wait,settings.delay*1000));
return;
}
runAuto(settings.reasons.deploy);
};
const wireDismiss=function()
{
const notice=document.getElementById(settings.noticeId);
const button=notice?.querySelector('['+settings.dismissAttribute+']');
button?.addEventListener('click',async()=>{
button.disabled=true;
try{
await ajax('dismiss',{[settings.fields.scan]:button.getAttribute(settings.dismissAttribute)??''},'dismissFailed');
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
if(settings.mode===MODES.DASHBOARD){
startDashboard();
}else{
const root=document.getElementById(ROOT_ID);
if(root){
new ObservatoryTool(root);
}
}
}catch(error){
console.error('HTTP Observatory:',error);
}
}
