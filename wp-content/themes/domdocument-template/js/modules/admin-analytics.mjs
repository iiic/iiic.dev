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
const rangeOf=function(days,earliest=null)
{
const until=isoDate(Date.now());
if(!days){
const since=earliest??until;
return{since,until,days:Math.round((timeOfDate(until)-timeOfDate(since))/DAY)+1,previous:null};
}
const since=isoDate(timeOfDate(until)-(days-1)*DAY);
return{since,until,days,previous:{since:isoDate(timeOfDate(since)-days*DAY),until:isoDate(timeOfDate(since)-DAY)}};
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
content.push(element('span',[classes.tileDelta,'is-'+direction],[
icon,
formatNumber(change,{style:'percent',maximumFractionDigits:0,signDisplay:'exceptZero'})+' '+text('previousPeriod',formatNumber(delta.days)),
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
const columnChart=function(title,range,values,format=formatNumber)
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
const tooltip=element('div',classes.tooltip);
tooltip.hidden=true;
tooltip.setAttribute('aria-hidden','true');
const show=(bar,value,label)=>{
tooltip.replaceChildren(element('strong',[],[value]),element('span',[],[label]));
tooltip.hidden=false;
const barBox=bar.getBoundingClientRect();
const box=figure.getBoundingClientRect();
tooltip.style.left=Math.max(0,Math.min(box.width-tooltip.offsetWidth,barBox.left-box.left+barBox.width/2-tooltip.offsetWidth/2))+'px';
tooltip.style.top=Math.max(0,barBox.top-box.top-tooltip.offsetHeight-6)+'px';
};
const hide=()=>{
tooltip.hidden=true;
};
for(const date of dates){
const slot=element('div',[]);
slot.setAttribute('role','listitem');
if(values.has(date)){
const value=values.get(date);
const label=date===range.until?text('today'):formatDay(date);
const bar=element('span',classes.chartBar);
bar.style.height=(max>0?(value/max)*100:0)+'%';
bar.tabIndex=0;
bar.setAttribute('aria-label',text('barLabel',label,format(value)));
slot.addEventListener('pointerenter',()=>show(bar,format(value),label));
slot.addEventListener('pointerleave',hide);
bar.addEventListener('focus',()=>show(bar,format(value),label));
bar.addEventListener('blur',hide);
slot.append(bar);
}
bars.append(slot);
}
const labels=element('div',classes.chartAxis+'-x',[element('span',[],[formatDay(dates[0],false)]),element('span',[],[text('today')])]);
labels.setAttribute('aria-hidden','true');
figure.append(element('div',classes.chart+'-plot',[axis,bars,element('span'),labels]),tooltip);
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
list.append(element('li',[],[element('span',[],[item.label]),element('span',[],[bar]),element('span',classes.number,[format(item.value)])]));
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
content.push(columnChart(text('trafficChart'),range,new Map(days.map(([date,day])=>[date,Number(day.pageViews)||0]))));
content.push(note(text('trafficChartNote')));
const rows=[...days].reverse().map(([date,day])=>[
date===range.until?text('today'):formatDay(date),
formatNumber(Number(day.pageViews)||0),
formatNumber(Number(day.requests)||0),
formatBytes(Number(day.bytes)||0),
formatShare(Number(day.cachedRequests)||0,Number(day.requests)||0),
]);
content.push(detailsTable(text('showTable'),table(text('trafficChart'),[text('dayColumn'),text('pageViews'),text('requests'),text('bytes'),text('cached')],rows,
[text('total'),formatNumber(sumOf(days,'pageViews')),formatNumber(sumOf(days,'requests')),formatBytes(sumOf(days,'bytes')),formatShare(sumOf(days,'cachedRequests'),sumOf(days,'requests'))],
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
const VIEW_BUILDERS={
[VIEWS.TRAFFIC]:{build:trafficContent,sources:['traffic','referrers']},
[VIEWS.REFERRERS]:{build:referrersContent,sources:['referrers','github']},
[VIEWS.GITHUB]:{build:githubContent,sources:['github']},
[VIEWS.SOURCES]:{build:sourcesContent,sources:['traffic','referrers','github','cloudflare']},
[VIEWS.SUMMARY]:{build:summaryContent,sources:['traffic','referrers']},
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
if(sourceId&&!sourceIdsOf(view).includes(sourceId)&&view.name!==VIEWS.SOURCES){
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
