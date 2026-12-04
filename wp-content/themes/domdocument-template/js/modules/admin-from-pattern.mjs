const SELECT_ID='varsMetaFromPattern';
const EDITOR_GROUP_ATTRIBUTE='data-editor-patterns-label';
const UNKNOWN_ATTRIBUTE='data-unknown-pattern';
const POST_FORMAT_ATTRIBUTE='data-post-format';
const FORMAT_FIELD='format';
const STANDARD_FORMAT='standard';
const BLOCK_EDITOR_STORE='core/block-editor';
const EDITOR_STORE='core/editor';
const USER_PATTERN_BLOCK='core/block';
const USER_PATTERN_PREFIX=USER_PATTERN_BLOCK+'/';
const POST_CONTENT_BLOCK='core/post-content';
const POST_ONLY_MODE='post-only';
const CHECK_DELAY=150;
const select=document.getElementById(SELECT_ID);
const wp=window.wp;
if(select instanceof HTMLSelectElement&&wp?.data&&wp?.blocks&&window._wpLoadBlockEditor){
window._wpLoadBlockEditor.then(()=>watch(wp.data,wp.blocks,select));
}
function watch(data,blocksApi,select)
{
const blockEditor=()=>data.select(BLOCK_EDITOR_STORE);
const editor=()=>data.select(EDITOR_STORE);
const signatures=new WeakMap();
const names=new WeakMap();
let manual=false;
let detecting=null;
let knownIds=new Set();
let lastOrder=null;
let lastPatterns=null;
let detected=null;
let formatChange=null;
let timer=0;
select.addEventListener('change',()=>{
manual=true;
});
data.subscribe(()=>{
if(!timer){
timer=window.setTimeout(check,CHECK_DELAY);
}
});
function check()
{
timer=0;
if(!editor().__unstableIsEditorReady()){
return;
}
syncEditorPatterns();
if(detecting===null){
detecting=select.value===''&&editor().isEditedPostEmpty();
lastOrder=rootOrder();
knownIds=new Set(lastOrder);
return;
}
if(detecting&&!manual){
detect();
}
}
function patterns()
{
return blockEditor().__experimentalGetAllowedPatterns()??[];
}
function rootOrder()
{
const rootClientId=editor().getRenderingMode?.()===POST_ONLY_MODE||!editor().getRenderingMode
?''
:blockEditor().getBlocksByName(POST_CONTENT_BLOCK)?.[0]??'';
return blockEditor().getBlockOrder(rootClientId);
}
function detect()
{
const order=rootOrder();
if(order===lastOrder){
return;
}
lastOrder=order;
if(detected){
if(detected.clientIds.some((clientId)=>order.includes(clientId))){
remember(order);
return;
}
detected.clientIds.forEach((clientId)=>knownIds.delete(clientId));
detected=null;
select.value='';
restoreFormat();
}
for(const run of newRuns(order)){
detected=findPattern(run);
if(detected){
choose(detected.name);
applyFormat(detected.name);
break;
}
}
remember(order);
}
function applyFormat(name)
{
const format=[...select.options].find((option)=>option.value===name)?.getAttribute(POST_FORMAT_ATTRIBUTE);
const current=editor().getEditedPostAttribute(FORMAT_FIELD);
if(!format||current===undefined||(current||STANDARD_FORMAT)!==STANDARD_FORMAT){
return;
}
formatChange={from:current,to:format};
data.dispatch(EDITOR_STORE).editPost({[FORMAT_FIELD]:format},{undoIgnore:true});
}
function restoreFormat()
{
if(formatChange&&editor().getEditedPostAttribute(FORMAT_FIELD)===formatChange.to){
data.dispatch(EDITOR_STORE).editPost({[FORMAT_FIELD]:formatChange.from},{undoIgnore:true});
}
formatChange=null;
}
function remember(order)
{
order.forEach((clientId)=>knownIds.add(clientId));
}
function newRuns(order)
{
const runs=[];
let run=[];
for(const clientId of order){
if(knownIds.has(clientId)){
if(run.length){
runs.push(run);
run=[];
}
}else{
run.push(clientId);
}
}
if(run.length){
runs.push(run);
}
return runs;
}
function findPattern(clientIds)
{
const blocks=clientIds.map((clientId)=>blockEditor().getBlock(clientId));
for(const[index,block]of blocks.entries()){
if(block?.name===USER_PATTERN_BLOCK&&block.attributes?.ref){
return{name:USER_PATTERN_PREFIX+block.attributes.ref,clientIds:[clientIds[index]]};
}
if(block?.attributes?.metadata?.patternName){
return{name:block.attributes.metadata.patternName,clientIds:[clientIds[index]]};
}
}
const runNames=blocks.map((block)=>block?.name);
const candidates=[];
for(const pattern of patterns()){
const names=namesOf(pattern);
for(let start=0;names.length&&start+names.length<=runNames.length;start++){
if(names.every((name,offset)=>name===runNames[start+offset])){
candidates.push({pattern,start,length:names.length});
}
}
}
candidates.sort((a,b)=>b.length-a.length);
let serialized=null;
for(const{pattern,start,length}of candidates){
serialized??=blocks.map((block)=>block?blocksApi.serialize(block):'');
const signature=signatureOf(pattern);
if(signature.length===length&&signature.every((part,offset)=>part===serialized[start+offset])){
return{name:pattern.name,clientIds:clientIds.slice(start,start+length)};
}
}
return null;
}
function namesOf(pattern)
{
if(!names.has(pattern)){
let list;
try{
list=window.wp.blockSerializationDefaultParser
?window.wp.blockSerializationDefaultParser.parse(pattern.content??'')
.filter((block)=>block.blockName!==null||block.innerHTML.trim()!=='')
.map((block)=>block.blockName??blocksApi.getFreeformContentHandlerName())
:(pattern.blocks??[]).map((block)=>block.name);
}catch{
list=[];
}
names.set(pattern,list);
}
return names.get(pattern);
}
function signatureOf(pattern)
{
if(!signatures.has(pattern)){
let signature=[];
try{
signature=(pattern.blocks??[]).map((block)=>blocksApi.serialize(block));
}catch{
signature=[];
}
signatures.set(pattern,signature);
}
return signatures.get(pattern);
}
function choose(name)
{
const hasOption=()=>[...select.options].some((option)=>option.value===name);
if(!hasOption()){
syncEditorPatterns(true);
}
if(!hasOption()){
const option=document.createElement('option');
option.value=name;
option.textContent=name;
editorGroup().append(option);
}
select.value=name;
}
function editorGroup()
{
const label=select.getAttribute(EDITOR_GROUP_ATTRIBUTE)??'';
let group=[...select.querySelectorAll('optgroup')].find((optgroup)=>optgroup.label===label);
if(!group){
group=document.createElement('optgroup');
group.label=label;
select.append(group);
}
return group;
}
function syncEditorPatterns(force=false)
{
const editorPatterns=patterns();
if(!editorPatterns.length||(editorPatterns===lastPatterns&&!force)){
return;
}
lastPatterns=editorPatterns;
const values=new Set([...select.options].map((option)=>option.value));
for(const pattern of editorPatterns){
const title=pattern.title||pattern.name;
if(values.has(pattern.name)){
const unknown=[...select.options].find((option)=>option.value===pattern.name&&option.hasAttribute(UNKNOWN_ATTRIBUTE));
if(unknown){
unknown.textContent=title;
unknown.removeAttribute(UNKNOWN_ATTRIBUTE);
}
continue;
}
const option=document.createElement('option');
option.value=pattern.name;
option.textContent=title;
editorGroup().append(option);
values.add(pattern.name);
}
}
}
