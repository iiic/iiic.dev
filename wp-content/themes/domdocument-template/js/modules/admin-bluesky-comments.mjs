const ROOT_ATTRIBUTE='data-ddt-bluesky-comments';
const LAZY_EVENT='ddt-dashboard-widget-loaded';
const DOCUMENT_COLLECTION='site.standard.document';
const POSTS_PER_REQUEST=25;
const MAX_RECORD_PAGES=50;
const THREAD_DEPTH=100;
const NO_ACCOUNT_CODES=new Set(['RepoNotFound','RepoDeactivated','RepoTakendown','RepoSuspended']);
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
class Network
{
constructor(urls)
{
this.services=urls.map((url)=>({url,error:null}));
}
get silent()
{
return this.services.filter(({error})=>error!==null).map(({url})=>new URL(url).host);
}
isDoubtful(copies)
{
const[{url,error}]=this.services;
return error===null&&!copies.has(url);
}
async query(method,params)
{
const answers=await Promise.all(this.services.filter(({error})=>error===null).map(async(service)=>{
try{
return[service.url,await query(service.url,method,params)];
}catch(error){
if(error.code!=='NotFound'){
service.error=error;
}
return null;
}
}));
if(this.silent.length===this.services.length){
throw this.services[0].error;
}
return new Map(answers.filter((answer)=>answer!==null));
}
}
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
const hasRecord=async function(pds,uri)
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
const isDeleted=async function(uri)
{
try{
const{pds}=await identityOf(uri.slice('at://'.length).split('/')[0]);
return!await hasRecord(pds,uri);
}catch(error){
return NO_ACCOUNT_CODES.has(error.code);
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
const fetchPosts=async function(network,uris)
{
const posts=new Map();
for(const part of chunks(uris,POSTS_PER_REQUEST)){
for(const[url,answer]of await network.query('app.bsky.feed.getPosts',{uris:part})){
for(const post of listOf(answer.posts)){
posts.set(post.uri,(posts.get(post.uri)??new Map()).set(url,post));
}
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
const fetchThread=async function(network,root)
{
const replies=new Map();
const copies=new Map();
const hidden=new Set();
for(const[url,data]of await network.query('app.bsky.feed.getPostThread',{uri:root,depth:THREAD_DEPTH,parentHeight:0})){
const hiddenByOwner=new Set(listOf(data.threadgate?.record?.hiddenReplies));
const queue=listOf(data.thread?.replies).map((node)=>[node,root]);
for(let index=0;index<queue.length;index++){
const[node,parent]=queue[index];
const post=node?.post;
if(typeof post?.uri!=='string'){
continue;
}
copies.set(post.uri,(copies.get(post.uri)??new Map()).set(url,post));
if(hiddenByOwner.has(post.uri)||!isVisible(post)){
hidden.add(post.uri);
}else if(!replies.has(post.uri)){
replies.set(post.uri,replyOf(post,root,parent));
}
queue.push(...listOf(node.replies).map((child)=>[child,post.uri]));
}
}
return{replies:[...replies.values()].filter(({uri})=>!hidden.has(uri)),hidden,copies};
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
const published=await hasRecord(pds,state.publication);
const references=published?await fetchReferences(pds,state.did,state.publication):new Map();
const articles=listOf(state.articles)
.map((article)=>({key:article.key,known:listOf(article.known),cid:'',uri:article.uri,...references.get(article.key)}))
.filter((article)=>article.uri!=='');
const network=new Network(settings.apiUrls);
const roots=await fetchPosts(network,articles.map((article)=>article.uri));
for(const[uri,copies]of[...roots]){
if(network.isDoubtful(copies)&&await isDeleted(uri)){
roots.delete(uri);
}
}
const found=[];
const unknown=[];
const withdrawn=[];
const withReplies=articles.filter(({uri,known})=>known.length>0||[...(roots.get(uri)?.values()??[])].some((post)=>Number(post.replyCount)>0));
for(const[index,{uri,known}]of withReplies.entries()){
setStatus(text('progress',formatNumber(index+1),formatNumber(withReplies.length)));
const{replies:current,hidden,copies}=await fetchThread(network,uri);
const present=new Set(current.map((reply)=>reply.uri));
withdrawn.push(...known.filter((reply)=>hidden.has(reply)));
const unseen=known.filter((reply)=>!present.has(reply)&&!hidden.has(reply));
const extra=[...present].filter((reply)=>network.isDoubtful(copies.get(reply)));
const alive=await fetchPosts(network,[...extra,...unseen]);
const deleted=new Set();
for(const reply of alive.keys()){
if(network.isDoubtful(alive.get(reply))&&await isDeleted(reply)){
deleted.add(reply);
}
}
found.push(...current.filter((reply)=>!deleted.has(reply.uri)));
unknown.push(...unseen.filter((reply)=>!alive.has(reply)));
withdrawn.push(...known.filter((reply)=>deleted.has(reply)),...unseen.filter((reply)=>alive.has(reply)&&!deleted.has(reply)&&![...alive.get(reply).values()].every(isVisible)));
}
const complete=network.silent.length===0;
const knownReplies=new Set(articles.flatMap(({known})=>known));
const posts=articles
.filter(({uri})=>complete||roots.has(uri))
.map(({key,uri,cid})=>({key,uri,cid:roots.get(uri)?.values().next().value.cid??cid,gone:!roots.has(uri)}));
const replies=found.filter(({uri})=>complete||!knownReplies.has(uri));
const removed=[...withdrawn,...(complete?unknown:[])];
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
const message=!published?text('unpublished'):parts!==''?text('done',parts):text('nothing');
return{message:complete?message:`${message} ${text('partial',network.silent.join(', '))}`,changed:parts!==''};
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
