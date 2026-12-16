const SETTINGS_ELEMENT_ID='ddt-uzivatele-d1-settings';
const ROOT_ID='ddt-uzivatele-d1';
const ATTRIBUTES=Object.freeze({
RELOAD:'data-d1-users-reload',
FILTER:'data-d1-users-filter',
STATUS:'data-d1-users-status',
NOTICE:'data-d1-users-notice',
SUMMARY:'data-d1-users-summary',
LIST:'data-d1-users-list',
ORPHANS:'data-d1-users-orphans',
});
const ROW_STATES=Object.freeze({LINKED:'linked',UNLINKED:'unlinked',ORPHAN:'orphan'});
const ACTIONS=Object.freeze({PAIR:'pair',UNLINK:'unlink',REVOKE:'revoke'});
const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const SHORT_ID_LENGTH=8;
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const element=[...document.querySelectorAll('script[type="module"][integrity]')].find((script)=>script.src===url);
const settle=()=>
{
if(element.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+url));
}else if(element.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(url));
}else{
return false;
}
return true;
};
if(!element){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+url));
}else if(!settle()){
element.addEventListener('load',settle,{once:true});
element.addEventListener('error',settle,{once:true});
}
});
class PageError extends Error{
constructor(message,code='')
{
super(message);
this.code=code;
}
}
let settings={};
const text=function(key,...values)
{
const template=String(settings.texts?.[key]??key);
let index=0;
return template.replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
};
const formatNumber=function(value)
{
try{
return new Intl.NumberFormat(settings.locale).format(value);
}catch{
return String(value);
}
};
const plural=function(key,count)
{
const forms=settings.texts?.[key]??{};
let category='other';
try{
category=new Intl.PluralRules(settings.locale).select(count);
}catch{
category=count===1?'one':'other';
}
return String(forms[category]??forms.other??key).replace('%s',formatNumber(count));
};
const codeText=function(code,message)
{
const template=settings.texts?.codes?.[code];
return template?String(template).replace('%s',message):(message||code);
};
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
if(classNames.length){
node.className=classNames.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
const stringOf=(value)=>typeof value==='string'?value:'';
const timeOf=(value)=>Number.isInteger(value)?value:null;
const formatTime=function(seconds)
{
const date=new Date(seconds*1000);
try{
return new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(date);
}catch{
return date.toLocaleString();
}
};
const shortId=function(id,titleKey='accountId')
{
const code=element('code',[],[id.length>SHORT_ID_LENGTH?id.slice(0,SHORT_ID_LENGTH)+'…':id]);
code.title=text(titleKey,id);
return code;
};
const normalizeName=(name)=>name.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/gu,' ').trim();
const ajax=async function(fields,errorKey)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new PageError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new PageError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
}
return data.data;
};
const requestToken=async function()
{
const data=await ajax({action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce},'tokenRequest');
if(typeof data?.token!=='string'){
throw new PageError(text('tokenRequest',text('invalid')));
}
return data.token;
};
const requestRevokeToken=async function(accountId,grantId)
{
const data=await ajax({
action:settings.revokeTokenAction,
[settings.nonceName]:settings.revokeNonce,
[settings.fields.grant]:grantId,
[settings.fields.account]:accountId,
},'revokeTokenRequest');
if(typeof data?.token!=='string'){
throw new PageError(text('revokeTokenRequest',text('invalid')));
}
return data.token;
};
const postRevoke=async function(token,accountId,grantId)
{
let response;
try{
response=await fetch(settings.endpoint,{
method:'POST',
headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
body:JSON.stringify({action:settings.revokeAction,grant:grantId,user:accountId}),
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new PageError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):text('network',settings.endpoint));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new PageError(codeText(data.error,String(data.message??'')),data.error);
}
throw new PageError(text('http',response.status));
}
if(data?.revoked!==true){
throw new PageError(text('invalid'));
}
};
const grantsOf=(grants)=>(Array.isArray(grants)?grants:[]).filter((grant)=>stringOf(grant?.id)!=='').map((grant)=>({
id:grant.id,
clientId:stringOf(grant.clientId),
clientName:stringOf(grant.clientName),
clientHost:stringOf(grant.clientHost),
scopes:Array.isArray(grant.scopes)?grant.scopes.filter((scope)=>typeof scope==='string'):[],
grantedAt:timeOf(grant.grantedAt),
lastUsedAt:timeOf(grant.lastUsedAt),
expiresAt:timeOf(grant.expiresAt),
}));
const fetchReport=async function(token)
{
let response;
try{
response=await fetch(settings.endpoint,{
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new PageError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):text('network',settings.endpoint));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new PageError(codeText(data.error,String(data.message??'')),data.error);
}
throw new PageError(response.status===404?text('notFound',settings.endpoint):text('http',response.status));
}
if(!data||typeof data!=='object'||Array.isArray(data)){
throw new PageError(text('invalid'));
}
if(data.version!==settings.responseVersion||!Array.isArray(data.users)){
throw new PageError(text('version'));
}
return{
totals:{users:Number(data.totals?.users)||0,passkeys:Number(data.totals?.passkeys)||0,sessions:Number(data.totals?.sessions)||0},
truncated:data.truncated===true,
limit:Number(data.limit)||data.users.length,
grantsError:stringOf(data.grantsError),
users:data.users.filter((user)=>stringOf(user?.id)!=='').map((user)=>({
id:user.id,
displayName:stringOf(user.displayName),
createdAt:timeOf(user.createdAt),
lastUsedAt:timeOf(user.lastUsedAt),
sessions:Number.isInteger(user.sessions)?user.sessions:0,
passkeys:(Array.isArray(user.passkeys)?user.passkeys:[]).map((passkey)=>({
id:stringOf(passkey?.id),
algorithm:Number.isInteger(passkey?.algorithm)?passkey.algorithm:null,
transports:Array.isArray(passkey?.transports)?passkey.transports.filter((item)=>typeof item==='string'):[],
backupEligible:passkey?.backupEligible===true,
backedUp:passkey?.backedUp===true,
createdAt:timeOf(passkey?.createdAt),
lastUsedAt:timeOf(passkey?.lastUsedAt),
})),
grants:grantsOf(user.grants),
})),
};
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
const confirmDialog=async function(title,content,confirmLabel)
{
const Dialogic=await getDialogic();
return new Promise((resolve)=>
{
const form=element('form');
const confirmButton=element('button',[settings.classes.button,settings.classes.buttonPrimary],[confirmLabel]);
confirmButton.type='submit';
confirmButton.value=CONFIRM_VALUE;
const cancelButton=element('button',[settings.classes.button],[text('cancel')]);
cancelButton.type='submit';
cancelButton.value='';
form.append(...content,element('p',[settings.classes.dialogButtons],[confirmButton,cancelButton]));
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
class D1UsersPage{
#root;
#report=null;
#loadError='';
#users=new Map();
#busy=false;
constructor(root)
{
this.#root=root;
for(const user of Array.isArray(settings.users)?settings.users:[]){
this.#setUser(user);
}
this.#find(ATTRIBUTES.RELOAD)?.addEventListener('click',()=>this.load());
this.#find(ATTRIBUTES.FILTER)?.addEventListener('change',()=>this.#render());
root.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest('button[data-action]'):null;
if(!button||this.#busy){
return;
}
const task=button.dataset.action===ACTIONS.PAIR
?this.#pair(button.dataset.account??'')
:(button.dataset.action===ACTIONS.REVOKE
?this.#revoke(button.dataset.account??'',button.dataset.grant??'')
:this.#unlink(Number(button.dataset.user),button.dataset.account??''));
task.catch((error)=>
{
console.error(error);
this.#notice(settings.classes.noticeError,text('unexpectedError'));
});
});
}
#find(attribute)
{
return this.#root.querySelector('['+attribute+']');
}
#setUser(user)
{
if(Number.isInteger(user?.id)){
this.#users.set(user.id,{...user,name:stringOf(user.name),login:stringOf(user.login),role:stringOf(user.role),account:stringOf(user.account),editUrl:stringOf(user.editUrl)});
}
}
#linkedByAccount()
{
return new Map([...this.#users.values()].filter((user)=>user.account!=='').map((user)=>[user.account,user]));
}
#status(message)
{
const status=this.#find(ATTRIBUTES.STATUS);
if(status){
status.textContent=message;
}
}
#notice(className,message)
{
const place=this.#find(ATTRIBUTES.NOTICE);
place?.replaceChildren(element('div',[settings.classes.notice,className,settings.classes.inline],[element('p',[],[message])]));
}
#clearNotice()
{
this.#find(ATTRIBUTES.NOTICE)?.replaceChildren();
}
#setBusy(busy)
{
this.#busy=busy;
this.#root.setAttribute('aria-busy',String(busy));
for(const control of this.#root.querySelectorAll('button, select')){
control.disabled=busy;
}
}
async load()
{
if(this.#busy){
return;
}
this.#setBusy(true);
this.#status(text('loading'));
this.#clearNotice();
try{
this.#report=await fetchReport(await requestToken());
this.#loadError='';
this.#status(text('loaded',formatTime(Math.floor(Date.now()/1000))));
if(this.#report.grantsError!==''){
this.#notice(settings.classes.noticeWarning,text('grantsError',this.#report.grantsError));
}
}catch(error){
if(!(error instanceof PageError)){
console.error(error);
}
this.#loadError=text('loadFailed',error instanceof PageError?error.message:text('unexpectedError'));
this.#notice(settings.classes.noticeError,this.#loadError);
this.#status('');
}finally{
this.#setBusy(false);
this.#render();
}
}
#render()
{
const list=this.#find(ATTRIBUTES.LIST);
const summary=this.#find(ATTRIBUTES.SUMMARY);
const linked=this.#linkedByAccount();
const filter=this.#find(ATTRIBUTES.FILTER)?.value??settings.filters.all;
if(!list){
return;
}
if(!this.#report){
summary?.replaceChildren();
list.replaceChildren(this.#messageRow(this.#loadError||text('loading'),4));
this.#renderOrphans(linked);
return;
}
const linkedCount=this.#report.users.filter((account)=>linked.has(account.id)).length;
const parts=[
plural('summaryUsers',this.#report.totals.users)+' ('+text('summaryLinked',formatNumber(linkedCount),formatNumber(this.#report.users.length-linkedCount))+')',
plural('summaryPasskeys',this.#report.totals.passkeys),
plural('summarySessions',this.#report.totals.sessions),
];
const grantCount=this.#report.users.reduce((sum,account)=>sum+account.grants.length,0);
if(grantCount){
parts.push(plural('summaryGrants',grantCount));
}
const notes=[];
if(this.#report.truncated){
notes.push(text('truncated',formatNumber(this.#report.users.length),formatNumber(this.#report.totals.users)));
}
if(settings.usersTruncated){
notes.push(text('localTruncated',formatNumber(settings.localUsersLimit)));
}
summary?.replaceChildren(parts.join(' · ')+'.',...notes.map((note)=>' '+note));
const accounts=this.#report.users.filter((account)=>filter===settings.filters.linked?linked.has(account.id):(filter===settings.filters.unlinked?!linked.has(account.id):true));
if(!this.#report.users.length){
list.replaceChildren(this.#messageRow(text('empty'),4));
}else if(!accounts.length){
list.replaceChildren(this.#messageRow(text('emptyFilter'),4));
}else{
list.replaceChildren(...accounts.map((account)=>this.#accountRow(account,linked.get(account.id)??null)));
}
this.#renderOrphans(linked);
this.#setBusy(this.#busy);
}
#messageRow(message,columns)
{
const cell=element('td',[],[message]);
cell.colSpan=columns;
return element('tr',[],[cell]);
}
#accountRow(account,user)
{
const muted=settings.classes.muted;
const name=element('td',[],[
element('p',[],[element('strong',[],[account.displayName])]),
element('p',[muted],[shortId(account.id)]),
account.createdAt!==null?element('p',[muted],[text('registered',formatTime(account.createdAt))]):null,
]);
const passkeys=account.passkeys.length
?element('ul',[settings.classes.passkeys],account.passkeys.map((passkey)=>this.#passkeyItem(passkey)))
:element('p',[muted],[text('noPasskeys')]);
const grants=account.grants.length
?[element('p',[],[element('strong',[],[text('grantsTitle')])]),element('ul',[settings.classes.passkeys],account.grants.map((grant)=>this.#grantItem(account,grant)))]
:[];
const activity=element('td',[],[
element('p',[],[account.lastUsedAt!==null?text('lastLogin',formatTime(account.lastUsedAt)):text('neverLoggedIn')]),
element('p',[muted],[account.sessions>0?plural('sessions',account.sessions):text('noSessions')]),
]);
const row=element('tr',[settings.classes.statePrefix+(user?ROW_STATES.LINKED:ROW_STATES.UNLINKED)],[
name,
element('td',[],[passkeys,...grants]),
activity,
element('td',[],user?this.#linkedCell(user):this.#pairCell(account)),
]);
row.dataset.account=account.id;
return row;
}
#passkeyItem(passkey)
{
const algorithm=passkey.algorithm===null?'':(settings.texts.algorithms?.[String(passkey.algorithm)]??text('algorithmUnknown',passkey.algorithm));
const kind=passkey.backupEligible?(passkey.backedUp?text('synced'):text('syncable')):text('deviceBound');
const transports=passkey.transports.map((transport)=>settings.texts.transports?.[transport]??transport).join(', ');
const facts=[
passkey.createdAt!==null?text('passkeyAdded',formatTime(passkey.createdAt)):'',
passkey.lastUsedAt!==null?text('passkeyUsed',formatTime(passkey.lastUsedAt)):text('passkeyNeverUsed'),
].filter(Boolean).join(' · ');
return element('li',[],[
element('strong',[],[algorithm]),algorithm?' · ':'',kind,transports?' · '+transports:'',
element('br'),
element('span',[settings.classes.muted],[shortId(passkey.id,'passkeyIdTitle'),' · ',facts]),
]);
}
#grantItem(account,grant)
{
const name=grant.clientName||grant.clientHost||grant.clientId;
const title=/^https?:\/\//i.test(grant.clientId)?element('a',[],[name]):element('strong',[],[name]);
if(title instanceof HTMLAnchorElement){
title.href=grant.clientId;
title.rel='noopener noreferrer';
title.target='_blank';
}
const scopes=grant.scopes.map((scope)=>settings.texts.scopeNames?.[scope]??scope).join(', ');
const facts=[
grant.grantedAt!==null?text('grantGranted',formatTime(grant.grantedAt)):'',
grant.lastUsedAt!==null&&grant.lastUsedAt>0?text('grantUsed',formatTime(grant.lastUsedAt)):text('grantNeverUsed'),
].filter(Boolean).join(' · ');
let control;
if(settings.canRevoke){
const button=element('button',[settings.classes.button],[text('revoke')]);
button.type='button';
button.dataset.action=ACTIONS.REVOKE;
button.dataset.account=account.id;
button.dataset.grant=grant.id;
button.setAttribute('aria-label',text('revokeLabel',name,account.displayName));
control=button;
}else{
control=element('span',[settings.classes.muted],[text('cannotRevoke')]);
}
return element('li',[],[
title,grant.clientName&&grant.clientHost?element('span',[settings.classes.muted],[' ('+grant.clientHost+')']):'',
scopes?' · '+text('grantScopes',scopes):'',
element('br'),
element('span',[settings.classes.muted],[facts]),' ',control,
]);
}
async #revoke(accountId,grantId)
{
const account=this.#report?.users.find((item)=>item.id===accountId);
const grant=account?.grants.find((item)=>item.id===grantId);
if(!account||!grant){
return;
}
const name=grant.clientName||grant.clientHost||grant.clientId;
if(!await this.#confirm(text('revokeTitle'),[element('p',[],[text('revokeMessage',name,account.displayName)])],text('revokeConfirm'))){
return;
}
this.#setBusy(true);
this.#status(text('working'));
let reload=false;
try{
await postRevoke(await requestRevokeToken(accountId,grantId),accountId,grantId);
account.grants=account.grants.filter((item)=>item.id!==grantId);
this.#notice(settings.classes.noticeSuccess,text('revoked',name,account.displayName));
}catch(error){
if(!(error instanceof PageError)){
console.error(error);
}
reload=error instanceof PageError&&error.code==='not-found';
this.#notice(reload?settings.classes.noticeWarning:settings.classes.noticeError,reload?text('revokeNotFound'):(error instanceof PageError?text('saveFailed',error.message):text('unexpectedError')));
}finally{
this.#status('');
this.#setBusy(false);
this.#render();
}
if(reload){
await this.load();
if(!this.#loadError){
this.#notice(settings.classes.noticeWarning,text('revokeNotFound'));
}
}
}
#userLink(user)
{
if(user.editUrl===''||!user.canEdit){
return element('strong',[],[user.name]);
}
const link=element('a',[],[user.name]);
link.href=user.editUrl;
return link;
}
#linkedCell(user)
{
const muted=settings.classes.muted;
const origin=user.linkedBy
?text('linkedByAdmin',stringOf(user.linkedBy.name),Number.isInteger(user.linkedBy.time)?formatTime(user.linkedBy.time):'')
:(user.created?text('createdByPasskey'):text('linkedByOwner'));
return[
element('p',[],[text('linkedTo')+': ',this.#userLink(user),' ',element('span',[muted],['('+[user.login,user.role].filter(Boolean).join(', ')+')'])]),
element('p',[muted],[origin]),
this.#unlinkControl(user),
];
}
#unlinkControl(user)
{
if(!user.canEdit){
return element('p',[settings.classes.muted],[text('cannotEdit')]);
}
if(!user.canUnlink){
return element('p',[settings.classes.muted],[text('cannotUnlink')]);
}
const button=element('button',[settings.classes.button],[text('unlink')]);
button.type='button';
button.dataset.action=ACTIONS.UNLINK;
button.dataset.user=String(user.id);
button.dataset.account=user.account;
button.setAttribute('aria-label',text('unlinkLabel',user.name));
return element('p',[],[button]);
}
#pairCell(account)
{
const free=[...this.#users.values()].filter((user)=>user.account===''&&user.canEdit);
const result=[element('p',[settings.classes.muted],[text('notLinked')])];
if(!free.length){
result.push(element('p',[settings.classes.muted],[text('noLocalUsers')]));
return result;
}
const wanted=normalizeName(account.displayName);
const matches=free.filter((user)=>wanted!==''&&(normalizeName(user.name)===wanted||normalizeName(user.login)===wanted));
const select=element('select',[],[element('option',[],[text('selectPlaceholder')])]);
select.firstElementChild.value='';
select.dataset.account=account.id;
select.id=ROOT_ID+'-select-'+account.id;
for(const user of free){
const label=user.name+' ('+[user.login,user.role].filter(Boolean).join(', ')+')';
const option=element('option',[],[matches.includes(user)?text('nameMatch',label):label]);
option.value=String(user.id);
option.selected=matches.length===1&&matches[0]===user;
select.append(option);
}
const label=element('label',[settings.classes.screenReader],[text('selectLabel',account.displayName)]);
label.htmlFor=select.id;
const button=element('button',[settings.classes.button],[text('pair')]);
button.type='button';
button.dataset.action=ACTIONS.PAIR;
button.dataset.account=account.id;
button.setAttribute('aria-label',text('pairLabel',account.displayName));
result.push(element('div',[settings.classes.pair],[label,select,button]));
return result;
}
#renderOrphans(linked)
{
const place=this.#find(ATTRIBUTES.ORPHANS);
if(!place){
return;
}
if(!this.#report){
place.replaceChildren();
return;
}
const known=new Set(this.#report.users.map((account)=>account.id));
const orphans=[...linked.values()].filter((user)=>!known.has(user.account));
if(!orphans.length){
place.replaceChildren();
return;
}
const heading=element('h2',[],[text('orphansTitle')]);
heading.id=ROOT_ID+'-orphans';
if(this.#report.truncated){
place.replaceChildren(heading,element('p',[],[text('orphansUnknown')]));
return;
}
const head=element('tr',[],[text('columnUser'),text('columnAccount'),text('columnLinked'),''].map((title)=>
{
const cell=element('th',[],[title]);
cell.scope='col';
return cell;
}));
const rows=orphans.map((user)=>element('tr',[settings.classes.statePrefix+ROW_STATES.ORPHAN],[
element('td',[],[this.#userLink(user),' ',element('span',[settings.classes.muted],['('+[user.login,user.role].filter(Boolean).join(', ')+')'])]),
element('td',[],[shortId(user.account)]),
element('td',[],[this.#linkedCell(user)[1]]),
element('td',[],[this.#unlinkControl(user)]),
]));
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.table],[element('thead',[],[head]),element('tbody',[],rows)]);
table.setAttribute('aria-labelledby',heading.id);
place.replaceChildren(heading,element('p',[],[text('orphansHint')]),table);
}
async #pair(accountId)
{
const account=this.#report?.users.find((item)=>item.id===accountId);
const select=[...this.#root.querySelectorAll('select[data-account]')].find((item)=>item.dataset.account===accountId);
const user=this.#users.get(Number(select?.value));
if(!account||!select){
return;
}
if(!user){
this.#notice(settings.classes.noticeWarning,text('chooseUser'));
select.focus();
return;
}
const content=[
element('p',[],[text('pairMessage',account.displayName,user.name,[user.login,user.role].filter(Boolean).join(', '))]),
element('p',[],[text('pairWarning')]),
user.privileged?element('p',[],[element('strong',[],[text('pairPrivileged',user.name)])]):null,
].filter(Boolean);
if(!await this.#confirm(text('pairTitle'),content,text('pairConfirm'))){
return;
}
await this.#save(settings.linkAction,user.id,accountId,(saved)=>text('paired',account.displayName,saved.name));
}
async #unlink(userId,accountId)
{
const user=this.#users.get(userId);
if(!user){
return;
}
const account=this.#report?.users.find((item)=>item.id===accountId);
const accountLabel=account?'„'+account.displayName+'“ ('+accountId.slice(0,SHORT_ID_LENGTH)+'…)':accountId.slice(0,SHORT_ID_LENGTH)+'…';
if(!await this.#confirm(text('unlinkTitle'),[element('p',[],[text('unlinkMessage',user.name,accountLabel)])],text('unlinkConfirm'))){
return;
}
await this.#save(settings.unlinkAction,userId,accountId,(saved)=>text('unlinked',saved.name));
}
async #confirm(title,content,confirmLabel)
{
try{
return await confirmDialog(title,content,confirmLabel);
}catch(error){
console.error(error);
this.#notice(settings.classes.noticeError,text('dialogsUnavailable'));
return false;
}
}
async #save(action,userId,accountId,successText)
{
this.#setBusy(true);
this.#status(text('working'));
try{
const data=await ajax({
action,
[settings.nonceName]:settings.linkNonce,
[settings.fields.user]:String(userId),
[settings.fields.account]:accountId,
},'saveFailed');
if(!Number.isInteger(data?.user?.id)){
throw new PageError(text('saveFailed',text('invalid')));
}
this.#setUser(data.user);
this.#notice(settings.classes.noticeSuccess,successText(this.#users.get(data.user.id)));
}catch(error){
if(!(error instanceof PageError)){
console.error(error);
}
this.#notice(settings.classes.noticeError,error instanceof PageError?error.message:text('unexpectedError'));
}finally{
this.#status('');
this.#setBusy(false);
this.#render();
}
}
}
const root=document.getElementById(ROOT_ID);
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(root&&settingsElement){
settings=JSON.parse(settingsElement.textContent??'{}');
new D1UsersPage(root).load();
}
