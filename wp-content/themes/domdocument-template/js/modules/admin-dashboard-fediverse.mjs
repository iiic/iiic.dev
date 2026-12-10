const ROOT_ATTRIBUTE='data-ddt-dashboard-fediverse';
const LAZY_EVENT='ddt-dashboard-widget-loaded';
const DATA_MODULE='analytics-data.mjs';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const started=new WeakSet();
const widgets=[];
let dataPromise=null;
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
const format=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const count=(value)=>Number.isFinite(Number(value))&&Number(value)>0?Math.floor(Number(value)):0;
const helpersOf=function(settings)
{
const text=(key,...values)=>format(settings.texts?.[key]??key,...values);
const number=function(value)
{
try{
return new Intl.NumberFormat(settings.locale).format(value);
}catch{
return String(value);
}
};
const plural=function(key,value)
{
const forms=settings.texts?.[key]??{};
let category='other';
try{
category=new Intl.PluralRules(settings.locale).select(value);
}catch{
category=value===1?'one':'other';
}
return format(forms[category]??forms.other??key,number(value));
};
const time=function(seconds)
{
if(!Number.isFinite(Number(seconds))||Number(seconds)<=0){
return text('never');
}
try{
return new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(Number(seconds)*1000));
}catch{
return new Date(Number(seconds)*1000).toISOString();
}
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
const list=Array.isArray(classNames)?classNames:[classNames];
if(list.length){
node.className=list.join(' ');
}
node.append(...content.filter((part)=>part!==null&&part!==undefined));
return node;
};
const facts=(rows)=>element('table',settings.classes?.facts??[],[element('tbody',[],rows.map(([label,value])=>{
const heading=element('th',[],[label]);
heading.scope='row';
return element('tr',[],[heading,element('td',[],[value])]);
}))]);
const list=(items)=>element('ul',settings.classes?.items??[],items.map((content)=>element('li',[],[element('span',[],content)])));
const note=(value)=>element('p',settings.classes?.note??[],[value]);
return{text,number,plural,time,element,facts,list,note};
};
const fill=function(root,settings,name,content)
{
const section=root.querySelector(`[${settings.attribute}-section="${name}"]`);
if(!section){
return;
}
const heading=section.querySelector('h3');
section.replaceChildren(...(heading?[heading]:[]),...content);
section.hidden=content.length===0;
};
const render=function(root,settings,record)
{
const report=record?.report?.activitypub;
if(!report||typeof report!=='object'){
return;
}
const{text,number,plural,time,element,facts,list,note}=helpersOf(settings);
const limit=Number(settings.listLimit)||5;
const followers=report.followers??{};
const total=count(followers.total);
const followerContent=[];
if(total===0){
followerContent.push(element('p',[],[text('noFollowers')]));
}else{
followerContent.push(element('p',[],[
element('strong',[],[plural('followersTotal',total)]),' ',plural('servers',count(followers.servers)),' · ',
text('newFollowers',number(count(followers.last7Days)),number(count(followers.last30Days))),
]));
const servers=(Array.isArray(followers.topServers)?followers.topServers:[]).filter((item)=>typeof item?.host==='string').slice(0,limit);
if(servers.length){
followerContent.push(note(text('topServers')),list(servers.map((item)=>[item.host+' – '+number(count(item.count))])));
}
}
fill(root,settings,'followers',followerContent);
const reactions=report.reactions??{};
const days=Array.isArray(report.days)?report.days:[];
const sum=(key)=>days.reduce((total,day)=>total+count(day?.[key]),0);
const reactionTotal=count(reactions.likes)+count(reactions.announces)+count(reactions.replies)+count(reactions.privateReplies);
fill(root,settings,'reactions',reactionTotal===0?[element('p',[],[text('noReactions')])]:[
facts([
[text('likes'),number(count(reactions.likes))],
[text('announces'),number(count(reactions.announces))],
[text('replies'),number(count(reactions.replies))],
...(count(reactions.privateReplies)>0?[[text('privateReplies'),number(count(reactions.privateReplies))]]:[]),
]),
note(text('last30',number(sum('likes')),number(sum('announces')),number(sum('replies')),number(sum('follows')))),
]);
const pattern=new RegExp(settings.objectPattern??'/(\\d+)\\.json$');
const objects=(Array.isArray(report.objects)?report.objects:[]).filter((item)=>typeof item?.id==='string').slice(0,limit);
fill(root,settings,'articles',objects.length===0?[]:[list(objects.map((item)=>{
const postId=item.id.match(pattern)?.[1]??'';
const known=settings.titles?.[postId];
let label=known?.title||text('articleUnknown',postId||'?');
if(known?.url){
const link=element('a',[],[label]);
link.href=known.url;
label=link;
}
return[label,' – '+text('articleCounts',number(count(item.likes)),number(count(item.announces)),number(count(item.replies)))];
}))]);
const delivery=report.delivery??{};
const deliveryContent=[];
if(!delivery.initializedAt){
deliveryContent.push(element('div',settings.classes?.notice??[],[element('p',[],[text('notInitialized')])]));
}
const queued=count(delivery.queued);
deliveryContent.push(facts([
[text('queued'),text('queuedValue',number(queued),number(count(delivery.due)),number(count(delivery.retrying)))],
...(queued>0&&delivery.nextAt?[[text('nextAt'),time(delivery.nextAt)]]:[]),
[text('lastDelivery'),time(delivery.lastDeliveryAt)],
[text('lastSync'),time(delivery.lastSyncAt)],
[text('objects'),text('objectsValue',number(count(delivery.objects)),number(count(delivery.deletedObjects)))],
]));
const errors=(Array.isArray(delivery.errors)?delivery.errors:[]).filter((item)=>typeof item?.host==='string').slice(0,limit);
if(errors.length){
deliveryContent.push(note(text('deliveryErrors')),list(errors.map((item)=>[text('errorItem',item.host,number(count(item.attempts)),String(item.error??''))])));
}
fill(root,settings,'delivery',deliveryContent);
};
const setStatus=function(root,settings,message)
{
const status=root.querySelector(`[${settings.attribute}-status]`);
if(status){
status.textContent=message;
}
};
const show=async function(root,settings,fresh)
{
const{text,time}=helpersOf(settings);
let data;
try{
data=await dataPromise;
}catch(error){
setStatus(root,settings,text('failed',String(error?.message??error)));
return;
}
const stored=data.getRecord(settings.source);
if(stored){
render(root,settings,stored);
}
if(!fresh&&stored&&!data.isStale(settings.source)){
setStatus(root,settings,text('cached',time(stored.savedAt)));
return;
}
setStatus(root,settings,stored?text('refreshing',time(stored.savedAt)):text('loading'));
const reload=root.querySelector(`[${settings.attribute}-reload]`);
if(reload){
reload.disabled=true;
}
try{
const result=await data.load(settings.source,{fresh});
render(root,settings,result.record);
setStatus(root,settings,(result.fresh?text('loaded',time(result.record.savedAt)):text('cached',time(result.record.savedAt)))+(result.warning?' '+text('unsaved',result.warning):''));
}catch(error){
const message=data.errorText(error);
setStatus(root,settings,stored?text('refreshFailed',time(stored.savedAt),message):text('failed',message));
}finally{
if(reload){
reload.disabled=false;
}
}
};
const start=function()
{
for(const root of document.querySelectorAll(`[${ROOT_ATTRIBUTE}]`)){
if(started.has(root)){
continue;
}
const json=root.querySelector(`script[type="application/json"][${ROOT_ATTRIBUTE}-settings]`);
if(!json){
continue;
}
started.add(root);
let settings;
try{
settings=JSON.parse(json.textContent);
}catch{
continue;
}
if(!dataPromise){
dataPromise=importVerified(DATA_MODULE).then((module)=>{
module.subscribe((id,record)=>{
for(const widget of widgets){
if(widget.settings.source===id){
render(widget.root,widget.settings,record);
}
}
});
return module;
});
}
widgets.push({root,settings});
root.querySelector(`[${settings.attribute}-reload]`)?.addEventListener('click',()=>show(root,settings,true));
show(root,settings,false);
}
};
start();
document.addEventListener(LAZY_EVENT,start);
