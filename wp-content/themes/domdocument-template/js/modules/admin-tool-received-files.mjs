const SETTINGS_ELEMENT_ID='ddt-prijate-soubory-nastaveni';
const ROOT_ID='ddt-prijate-soubory';
const HEADING_ID='ddt-prijate-soubory-seznam';
const PART_ATTRIBUTE='data-received-files';
const PARTS=Object.freeze({RELOAD:'reload',STATUS:'status',NOTICE:'notice',LIST:'list'});
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const TOKEN_MARGIN=30;
class ToolError extends Error{
constructor(message,code='')
{
super(message);
this.code=code;
}
}
let settings={};
let root=null;
let tokenCache=null;
let busy=false;
let currentOffset=0;
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const script=[...document.querySelectorAll('script[type="module"][integrity]')].find((candidate)=>candidate.src===url);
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
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const codeText=function(code,message)
{
const template=settings.texts?.codes?.[code];
return template?String(template).replace('%s',()=>message):(message||code);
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
const stringOf=(value)=>typeof value==='string'?value:'';
const formatNumber=function(value,options={})
{
try{
return new Intl.NumberFormat(settings.locale,options).format(value);
}catch{
return String(value);
}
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
const formatTime=function(date,options={dateStyle:'medium',timeStyle:'short'})
{
if(Number.isNaN(date.getTime())){
return'';
}
try{
return new Intl.DateTimeFormat(settings.locale,options).format(date);
}catch{
return date.toLocaleString();
}
};
const timeElement=function(value)
{
const label=formatTime(new Date(value));
if(label===''){
return value;
}
const time=element('time',[],[label]);
time.dateTime=value;
return time;
};
const part=(name)=>root.querySelector(`[${PART_ATTRIBUTE}="${name}"]`);
const setStatus=(message)=>part(PARTS.STATUS).replaceChildren(message);
const setNotice=function(message,state='noticeError')
{
part(PARTS.NOTICE).replaceChildren(...(message===''?[]:[element('div',[settings.classes.notice,settings.classes[state],settings.classes.inline],[element('p',[],[message])])]));
};
const linkOf=function(value)
{
try{
return value&&new URL(value.url).protocol==='https:'?{url:value.url,createdAt:stringOf(value.createdAt)}:null;
}catch{
return null;
}
};
const getToken=async function()
{
if(tokenCache&&tokenCache.expires-TOKEN_MARGIN>Date.now()/1000){
return tokenCache.token;
}
let response;
let data=null;
try{
response=await fetch(settings.ajaxUrl,{
method:'POST',
credentials:'same-origin',
body:new URLSearchParams({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce}),
signal:AbortSignal.timeout(settings.timeout*1000),
});
data=await response.json().catch(()=>null);
}catch(error){
throw new ToolError(text('tokenRequest',error?.name==='TimeoutError'?text('timeout',settings.timeout):String(error?.message??error)));
}
if(!data?.success||typeof data.data?.token!=='string'){
throw new ToolError(text('tokenRequest',data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
}
tokenCache={token:data.data.token,expires:Number(data.data.expires)||0};
return tokenCache.token;
};
const networkErrorText=async function()
{
const options={cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'};
try{
const response=await fetch(settings.endpoint,{...options,signal:AbortSignal.timeout(settings.timeout*1000)});
return text(response.status===404?'notFound':'network',settings.endpoint);
}catch{
}
try{
await fetch(settings.endpoint,{...options,mode:'no-cors',signal:AbortSignal.timeout(settings.timeout*1000)});
return text('redirected',settings.endpoint);
}catch{
return text('network',settings.endpoint);
}
};
const callApi=async function(offset,body=null)
{
const token=await getToken();
let response;
try{
response=await fetch(settings.endpoint+(body?'':'?offset='+offset),{
method:body?'POST':'GET',
headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
body:body?JSON.stringify(body):undefined,
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout*1000),
});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',settings.timeout):await networkErrorText());
}
const data=await response.json().catch(()=>null);
if(!response.ok){
if(typeof data?.error==='string'){
tokenCache=null;
throw new ToolError(codeText(data.error,stringOf(data.message).slice(0,500)),data.error);
}
throw new ToolError(response.status===404?text('notFound',settings.endpoint):text('http',response.status));
}
if(!data||typeof data!=='object'||data.version!==settings.responseVersion){
throw new ToolError(text('invalid'));
}
return data;
};
let dialogicPromise=null;
const getDialogic=function()
{
dialogicPromise??=Promise.all(DIALOGIC_MODULES.map(importVerified)).then((modules)=>modules[1].Dialogic);
dialogicPromise.catch(()=>
{
dialogicPromise=null;
});
return dialogicPromise;
};
const confirmDialog=async function(title,message,confirmLabel)
{
let Dialogic;
try{
Dialogic=await getDialogic();
}catch(error){
console.error(error);
throw new ToolError(text('dialogsUnavailable'));
}
return new Promise((resolve)=>
{
const form=element('form');
const confirmButton=element('button',[settings.classes.button,settings.classes.buttonPrimary],[confirmLabel]);
confirmButton.type='submit';
confirmButton.value=CONFIRM_VALUE;
const cancelButton=element('button',[settings.classes.button],[text('cancel')]);
cancelButton.type='submit';
cancelButton.value='';
form.append(element('p',[],[message]),element('p',[settings.classes.dialogButtons],[confirmButton,cancelButton]));
const{scrollX,scrollY}=window;
const dialog=new Dialogic(title,{requireInteraction:true,silent:true,vibrate:0},settings.dialogicSettingsId);
if(window.scrollX!==scrollX||window.scrollY!==scrollY){
window.scrollTo(scrollX,scrollY);
}
(document.getElementById(dialog.getAttribute('aria-describedby')??'')??dialog).append(form);
let answered=false;
const answer=(confirmed)=>
{
if(answered){
return;
}
answered=true;
resolve(confirmed);
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
};
form.addEventListener('submit',(event)=>
{
event.preventDefault();
answer(event.submitter instanceof HTMLButtonElement&&event.submitter.value===CONFIRM_VALUE);
});
dialog.addEventListener('close',()=>answer(false));
cancelButton.focus({preventScroll:true});
});
};
const setBusy=function(value)
{
busy=value;
for(const node of root.querySelectorAll('button')){
node.disabled=value||node.dataset.disabled==='true';
}
};
const run=async function(action,errorKey)
{
if(busy){
return;
}
const focused=document.activeElement;
setBusy(true);
try{
await action();
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
setStatus('');
setNotice(text(errorKey,error instanceof ToolError?error.message:text('unexpectedError')));
}finally{
setBusy(false);
if(focused instanceof HTMLElement&&focused.isConnected&&document.activeElement===document.body){
focused.focus({preventScroll:true});
}
}
};
const copyLink=async function(file)
{
try{
await navigator.clipboard.writeText(file.link.url);
setStatus(text('copied',file.name));
}catch(error){
console.warn(error);
setStatus(text('copyFailed'));
}
};
const changeLink=async function(action,file,row)
{
const replacing=action===settings.actions.create&&file.link!==null;
const revoking=action===settings.actions.revoke;
if((replacing||revoking)&&!await confirmDialog(
text(revoking?'revokeTitle':'replaceTitle'),
text(revoking?'revokeMessage':'replaceMessage',file.name),
text(revoking?'revokeConfirm':'replaceConfirm')
)){
return;
}
setNotice('');
setStatus(text('working'));
const data=await callApi(0,{action,key:file.key});
file.link=linkOf(data.link);
const updated=fileRow(file);
row.replaceWith(updated);
updated.querySelector('button')?.focus({preventScroll:true});
setStatus(text(revoking?'revoked':(replacing?'replaced':'created'),file.name));
};
const readableUrl=(url)=>url.replace(/(?:%[89A-F][0-9A-F])+/gi,(bytes)=>
{
try{
return Array.from(decodeURIComponent(bytes),(character)=>/[\p{L}\p{M}\p{N}]/u.test(character)?character:encodeURIComponent(character)).join('');
}catch{
return bytes;
}
});
const actionButton=function(key,file,classNames,action)
{
const button=element('button',classNames,[text(key)]);
button.type='button';
button.setAttribute('aria-label',text(key+'Label',file.name));
button.addEventListener('click',()=>run(action,'actionFailed'));
return button;
};
const fileRow=function(file,withLinks=true)
{
const{classes}=settings;
const row=element('tr');
const header=element('th',[],[
element('span',[classes.fileName],[file.name]),
element('p',[classes.description],[`${formatBytes(file.size)} · ${file.contentType||text('unknownType')}`]),
]);
header.scope='row';
const linkCell=element('td');
const buttons=element('td');
if(file.link){
const anchor=element('a',[],[readableUrl(file.link.url),element('span',[classes.screenReaderText],[' '+text('opensNewTab')])]);
anchor.href=file.link.url;
anchor.target='_blank';
anchor.rel='noopener noreferrer';
linkCell.append(anchor,element('p',[classes.description],[text('linkCreated',formatTime(new Date(file.link.createdAt)))]));
buttons.append(
actionButton('copy',file,[classes.button,classes.buttonSmall],()=>copyLink(file)),
' ',actionButton('replace',file,[classes.button,classes.buttonSmall],()=>changeLink(settings.actions.create,file,row)),
' ',actionButton('revoke',file,[classes.buttonLink,classes.buttonDelete],()=>changeLink(settings.actions.revoke,file,row))
);
}else{
linkCell.append(text('noLink'));
buttons.append(actionButton('create',file,[classes.button,classes.buttonSmall],()=>changeLink(settings.actions.create,file,row)));
}
row.append(
header,
element('td',[],[timeElement(file.uploadedAt),element('p',[classes.description],[file.userName?text('sender',file.userName):text('anonymous')])]),
...(withLinks?[linkCell,buttons]:[])
);
return row;
};
const pager=function(offset,count,total,pageSize)
{
const turn=async function(target)
{
await load(target);
document.getElementById(HEADING_ID)?.focus();
};
const button=(key,target,enabled)=>
{
const node=element('button',[settings.classes.button],[text(key)]);
node.type='button';
node.dataset.disabled=String(!enabled);
node.addEventListener('click',()=>run(()=>turn(target),'loadFailed'));
return node;
};
return element('div',[settings.classes.actions],[
button('previous',Math.max(0,offset-pageSize),offset>0),
element('span',[],[text('range',formatNumber(offset+1),formatNumber(offset+count),formatNumber(total))]),
button('next',offset+pageSize,offset+count<total),
]);
};
const showFindings=function(data)
{
const deployed=data.links?.active===true;
const messages=[];
let state='noticeWarning';
if(settings.enabled!==deployed){
messages.push(text(settings.enabled?'notDeployed':'stillDeployed'));
}else if(!deployed){
messages.push(text('linksOff'));
state='noticeInfo';
}
if(typeof data.since==='string'){
messages.push(text('since',formatTime(new Date(data.since+'T00:00:00Z'),{dateStyle:'long',timeZone:'UTC'})));
}
setNotice(messages.join(' '),state);
};
const load=async function(offset)
{
setStatus(text('loading'));
const data=await callApi(offset);
if(!Array.isArray(data.files)||!Number.isInteger(data.total)||!Number.isInteger(data.pageSize)){
throw new ToolError(text('invalid'));
}
if(!data.files.length&&offset>0&&data.total>0){
await load(0);
return;
}
const files=data.files.filter((file)=>stringOf(file?.key)!=='').map((file)=>({
key:file.key,
name:stringOf(file.name),
size:Number(file.size)||0,
contentType:stringOf(file.contentType),
uploadedAt:stringOf(file.uploadedAt),
userName:stringOf(file.userName),
link:linkOf(file.link),
}));
showFindings(data);
if(!files.length){
part(PARTS.LIST).replaceChildren(element('p',[],[text('empty')]));
}else{
const withLinks=data.links?.active===true;
const headRow=element('tr',[],['fileColumn','receivedColumn',...(withLinks?['linkColumn','actionsColumn']:[])].map((key)=>
{
const cell=element('th',[],[text(key)]);
cell.scope='col';
return cell;
}));
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.table],[
element('caption',[settings.classes.screenReaderText],[text('caption')]),
element('thead',[],[headRow]),
element('tbody',[],files.map((file)=>fileRow(file,withLinks))),
]);
part(PARTS.LIST).replaceChildren(table,...(files.length<data.total?[pager(offset,files.length,data.total,data.pageSize)]:[]));
}
currentOffset=offset;
setStatus(text('loaded',formatTime(new Date())));
};
const init=function()
{
root=document.getElementById(ROOT_ID);
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(!root||!settingsElement){
return;
}
try{
settings=JSON.parse(settingsElement.textContent);
}catch(error){
console.error(error);
return;
}
part(PARTS.RELOAD).addEventListener('click',()=>run(()=>load(currentOffset),'loadFailed'));
run(()=>load(0),'loadFailed');
};
init();
