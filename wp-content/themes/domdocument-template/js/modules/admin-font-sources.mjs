const SETTINGS_ID='ddt-puvod-pisem-nastaveni';
const SOURCE_ATTRIBUTE='data-ddt-font-source';
const SOURCE_SEPARATOR=' + ';
const CORE_STORE='core';
const FONT_FAMILY_POST_TYPE='wp_font_family';
const FONT_FAMILY_QUERY={_embed:true,per_page:-1};
const LIST_TITLE='h2.font-library__fonts-title';
const LIST='ul.font-library__fonts-list';
const LIST_ITEM='li.font-library__fonts-list-item';
const CARD_COUNT='.font-library__font-card__count';
const DEMO_IMAGE='.font-library__font-demo img';
const DEMO='.font-library__font-demo';
const settings=readSettings();
const data=window.wp?.data;
if(settings&&data){
watch();
}
function readSettings()
{
try{
const parsed=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return parsed?.sources&&typeof parsed.uploaded==='string'?parsed:null;
}catch{
return null;
}
}
function watch()
{
let frame=0;
let lastRecords=null;
const schedule=()=>{
if(!frame){
frame=window.requestAnimationFrame(sync);
}
};
data.subscribe(()=>{
const records=getRecords();
if(records!==lastRecords){
lastRecords=records;
schedule();
}
});
new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});
schedule();
function sync()
{
frame=0;
const records=getRecords();
if(!Array.isArray(records)||records.length===0){
return;
}
const sourcesByName=new Map();
for(const record of records){
const name=record.font_family_settings?.name??'';
sourcesByName.set(name,new Set([...(sourcesByName.get(name)??[]),...sourcesOf(record)]));
}
const titles=document.querySelectorAll(LIST_TITLE);
const list=titles[titles.length-1]?.parentElement?.querySelector(LIST);
for(const item of list?.querySelectorAll(LIST_ITEM)??[]){
const count=item.querySelector(CARD_COUNT);
const name=item.querySelector(DEMO_IMAGE)?.alt??item.querySelector(DEMO)?.textContent??'';
const label=sourcesByName.has(name)?orderedLabel(sourcesByName.get(name)):null;
if(count&&label&&count.getAttribute(SOURCE_ATTRIBUTE)!==label){
count.setAttribute(SOURCE_ATTRIBUTE,label);
}
}
}
}
function getRecords()
{
return data.select(CORE_STORE).getEntityRecords('postType',FONT_FAMILY_POST_TYPE,FONT_FAMILY_QUERY);
}
function sourcesOf(record)
{
const faces=record._embedded?.font_faces??[];
const previews=faces.length?faces.map((face)=>face.font_face_settings?.preview):[record.font_family_settings?.preview];
return previews.map((preview)=>{
const prefix=Object.keys(settings.sources).find((start)=>typeof preview==='string'&&preview.startsWith(start));
return prefix?settings.sources[prefix]:settings.uploaded;
});
}
function orderedLabel(sources)
{
return[...Object.values(settings.sources),settings.uploaded].filter((source)=>sources.has(source)).join(SOURCE_SEPARATOR);
}
