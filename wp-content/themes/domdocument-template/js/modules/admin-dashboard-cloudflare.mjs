const SETTINGS_ELEMENT_IDS=['ddt-nastenka-cloudflare-nastaveni','ddt-nastenka-cloudflare-provoz-nastaveni'];
const LAZY_EVENT='ddt-dashboard-widget-loaded';
const KINDS=Object.freeze({
OVERVIEW:'overview',
TRAFFIC:'traffic',
});
const DATA_MODULE='analytics-data.mjs';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const STATES=Object.freeze({
OK:'ok',
WARNING:'warning',
ERROR:'error',
INFO:'info',
});
const NOT_ERROR_STATUSES=['clientDisconnected'];
const SHORT_HASH=7;
let settings={};
const fill=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const text=function(key,...values)
{
return fill(settings.texts?.[key]??key,...values);
};
const compose=function(key,...values)
{
const parts=[];
const template=String(settings.texts?.[key]??key);
const pattern=/%(?:(\d+)\$)?s/g;
let index=0;
let last=0;
for(const match of template.matchAll(pattern)){
parts.push(template.slice(last,match.index));
const value=values[match[1]?Number(match[1])-1:index++];
parts.push(value instanceof Node?value:String(value??''));
last=match.index+match[0].length;
}
parts.push(template.slice(last));
return parts.filter((part)=>part!=='');
};
const plural=function(key,count)
{
const forms=settings.texts?.[key]??{};
const form=new Intl.PluralRules(settings.locale).select(count);
return String(forms[form]??forms.other??'').replace('%s',formatNumber(count));
};
const codeText=function(error,hintKey='permissionHint')
{
const template=settings.texts?.codes?.[error?.code];
const message=String(error?.message??'');
if(!template){
return message||String(error?.code??'');
}
let result=fill(template,message);
if(error?.code==='zone-access'||error?.status===403||error?.cloudflareCode===10000||error?.cloudflareCode===9109){
result+=(/[.!?…]$/.test(result)?' ':'. ')+text(hintKey);
}
return result;
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
if(classNames.length){
node.className=classNames.filter(Boolean).join(' ');
}
node.append(...content);
return node;
};
const externalLink=function(url,label)
{
const link=element('a',[],[label,element('span',[settings.classes.screenReader],[' '+text('newTab')])]);
const icon=element('span',settings.classes.externalIcon);
icon.setAttribute('aria-hidden','true');
link.append(icon);
link.href=url;
link.target='_blank';
link.rel='noopener noreferrer';
return link;
};
const formatNumber=function(value,options={})
{
return new Intl.NumberFormat(settings.locale,options).format(value);
};
const formatBytes=function(bytes)
{
const units=['byte','kilobyte','megabyte','gigabyte'];
let value=bytes;
let unit=0;
while(value>=1000&&unit<units.length-1){
value/=1000;
unit++;
}
return formatNumber(value,{style:'unit',unit:units[unit],unitDisplay:'short',maximumFractionDigits:value<10&&unit>0?1:0});
};
const timeOf=function(value)
{
const normalized=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(String(value??''))?String(value).replace(' ','T')+'Z':String(value??'');
const time=Date.parse(normalized);
return Number.isNaN(time)?0:time;
};
const relativeTime=function(time)
{
const seconds=Math.round((time-Date.now())/1000);
const units=[['year',31536000],['month',2592000],['week',604800],['day',86400],['hour',3600],['minute',60]];
const format=new Intl.RelativeTimeFormat(settings.locale,{numeric:'auto'});
for(const[unit,size]of units){
if(Math.abs(seconds)>=size){
return format.format(Math.round(seconds/size),unit);
}
}
return format.format(0,'minute');
};
const timeElement=function(value)
{
const time=timeOf(value);
if(!time){
return text('unknown');
}
const node=element('time',[],[new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(time))+' ('+relativeTime(time)+')']);
node.dateTime=new Date(time).toISOString();
return node;
};
const code=function(value)
{
return element('code',[],[value]);
};
const sameCommit=function(first,second)
{
if(!first||!second||Math.min(first.length,second.length)<SHORT_HASH){
return false;
}
return first.startsWith(second)||second.startsWith(first);
};
const stateList=function(items,extraClasses=[])
{
const list=element('ul',[settings.classes.items,...extraClasses]);
for(const[state,content]of items){
const definition=settings.states[state]??settings.states[STATES.INFO];
const icon=element('span',definition.icon);
icon.setAttribute('aria-hidden','true');
list.append(element('li',[definition.className],[
icon,
element('span',[],[element('span',[settings.classes.screenReader],[definition.label+' ']),...[content].flat()]),
]));
}
return list;
};
const note=function(...content)
{
return element('p',[settings.classes.note],content);
};
const subheading=function(label)
{
return element('p',[],[element('strong',[],[label])]);
};
class DashboardError extends Error{}
const importVerified=(fileName)=>new Promise((resolve,reject)=>
{
const element=[...document.querySelectorAll('script[type="module"][integrity]')].find((script)=>new URL(script.src).pathname.endsWith('/'+fileName));
const settle=()=>
{
if(element.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+element.src));
}else if(element.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(element.src));
}else{
return false;
}
return true;
};
if(!element){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+fileName));
}else if(!settle()){
element.addEventListener('load',settle,{once:true});
element.addEventListener('error',settle,{once:true});
}
});
let analyticsData=null;
const getAnalyticsData=function()
{
analyticsData??=importVerified(DATA_MODULE);
return analyticsData;
};
const isValidReport=function(card,report)
{
return Boolean(report&&typeof report==='object'&&report.settings&&(card.kind===KINDS.TRAFFIC?report.cloudflare:report.database));
};
const loginState=function(problem)
{
return settings.wordpressLogin?problem:STATES.INFO;
};
const settingsItems=function(report)
{
const items=[];
const remote=report.settings;
const cloudflare=report.cloudflare??{};
const covered=Boolean(report.variables)&&!report.variables.error;
if(!covered){
items.push([STATES.OK,text('signatureOk')]);
items.push(remote.apiToken?[STATES.OK,text('apiTokenOk')]:[STATES.WARNING,codeText({code:'token-missing'})]);
items.push(remote.database?[STATES.OK,text('binding')]:[STATES.ERROR,text('bindingMissing')]);
if(remote.ssoPrivateKey==='ok'){
items.push([STATES.OK,text('ssoOk')]);
}else if(remote.ssoPrivateKey==='invalid'){
items.push([loginState(STATES.ERROR),text('ssoInvalid',remote.ssoMessage??'')]);
}else{
items.push([loginState(STATES.WARNING),text('ssoMissing')]);
}
const origins=Array.isArray(remote.allowedOrigins)?remote.allowedOrigins:[];
if(origins.map((origin)=>origin.replace(/\/+$/,'')).includes(settings.wordpressOrigin)){
items.push([STATES.OK,text('originOk',settings.wordpressOrigin)]);
}else{
items.push([loginState(STATES.WARNING),text('originMissing',settings.wordpressOrigin,origins.length?origins.join(', '):text('none'))]);
}
items.push([STATES.INFO,remote.rpId?text('rpId',remote.rpId):text('rpIdDefault')]);
}
const database=report.database;
if(database.error){
items.push([STATES.ERROR,codeText(database.error)]);
}else{
const migration=database.lastMigration?text('migration',database.lastMigration.name,new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(timeOf(database.lastMigration.appliedAt)||Date.now()))):text('noMigration');
items.push([database.lastMigration?STATES.INFO:STATES.WARNING,text('database',database.sizeBytes!==null?formatBytes(database.sizeBytes):text('unknown'),plural('users',database.users),plural('credentials',database.credentials)+', '+plural('sessions',database.sessions),migration)]);
}
if(cloudflare.error){
if(!covered||cloudflare.error.code!=='token-missing'){
items.push([cloudflare.error.code==='token-missing'?STATES.INFO:STATES.WARNING,codeText(cloudflare.error)]);
}
}else if(cloudflare.project?.error){
items.push([STATES.ERROR,codeText(cloudflare.project.error)]);
}else if(cloudflare.project){
const branch=cloudflare.project.productionBranch;
if(branch&&settings.git?.branch&&branch!==settings.git.branch){
items.push([STATES.WARNING,text('productionBranchMismatch',branch,settings.git.branch)]);
}else if(branch){
items.push([STATES.INFO,text('productionBranch',branch)]);
}
if(cloudflare.project.source){
items.push([STATES.INFO,text('gitSource',cloudflare.project.source)]);
}
}
return items;
};
const deploymentState=function(status)
{
return{success:STATES.OK,failure:STATES.ERROR,active:STATES.INFO,idle:STATES.INFO}[status]??STATES.WARNING;
};
const commitOf=function(deployment)
{
if(!deployment.commitHash){
return[text('noCommit')];
}
const content=compose('commit',code(deployment.commitHash.slice(0,SHORT_HASH)));
if(deployment.commitMessage){
content.push(' „'+deployment.commitMessage+'“');
}
return content;
};
const deploymentsContent=function(report)
{
const cloudflare=report.cloudflare??{};
if(cloudflare.error){
return[stateList([[cloudflare.error.code==='token-missing'?STATES.INFO:STATES.WARNING,codeText(cloudflare.error)]])];
}
const content=[];
const items=[];
const project=cloudflare.project;
const deployments=Array.isArray(cloudflare.deployments?.items)?cloudflare.deployments.items:[];
const lastCommit=settings.lastExport?.commit??null;
if(project?.error){
items.push([STATES.ERROR,codeText(project.error)]);
}else if(project&&!project.canonical){
items.push([STATES.WARNING,text('noCanonical')]);
}else if(project){
const canonical=project.canonical;
const link=canonical.url?externalLink(canonical.url,canonical.shortId||canonical.id):code(canonical.shortId||canonical.id);
items.push([deploymentState(canonical.status),[...compose('canonical',link,timeElement(canonical.createdOn)),', ',...commitOf(canonical),'.']]);
if(lastCommit){
const short=lastCommit.slice(0,SHORT_HASH);
if(sameCommit(canonical.commitHash,lastCommit)){
items.push([STATES.OK,text('isLastExport')]);
}else{
const forLast=deployments.find((deployment)=>deployment.environment==='production'&&sameCommit(deployment.commitHash,lastCommit));
if(forLast?.status==='failure'){
items.push([STATES.ERROR,[text('lastExportFailed',short),...(forLast.url?[' ',externalLink(forLast.url,text('open'))]:[])]]);
}else if(forLast&&['active','idle'].includes(forLast.status)){
items.push([STATES.INFO,text('lastExportActive',short)]);
}else if(settings.git?.pushed===false&&sameCommit(settings.git.head,lastCommit)){
items.push([STATES.WARNING,text('lastExportNotPushed',short)]);
}else{
items.push([STATES.WARNING,[text('lastExportPending',short),...(settings.links.actions?[' ',externalLink(settings.links.actions,'GitHub Actions')]:[])]]);
}
}
}
}
if(cloudflare.deployments?.error){
items.push([STATES.ERROR,codeText(cloudflare.deployments.error)]);
}
content.push(stateList(items));
if(deployments.length){
content.push(subheading(text('deploymentsHeading')));
content.push(stateList(deployments.map((deployment)=>{
const parts=[timeElement(deployment.createdOn),' · ',text(deployment.environment==='production'?'production':'preview')];
if(deployment.branch){
parts.push(' ('+deployment.branch+')');
}
parts.push(' · ',...commitOf(deployment),' · ',settings.texts.statuses?.[deployment.status]??deployment.status);
if(deployment.status==='failure'&&deployment.stage){
parts.push(', '+text('stage',deployment.stage));
}
if(deployment.url){
parts.push(' · ',externalLink(deployment.url,text('open')));
}
return[deploymentState(deployment.status),parts];
}),[settings.classes.deployments]));
}
const domains=cloudflare.domains;
if(domains?.error){
content.push(subheading(text('domainsHeading')),stateList([[STATES.ERROR,codeText(domains.error)]]));
}else if(Array.isArray(domains?.items)){
content.push(subheading(text('domainsHeading')));
content.push(stateList(domains.items.length?domains.items.map((domain)=>{
const state=domain.status==='active'?STATES.OK:(['error','blocked','deactivated'].includes(domain.status)?STATES.ERROR:STATES.WARNING);
const parts=[externalLink('https://'+domain.name+'/',domain.name),' – ',settings.texts.domainStatuses?.[domain.status]??domain.status];
if(domain.error){
parts.push(': '+domain.error);
}
return[state,parts];
}):[[STATES.INFO,text('noDomains')]]));
}
return content;
};
const meterRow=function(label,value,limit,format,detail='',error=null,options={})
{
const className=settings.classes.meters;
const row=element('li',[],[element('span',[className+'-label'],[label])]);
if(error||value===null){
row.append(element('span',[className+'-value'],[error?codeText(error,options.hintKey):text('unknown')]));
return row;
}
const ratio=limit>0?value/limit:0;
const level=options.neutral?'':(ratio>=1?'over':(ratio>=settings.ratios.danger?'danger':(ratio>=settings.ratios.warning?'warning':'')));
const percent=formatNumber(ratio,{style:'percent',maximumFractionDigits:ratio>0&&ratio<0.01?1:0});
const valueText=text(options.valueKey??'meterValue',format(value),format(limit),percent);
const meter=element('span',[settings.classes.meter,level?settings.classes.meter+'-'+(level==='over'?'danger':level):''],[element('span')]);
meter.setAttribute('role','meter');
meter.setAttribute('aria-label',label);
meter.setAttribute('aria-valuemin','0');
meter.setAttribute('aria-valuemax',String(limit));
meter.setAttribute('aria-valuenow',String(Math.min(value,limit)));
meter.setAttribute('aria-valuetext',valueText);
meter.firstElementChild.style.width=Math.min(100,Math.max(ratio>0?1:0,ratio*100))+'%';
const valueContent=[valueText];
if(level){
const state=level==='warning'?STATES.WARNING:STATES.ERROR;
const icon=element('span',settings.states[state].icon);
icon.setAttribute('aria-hidden','true');
valueContent.push(' ',icon,text(level==='over'?'meterOver':(level==='danger'?'meterDanger':'meterWarning')));
}
row.append(element('span',[className+'-value'],valueContent),meter);
if(detail){
row.append(element('span',[className+'-detail'],[detail]));
}
return row;
};
const statRow=function(label,value,detail='')
{
const className=settings.classes.meters;
const row=element('li',[className+'-stat'],[
element('span',[className+'-label'],[label]),
element('span',[className+'-value'],[value].flat()),
]);
if(detail!==''&&!(Array.isArray(detail)&&!detail.length)){
row.append(element('span',[className+'-detail'],[detail].flat()));
}
return row;
};
const usageContent=function(report)
{
const cloudflare=report.cloudflare??{};
const usage=cloudflare.error?null:cloudflare.usage;
const limits=settings.limits;
const content=[];
const rows=[];
const number=(value)=>formatNumber(value);
if(usage&&!usage.error){
const dayStart=timeOf(usage.dayStart);
content.push(note(text('usageNote',dayStart?new Intl.DateTimeFormat(settings.locale,{timeStyle:'short'}).format(new Date(dayStart)):text('unknown'))));
const pages=usage.pagesFunctions;
const workers=usage.workers;
const requests=(pages?.error?0:pages?.requests??0)+(workers?.error?0:workers?.requests??0);
rows.push(meterRow(text('requests'),pages?.error&&workers?.error?null:requests,limits.requests,number,
text('requestsDetail',pages?.error?codeText(pages.error):number(pages?.requests??0),workers?.error?codeText(workers.error):number(workers?.requests??0)),
pages?.error&&workers?.error?pages.error:null));
const d1=usage.d1;
rows.push(meterRow(text('rowsRead'),d1?.error?null:d1?.rowsRead??0,limits.rowsRead,number,d1?.database?text('databaseDetail',number(d1.database.rowsRead)):'',d1?.error??null));
rows.push(meterRow(text('rowsWritten'),d1?.error?null:d1?.rowsWritten??0,limits.rowsWritten,number,d1?.database?text('databaseDetail',number(d1.database.rowsWritten)):'',d1?.error??null));
const storage=usage.d1Storage;
const databaseBytes=report.database?.sizeBytes??storage?.databaseBytes??null;
rows.push(meterRow(text('databaseSize'),databaseBytes,limits.databaseSize,formatBytes));
rows.push(meterRow(text('storage'),storage?.error?null:storage?.accountBytes??null,limits.storage,formatBytes,'',storage?.error??null));
}else{
const error=cloudflare.error??usage?.error??null;
if(error){
content.push(stateList([[error.code==='token-missing'||error.code==='not-configured'?STATES.INFO:STATES.ERROR,codeText(error)]]));
}
if(report.database?.sizeBytes!==null&&report.database?.sizeBytes!==undefined){
rows.push(meterRow(text('databaseSize'),report.database.sizeBytes,limits.databaseSize,formatBytes));
}
}
if(settings.webFiles!==null){
rows.push(meterRow(text('pagesFiles'),settings.webFiles,limits.pagesFiles,number));
}
content.push(element('ul',[settings.classes.meters],rows));
content.push(note(text('buildsNote'),' ',externalLink(settings.links.limitsWorkers,'Workers'),', ',externalLink(settings.links.limitsD1,'D1'),', ',externalLink(settings.links.limitsPages,'Pages')));
return content;
};
const occurrenceItems=function(errors,describe,stateOf)
{
if(errors?.error){
return[[errors.error.code==='not-configured'?STATES.INFO:STATES.ERROR,codeText(errors.error)]];
}
const items=Array.isArray(errors?.items)?errors.items:[];
if(!items.length){
return[[STATES.OK,text('noErrors')]];
}
return items.map((item)=>[stateOf(item),[
...[describe(item)].flat(),
': ',plural('times',item.count),' · ',
...(item.last?compose('lastSeen',timeElement(item.last)):[text('lastUnknown')]),
]]);
};
const errorsContent=function(report)
{
const cloudflare=report.cloudflare??{};
if(cloudflare.error){
return[stateList([[STATES.INFO,codeText(cloudflare.error)]])];
}
const errors=cloudflare.errors??{};
if(errors.error){
return[stateList([[STATES.ERROR,codeText(errors.error)]])];
}
const content=[];
const since=timeOf(errors.pagesFunctions?.since??errors.d1?.since);
content.push(note(text('errorsNote',String(errors.days??''),since?new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(since)):text('unknown'))));
const scripts=new Set((errors.pagesFunctions?.items??[]).map((item)=>item.scriptName));
content.push(subheading(text('pagesErrors')));
content.push(stateList(occurrenceItems(errors.pagesFunctions,
(item)=>{
const name=settings.texts.invocationStatuses?.[item.status];
const parts=[name?name+' ('+item.status+')':item.status];
if(scripts.size>1&&item.scriptName){
parts.push(', '+text('script',item.scriptName));
}
return parts;
},
(item)=>NOT_ERROR_STATUSES.includes(item.status)?STATES.INFO:STATES.ERROR,
)));
content.push(note(text('caughtNote')));
content.push(subheading(text('d1Errors')));
content.push(stateList(occurrenceItems(errors.d1,(item)=>[code(item.error)],()=>STATES.ERROR)));
const r2Errors=cloudflare.r2?.errors;
if(r2Errors&&(settings.r2?.active||r2Errors.items?.length)){
const buckets=new Set((r2Errors.items??[]).map((item)=>item.bucketName));
content.push(subheading(text('r2Errors')));
content.push(stateList(occurrenceItems(r2Errors,
(item)=>{
const parts=[code(item.actionType||text('unknown')),' – ',settings.texts.r2Statuses?.[item.actionStatus]??item.actionStatus];
if(item.bucketName&&(buckets.size>1||item.bucketName!==settings.r2?.bucket)){
parts.push(', ',...compose('r2BucketName',code(item.bucketName)));
}
return parts;
},
(item)=>item.actionStatus==='userError'?STATES.WARNING:STATES.ERROR,
)));
if(r2Errors.items?.length){
content.push(note(text('r2ErrorsNote')));
}
}
const deployments=cloudflare.deployments?.items;
if(Array.isArray(deployments)&&deployments.length){
const failed=deployments.filter((deployment)=>deployment.status==='failure');
content.push(subheading(text('deploymentErrors')));
if(failed.length){
content.push(stateList([[STATES.ERROR,compose('failedDeployments',formatNumber(failed.length),formatNumber(deployments.length),timeElement(failed[0].createdOn))]]));
}else{
content.push(stateList([[STATES.OK,text('noFailedDeployments',formatNumber(deployments.length))]]));
}
}
return content;
};
const filesText=function(count,complete=true)
{
return complete?plural('r2Files',count):text('r2AtLeast',plural('r2Files',count));
};
const bucketItems=function(bucket)
{
const r2=settings.r2??{};
const items=[];
if(bucket===undefined){
items.push([STATES.INFO,[text('r2OldApi'),...actionsLink()]]);
return items;
}
if(bucket.error?.code==='not-configured'){
items.push(r2.active?[STATES.WARNING,[text('r2NoBinding',r2.binding??''),...actionsLink()]]:[STATES.INFO,text('r2Inactive')]);
return items;
}
if(bucket.error){
items.push([STATES.ERROR,codeText(bucket.error)]);
return items;
}
const name=code(r2.bucket||text('unknown'));
items.push([STATES.OK,compose('r2Bucket',name,r2.binding??'',filesText(bucket.objects,bucket.complete),formatBytes(bucket.bytes))]);
if(!bucket.complete){
items.push([STATES.INFO,text('r2ListPartial')]);
}else if(bucket.objects===0){
items.push([STATES.INFO,text('r2Empty')]);
}else if(bucket.newest){
items.push([STATES.INFO,[...compose('r2Newest',timeElement(bucket.newest)),' ',text('r2Recent',String(bucket.recentDays??''),filesText(bucket.recent??0))]]);
}
if(!r2.active){
items.push([STATES.INFO,text('r2StillDeployed')]);
}
return items;
};
const r2Content=function(report)
{
const r2=settings.r2??{};
const limits=settings.limits??{};
const bucket=report.r2;
const cloudflare=report.cloudflare??{};
const account=cloudflare.error?null:cloudflare.r2??null;
const storage=account?.storage;
const operations=account?.operations;
const buckets=Array.isArray(storage?.buckets)?storage.buckets:[];
if(!r2.active&&(!bucket||bucket.error?.code==='not-configured')&&!buckets.length){
return null;
}
const content=[];
const items=bucketItems(bucket);
if(cloudflare.error){
items.push([STATES.INFO,text('r2AccountNeedsToken')]);
}else if(account?.error){
items.push([STATES.WARNING,codeText(account.error)]);
}else if(operations&&!operations.error&&operations.complete===false){
items.push([STATES.INFO,text('r2Partial',formatDateTime(operations.since))]);
}
if(operations?.otherTypes?.length){
items.push([STATES.INFO,text('r2OtherTypes',operations.otherTypes.join(', '),plural('times',operations.other??0))]);
}
content.push(stateList(items));
if(account&&!account.error){
const number=(value)=>formatNumber(value);
const own=buckets.find((item)=>item.name===r2.bucket);
const ownOperations=(operations?.buckets??[]).find((item)=>item.name===r2.bucket);
const others=buckets.filter((item)=>item.name!==r2.bucket).length;
const storageDetail=[];
if(own){
storageDetail.push(text('r2StorageOwn',r2.bucket,formatBytes(own.bytes),filesText(own.objects)));
}
if(others){
storageDetail.push(plural('r2OtherBuckets',others));
}
const operationDetail=(key)=>ownOperations?text('r2OperationsOwn',r2.bucket,number(ownOperations[key]??0)):'';
const monthStart=timeOf(account.monthStart);
content.push(note(text('r2UsageNote',monthStart?new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeZone:'UTC'}).format(new Date(monthStart)):text('unknown'))));
content.push(element('ul',[settings.classes.meters],[
meterRow(text('r2Storage'),storage?.error?null:storage?.bytes??null,limits.r2Storage,formatBytes,storageDetail.join('; '),storage?.error??null),
meterRow(text('r2ClassA'),operations?.error?null:operations?.classA??null,limits.r2ClassA,number,operationDetail('classA'),operations?.error??null),
meterRow(text('r2ClassB'),operations?.error?null:operations?.classB??null,limits.r2ClassB,number,operationDetail('classB'),operations?.error??null),
]));
}
const links=[];
if(settings.links?.r2){
links.push(' ',externalLink(settings.links.r2,text('r2Dashboard')));
}
if(settings.links?.limitsR2){
links.push(' ',externalLink(settings.links.limitsR2,text('r2Pricing')));
}
content.push(...quotaContent(report));
content.push(note(text('r2Note'),...links));
return content;
};
const QUOTA_LIMITS=['storage','monthlyBytes','monthlyOperations'];
const quotaContent=function(report)
{
const quota=report.uploadQuota;
const r2=settings.r2??{};
if(quota===null||(quota===undefined&&(!report.r2||report.r2.error))){
return[];
}
const content=[subheading(text('quotaHeading'))];
if(quota===undefined){
content.push(stateList([[r2.active?STATES.WARNING:STATES.INFO,[text('quotaOldApi'),...actionsLink()]]]));
return content;
}
const items=[];
const limits=quota.limits??{};
const wanted=r2.quota??null;
if(wanted&&QUOTA_LIMITS.some((key)=>Number(wanted[key])!==Number(limits[key]))){
items.push([STATES.INFO,[text('quotaSettingsDiffer'),...actionsLink()]]);
}
if(!QUOTA_LIMITS.some((key)=>limits[key]>0)){
items.push([STATES.WARNING,text('quotaOff')]);
}
if(quota.error){
items.unshift([STATES.ERROR,[codeText(quota.error),...(quota.error.code==='not-migrated'?actionsLink():[])]]);
content.push(stateList(items));
return content;
}
const storage=quota.storage??{};
const monthly=quota.monthly??{};
const reserved=quota.reserved??{};
if(monthly.rejected>0){
items.push([STATES.WARNING,plural('quotaRejected',monthly.rejected)]);
}
if(reserved.uploads>0){
items.push([STATES.INFO,text('quotaReserved',filesText(reserved.uploads),formatBytes(reserved.bytes??0))]);
}
if(limits.storage>0&&!storage.countedAt){
items.push([STATES.INFO,text('quotaNotCounted')]);
}else if(storage.countedAt&&!storage.complete){
items.push([STATES.INFO,text('quotaCountPartial')]);
}
const bucket=report.r2;
if(bucket&&!bucket.error&&bucket.complete&&storage.countedAt&&storage.complete&&bucket.bytes!==storage.bytes){
items.push([STATES.INFO,text('quotaDrift',formatBytes(storage.bytes),formatBytes(bucket.bytes))]);
}
const account=report.cloudflare?.error?null:report.cloudflare?.r2;
const otherBytes=Array.isArray(account?.storage?.buckets)
?account.storage.buckets.filter((item)=>item.name!==r2.bucket).reduce((sum,item)=>sum+(Number(item.bytes)||0),0)
:0;
const freeStorage=settings.limits?.r2Storage??0;
if(limits.storage>0&&otherBytes>0&&freeStorage>0&&limits.storage+otherBytes>freeStorage){
items.push([STATES.INFO,text('quotaAccountShared',formatBytes(otherBytes),formatBytes(freeStorage))]);
}
if(items.length){
content.push(stateList(items));
}
const number=(value)=>formatNumber(value);
const row=(label,value,limit,format,detail)=>
limit>0?meterRow(label,value,limit,format,detail):statRow(label,[format(value),' ',text('quotaNoLimit')],detail);
const month=/^\d{4}-\d{2}$/.test(String(quota.month??''))
?new Intl.DateTimeFormat(settings.locale,{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(quota.month+'-01T00:00:00Z'))
:text('unknown');
content.push(note(text('quotaNote',month)));
content.push(element('ul',[settings.classes.meters],[
row(text('quotaStorage'),(storage.bytes??0)+(reserved.bytes??0),limits.storage,formatBytes,
storage.countedAt?text('quotaStorageDetail',filesText(storage.objects??0,storage.complete),formatDateTime(storage.countedAt)):''),
row(text('quotaMonthlyBytes'),(monthly.bytes??0)+(reserved.monthBytes??0),limits.monthlyBytes,formatBytes,filesText(monthly.uploads??0)),
row(text('quotaMonthlyOperations'),(monthly.operations??0)+(reserved.monthUploads??0),limits.monthlyOperations,number,
text('quotaOperationsDetail',number(monthly.uploads??0))),
]));
return content;
};
const SEVERITY=Object.freeze({[STATES.OK]:0,[STATES.INFO]:1,[STATES.WARNING]:2,[STATES.ERROR]:3});
const OPTIONAL_USES=['github','zone','passkeys','security','uploads','canonical','notify','other'];
const REDEPLOY_SYNCS=['pending','changed','removed'];
const worstState=function(states)
{
return states.reduce((worst,state)=>(SEVERITY[state]??0)>(SEVERITY[worst]??0)?state:worst,STATES.OK);
};
const isOptional=function(item)
{
return OPTIONAL_USES.includes(item.use)||(item.use==='login'&&!settings.wordpressLogin);
};
const actionsLink=function()
{
return settings.links?.actions?[' ',externalLink(settings.links.actions,'GitHub Actions')]:[];
};
const variableValue=function(item)
{
const runtime=item.runtime;
if(runtime.binding){
return text('valueBinding',settings.texts.bindings?.[runtime.binding]??runtime.binding);
}
if(typeof runtime.value==='string'){
return compose('valuePlain',code(runtime.value));
}
const length=plural('characters',Number(runtime.length)||0);
if(runtime.preview){
return compose('valueSecret',code(runtime.preview),length,code(runtime.fingerprint));
}
if(runtime.fingerprint){
return compose(item.name==='SSO_PRIVATE_KEY'?'valueSso':'valueHidden',length,code(runtime.fingerprint));
}
return text('valueShort',length);
};
const variableConfig=function(item,variables)
{
const kindName=(kind)=>kind?(settings.texts.storedKinds?.[kind]??kind):text('configAbsent');
if(item.toml&&!item.configured.production){
return text('configToml');
}
const parts=[text('configProduction',kindName(item.configured.production))];
if(variables.config?.preview){
parts.push(text('configPreview',kindName(item.configured.preview)));
}
return text('configLine',parts.join(', '));
};
const expiryFindings=function(expiresOn,add,noExpiryKey='tokenNoExpiry')
{
if(!expiresOn||!timeOf(expiresOn)){
add(STATES.INFO,text(noExpiryKey));
return;
}
const days=(timeOf(expiresOn)-Date.now())/86400000;
if(days<0){
add(STATES.ERROR,compose('tokenExpired',timeElement(expiresOn)));
}else if(days<(Number(settings.expiryWarningDays)||14)){
add(STATES.WARNING,compose('tokenExpiresSoon',timeElement(expiresOn)));
}else{
add(STATES.INFO,compose('tokenExpires',timeElement(expiresOn)));
}
};
const newTokenLink=function(linkKey)
{
return settings.links?.[linkKey]?[' ',externalLink(settings.links[linkKey],text('newToken'))]:[];
};
const cloudflareTokenFindings=function(check,add)
{
if(!check){
return;
}
if(check.valid===false){
add(STATES.ERROR,[text('tokenInvalid',codeText(check.error)),...newTokenLink('apiTokens')]);
return;
}
if(check.valid!==true){
add(STATES.WARNING,text('tokenUnchecked',codeText(check.error)));
return;
}
const owner=text(check.owner==='account'?'tokenOwnerAccount':'tokenOwnerUser');
if(check.status==='disabled'){
add(STATES.ERROR,[text('tokenDisabled',owner),...newTokenLink('apiTokens')]);
}else if(check.status==='expired'){
add(STATES.ERROR,[text('tokenExpiredStatus',owner),...newTokenLink('apiTokens')]);
}else{
add(STATES.OK,text('tokenActive',owner));
}
if(check.status!=='expired'){
expiryFindings(check.expiresOn,add);
}
if(check.notBefore&&timeOf(check.notBefore)>Date.now()){
add(STATES.WARNING,compose('tokenNotBefore',timeElement(check.notBefore)));
}
if(check.id){
add(STATES.INFO,compose('tokenId',code(check.id)));
}
};
const githubTokenFindings=function(check,add)
{
if(!check){
return;
}
if(check.valid===false){
add(STATES.ERROR,[text('githubInvalid',codeText(check.error)),...newTokenLink('githubNewToken')]);
return;
}
if(check.valid!==true){
add(STATES.WARNING,text('githubUnchecked',codeText(check.error)));
return;
}
if(check.access==='ok'){
add(STATES.OK,text('githubOk',check.repository??''));
}else if(check.access==='denied'){
add(STATES.ERROR,[text('githubDenied',check.repository??'',check.acceptedPermissions?' ('+check.acceptedPermissions+')':''),...newTokenLink('githubTokens')]);
}else if(check.access==='no-repository'){
add(STATES.ERROR,[text('githubNoRepository',check.repository??''),...newTokenLink('githubTokens')]);
}else{
add(STATES.OK,text('githubValid'));
}
if(check.expirationUnreliable){
add(STATES.INFO,text('githubExpirationUnreliable'));
}else{
expiryFindings(check.expiresOn,add,'githubNoExpiry');
}
if(check.rateLimit){
add(STATES.INFO,text('githubRate',formatNumber(check.rateRemaining??0),formatNumber(check.rateLimit)));
}
};
const hostOf=function(address)
{
try{
return new URL(address).hostname.toLowerCase();
}catch{
return'';
}
};
const checkFindings=function(item,report,add)
{
const check=item.check??null;
const present=item.runtime?.present===true;
switch(item.name){
case'DB':
if(check?.works){
add(STATES.OK,text('dbWorks'));
}else if(present&&report.database?.error){
add(STATES.ERROR,codeText(report.database.error));
}
if(check?.configuredId&&check.matches===false){
add(STATES.ERROR,text('dbMismatch',check.configuredId,check.wordpressId??''));
}else if(check?.configuredId){
add(check.matches?STATES.OK:STATES.INFO,text(check.matches?'dbMatches':'dbConfigured',check.configuredId));
}
break;
case'WORDPRESS_PUBLIC_KEY':
if(present){
add(STATES.OK,text(settings.dashboardPublicKey&&item.runtime.value===settings.dashboardPublicKey?'publicKeyOk':'signatureOk'));
}
break;
case'DASHBOARD_API_TOKEN':
cloudflareTokenFindings(check,add);
for(const[key,value]of Object.entries(check?.permissions??{})){
const label=settings.texts.permissionNames?.[key]??key;
if(value===true){
add(STATES.OK,text('permissionOk',label));
}else if(value===false){
add(key==='pagesRead'?STATES.ERROR:STATES.WARNING,text('permissionMissing',label));
}else{
add(STATES.INFO,text('permissionUnknown',label));
}
}
if(check){
add(STATES.INFO,text('zonePermissionNote'));
}
break;
case'ZONE_SETTINGS_API_TOKEN':
cloudflareTokenFindings(check,add);
if(check){
add(STATES.INFO,text('zoneTokenNote'));
}
break;
case'EMAIL_SENDING_API_TOKEN':
cloudflareTokenFindings(check,add);
if(check){
add(STATES.INFO,text('emailTokenNote'));
}
if(!present&&settings.r2?.active&&settings.r2.notify==='email'){
add(STATES.WARNING,[text('emailTokenMissingActive'),...actionsLink()]);
}else if(present&&settings.r2&&settings.r2.notify!=='email'){
add(STATES.INFO,text('emailTokenUnused'));
}
break;
case'DASHBOARD_GITHUB_TOKEN':
githubTokenFindings(check,add);
break;
case'UPLOADS':{
const wanted=settings.r2?.bucket??'';
if(check?.works){
add(STATES.OK,text('uploadsWorks'));
}else if(present&&check?.error){
add(STATES.ERROR,codeText(check.error));
}
if(check?.configuredBucket&&wanted&&check.configuredBucket!==wanted){
add(STATES.WARNING,[text('uploadsBucketMismatch',check.configuredBucket,wanted),...actionsLink()]);
}else if(check?.configuredBucket){
add(wanted?STATES.OK:STATES.INFO,text(wanted?'uploadsBucketMatches':'uploadsBucket',check.configuredBucket));
}
if(!present&&settings.r2?.active){
add(STATES.WARNING,[text('uploadsMissingActive'),...actionsLink()]);
}else if(present&&settings.r2&&!settings.r2.active){
add(STATES.INFO,text('uploadsInactive'));
}
break;
}
case'SSO_PRIVATE_KEY':
if(check?.state==='invalid'){
add(loginState(STATES.ERROR),text('ssoInvalid',check.message??''));
}else if(check?.state==='ok'&&check.publicKey){
if(!settings.ssoPublicKey){
add(STATES.INFO,compose('ssoPublicNoWordpress',code(check.publicKey)));
}else if(check.publicKey===settings.ssoPublicKey){
add(STATES.OK,compose('ssoPublicMatches',code(check.publicKey)));
}else{
add(STATES.ERROR,compose('ssoPublicMismatch',code(check.publicKey),code(settings.ssoPublicKey)));
}
}
break;
case'ALLOWED_ORIGINS':
if(present&&check){
const origins=Array.isArray(check.origins)?check.origins:[];
if(origins.includes(settings.wordpressOrigin)){
add(STATES.OK,text('originOk',settings.wordpressOrigin));
}else{
add(loginState(STATES.WARNING),text('originNotListed',settings.wordpressOrigin));
}
add(STATES.INFO,text('originsList',origins.length?origins.join(', '):text('none')));
if(check.invalid?.length){
add(STATES.WARNING,text('originsInvalid',check.invalid.join(', ')));
}
}
break;
case'RP_ID':{
if(present&&check?.valid===false){
add(loginState(STATES.ERROR),text('rpIdInvalid',item.runtime.value));
break;
}
const rpId=String(present?item.runtime.value:settings.loginHost??'').trim().toLowerCase();
const host=hostOf(settings.wordpressOrigin);
if(!rpId||!host){
break;
}
if(host===rpId||host.endsWith('.'+rpId)){
add(STATES.OK,text(present?'rpIdCovers':'rpIdDefaultCovers',rpId,host));
}else{
add(loginState(STATES.ERROR),text(present?'rpIdNotCovering':'rpIdDefaultNotCovering',rpId,host));
}
break;
}
case'GOOGLE_SEARCH_CONSOLE_KEY':
if(!present||!check){
break;
}
if(check.valid===false){
add(STATES.ERROR,[text('googleKeyInvalid',check.message??''),...actionsLink(),...searchConsoleToolLink()]);
}else if(check.valid===true){
add(STATES.OK,[...compose('googleKeyOk',code(String(check.serviceAccount??''))),...searchConsoleToolLink()]);
}
break;
}
};
const searchConsoleToolLink=function()
{
if(!settings.links?.searchConsoleTool){
return[];
}
const link=element('a',[],[text('googleKeyTool')]);
link.href=settings.links.searchConsoleTool;
return[' ',link];
};
const variableFindings=function(item,report)
{
const findings=[];
const add=(state,content)=>{
if(content!==''&&!(Array.isArray(content)&&!content.length)){
findings.push([state,content]);
}
};
add(STATES.INFO,settings.texts.uses?.[item.use]??'');
if(item.runtime?.present){
add(STATES.INFO,variableValue(item));
}
if(item.sync==='pending'){
add(STATES.WARNING,[text('syncPendingDetail'),...actionsLink()]);
}else if(item.sync==='changed'){
add(STATES.WARNING,[text('syncChangedDetail'),...actionsLink()]);
}else if(item.sync==='removed'){
add(STATES.WARNING,text('syncRemovedDetail'));
}else if(item.sync==='missing'){
const required=item.name==='DB'?STATES.ERROR:STATES.WARNING;
add(isOptional(item)?STATES.INFO:required,settings.texts.missing?.[item.name]??text('syncMissingDetail'));
if(item.runtime?.empty){
add(STATES.INFO,text('valueEmpty'));
}
}
if(item.configured){
if(item.kind==='secret'&&item.configured.production==='plain'){
add(STATES.WARNING,text('storedAsPlain'));
}
add(STATES.INFO,variableConfig(item,report.variables));
}
checkFindings(item,report,add);
return findings;
};
const variableHeadline=function(item)
{
let sync=settings.texts.syncLabels?.[item.sync]??item.sync;
if(item.sync==='missing'){
sync=text(item.runtime?.empty?'syncEmpty':(isOptional(item)?'syncNotSet':'syncMissing'));
}
const kind=item.kind==='binding'
?text('kindBinding',settings.texts.bindingShort?.[item.runtime?.binding??item.configured?.binding]??'').trim()
:text(item.kind==='plain'?'kindPlain':'kindSecret');
return sync+' ('+kind+(item.toml?', '+text('kindToml'):'')+(item.known?'':', '+text('kindUnknown'))+')';
};
const variableRow=function(item,report)
{
const findings=variableFindings(item,report);
const significant=findings.map(([state])=>state).filter((state)=>state!==STATES.INFO);
const state=significant.length?worstState(significant):(item.runtime?.present&&item.known?STATES.OK:STATES.INFO);
const definition=settings.states[state]??settings.states[STATES.INFO];
const icon=element('span',definition.icon);
icon.setAttribute('aria-hidden','true');
const details=element('details',[],[
element('summary',[],[element('span',[settings.classes.screenReader],[definition.label+' ']),code(item.name),' – ',variableHeadline(item)]),
stateList(findings),
]);
details.open=state===STATES.WARNING||state===STATES.ERROR;
return[state,element('li',[definition.className],[icon,details])];
};
const variablesContent=function(report)
{
const variables=report.variables;
if(!variables){
return[stateList([[STATES.INFO,[text('variablesOldApi'),...actionsLink()]]])];
}
if(variables.error){
return[stateList([[STATES.ERROR,text('variablesError',codeText(variables.error))]])];
}
const items=Array.isArray(variables.items)?variables.items:[];
const rows=items.map((item)=>variableRow(item,report));
const counts={[STATES.OK]:0,[STATES.INFO]:0,[STATES.WARNING]:0,[STATES.ERROR]:0};
for(const[state]of rows){
counts[state]=(counts[state]??0)+1;
}
const summary=[[STATES.OK,'variablesOkCount'],[STATES.WARNING,'variablesWarningCount'],[STATES.ERROR,'variablesErrorCount'],[STATES.INFO,'variablesInfoCount']]
.filter(([state])=>counts[state]>0)
.map(([state,key])=>plural(key,counts[state]));
const notices=[[worstState(rows.map(([state])=>state).filter((state)=>state!==STATES.INFO)),text('variablesSummary',summary.join(', '))]];
if(items.some((item)=>REDEPLOY_SYNCS.includes(item.sync))){
notices.push([STATES.WARNING,[text('variablesRedeploy'),...actionsLink()]]);
}
if(!variables.config?.available){
notices.push([STATES.INFO,text('variablesNoConfig',variables.config?.error?codeText(variables.config.error):text('variablesNoConfigToken'))]);
}else if(variables.config.wrangler){
notices.push([STATES.INFO,text('variablesWrangler')]);
}
return[
stateList(notices),
element('ul',[settings.classes.items,settings.classes.variables],rows.map(([,row])=>row)),
note(text('variablesNote'),...(settings.links?.project?[' ',externalLink(settings.links.project,text('variablesManage'))]:[])),
];
};
const ZONE_HINT='zonePermissionHint';
const normalizeCode=function(value)
{
return String(value??'').toLowerCase().replace(/[^a-z0-9]/g,'');
};
const formatShare=function(part,whole)
{
const ratio=whole>0?part/whole:0;
return formatNumber(ratio,{style:'percent',maximumFractionDigits:ratio>0&&ratio<0.1?1:0});
};
const formatDateTime=function(value)
{
const time=timeOf(value);
return time?new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(time)):text('unknown');
};
const zoneItems=function(report)
{
const cloudflare=report.cloudflare??{};
if(cloudflare.error){
if(cloudflare.error.code==='no-zone'){
const domains=Array.isArray(cloudflare.error.domains)?cloudflare.error.domains:[];
return[[STATES.INFO,domains.length?text('noZoneDomains',domains.join(', ')):text('noZone')]];
}
return[[['token-missing','not-configured'].includes(cloudflare.error.code)?STATES.INFO:STATES.ERROR,codeText(cloudflare.error,ZONE_HINT)]];
}
const zones=cloudflare.zones??{};
const list=Array.isArray(zones.items)?zones.items:[];
const items=list.map((zone)=>{
const domains=zone.domains?.length?' '+text('zoneDomains',zone.domains.join(', ')):'';
if(zone.error){
return[STATES.ERROR,[text('zone',zone.name??zone.id),': ',codeText(zone.error,ZONE_HINT),domains]];
}
if(!zone.name){
return[STATES.OK,[text('zone',zone.id),'.',domains,' ',text('zoneNameHidden')]];
}
const status=zone.paused?'paused':zone.status;
const parts=[text('zone',zone.name)];
if(zone.plan){
parts.push(' ('+zone.plan+')');
}
if(status){
parts.push(' – '+(settings.texts.zoneStatuses?.[status]??status));
}
parts.push('.',domains);
return[zone.paused||(zone.status&&zone.status!=='active')?STATES.WARNING:STATES.OK,parts];
});
const working=list.filter((zone)=>!zone.error).length;
if(working>1){
items.push([STATES.INFO,text('zonesSum',formatNumber(working))]);
}
if(zones.skipped>0){
items.push([STATES.WARNING,text('skippedZones',formatNumber(zones.skipped))]);
}
if(Array.isArray(zones.external)&&zones.external.length){
items.push([STATES.INFO,text('externalDomains',zones.external.join(', '))]);
}
return items;
};
const zoneContent=function(report)
{
const content=[stateList(zoneItems(report))];
if(!report.cloudflare?.error){
content.push(note(text('zoneNote')));
}
return content;
};
const withoutTraffic=function(report)
{
const cloudflare=report.cloudflare??{};
const zones=Array.isArray(cloudflare.zones?.items)?cloudflare.zones.items:[];
return Boolean(cloudflare.error)||(zones.length>0&&zones.every((zone)=>zone.error));
};
const failedZonesItem=function(part)
{
return part?.failedZones>0?[STATES.WARNING,text('failedZones',formatNumber(part.failedZones))]:null;
};
const threatsValue=function(security)
{
const count=formatNumber(security.lastDay.blocked+security.lastDay.challenged);
if(!security.lastDay.complete){
return text('atLeast',count);
}
return security.sampled?text('approximately',count):count;
};
const summaryContent=function(report)
{
const cloudflare=report.cloudflare??{};
if(withoutTraffic(report)){
return null;
}
const hours=cloudflare.traffic?.hours;
const security=cloudflare.security;
const content=[];
const rows=[];
if(!hours||hours.error){
content.push(stateList([[STATES.ERROR,hours?.error?codeText(hours.error,ZONE_HINT):text('invalid')]]));
}else{
content.push(note(text('summaryNote',formatDateTime(hours.since))));
const warning=failedZonesItem(hours);
if(warning){
content.push(stateList([warning]));
}
rows.push(statRow(text('trafficRequests'),formatNumber(hours.requests),text('pageViewsDetail',formatNumber(hours.pageViews))));
rows.push(statRow(text('trafficBytes'),formatBytes(hours.bytes)));
rows.push(meterRow(text('cachedRequests'),hours.cachedRequests,hours.requests,formatNumber,'',null,{neutral:true,valueKey:'shareValue'}));
rows.push(meterRow(text('cachedBytes'),hours.cachedBytes,hours.bytes,formatBytes,'',null,{neutral:true,valueKey:'shareValue'}));
}
if(!security||security.error){
rows.push(statRow(text('threats'),'–',security?.error?codeText(security.error,ZONE_HINT):text('unknown')));
}else{
rows.push(statRow(text('threats'),threatsValue(security),text('threatsDetail',formatNumber(security.lastDay.blocked),formatNumber(security.lastDay.challenged))));
}
content.push(element('ul',[settings.classes.meters],rows));
return content;
};
const cell=function(tagName,content,scope='')
{
const node=element(tagName,[],content);
if(scope){
node.scope=scope;
}
return node;
};
const daysContent=function(report)
{
const cloudflare=report.cloudflare??{};
if(withoutTraffic(report)){
return null;
}
const days=cloudflare.traffic?.days;
if(!days||days.error||!Array.isArray(days.items)){
return[stateList([[STATES.ERROR,days?.error?codeText(days.error,ZONE_HINT):text('invalid')]])];
}
const content=[];
const items=[];
const shownDays=Math.max(1,Number(settings.daysShown)||days.items.length);
const shown=days.items.slice(0,shownDays);
const total=shown.reduce((sums,item)=>{
for(const key of['requests','cachedRequests','bytes','cachedBytes','pageViews']){
sums[key]+=Number(item[key])||0;
}
return sums;
},{requests:0,cachedRequests:0,bytes:0,cachedBytes:0,pageViews:0});
if(shown.length<Math.min(days.wanted??shownDays,shownDays)){
items.push([STATES.INFO,text('daysLimited',formatNumber(shown.length))]);
}
const warning=failedZonesItem(days);
if(warning){
items.push(warning);
}
if(items.length){
content.push(stateList(items));
}
const dayFormat=new Intl.DateTimeFormat(settings.locale,{weekday:'short',day:'numeric',month:'numeric',timeZone:'UTC'});
const values=(sums)=>[
cell('td',[formatNumber(sums.requests)]),
cell('td',[formatBytes(sums.bytes)]),
cell('td',[sums.requests>0?formatShare(sums.cachedRequests,sums.requests):'–']),
];
const table=element('table',[settings.classes.counts],[
element('caption',[settings.classes.screenReader],[text('daysCaption')]),
element('thead',[],[element('tr',[],['dayColumn','requestsColumn','bytesColumn','cachedColumn'].map((key)=>cell('th',[text(key)],'col')))]),
element('tbody',[],shown.map((item)=>{
const time=element('time',[],[item.date===days.until?text('today'):dayFormat.format(new Date(item.date+'T00:00:00Z'))]);
time.dateTime=item.date;
return element('tr',[],[cell('th',[time],'row'),...values(item)]);
})),
element('tfoot',[],[element('tr',[],[cell('th',[text('total')],'row'),...values(total)])]),
]);
content.push(table,note(text('daysNote')));
return content;
};
const threatLabel=function(item)
{
const action=settings.texts.actions?.[normalizeCode(item.action)]??item.action;
const sourceName=settings.texts.sources?.[normalizeCode(item.source)];
const source=sourceName?sourceName+' ('+item.source+')':(item.source||text('unknown'));
return text('threatItem',action,source);
};
const threatsContent=function(report)
{
const cloudflare=report.cloudflare??{};
if(withoutTraffic(report)){
return null;
}
const security=cloudflare.security;
if(!security||security.error){
return[stateList([[security?.error?.code==='disabled'?STATES.INFO:STATES.ERROR,security?.error?codeText(security.error,ZONE_HINT):text('invalid')]])];
}
const content=[note(...compose('threatsNote',timeElement(security.since)))];
const notices=[];
if(security.truncated){
notices.push([STATES.WARNING,compose('threatsTruncated',timeElement(security.completeSince))]);
}
const warning=failedZonesItem(security);
if(warning){
notices.push(warning);
}
if(notices.length){
content.push(stateList(notices));
}
const items=Array.isArray(security.items)?security.items:[];
if(items.length){
content.push(stateList([
[STATES.INFO,text('threatsTotals',formatNumber(security.blocked),formatNumber(security.challenged))],
...items.map((item)=>[STATES.INFO,[
threatLabel(item),': ',plural('times',item.count),' · ',
...(item.last?compose('lastSeen',timeElement(item.last)):[text('lastUnknown')]),
]]),
],[settings.classes.deployments]));
}else{
content.push(stateList([[STATES.OK,text('noThreats')]]));
}
if(security.other>0){
content.push(note(plural('otherEvents',security.other)));
}
if(security.sampled){
content.push(note(text('threatsSampled')));
}
return content;
};
const updateZoneLinks=function(report,root,card)
{
const zones=(report.cloudflare?.zones?.items??[]).filter((zone)=>zone.name&&!zone.error);
if(zones.length!==1){
return;
}
for(const link of root.parentElement?.querySelectorAll('['+card.attribute+'-link]')??[]){
const template=settings.links?.[link.getAttribute(card.attribute+'-link')];
if(template){
link.href=template.replace(':zone',encodeURIComponent(zones[0].name));
}
}
};
const BUILDERS={
[KINDS.OVERVIEW]:{
sections:{
variables:variablesContent,
settings:(report)=>[stateList(settingsItems(report))],
deployments:deploymentsContent,
usage:usageContent,
r2:r2Content,
errors:errorsContent,
},
},
[KINDS.TRAFFIC]:{
sections:{
zone:zoneContent,
summary:summaryContent,
days:daysContent,
threats:threatsContent,
},
after:updateZoneLinks,
},
};
class CloudflareDashboard{
#root;
#card;
#status;
#reload;
#sections={};
constructor(root,card)
{
this.#root=root;
this.#card=card;
this.#status=root.querySelector('['+card.attribute+'-status]');
this.#reload=root.querySelector('['+card.attribute+'-reload]');
for(const section of root.querySelectorAll('['+card.attribute+'-section]')){
this.#sections[section.getAttribute(card.attribute+'-section')]=section;
}
this.#reload?.addEventListener('click',()=>this.#show(true));
this.#show(false);
}
async #show(fresh)
{
if(this.#reload){
this.#reload.disabled=true;
}
this.#status.classList.remove(...settings.classes.notice);
let shown=null;
try{
const data=await getAnalyticsData();
const stored=data.getRecord(this.#card.source);
const stale=fresh||data.isStale(this.#card.source);
if(stored&&isValidReport(this.#card,stored.report)){
this.#render(stored.report,stale?'refreshing':'cached',stored.savedAt);
shown=stored.savedAt;
}else{
this.#status.replaceChildren(text('loading'));
}
if(!stale){
return;
}
const result=await data.load(this.#card.source,{fresh});
if(!isValidReport(this.#card,result.record.report)){
throw new DashboardError(text('invalid'));
}
this.#render(result.record.report,'loaded',result.record.savedAt);
if(result.warning){
this.#status.append(' '+result.warning);
}
}catch(error){
const message=error instanceof DashboardError||error?.constructor?.name==='AnalyticsDataError'?error.message:String(error?.message??error);
this.#status.classList.add(...settings.classes.notice);
if(shown!==null){
this.#status.replaceChildren(text('refreshFailed',this.#formatTime(shown),message));
}else{
for(const section of Object.values(this.#sections)){
section.hidden=true;
}
this.#status.replaceChildren(text('error',message));
}
if(!(error instanceof DashboardError)&&error?.constructor?.name!=='AnalyticsDataError'){
console.error('Cloudflare na nástěnce:',error);
}
}finally{
if(this.#reload){
this.#reload.disabled=false;
}
}
}
#formatTime(savedAt)
{
return new Intl.DateTimeFormat(settings.locale,{timeStyle:'short'}).format(new Date(Number(savedAt)*1000));
}
#render(report,state,savedAt)
{
const generated=timeOf(report.cloudflare?.cachedAt??report.generatedAt)||Number(savedAt)*1000;
this.#status.classList.remove(...settings.classes.notice);
this.#status.replaceChildren(text(state,new Intl.DateTimeFormat(settings.locale,{timeStyle:'short'}).format(new Date(generated))));
const result={report};
const builders=BUILDERS[this.#card.kind]??{sections:{}};
for(const[name,section]of Object.entries(this.#sections)){
const heading=section.firstElementChild;
const builder=builders.sections[name];
let content;
try{
content=builder?builder(result.report):[];
}catch(error){
console.error('Cloudflare na nástěnce, část '+name+':',error);
content=[stateList([[STATES.ERROR,text('invalid')]])];
}
section.replaceChildren(...(heading?[heading]:[]),...(content??[]));
section.hidden=content===null;
}
try{
builders.after?.(result.report,this.#root,this.#card);
}catch(error){
console.error('Cloudflare na nástěnce:',error);
}
}
}
const started=new WeakSet();
const start=function()
{
const cards=[];
for(const id of SETTINGS_ELEMENT_IDS){
const settingsElement=document.getElementById(id);
if(!settingsElement||started.has(settingsElement)){
continue;
}
started.add(settingsElement);
const{kind,source,attribute,...shared}=JSON.parse(settingsElement.textContent??'{}');
settings={...settings,...shared,texts:{...settings.texts,...shared.texts},links:{...settings.links,...shared.links}};
cards.push({kind,source,attribute});
}
for(const card of cards){
const root=document.querySelector('['+card.attribute+']');
if(root&&!started.has(root)){
started.add(root);
new CloudflareDashboard(root,card);
}
}
};
start();
document.addEventListener(LAZY_EVENT,start);
