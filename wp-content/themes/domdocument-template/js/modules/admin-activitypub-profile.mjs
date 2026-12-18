const ATTRIBUTE='data-ddt-activitypub-image';
const PARTS=Object.freeze({
PREVIEW:ATTRIBUTE+'-preview',
CHOOSE:ATTRIBUTE+'-choose',
REMOVE:ATTRIBUTE+'-remove',
MESSAGE:ATTRIBUTE+'-message',
TYPES:ATTRIBUTE+'-types',
INVALID:ATTRIBUTE+'-invalid',
TITLE:ATTRIBUTE+'-title',
});
const setPreview=function(wrapper,url)
{
const preview=wrapper.querySelector(`[${PARTS.PREVIEW}]`);
if(!preview){
return;
}
preview.replaceChildren();
if(url){
const image=document.createElement('img');
image.src=url;
image.alt='';
image.height=Number(preview.getAttribute(PARTS.PREVIEW))||64;
image.decoding='async';
preview.append(image);
}
};
const prepare=function(wrapper)
{
const input=wrapper.querySelector('input');
const choose=wrapper.querySelector(`[${PARTS.CHOOSE}]`);
const remove=wrapper.querySelector(`[${PARTS.REMOVE}]`);
const message=wrapper.querySelector(`[${PARTS.MESSAGE}]`);
if(!input||!choose||!remove){
return;
}
if(input.id&&choose.id){
document.querySelector(`label[for="${CSS.escape(input.id)}"]`)?.setAttribute('for',choose.id);
}
const types=(wrapper.getAttribute(PARTS.TYPES)??'').split(' ').filter(Boolean);
let frame=null;
choose.addEventListener('click',function()
{
const media=window.wp?.media;
if(typeof media!=='function'){
return;
}
if(!frame){
frame=media({
title:choose.getAttribute(PARTS.TITLE)??choose.textContent,
library:{type:'image'},
multiple:false,
button:{text:choose.textContent},
});
frame.on('open',function()
{
const id=Number(input.value);
const selection=frame.state().get('selection');
selection.reset(id>0?[media.attachment(id)]:[]);
});
frame.on('select',function()
{
const attachment=frame.state().get('selection').first()?.toJSON();
if(!attachment?.id){
return;
}
if(types.length&&!types.includes(attachment.mime)){
if(message){
message.textContent=' '+(wrapper.getAttribute(PARTS.INVALID)??'');
}
choose.focus();
return;
}
input.value=String(attachment.id);
setPreview(wrapper,attachment.sizes?.medium?.url??attachment.url??'');
remove.hidden=false;
if(message){
message.textContent='';
}
choose.focus();
});
}
frame.open();
});
remove.addEventListener('click',function()
{
input.value='0';
setPreview(wrapper,'');
remove.hidden=true;
if(message){
message.textContent='';
}
choose.focus();
});
};
const FIELDS_ATTRIBUTE='data-ddt-activitypub-fields';
const FIELDS_TOKENS=Object.freeze({
INDEX:'{index}',
NUMBER:'{number}',
});
const FIRST_FIELD_NUMBER=2;
const isBlankRow=function(row)
{
return[...row.querySelectorAll('input')].every((input)=>input.value.trim()==='');
};
const prepareFields=function(wrapper)
{
const template=wrapper.querySelector('template');
if(!template){
return;
}
const addRow=function(index)
{
const fragment=template.content.cloneNode(true);
for(const input of fragment.querySelectorAll('input')){
input.name=input.name.replace(FIELDS_TOKENS.INDEX,String(index));
input.setAttribute('aria-label',(input.getAttribute('aria-label')??'').replace(FIELDS_TOKENS.NUMBER,String(index+FIRST_FIELD_NUMBER)));
}
template.before(fragment);
};
const update=function()
{
const rows=[...wrapper.querySelectorAll(':scope > p')];
while(rows.length>1&&isBlankRow(rows.at(-1))&&isBlankRow(rows.at(-2))&&!rows.at(-1).contains(document.activeElement)){
rows.pop().remove();
}
if(!rows.length||!isBlankRow(rows.at(-1))){
addRow(rows.length);
}
};
wrapper.addEventListener('input',update);
update();
};
const ACCOUNTS_ATTRIBUTE='data-ddt-activitypub-also-known-as';
const HANDLE=/^@?([\w.-]+)@((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}[\p{L}\p{N}-]*(?::\d{1,5})?)$/u;
const TIMEOUT=15000;
const format=function(template,...values)
{
let index=0;
return String(template??'').replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const accountUrl=function(line)
{
const url=URL.canParse(line)?new URL(line):null;
return url?.protocol==='https:'&&(url.pathname!=='/'||url.search!=='')?url:null;
};
const webfinger=async function(host,resource)
{
const response=await fetch(`https://${host}/.well-known/webfinger?resource=${encodeURIComponent(resource)}`,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(TIMEOUT)});
if([400,404,410].includes(response.status)){
return'';
}
if(!response.ok){
throw new Error(`HTTP ${response.status}`);
}
const{links}=await response.json();
const self=(Array.isArray(links)?links:[]).find((link)=>link?.rel==='self'&&/^application\/(?:activity\+json|ld\+json)/.test(link.type??''));
return accountUrl(self?.href??'')?.href??'';
};
const prepareAccounts=function(root)
{
const field=root.querySelector('textarea');
const status=root.querySelector(`[${ACCOUNTS_ATTRIBUTE}-status]`);
const json=root.querySelector('script[type="application/json"]');
if(!field||!status||!json){
return;
}
const{actor,texts}=JSON.parse(json.textContent);
const linesOf=(value)=>[...new Set(value.split('\n').map((line)=>line.trim()).filter(Boolean))];
const known=new Set(linesOf(field.defaultValue));
let running=null;
const resolve=async function(line)
{
const handle=line.match(HANDLE);
const url=handle?null:accountUrl(line);
if(!handle&&!url){
return{line,message:format(texts.invalid,line),ok:false};
}
const host=handle?handle[2]:url.host;
let id='';
try{
id=await webfinger(host,handle?`acct:${handle[1]}@${host}`:url.href);
}catch(error){
if(handle||url.pathname.startsWith('/@')){
return{line,message:format(texts.failed,host,error?.name==='TimeoutError'?`${TIMEOUT/1000} s`:String(error?.message??error)),ok:false};
}
}
if(id===''&&(handle||url.pathname.startsWith('/@'))){
return{line,message:format(texts.notFound,line),ok:false};
}
id||=url.href;
return id===actor?{line,message:format(texts.own,line),ok:false}:{line:id,message:id===line?'':format(texts.found,line,id),ok:true};
};
const lookUp=async function()
{
const lines=linesOf(field.value);
const asked=lines.filter((line)=>!known.has(line));
if(!asked.length){
status.textContent='';
return true;
}
status.textContent=format(texts.looking,asked.join(', '));
const results=new Map(await Promise.all(asked.map(async(line)=>[line,await resolve(line)])));
const done=[...results.values()].every((result)=>result.ok);
field.value=[...new Set(lines.map((line)=>results.get(line)?.line??line))].join('\n');
[...results.values()].filter((result)=>result.ok).forEach((result)=>known.add(result.line));
status.textContent=[...[...results.values()].map((result)=>result.message),done?texts.save:''].filter(Boolean).join(' ');
return done;
};
const check=function()
{
running??=lookUp().finally(()=>{
running=null;
});
return running;
};
field.addEventListener('change',check);
field.form?.addEventListener('submit',(event)=>{
if(event.defaultPrevented||(running===null&&linesOf(field.value).every((line)=>known.has(line)))){
return;
}
event.preventDefault();
const{submitter}=event;
check().then((ready)=>{
if(ready){
field.form.requestSubmit(submitter);
}else{
field.focus();
}
});
});
};
for(const root of document.querySelectorAll(`[${ACCOUNTS_ATTRIBUTE}]`)){
prepareAccounts((root));
}
for(const wrapper of document.querySelectorAll(`[${ATTRIBUTE}]`)){
prepare((wrapper));
}
for(const wrapper of document.querySelectorAll(`[${FIELDS_ATTRIBUTE}]`)){
prepareFields((wrapper));
}
