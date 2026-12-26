const SETTINGS_ID='ddt-analyticka-data-vypis';
const DATA_MODULE='analytics-data.mjs';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const VIEWS=Object.freeze({
TRAFFIC:'traffic',
REFERRERS:'referrers',
GITHUB:'github',
SOURCES:'sources',
SUMMARY:'summary',
SECURITY:'security',
EVENTS:'events',
SEARCH:'search',
SPEED:'speed',
BING:'bing',
});
const DAY=86400000;
const COMPACT_FROM=10000;
const settings=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'{}');
const classes=settings.classes??{};
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const plural=function(key,count)
{
const forms=settings.texts?.[key]??{};
return String(forms[new Intl.PluralRules(settings.locale).select(count)]??forms.other??'').replace('%s',formatNumber(count));
};
const codeText=function(error)
{
const template=settings.texts?.codes?.[error?.code];
const message=String(error?.message??'');
return template?String(template).replace('%s',message):(message||String(error?.code??''));
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
const list=[classNames].flat().filter(Boolean);
if(list.length){
node.className=list.join(' ');
}
node.append(...content.filter((part)=>part!==null&&part!==undefined));
return node;
};
const externalLink=function(url,label)
{
const icon=element('span',classes.externalIcon);
icon.setAttribute('aria-hidden','true');
const link=element('a',[],[label,element('span',classes.screenReader,[' '+text('newTab')]),icon]);
link.href=url;
link.target='_blank';
link.rel='noopener noreferrer';
return link;
};
const formatNumber=function(value,options={})
{
return new Intl.NumberFormat(settings.locale,options).format(value);
};
const formatTileNumber=function(value)
{
return Math.abs(value)>=COMPACT_FROM?formatNumber(value,{notation:'compact',maximumFractionDigits:1}):formatNumber(value);
};
const formatBytes=function(bytes)
{
const units=['byte','kilobyte','megabyte','gigabyte','terabyte'];
let value=bytes;
let unit=0;
while(value>=1000&&unit<units.length-1){
value/=1000;
unit++;
}
return formatNumber(value,{style:'unit',unit:units[unit],unitDisplay:'short',maximumFractionDigits:value<10&&unit>0?1:0});
};
const formatShare=function(part,whole)
{
return whole>0?formatNumber(part/whole,{style:'percent',maximumFractionDigits:0}):'–';
};
const isoDate=function(time)
{
return new Date(time).toISOString().slice(0,10);
};
const timeOfDate=function(date)
{
return Date.parse(date+'T00:00:00Z');
};
const formatDay=function(date,withWeekday=true)
{
return new Intl.DateTimeFormat(settings.locale,{...(withWeekday?{weekday:'short'}:{}),day:'numeric',month:'numeric',...(date.slice(0,4)!==isoDate(Date.now()).slice(0,4)?{year:'numeric'}:{}),timeZone:'UTC'}).format(new Date(timeOfDate(date)));
};
const relativeTime=function(time)
{
const seconds=Math.round((time-Date.now())/1000);
const format=new Intl.RelativeTimeFormat(settings.locale,{numeric:'auto'});
for(const[unit,size]of[['year',31536000],['month',2592000],['week',604800],['day',86400],['hour',3600],['minute',60]]){
if(Math.abs(seconds)>=size){
return format.format(Math.round(seconds/size),unit);
}
}
return format.format(0,'minute');
};
const savedTime=function(savedAt)
{
const time=Number(savedAt)*1000;
const node=element('time',[],[new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(time))+' ('+relativeTime(time)+')']);
node.dateTime=new Date(time).toISOString();
return node;
};
const note=function(...content)
{
return element('p',classes.note,content);
};
const warning=function(...content)
{
return element('div',classes.notice,[element('p',[],content)]);
};
const subheading=function(label)
{
return element('h3',[],[label]);
};
const hostOf=function(value)
{
try{
return new URL(value).hostname.toLowerCase();
}catch{
return String(value??'').toLowerCase();
}
};
let period=Number(settings.defaultPeriod)||30;
const rangeOf=function(days,earliest=null,until=null)
{
until??=isoDate(Date.now());
const today=until===isoDate(Date.now());
if(!days){
const since=earliest!==null&&earliest<until?earliest:until;
return{since,until,days:Math.round((timeOfDate(until)-timeOfDate(since))/DAY)+1,today,previous:null};
}
const since=isoDate(timeOfDate(until)-(days-1)*DAY);
return{since,until,days,today,previous:{since:isoDate(timeOfDate(since)-days*DAY),until:isoDate(timeOfDate(since)-DAY)}};
};
const dayLabel=function(date,range,withWeekday=true)
{
return date===range.until&&range.today?text('today'):formatDay(date,withWeekday);
};
const seriesIn=function(record,series,range)
{
const history=record?.history?.[series];
if(!history||typeof history!=='object'||Array.isArray(history)){
return[];
}
return Object.entries(history).filter(([date])=>date>=range.since&&date<=range.until).sort((a,b)=>a[0].localeCompare(b[0]));
};
const earliestOf=function(pairs)
{
let earliest=null;
for(const[record,series]of pairs){
const dates=Object.keys(record?.history?.[series]??{}).sort();
if(dates.length&&(earliest===null||dates[0]<earliest)){
earliest=dates[0];
}
}
return earliest;
};
const sumOf=function(days,key)
{
return days.reduce((sum,[,day])=>sum+(Number(day?.[key])||0),0);
};
const tile=function(label,value,delta=null)
{
const content=[element('span',classes.tileLabel,[label]),element('span',classes.tileValue,[value])];
if(delta){
if(delta.previous===null){
content.push(element('span',classes.tileDelta,[text('noPrevious')]));
}else{
const change=delta.previous>0?(delta.current-delta.previous)/delta.previous:(delta.current>0?1:0);
const direction=delta.current>delta.previous?'up':(delta.current<delta.previous?'down':'same');
const arrow={up:'▲',down:'▼',same:'■'}[direction];
const icon=element('span',[],[arrow+' ']);
icon.setAttribute('aria-hidden','true');
const tone=delta.lowerIsBetter?{up:'down',down:'up',same:'same'}[direction]:direction;
content.push(element('span',[classes.tileDelta,'is-'+tone],[
icon,
(delta.change?delta.change(delta.current,delta.previous):formatNumber(change,{style:'percent',maximumFractionDigits:0,signDisplay:'exceptZero'}))+' '+text('previousPeriod',formatNumber(delta.days)),
]));
}
}
return element('div',classes.tile,content);
};
const niceMax=function(value)
{
if(value<=0){
return 1;
}
const power=10**Math.floor(Math.log10(value));
for(const step of[1,1.5,2,3,4,5,6,8,10]){
if(value<=step*power){
return step*power;
}
}
return 10*power;
};
const MARKER_KINDS=['posts','deployments'];
const MARKER_TEXTS={posts:'markerPosts',deployments:'markerDeployments'};
const TOOLTIP_EVENTS=5;
const markersShown={posts:true,deployments:true};
const annotationSettings=JSON.parse(document.getElementById(settings.annotationsId??'')?.textContent??'null');
const marker=function(kind)
{
const node=element('span',[classes.chartMarker,'is-'+kind]);
node.setAttribute('aria-hidden','true');
return node;
};
const deploymentText=function(item)
{
const time=Number.isNaN(Date.parse(item.time))?'':text('deploymentTime',new Intl.DateTimeFormat(settings.locale,{timeStyle:'short',timeZone:'UTC'}).format(new Date(item.time)));
return[time,item.hash,item.message].filter(Boolean).join(' · ');
};
const annotationsIn=function(range)
{
if(!annotationSettings){
return null;
}
const byDate=new Map();
const add=(date,kind,item)=>{
if(date>=range.since&&date<=range.until){
const day=byDate.get(date)??{posts:[],deployments:[]};
day[kind].push(item);
byDate.set(date,day);
}
};
for(const post of Array.isArray(annotationSettings.posts)?annotationSettings.posts:[]){
add(String(post?.date??''),'posts',{title:String(post?.title??''),url:String(post?.url??'')});
}
for(const[date,items]of seriesIn(recordOf('cloudflare'),settings.deploymentsSeries,range)){
for(const item of Array.isArray(items)?items:[]){
add(date,'deployments',{time:String(item?.[0]??''),message:String(item?.[1]??''),hash:String(item?.[2]??'')});
}
}
return byDate;
};
const eventsSummary=function(day)
{
return MARKER_KINDS.filter((kind)=>markersShown[kind]&&day?.[kind].length).map((kind)=>kind==='posts'
?text('eventsList',plural('eventsPublished',day.posts.length),day.posts.map((post)=>post.title).join(', '))
:plural('eventsDeployed',day.deployments.length)).join('; ');
};
const tooltipEvents=function(day)
{
const items=[];
for(const kind of MARKER_KINDS){
const list=markersShown[kind]?day?.[kind]??[]:[];
for(const item of list.slice(0,TOOLTIP_EVENTS)){
items.push(element('li',[],[marker(kind),element('span',[],[kind==='posts'?item.title:deploymentText(item)])]));
}
if(list.length>TOOLTIP_EVENTS){
items.push(element('li',[],[marker(kind),element('span',[],[text('tooltipMore',formatNumber(list.length-TOOLTIP_EVENTS))])]));
}
}
return items.length?[element('ul',[],items)]:[];
};
const markerLegend=function(annotations,onChange)
{
const counts={posts:0,deployments:0};
for(const day of annotations.values()){
for(const kind of MARKER_KINDS){
counts[kind]+=day[kind].length;
}
}
const legend=element('div',classes.chartLegend);
legend.setAttribute('role','group');
legend.setAttribute('aria-label',text('markersLegend'));
for(const kind of MARKER_KINDS.filter((kind)=>counts[kind])){
const input=element('input');
input.type='checkbox';
input.checked=markersShown[kind];
input.addEventListener('change',()=>{
markersShown[kind]=input.checked;
onChange();
});
legend.append(element('label',[],[input,marker(kind),text('optionCount',text(MARKER_TEXTS[kind]),formatNumber(counts[kind]))]));
}
return legend.childElementCount?legend:null;
};
const annotationCell=function(day)
{
const parts=[];
if(day?.posts.length){
parts.push(marker('posts'),' ');
day.posts.forEach((post,index)=>{
const link=post.url?element('a',[],[post.title]):null;
if(link){
link.href=post.url;
}
parts.push(...(index?[', ']:[]),link??post.title);
});
}
if(day?.deployments.length){
const hashes=day.deployments.map((item)=>item.hash).filter(Boolean);
parts.push(...(parts.length?[element('br')]:[]),marker('deployments'),' ',plural('eventsDeployed',day.deployments.length)+(hashes.length?' ('+hashes.join(', ')+')':''));
}
return parts;
};
const markersNote=function(range)
{
const deployments=recordOf('cloudflare')?.history?.[settings.deploymentsSeries];
const dates=deployments&&typeof deployments==='object'&&!Array.isArray(deployments)?Object.keys(deployments).sort():[];
const since=!dates.length?text('deploymentsNone'):(dates[0]>range.since?text('deploymentsSince',formatDay(dates[0],false)):'');
return note(text('markersNote'),...(since?[' ',since]:[]));
};
const columnChart=function(title,range,values,format=formatNumber,annotations=null)
{
const dates=[];
for(let time=timeOfDate(range.since);time<=timeOfDate(range.until);time+=DAY){
dates.push(isoDate(time));
}
const max=niceMax(Math.max(0,...values.values()));
const figure=element('figure',classes.chart);
figure.append(element('figcaption',[],[title]));
const axis=element('div',classes.chartAxis,[element('span',[],[format(max)]),element('span',[],[format(max/2)]),element('span',[],[format(0)])]);
axis.setAttribute('aria-hidden','true');
const bars=element('div',classes.chartBars);
bars.setAttribute('role','list');
bars.style.setProperty('--ddt-analytics-days',String(dates.length));
const markerRow=annotations?.size?element('div',classes.chartMarkers):null;
markerRow?.setAttribute('aria-hidden','true');
const tooltip=element('div',classes.tooltip);
tooltip.hidden=true;
tooltip.setAttribute('aria-hidden','true');
const show=(bar,value,label,day)=>{
tooltip.replaceChildren(element('strong',[],[value??label]),...(value===null?[]:[element('span',[],[label])]),...tooltipEvents(day));
tooltip.hidden=false;
const barBox=bar.getBoundingClientRect();
const box=figure.getBoundingClientRect();
tooltip.style.left=Math.max(0,Math.min(box.width-tooltip.offsetWidth,barBox.left-box.left+barBox.width/2-tooltip.offsetWidth/2))+'px';
tooltip.style.top=Math.max(0,barBox.top-box.top-tooltip.offsetHeight-6)+'px';
};
const hide=()=>{
tooltip.hidden=true;
};
const labelled=[];
const markerNodes={posts:[],deployments:[]};
for(const date of dates){
const slot=element('div',[]);
slot.setAttribute('role','listitem');
const day=annotations?.get(date)??null;
const label=dayLabel(date,range);
const value=values.has(date)?format(values.get(date)):null;
if(value!==null||day){
const bar=element('span',classes.chartBar);
bar.style.height=(value!==null&&max>0?(values.get(date)/max)*100:0)+'%';
bar.tabIndex=0;
labelled.push({bar,label,value,day});
const open=()=>show(bar,value,label,day);
slot.addEventListener('pointerenter',open);
slot.addEventListener('pointerleave',hide);
bar.addEventListener('focus',open);
bar.addEventListener('blur',hide);
slot.append(bar);
if(markerRow&&day){
const markerSlot=element('div',[],MARKER_KINDS.filter((kind)=>day[kind].length).map((kind)=>{
const node=marker(kind);
markerNodes[kind].push(node);
return node;
}));
markerSlot.addEventListener('pointerenter',open);
markerSlot.addEventListener('pointerleave',hide);
markerRow.append(markerSlot);
}
}
if(markerRow&&!day){
markerRow.append(element('div',[]));
}
bars.append(slot);
}
const apply=()=>{
for(const kind of MARKER_KINDS){
for(const node of markerNodes[kind]){
node.hidden=!markersShown[kind];
}
}
for(const item of labelled){
const base=item.value===null?item.label:text('barLabel',item.label,item.value);
const events=eventsSummary(item.day);
item.bar.setAttribute('aria-label',events?text('barWithEvents',base,events):base);
}
};
apply();
const legend=annotations?.size?markerLegend(annotations,apply):null;
if(legend){
figure.append(legend);
}
const labels=element('div',classes.chartAxis+'-x',[element('span',[],[formatDay(dates[0],false)]),element('span',[],[dayLabel(range.until,range,false)])]);
labels.setAttribute('aria-hidden','true');
figure.append(element('div',classes.chart+'-plot',[axis,bars,...(markerRow?[element('span'),markerRow]:[]),element('span'),labels]),tooltip);
return figure;
};
const ranking=function(items,format=formatNumber)
{
const max=Math.max(1,...items.map((item)=>item.value));
const list=element('ol',classes.ranking);
for(const item of items){
const bar=element('span',[]);
bar.style.width=(item.value/max)*100+'%';
bar.setAttribute('aria-hidden','true');
list.append(element('li',[],[element('span',[],[item.label].flat()),element('span',[],[bar]),element('span',classes.number,[format(item.value,item)])]));
}
return list;
};
const cell=function(tagName,content,scope='',numeric=false)
{
const node=element(tagName,numeric?classes.number:[],content);
if(scope){
node.scope=scope;
}
return node;
};
const table=function(caption,head,rows,foot=null,numericColumns=[])
{
const build=(row)=>element('tr',[],row.map((value,index)=>cell(index===0?'th':'td',[value].flat(),index===0?'row':'',numericColumns.includes(index))));
return element('table',[...classes.widefat,classes.table],[
element('caption',classes.screenReader,[caption]),
element('thead',[],[element('tr',[],head.map((label,index)=>cell('th',[label],'col',numericColumns.includes(index))))]),
element('tbody',[],rows.map(build)),
...(foot?[element('tfoot',[],[build(foot)])]:[]),
]);
};
const detailsTable=function(summary,tableElement)
{
return element('details',[],[element('summary',[],[summary]),tableElement]);
};
const sectionErrors=function(value,path='',depth=0)
{
if(!value||typeof value!=='object'||depth>3){
return[];
}
if(value.error&&typeof value.error==='object'&&typeof value.error.code==='string'){
return[{path,error:value.error}];
}
return Object.entries(value).flatMap(([key,child])=>Array.isArray(child)?[]:sectionErrors(child,path?path+'.'+key:key,depth+1));
};
let data=null;
const recordOf=function(key)
{
return data?.getRecord(settings.sources?.[key])??null;
};
const trafficContent=function()
{
const traffic=recordOf('traffic');
const referrers=recordOf('referrers');
const range=rangeOf(period,earliestOf([[traffic,'days'],[referrers,'http'],[referrers,'webAnalytics']]));
const days=seriesIn(traffic,'days',range);
const previous=range.previous?seriesIn(traffic,'days',range.previous):[];
const http=seriesIn(referrers,'http',range);
const rum=seriesIn(referrers,'webAnalytics',range);
if(!days.length&&!rum.length&&!http.length){
return[note(text('noData'))];
}
const content=[];
const tiles=element('div',classes.tiles);
if(days.length){
const deltaOf=(key)=>({current:sumOf(days,key),previous:range.previous&&previous.length?sumOf(previous,key):null,days:range.days});
tiles.append(
tile(text('pageViews'),formatTileNumber(sumOf(days,'pageViews')),range.previous?deltaOf('pageViews'):null),
tile(text('requests'),formatTileNumber(sumOf(days,'requests')),range.previous?deltaOf('requests'):null),
tile(text('bytes'),formatBytes(sumOf(days,'bytes'))),
tile(text('cached'),formatShare(sumOf(days,'cachedRequests'),sumOf(days,'requests'))),
);
}
if(http.length){
const previousHttp=range.previous?seriesIn(referrers,'http',range.previous):[];
tiles.append(tile(text('fromLinks'),formatTileNumber(sumOf(http,'fromLinks')),range.previous?{current:sumOf(http,'fromLinks'),previous:previousHttp.length?sumOf(previousHttp,'fromLinks'):null,days:range.days}:null));
}
if(rum.length){
tiles.append(tile(text('visits'),formatTileNumber(sumOf(rum,'visits'))));
}
content.push(tiles);
if(days.length){
if(days.length<range.days){
content.push(note(text('daysCovered',formatNumber(days.length),formatNumber(range.days),formatDay(days[0][0],false))));
}
const annotations=annotationsIn(range);
const withAnnotations=Boolean(annotations?.size);
content.push(columnChart(text('trafficChart'),range,new Map(days.map(([date,day])=>[date,Number(day.pageViews)||0])),formatNumber,annotations));
content.push(note(text('trafficChartNote')));
if(annotations){
content.push(markersNote(range));
}
const rows=[...days].reverse().map(([date,day])=>[
date===range.until?text('today'):formatDay(date),
formatNumber(Number(day.pageViews)||0),
formatNumber(Number(day.requests)||0),
formatBytes(Number(day.bytes)||0),
formatShare(Number(day.cachedRequests)||0,Number(day.requests)||0),
...(withAnnotations?[annotationCell(annotations.get(date))]:[]),
]);
content.push(detailsTable(text('showTable'),table(text('trafficChart'),[text('dayColumn'),text('pageViews'),text('requests'),text('bytes'),text('cached'),...(withAnnotations?[text('annotationsColumn')]:[])],rows,
[text('total'),formatNumber(sumOf(days,'pageViews')),formatNumber(sumOf(days,'requests')),formatBytes(sumOf(days,'bytes')),formatShare(sumOf(days,'cachedRequests'),sumOf(days,'requests')),...(withAnnotations?['']:[])],
[1,2,3,4])));
}
return content;
};
const collectReferrers=function(range)
{
const referrers=recordOf('referrers');
const github=recordOf('github');
const map=new Map();
const itemOf=(host)=>{
const key=host.toLowerCase();
if(!map.has(key)){
map.set(key,{host:key,http:0,rum:0,github:0,pingbacks:[],first:null,last:null});
}
return map.get(key);
};
const seen=(item,date)=>{
item.first=item.first===null||date<item.first?date:item.first;
item.last=item.last===null||date>item.last?date:item.last;
};
for(const[series,field]of[['http','http'],['webAnalytics','rum']]){
for(const[date,day]of seriesIn(referrers,series,range)){
for(const[host,count]of Array.isArray(day?.hosts)?day.hosts:[]){
const item=itemOf(String(host));
item[field]+=Number(count)||0;
seen(item,date);
}
}
}
for(const[date,items]of seriesIn(github,'referrers',range)){
for(const[referrer,count]of Array.isArray(items)?items:[]){
const item=itemOf(String(referrer));
item.github=Math.max(item.github,Number(count)||0);
seen(item,date);
}
}
for(const ping of Array.isArray(settings.pingbacks)?settings.pingbacks:[]){
const date=String(ping.date??'').slice(0,10);
if(date<range.since||date>range.until||!ping.host){
continue;
}
const item=itemOf(String(ping.host));
item.pingbacks.push(ping);
seen(item,date);
}
return map;
};
const sourceBadges=function(item)
{
const badges=[];
const badge=(label,title)=>{
const node=element('span',classes.badge,[label]);
node.title=title;
badges.push(node,' ');
};
if(item.http){
badge(text('sourceHttp'),text('sourceHttpTitle'));
}
if(item.rum){
badge(text('sourceRum'),text('sourceRumTitle'));
}
if(item.github){
badge(text('sourceGithub'),text('sourceGithubTitle'));
}
if(item.pingbacks.length){
badge(item.pingbacks.some((ping)=>ping.type==='trackback')?text('sourceTrackback'):text('sourcePingback'),plural('pingbacksCount',item.pingbacks.length));
}
return badges;
};
const METRICS=['http','rum','github','pingbacks'];
const metricOf=function(item,metric)
{
return metric==='pingbacks'?item.pingbacks.length:item[metric];
};
const sortedReferrers=function(range)
{
const items=[...collectReferrers(range).values()].sort((a,b)=>{
for(const metric of METRICS){
const difference=metricOf(b,metric)-metricOf(a,metric);
if(difference){
return difference;
}
}
return String(b.last).localeCompare(String(a.last));
});
return{items,primary:METRICS.find((metric)=>items.some((item)=>metricOf(item,metric)>0))??null};
};
const METRIC_LABELS={http:'sourceHttp',rum:'sourceRum',github:'sourceGithub',pingbacks:'sourcePingback'};
const referrersContent=function()
{
const referrers=recordOf('referrers');
const range=rangeOf(period,earliestOf([[referrers,'http'],[referrers,'webAnalytics'],[recordOf('github'),'referrers']]));
const{items,primary}=sortedReferrers(range);
const content=[];
const cloudflare=referrers?.report?.cloudflare;
if(cloudflare?.error){
content.push(warning(codeText(cloudflare.error)));
}else{
for(const part of['http','webAnalytics']){
if(cloudflare?.[part]?.error){
content.push(note((part==='http'?text('sourceHttp'):text('sourceRum'))+': '+codeText(cloudflare[part].error)));
}
}
}
if(!items.length){
content.push(note(text('referrersEmpty')));
return content;
}
if(primary){
content.push(subheading(text('referrersTitle')+' – '+text(METRIC_LABELS[primary])));
content.push(ranking(items.filter((item)=>metricOf(item,primary)>0).slice(0,10).map((item)=>({label:item.host,value:metricOf(item,primary)}))));
}
const dateCell=(date)=>date?formatDay(date,false):'–';
const rows=items.slice(0,settings.listLimit??30).map((item)=>{
const ping=item.pingbacks[0];
const name=ping?.url?externalLink(ping.url,item.host):item.host;
return[
[name,' ',...sourceBadges(item)],
item.http?formatNumber(item.http):'–',
item.rum?formatNumber(item.rum):'–',
item.github?formatNumber(item.github):'–',
item.pingbacks.length?formatNumber(item.pingbacks.length):'–',
dateCell(item.first),
dateCell(item.last),
];
});
content.push(table(text('referrersTitle'),[text('referrerColumn'),text('sourceHttp'),text('sourceRum'),text('sourceGithub'),text('pingbackColumn'),text('firstColumn'),text('lastColumn')],rows,null,[1,2,3,4]));
const notes=[text('referrersNote')];
const http=cloudflare?.http;
if(http&&!http.error){
if(http.sampled){
notes.push(text('sampled'));
}
const filters=[http.filters?.htmlOnly?text('filterHtml'):null,http.filters?.eyeballOnly?text('filterEyeball'):null].filter(Boolean);
if(filters.length){
notes.push(text('filtersNote',filters.join(', ')));
}
}
content.push(note(notes.join(' ')));
const urls=[
...(Array.isArray(http?.urls?.items)?http.urls.items.map((item)=>({label:item.url,value:Number(item.requests)||0})):[]),
...(Array.isArray(cloudflare?.webAnalytics?.urls?.items)?cloudflare.webAnalytics.urls.items.map((item)=>({label:item.host+item.path,value:Number(item.visits)||0})):[]),
].sort((a,b)=>b.value-a.value).slice(0,10);
const pages=Array.isArray(http?.pages?.items)?http.pages.items.map((item)=>({label:item.path,value:Number(item.requests)||0})).slice(0,10):[];
const latestDays=cloudflare?.window?.days??30;
if(urls.length){
content.push(subheading(text('urlsTitle')),ranking(urls),note(text('latestNote',formatNumber(latestDays))));
}
if(pages.length){
content.push(subheading(text('pagesTitle')),ranking(pages),note(text('latestNote',formatNumber(latestDays))));
}
return content;
};
const githubContent=function()
{
const record=recordOf('github');
const github=record?.report?.github;
const content=[];
if(github?.error){
content.push(warning(codeText(github.error)));
}
const range=rangeOf(period,earliestOf([[record,'views']]));
const views=seriesIn(record,'views',range);
const clones=seriesIn(record,'clones',range);
const repository=github?.repository&&!github.repository.error?github.repository:null;
if(repository?.fullName){
const facts=[repository.private?text('private'):text('public')];
if(repository.pushedAt){
facts.push(text('pushed',relativeTime(Date.parse(repository.pushedAt))));
}
content.push(element('p',[],[...(repository.url?[externalLink(repository.url,text('repository',repository.fullName))]:[text('repository',repository.fullName)]),' ('+facts.join(', ')+')']));
if(repository.description){
content.push(note(repository.description));
}
}else if(github?.repository?.error){
content.push(note(codeText(github.repository.error)));
}
if(!views.length&&!repository){
if(!github?.error){
content.push(note(text('noData')));
}
return content;
}
const tiles=element('div',classes.tiles);
if(views.length){
const previous=range.previous?seriesIn(record,'views',range.previous):[];
tiles.append(
tile(text('githubViews'),formatTileNumber(sumOf(views,'count')),range.previous?{current:sumOf(views,'count'),previous:previous.length?sumOf(previous,'count'):null,days:range.days}:null),
tile(text('githubUniques'),formatTileNumber(sumOf(views,'uniques'))),
);
}
if(clones.length){
tiles.append(tile(text('githubClones'),formatTileNumber(sumOf(clones,'count'))));
}
if(repository){
tiles.append(tile(text('githubStars'),formatTileNumber(repository.stars)),tile(text('githubForks'),formatTileNumber(repository.forks)),tile(text('githubWatchers'),formatTileNumber(repository.watchers)));
}
content.push(tiles);
if(views.length){
content.push(columnChart(text('githubChart'),range,new Map(views.map(([date,day])=>[date,Number(day.count)||0]))));
const clonesByDate=new Map(clones);
content.push(detailsTable(text('showTable'),table(text('githubChart'),[text('dayColumn'),text('githubViews'),text('githubUniques'),text('githubClones')],
[...views].reverse().map(([date,day])=>[date===range.until?text('today'):formatDay(date),formatNumber(Number(day.count)||0),formatNumber(Number(day.uniques)||0),formatNumber(Number(clonesByDate.get(date)?.count)||0)]),
[text('total'),formatNumber(sumOf(views,'count')),formatNumber(sumOf(views,'uniques')),formatNumber(sumOf(clones,'count'))],[1,2,3])));
}
content.push(note(text('githubNote')));
for(const[part,title,labelOf]of[['referrers','githubReferrers',(item)=>item.referrer],['paths','githubPaths',(item)=>item.title?item.title+' ('+item.path+')':item.path]]){
const list=github?.[part];
if(list?.error){
content.push(subheading(text(title)),note(codeText(list.error)));
}else if(Array.isArray(list?.items)&&list.items.length){
content.push(subheading(text(title)),ranking(list.items.map((item)=>({label:labelOf(item),value:Number(item.count)||0}))),note(text('latestNote','14')));
}
}
return content;
};
const sourceStates=new Map();
const sourcesContent=function()
{
const rows=data.getSources().map((source)=>{
const record=data.getRecord(source.id);
const state=sourceStates.get(source.id)??{};
const historyDays=Math.max(0,...Object.values(record?.history??{}).map((series)=>series&&typeof series==='object'?Object.keys(series).length:0));
let status;
if(source.problem){
status=source.problem;
}else if(state.loading){
status=text('loading');
}else if(state.error){
status=text('failed',state.error);
}else if(record){
const errors=sectionErrors(record.report);
status=errors.length?text('partErrors',errors.map((item)=>item.path+' – '+codeText(item.error)).join('; ')):text('stateOk');
}else{
status=text('never');
}
const reload=element('button',[classes.button],[text('reloadSource')]);
reload.type='button';
reload.disabled=Boolean(source.problem||state.loading);
reload.addEventListener('click',()=>loadSources([source.id],true));
return[source.label,record?[savedTime(record.savedAt)]:text('never'),historyDays?plural('historyDays',historyDays):'–',status,[reload]];
});
return[table(text('sourceName'),[text('sourceName'),text('sourceSaved'),text('sourceHistory'),text('sourceState'),''],rows)];
};
const summaryContent=function()
{
const traffic=recordOf('traffic');
const referrers=recordOf('referrers');
const days=Number(settings.summaryPeriod)||7;
const range=rangeOf(days);
const content=[];
const tiles=element('div',classes.tiles);
const pageViews=seriesIn(traffic,'days',range);
if(pageViews.length){
const previous=seriesIn(traffic,'days',range.previous);
tiles.append(tile(text('pageViews'),formatTileNumber(sumOf(pageViews,'pageViews')),{current:sumOf(pageViews,'pageViews'),previous:previous.length?sumOf(previous,'pageViews'):null,days}));
}
const http=seriesIn(referrers,'http',range);
if(http.length){
tiles.append(tile(text('fromLinks'),formatTileNumber(sumOf(http,'fromLinks'))));
}
const rum=seriesIn(referrers,'webAnalytics',range);
if(rum.length){
tiles.append(tile(text('visits'),formatTileNumber(sumOf(rum,'visits'))));
}
const search=data.getSource(settings.sources?.search??'')?searchHistory():null;
if(search){
const searchRange=rangeOf(days,null,search.latest);
const clicks=seriesIn(search.record,'days',searchRange);
const previous=seriesIn(search.record,'days',searchRange.previous);
tiles.append(tile(text('searchSummary'),formatTileNumber(sumOf(clicks,'clicks')),{current:sumOf(clicks,'clicks'),previous:previous.length?sumOf(previous,'clicks'):null,days}));
}
if(tiles.childElementCount){
content.push(tiles);
}else{
content.push(note(text('summaryNoSources')));
}
const{items,primary}=sortedReferrers(range);
const top=primary?items.filter((item)=>metricOf(item,primary)>0).slice(0,Number(settings.summaryLimit)||5):[];
if(top.length){
content.push(subheading(text('summaryReferrers')+' – '+text(METRIC_LABELS[primary])),ranking(top.map((item)=>({label:item.host,value:metricOf(item,primary)}))));
}
const pingbacks=Array.isArray(settings.pingbacks)?settings.pingbacks:[];
const pingLink=element('a',[],[plural('pingbacksCount',pingbacks.length)]);
pingLink.href=settings.links?.pingbacks??'#';
content.push(subheading(text('summaryPingbacks')),element('p',[],[pingLink,...(pingbacks[0]?[' · ',pingbacks[0].url?externalLink(pingbacks[0].url,pingbacks[0].title||pingbacks[0].host):pingbacks[0].title]:[])]));
return content;
};
const normalizeCode=function(value)
{
return String(value??'').toLowerCase().replace(/[^a-z0-9]/g,'');
};
const regionNames=(()=>{
try{
return new Intl.DisplayNames([settings.locale],{type:'region'});
}catch{
return null;
}
})();
const countryName=function(code)
{
const value=String(code??'').toUpperCase();
if(value==='T1'){
return text('countryTor');
}
if(value===''||value==='XX'||value==='?'){
return text('unknown');
}
try{
const name=regionNames?.of(value);
return name&&name!==value?name:value;
}catch{
return value;
}
};
const secondary=function(...content)
{
return element('span',classes.secondary,content);
};
const dimensionLabel=function(key,value)
{
const raw=String(value??'');
if(raw===''||raw==='?'||raw.toLowerCase()==='unknown'){
return[text('unknown')];
}
if(key==='countries'){
return[countryName(raw),' ',secondary(raw.toUpperCase())];
}
if(key==='deviceTypes'){
return[settings.texts?.deviceTypes?.[raw.toLowerCase()]??raw];
}
return[raw];
};
const aggregateValues=function(days,key)
{
const map=new Map();
for(const[,day]of days){
for(const[value,count]of Array.isArray(day?.[key])?day[key]:[]){
map.set(String(value),(map.get(String(value))??0)+(Number(count)||0));
}
}
return[...map.entries()].map(([value,count])=>({value,count})).sort((a,b)=>b.count-a.count||a.value.localeCompare(b.value));
};
const card=function(title,content)
{
return element('section',classes.card,[subheading(title),...content]);
};
const zoneLink=function(key)
{
const template=settings.links?.[key];
if(!template){
return null;
}
const zones=(recordOf('security')?.report?.cloudflare?.zones?.items??[]).filter((zone)=>zone?.name&&!zone.error);
return externalLink(zones.length===1?template.replace(':zone',encodeURIComponent(zones[0].name)):template,text('openInCloudflare'));
};
const securityLoading=function()
{
return Boolean(sourceStates.get(settings.sources?.security)?.loading);
};
const ipsCardContent=function(range,requestsByDate)
{
const record=recordOf('security');
const ips=record?.personal?.ips;
if(!record?.personal){
return[note(securityLoading()?text('ipsLoading'):text('ipsNotLoaded'))];
}
if(!ips||ips.error){
return[note(ips?.error?codeText(ips.error):text('dimensionUnavailable'))];
}
const days=(Array.isArray(ips.days)?ips.days:[]).filter((day)=>day?.date>=range.since&&day?.date<=range.until);
const map=new Map();
for(const day of days){
for(const item of Array.isArray(day.items)?day.items:[]){
const entry=map.get(item.ip)??{...item,count:0};
entry.count+=Number(item.count)||0;
map.set(item.ip,entry);
}
}
const items=[...map.values()].sort((a,b)=>b.count-a.count||String(a.ip).localeCompare(String(b.ip))).slice(0,Number(settings.securityTop)||10);
if(!items.length){
return[note(text('dimensionEmpty'))];
}
const base=days.reduce((sum,day)=>sum+(requestsByDate.get(day.date)??0),0);
const since=days.map((day)=>day.date).sort()[0];
return[
ranking(items.map((item)=>({
label:[element('code',[],[item.ip]),' ',secondary([item.country?countryName(item.country):null,item.asnName?(item.asn?text('ipNetwork',item.asn,item.asnName):item.asnName):null].filter(Boolean).join(' · '))],
value:item.count,
})),(value)=>base>0?text('valueShare',formatNumber(value),formatShare(value,base)):formatNumber(value)),
note(text('ipsNote',formatDay(since,false))),
];
};
const securityContent=function()
{
const record=recordOf('security');
const cloudflare=record?.report?.cloudflare;
const breakdowns=cloudflare?.breakdowns;
const content=[];
if(cloudflare?.error){
content.push(warning(codeText(cloudflare.error)));
}else if(breakdowns?.error){
content.push(warning(codeText(breakdowns.error)));
}
const range=rangeOf(period,earliestOf([[record,'days']]));
const days=seriesIn(record,'days',range);
if(!days.length&&!record?.personal){
if(!content.length){
content.push(note(securityLoading()?text('loading'):text('noData')));
}
return content;
}
const withRequests=days.filter(([,day])=>day?.requests!==undefined);
const requestsByDate=new Map(withRequests.map(([date,day])=>[date,Number(day.requests)||0]));
if(withRequests.length){
const total=sumOf(withRequests,'requests');
const previous=range.previous?seriesIn(record,'days',range.previous).filter(([,day])=>day?.requests!==undefined):[];
content.push(element('div',classes.tiles,[tile(text('zoneRequests'),formatTileNumber(total),range.previous?{current:total,previous:previous.length?sumOf(previous,'requests'):null,days:range.days}:null)]));
}
if(days.length&&days.length<range.days){
content.push(note(text('daysCovered',formatNumber(days.length),formatNumber(range.days),formatDay(days[0][0],false))));
}
const titles=settings.texts?.dimensionTitles??{};
const top=Number(settings.securityTop)||10;
const cards=element('div',classes.cards,[card(titles.ips??'IP',ipsCardContent(range,requestsByDate))]);
for(const key of Array.isArray(settings.dimensions)?settings.dimensions:[]){
const info=breakdowns?.dimensions?.[key];
const daysWith=days.filter(([,day])=>Array.isArray(day?.[key]));
let body;
if(!daysWith.length){
body=[note(info?.available===false?text('dimensionUnavailable'):(info?.error?codeText(info.error):text('dimensionNoHistory')))];
}else{
const items=aggregateValues(daysWith,key);
const base=daysWith.reduce((sum,[date])=>sum+(requestsByDate.get(date)??0),0)||items.reduce((sum,item)=>sum+item.count,0);
body=items.length
?[ranking(items.slice(0,top).map((item)=>({label:dimensionLabel(key,item.value),value:item.count})),(value)=>text('valueShare',formatNumber(value),formatShare(value,base)))]
:[note(text('dimensionEmpty'))];
if(info?.error){
body.push(note(codeText(info.error)));
}
if(daysWith.length<days.length){
body.push(note(text('daysCovered',formatNumber(daysWith.length),formatNumber(range.days),formatDay(daysWith[0][0],false))));
}
}
cards.append(card(titles[key]??key,body));
}
content.push(cards);
const link=zoneLink('securityAnalytics');
content.push(note(text('securityNote'),...(link?[' ',link]:[])));
return content;
};
const eventFilter={kind:'',source:'',search:'',shown:0};
const expandedEvents=new Set();
let eventRowCounter=0;
const EVENT_KINDS=['blocked','challenged','other'];
const EVENT_KIND_TEXTS={blocked:'kindBlocked',challenged:'kindChallenged',other:'kindOther'};
const eventKey=function(event)
{
return[event.rayName,event.datetime,event.clientIP,event.action,event.source,event.ruleId,event.clientRequestPath].join('\n');
};
const actionLabel=function(action)
{
return settings.texts?.actions?.[normalizeCode(action)]??String(action??'');
};
const serviceLabel=function(source)
{
return settings.texts?.services?.[normalizeCode(source)]??String(source??'');
};
const eventTime=function(datetime,options={dateStyle:'short',timeStyle:'medium'})
{
const time=Date.parse(datetime);
const node=element('time',[],[Number.isFinite(time)?new Intl.DateTimeFormat(settings.locale,options).format(new Date(time)):String(datetime??'')]);
if(Number.isFinite(time)){
node.dateTime=new Date(time).toISOString();
}
return node;
};
const eventFieldValue=function(field,value)
{
switch(field){
case'datetime':
return[eventTime(value,{dateStyle:'medium',timeStyle:'medium'}),' ',secondary(String(value))];
case'action':
return[actionLabel(value),' ',secondary(String(value))];
case'source':
return[serviceLabel(value),' ',secondary(String(value))];
case'clientCountryName':
return[countryName(value),' ',secondary(String(value).toUpperCase())];
case'sampleInterval':
return[formatNumber(Number(value)||1)];
case'clientIP':
case'clientRequestPath':
case'clientRequestQuery':
case'userAgent':
case'rayName':
case'ruleId':
case'rulesetId':
return[element('code',[],[String(value)])];
default:
return[String(value)];
}
};
const eventMatches=function(event)
{
if(eventFilter.kind&&event.kind!==eventFilter.kind){
return false;
}
if(eventFilter.source&&normalizeCode(event.source)!==eventFilter.source){
return false;
}
const search=eventFilter.search.trim().toLowerCase();
if(!search){
return true;
}
return[event.clientIP,event.clientRequestHTTPHost,event.clientRequestPath,event.clientRequestQuery,event.rayName,event.ruleId,event.description,event.userAgent,event.clientASNDescription,event.clientCountryName,event.clientCountryName?countryName(event.clientCountryName):'',actionLabel(event.action),serviceLabel(event.source)]
.some((value)=>value!==undefined&&value!==null&&String(value).toLowerCase().includes(search));
};
const eventRows=function(event,fields)
{
const key=eventKey(event);
const detailsId='ddt-analytics-event-'+(++eventRowCounter);
const list=element('dl',classes.detailsList);
for(const field of Object.keys(settings.texts?.eventFields??{})){
if(event[field]===undefined||event[field]===null||event[field]===''){
continue;
}
list.append(element('dt',[],[settings.texts.eventFields[field]]),element('dd',[],eventFieldValue(field,event[field])));
}
const detailsCell=element('td',[],[list]);
detailsCell.colSpan=6;
const details=element('tr',classes.eventDetails,[detailsCell]);
details.id=detailsId;
details.hidden=!expandedEvents.has(key);
const toggle=element('button',[classes.button],[text('eventsDetails')]);
toggle.type='button';
toggle.setAttribute('aria-expanded',String(!details.hidden));
toggle.setAttribute('aria-controls',detailsId);
toggle.setAttribute('aria-label',text('eventsDetailsOf',event.rayName??event.datetime??''));
toggle.addEventListener('click',()=>{
details.hidden=!details.hidden;
toggle.setAttribute('aria-expanded',String(!details.hidden));
if(details.hidden){
expandedEvents.delete(key);
}else{
expandedEvents.add(key);
}
});
const client=[
...(event.clientIP?[element('code',[],[event.clientIP])]:[]),
...(event.clientCountryName?[' ',secondary(countryName(event.clientCountryName))]:[]),
];
const request=[
...(event.clientRequestHTTPMethodName?[event.clientRequestHTTPMethodName,' ']:[]),
...(event.clientRequestPath!==undefined||event.clientRequestHTTPHost!==undefined?[element('code',[],[(fields.includes('clientRequestHTTPHost')&&event.clientRequestHTTPHost?event.clientRequestHTTPHost:'')+(event.clientRequestPath??'')+(event.clientRequestQuery??'')])]:[]),
];
const row=element('tr',[],[
cell('td',[eventTime(event.datetime)]),
cell('td',[actionLabel(event.action)]),
cell('td',[serviceLabel(event.source)]),
cell('td',client.length?client:['–']),
cell('td',request.length?request:['–']),
cell('td',[toggle]),
]);
return[row,details];
};
const eventsContent=function()
{
const record=recordOf('security');
const cloudflare=record?.report?.cloudflare;
if(cloudflare?.error){
return[warning(codeText(cloudflare.error))];
}
if(!record?.personal){
return[note(securityLoading()?text('eventsLoading'):text('eventsNotLoaded'))];
}
const events=record.personal.events;
if(!events||events.error){
return[warning(events?.error?codeText(events.error):text('eventsNotLoaded'))];
}
const range=rangeOf(period);
const sinceDate=String(events.since??'').slice(0,10);
const all=(Array.isArray(events.items)?events.items:[]).filter((event)=>{
const date=String(event?.datetime??'').slice(0,10);
return date>=range.since&&date<=range.until;
});
const fields=Array.isArray(events.fields)?events.fields:[];
const weight=(event)=>Math.max(1,Number(event.sampleInterval)||1);
const totals={blocked:0,challenged:0,other:0};
for(const event of all){
totals[EVENT_KINDS.includes(event.kind)?event.kind:'other']+=weight(event);
}
const content=[element('div',classes.tiles,[
tile(text('eventsBlocked'),formatTileNumber(totals.blocked)),
tile(text('eventsChallenged'),formatTileNumber(totals.challenged)),
tile(text('eventsOther'),formatTileNumber(totals.other)),
])];
const chartRange={since:sinceDate&&sinceDate>range.since?sinceDate:range.since,until:range.until};
const perDay=new Map();
for(let time=timeOfDate(chartRange.since);time<=timeOfDate(chartRange.until);time+=DAY){
perDay.set(isoDate(time),0);
}
for(const event of all){
const date=String(event.datetime).slice(0,10);
if(perDay.has(date)){
perDay.set(date,perDay.get(date)+weight(event));
}
}
content.push(columnChart(text('eventsChart'),chartRange,perDay));
const notes=[];
if(sinceDate&&sinceDate>range.since){
notes.push(text('eventsSince',formatDay(sinceDate,false)));
}
if(events.truncated){
notes.push(text('eventsTruncated',formatNumber(Number(events.limit)||all.length),eventTime(events.completeSince).textContent));
}
if(events.sampled){
notes.push(text('eventsSampled'));
}
if(Array.isArray(events.missingFields)&&events.missingFields.length){
notes.push(text('eventsMissingFields',events.missingFields.map((field)=>settings.texts?.eventFields?.[field]??field).join(', ')));
}
notes.push(text('eventsNote'));
const link=zoneLink('securityEvents');
const footer=note(notes.join(' '),...(link?[' ',link]:[]));
if(!all.length){
content.push(note(text('eventsEmpty')),footer);
return content;
}
const pageSize=Number(settings.eventsPageSize)||25;
eventFilter.shown||=pageSize;
const select=(label,options,key)=>{
const node=element('select',[],options.map(([value,optionLabel])=>{
const option=element('option',[],[optionLabel]);
option.value=value;
option.selected=value===eventFilter[key];
return option;
}));
node.addEventListener('change',()=>{
eventFilter[key]=node.value;
eventFilter.shown=pageSize;
renderList();
});
return element('label',[],[label+' ',node]);
};
const kindCounts=new Map(EVENT_KINDS.map((kind)=>[kind,all.filter((event)=>event.kind===kind).length]));
const sourceCounts=new Map();
for(const event of all){
const code=normalizeCode(event.source);
const item=sourceCounts.get(code)??{code,label:serviceLabel(event.source),count:0};
item.count++;
sourceCounts.set(code,item);
}
if(eventFilter.kind&&!kindCounts.get(eventFilter.kind)){
eventFilter.kind='';
}
if(eventFilter.source&&!sourceCounts.has(eventFilter.source)){
eventFilter.source='';
}
const search=element('input');
search.type='search';
search.value=eventFilter.search;
search.addEventListener('input',()=>{
eventFilter.search=search.value;
eventFilter.shown=pageSize;
renderList();
});
const filters=element('div',classes.eventFilters,[
select(text('filterKind'),[['',text('optionCount',text('filterAll'),formatNumber(all.length))],...EVENT_KINDS.filter((kind)=>kindCounts.get(kind)).map((kind)=>[kind,text('optionCount',text(EVENT_KIND_TEXTS[kind]),formatNumber(kindCounts.get(kind)))])],'kind'),
select(text('filterSource'),[['',text('filterAll')],...[...sourceCounts.values()].sort((a,b)=>b.count-a.count).map((item)=>[item.code,text('optionCount',item.label,formatNumber(item.count))])],'source'),
element('label',[],[text('filterSearch')+' ',search]),
]);
const list=element('div');
list.setAttribute('aria-live','polite');
const renderList=()=>{
const matching=all.filter(eventMatches);
if(!matching.length){
list.replaceChildren(note(text('eventsNoMatch')));
return;
}
const shown=matching.slice(0,eventFilter.shown);
const body=element('tbody',[],shown.flatMap((event)=>eventRows(event,fields)));
const tableElement=element('table',[[classes.widefat].flat()[0],classes.table],[
element('caption',classes.screenReader,[text('eventsCaption')]),
element('thead',[],[element('tr',[],[text('columnTime'),text('columnAction'),text('columnService'),text('columnClient'),text('columnRequest'),''].map((label)=>cell('th',[label],'col')))]),
body,
]);
const parts=[element('p',[],[text('eventsShown',formatNumber(shown.length),formatNumber(matching.length))]),tableElement];
if(matching.length>shown.length){
const more=element('button',[classes.button],[text('eventsMore',formatNumber(Math.min(pageSize,matching.length-shown.length)))]);
more.type='button';
more.addEventListener('click',()=>{
const first=shown.length;
eventFilter.shown+=pageSize;
renderList();
list.querySelectorAll('tbody > tr:not([id]) button')[first]?.focus();
});
parts.push(element('p',[],[more]));
}
list.replaceChildren(...parts);
};
renderList();
content.push(filters,list,footer);
return content;
};
const SEARCH_TOP_PERIODS=[7,30,90,365];
const SEARCH_CARDS=['countries','devices','appearance'];
const SEARCH_TITLES={queries:'searchQueries',pages:'searchPages',countries:'searchCountries',devices:'searchDevices',appearance:'searchAppearance'};
const searchConsoleUrl=function(base,property)
{
return property?base+'?resource_id='+encodeURIComponent(property):base;
};
const searchTotals=function(days)
{
const clicks=sumOf(days,'clicks');
const impressions=sumOf(days,'impressions');
const weighted=days.reduce((sum,[,day])=>sum+(Number(day?.position)||0)*(Number(day?.impressions)||0),0);
return{clicks,impressions,ctr:impressions>0?clicks/impressions:null,position:impressions>0?weighted/impressions:null};
};
const formatCtr=function(value)
{
return value===null?'–':formatNumber(value,{style:'percent',maximumFractionDigits:1});
};
const formatPosition=function(value)
{
return value===null||!(value>0)?'–':formatNumber(value,{maximumFractionDigits:1,minimumFractionDigits:1});
};
const searchHistory=function()
{
const record=recordOf('search');
const dates=Object.keys(record?.history?.days??{}).sort();
return dates.length?{record,earliest:dates[0],latest:dates.at(-1)}:null;
};
const searchLabel=function(part,item,property)
{
const key=String(item?.key??'');
if(part==='countries'){
return item.country?[countryName(item.country),' ',secondary(item.country)]:[text('unknown')];
}
if(part==='devices'){
return[settings.texts?.searchDeviceNames?.[key.toUpperCase()]??key];
}
if(part==='pages'){
let shown=key;
try{
const url=new URL(key);
shown=property.startsWith('sc-domain:')||key.startsWith(property)?decodeURI(url.pathname+url.search):key;
}catch{
}
return/^https?:\/\//.test(key)?[externalLink(key,shown)]:[key];
}
return[key];
};
const searchContent=function()
{
const record=recordOf('search');
const report=record?.report??null;
const sc=report?.searchConsole??null;
const property=sc?.property?.siteUrl??report?.target?.property??settings.searchProperty??'';
const toolLink=()=>{
const link=element('a',[],[text('searchToolLink')]);
link.href=settings.links?.searchTool??'#';
return link;
};
const content=[];
if(sc?.error){
content.push(warning(codeText(sc.error),' ',toolLink()));
}else if(sc?.days?.error){
content.push(warning(codeText(sc.days.error)));
}
const history=searchHistory();
if(!history){
if(!content.length){
content.push(note(...(record?[text('noData')]:[text('searchNoSetup'),' ',toolLink(),'.'])));
}
return content;
}
const range=rangeOf(period,history.earliest,history.latest);
const days=seriesIn(record,'days',range);
const previous=range.previous?seriesIn(record,'days',range.previous):[];
const totals=searchTotals(days);
const before=previous.length?searchTotals(previous):null;
const deltaOf=(key,options={},step=0)=>{
if(!range.previous||(before&&before[key]===null)){
return null;
}
const round=(value)=>step?Math.round(value/step)*step:value;
return{current:round(totals[key]),previous:before?round(before[key]):null,days:range.days,...options};
};
content.push(element('div',classes.tiles,[
tile(text('searchClicks'),formatTileNumber(totals.clicks),deltaOf('clicks')),
tile(text('searchImpressions'),formatTileNumber(totals.impressions),deltaOf('impressions')),
tile(text('searchCtr'),formatCtr(totals.ctr),totals.ctr===null?null:deltaOf('ctr',{change:(current,old)=>text('searchPointsChange',formatNumber((current-old)*100,{maximumFractionDigits:1,signDisplay:'exceptZero'}))},0.001)),
tile(text('searchPosition'),formatPosition(totals.position),totals.position===null?null:deltaOf('position',{lowerIsBetter:true,change:(current,old)=>formatNumber(current-old,{maximumFractionDigits:1,signDisplay:'exceptZero'})},0.1)),
]));
if(days.length<range.days){
content.push(note(text('daysCovered',formatNumber(days.length),formatNumber(range.days),formatDay(days[0]?.[0]??range.since,false))));
}
content.push(columnChart(text('searchClicksChart'),range,new Map(days.map(([date,day])=>[date,Number(day.clicks)||0]))));
content.push(columnChart(text('searchImpressionsChart'),range,new Map(days.map(([date,day])=>[date,Number(day.impressions)||0]))));
const incomplete=sc?.window?.firstIncompleteDate;
content.push(note(text('searchChartNote',formatDay(range.until,false)),...(incomplete&&incomplete<=range.until?[' ',text('searchPreliminary',formatDay(incomplete,false))]:[]),' ',text('searchPositionNote')));
content.push(detailsTable(text('showTable'),table(text('searchClicksChart'),[text('dayColumn'),text('searchClicks'),text('searchImpressions'),text('searchCtr'),text('searchPosition')],
[...days].reverse().map(([date,day])=>{
const clicks=Number(day.clicks)||0;
const impressions=Number(day.impressions)||0;
return[dayLabel(date,range),formatNumber(clicks),formatNumber(impressions),formatCtr(impressions>0?clicks/impressions:null),formatPosition(impressions>0?Number(day.position):null)];
}),
[text('total'),formatNumber(totals.clicks),formatNumber(totals.impressions),formatCtr(totals.ctr),formatPosition(totals.position)],[1,2,3,4])));
const available=SEARCH_TOP_PERIODS.filter((length)=>sc?.top?.[String(length)]);
const chosen=available.find((length)=>period&&length>=period)??available.at(-1);
const top=chosen?sc.top[String(chosen)]:null;
if(top){
const limit=Number(settings.listLimit)||30;
for(const part of['queries','pages']){
const list=top[part];
content.push(subheading(text(SEARCH_TITLES[part])));
if(list?.error){
content.push(note(codeText(list.error)));
continue;
}
const items=Array.isArray(list?.items)?list.items:[];
if(!items.length){
content.push(note(text('searchTopEmpty')));
continue;
}
content.push(table(text(SEARCH_TITLES[part]),[text(part==='queries'?'searchQueryColumn':'searchPageColumn'),text('searchClicks'),text('searchImpressions'),text('searchCtr'),text('searchPosition')],
items.slice(0,limit).map((item)=>[searchLabel(part,item,property),formatNumber(Number(item.clicks)||0),formatNumber(Number(item.impressions)||0),formatCtr(Number(item.impressions)>0?Number(item.clicks)/Number(item.impressions):null),formatPosition(Number(item.position))]),
null,[1,2,3,4]));
if(items.length>limit){
content.push(note(text('searchMore',formatNumber(items.length-limit))));
}
}
const cards=element('div',classes.cards);
for(const part of SEARCH_CARDS){
const list=top[part];
const items=Array.isArray(list?.items)?list.items.filter((item)=>Number(item.impressions)>0||Number(item.clicks)>0):[];
const body=list?.error
?[note(codeText(list.error))]
:(items.length
?[ranking(items.slice(0,Number(settings.securityTop)||10).map((item)=>({label:searchLabel(part,item,property),value:Number(item.impressions)||0,clicks:Number(item.clicks)||0})),(value,item)=>text('searchRankValue',formatNumber(value),formatNumber(item?.clicks??0)))]
:[note(text('searchTopEmpty'))]);
cards.append(card(text(SEARCH_TITLES[part]),body));
}
content.push(cards);
content.push(note(text('searchTopNote',formatNumber(chosen),formatDay(String(top.since??''),false),formatDay(String(top.until??''),false)),' ',externalLink(searchConsoleUrl(settings.links?.searchPerformance??'',property),text('searchOpen'))));
}
return content;
};
const BING_CRAWL_COLUMNS=['code2xx','code301','code302','code4xx','code5xx','other','blocked','malware','inLinks'];
const bingUrl=function(base,site)
{
return site?base+'?siteUrl='+encodeURIComponent(site):base;
};
const bingContent=function()
{
const record=recordOf('bing');
const report=record?.report??null;
const bing=report?.bing??null;
const site=bing?.site?.url??report?.target?.site??settings.bingSite??'';
const toolLink=()=>{
const link=element('a',[],[text('bingToolLink')]);
link.href=settings.links?.bingTool??'#';
return link;
};
const content=[];
if(bing?.error){
content.push(warning(codeText(bing.error),' ',toolLink()));
}else{
for(const part of[bing?.days,bing?.crawl]){
if(part?.error){
content.push(warning(codeText(part.error)));
}
}
}
const dates=Object.keys(record?.history?.days??{}).sort();
const crawlDates=Object.keys(record?.history?.[settings.bingCrawlSeries]??{}).sort();
if(!dates.length&&!crawlDates.length){
if(!content.length){
content.push(note(...(record?[text('noData')]:[text('bingNoSetup'),' ',toolLink(),'.'])));
}
return content;
}
const tiles=[];
const sections=[];
if(dates.length){
const range=rangeOf(period,dates[0],dates.at(-1));
const days=seriesIn(record,'days',range);
const previous=range.previous?seriesIn(record,'days',range.previous):[];
const totals=searchTotals(days);
const before=previous.length?searchTotals(previous):null;
const deltaOf=(key,options={},step=0)=>{
if(!range.previous||(before&&before[key]===null)){
return null;
}
const round=(value)=>step?Math.round(value/step)*step:value;
return{current:round(totals[key]),previous:before?round(before[key]):null,days:range.days,...options};
};
tiles.push(
tile(text('bingClicks'),formatTileNumber(totals.clicks),deltaOf('clicks')),
tile(text('bingImpressions'),formatTileNumber(totals.impressions),deltaOf('impressions')),
tile(text('searchCtr'),formatCtr(totals.ctr),totals.ctr===null?null:deltaOf('ctr',{change:(current,old)=>text('searchPointsChange',formatNumber((current-old)*100,{maximumFractionDigits:1,signDisplay:'exceptZero'}))},0.001)),
);
if(days.length<range.days){
sections.push(note(text('daysCovered',formatNumber(days.length),formatNumber(range.days),formatDay(days[0]?.[0]??range.since,false))));
}
sections.push(columnChart(text('bingClicksChart'),range,new Map(days.map(([date,day])=>[date,Number(day.clicks)||0]))));
sections.push(columnChart(text('bingImpressionsChart'),range,new Map(days.map(([date,day])=>[date,Number(day.impressions)||0]))));
sections.push(note(text('bingChartNote',formatDay(range.until,false)),' ',text('bingPositionNote')));
sections.push(detailsTable(text('showTable'),table(text('bingClicksChart'),[text('dayColumn'),text('bingClicks'),text('bingImpressions'),text('searchCtr')],
[...days].reverse().map(([date,day])=>{
const clicks=Number(day.clicks)||0;
const impressions=Number(day.impressions)||0;
return[dayLabel(date,range),formatNumber(clicks),formatNumber(impressions),formatCtr(impressions>0?clicks/impressions:null)];
}),
[text('total'),formatNumber(totals.clicks),formatNumber(totals.impressions),formatCtr(totals.ctr)],[1,2,3])));
}
if(crawlDates.length){
const range=rangeOf(period,crawlDates[0],crawlDates.at(-1));
const days=seriesIn(record,settings.bingCrawlSeries,range);
const previous=range.previous?seriesIn(record,settings.bingCrawlSeries,range.previous):[];
const latest=days.at(-1)?.[1]??null;
const before=previous.at(-1)?.[1]??null;
const delta=(current,old,options={})=>range.previous?{current,previous:old,days:range.days,...options}:null;
tiles.push(
tile(text('bingInIndex'),latest?formatTileNumber(Number(latest.inIndex)||0):'–',latest?delta(Number(latest.inIndex)||0,before?Number(before.inIndex)||0:null):null),
tile(text('bingCrawled'),formatTileNumber(sumOf(days,'crawled')),delta(sumOf(days,'crawled'),previous.length?sumOf(previous,'crawled'):null)),
tile(text('bingCrawlErrors'),formatTileNumber(sumOf(days,'errors')),delta(sumOf(days,'errors'),previous.length?sumOf(previous,'errors'):null,{lowerIsBetter:true})),
);
sections.push(subheading(text('bingCrawlTitle')));
sections.push(columnChart(text('bingCrawlChart'),range,new Map(days.map(([date,day])=>[date,Number(day.crawled)||0]))));
sections.push(columnChart(text('bingIndexChart'),range,new Map(days.map(([date,day])=>[date,Number(day.inIndex)||0]))));
sections.push(note(text('bingCrawlNote')));
const columns=settings.texts?.bingCrawlColumns??{};
sections.push(detailsTable(text('bingCrawlTable'),table(text('bingCrawlTable'),[text('dayColumn'),text('bingCrawled'),text('bingCrawlErrors'),text('bingInIndex'),...BING_CRAWL_COLUMNS.map((key)=>columns[key]??key)],
[...days].reverse().map(([date,day])=>[dayLabel(date,range),...['crawled','errors','inIndex',...BING_CRAWL_COLUMNS].map((key)=>formatNumber(Number(day[key])||0))]),
null,BING_CRAWL_COLUMNS.map((key,index)=>index+4).concat([1,2,3]))));
}
content.push(element('div',classes.tiles,tiles),...sections);
const available=SEARCH_TOP_PERIODS.filter((length)=>bing?.top?.[String(length)]);
const chosen=available.find((length)=>period&&length>=period)??available.at(-1);
const top=chosen?bing.top[String(chosen)]:null;
if(top){
const limit=Number(settings.listLimit)||30;
for(const part of['queries','pages']){
const list=top[part];
content.push(subheading(text(SEARCH_TITLES[part])));
if(list?.error){
content.push(note(codeText(list.error)));
continue;
}
const items=Array.isArray(list?.items)?list.items:[];
if(!items.length){
content.push(note(text('searchTopEmpty')));
continue;
}
content.push(table(text(SEARCH_TITLES[part]),[text(part==='queries'?'searchQueryColumn':'searchPageColumn'),text('bingClicks'),text('bingImpressions'),text('searchCtr'),text('searchPosition')],
items.slice(0,limit).map((item)=>[searchLabel(part,item,site),formatNumber(Number(item.clicks)||0),formatNumber(Number(item.impressions)||0),formatCtr(Number(item.impressions)>0?Number(item.clicks)/Number(item.impressions):null),formatPosition(Number(item.position))]),
null,[1,2,3,4]));
if(items.length>limit){
content.push(note(text('searchMore',formatNumber(items.length-limit))));
}
}
content.push(note(text('bingTopNote',formatNumber(chosen),formatDay(String(top.since??''),false),formatDay(String(top.until??''),false)),' ',externalLink(bingUrl(settings.links?.bingPerformance??'',site),text('bingOpen'))));
}
return content;
};
const SPEED_SYMBOLS={good:'●',ni:'▲',poor:'■'};
const SPEED_FORM_FACTORS=['PHONE','DESKTOP'];
const speedBand=function(metric,value)
{
const[good,poor]=settings.pageSpeed?.thresholds?.[metric]??[Infinity,Infinity];
return value<=good?'good':(value<=poor?'ni':'poor');
};
const scoreBand=(score)=>score>=(settings.pageSpeed?.scoreGood??90)?'good':(score>=(settings.pageSpeed?.scoreAverage??50)?'ni':'poor');
const speedValue=function(metric,value)
{
if(metric==='cls'){
return formatNumber(value,{minimumFractionDigits:2,maximumFractionDigits:2});
}
return value>=1000?text('speedSeconds',formatNumber(value/1000,{minimumFractionDigits:1,maximumFractionDigits:1})):text('speedMilliseconds',formatNumber(Math.round(value)));
};
const speedRated=function(value,band)
{
const symbol=element('span',[],[SPEED_SYMBOLS[band]+' ']);
symbol.setAttribute('aria-hidden','true');
return element('span',[classes.rating,'is-'+band],[symbol,value,element('span',classes.screenReader,[' ('+(settings.texts?.speedRatings?.[band]??band)+')'])]);
};
const speedDevice=(device)=>settings.texts?.speedDevices?.[device]??device;
const speedMetric=(metric)=>settings.texts?.speedMetricNames?.[metric]??metric.toUpperCase();
const speedCell=function(metric,value)
{
return typeof value?.p75==='number'?[speedRated(speedValue(metric,value.p75),speedBand(metric,value.p75))]:['–'];
};
const speedContent=function()
{
const record=recordOf('speed');
const crux=record?.report?.crux??null;
const view=settings.pageSpeed??{};
const core=Array.isArray(view.coreMetrics)?view.coreMetrics:['lcp','inp','cls'];
const toolLink=()=>{
const link=element('a',[],[text('speedToolLink')]);
link.href=settings.links?.speedTool??'#';
return link;
};
const content=[];
if(crux?.error){
content.push(warning(codeText(crux.error),' ',toolLink()));
}
const current=crux?.origin?.current??{};
const history=record?.history?.[view.series??'field'];
const weeks=history&&typeof history==='object'&&!Array.isArray(history)?Object.keys(history).sort():[];
const scores=(Array.isArray(view.scores)?view.scores:[]).filter((item)=>Array.isArray(item)&&typeof item[2]==='number');
const measured=SPEED_FORM_FACTORS.filter((formFactor)=>current[formFactor]?.metrics);
if(!measured.length&&!weeks.length&&!scores.length){
if(!content.length){
content.push(note(...(record&&!crux?.error?[text('speedNoData'),' – ',toolLink()]:[text('speedNoSetup'),' ',toolLink(),'.'])));
}
return content;
}
if(measured.length){
content.push(element('div',classes.tiles,measured.flatMap((formFactor)=>core.map((metric)=>{
const value=current[formFactor].metrics?.[metric];
const node=tile(text('speedTile',speedMetric(metric),speedDevice(formFactor)),typeof value?.p75==='number'?speedRated(speedValue(metric,value.p75),speedBand(metric,value.p75)):'–');
if(typeof value?.good==='number'){
node.append(element('span',classes.tileDelta,[text('speedTileShare',formatNumber(value.good,{style:'percent',maximumFractionDigits:0}))]));
}
return node;
}))));
const collection=current[measured[0]].period??{};
content.push(note(...(collection.firstDate&&collection.lastDate?[text('speedPeriod',formatDay(collection.firstDate,false),formatDay(collection.lastDate,false)),' ']:[]),text('speedThresholds')));
}
if(weeks.length){
const chartFormFactor=SPEED_FORM_FACTORS.map((formFactor)=>[formFactor,weeks.filter((week)=>history[week]?.[formFactor]).length]).sort((a,b)=>b[1]-a[1])[0][0];
const range=rangeOf(period,weeks[0]);
const inRange=weeks.filter((week)=>week>=range.since&&week<=range.until);
const annotations=annotationsIn(range);
for(const metric of core){
const values=new Map(inRange.map((week)=>[week,history[week]?.[chartFormFactor]?.[metric]?.[0]]).filter(([,value])=>typeof value==='number'));
if(values.size){
content.push(columnChart(text('speedChart',speedMetric(metric),speedDevice(chartFormFactor)),range,values,(value)=>speedValue(metric,value),annotations));
}
}
if(annotations?.size){
content.push(markersNote(range));
}
if(inRange.length){
const columns=SPEED_FORM_FACTORS.flatMap((formFactor)=>core.map((metric)=>[formFactor,metric]));
content.push(detailsTable(text('showTable'),table(text('speedWeekColumn'),[text('speedWeekColumn'),...columns.map(([formFactor,metric])=>speedMetric(metric)+' – '+speedDevice(formFactor))],
[...inRange].reverse().map((week)=>[formatDay(week,false),...columns.map(([formFactor,metric])=>{
const value=history[week]?.[formFactor]?.[metric];
return speedCell(metric,Array.isArray(value)?{p75:value[0]}:undefined);
})]),
null,columns.map((column,index)=>index+1))));
}else{
content.push(note(text('noData')));
}
}else if(measured.length){
content.push(note(text('speedNoHistory')));
}
if(scores.length){
const range=rangeOf(period,isoDate(Math.min(...scores.map((item)=>item[0]))*1000));
for(const strategy of['mobile','desktop']){
const values=new Map();
for(const[time,device,score]of[...scores].sort((a,b)=>a[0]-b[0])){
const date=isoDate(time*1000);
if(device===strategy&&date>=range.since&&date<=range.until){
values.set(date,score);
}
}
if(values.size){
content.push(columnChart(text('speedScoreChart',speedDevice(strategy)),range,values,(value)=>formatNumber(Math.round(value)),annotationsIn(range)));
}
}
}
const urls=Array.isArray(crux?.urls)?crux.urls:[];
if(measured.length||urls.length){
const rows=[];
const add=(label,byFormFactor)=>{
for(const formFactor of SPEED_FORM_FACTORS){
const item=byFormFactor?.[formFactor];
if(!item){
continue;
}
rows.push([label(),speedDevice(formFactor),...(item.metrics?core.map((metric)=>speedCell(metric,item.metrics[metric])):core.map((metric,index)=>index?'':text('speedNoData')))]);
}
};
add(()=>[text('speedSite')],current);
for(const item of urls){
let shown=String(item?.url??'');
try{
const url=new URL(shown);
shown=decodeURI(url.pathname+url.search);
}catch{
}
add(()=>[externalLink(String(item.url),shown)],item.current);
}
if(rows.length){
content.push(subheading(text('speedPages')));
content.push(table(text('speedPages'),[text('speedPageColumn'),text('speedDeviceColumn'),...core.map(speedMetric)],rows,null,core.map((metric,index)=>index+2)));
}
}
return content;
};
const VIEW_BUILDERS={
[VIEWS.TRAFFIC]:{build:trafficContent,sources:['traffic','referrers'],annotations:['cloudflare']},
[VIEWS.SECURITY]:{build:securityContent,sources:['security']},
[VIEWS.EVENTS]:{build:eventsContent,sources:['security']},
[VIEWS.REFERRERS]:{build:referrersContent,sources:['referrers','github']},
[VIEWS.GITHUB]:{build:githubContent,sources:['github']},
[VIEWS.SEARCH]:{build:searchContent,sources:['search']},
[VIEWS.SPEED]:{build:speedContent,sources:['speed'],annotations:['cloudflare']},
[VIEWS.BING]:{build:bingContent,sources:['bing']},
[VIEWS.SOURCES]:{build:sourcesContent,sources:['traffic','referrers','security','search','bing','speed','github','cloudflare']},
[VIEWS.SUMMARY]:{build:summaryContent,sources:['traffic','referrers','search']},
};
const views=[...document.querySelectorAll('['+settings.attribute+']')].map((root)=>({
name:root.getAttribute(settings.attribute),
root,
status:root.querySelector('['+settings.attribute+'-status]'),
content:root.querySelector('['+settings.attribute+'-content]'),
})).filter((view)=>VIEW_BUILDERS[view.name]&&view.content);
const sourceIdsOf=function(view)
{
return VIEW_BUILDERS[view.name].sources.map((key)=>settings.sources?.[key]).filter((id)=>id&&data.getSource(id));
};
const renderStatus=function(view)
{
if(!view.status||view.name===VIEWS.SOURCES){
view.status?.replaceChildren();
return;
}
const ids=sourceIdsOf(view);
const records=ids.map((id)=>data.getRecord(id)).filter(Boolean);
const loading=ids.some((id)=>sourceStates.get(id)?.loading);
const failed=ids.map((id)=>sourceStates.get(id)?.error).filter(Boolean);
const problems=ids.map((id)=>data.getSource(id)?.problem).filter(Boolean);
const newest=records.length?Math.max(...records.map((record)=>Number(record.savedAt)||0)):0;
const parts=[];
if(newest){
parts.push(...(loading?text('refreshing','\u0000'):text('stored','\u0000')).split('\u0000').flatMap((part,index)=>index?[savedTime(newest),part]:[part]));
}else if(loading){
parts.push(text('loading'));
}else if(!failed.length&&!problems.length){
parts.push(text('never'));
}
for(const message of[...new Set(failed)]){
parts.push(' '+text('failed',message));
}
if(!records.length&&problems.length&&view.name!==VIEWS.SUMMARY){
parts.push(' '+text('unavailable',[...new Set(problems)].join(' ')));
}
view.status.replaceChildren(...parts);
view.root.classList.toggle(classes.loading,loading&&records.length>0);
};
const render=function(sourceId=null)
{
for(const view of views){
const annotationIds=(VIEW_BUILDERS[view.name].annotations??[]).map((key)=>settings.sources?.[key]);
if(sourceId&&!sourceIdsOf(view).includes(sourceId)&&!annotationIds.includes(sourceId)&&view.name!==VIEWS.SOURCES){
continue;
}
try{
view.content.replaceChildren(...VIEW_BUILDERS[view.name].build());
}catch(error){
console.error('Analytická data, část '+view.name+':',error);
view.content.replaceChildren(warning(String(error?.message??error)));
}
renderStatus(view);
}
};
const loadSources=async function(ids,fresh)
{
const wanted=ids.filter((id)=>!data.getSource(id)?.problem&&(fresh||data.isStale(id)));
for(const id of wanted){
sourceStates.set(id,{loading:true});
}
render();
await Promise.all(wanted.map(async(id)=>{
try{
const result=await data.load(id,{fresh});
sourceStates.set(id,result.warning?{error:result.warning}:{});
}catch(error){
sourceStates.set(id,{error:data.errorText(error)});
}
render(id);
}));
};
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
if(views.length){
importVerified(DATA_MODULE).then((module)=>{
data=module;
const periodSelect=document.querySelector('['+settings.periodAttribute+']');
if(periodSelect){
period=Number(periodSelect.value)||0;
periodSelect.addEventListener('change',()=>{
period=Number(periodSelect.value)||0;
render();
});
}
const allIds=[...new Set(views.flatMap(sourceIdsOf))];
document.querySelector('['+settings.reloadAttribute+']')?.addEventListener('click',()=>loadSources(allIds,true));
render();
loadSources(allIds,false);
}).catch((error)=>{
console.error('Analytická data:',error);
for(const view of views){
view.status?.replaceChildren(text('failed',String(error?.message??error)));
}
});
}
