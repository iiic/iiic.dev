const ROOT_ATTRIBUTE='data-ddt-bluesky-comments';
const LAZY_EVENT='ddt-dashboard-widget-loaded';
const DOCUMENT_COLLECTION='site.standard.document';
const POSTS_PER_REQUEST=25;
const MAX_RECORD_PAGES=50;
const THREAD_DEPTH=100;
const SENSITIVE_LABELS=new Set(['!warn','porn','sexual','nudity','sexual-figurative','graphic-media','gore']);
const HIDDEN_LABELS=new Set(['!hide','!takedown','!suspend','!no-unauthenticated']);
const started=new WeakSet();
const boxes=[];
let running=null;
class SyncError extends Error
{
constructor(message,code='')
{
super(message);
this.code=code;
}
}
const format=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?[sd]/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const settingsOf=()=>boxes[0]?.settings??{};
const text=(key,...values)=>format(settingsOf().texts?.[key]??key,...values);
const formatNumber=function(value)
{
try{
return new Intl.NumberFormat(document.documentElement.lang||undefined).format(value);
}catch{
return String(value);
}
};
const eachPart=function(part,callback)
{
for(const{root}of boxes){
const element=root.querySelector(`[${ROOT_ATTRIBUTE}-${part}]`);
if(element){
callback(element);
}
}
};
const setStatus=(message)=>eachPart('status',(element)=>{
element.textContent=message;
});
const chunks=(list,size)=>Array.from({length:Math.ceil(list.length/size)},(unused,index)=>list.slice(index*size,(index+1)*size));
const listOf=(value)=>Array.isArray(value)?value:[];
const ajax=async function(fields)
{
const settings=settingsOf();
const server=location.host;
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new SyncError(error?.name==='TimeoutError'?text('timeout',server):text('network',server));
}
const data=await response.json().catch(()=>null);
if(!data?.success){
throw new SyncError(data?.data?.message??(response.ok?text('invalidJson',server):text('httpStatus',server,response.status)));
}
return data.data;
};
const getJson=async function(url)
{
const server=new URL(url).host;
let response;
try{
response=await fetch(url,{headers:{Accept:'application/json'},credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(settingsOf().timeout)});
}catch(error){
throw new SyncError(error?.name==='TimeoutError'?text('timeout',server):text('network',server));
}
const data=await response.json().catch(()=>null);
if(!response.ok){
throw new SyncError(text('httpStatus',server,response.status)+(data?.message?` (${data.message})`:''),String(data?.error??''));
}
if(!data||typeof data!=='object'){
throw new SyncError(text('invalidJson',server));
}
return data;
};
const query=function(base,method,params)
{
const url=new URL(method,base);
for(const[key,value]of Object.entries(params)){
for(const item of listOf(value).length?value:[value]){
url.searchParams.append(key,String(item));
}
}
return getJson(url);
};
const identityOf=async function(did)
{
const web='did:web:';
const data=await getJson(did.startsWith(web)?`https://${did.slice(web.length)}/.well-known/did.json`:settingsOf().plcUrl+did);
const service=listOf(data.service).find((item)=>item?.type==='AtprotoPersonalDataServer')?.serviceEndpoint;
if(typeof service!=='string'||!service.startsWith('https://')){
throw new SyncError(text('noServer'));
}
const alias=listOf(data.alsoKnownAs).find((item)=>String(item).startsWith('at://'))??'';
return{pds:new URL('/xrpc/',service).href,handle:String(alias).slice('at://'.length)};
};
const isPublished=async function(pds,uri)
{
const[repo,collection,rkey]=uri.slice('at://'.length).split('/');
try{
await query(pds,'com.atproto.repo.getRecord',{repo,collection,rkey});
return true;
}catch(error){
if(error.code==='RecordNotFound'){
return false;
}
throw error;
}
};
const fetchReferences=async function(pds,did,publication)
{
const references=new Map();
let cursor='';
for(let page=0;page<MAX_RECORD_PAGES;page++){
const data=await query(pds,'com.atproto.repo.listRecords',{repo:did,collection:DOCUMENT_COLLECTION,limit:100,...(cursor?{cursor}:{})});
for(const record of listOf(data.records)){
const reference=record?.value?.bskyPostRef;
if(record?.value?.site===publication&&typeof reference?.uri==='string'){
references.set(String(record.uri).split('/').pop(),{uri:reference.uri,cid:String(reference.cid??'')});
}
}
cursor=typeof data.cursor==='string'?data.cursor:'';
if(cursor===''){
break;
}
}
return references;
};
const fetchPosts=async function(uris)
{
const posts=new Map();
for(const part of chunks(uris,POSTS_PER_REQUEST)){
for(const post of listOf((await query(settingsOf().apiUrl,'app.bsky.feed.getPosts',{uris:part})).posts)){
posts.set(post.uri,post);
}
}
return posts;
};
const labelsOf=(subject)=>listOf(subject?.labels).filter((label)=>label?.neg!==true).map((label)=>String(label?.val??''));
const isVisible=(post)=>![...labelsOf(post),...labelsOf(post.author)].some((label)=>HIDDEN_LABELS.has(label));
const facetsOf=(record)=>listOf(record?.facets).flatMap((facet)=>{
for(const feature of listOf(facet?.features)){
const type=String(feature?.$type??'').split('#').pop();
const value={link:feature?.uri,mention:feature?.did,tag:feature?.tag}[type];
if(typeof value==='string'){
return[{start:facet.index?.byteStart,end:facet.index?.byteEnd,type,value}];
}
}
return[];
});
const attachmentsOf=function(embed)
{
const type=String(embed?.$type??'');
if(type.startsWith('app.bsky.embed.recordWithMedia')){
return[...attachmentsOf(embed.media),...attachmentsOf({$type:'app.bsky.embed.record#view',record:embed.record?.record})];
}
if(type.startsWith('app.bsky.embed.external')){
return[{type:'link',text:String(embed.external?.title??''),url:String(embed.external?.uri??'')}];
}
if(type.startsWith('app.bsky.embed.video')){
return[{type:'video',text:String(embed.alt??''),url:''}];
}
if(type.startsWith('app.bsky.embed.record')){
return[{type:'quote',text:'',url:String(embed.record?.uri??'')}];
}
return listOf(embed?.images??embed?.items).map((image)=>({type:'image',text:String(image?.alt??''),url:''}));
};
const replyOf=(post,root,parent)=>({
uri:post.uri,
cid:post.cid,
root,
parent,
handle:String(post.author?.handle??''),
name:String(post.author?.displayName??''),
avatar:String(post.author?.avatar??''),
text:String(post.record?.text??''),
facets:facetsOf(post.record),
attachments:attachmentsOf(post.embed),
sensitive:labelsOf(post).some((label)=>SENSITIVE_LABELS.has(label)),
language:String(listOf(post.record?.langs)[0]??''),
published:String(post.record?.createdAt??''),
});
const fetchThread=async function(root)
{
const replies=[];
const hidden=new Set();
let data;
try{
data=await query(settingsOf().apiUrl,'app.bsky.feed.getPostThread',{uri:root,depth:THREAD_DEPTH,parentHeight:0});
}catch(error){
if(error.code==='NotFound'){
return{replies,hidden};
}
throw error;
}
const hiddenByOwner=new Set(listOf(data.threadgate?.record?.hiddenReplies));
const queue=listOf(data.thread?.replies).map((node)=>[node,root]);
for(let index=0;index<queue.length;index++){
const[node,parent]=queue[index];
const post=node?.post;
if(typeof post?.uri!=='string'){
continue;
}
if(hiddenByOwner.has(post.uri)||!isVisible(post)){
hidden.add(post.uri);
}else{
replies.push(replyOf(post,root,parent));
}
queue.push(...listOf(node.replies).map((child)=>[child,post.uri]));
}
return{replies,hidden};
};
const summaryText=function(summary)
{
const settings=settingsOf();
return listOf(settings.summaryKeys)
.filter((key)=>key!=='skipped'&&Number(summary?.[key])>0)
.map((key)=>format(settings.texts?.summary?.[key]??key,formatNumber(Number(summary[key]))))
.join(', ');
};
const load=async function()
{
const settings=settingsOf();
const state=await ajax({action:settings.stateAction,[settings.nonceName]:settings.stateNonce});
const{pds,handle}=await identityOf(state.did);
const published=await isPublished(pds,state.publication);
const references=published?await fetchReferences(pds,state.did,state.publication):new Map();
const articles=listOf(state.articles)
.map((article)=>({key:article.key,known:listOf(article.known),cid:'',uri:article.uri,...references.get(article.key)}))
.filter((article)=>article.uri!=='');
const roots=await fetchPosts(articles.map((article)=>article.uri));
const posts=articles.map(({key,uri,cid})=>({key,uri,cid:roots.get(uri)?.cid??cid,gone:!roots.has(uri)}));
const replies=[];
const removed=[];
const withReplies=articles.filter(({uri,known})=>known.length>0||Number(roots.get(uri)?.replyCount)>0);
for(const[index,{uri,known}]of withReplies.entries()){
setStatus(text('progress',formatNumber(index+1),formatNumber(withReplies.length)));
const thread=await fetchThread(uri);
replies.push(...thread.replies);
const present=new Set(thread.replies.map((reply)=>reply.uri));
const missing=known.filter((reply)=>!present.has(reply));
const alive=await fetchPosts(missing.filter((reply)=>!thread.hidden.has(reply)));
removed.push(...missing.filter((reply)=>!alive.has(reply)||!isVisible(alive.get(reply))));
}
setStatus(text('saving'));
const pages=chunks(replies,settings.pageSize);
if(pages.length===0){
pages.push([]);
}
let summary={};
for(const[index,part]of pages.entries()){
const first=index===0;
const last=index===pages.length-1;
const page={did:state.did,first,last,handle,published,posts:first?posts:[],removed:last?removed:[],replies:part};
const result=await ajax({action:settings.importAction,[settings.nonceName]:settings.importNonce,[settings.fieldPage]:JSON.stringify(page)});
summary=result?.summary??{};
}
const parts=summaryText(summary);
return{message:!published?text('unpublished'):parts!==''?text('done',parts):text('nothing'),changed:parts!==''};
};
const sync=function()
{
running??=(async()=>{
eachPart('load',(button)=>{
button.disabled=true;
});
setStatus(text('loading'));
try{
const{message,changed}=await load();
setStatus(message);
if(changed){
eachPart('reload',(link)=>{
link.hidden=false;
});
}
}catch(error){
setStatus(text('failed',String(error?.message??error)));
}finally{
eachPart('load',(button)=>{
button.disabled=false;
});
running=null;
}
})();
return running;
};
const start=function()
{
let auto=false;
for(const root of document.querySelectorAll(`[${ROOT_ATTRIBUTE}]`)){
if(started.has(root)){
continue;
}
const json=root.querySelector('script[type="application/json"]');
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
boxes.push({root,settings});
root.querySelector(`[${ROOT_ATTRIBUTE}-load]`)?.addEventListener('click',sync);
auto=auto||settings.auto===true;
}
if(auto){
sync();
}
};
start();
document.addEventListener(LAZY_EVENT,start);
